/**
 * Capability Blocker Verification — Kitchen/Menu builders + ITEM_CREATED.
 * Runs the real service pathway against the disposable rehearsal DB and
 * asserts every emitted value derives from staged operational data.
 */
import { prisma } from '../src/lib/prisma'
import { createKitchenIntelligenceService } from '../src/lib/kitchen-intelligence'
import { createMenuIntelligenceService } from '../src/lib/menu-intelligence'
import { getBusinessDayBoundary } from '../src/lib/utils/timezone'

const DB = process.env.DATABASE_URL || ''
if (!DB.match(/127\.0\.0\.1:\d+\/imboni_rehearsal/)) {
  console.error('REFUSING: DATABASE_URL is not the disposable rehearsal DB')
  process.exit(1)
}

const DEMO = ['Grilled Ribeye', 'House Burger', 'Pasta Carbonara', 'Fish of the Day', 'Lamb Chops', 'French Fries', 'House Salad', 'Grill', 'Fryer', 'Cold Kitchen', 'Dessert']

function allStrings(v: unknown, acc: string[] = []): string[] {
  if (typeof v === 'string') acc.push(v)
  else if (Array.isArray(v)) v.forEach((x) => allStrings(x, acc))
  else if (v && typeof v === 'object') Object.values(v).forEach((x) => allStrings(x, acc))
  return acc
}

