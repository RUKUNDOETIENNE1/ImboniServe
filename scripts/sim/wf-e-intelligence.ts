/**
 * WORKFLOW E — INTELLIGENCE PROPAGATION over today's real simulated activity.
 *
 * TicketEvent + Sale (workflows A–D, channels) → operational-source → HIE →
 * IntelligenceReport → KnowledgeEntry (IKB) → Daily Briefing → Copilot.
 */
import { prisma, section, check, ok, fail, show } from './_lib'
import { loadOperationalEvents } from '../../src/lib/intelligence/operational-source'
import { getOrGenerateReport, getCachedReport, createPersistentKnowledgeBase } from '../../src/lib/intelligence/integration-helper'
import { getDailyBriefingView } from '../../src/lib/daily-briefings/pilot-view'
import { createKitchenIntelligenceService } from '../../src/lib/kitchen-intelligence'
import { createMenuIntelligenceService } from '../../src/lib/menu-intelligence'
import { createPortfolioIntelligenceService } from '../../src/lib/multi-location-intelligence'
import { createServiceIntelligence } from '../../src/lib/service-intelligence/v2'
import { transformTicketEvents } from '../../src/lib/service-replay/transformer'
import { createAICopilotService } from '../../src/lib/ai-copilot/service'
import { getBusinessDayBoundary } from '../../src/lib/utils/timezone'

