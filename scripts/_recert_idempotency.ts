/**
 * Re-certification: idempotency + financial truth + copilot + briefing.
 */
import { prisma } from '../src/lib/prisma'
import { getOrGenerateReport, getOperationalEvents } from '../src/lib/intelligence/integration-helper'
import { getBusinessDayBoundary } from '../src/lib/utils/timezone'
import { completedRevenueWhere } from '../src/lib/revenue/completed-revenue'

const DB = process.env.DATABASE_URL || ''
if (!DB.match(/127\.0\.0\.1:\d+\/imboni_rehearsal/)) {
  console.error('REFUSING: not disposable DB'); process.exit(1)
}

async function main() {
  const bizA = await prisma.business.findFirst({ where: { name: { contains: 'DISPOSABLE' } } })
  const bizB = await prisma.business.findFirst({ where: { name: { contains: 'EMPTY' } } })
  if (!bizA || !bizB) throw new Error('missing fixtures')
  const { start, end } = getBusinessDayBoundary(new Date(), bizA.timezone || 'Africa/Kigali')
  const range = { start: start.toISOString(), end: end.toISOString() }

  console.log('=== IDEMPOTENCY: report regeneration ===')
  const events = await getOperationalEvents({ businessId: bizA.id, timeRange: range } as any)
  const before = await prisma.intelligenceReport.count({ where: { businessId: bizA.id } })
  const r1 = await getOrGenerateReport({ businessId: bizA.id, timeRange: range } as any, {} as any, events)
  const mid = await prisma.intelligenceReport.count({ where: { businessId: bizA.id } })
  const r2 = await getOrGenerateReport({ businessId: bizA.id, timeRange: range } as any, {} as any, events)
  const after = await prisma.intelligenceReport.count({ where: { businessId: bizA.id } })
  console.log(`   report rows: ${before} -> ${mid} -> ${after}`)
  console.log(`   r1.id === r2.id: ${r1?.id === r2?.id} (${r1?.id} vs ${r2?.id})`)
  const kc = await prisma.knowledgeEntry.count({ where: { businessId: bizA.id } })
  console.log(`   knowledge rows after 2 generations: ${kc}`)

  console.log('\n=== FINANCIAL TRUTH: canonical predicate ===')
  const canonical = await prisma.sale.aggregate({
    where: { businessId: bizA.id, ...completedRevenueWhere(), updatedAt: { gte: start, lte: end } },
    _sum: { totalAmountCents: true }, _count: true,
  })
  const completedOnly = await prisma.sale.aggregate({
    where: { businessId: bizA.id, paymentStatus: 'COMPLETED', updatedAt: { gte: start, lte: end } },
    _sum: { totalAmountCents: true }, _count: true,
  })
  const paidOnly = await prisma.sale.aggregate({
    where: { businessId: bizA.id, paymentStatus: 'PAID', updatedAt: { gte: start, lte: end } },
    _sum: { totalAmountCents: true }, _count: true,
  })
  console.log(`   canonical {COMPLETED,PAID}: ${canonical._sum.totalAmountCents} cents / ${canonical._count} sales`)
  console.log(`   COMPLETED only: ${completedOnly._sum.totalAmountCents} / ${completedOnly._count}`)
  console.log(`   PAID only: ${paidOnly._sum.totalAmountCents} / ${paidOnly._count}`)

  console.log('\n=== COPILOT (real pathway) ===')
  const { createAICopilotService } = await import('../src/lib/ai-copilot')
  const copilot = createAICopilotService()
  for (const [tag, biz] of [['A', bizA], ['B-empty', bizB]] as const) {
    const res = await copilot.processMessage({
      message: 'What was my completion rate today?',
      context: { currentRestaurant: biz.id },
    } as any)
    console.log(`   ${tag}: success=${res.success} confidence=${res.message?.confidence}`)
    console.log(`   ${tag} answer:`, JSON.stringify(res.message?.content).slice(0, 300))
    console.log(`   ${tag} evidence: ${res.message?.evidence?.length ?? 0} item(s)`)
  }

  console.log('\n=== DAILY BRIEFING (real pathway) ===')
  const { getDailyBriefingView } = await import('../src/lib/daily-briefings/pilot-view')
  for (const [tag, biz] of [['A', bizA], ['B-empty', bizB]] as const) {
    const v = await getDailyBriefingView({ businessId: biz.id, period: 'today' })
    console.log(`   ${tag}:`, JSON.stringify(v).slice(0, tag === 'A' ? 1600 : 400))
  }

  await prisma.$disconnect()
}
main().catch((e) => { console.error('FAILED:', e); process.exit(1) })
