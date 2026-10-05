/**
 * Capability Verification — reporting surfaces vs independently-computed truth
 * Replicates the exact Close Day query (post-fix) + payments analytics + ledger.
 */
import { prisma } from '../src/lib/prisma'
import { getBusinessDayBoundary } from '../src/lib/utils/timezone'
import { completedRevenueWhere } from '../src/lib/revenue/completed-revenue'

const DB = process.env.DATABASE_URL || ''
if (!DB.match(/127\.0\.0\.1:\d+\/imboni_rehearsal/)) {
  console.error('REFUSING: DATABASE_URL is not the disposable rehearsal DB')
  process.exit(1)
}

async function main() {
  const biz = await prisma.business.findFirst({ where: { name: { contains: 'DISPOSABLE' } } })
  const tz = biz!.timezone || 'Africa/Kigali'
  const { start: dayStart, end: dayEnd } = getBusinessDayBoundary(new Date(), tz)

  // Ground truth: all sales in business day
  const allSales = await prisma.sale.findMany({
    where: { businessId: biz!.id, createdAt: { gte: dayStart, lte: dayEnd } },
    select: { id: true, totalAmountCents: true, paymentStatus: true, paymentMethod: true, status: true },
  })
  const byStatus: Record<string, number> = {}
  for (const s of allSales) byStatus[s.paymentStatus] = (byStatus[s.paymentStatus] || 0) + 1
  console.log('=== GROUND TRUTH (all sales today) ===')
  console.log('   total sales:', allSales.length, '| by paymentStatus:', JSON.stringify(byStatus))

  const expectedRevenue = allSales
    .filter(s => s.paymentStatus === 'COMPLETED' || s.paymentStatus === 'PAID')
    .reduce((sum, s) => sum + s.totalAmountCents, 0)
  const expectedCount = allSales.filter(s => s.paymentStatus === 'COMPLETED' || s.paymentStatus === 'PAID').length
  const completedOnly = allSales.filter(s => s.paymentStatus === 'COMPLETED')
    .reduce((sum, s) => sum + s.totalAmountCents, 0)

  console.log('   expected canonical revenue (COMPLETED+PAID):', expectedRevenue, 'cents /', expectedCount, 'orders')
  console.log('   OLD buggy revenue (COMPLETED only):', completedOnly, 'cents — misses PAID:', expectedRevenue - completedOnly)

  // Close-day replication (post-fix query)
  const closeDaySales = await prisma.sale.findMany({
    where: { businessId: biz!.id, createdAt: { gte: dayStart, lte: dayEnd }, ...completedRevenueWhere() },
    select: { totalAmountCents: true },
  })
  const closeDayRevenue = closeDaySales.reduce((s, r) => s + r.totalAmountCents, 0)
  console.log('\n=== CLOSE DAY (post-fix query) ===')
  console.log('   revenue:', closeDayRevenue, '| orders:', closeDaySales.length, '| matches truth:', closeDayRevenue === expectedRevenue)

  // Ledger cross-check
  const ledger = await prisma.financialLedgerEntry.aggregate({
    where: { businessId: biz!.id, eventType: 'PAYMENT_SUCCESS', occurredAt: { gte: dayStart, lte: dayEnd } },
    _sum: { amountCents: true }, _count: { id: true },
  })
  console.log('   ledger PAYMENT_SUCCESS total:', ledger._sum.amountCents, '| entries:', ledger._count.id)
  console.log('   ledger vs sale truth delta:', (ledger._sum.amountCents || 0) - expectedRevenue)

  process.exit(0)
}
main().catch((e) => { console.error('FAILED:', e); process.exit(1) })