async function main() {
  const simBiz = await prisma.business.findFirst({ where: { name: { startsWith: 'SIM BUSINESS' } }, orderBy: { createdAt: 'desc' } })
  const bizB = await prisma.business.findFirst({ where: { name: { contains: 'EMPTY' } } })
  if (!simBiz || !bizB) throw new Error('fixtures missing')
  const bizId = simBiz.id
  const tz = simBiz.timezone || 'Africa/Kigali'
  const { start, end } = getBusinessDayBoundary(new Date(), tz)
  const timeRange = { start: start.toISOString(), end: end.toISOString() }
  const period = { type: 'today' as const, label: 'Today', startTime: timeRange.start, endTime: timeRange.end }

  // ──────────────────────────────────────────────────────────────────────────
  section('E1 — OPERATIONAL SOURCE: TicketEvent + Sale → OperationalEvent[]')
  // ──────────────────────────────────────────────────────────────────────────
  const events = await loadOperationalEvents({ businessId: bizId, timeRange })
  const types = events.reduce((m: any, e: any) => { m[e.type] = (m[e.type] || 0) + 1; return m }, {})
  check(events.length > 0, 'operational source returns sim-day events', { count: events.length, types })
  check(events.every((e: any) => (e as any).businessId === bizId || !(e as any).businessId), 'events scoped to sim business')

  // ──────────────────────────────────────────────────────────────────────────
  section('E2 — HIE → persisted IntelligenceReport → IKB (idempotent)')
  // ──────────────────────────────────────────────────────────────────────────
  const ctx = { businessId: bizId, timeRange: { ...timeRange, label: 'Today', durationMinutes: 1440 }, timezone: tz, locale: 'en-RW', scope: { scoring: true, problems: true, highlights: true, patterns: true, recommendations: true } }
  const report = await getOrGenerateReport({ businessId: bizId, type: 'service_ops', timeRange, forceRegenerate: true }, ctx, events)
  check(!!report, 'HIE generated a report from real sim events', report ? { confidence: (report as any).confidence?.overall } : null)
  const row = await prisma.intelligenceReport.findFirst({ where: { businessId: bizId, type: 'service_ops' }, orderBy: { generatedAt: 'desc' } })
  check(!!row, 'IntelligenceReport persisted', row ? { id: row.id.slice(0, 20), evidence: row.evidenceCount } : null)
  const keCount = await prisma.knowledgeEntry.count({ where: { businessId: bizId } })
  check(keCount > 0, 'KnowledgeEntry rows ingested into IKB', keCount)

  const cached = await getCachedReport({ businessId: bizId, type: 'service_ops', timeRange })
  check(!!cached, 'repeat call returns cached report (idempotent)')

  // ──────────────────────────────────────────────────────────────────────────
  section('E3 — KITCHEN + MENU INTELLIGENCE on real sim activity')
  // ──────────────────────────────────────────────────────────────────────────
  const ki = createKitchenIntelligenceService()
  const kres = await ki.generateReport({ businessId: bizId, reportingPeriod: period } as any)
  check(kres.success, 'kitchen intelligence generated', { err: kres.error })
  const kBlob = JSON.stringify(kres.report ?? {})
  check(kBlob.includes('Sim') || (kres.report as any)?.overview?.ordersProcessed > 0, 'kitchen report reflects sim items/orders', {
    orders: (kres.report as any)?.overview?.ordersProcessed,
    items: (kres.report as any)?.items?.length ?? 'n/a',
  })

  const mi = createMenuIntelligenceService()
  const mres = await mi.generateReport({ businessId: bizId, reportingPeriod: period } as any)
  check(mres.success, 'menu intelligence generated', { err: mres.error })
  const mBlob = JSON.stringify(mres.report ?? {})
  check(mBlob.includes('Sim'), 'menu report names real sim menu items', {
    itemCount: (mres.report as any)?.items?.length ?? (mres.report as any)?.menuItems?.length ?? 'n/a',
  })

  // ──────────────────────────────────────────────────────────────────────────
  section('E4 — DAILY BRIEFING (tenant-facing view)')
  // ──────────────────────────────────────────────────────────────────────────
  const briefing = await getDailyBriefingView({ businessId: bizId, period: 'today', timezone: tz, forceRegenerate: true })
  const bBlob = JSON.stringify(briefing)
  check(!!briefing, 'daily briefing produced', { hasNarrative: !!((briefing as any)?.headline || (briefing as any)?.summary || (briefing as any)?.sections) })
  show('briefing headline/summary', ((briefing as any)?.headline ?? (briefing as any)?.summary ?? JSON.stringify(briefing).slice(0, 200)))
  const dbRow = await prisma.intelligenceReport.findFirst({ where: { businessId: bizId, type: 'daily_briefing' } })
  check(!!dbRow, 'daily_briefing IntelligenceReport persisted')

  // ──────────────────────────────────────────────────────────────────────────
  section('E5 — SERVICE INTELLIGENCE via real replay events')
  // ──────────────────────────────────────────────────────────────────────────
  const ticketRows = await prisma.ticketEvent.findMany({
    where: { sale: { businessId: bizId }, createdAt: { gte: start, lte: end } },
    include: { sale: { select: { id: true, orderNumber: true, tableId: true, customerId: true, customerName: true, table: { select: { id: true, number: true, assignedWaiterId: true, assignedWaiter: { select: { id: true, name: true } } } }, customer: { select: { id: true, name: true } } } }, station: { select: { id: true, name: true, type: true } }, actor: { select: { id: true, name: true } } },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  })
  const replayEvents = transformTicketEvents(ticketRows as any)
  const si = createServiceIntelligence()
  const sres = await si.generateIntelligence({ businessId: bizId, selection: { period: 'custom', customRange: timeRange, label: 'Today' }, businessTimezone: tz } as any, replayEvents)
  check(sres.success, 'service intelligence generated from replay events', { err: sres.error, events: replayEvents.length })

  // ──────────────────────────────────────────────────────────────────────────
  section('E6 — PORTFOLIO INTELLIGENCE (single-location org)')
  // ──────────────────────────────────────────────────────────────────────────
  const pf = createPortfolioIntelligenceService()
  const pres = await pf.generateReport({ organizationId: bizId, restaurantIds: [bizId], reportingPeriod: { type: 'custom', label: 'Today', startTime: timeRange.start, endTime: timeRange.end } } as any)
  check(pres.success, 'portfolio intelligence generated', { err: (pres as any).error, locations: (pres.report as any)?.locations?.length ?? 'n/a' })

  // ──────────────────────────────────────────────────────────────────────────
  section('E7 — COPILOT on real business context')
  // ──────────────────────────────────────────────────────────────────────────
  const copilot = createAICopilotService()
  const cres = await copilot.processMessage({
    message: 'How many orders did we have today and how is the kitchen performing?',
    context: { currentRestaurant: bizId, recentEntities: [], conversationHistory: [] },
  } as any)
  const answer = (cres as any)?.message?.content ?? ''
  check((cres as any)?.success !== false && answer.length > 0, 'copilot answered', { excerpt: answer.slice(0, 200), err: (cres as any)?.error })
  check(!/lorem|placeholder|todo/i.test(answer), 'copilot answer non-trivial')

  // ──────────────────────────────────────────────────────────────────────────
  section('E8 — IKB TENANT ISOLATION')
  // ──────────────────────────────────────────────────────────────────────────
  const ikb = createPersistentKnowledgeBase()
  const bEntries = await prisma.knowledgeEntry.count({ where: { businessId: bizB.id } })
  const bKnows = await ikb.hasHappenedBefore(bizB.id, 'order_completed')
  check(!bKnows, 'Business B IKB has no knowledge of sim activity', { bEntries })

  console.log('\nSIM E COMPLETE')
  await prisma.$disconnect()
  setTimeout(() => process.exit(process.exitCode ?? 0), 1500).unref()
}

main().catch((e) => { console.error(e); process.exit(1) })
