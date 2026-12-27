import type { NextApiRequest, NextApiResponse } from 'next'
import { prisma } from '@/lib/prisma'
import { requirePermission } from '@/lib/middleware/permission.middleware'
import { resolveBusinessContext } from '@/lib/api/business-context'
import { AuditLogService } from '@/lib/services/audit-log.service'
import { withRateLimit } from '@/lib/middleware/withRateLimit'
import { requiresFeature } from '@/lib/middleware/withFeatureCheck'
import { PaymentCompletionService } from '@/lib/services/payment-completion.service'

async function baseHandler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' })
  }

  const { id } = req.query
  if (!id || typeof id !== 'string') {
    return res.status(400).json({ error: 'Missing order id' })
  }

  const { paymentMethod, reference, notes } = req.body

  if (!paymentMethod) {
    return res.status(400).json({ error: 'Payment method is required' })
  }

  const allowedManualMethods = ['CASH', 'MTN_MOBILE_MONEY', 'AIRTEL_MONEY', 'BANK_TRANSFER', 'OTHER']
  if (!allowedManualMethods.includes(paymentMethod)) {
    return res.status(400).json({ 
      error: 'Invalid payment method for manual confirmation. Use CASH, MTN_MOBILE_MONEY, AIRTEL_MONEY, BANK_TRANSFER, or OTHER' 
    })
  }

  try {
    const ctx = await resolveBusinessContext(req, res)
    if (!ctx) return

    const sale = await prisma.sale.findUnique({ 
      where: { id },
      include: {
        business: true,
        items: {
          include: {
            menuItem: true
          }
        }
      }
    })

    if (!sale) {
      return res.status(404).json({ error: 'Order not found' })
    }

    const isAdmin = (ctx.roles || []).includes('ADMIN')
    if (!isAdmin && ctx.businessId && sale.businessId !== ctx.businessId) {
      return res.status(403).json({ error: 'Forbidden' })
    }

    // R9: terminal payment states cannot be re-confirmed. PAID/REFUNDED
    // orders are closed — a refunded order is permanently closed (Option A).
    if (sale.paymentStatus === 'COMPLETED' || sale.paymentStatus === 'PAID' || sale.paymentStatus === 'REFUNDED') {
      return res.status(409).json({ error: 'Order payment is already in a terminal state' })
    }

    const now = new Date()
    
    // Update sale with payment method and reference (PaymentCompletionService handles status/isPaid)
    await prisma.sale.update({
      where: { id },
      data: {
        paymentMethod: paymentMethod,
        paymentReference: reference || `MANUAL-${Date.now()}`,
        kitchenReleasedAt: sale.kitchenReleasedAt || now,
        updatedAt: now,
      },
    })

    // Write manual confirmation audit log (specific to manual confirmation action)
    await AuditLogService.log({
      actorId: ctx.userId,
      action: 'PAYMENT_CONFIRMED_MANUALLY',
      entityType: 'Sale',
      entityId: sale.id,
      metadata: {
        orderNumber: sale.orderNumber,
        paymentMethod,
        reference: reference || `MANUAL-${Date.now()}`,
        notes,
        confirmedBy: ctx.userId,
        amountCents: sale.totalAmountCents,
        businessId: sale.businessId,
      },
    })

    // Delegate all post-payment side effects to canonical PaymentCompletionService
    // This handles: sale status update (COMPLETED + isPaid), dining slip, guest recognition,
    // notification, broadcast, ledger entry, audit log (PAYMENT_COMPLETED), order token
    // GPV-D010 FIX: Pass the sale's paymentTransactionId instead of empty string.
    // This ensures the PaymentTransaction is updated to SUCCESS and a proper
    // FinancialLedgerEntry is created in the canonical financial source of truth.
    // Phase 3R — P2-2: a completion failure must not be reported as success.
    // The sale remains unpaid and confirmable on retry.
    try {
      await PaymentCompletionService.onPaymentSuccess(
        sale.paymentTransactionId || '',
        sale.id,
        { source: 'manual-confirmation' }
      )
    } catch (error) {
      console.error('PaymentCompletionService failed for manual confirmation:', error)
      return res.status(502).json({
        error: 'Payment completion failed — the order remains unpaid. Please retry.',
      })
    }

    const updatedSale = await prisma.sale.findUnique({
      where: { id },
      select: {
        id: true,
        orderNumber: true,
        paymentStatus: true,
        isPaid: true,
        paymentMethod: true,
        paymentReference: true,
        kitchenReleasedAt: true,
      },
    })

    return res.status(200).json({
      success: true,
      order: updatedSale
    })
  } catch (error: any) {
    console.error('Manual payment confirmation error:', error)
    return res.status(500).json({ error: 'Failed to confirm payment' })
  }
}

// Apply commercial enforcement: Orders require Starter plan or higher
const handler = requiresFeature('hasOrders')(baseHandler)

export default withRateLimit(requirePermission('payments.create')(handler), { maxRequests: 20, windowMs: 60000 })
