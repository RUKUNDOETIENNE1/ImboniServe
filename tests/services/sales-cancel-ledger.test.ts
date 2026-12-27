/**
 * Regression: cancelSale must write ORDER_CANCELED to the TicketEvent ledger.
 *
 * The intelligence spine's cancellation-rate detector consumes ORDER_CANCELED.
 * Before this fix, cancelling a sale updated the Sale row but emitted no
 * ledger event — cancelled orders were invisible to the spine in production.
 */

const mockPrisma = {
  sale: {
    findUnique: jest.fn(),
    findUniqueOrThrow: jest.fn(),
    update: jest.fn(),
    updateMany: jest.fn(),
  },
  ticketEvent: {
    create: jest.fn(),
    findFirst: jest.fn(),
  },
}

jest.mock('@/lib/prisma', () => ({ prisma: mockPrisma }))

// sales.service imports payment-completion → kitchen-dispatch → kds.shadow →
// nanoid (ESM). None of that is exercised by cancelSale — stub it so Jest's
// CJS transform doesn't choke on the ESM import.
jest.mock('@/lib/die/business-as-plugin/kds/kds.shadow', () => ({
  ingestKDSShadowEvent: jest.fn(),
}))

const cancelledSaleRow = {
  id: 'sale-cancel-1',
  businessId: 'biz-a',
  orderNumber: 'ORD-C-1',
  status: 'CANCELLED',
  paymentStatus: 'CANCELLED',
  items: [],
}

describe('cancelSale → ORDER_CANCELED TicketEvent', () => {
  beforeEach(() => jest.clearAllMocks())

  it('emits ORDER_CANCELED with deterministic idempotency key', async () => {
    const { SalesService } = require('@/lib/services/sales.service')

    mockPrisma.sale.findUnique.mockResolvedValue({
      businessId: 'biz-a',
      paymentStatus: 'PENDING',
      isPaid: false,
      status: 'ACTIVE',
    })
    // Stage 10c / R10-07: cancellation is a conditional updateMany followed
    // by a re-read of the cancelled row.
    mockPrisma.sale.updateMany.mockResolvedValue({ count: 1 })
    mockPrisma.sale.findUniqueOrThrow.mockResolvedValue(cancelledSaleRow)

    await SalesService.cancelSale('sale-cancel-1', { reason: 'Customer left' }, 'biz-a')

    // recordEvent is fire-and-forget — give the promise a tick to resolve
    await new Promise((r) => setImmediate(r))

    expect(mockPrisma.ticketEvent.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          saleId: 'sale-cancel-1',
          eventType: 'ORDER_CANCELED',
          newState: 'CANCELLED',
          idempotencyKey: 'order-canceled:sale-cancel-1',
        }),
      })
    )
  })

  it('rejects cross-tenant cancellation (businessId mismatch)', async () => {
    const { SalesService } = require('@/lib/services/sales.service')

    mockPrisma.sale.findUnique.mockResolvedValue({
      businessId: 'biz-a',
      paymentStatus: 'PENDING',
      isPaid: false,
      status: 'ACTIVE',
    })

    await expect(
      SalesService.cancelSale('sale-cancel-1', { reason: 'x' }, 'biz-b')
    ).rejects.toThrow('Forbidden')

    expect(mockPrisma.sale.updateMany).not.toHaveBeenCalled()
    await new Promise((r) => setImmediate(r))
    expect(mockPrisma.ticketEvent.create).not.toHaveBeenCalled()
  })

  it('rejects cancelling a paid order — no ledger event written', async () => {
    const { SalesService } = require('@/lib/services/sales.service')

    mockPrisma.sale.findUnique.mockResolvedValue({
      businessId: 'biz-a',
      paymentStatus: 'COMPLETED',
      isPaid: true,
      status: 'COMPLETED',
    })

    await expect(
      SalesService.cancelSale('sale-cancel-1', { reason: 'x' }, 'biz-a')
    ).rejects.toThrow('Cannot cancel paid orders')

    await new Promise((r) => setImmediate(r))
    expect(mockPrisma.ticketEvent.create).not.toHaveBeenCalled()
  })
})
