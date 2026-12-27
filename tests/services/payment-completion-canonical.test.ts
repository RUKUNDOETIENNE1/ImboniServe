/**
 * G2-B — Canonical Financial Semantics Tests
 *
 * Encodes the canonical rules established by G2-B
 * (CANONICAL-FINANCIAL-MODEL.md):
 *
 *   R1. PAYMENT COMPLETION requires full coverage: a linked
 *       PaymentTransaction may only complete a Sale when
 *       (orderAmountCents ?? amountCents) >= sale.totalAmountCents.
 *       A deposit-only payment must NOT silently complete the whole sale.
 *
 *   R2. STAFF ATTESTATION exempts the coverage check: staff-confirm
 *       sources (manual-confirmation, sale-update, cash-sale) attest the
 *       balance was collected outside the linked transaction.
 *
 *   R3. ORDER-TOKEN BINDING: completion consumes the token bound to the
 *       sale (sale.orderTokenJti) — never the latest unused business token.
 *
 *   R4. COMPLETED REVENUE: only paymentStatus COMPLETED/PAID count as
 *       revenue (shared predicate from src/lib/revenue/completed-revenue.ts).
 */

const mockPrisma = {
  sale: {
    findUnique: jest.fn(),
    update: jest.fn(),
    updateMany: jest.fn(),
    findMany: jest.fn(),
  },
  paymentTransaction: {
    findUnique: jest.fn(),
    updateMany: jest.fn(),
    update: jest.fn(),
  },
  financialLedgerEntry: {
    create: jest.fn(),
  },
  orderToken: {
    findFirst: jest.fn(),
    update: jest.fn(),
  },
  business: {
    findUnique: jest.fn(),
  },
  auditLog: {
    create: jest.fn(),
    findFirst: jest.fn(),
  },
  billingEvent: {
    create: jest.fn(),
  },
  ticketEvent: {
    create: jest.fn(),
    findFirst: jest.fn(),
  },
  $transaction: jest.fn((fn) => fn(mockPrisma)),
}

jest.mock('@/lib/prisma', () => ({ prisma: mockPrisma }))
jest.mock('@/lib/pusher-server', () => ({ triggerEvent: jest.fn() }))
jest.mock('@/lib/realtime', () => ({ broadcast: jest.fn() }))
jest.mock('@/lib/logger', () => ({
  logger: { child: () => ({ info: jest.fn(), error: jest.fn(), warn: jest.fn() }) },
}))
jest.mock('@/lib/services/smart-dining-slip.service', () => ({
  SmartDiningSlipService: { generateSlip: jest.fn() },
}))
jest.mock('@/lib/services/guest-recognition.service', () => ({
  GuestRecognitionService: { onOrderCompleted: jest.fn() },
}))
jest.mock('@/lib/services/notification.service', () => ({
  NotificationService: { sendOrderNotification: jest.fn() },
}))
jest.mock('@/lib/services/audit-log.service', () => ({
  AuditLogService: { log: jest.fn() },
}))
jest.mock('@/lib/services/kitchen-dispatch.service', () => ({
  KitchenDispatchService: { dispatchToKitchen: jest.fn() },
}))
jest.mock('@/lib/services/alert-delivery.service', () => ({
  AlertDeliveryService: { deliver: jest.fn() },
}))
jest.mock('@/lib/services/financial-truth.service', () => ({
  FinancialTruthService: {
    getCombinedPeriodCost: jest.fn().mockResolvedValue({
      totalCostCents: 0,
      source: 'ESTIMATED',
      actualCostCents: 0,
      estimatedCostCents: 0,
      actualPercentage: 0,
    }),
  },
}))
jest.mock('@/lib/utils/timezone', () => ({
  getBusinessDayBoundary: jest.fn(() => ({
    start: new Date('2026-01-15T00:00:00Z'),
    end: new Date('2026-01-15T23:59:59Z'),
  })),
}))

const FULL_SALE = {
  id: 'sale-1',
  businessId: 'biz-1',
  orderNumber: 'ORD-1',
  totalAmountCents: 11800,
  paymentStatus: 'PENDING',
  isPaid: false,
  status: 'ACTIVE',
  paymentMethod: 'MTN_MOBILE_MONEY',
  paymentTransactionId: 'pt-1',
  orderTokenJti: 'jti-sale-1',
  table: { number: 'T1' },
  participant: { name: 'Guest' },
  items: [{ id: 'i1', quantity: 1, unitPriceCents: 11800, menuItem: { name: 'Platter' } }],
  business: { id: 'biz-1', currency: 'RWF', name: 'Biz' },
}

const FULL_TXN = {
  id: 'pt-1',
  businessId: 'biz-1',
  amountCents: 11800,
  orderAmountCents: 11800,
  currency: 'RWF',
  status: 'PENDING',
}

function expectCompletionSucceeds() {
  mockPrisma.sale.findUnique.mockResolvedValue(FULL_SALE)
  mockPrisma.sale.updateMany.mockResolvedValue({ count: 1 })
  mockPrisma.paymentTransaction.findUnique.mockResolvedValue(FULL_TXN)
  mockPrisma.paymentTransaction.updateMany.mockResolvedValue({ count: 1 })
  mockPrisma.financialLedgerEntry.create.mockResolvedValue({})
  mockPrisma.orderToken.findFirst.mockResolvedValue(null)
}

