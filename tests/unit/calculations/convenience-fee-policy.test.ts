/**
 * PD-01 — Digital Payment Convenience Fee regression coverage
 *
 * Locked rule: fee = applicable amount × 5%, rounded to integer RWF.
 * NO minimum, NO maximum. Applies only on actual supported digital rails
 * (WEB / MTN_MOBILE_MONEY / AIRTEL_MONEY) — never on CASH, BANK_TRANSFER,
 * or staff/manual confirmation.
 *
 * The ~3% InTouch provider processing cost is separate settlement/
 * reconciliation data — it must never appear as a customer-facing charge.
 */

import { calculateConvenienceFee } from '@/lib/pricing/fee-calculator'
import { FEE_CONFIG } from '@/lib/pricing/fee-config'

describe('Digital Payment Convenience Fee — flat 5%, no caps (PD-01 locked)', () => {
  const cases: Array<[number, number]> = [
    // [order amount RWF, expected fee RWF]
    [2000, 100],     //  5% = 100
    [10000, 500],    //  5% = 500
    [70000, 3500],   //  5% = 3,500
    [100000, 5000],  //  5% = 5,000
    [200000, 10000], //  5% = 10,000 — no max cap
  ]

  test.each(cases)('RWF %i → fee RWF %i (exactly 5%%)', (amount, expected) => {
    for (const method of ['MTN_MOBILE_MONEY', 'AIRTEL_MONEY', 'WEB'] as const) {
      const r = calculateConvenienceFee(amount, method, true, 0)
      expect(r.feeApplied).toBe(true)
      expect(r.convenienceFee).toBe(expected)
      expect(r.total).toBe(amount + expected)
    }
  })

  it('small order is NOT floored to a minimum (118 RWF → 6, not 218)', () => {
    const r = calculateConvenienceFee(118, 'MTN_MOBILE_MONEY', true, 0)
    expect(r.feeApplied).toBe(true)
    expect(r.convenienceFee).toBe(6) // 118 * 0.05 = 5.9 → round → 6
    expect(r.total).toBe(124)
  })

  it('very small order rounds honestly (20 RWF → 1)', () => {
    const r = calculateConvenienceFee(20, 'AIRTEL_MONEY', true, 0)
    expect(r.convenienceFee).toBe(1)
  })

  it('no digital payment → no fee (CASH, BANK_TRANSFER, OTHER)', () => {
    for (const method of ['CASH', 'BANK_TRANSFER', 'OTHER'] as const) {
      const r = calculateConvenienceFee(10000, method, true, 0)
      expect(r.feeApplied).toBe(false)
      expect(r.convenienceFee).toBe(0)
      expect(r.total).toBe(10000)
    }
  })

  it('FEE_CONFIG no longer carries min/max caps', () => {
    const cfg = FEE_CONFIG.digitalPayment as any
    expect(cfg.minFee).toBeUndefined()
    expect(cfg.maxFee).toBeUndefined()
    expect(cfg.percent).toBe(5.0)
  })

  it('invariant: fee always equals round(amount × 5%) across the range', () => {
    for (const amount of [1, 7, 50, 118, 250, 999, 4321, 65000, 199999, 500000]) {
      const r = calculateConvenienceFee(amount, 'WEB', true, 0)
      expect(r.convenienceFee).toBe(Math.round(amount * 0.05))
    }
  })
})
