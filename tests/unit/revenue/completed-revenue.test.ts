import fs from 'fs'
import path from 'path'
import {
  COMPLETED_PAYMENT_STATUSES,
  completedRevenueWhere,
  isCompletedRevenueSale,
} from '@/lib/revenue/completed-revenue'

describe('canonical completed revenue', () => {
  it('counts the normal PaymentCompletionService outcome (COMPLETED + isPaid)', () => {
    expect(isCompletedRevenueSale({ paymentStatus: 'COMPLETED' })).toBe(true)
  })

  it('counts tap-and-leave finalization (PAID)', () => {
    expect(isCompletedRevenueSale({ paymentStatus: 'PAID' })).toBe(true)
  })

  it.each(['PENDING', 'INITIATED', 'FAILED', 'EXPIRED', 'CANCELLED', 'REFUNDED'])(
    'does not count %s as revenue',
    (status) => {
      expect(isCompletedRevenueSale({ paymentStatus: status })).toBe(false)
    }
  )

  it('does not count draft/unknown/missing status', () => {
    expect(isCompletedRevenueSale({ paymentStatus: null })).toBe(false)
    expect(isCompletedRevenueSale({})).toBe(false)
  })

  it('exposes a prisma where fragment equal to the status set', () => {
    expect(completedRevenueWhere()).toEqual({ paymentStatus: { in: ['COMPLETED', 'PAID'] } })
    expect(COMPLETED_PAYMENT_STATUSES).toEqual(['COMPLETED', 'PAID'])
  })

  it('returns a fresh array so callers cannot mutate the canonical set', () => {
    completedRevenueWhere().paymentStatus.in.push('PENDING')
    expect(COMPLETED_PAYMENT_STATUSES).toEqual(['COMPLETED', 'PAID'])
  })

  describe('reporting surfaces use the canonical predicate', () => {
    const read = (f: string) => fs.readFileSync(path.join(process.cwd(), f), 'utf8')
    it.each([
      'src/pages/api/analytics/payments.ts',
      'src/pages/api/analytics/peak-hours.ts',
      'src/pages/api/analytics/menu-performance.ts',
      'src/pages/api/dashboard/stats.ts',
      'src/pages/api/dashboard/sales-chart.ts',
      'src/lib/services/report.service.ts',
    ])('%s', (f) => {
      expect(read(f)).toContain('completedRevenueWhere()')
    })

    it("Payment Analytics no longer filters on the tap-and-leave-only 'PAID' literal", () => {
      expect(read('src/pages/api/analytics/payments.ts')).not.toMatch(/paymentStatus:\s*'PAID'/)
    })
  })
})
