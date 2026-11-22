import type { NextApiRequest, NextApiResponse } from 'next'
import { getServerSession } from 'next-auth/next'
import { authOptions } from '@/pages/api/auth/[...nextauth]'
import { prisma } from '@/lib/prisma'
import { MoMoService } from '@/lib/services/momo.service'
import { PaymentCompletionService } from '@/lib/services/payment-completion.service'
import { requireOrderAccess } from '@/lib/api/public-order-auth'

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'Method not allowed' })
  }

  const { transactionId } = req.query

  if (!transactionId || typeof transactionId !== 'string') {
    return res.status(400).json({ error: 'Missing transaction ID' })
  }

  try {
    // Find payment transaction
    const paymentTx = await prisma.paymentTransaction.findFirst({
      where: {
        OR: [
          { transactionId: transactionId },
          { referenceId: transactionId }
        ]
      },
      include: {
        sale: {
          include: {
            business: true
          }
        }
      }
    })

    if (!paymentTx) {
      return res.status(404).json({ error: 'Transaction not found' })
    }

    // Authorization (Phase 3R — P2-3): staff for this business, or the
    // order-bound QR access token of the paying customer. Transactions with
    // no bound sale are only visible to staff.
    // Session lookup failure degrades to the order-token path.
    const session = await getServerSession(req, res, authOptions).catch(() => null)
    const sessionBusinessId = (session?.user as any)?.businessId as string | undefined
    const isAdmin = (session?.user as any)?.role === 'ADMIN'
    const isStaffForBusiness =
      !!session?.user && (isAdmin || sessionBusinessId === paymentTx.businessId)

    if (!isStaffForBusiness) {
      if (!paymentTx.sale?.id) {
        return res.status(403).json({ error: 'Forbidden' })
      }
      const authz = await requireOrderAccess(req, res, paymentTx.sale.id)
      if (!authz) return
    }

    // Determine provider from payment method
    const provider = paymentTx.paymentMethod === 'MTN_MOBILE_MONEY' ? 'MTN' : 'AIRTEL'

    // Check status with provider
    const status = provider === 'MTN'
      ? await MoMoService.checkMTNStatus(transactionId)
      : await MoMoService.checkAirtelStatus(transactionId)

    // Update payment transaction with latest status
    await prisma.paymentTransaction.update({
      where: { id: paymentTx.id },
      data: {
        rawStatus: status as any,
        updatedAt: new Date()
      }
    })

    // If successful and not already processed, delegate to PaymentCompletionService.
    // Completion failure propagates — a 500 is honest and lets polling retry.
    if (status.status === 'SUCCESSFUL' && paymentTx.status !== 'SUCCESS') {
      if (paymentTx.sale?.id) {
        await PaymentCompletionService.onPaymentSuccess(
          paymentTx.id,
          paymentTx.sale.id,
          { source: 'momo-polling' }
        )
      }
    }

    // If failed and the transaction is still in a failable state.
    // Stage 10b / R10-05: SUCCESS/FAILED/REFUNDED/CANCELLED are terminal —
    // a stale provider FAILED must never reach the failure handler for them
    // (it would emit a contradictory PAYMENT_FAILED event even though the
    // service's own guards block the state regression).
    if (
      status.status === 'FAILED' &&
      (paymentTx.status === 'PENDING' || paymentTx.status === 'PROCESSING')
    ) {
      await PaymentCompletionService.onPaymentFailure(
        paymentTx.id,
        paymentTx.sale?.id || '',
        status.reason,
        { source: 'momo-polling' }
      )
    }

    return res.status(200).json({
      transactionId: transactionId,
      status: status.status,
      amount: status.amount,
      currency: status.currency,
      reference: status.reference,
      reason: status.reason,
      orderStatus: paymentTx.sale?.paymentStatus
    })

  } catch (error: any) {
    console.error('[MoMo Status] Error:', error)
    return res.status(500).json({ error: 'Failed to check payment status' })
  }
}
