/**
 * Daily Briefing (tenant pilot) - view model over the SHARED intelligence spine.
 *
 *   TicketEvent + Sale -> operational-source -> HIE -> IntelligenceReport -> IKB (KnowledgeEntry)
 *                                                          |                  |
 *                                                          +------ this view -+
 *
 * No intelligence is generated here: this only calls the shared helpers and shapes the persisted
 * output for the UI. If there is no operational data for the period the result is NO_DATA —
 * nothing is invented.
 */

import type { StructuredIntelligenceReport } from '@/lib/intelligence'
import {
  buildTimeRange,
  getOperationalEvents,
  getOrGenerateReport,
  queryHistoricalKnowledge,
} from '@/lib/intelligence/integration-helper'

export type BriefingPeriod = 'today' | 'yesterday'

export interface EvidenceItem {
  type: string
  id: string
  description?: string
  timestamp?: string
}

export interface DailyBriefingView {
  status: 'OK' | 'NO_DATA'
  period: { key: BriefingPeriod; label: string; start: string; end: string }
  generatedAt?: string
  reportId?: string
  source: { operationalEvents: number; origin: 'TicketEvent+Sale' }
  confidence?: number
  summary?: {
    ordersObserved: number
    eventsAnalysed: number
    staffInvolved: number
    stationsInvolved: number
    averageJourneyMinutes: number | null
    peakHour: string | null
    issueCount: number
    highlightCount: number
  }
  score?: { overall: number; dimensions: Array<{ id: string; name: string; score: number }> }
  highlights: Array<{ id: string; title: string; description: string; evidence: EvidenceItem[] }>
  problems: Array<{
    id: string
    title: string
    description: string
    severity: string
    category: string
    impact?: string
    evidence: EvidenceItem[]
  }>
  recommendations: Array<{
    id: string
    action: string
    priority: string
    timeframe: string
    rationale?: string
    evidence: EvidenceItem[]
  }>
  knowledge: { totalRecords: number; recent: Array<{ type: string; category: string; title: string; timestamp: string }> }
}

const MAX_EVIDENCE = 5

function evidenceOf(refs: any[] | undefined): EvidenceItem[] {
  return (refs ?? []).slice(0, MAX_EVIDENCE).map((r) => ({
    type: String(r.type),
    id: String(r.id),
    description: r.description,
    timestamp: r.timestamp,
  }))
}

export function buildDailyBriefingView(
  report: StructuredIntelligenceReport,
  period: DailyBriefingView['period'],
  operationalEvents: number,
  knowledge: DailyBriefingView['knowledge']
): DailyBriefingView {
  const s = report.serviceSummary
  return {
    status: 'OK',
    period,
    generatedAt: report.metadata.generatedAt,
    reportId: report.metadata.id,
    source: { operationalEvents, origin: 'TicketEvent+Sale' },
    confidence: report.confidence?.overall,
    summary: {
      ordersObserved: s.totalOrders,
      eventsAnalysed: s.totalEvents,
      staffInvolved: s.staffCount,
      stationsInvolved: s.stationCount,
      averageJourneyMinutes: s.averageServiceTimeSeconds ? Math.round(s.averageServiceTimeSeconds / 60) : null,
      peakHour: s.peakHour ?? null,
      issueCount: s.issueCount,
      highlightCount: s.highlightCount,
    },
    score: report.overallScore
      ? {
          overall: report.overallScore.overall,
          dimensions: (report.dimensionScores ?? []).map((d: any) => ({ id: d.id, name: d.name, score: d.score })),
        }
      : undefined,
    highlights: (report.highlights ?? []).map((h) => ({
      id: h.id,
      title: h.title,
      description: h.description,
      evidence: evidenceOf(h.evidence),
    })),
    problems: (report.problems ?? []).map((p) => ({
      id: p.id,
      title: p.title,
      description: p.description,
      severity: String(p.severity),
      category: String(p.category),
      impact: p.impact?.description,
      evidence: evidenceOf(p.evidence),
    })),
    recommendations: (report.recommendations ?? []).map((r) => ({
      id: r.id,
      action: r.action,
      priority: r.priority,
      timeframe: r.timeframe,
      rationale: r.expectedImpact?.description,
      evidence: evidenceOf(r.evidence),
    })),
    knowledge,
  }
}

export async function getDailyBriefingView(input: {
  businessId: string
  period: BriefingPeriod
  timezone?: string
  forceRegenerate?: boolean
}): Promise<DailyBriefingView> {
  const { businessId, period, timezone = 'Africa/Kigali' } = input
  if (!businessId) throw new Error('getDailyBriefingView requires businessId')

  const tr = buildTimeRange(period, undefined, timezone)
  const periodInfo = { key: period, label: tr.label, start: tr.start, end: tr.end }

  const events = await getOperationalEvents({ businessId, timeRange: { start: tr.start, end: tr.end } })

  const report = await getOrGenerateReport(
    { businessId, type: 'daily_briefing', timeRange: { start: tr.start, end: tr.end }, forceRegenerate: input.forceRegenerate },
    {
      businessId,
      timeRange: { start: tr.start, end: tr.end, label: tr.label, durationMinutes: tr.durationMinutes },
      timezone,
      scope: { scoring: true, problems: true, highlights: true, patterns: true, recommendations: true, staff: true, kitchen: true, customerJourney: true },
    },
    events
  )

  if (!report) {
    return {
      status: 'NO_DATA',
      period: periodInfo,
      source: { operationalEvents: events.length, origin: 'TicketEvent+Sale' },
      highlights: [],
      problems: [],
      recommendations: [],
      knowledge: { totalRecords: 0, recent: [] },
    }
  }

  const k = await queryHistoricalKnowledge(businessId, undefined, 10)
  const knowledge = {
    totalRecords: k.total,
    recent: k.records.map((r: any) => ({
      type: r.type,
      category: r.category,
      title: String(r.content?.title ?? r.content?.description ?? r.type),
      timestamp: r.timestamp,
    })),
  }

  return buildDailyBriefingView(report, periodInfo, events.length, knowledge)
}
