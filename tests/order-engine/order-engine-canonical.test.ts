/**
 * G2-C — Canonical Order Engine Tests
 *
 * Encodes the locked policy invariants (FINANCIAL-POLICY-DECISIONS-LOCKED.md):
 *
 *   - One basket + one business config = one canonical basket economics,
 *     regardless of channel (QR / Staff / WhatsApp / add-on / pre-order).
 *   - Sale.totalAmountCents = basket economics ONLY. No Digital Payment
 *     Convenience Fee, no provider cost (PD-01 rail-only).
 *   - Tax/currency come from the Business record — never caller-supplied
 *     literals (PD-02).
 *   - The engine module contains no RWF/VAT literals (grep assertions below).
 */

import { readFileSync } from 'fs'
import { join } from 'path'

const mockPrisma = {
  business: {
    findUnique: jest.fn(),
  },
  menuItem: {
    findMany: jest.fn(),
  },
  sale: {
    create: jest.fn(),
  },
  customer: {
    upsert: jest.fn(),
  },
}

jest.mock('@/lib/prisma', () => ({ prisma: mockPrisma }))
jest.mock('@/lib/logger', () => ({
  logger: { child: () => ({ info: jest.fn(), error: jest.fn(), warn: jest.fn() }) },
}))

import {
  computeOrderEconomics,
  priceBasket,
  createOrder,
  OrderValidationError,
} from '@/lib/order-engine'

const RW_BUSINESS = {
  ownerId: 'owner-1',
  taxMode: 'INCLUSIVE',
  taxRate: 18,
  currency: 'RWF',
}

const MENU = [
  { id: 'mi-1', priceCents: 5000 },
  { id: 'mi-2', priceCents: 3000 },
]

const BASKET = [
  { menuItemId: 'mi-1', quantity: 2 }, // 10000
  { menuItemId: 'mi-2', quantity: 1 }, //  3000 — itemsCents 13000
]

beforeEach(() => {
  jest.clearAllMocks()
  mockPrisma.business.findUnique.mockResolvedValue(RW_BUSINESS)
  mockPrisma.menuItem.findMany.mockResolvedValue(MENU)
  mockPrisma.sale.create.mockImplementation(({ data }: any) => Promise.resolve({
    id: 'sale-1',
    ...data,
    items: data.items.create.map((i: any, n: number) => ({ id: `item-${n}`, ...i })),
  }))
})

describe('computeOrderEconomics (pure)', () => {
  const prices = new Map([['mi-1', 5000], ['mi-2', 3000]])

  it('INCLUSIVE 18% (Rwanda default): total = menu sum, tax carved out', () => {
    const e = computeOrderEconomics({
      items: BASKET, menuPriceById: prices,
      taxMode: 'INCLUSIVE', taxRate: 18, currency: 'RWF',
    })
    expect(e.itemsCents).toBe(13000)
    expect(e.totalCents).toBe(13000)
    expect(e.taxCents).toBe(Math.round(13000 * 18 / 118)) // 1983
    expect(e.subtotalCents).toBe(13000 - e.taxCents)
    expect(e.discountCents).toBe(0)
    expect(e.orderFeeCents).toBe(0)
  })

  it('EXCLUSIVE: tax added on top of the menu sum', () => {
    const e = computeOrderEconomics({
      items: BASKET, menuPriceById: prices,
      taxMode: 'EXCLUSIVE', taxRate: 18, currency: 'RWF',
    })
    expect(e.subtotalCents).toBe(13000)
    expect(e.taxCents).toBe(Math.round(13000 * 0.18)) // 2340
    expect(e.totalCents).toBe(15340)
  })

  it('respects arbitrary configured rates — no literal 18 or "VAT" assumption', () => {
    const e = computeOrderEconomics({
      items: BASKET, menuPriceById: prices,
      taxMode: 'EXCLUSIVE', taxRate: 15, currency: 'USD',
    })
    expect(e.taxCents).toBe(Math.round(13000 * 0.15))
    expect(e.currency).toBe('USD')
  })

  it('taxRate 0 produces no tax in either mode', () => {
    for (const taxMode of ['INCLUSIVE', 'EXCLUSIVE'] as const) {
      const e = computeOrderEconomics({
        items: BASKET, menuPriceById: prices,
        taxMode, taxRate: 0, currency: 'RWF',
      })
      expect(e.taxCents).toBe(0)
      expect(e.totalCents).toBe(13000)
    }
  })

  it('deposit = percentage of canonical total', () => {
    const e = computeOrderEconomics({
      items: BASKET, menuPriceById: prices,
      taxMode: 'INCLUSIVE', taxRate: 18, currency: 'RWF',
      requireDeposit: true, depositPercent: 50,
    })
    expect(e.depositCents).toBe(6500)
    expect(e.remainingCents).toBe(6500)
  })

  it('rejects empty baskets and non-positive quantities', () => {
    expect(() => computeOrderEconomics({
      items: [], menuPriceById: prices, taxMode: 'INCLUSIVE', taxRate: 18, currency: 'RWF',
    })).toThrow(OrderValidationError)
    expect(() => computeOrderEconomics({
      items: [{ menuItemId: 'mi-1', quantity: 0 }], menuPriceById: prices,
      taxMode: 'INCLUSIVE', taxRate: 18, currency: 'RWF',
    })).toThrow(OrderValidationError)
  })

  it('rejects items missing from the resolved price map', () => {
    expect(() => computeOrderEconomics({
      items: [{ menuItemId: 'unknown', quantity: 1 }], menuPriceById: prices,
      taxMode: 'INCLUSIVE', taxRate: 18, currency: 'RWF',
    })).toThrow(OrderValidationError)
  })

  it('invariant: total = subtotal − discount + tax + orderFee (both modes)', () => {
    for (const taxMode of ['INCLUSIVE', 'EXCLUSIVE'] as const) {
      const e = computeOrderEconomics({
        items: BASKET, menuPriceById: prices,
        taxMode, taxRate: 18, currency: 'RWF',
      })
      expect(e.totalCents).toBe(e.subtotalCents - e.discountCents + e.taxCents + e.orderFeeCents)
    }
  })

  it('invariant: increasing a quantity never decreases the total', () => {
    const small = computeOrderEconomics({
      items: [{ menuItemId: 'mi-1', quantity: 1 }], menuPriceById: prices,
      taxMode: 'EXCLUSIVE', taxRate: 18, currency: 'RWF',
    })
    const big = computeOrderEconomics({
      items: [{ menuItemId: 'mi-1', quantity: 5 }], menuPriceById: prices,
      taxMode: 'EXCLUSIVE', taxRate: 18, currency: 'RWF',
    })
    expect(big.totalCents).toBeGreaterThanOrEqual(small.totalCents)
  })
})

