/**
 * Pricing consistency tests (WS-A).
 *
 * Pins the approved commercial policy on the customer-facing display config:
 *   1. Annual = monthly x 0.8  ->  exactly a 20% annual discount.
 *   2. annualTotal = annualMonthly x 12.
 *   3. Monthly is the standard (higher) price; annual is never >= monthly.
 *
 * Note: the DB seed (engine/charge source) is intentionally NOT asserted here —
 * its values are subject to the founder price-set decision (see
 * IMBONISERVE-WSA-PRICING-RECONCILIATION-IMPLEMENTATION-REPORT.md §Decision).
 */
import { PRICING_PLANS } from '@/config/pricing'

describe('pricing consistency (approved commercial policy)', () => {
  const priced = PRICING_PLANS.filter(
    (p) => p.monthlyPriceRWF != null && p.annualMonthlyRWF != null && p.annualTotalRWF != null
  )

  it('four tiers carry published monthly/annual prices; Enterprise is a custom-quote tier', () => {
    expect(priced.length).toBe(4)
    expect(PRICING_PLANS.map((p) => p.code)).toEqual(
      expect.arrayContaining(['STARTER', 'PROFESSIONAL', 'BUSINESS', 'PREMIUM', 'ENTERPRISE'])
    )
    const enterprise = PRICING_PLANS.find((p) => p.code === 'ENTERPRISE')
    expect(enterprise?.monthlyPriceRWF).toBeNull()
    expect(enterprise?.annualTotalRWF).toBeNull()
  })

  it('annual monthly amount equals monthly amount discounted by exactly 20% (±1 RWF rounding)', () => {
    for (const p of priced) {
      const monthly = p.monthlyPriceRWF as number
      const annualMonthly = p.annualMonthlyRWF as number
      const expected = Math.round((monthly * 0.8) * 100) / 100
      expect(Math.abs(annualMonthly - expected)).toBeLessThanOrEqual(1)
    }
  })

  it('annual total equals annual monthly x 12', () => {
    for (const p of priced) {
      expect(p.annualTotalRWF).toBe((p.annualMonthlyRWF as number) * 12)
    }
  })

  it('monthly price is strictly greater than the annual monthly amount (discount, not premium)', () => {
    for (const p of priced) {
      expect((p.monthlyPriceRWF as number)).toBeGreaterThan(p.annualMonthlyRWF as number)
    }
  })

  it('approved commercial baseline values are pinned (founder table, 2026-12-28)', () => {
    const byCode = Object.fromEntries(PRICING_PLANS.map((p) => [p.code, p]))
    expect(byCode['STARTER']).toMatchObject({ monthlyPriceRWF: 15000, annualMonthlyRWF: 12000, annualTotalRWF: 144000 })
    expect(byCode['PROFESSIONAL']).toMatchObject({ monthlyPriceRWF: 31250, annualMonthlyRWF: 25000, annualTotalRWF: 300000 })
    expect(byCode['BUSINESS']).toMatchObject({ monthlyPriceRWF: 75000, annualMonthlyRWF: 60000, annualTotalRWF: 720000 })
    expect(byCode['PREMIUM']).toMatchObject({ monthlyPriceRWF: 250000, annualMonthlyRWF: 200000, annualTotalRWF: 2400000 })
    expect(byCode['ENTERPRISE']).toMatchObject({ monthlyPriceRWF: null, annualTotalRWF: null })
  })

  it('effective discount percentage is 20% for every tier', () => {
    for (const p of priced) {
      const monthly = p.monthlyPriceRWF as number
      const annualMonthly = p.annualMonthlyRWF as number
      const discount = ((monthly - annualMonthly) / monthly) * 100
      expect(Math.abs(discount - 20)).toBeLessThanOrEqual(0.5)
    }
  })

  it('no tier advertises a founding-member discount', () => {
    for (const p of PRICING_PLANS) {
      const blob = JSON.stringify(p).toLowerCase()
      expect(blob).not.toMatch(/founding|50% lifetime|lifetime discount/)
    }
  })
})