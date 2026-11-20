import { prisma } from '@/lib/prisma'
import type { CreateSaleInput, UpdateSaleInput, SalesQueryInput, CancelSaleInput } from '@/lib/validations/sales.schema'
import { createOrder as engineCreateOrder } from '@/lib/order-engine'
import { PaymentCompletionService } from './payment-completion.service'
import { FinancialTruthService, CostSource } from './financial-truth.service'
import { GuestRecognitionService } from './guest-recognition.service'
import { TicketEventService } from './ticket-event.service'
import { getBusinessDayBoundary } from '@/lib/utils/timezone'
import { isCompletedRevenueSale } from '@/lib/revenue/completed-revenue'

export class SalesService {
  static async createSale(userId: string, input: CreateSaleInput) {
    // Upsert customer if phone provided (channel-specific guest recognition
    // runs before canonical order creation).
    let customerId: string | undefined
    if (input.clientPhone) {
      try {
        const result = await GuestRecognitionService.registerOrRecognize(
          input.clientPhone,
          input.businessId,
        )
        customerId = result.customerId
      } catch (error) {
        console.error('Failed to upsert customer for sale:', error)
      }
    }

    // Canonical Order Engine (G2-C): server-authoritative pricing, business
    // tax configuration, and Sale persistence all live in one place.
    // totalAmountCents = basket economics only — the Digital Payment
    // Convenience Fee is never embedded (PD-01, rail-only).
    const { sale } = await engineCreateOrder({
      businessId: input.businessId,
      items: input.items.map(i => ({
        menuItemId: i.menuItemId,
        quantity: i.quantity,
      })),
      orderSource: 'WAITER_POS',
      userId,
      customerId,
      customerPhone: input.clientPhone || undefined,
      paymentMethod: input.paymentMethod,
      paymentReference: input.paymentReference,
      notes: input.notes,
      include: {
        items: {
          include: {
            menuItem: true,
          },
        },
        user: {
          select: {
            id: true,
            name: true,
            email: true,
            roles: true,
          },
        },
      },
    })

    if (input.paymentMethod === 'CASH') {
      // Route through canonical PaymentCompletionService for all post-payment side effects
      // GPV-D010 FIX: PaymentCompletionService now handles the full atomic transition
      // including status='COMPLETED', ledger entry creation, and all side effects.
      // Phase 3R — P2-2: completion failure must propagate. Swallowing it
      // returned a created sale that looked successful while unpaid.
      await PaymentCompletionService.onPaymentSuccess(
        '', // CASH has no payment transaction — service will create ledger from sale data
        sale.id,
        {
          clientPhone: input.clientPhone,
          clientEmail: input.clientEmail,
          clientConsentedWhatsApp: input.clientConsentedWhatsApp,
          consentCollectedBy: userId,
          source: 'cash-sale',
        }
      )
    }

    return sale
  }

  static async getSales(query: SalesQueryInput) {
    const where: any = {}

    if (query.businessId) where.businessId = query.businessId
    if (query.paymentMethod) where.paymentMethod = query.paymentMethod
    if (query.paymentStatus) where.paymentStatus = query.paymentStatus
    if (query.startDate || query.endDate) {
      where.createdAt = {}
      if (query.startDate) where.createdAt.gte = new Date(query.startDate)
      if (query.endDate) where.createdAt.lte = new Date(query.endDate)
    }

    const [sales, total] = await Promise.all([
      prisma.sale.findMany({
        where,
        include: {
          items: {
            include: {
              menuItem: true,
            },
          },
          user: {
            select: {
              id: true,
              name: true,
              roles: true,
            },
          },
        },
        orderBy: { createdAt: 'desc' },
        take: query.limit,
        skip: query.offset,
      }),
      prisma.sale.count({ where }),
    ])

    return { sales, total }
  }

  static async getSaleById(id: string, businessId?: string) {
    const where: any = { id }
    if (businessId) where.businessId = businessId

    return prisma.sale.findFirst({
      where,
      include: {
        items: {
          include: {
            menuItem: true,
          },
        },
        user: {
          select: {
            id: true,
            name: true,
            roles: true,
          },
        },
      },
    })
  }

