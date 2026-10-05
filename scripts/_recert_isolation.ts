/**
 * Re-certification: cross-tenant isolation via real service pathways.
 */
import { prisma } from '../src/lib/prisma'

const DB = process.env.DATABASE_URL || ''
if (!DB.match(/127\.0\.0\.1:\d+\/imboni_rehearsal/)) {
  console.error('REFUSING: not disposable DB'); process.exit(1)
}

async function main() {
  const bizA = await prisma.business.findFirst({ where: { name: { contains: 'DISPOSABLE' } } })
  const bizB = await prisma.business.findFirst({ where: { name: { contains: 'EMPTY' } } })
  if (!bizA || !bizB) throw new Error('fixtures missing')

  const reportsA = await prisma.intelligenceReport.findMany({ where: { businessId: bizA.id }, select: { id: true } })
  console.log('A intelligence reports:', reportsA.length)

  const { KitchenIntelligenceService } = await import('../src/lib/kitchen-intelligence/service')
  const ks = new KitchenIntelligenceService()
  for (const r of reportsA.slice(0, 3)) {
    const crossRead = await ks.getReportById(r.id, bizB.id)
    console.log('  B reads A report', r.id.slice(-8), '->', crossRead === null ? 'NULL (isolated)' : 'LEAK!!!')
  }
  const selfRead = reportsA[0] ? await ks.getReportById(reportsA[0].id, bizA.id) : null
  console.log('  A reads own report ->', selfRead ? 'OK' : 'null')

  // generateReport for B through real service → must be honest no-data, not A's data
  const { getBusinessDayBoundary } = await import('../src/lib/utils/timezone')
  const { start, end } = getBusinessDayBoundary(new Date(), 'Africa/Kigali')
  const period = { type: 'today' as const, label: 'Today', startTime: start.toISOString(), endTime: end.toISOString() }

  const kb = await ks.generateReport({ businessId: bizB.id, reportingPeriod: period } as any)
  console.log('  B kitchen generateReport:', kb.success, kb.error ?? '')

  const { MenuIntelligenceService } = await import('../src/lib/menu-intelligence/service')
  const ms = new MenuIntelligenceService()
  const mb = await ms.generateReport({ businessId: bizB.id, reportingPeriod: period } as any)
  console.log('  B menu generateReport:', mb.success, mb.error ?? '')

  // B's operational events must not include A's
  const { getOperationalEvents } = await import('../src/lib/intelligence/integration-helper')
  const evB = await getOperationalEvents({ businessId: bizB.id, timeRange: { start: period.startTime, end: period.endTime } } as any)
  const evA = await getOperationalEvents({ businessId: bizA.id, timeRange: { start: period.startTime, end: period.endTime } } as any)
  console.log('  operational events: A =', evA.length, '| B =', evB.length)
  const leak = evB.filter((e: any) => e.businessId === bizA.id).length
  console.log('  cross-tenant event leak into B:', leak)

  await prisma.$disconnect()
}
main().catch((e) => { console.error('FAILED:', e); process.exit(1) })
