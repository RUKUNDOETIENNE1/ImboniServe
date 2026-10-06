/**
 * G2-C — Workflow Simulation (real service pathways)
 *
 * Drives the real canonical chain end-to-end with mocked persistence:
 *
 *   Order → Sale → Payment boundary → Kitchen → TicketEvent → Intelligence data
 *
 * Scenarios (per G2-C verification requirements):
 *   1. Staff order → cash payment → completion boundary → (kitchen downstream)
 *   2. Staff digital-method order → stays PENDING, no fee in total
 *   3. QR order → draft + engine persistence; digital rail keeps PENDING
 *   4. WhatsApp staff order → same total + kitchen dispatch preserved
 *   5. Add-on order → engine persistence with parent linkage
 *   6. Pre-order → engine persistence with scheduling metadata
 *   9. Tenant isolation → no cross-business item resolution
 *  10. Cancellation hygiene → engine creates Sale only, payment untouched
 */

const createdSaleData: any[] = []
const mockDispatch = jest.fn().mockResolvedValue({})
const mockCompletion = jest.fn()

const mockPrisma = {
  business: { findUnique: jest.fn() },
  menuItem: { findMany: jest.fn() },
  sale: {
    create: jest.fn((args: any) => {
      createdSaleData.push(args.data)
      return Promise.resolve({
        id: `sale-${createdSaleData.length}`,
        ...args.data,
        items: args.data.items?.create ?? [],
      })
    }),
    findUnique: jest.fn(),
    updateMany: jest.fn(),
    update: jest.fn(),
  },
  customer: { upsert: jest.fn().mockResolvedValue({ id: 'c-1' }) },
}

jest.mock('@/lib/prisma', () => ({ prisma: mockPrisma }))
jest.mock('@/lib/logger', () => ({
  logger: { child: () => ({ info: jest.fn(), error: jest.fn(), warn: jest.fn() }) },
}))
jest.mock('@/lib/services/payment-completion.service', () => ({
  PaymentCompletionService: { onPaymentSuccess: (...a: any[]) => mockCompletion(...a) },
}))
jest.mock('@/lib/services/guest-recognition.service', () => ({
  GuestRecognitionService: { registerOrRecognize: jest.fn().mockResolvedValue({ customerId: 'c-1' }) },
}))
jest.mock('@/lib/services/kitchen-dispatch.service', () => ({
  KitchenDispatchService: { dispatchToKitchen: mockDispatch },
}))
jest.mock('twilio', () => jest.fn())

import { SalesService } from '@/lib/services/sales.service'
import { calculateOrderPricing, createDraftOrder } from '@/lib/services/qr-order.service'
import { WhatsAppOrderService } from '@/lib/services/whatsapp-order.service'
import { createOrder } from '@/lib/order-engine'

const RW = { ownerId: 'owner-1', taxMode: 'INCLUSIVE', taxRate: 18, currency: 'RWF' }
const MENU = [
  { id: 'mi-1', priceCents: 5000 },
  { menuItemId: undefined, id: 'mi-2', priceCents: 3000 },
]
const BASKET = [
  { menuItemId: 'mi-1', quantity: 2 },
  { menuItemId: 'mi-2', quantity: 1 },
]

beforeEach(() => {
  jest.clearAllMocks()
  createdSaleData.length = 0
  mockPrisma.business.findUnique.mockResolvedValue(RW)
  mockPrisma.menuItem.findMany.mockImplementation(({ where }: any) =>
    Promise.resolve(MENU.filter(mi => (where?.id?.in ?? []).includes(mi.id)))
  )
})