describe('G2-B: canonical payment-completion semantics', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    FULL_SALE.orderTokenJti = 'jti-sale-1'
  })

  describe('R1: full-coverage rule', () => {
    it('refuses to complete a sale when the transaction covers only a deposit', async () => {
      const { PaymentCompletionService } = require('@/lib/services/payment-completion.service')

      // Deposit-only transaction: 50% of the sale total, no orderAmountCents
      const depositTxn = { ...FULL_TXN, amountCents: 5900, orderAmountCents: null }
      mockPrisma.paymentTransaction.findUnique.mockResolvedValue(depositTxn)
      mockPrisma.sale.findUnique.mockResolvedValue(FULL_SALE)

      await expect(
        PaymentCompletionService.onPaymentSuccess('pt-1', 'sale-1', { source: 'momo-polling' })
      ).rejects.toThrow('UNDERPAID')

      // The sale must NOT have been transitioned
      expect(mockPrisma.sale.updateMany).not.toHaveBeenCalled()
    })

    it('completes when orderAmountCents (pre-fee order amount) covers the total even though amountCents is fee-inclusive', async () => {
      const { PaymentCompletionService } = require('@/lib/services/payment-completion.service')

      // InTouch initiate path: amountCents is the fee-inclusive gross
      const intouchTxn = { ...FULL_TXN, amountCents: 12390, orderAmountCents: 11800 }
      mockPrisma.paymentTransaction.findUnique.mockResolvedValue(intouchTxn)
      expectCompletionSucceeds()
      mockPrisma.paymentTransaction.findUnique.mockResolvedValue(intouchTxn)

      await PaymentCompletionService.onPaymentSuccess('pt-1', 'sale-1', { source: 'intouch-webhook' })

      expect(mockPrisma.sale.updateMany).toHaveBeenCalled()
    })

    it('exempts staff attestation sources (deposit collected + balance in cash)', async () => {
      const { PaymentCompletionService } = require('@/lib/services/payment-completion.service')

      const depositTxn = { ...FULL_TXN, amountCents: 5900, orderAmountCents: null }
      expectCompletionSucceeds()
      mockPrisma.paymentTransaction.findUnique.mockResolvedValue(depositTxn)

      await PaymentCompletionService.onPaymentSuccess('pt-1', 'sale-1', { source: 'manual-confirmation' })

      expect(mockPrisma.sale.updateMany).toHaveBeenCalled()
    })

    it('performs no coverage check when there is no transaction id (pure cash)', async () => {
      const { PaymentCompletionService } = require('@/lib/services/payment-completion.service')

      expectCompletionSucceeds()
      const noTxnSale = { ...FULL_SALE, paymentTransactionId: null }
      mockPrisma.sale.findUnique.mockResolvedValue(noTxnSale)

      await PaymentCompletionService.onPaymentSuccess('', 'sale-1', { source: 'cash-sale' })

      expect(mockPrisma.sale.updateMany).toHaveBeenCalled()
    })
  })

  describe('R3: order-token binding', () => {
    it('consumes the token bound via sale.orderTokenJti, not the latest unused business token', async () => {
      const { PaymentCompletionService } = require('@/lib/services/payment-completion.service')

      expectCompletionSucceeds()
      mockPrisma.orderToken.findFirst.mockResolvedValue({ id: 'ot-1', jti: 'jti-sale-1' })

      await PaymentCompletionService.onPaymentSuccess('pt-1', 'sale-1', { source: 'intouch-webhook' })

      expect(mockPrisma.orderToken.findFirst).toHaveBeenCalledWith({
        where: {
          jti: 'jti-sale-1',
          branchId: 'biz-1',
          used: false,
        },
      })
      expect(mockPrisma.orderToken.update).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 'ot-1' } })
      )
    })

    it('does not touch any token when the sale has no orderTokenJti', async () => {
      const { PaymentCompletionService } = require('@/lib/services/payment-completion.service')

      FULL_SALE.orderTokenJti = null as any
      expectCompletionSucceeds()

      await PaymentCompletionService.onPaymentSuccess('pt-1', 'sale-1', { source: 'cash-sale' })

      expect(mockPrisma.orderToken.findFirst).not.toHaveBeenCalled()
      expect(mockPrisma.orderToken.update).not.toHaveBeenCalled()
    })
  })
})

describe('G2-B: canonical revenue predicate', () => {
  it('getDailySales counts only payment-completed sales as revenue', async () => {
    const { SalesService } = require('@/lib/services/sales.service')

    mockPrisma.business.findUnique.mockResolvedValue({ timezone: 'Africa/Kigali' })
    mockPrisma.sale.findMany.mockResolvedValue([
      { id: 's1', totalAmountCents: 10000, paymentStatus: 'COMPLETED', items: [] },
      { id: 's2', totalAmountCents: 5000, paymentStatus: 'PAID', items: [] },
      { id: 's3', totalAmountCents: 7000, paymentStatus: 'PENDING', items: [] },
      { id: 's4', totalAmountCents: 3000, paymentStatus: 'CANCELLED', items: [] },
      { id: 's5', totalAmountCents: 9000, paymentStatus: 'REFUNDED', items: [] },
    ])

    const result = await SalesService.getDailySales('biz-1', new Date('2026-01-15'))

    // Order log keeps every sale of the day
    expect(result.sales).toHaveLength(5)
    // Revenue/count reflect completed revenue only (COMPLETED + PAID)
    expect(result.totalRevenue).toBe(15000)
    expect(result.count).toBe(2)
  })
})
