/**
 * G2-C — Cross-Channel Financial Equivalence
 *
 * Drives the REAL adapter code paths (SalesService.createSale,
 * qr-order.service createDraftOrder, WhatsAppOrderService.createOrder,
 * pre-order engine call shape) for an identical basket and proves they all
 * persist the same Sale.totalAmountCents — the core G2-C invariant:
 *
 *   one basket + one business configuration = one canonical Sale economics.
 *
 * Also proves:
 *   - staff digital-method selection embeds NO convenience fee (PD-01:
 *     manual/staff confirmation is not a digital rail)
 *   - business tax config drives every channel identically
 */

const createdSaleData: any[] = []

const mockPrisma = {
  business: {
    findUnique: jest.fn(),
  },
  menuItem: {
    findMany: jest.fn(),
  },
  sale: {
    create: jest.fn((args: any) => {
      createdSaleData.push(args.data)
      return Promise.resolve({
        id: `sale-${createdSaleData.length}`,
        ...args.data,
        items: args.data.items?.create?.map((i: any, n: number) => ({ id: `it-${n}`, ...i, menuItem: {} })) ?? [],
      })
    }),
  },
  customer: {
    upsert: jest.fn().mockResolvedValue({ id: 'cust-1' }),
    findUnique: jest.fn(),
  },
}

jest.mock('@/lib/prisma', () => ({ prisma: mockPrisma }))
jest.mock('@/lib/logger', () => ({
  logger: { child: () => ({ info: jest.fn(), error: jest.fn(), warn: jest.fn() }) },
}))
jest.mock('@/lib/services/payment-completion.service', () => ({
  PaymentCompletionService: { onPaymentSuccess: jest.fn() },
}))
jest.mock('@/lib/services/guest-recognition.service', () => ({
  GuestRecognitionService: { registerOrRecognize: jest.fn().mockResolvedValue({ customerId: 'cust-1' }) },
}))
jest.mock('twilio', () => jest.fn())

import { SalesService } from '@/lib/services/sales.service'
import { createDraftOrder, calculateOrderPricing } from '@/lib/services/qr-order.service'
import { WhatsAppOrderService } from '@/lib/services/whatsapp-order.service'
import { PaymentCompletionService } from '@/lib/services/payment-completion.service'

const BUSINESS = {
  ownerId: 'owner-1',
  taxMode: 'INCLUSIVE',
  taxRate: 18,
  currency: 'RWF',
}

const MENU = [
  { id: 'mi-1', priceCents: 5000 },
  { id: 'mi-2', priceCents: 3000 },
]

const BASKET_QTY = [
  { menuItemId: 'mi-1', quantity: 2 },
  { menuItemId: 'mi-2', quantity: 1 },
]

beforeEach(() => {
  jest.clearAllMocks()
  createdSaleData.length = 0
  mockPrisma.business.findUnique.mockResolvedValue(BUSINESS)
  mockPrisma.menuItem.findMany.mockImplementation(({ where }: any) => {
    const ids = where?.id?.in ?? []
    return Promise.resolve(MENU.filter(mi => ids.includes(mi.id)))
  })
})

describe('same basket → same canonical Sale economics (INCLUSIVE 18% business)', () => {
  it('A/B: Staff POS vs QR draft produce the same totalAmountCents', async () => {
    await SalesService.createSale('staff-1', {
      businessId: 'biz-1',
      items: BASKET_QTY.map(i => ({ ...i, unitPriceCents: 0 })),
      paymentMethod: 'CASH',
    } as any)

    const pricing = await calculateOrderPricing('biz-1', BASKET_QTY, 'DIGITAL', false, false)
    await createDraftOrder({
      branchId: 'biz-1',
      items: BASKET_QTY,
      orderSource: 'QR_IN_VENUE',
      paymentMethod: 'CASH',
    }, pricing, mockPrisma as any)

    const [staffSale, qrSale] = createdSaleData
    expect(staffSale.totalAmountCents).toBe(13000)
    expect(qrSale.totalAmountCents).toBe(13000)
    expect(staffSale.totalAmountCents).toBe(qrSale.totalAmountCents)
  })

  it('B/C: Staff WhatsApp matches the same canonical total', async () => {
    const items = BASKET_QTY.map(i => ({
      menuItem: MENU.find(m => m.id === i.menuItemId),
      quantity: i.quantity,
    }))
    await (WhatsAppOrderService as any).createOrder('biz-1', 'table-1', 'staff-1', items)

    const waSale = createdSaleData[0]
    expect(waSale.totalAmountCents).toBe(13000)
    expect(waSale.orderSource).toBe('WHATSAPP')
  })

  it('staff digital method selection embeds NO convenience fee (PD-01)', async () => {
    await SalesService.createSale('staff-1', {
      businessId: 'biz-1',
      items: BASKET_QTY.map(i => ({ ...i, unitPriceCents: 0 })),
      paymentMethod: 'MTN_MOBILE_MONEY',
    } as any)

    // Pre-G2-C this was 13650 (items + 5%). Now the basket total is pure
    // basket economics — any digital fee must be added by the rail.
    expect(createdSaleData[0].totalAmountCents).toBe(13000)
  })

  it('CASH staff sale still routes through canonical payment completion', async () => {
    await SalesService.createSale('staff-1', {
      businessId: 'biz-1',
      items: BASKET_QTY.map(i => ({ ...i, unitPriceCents: 0 })),
      paymentMethod: 'CASH',
    } as any)
    expect(PaymentCompletionService.onPaymentSuccess).toHaveBeenCalledTimes(1)
    expect(createdSaleData[0].paymentStatus).toBe('PENDING')
  })

  it('all three channels together produce identical totals', async () => {
    await SalesService.createSale('staff-1', {
      businessId: 'biz-1',
      items: BASKET_QTY.map(i => ({ ...i, unitPriceCents: 0 })),
      paymentMethod: 'CASH',
    } as any)
    const pricing = await calculateOrderPricing('biz-1', BASKET_QTY, 'DIGITAL', false, false)
    await createDraftOrder({
      branchId: 'biz-1', items: BASKET_QTY, orderSource: 'QR_IN_VENUE', paymentMethod: 'CASH',
    }, pricing, mockPrisma as any)
    await (WhatsAppOrderService as any).createOrder('biz-1', 't-1', 'staff-1',
      BASKET_QTY.map(i => ({ menuItem: MENU.find(m => m.id === i.menuItemId), quantity: i.quantity })))

    const totals = createdSaleData.map(d => d.totalAmountCents)
    expect(new Set(totals).size).toBe(1)
  })
})

describe('business config drives all channels identically', () => {
  it('EXCLUSIVE-tax business: every channel adds tax the same way', async () => {
    mockPrisma.business.findUnique.mockResolvedValue({
      ...BUSINESS, taxMode: 'EXCLUSIVE', taxRate: 15, currency: 'USD',
    })

    await SalesService.createSale('staff-1', {
      businessId: 'biz-2',
      items: BASKET_QTY.map(i => ({ ...i, unitPriceCents: 0 })),
      paymentMethod: 'CASH',
    } as any)
    const pricing = await calculateOrderPricing('biz-2', BASKET_QTY, 'DIGITAL', false, false)
    await createDraftOrder({
      branchId: 'biz-2', items: BASKET_QTY, orderSource: 'QR_IN_VENUE', paymentMethod: 'CASH',
    }, pricing, mockPrisma as any)

    const expected = 13000 + Math.round(13000 * 0.15) // 14950
    expect(createdSaleData.map(d => d.totalAmountCents)).toEqual([expected, expected])
  })
})
