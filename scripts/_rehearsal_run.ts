/**
 * CONTROLLED INTELLIGENCE REHEARSAL — run + verify
 * Executes the real spine against the disposable local DB only.
 */
if (!process.env.DATABASE_URL?.includes('127.0.0.1:5433/imboni_rehearsal')) {
  console.error('REFUSING: DATABASE_URL must be the disposable local DB')
  process.exit(1)
}

import { PrismaClient } from '@prisma/client'
const prisma = new PrismaClient()

async function main() {
  const { loadOperationalEvents } = await import('../src/lib/intelligence/operational-source')
  const {
    getOrGenerateReport,
    createPersistentKnowledgeBase,
    buildTimeRange,
  } = await import('../src/lib/intelligence/integration-helper')
  const { getDailyBriefingView } = await import('../src/lib/daily-briefings/pilot-view')

  const biz = await prisma.business.findFirst({ where: { name: 'INTELLIGENCE REHEARSAL — DISPOSABLE' } })
  const emptyBiz = await prisma.business.findFirst({ where: { name: 'INTELLIGENCE REHEARSAL — EMPTY' } })
  if (!biz || !emptyBiz) throw new Error('seed not found')
  console.log('=== ACTORS ===')
  console.log('disposable:', biz.id, '| empty:', emptyBiz.id)

  const tr = buildTimeRange('today')
  console.log('=== TIME RANGE (today, Africa/Kigali) ===', tr)

  // ── Phase 3.1-3.5: operational source ──────────────────────────────
  const events = await loadOperationalEvents({ businessId: biz.id, timeRange: tr })
  console.log(`\n=== OPERATIONAL EVENTS: ${events.length} ===`)
  const byType = new Map<string, number>()
  for (const e of events) byType.set(e.type, (byType.get(e.type) || 0) + 1)
  console.log(Object.fromEntries([...byType.entries()].sort()))
  console.log('sample events:')
  for (const e of events.slice(0, 6)) {
    console.log(` ${e.timestamp} ${e.type} order=${e.orderNumber} staff=${e.staffName ?? e.actorName ?? '-'} prep=${(e.data as any)?.prepTimeSeconds ?? '-'}`)
  }
  const paymentEvents = events.filter((e) => e.category === 'payment')
  console.log(`payment events: ${paymentEvents.length}`, paymentEvents.map((p) => ({ order: p.orderNumber, cents: (p.data as any)?.amountCents })))

  // cross-tenant leakage probe
  const leak = events.filter((e) => (e.data as any)?.businessId && (e.data as any).businessId !== biz.id)

  // ── Phase 3.6-3.8: generate report ─────────────────────────────────
  const context = {
    businessId: biz.id,
    timeRange: { start: tr.start, end: tr.end, label: tr.label, durationMinutes: tr.durationMinutes },
    timezone: 'Africa/Kigali',
    scope: { scoring: true, problems: true, highlights: true, patterns: true, recommendations: true, staff: true, kitchen: true, customerJourney: true },
  }
  const report = await getOrGenerateReport(
    { businessId: biz.id, type: 'daily_briefing', timeRange: { start: tr.start, end: tr.end } },
    context as any,
    events
  )
  console.log('\n=== INTELLIGENCE REPORT ===')
  if (!report) {
    console.log('NULL REPORT — unexpected')
  } else {
    console.log('id:', report.metadata.id, '| businessId:', report.metadata.businessId)
    console.log('serviceSummary:', report.serviceSummary)
    console.log('overallScore:', report.overallScore.overall, 'trend:', report.overallScore.trend)
    console.log('problems:', report.problems.map((p: any) => ({ type: p.type, sev: p.severity, title: p.title, evidence: p.evidence?.length })))
    console.log('highlights:', report.highlights.map((h: any) => ({ type: h.type, title: h.title, ts: h.timestamp })))
    console.log('recommendations:', report.recommendations.map((r: any) => ({ action: r.action?.slice(0, 90), priority: r.priority })))
    console.log('evidence registry size:', (report as any).evidence?.length ?? 'n/a')
  }

  // ── Phase 3.9: knowledge persistence ───────────────────────────────
  const reportRows = await prisma.intelligenceReport.findMany({ where: { businessId: biz.id } })
  const knowRows1 = await prisma.knowledgeEntry.findMany({ where: { businessId: biz.id }, select: { id: true, category: true } })
  console.log('\n=== PERSISTED ===')
  console.log('IntelligenceReport rows:', reportRows.map((r: any) => ({ id: r.id, type: r.type, evidenceCount: r.evidenceCount })))
  console.log('KnowledgeEntry rows:', knowRows1.length, knowRows1.map((k: any) => k.category).reduce((a: any, c: string) => ({ ...a, [c]: (a[c] || 0) + 1 }), {}))

  // fresh-store retrieval (simulates a new request/process)
  const freshIkb = createPersistentKnowledgeBase()
  const fresh = await freshIkb.query({ businessId: biz.id, limit: 100 } as any)
  console.log('fresh IKB instance sees records:', fresh.total)

  // ── Phase 6: Daily Briefing view (same call the API makes post-auth) ─
  const view = await getDailyBriefingView({ businessId: biz.id, period: 'today' })
  console.log('\n=== DAILY BRIEFING VIEW (pilot path) ===')
  console.log('status:', view.status, '| businessId:', (view as any).businessId ?? 'n/a')
  if (view.status !== 'NO_DATA') {
    const v: any = view
    console.log('summary:', v.summary)
    console.log('score:', v.score)
    console.log('highlights:', (v.highlights ?? []).map((h: any) => h.title ?? h))
    console.log('problems:', (v.problems ?? []).map((p: any) => p.title ?? p))
    console.log('recommendations:', (v.recommendations ?? []).slice(0, 3).map((r: any) => r.action ?? r))
    console.log('knowledge items:', (v.knowledge ?? []).length ?? (v.knowledgeCount ?? 'n/a'))
    console.log('replayLink:', v.replayLink ?? v.replay?.fullPeriod ?? 'n/a')
  }

  // ── Phase 7: idempotency re-run ─────────────────────────────────────
  const report2 = await getOrGenerateReport(
    { businessId: biz.id, type: 'daily_briefing', timeRange: { start: tr.start, end: tr.end } },
    context as any,
    events
  )
  const reportRows2 = await prisma.intelligenceReport.findMany({ where: { businessId: biz.id } })
  const knowRows2 = await prisma.knowledgeEntry.count({ where: { businessId: biz.id } })
  console.log('\n=== IDEMPOTENCY (re-run) ===')
  console.log('same report id:', report?.metadata.id === report2?.metadata.id)
  console.log('report rows still:', reportRows2.length, '| knowledge rows still:', knowRows2)

  // forced regenerate on open period
  const report3 = await getOrGenerateReport(
    { businessId: biz.id, type: 'daily_briefing', timeRange: { start: tr.start, end: tr.end }, forceRegenerate: true },
    context as any,
    events
  )
  const reportRows3 = await prisma.intelligenceReport.findMany({ where: { businessId: biz.id } })
  const knowRows3 = await prisma.knowledgeEntry.count({ where: { businessId: biz.id } })
  console.log('forced regenerate → report rows:', reportRows3.length, 'same id:', report3?.metadata.id === report?.metadata.id, '| knowledge rows:', knowRows3)

  // ── Phase 8: NO_DATA honesty on empty biz ───────────────────────────
  const emptyEvents = await loadOperationalEvents({ businessId: emptyBiz.id, timeRange: tr })
  const emptyView = await getDailyBriefingView({ businessId: emptyBiz.id, period: 'today' })
  const emptyReports = await prisma.intelligenceReport.count({ where: { businessId: emptyBiz.id } })
  const emptyKnow = await prisma.knowledgeEntry.count({ where: { businessId: emptyBiz.id } })
  console.log('\n=== EMPTY BUSINESS (NO_DATA honesty) ===')
  console.log('events:', emptyEvents.length, '| view.status:', emptyView.status, '| reports:', emptyReports, '| knowledge:', emptyKnow)

  // tenant isolation: empty biz must not see disposable's knowledge
  const crossKnowledge = await createPersistentKnowledgeBase().query({ businessId: emptyBiz.id, limit: 100 } as any)
  console.log('empty-biz knowledge query total:', crossKnowledge.total)
}

main()
  .catch((e) => { console.error('REHEARSAL ERROR:', e); process.exitCode = 1 })
  .finally(async () => {
    await prisma.$disconnect()
    // the @/lib/prisma singleton used by the spine keeps its own connection open
    process.exit(process.exitCode ?? 0)
  })