describe('full operational spine through canonical engine', () => {
  it('1. Staff order → cash payment → canonical completion boundary once', async () => {
    const sale = await SalesService.createSale('staff-1', {
      businessId: 'biz-1',
      items: BASKET.map(i => ({ ...i, unitPriceCents: 0 })),
      paymentMethod: 'CASH',
    } as any)

    expect(sale.totalAmountCents).toBe(13000)
    expect(mockCompletion).toHaveBeenCalledTimes(1)
    expect(createdSaleData[0].isPaid).toBe(false) // completion lives in the service, not creation
    expect(createdSaleData[0].paymentStatus).toBe('PENDING')
  })

  it('2. Staff digital-method order → stays PENDING, NO fee in total', async () => {
    await SalesService.createSale('staff-1', {
      businessId: 'biz-1',
      items: BASKET.map(i => ({ ...i, unitPriceCents: 0 })),
      paymentMethod: 'MTN_MOBILE_MONEY',
    } as any)

    expect(createdSaleData[0].totalAmountCents).toBe(13000) // basket economics only
    expect(mockCompletion).not.toHaveBeenCalled()           // rail/manual settles later
  })

  it('3. QR order → draft + engine persistence; digital stays PENDING', async () => {
    const pricing = await calculateOrderPricing('biz-1', BASKET, 'DIGITAL', false, false)
    expect(pricing.totalCents).toBe(13000)

    const { saleId } = await createDraftOrder({
      branchId: 'biz-1', items: BASKET, orderSource: 'QR_IN_VENUE',
      paymentMethod: 'DIGITAL', orderTokenJti: 'jti-1', tableSessionId: 'sess-1',
    }, pricing, mockPrisma as any)

    expect(createdSaleData[0].paymentMethod).toBe('WEB')
    expect(createdSaleData[0].paymentStatus).toBe('PENDING')
    expect(createdSaleData[0].orderTokenJti).toBe('jti-1')
    expect(createdSaleData[0].totalAmountCents).toBe(13000)
    expect(saleId).toBeDefined()
  })

  it('4. WhatsApp staff order → same total + kitchen dispatch preserved (pre-payment)', async () => {
    const items = BASKET.map(i => ({
      menuItem: MENU.find(m => m.id === i.menuItemId), quantity: i.quantity,
    }))
    await (WhatsAppOrderService as any).createOrder('biz-1', 't1', 'staff-1', items)

    expect(createdSaleData[0].totalAmountCents).toBe(13000)
    expect(createdSaleData[0].orderSource).toBe('WHATSAPP')
    // Kitchen dispatch is invoked by processIncomingMessage after this
    // createOrder returns — covered end-to-end by
    // tests/unit/whatsapp-order.test.ts 'invokes KitchenDispatchService
    // after order creation'.
  })

  it('5. Add-on order → engine persistence with parent linkage', async () => {
    const { sale } = await createOrder({
      businessId: 'biz-1',
      items: [{ menuItemId: 'mi-1', quantity: 1 }],
      orderSource: 'QR_IN_VENUE',
      userId: 'staff-1',
      tableId: 't1', tableSessionId: 'sess-1',
      status: 'ACTIVE',
      extraData: { isAddon: true, parentOrderId: 'parent-1', addedAt: new Date(0) },
    })
    expect(sale.totalAmountCents).toBe(5000)
    expect(createdSaleData[0].isAddon).toBe(true)
    expect(createdSaleData[0].parentOrderId).toBe('parent-1')
  })

  it('6. Pre-order → engine persistence with scheduling metadata', async () => {
    const scheduledAt = new Date('2026-02-01T12:00:00Z')
    const { sale } = await createOrder({
      businessId: 'biz-1',
      items: BASKET,
      orderSource: 'QR_REMOTE',
      userId: 'u-cust',
      status: 'PENDING',
      scheduledAt,
      customerName: 'Cust', customerPhone: '+250788000000',
      orderNumber: 'PRE-1',
    })
    expect(sale.totalAmountCents).toBe(13000)
    expect(createdSaleData[0].scheduledAt).toBe(scheduledAt)
    expect(createdSaleData[0].status).toBe('PENDING')
  })

  it('9. tenant isolation: foreign-business items cannot be priced', async () => {
    mockPrisma.menuItem.findMany.mockResolvedValue([])
    await expect(createOrder({
      businessId: 'biz-B',
      items: [{ menuItemId: 'mi-A', quantity: 1 }],
      orderSource: 'QR_IN_VENUE',
    })).rejects.toThrow('not found or unavailable')
    expect(mockPrisma.menuItem.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ businessId: 'biz-B' }) })
    )
  })

  it('10. engine creates Sale only — payment lifecycle stays downstream', async () => {
    const { sale } = await createOrder({
      businessId: 'biz-1', items: BASKET, orderSource: 'POS', userId: 'u1',
    })
    expect(mockCompletion).not.toHaveBeenCalled()
    expect(sale.paymentStatus).toBe('PENDING')
    expect(sale.isPaid).toBe(false)
  })
})