  static async updateSale(id: string, input: UpdateSaleInput, businessId?: string) {
    // Validate business ownership if required
    const existing = await prisma.sale.findUnique({
      where: { id },
      select: { businessId: true, paymentStatus: true, isPaid: true }
    })

    if (!existing) {
      throw new Error('Sale not found')
    }

    if (businessId && existing.businessId !== businessId) {
      throw new Error('Forbidden: Sale does not belong to this business')
    }

    // R8.2 / Option A: COMPLETED/PAID/REFUNDED are terminal payment states.
    // A direct paymentStatus/isPaid write must never move a sale out of them
    // (e.g. COMPLETED→FAILED, REFUNDED→PENDING). Non-financial fields
    // (notes, paymentReference) remain editable. The only permitted
    // "payment-shaped" write on a terminal sale is the idempotent
    // COMPLETED+isPaid completion signal, which PaymentCompletionService
    // no-ops on anyway.
    const touchesPaymentState = input.paymentStatus !== undefined || input.isPaid !== undefined
    const isTerminalPayment =
      existing.paymentStatus === 'COMPLETED' ||
      existing.paymentStatus === 'PAID' ||
      existing.paymentStatus === 'REFUNDED'
    if (touchesPaymentState && isTerminalPayment) {
      const isIdempotentCompletion =
        existing.paymentStatus === 'COMPLETED' &&
        input.paymentStatus === 'COMPLETED' &&
        input.isPaid === true
      if (!isIdempotentCompletion) {
        throw new Error('Cannot modify the payment status of a completed, paid, or refunded order')
      }
    }

    // Refunds on the INTOUCH rail must go through RefundService (PaymentRefund
    // record + ledger reversal + commission clawback). Sales without a
    // refundable INTOUCH transaction (cash, mobile-money draft, etc.) have no
    // canonical refund path — manual REFUNDED marking remains their only
    // recourse, so it is allowed there.
    if (input.paymentStatus === 'REFUNDED') {
      const existingFull = await prisma.sale.findUnique({
        where: { id },
        select: { paymentTransactionId: true },
      })
      const linkedTx = existingFull?.paymentTransactionId
        ? await prisma.paymentTransaction.findUnique({
            where: { id: existingFull.paymentTransactionId },
            select: { gateway: true },
          })
        : await prisma.paymentTransaction.findFirst({
            where: { referenceId: id, businessId: existing!.businessId },
            select: { gateway: true },
          })
      if (linkedTx?.gateway === 'INTOUCH') {
        throw new Error('Use the refund endpoint to refund an order')
      }
    }

    // GPV-D010 FIX: If the update is marking the sale as COMPLETED, don't set
    // paymentStatus/isPaid in the update — let PaymentCompletionService handle
    // the full atomic transition (status, paymentStatus, isPaid, ledger entry).
    // Otherwise the idempotent guard in PaymentCompletionService skips, and no
    // ledger entry is created.
    const isCompletingPayment = input.paymentStatus === 'COMPLETED' && input.isPaid
    const updateData = { ...input }
    if (isCompletingPayment) {
      delete updateData.paymentStatus
      delete updateData.isPaid
    }

    const sale = await prisma.sale.update({
      where: { id },
      data: updateData,
      include: {
        items: {
          include: {
            menuItem: true,
          },
        },
      },
    })

    if (isCompletingPayment) {
      // Route through canonical PaymentCompletionService
      // GPV-D010 FIX: Pass the sale's paymentTransactionId so the ledger entry
      // is created with the correct transaction reference.
      // Phase 3R — P2-2: propagate completion failure so callers cannot
      // receive a successful response for an incomplete payment.
      await PaymentCompletionService.onPaymentSuccess(
        sale.paymentTransactionId || '',
        sale.id,
        { source: 'sale-update' }
      )
    }

    return sale
  }