describe('priceBasket (business-config authority)', () => {
  it('reads tax mode/rate and currency from the Business record — not the caller', async () => {
    const e = await priceBasket({ businessId: 'biz-1', items: BASKET })
    expect(mockPrisma.business.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'biz-1' } })
    )
    expect(e.taxMode).toBe('INCLUSIVE')
    expect(e.taxRate).toBe(18)
    expect(e.currency).toBe('RWF')
    expect(e.totalCents).toBe(13000)
  })

  it('follows a different business configuration exactly', async () => {
    mockPrisma.business.findUnique.mockResolvedValue({
      ownerId: 'owner-1', taxMode: 'EXCLUSIVE', taxRate: 15, currency: 'USD',
    })
    const e = await priceBasket({ businessId: 'biz-2', items: BASKET })
    expect(e.totalCents).toBe(13000 + Math.round(13000 * 0.15))
    expect(e.currency).toBe('USD')
    expect(e.taxRate).toBe(15)
  })

  it('rejects cross-tenant or missing menu items', async () => {
    mockPrisma.menuItem.findMany.mockResolvedValue([MENU[0]])
    await expect(priceBasket({ businessId: 'biz-1', items: BASKET }))
      .rejects.toThrow('not found or unavailable')
  })
})

describe('createOrder (canonical persistence)', () => {
  const baseInput = (orderSource: any) => ({
    businessId: 'biz-1',
    items: BASKET,
    orderSource,
  })

  it('persists Sale.totalAmountCents = basket economics only (no fees)', async () => {
    const { sale, economics } = await createOrder(baseInput('WAITER_POS'))
    expect(sale.totalAmountCents).toBe(13000)
    expect(economics.orderFeeCents).toBe(0)
    expect(economics.discountCents).toBe(0)
    const data = mockPrisma.sale.create.mock.calls[0][0].data
    expect(data.paymentStatus).toBe('PENDING')
    expect(data.isPaid).toBe(false)
  })

  it('same basket + config → identical economics across all channels', async () => {
    const totals: number[] = []
    for (const source of ['QR_IN_VENUE', 'WAITER_POS', 'WHATSAPP', 'QR_REMOTE', 'POS']) {
      const { sale } = await createOrder(baseInput(source))
      totals.push(sale.totalAmountCents)
    }
    expect(new Set(totals).size).toBe(1)
    expect(totals[0]).toBe(13000)
  })

  it('channel is data (orderSource), never a pricing branch', async () => {
    await createOrder(baseInput('WHATSAPP'))
    const data = mockPrisma.sale.create.mock.calls[0][0].data
    expect(data.orderSource).toBe('WHATSAPP')
    expect(data.totalAmountCents).toBe(13000)
  })

  it('defaults to business owner when no acting user is supplied', async () => {
    await createOrder(baseInput('QR_IN_VENUE'))
    const data = mockPrisma.sale.create.mock.calls[0][0].data
    expect(data.userId).toBe('owner-1')
  })

  it('persists per-item prices resolved server-side', async () => {
    await createOrder(baseInput('POS'))
    const items = mockPrisma.sale.create.mock.calls[0][0].data.items.create
    expect(items[0].unitPriceCents).toBe(5000)
    expect(items[0].totalPriceCents).toBe(10000)
  })

  it('extraData carries channel-specific fields (add-on linkage)', async () => {
    await createOrder({
      ...baseInput('QR_IN_VENUE'),
      extraData: { isAddon: true, parentOrderId: 'parent-1', addedAt: new Date(0) },
    })
    const data = mockPrisma.sale.create.mock.calls[0][0].data
    expect(data.isAddon).toBe(true)
    expect(data.parentOrderId).toBe('parent-1')
  })

  it('precomputed economics are honored; currency normalized to business', async () => {
    const economics = await priceBasket({ businessId: 'biz-1', items: BASKET })
    const { sale, economics: used } = await createOrder({
      ...baseInput('QR_IN_VENUE'), precomputed: economics,
    })
    expect(sale.totalAmountCents).toBe(13000)
    expect(used.currency).toBe('RWF')
  })
})

describe('engine module has no Rwanda constants', () => {
  const src = readFileSync(join(__dirname, '../../src/lib/order-engine/index.ts'), 'utf8')

  it('contains no RWF literal', () => {
    expect(src.includes("'RWF'") || src.includes('"RWF"')).toBe(false)
  })

  it('contains no VAT literal (tax-terminology independent)', () => {
    expect(src).not.toMatch(/\bVAT\b/)
  })

  it('contains no hardcoded 18-percent tax literal', () => {
    expect(src).not.toMatch(/\b18\b/)
  })
})