async function main() {
  const bizA = await prisma.business.findFirst({ where: { name: { contains: 'DISPOSABLE' } } })
  const bizB = await prisma.business.findFirst({ where: { name: { contains: 'EMPTY' } } })
  if (!bizA || !bizB) throw new Error('missing fixtures')
  const tz = bizA.timezone || 'Africa/Kigali'
  const { start, end } = getBusinessDayBoundary(new Date(), tz)
  const period = { type: 'today' as const, label: 'Today', startTime: start.toISOString(), endTime: end.toISOString() }

  const realItems = await prisma.saleItem.findMany({
    where: { sale: { businessId: bizA.id } },
    select: { menuItem: { select: { name: true } } },
  })
  const realNames = new Set(realItems.map((i) => i.menuItem?.name).filter(Boolean) as string[])
  console.log('Real staged item names:', [...realNames])
  const realStations = await prisma.station.findMany({ where: { businessId: bizA.id }, select: { name: true } })
  console.log('Real staged stations:', realStations.map((s) => s.name))

  console.log('\n=== KITCHEN INTELLIGENCE (real pathway) ===')
  const ki = createKitchenIntelligenceService()
  const kres = await ki.generateReport({ businessId: bizA.id, reportingPeriod: period, includeHistorical: true } as any)
  console.log('   success:', kres.success, '| error:', kres.error)
  if (kres.report) {
    const r: any = kres.report
    console.log('   operationalScore:', r.overview.operationalScore, '| ordersProcessed:', r.overview.ordersProcessed, '| confidence:', r.confidence)
    console.log('   stationHealth:', JSON.stringify(r.stationHealth.map((s: any) => ({ name: s.stationName, prep: s.averagePreparation, orders: s.evidenceCount }))))
    console.log('   fastestRecipes:', JSON.stringify(r.recipePerformance.fastestRecipes.map((x: any) => x.recipeName)))
    console.log('   issues:', r.issues.length, '| highlights:', r.highlights.length, '| bottlenecks:', r.bottlenecks.length)
    const leaked = DEMO.filter((d) => allStrings(r).some((s) => s.includes(d)))
    console.log('   DEMO-VALUE LEAK:', leaked.length ? leaked : 'NONE')
    const unknownDishes = allStrings(r.recipePerformance).filter((s) => /Burger|Fries|Pizza|Salad|Chicken|Beef/i.test(s) && ![...realNames].some((rn) => s.includes(rn)))
    console.log('   UNKNOWN DISH LEAK:', unknownDishes.length ? unknownDishes : 'NONE')
  }

  console.log('\n=== KITCHEN INTELLIGENCE (empty business — honest no-data) ===')
  const kresB = await ki.generateReport({ businessId: bizB.id, reportingPeriod: period } as any)
  console.log('   success:', kresB.success, '| error:', kresB.error)

  console.log('\n=== MENU INTELLIGENCE (real pathway) ===')
  const mi = createMenuIntelligenceService()
  const mres = await mi.generateReport({ businessId: bizA.id, reportingPeriod: period } as any)
  console.log('   success:', mres.success, '| error:', mres.error)
  if (mres.report) {
    const r: any = mres.report
    console.log('   popularItems:', JSON.stringify(r.overview.popularItems))
    console.log('   mostOrdered:', JSON.stringify(r.topPerforming.mostOrdered.map((d: any) => `${d.dishName}:${d.orderCount}`)))
    console.log('   cancelledDishes:', JSON.stringify(r.cancellationAnalysis.cancelledDishes.map((d: any) => `${d.dishName}:${d.cancellationCount}`)))
    console.log('   confidence:', r.confidence, '| evidenceCount:', r.evidenceCount)
    const leaked = DEMO.filter((d) => allStrings(r).some((s) => s.includes(d)))
    console.log('   DEMO-VALUE LEAK:', leaked.length ? leaked : 'NONE')
    const named = [
      ...r.overview.popularItems,
      ...r.topPerforming.mostOrdered.map((d: any) => d.dishName),
      ...r.cancellationAnalysis.cancelledDishes.map((d: any) => d.dishName),
    ]
    const unknown = named.filter((n: string) => !realNames.has(n))
    console.log('   UNKNOWN DISH LEAK:', unknown.length ? unknown : 'NONE')
  }

  console.log('\n=== MENU INTELLIGENCE (empty business) ===')
  const mresB = await mi.generateReport({ businessId: bizB.id, reportingPeriod: period } as any)
  console.log('   success:', mresB.success, '| error:', mresB.error)

  console.log('\n=== ITEM_CREATED — real pathway check ===')
  // NEW is a birth state: dispatch sets itemStatus='NEW' and emits ITEM_ROUTED.
  // A transition INTO NEW is only valid from null and no real pathway performs it.
  // Verify: (a) no ITEM_CREATED in the enum, (b) transitions no longer attempt it,
  // (c) a null-status item transition to NEW succeeds without silently failing.
  const enumCheck = await prisma.$queryRaw<any[]>`
    SELECT enumlabel FROM pg_enum e JOIN pg_type t ON e.enumtypid = t.oid WHERE t.typname = 'TicketEventType' ORDER BY enumlabel`
  console.log('   DB enum:', enumCheck.map((r) => r.enumlabel).join(', '))
  const hasItemCreated = enumCheck.some((r) => r.enumlabel === 'ITEM_CREATED')
  console.log('   ITEM_CREATED in enum:', hasItemCreated)

  const { SaleItemStatusService } = await import('../src/lib/services/sale-item-status.service')
  // Find an item and attempt the only reachable NEW transition (from null) via the real service.
  const nullItem = await prisma.saleItem.findFirst({ where: { sale: { businessId: bizA.id }, itemStatus: null } })
  if (nullItem) {
    const before = await prisma.ticketEvent.count({ where: { saleItemId: nullItem.id } })
    const res = await SaleItemStatusService.transition({ saleItemId: nullItem.id, newStatus: 'NEW', actorUserId: null } as any)
    const after = await prisma.ticketEvent.count({ where: { saleItemId: nullItem.id } })
    console.log('   null→NEW transition success:', res.success, '| events written:', after - before, '(expected 0 — NEW is birth state)')
  } else {
    console.log('   no null-status item exists — confirming NEW is unreachable via a real transition attempt')
    const item = await prisma.saleItem.findFirst({ where: { sale: { businessId: bizA.id }, itemStatus: { not: null } } })
    if (item) {
      try {
        await SaleItemStatusService.transition({ saleItemId: item.id, newStatus: 'NEW', actorUserId: null } as any)
        console.log('   transition existing item → NEW: UNEXPECTEDLY ALLOWED')
      } catch (e: any) {
        console.log('   transition existing item → NEW rejected by state machine:', e.code ?? e.message)
      }
    }
  }
  const ledgerTypes = await prisma.ticketEvent.groupBy({ by: ['eventType'], where: { sale: { businessId: bizA.id } }, _count: true })
  console.log('   Ledger event types (staged):', JSON.stringify(ledgerTypes.map((t) => `${t.eventType}:${t._count}`)))

  await prisma.$disconnect()
}

main().catch((e) => { console.error('FAILED:', e); process.exit(1) })
