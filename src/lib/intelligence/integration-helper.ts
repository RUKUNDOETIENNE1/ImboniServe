/**
 * Intelligence Platform Integration Helper
 * 
 * Shared utilities for intelligence consumers to integrate with HIE, IKB, and database.
 * Handles caching, event retrieval, and report generation.
 */

import { createHash } from 'crypto'
import { prisma } from '@/lib/prisma'
import { createIntelligenceEngineV2, createKnowledgeBase } from '@/lib/intelligence'
import { createOperationsEngine } from './operations-domain'
import type {
  IntelligenceContext,
  OperationalEvent,
  StructuredIntelligenceReport,
} from '@/lib/intelligence'
import { getBusinessDayBoundary } from '@/lib/utils/timezone'
import { loadOperationalEvents } from './operational-source'
import type { KnowledgeCategory } from './knowledge/types'

export interface ReportCacheOptions {
  businessId: string
  type: string
  timeRange: {
    start: string
    end: string
  }
  forceRegenerate?: boolean
}

export interface EventRetrievalOptions {
  businessId: string
  timeRange: {
    start: string
    end: string
  }
  eventTypes?: string[]
}

/** An open period (end in the future) is re-generated once its cached report is older than this. */
export const OPEN_PERIOD_REPORT_TTL_MS = 15 * 60 * 1000

/**
 * The durable IKB used by every intelligence consumer: KnowledgeEntry-backed, tenant-scoped.
 * (createKnowledgeBase() without options remains the in-memory store used by unit tests.)
 */
export function createPersistentKnowledgeBase() {
  return createKnowledgeBase({ storage: { type: 'database' } })
}

/**
 * Retrieve or generate an intelligence report.
 *
 * 1. Check cache (IntelligenceReport table, exact business/type/period match)
 * 2. If not cached (or stale for an open period, or forceRegenerate), run HIE
 * 3. Persist the report (idempotent per business/type/period)
 * 4. Ingest the report into the durable IKB (KnowledgeEntry)
 * 5. Return the report
 *
 * Returns null when there is no operational data for the period: intelligence is never
 * fabricated from an empty input.
 */
export async function getOrGenerateReport(
  options: ReportCacheOptions,
  context: IntelligenceContext,
  events: OperationalEvent[]
): Promise<StructuredIntelligenceReport | null> {
  try {
    if (!options.forceRegenerate) {
      const cached = await getCachedReport(options)
      if (cached) return cached
    }

    if (!events || events.length === 0) return null

    const engine = createOperationsEngine()
    const result = await engine.generateReport(
      {
        businessId: options.businessId,
        timeRange: context.timeRange,
        timezone: context.timezone,
        locale: context.locale,
        scope: context.scope,
        comparisonPeriod: context.comparisonPeriod,
        consumerConfig: context.consumerConfig,
      },
      events
    )

    if (!result.success || !result.report) {
      console.error('Failed to generate intelligence report:', result.error)
      return null
    }

    const report = result.report
    await cacheReport(options, report)
    await createPersistentKnowledgeBase().ingest(report)

    return report
  } catch (error) {
    console.error('Error in getOrGenerateReport:', error)
    return null
  }
}

function periodFilter(options: ReportCacheOptions) {
  return {
    businessId: options.businessId,
    type: options.type,
    AND: [
      { reportingPeriod: { path: ['start'], equals: options.timeRange.start } },
      { reportingPeriod: { path: ['end'], equals: options.timeRange.end } },
    ],
  }
}

/**
 * Get cached report from the database (exact business + type + period).
 * A report for a still-open period is only reused while fresh.
 */
export async function getCachedReport(
  options: ReportCacheOptions
): Promise<StructuredIntelligenceReport | null> {
  try {
    const row = await prisma.intelligenceReport.findFirst({
      where: periodFilter(options),
      orderBy: { generatedAt: 'desc' },
    })
    if (!row) return null

    const periodOpen = new Date(options.timeRange.end).getTime() > Date.now()
    if (periodOpen && Date.now() - row.generatedAt.getTime() > OPEN_PERIOD_REPORT_TTL_MS) return null

    return createIntelligenceEngineV2().deserializeReport(JSON.stringify(row.data))
  } catch (error) {
    console.error('Error retrieving cached report:', error)
    return null
  }
}

/**
 * Deterministic row id for a logical report (business + type + period). Upserting on this id
 * makes "one row per logical report" atomic — concurrent generations cannot produce
 * duplicate rows the way a find-then-create sequence could.
 */
function reportRowId(options: ReportCacheOptions): string {
  const key = [options.businessId, options.type, options.timeRange.start, options.timeRange.end].join('|')
  return 'ir_' + createHash('sha1').update(key).digest('hex').slice(0, 30)
}

/**
 * Persist a report. Idempotent: one row per (business, type, period); regeneration updates it.
 */
export async function cacheReport(
  options: ReportCacheOptions,
  report: StructuredIntelligenceReport
): Promise<void> {
  try {
    const data = JSON.parse(createIntelligenceEngineV2().serializeReport(report))
    const fields = {
      reportingPeriod: { start: options.timeRange.start, end: options.timeRange.end },
      data,
      confidence: report.confidence.overall,
      evidenceCount: report.evidence?.totalEvidence ?? 0,
      generatedAt: new Date(report.metadata.generatedAt),
    }
    const id = reportRowId(options)
    await prisma.intelligenceReport.upsert({
      where: { id },
      create: { id, businessId: options.businessId, type: options.type, ...fields },
      update: fields,
    })
  } catch (error) {
    console.error('Error caching report:', error)
  }
}