  static async cancelSale(id: string, input: CancelSaleInput, businessId?: string) {
    // Validate business ownership and payment status
    const existing = await prisma.sale.findUnique({
      where: { id },
      select: { 
        businessId: true, 
        paymentStatus: true, 
        isPaid: true,
        status: true 
      }
    })
    
    if (!existing) {
      throw new Error('Sale not found')
    }
    
    if (businessId && existing.businessId !== businessId) {
      throw new Error('Forbidden: Sale does not belong to this business')
    }
    
    // Block cancellation of paid orders without refund
    if (existing.isPaid || existing.paymentStatus === 'COMPLETED' || existing.paymentStatus === 'PAID') {
      throw new Error('Cannot cancel paid orders. Process refund first.')
    }

    // R8.2 / Option A: REFUNDED is terminal — cancelling would overwrite the
    // refund state (paymentStatus REFUNDED → CANCELLED) and lose the record
    // that money was returned. A refunded order is permanently closed.
    if (existing.paymentStatus === 'REFUNDED') {
      throw new Error('Cannot cancel a refunded order. It is permanently closed.')
    }

    // Prevent double-cancellation
    if (existing.status === 'CANCELLED') {
      throw new Error('Order is already cancelled')
    }
    
    // Update sale to cancelled status
    const cancelledSale = await prisma.sale.update({
      where: { id },
      data: {
        status: 'CANCELLED',
        paymentStatus: 'CANCELLED',
        notes: existing.status === 'ACTIVE' 
          ? `CANCELLED: ${input.reason}` 
          : `${existing.status} | CANCELLED: ${input.reason}`
      },
      include: {
        items: {
          include: {
            menuItem: true,
          },
        },
      },
    })

    // Canonical terminal event for the intelligence spine: an order that is
    // cancelled must land in the TicketEvent ledger as ORDER_CANCELED —
    // without it the cancellation-rate detector sees zero signal.
    // Fire-and-forget (matches the existing non-blocking emit pattern);
    // deterministic idempotencyKey makes a double-cancel safe.
    TicketEventService.recordEvent({
      saleId: id,
      eventType: 'ORDER_CANCELED',
      newState: 'CANCELLED',
      metadata: { reason: input.reason, orderNumber: cancelledSale.orderNumber },
      idempotencyKey: `order-canceled:${id}`,
    }).catch((err) => console.error('[TicketEvent] cancel record failed:', err))

    return cancelledSale
  }

  static async deleteSale(id: string, businessId?: string) {
    // Validate business ownership if required
    if (businessId) {
      const existing = await prisma.sale.findUnique({
        where: { id },
        select: { businessId: true, paymentStatus: true, isPaid: true }
      })
      
      if (!existing) {
        throw new Error('Sale not found')
      }
      
      if (existing.businessId !== businessId) {
        throw new Error('Forbidden: Sale does not belong to this business')
      }
      
      // Block deletion of paid orders (safety guard)
      if (existing.isPaid || existing.paymentStatus === 'COMPLETED' || existing.paymentStatus === 'PAID') {
        throw new Error('Cannot delete paid orders. Use cancellation with refund instead.')
      }

      // R8.2 / Option A: a refunded order carries financial history — never
      // hard-delete it.
      if (existing.paymentStatus === 'REFUNDED') {
        throw new Error('Cannot delete a refunded order. It is permanently closed.')
      }
    }

    return prisma.sale.delete({ where: { id } })
  }

  /**
   * Get daily sales with actual consumption costs where available.
   * Falls back to estimated costs for historical data without consumption records.
   */
  static async getDailySales(businessId: string, date?: Date) {
    const targetDate = date || new Date()
    const business = await prisma.business.findUnique({
      where: { id: businessId },
      select: { timezone: true }
    })
    const { start: startOfDay, end: endOfDay } = getBusinessDayBoundary(
      targetDate,
      business?.timezone
    )

    const sales = await prisma.sale.findMany({
      where: {
        businessId,
        createdAt: {
          gte: startOfDay,
          lte: endOfDay,
        },
      },
      include: {
        items: {
          include: {
            menuItem: true,
          },
        },
      },
    })

    // Canonical revenue: only payment-completed sales count as revenue.
    // PENDING/INITIATED/FAILED/EXPIRED/CANCELLED/REFUNDED never contribute.
    // (isCompletedRevenueSale mirrors completedRevenueWhere() — see
    // src/lib/revenue/completed-revenue.ts.)
    const completedSales = sales.filter(isCompletedRevenueSale)
    const totalRevenue = completedSales.reduce((sum: number, sale: any) => sum + (sale.totalAmountCents as number), 0)

    // Get actual + estimated cost from FinancialTruthService
    const costData = await FinancialTruthService.getCombinedPeriodCost(
      businessId,
      startOfDay,
      endOfDay
    )

    const totalCost = costData.totalCostCents

    return {
      // `sales` remains the full order log for the day (all statuses); the
      // revenue-facing count/total below count completed revenue only.
      sales,
      count: completedSales.length,
      totalRevenue,
      totalCost,
      profit: totalRevenue - totalCost,
      profitMargin: totalRevenue > 0 ? ((totalRevenue - totalCost) / totalRevenue) * 100 : 0,
      // Financial truth metadata
      costSource: costData.source,
      actualCostCents: costData.actualCostCents,
      estimatedCostCents: costData.estimatedCostCents,
      actualCostPercentage: costData.actualPercentage,
    }
  }
}