/**
 * Retrieve operational events for HIE.
 * Source of truth: TicketEvent ledger + completed Sales (see operational-source.ts).
 */
export async function getOperationalEvents(
  options: EventRetrievalOptions
): Promise<OperationalEvent[]> {
  try {
    return await loadOperationalEvents(options)
  } catch (error) {
    console.error('Error retrieving operational events:', error)
    return []
  }
}

/**
 * Query historical knowledge from IKB
 */
export async function queryHistoricalKnowledge(
  businessId: string,
  categories?: KnowledgeCategory[],
  limit: number = 100
) {
  const ikb = createPersistentKnowledgeBase()
  return ikb.query({
    businessId,
    categories,
    limit,
    sortBy: 'timestamp',
    sortOrder: 'desc',
  })
}

/**
 * Get knowledge timeline from IKB
 */
export async function getKnowledgeTimeline(businessId: string, limit: number = 100) {
  const ikb = createPersistentKnowledgeBase()
  return ikb.getTimeline(businessId, limit)
}

/**
 * Check if something has happened before
 */
export async function hasHappenedBefore(businessId: string, type: string): Promise<boolean> {
  const ikb = createPersistentKnowledgeBase()
  return ikb.hasHappenedBefore(businessId, type)
}

/**
 * Get occurrence frequency
 */
export async function getOccurrenceFrequency(businessId: string, type: string): Promise<number> {
  const ikb = createPersistentKnowledgeBase()
  return ikb.getOccurrenceFrequency(businessId, type)
}

/**
 * Check if metric is improving
 */
export async function isImproving(businessId: string, insightType: string): Promise<boolean> {
  const ikb = createPersistentKnowledgeBase()
  return ikb.isImproving(businessId, insightType)
}

/**
 * Get historical evidence
 */
export async function getHistoricalEvidence(businessId: string, type: string) {
  const ikb = createPersistentKnowledgeBase()
  return ikb.getHistoricalEvidence(businessId, type)
}

/**
 * Build time range from period selection
 */
export function buildTimeRange(
  period: string,
  customRange?: { start: string; end: string },
  timezone: string = 'Africa/Kigali'
): { start: string; end: string; label: string; durationMinutes: number } {
  const base = buildTimeRangeBase(period, customRange, timezone)
  const durationMinutes = Math.max(
    0,
    Math.round((new Date(base.end).getTime() - new Date(base.start).getTime()) / 60000)
  )
  return { ...base, durationMinutes }
}

/**
 * Build a time range from a caller-supplied period object with explicit timestamps
 * ({ startTime, endTime, label }). Domain services (kitchen, menu, portfolio) carry
 * their own period shapes whose named types ('lunch', 'dinner', 'this_month', ...)
 * are NOT understood by buildTimeRange — use this for those.
 */
export function explicitTimeRange(period: { startTime: string; endTime: string; label?: string }): {
  start: string
  end: string
  label: string
  durationMinutes: number
} {
  const startMs = new Date(period.startTime).getTime()
  const endMs = new Date(period.endTime).getTime()
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) {
    throw new Error(`Invalid reporting period: ${period.startTime} → ${period.endTime}`)
  }
  return {
    start: new Date(startMs).toISOString(),
    end: new Date(endMs).toISOString(),
    label: period.label || 'Selected period',
    durationMinutes: Math.round((endMs - startMs) / 60000),
  }
}

function buildTimeRangeBase(period: string, customRange: { start: string; end: string } | undefined, timezone: string): {
  start: string
  end: string
  label: string
} {
  const now = new Date()

  switch (period) {
    case 'today':
      const { start: todayStart, end: todayEnd } = getBusinessDayBoundary(now, timezone)
      return {
        start: todayStart.toISOString(),
        end: todayEnd.toISOString(),
        label: 'Today',
      }

    case 'yesterday':
      const yesterday = new Date(now)
      yesterday.setDate(yesterday.getDate() - 1)
      const { start: yesterdayStart, end: yesterdayEnd } = getBusinessDayBoundary(yesterday, timezone)
      return {
        start: yesterdayStart.toISOString(),
        end: yesterdayEnd.toISOString(),
        label: 'Yesterday',
      }

    case 'this_week':
      const sunday = new Date(now)
      sunday.setDate(sunday.getDate() - sunday.getDay())
      const { start: weekStart } = getBusinessDayBoundary(sunday, timezone)
      return {
        start: weekStart.toISOString(),
        end: now.toISOString(),
        label: 'This Week',
      }

    case 'last_7_days':
      const sevenDaysAgo = new Date(now)
      sevenDaysAgo.setDate(sevenDaysAgo.getDate() - 7)
      return {
        start: sevenDaysAgo.toISOString(),
        end: now.toISOString(),
        label: 'Last 7 Days',
      }

    case 'last_30_days':
      const thirtyDaysAgo = new Date(now)
      thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30)
      return {
        start: thirtyDaysAgo.toISOString(),
        end: now.toISOString(),
        label: 'Last 30 Days',
      }

    case 'custom':
      if (!customRange) {
        throw new Error('Custom range required for custom period')
      }
      return {
        start: customRange.start,
        end: customRange.end,
        label: 'Custom Range',
      }

    default:
      throw new Error(`Unknown period: ${period}`)
  }
}
