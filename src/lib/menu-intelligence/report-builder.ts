/**
 * Menu Intelligence™ - Report Builder
 *
 * Transforms a real StructuredIntelligenceReport (HIE output over TicketEvent+Sale)
 * into a Menu Intelligence Report. Per-dish metrics are aggregated from the
 * report's own evidence events (item lifecycle events carry itemName +
 * prepTimeSeconds). Anything the data cannot support — modifications,
 * cancellation reasons, historical trends, bundles — is returned as an honest
 * empty state, never fabricated.
 */

import type {
  MenuIntelligenceReport,
  MenuIntelligenceRequest,
  DishMetric,
  DishIssue,
} from './types'
import type { StructuredIntelligenceReport, OperationalEvent } from '@/lib/intelligence'

interface HistoricalContext {
  knowledge?: { total: number; records?: unknown[] }
  hasData?: boolean
}

interface DishStats {
  name: string
  station?: string
  ordered: number
  delivered: number
  canceled: number
  prepTimes: number[]
}

const PREP_DELAY_THRESHOLD_SECONDS = 15 * 60

export class MenuReportBuilder {
  build(
    intelligenceReport: StructuredIntelligenceReport,
    historicalContext: HistoricalContext | null,
    request: MenuIntelligenceRequest
  ): MenuIntelligenceReport {
    const events = this.evidenceEvents(intelligenceReport)
    const dishes = this.aggregateDishes(events)
    const confidence = intelligenceReport.confidence?.overall ?? 0
    const replayLink = intelligenceReport.replayLinks?.fullPeriod
    const score = intelligenceReport.overallScore?.overall ?? 0

    const dishList = Array.from(dishes.values())
    const withPrep = dishList.filter((d) => d.prepTimes.length > 0)
    const cancelled = dishList.filter((d) => d.canceled > 0)
    const slow = withPrep.filter((d) => this.mean(d.prepTimes) > PREP_DELAY_THRESHOLD_SECONDS)

    return {
      id: intelligenceReport.metadata?.id ?? `menu_${Date.now()}`,
      businessId: request.businessId,
      generatedAt: intelligenceReport.metadata?.generatedAt ?? new Date().toISOString(),
      reportingPeriod: request.reportingPeriod,

      overview: {
        overallScore: score,
        popularItems: [...dishList].sort((a, b) => b.ordered - a.ordered).slice(0, 5).map((d) => d.name),
        slowItems: slow.map((d) => d.name),
        cancelledItems: cancelled.map((d) => d.name),
        averagePreparationImpact: withPrep.length
          ? Math.round(this.mean(withPrep.flatMap((d) => d.prepTimes)))
          : Math.round(intelligenceReport.serviceSummary?.averagePrepTimeSeconds ?? 0),
        operationalTrend: intelligenceReport.overallScore?.trend ?? 'stable',
        confidence,
        status: this.statusFromScore(score),
      },

      performanceScore: this.buildPerformanceScore(intelligenceReport),

      topPerforming: {
        mostOrdered: this.toDishMetrics(
          [...dishList].sort((a, b) => b.ordered - a.ordered).slice(0, 5),
          (d) => d.ordered,
          'orders',
          confidence,
          replayLink
        ),
        fastestPreparation: this.toDishMetrics(
          [...withPrep].sort((a, b) => this.mean(a.prepTimes) - this.mean(b.prepTimes)).slice(0, 5),
          (d) => Math.round(this.mean(d.prepTimes)),
          'seconds',
          confidence
        ),
        highestCompletion: this.toDishMetrics(
          dishList
            .filter((d) => d.delivered + d.canceled > 0)
            .sort((a, b) => this.completionRate(b) - this.completionRate(a))
            .slice(0, 5),
          (d) => Math.round(this.completionRate(d) * 100),
          'completion_rate',
          confidence
        ),
        operationallyEfficient: [],
        mostConsistent: this.toDishMetrics(
          [...withPrep].filter((d) => d.prepTimes.length >= 2).sort((a, b) => this.cv(a.prepTimes) - this.cv(b.prepTimes)).slice(0, 5),
          (d) => Math.round((1 - Math.min(this.cv(d.prepTimes), 1)) * 100),
          'consistency',
          confidence
        ),
        evidenceCount: dishList.reduce((n, d) => n + d.ordered + d.delivered + d.canceled + d.prepTimes.length, 0),
        replayLink,
      },

      lowestPerforming: {
        frequentlyCancelled: cancelled
          .sort((a, b) => b.canceled - a.canceled)
          .map((d): DishIssue => ({
            dishName: d.name,
            issue: 'Cancelled orders recorded',
            severity: d.canceled >= 3 ? 'high' : d.canceled >= 2 ? 'medium' : 'low',
            impact: `${d.canceled} of ${d.ordered} order(s) cancelled`,
            frequency: 'first_time',
            confidence,
            evidenceCount: d.canceled,
          })),
        preparationDelays: slow.map((d): DishIssue => ({
          dishName: d.name,
          issue: 'Average preparation exceeds the delay threshold',
          severity: 'medium',
          impact: `Average prep ${Math.round(this.mean(d.prepTimes))}s across ${d.prepTimes.length} measurement(s)`,
          frequency: 'first_time',
          confidence,
          evidenceCount: d.prepTimes.length,
        })),
        highModification: [],
        operationalImpact: [],
        evidenceCount: cancelled.reduce((n, d) => n + d.canceled, 0) + slow.reduce((n, d) => n + d.prepTimes.length, 0),
      },

      preparationImpact: {
        averageByDish: withPrep.map((d) => ({
          dishName: d.name,
          averageTime: Math.round(this.mean(d.prepTimes)),
          minTime: Math.round(Math.min(...d.prepTimes)),
          maxTime: Math.round(Math.max(...d.prepTimes)),
          orderCount: d.ordered,
          confidence,
        })),
        consistency: {
          consistent: withPrep.filter((d) => this.cv(d.prepTimes) <= 0.25).map((d) => d.name),
          inconsistent: withPrep.filter((d) => this.cv(d.prepTimes) > 0.25).map((d) => d.name),
        },
        variability: withPrep
          .filter((d) => d.prepTimes.length >= 2)
          .map((d) => {
            const stddev = Math.sqrt(this.variance(d.prepTimes))
            return {
              dishName: d.name,
              variability: stddev < 30 ? ('low' as const) : stddev < 90 ? ('medium' as const) : ('high' as const),
              standardDeviation: Math.round(stddev),
              impact: 'Measured from recorded preparation times',
            }
          }),
        operationalEffect: withPrep.length
          ? `${withPrep.length} dish(es) with measured preparation times`
          : 'No per-dish preparation measurements in this period',
        evidenceCount: withPrep.reduce((n, d) => n + d.prepTimes.length, 0),
        replayLink,
      },

      popularityTrends: {
        mostPopular: [...dishList]
          .sort((a, b) => b.ordered - a.ordered)
          .slice(0, 5)
          .map((d) => ({ dishName: d.name, orderCount: d.ordered, trend: 'stable' as const, changePercentage: 0, confidence })),
        fastestGrowing: [],
        decliningPopularity: [],
        historicalPopularity: [],
        trendDirection: intelligenceReport.overallScore?.trend ?? 'stable',
        evidenceCount: dishList.reduce((n, d) => n + d.ordered, 0),
        replayLink,
      },

      cancellationAnalysis: {
        cancelledDishes: cancelled.map((d) => ({
          dishName: d.name,
          cancellationCount: d.canceled,
          cancellationRate: d.ordered > 0 ? Math.round((d.canceled / d.ordered) * 100) : 0,
          orderCount: d.ordered,
          confidence,
          evidenceCount: d.canceled,
        })),
        cancellationReasons: [],
        historicalFrequency: [],
        operationalImpact:
          cancelled.length > 0
            ? `${cancelled.reduce((n, d) => n + d.canceled, 0)} item cancellation(s) across ${cancelled.length} dish(es)`
            : 'No item cancellations recorded',
        confidence,
        evidenceCount: cancelled.reduce((n, d) => n + d.canceled, 0),
        replayLink,
      },

      modificationAnalysis: {
        mostModified: [],
        commonModifications: [],
        operationalEffect: 'No item modification data recorded',
        preparationImpact: 'Not measured',
        evidenceCount: 0,
      },

      menuConsistency: {
        preparationConsistency: withPrep
          .filter((d) => d.prepTimes.length >= 2)
          .map((d) => ({
            dishName: d.name,
            consistencyScore: Math.round((1 - Math.min(this.cv(d.prepTimes), 1)) * 100),
            variability: this.cv(d.prepTimes) <= 0.25 ? ('low' as const) : this.cv(d.prepTimes) <= 0.5 ? ('medium' as const) : ('high' as const),
            confidence,
          })),
        completionConsistency: dishList
          .filter((d) => d.delivered + d.canceled > 0)
          .map((d) => ({
            dishName: d.name,
            consistencyScore: Math.round(this.completionRate(d) * 100),
            variability: 'low' as const,
            confidence,
          })),
        operationalConsistency: `${dishList.length} dish(es) observed in the period`,
        confidence,
      },

      crossSellingOpportunities: this.buildCrossSelling(events, confidence),

      highlights: this.buildHighlights(intelligenceReport),
      issues: this.buildIssues(intelligenceReport, cancelled, slow, confidence),

      historicalTrends: {
        longTermPopularity: [],
        historicalPerformance: [],
        recurringIssues: [],
        recurringSuccesses: [],
        trendDirection: intelligenceReport.overallScore?.trend ?? 'stable',
        confidence: historicalContext?.hasData ? confidence : 0,
        evidenceCount: historicalContext?.hasData ? historicalContext.knowledge?.total ?? 0 : 0,
      },

      confidence,
      evidenceCount: intelligenceReport.evidence?.totalEvidence ?? events.length,
      replayAvailable: Boolean(replayLink),
    }
  }

  private buildPerformanceScore(report: StructuredIntelligenceReport) {
    const dims = new Map((report.dimensionScores ?? []).map((d) => [d.id, d.score]))
    const dimensions: Record<string, number> = {}
    if (dims.has('completion_rate')) dimensions.completion = dims.get('completion_rate')!
    if (dims.has('service_time')) dimensions.efficiency = dims.get('service_time')!
    if (dims.has('prep_time')) dimensions.operational = dims.get('prep_time')!

    return {
      overall: report.overallScore?.overall ?? 0,
      dimensions,
      trend: report.overallScore?.trend ?? 'stable',
      confidence: report.confidence?.overall ?? 0,
    }
  }

  /** Real cross-selling: dishes co-occurring on the same order. */
  private buildCrossSelling(events: OperationalEvent[], confidence: number) {
    const itemsByOrder = new Map<string, Set<string>>()
    for (const e of events) {
      const name = e.data?.itemName as string | undefined
      if (!name || !e.orderId) continue
      if (e.type !== 'item_routed' && e.type !== 'item_created') continue
      const set = itemsByOrder.get(e.orderId) ?? new Set<string>()
      set.add(name)
      itemsByOrder.set(e.orderId, set)
    }

    const pairCounts = new Map<string, { dishes: string[]; frequency: number }>()
    for (const set of itemsByOrder.values()) {
      const names = [...set].sort()
      for (let i = 0; i < names.length; i++) {
        for (let j = i + 1; j < names.length; j++) {
          const key = `${names[i]}|${names[j]}`
          const pair = pairCounts.get(key) ?? { dishes: [names[i], names[j]], frequency: 0 }
          pair.frequency++
          pairCounts.set(key, pair)
        }
      }
    }

    const pairs = Array.from(pairCounts.values())
      .filter((p) => p.frequency >= 2)
      .sort((a, b) => b.frequency - a.frequency)
      .slice(0, 10)
      .map((p) => ({ dishes: p.dishes, frequency: p.frequency, confidence, evidenceCount: p.frequency }))

    return {
      frequentlyOrderedTogether: pairs,
      naturalCombinations: [],
      commonMealBundles: [],
      historicalPatterns: [],
      evidenceCount: pairs.reduce((n, p) => n + p.frequency, 0),
    }
  }

  private buildHighlights(report: StructuredIntelligenceReport) {
    const replayLinks = report.replayLinks
    return (report.highlights ?? []).map((h) => ({
      id: h.id,
      title: h.title,
      description: h.description,
      category: 'improvement' as const,
      dishesInvolved: [],
      value: typeof h.value === 'number' ? h.value.toString() : h.value,
      confidence: h.confidence,
      evidenceCount: h.evidence?.length ?? 0,
      replayLink: replayLinks?.highlights instanceof Map ? replayLinks.highlights.get(h.id) : undefined,
      timestamp: h.timestamp,
    }))
  }

  private buildIssues(
    report: StructuredIntelligenceReport,
    cancelled: DishStats[],
    slow: DishStats[],
    confidence: number
  ) {
    const replayLinks = report.replayLinks
    const detected = (report.problems ?? []).map((p) => ({
      id: p.id,
      title: p.title,
      description: p.description,
      category: 'operational_friction' as const,
      severity: p.severity,
      impact: p.impact?.description ?? p.description,
      dishesAffected: [] as string[],
      historicalRecurrence: 'first_time' as const,
      confidence,
      evidenceCount: p.evidence?.length ?? 0,
      replayLink: replayLinks?.problems instanceof Map ? replayLinks.problems.get(p.id) : undefined,
      timestamp: p.startTime,
    }))

    const dishIssues = cancelled.map((d, i) => ({
      id: `dish_cancel_${i}`,
      title: `${d.name} cancelled`,
      description: `${d.canceled} cancellation(s) out of ${d.ordered} order(s)`,
      category: 'frequent_cancellation' as const,
      severity: (d.canceled >= 3 ? 'high' : 'medium') as 'high' | 'medium',
      impact: `${d.canceled} cancelled`,
      dishesAffected: [d.name],
      historicalRecurrence: 'first_time' as const,
      confidence,
      evidenceCount: d.canceled,
      timestamp: report.metadata?.generatedAt ?? new Date().toISOString(),
    }))

    const slowIssues = slow.map((d, i) => ({
      id: `dish_delay_${i}`,
      title: `${d.name} preparation delay`,
      description: `Average preparation ${Math.round(this.mean(d.prepTimes))}s exceeds the delay threshold`,
      category: 'preparation_bottleneck' as const,
      severity: 'medium' as const,
      impact: `${d.prepTimes.length} delayed measurement(s)`,
      dishesAffected: [d.name],
      historicalRecurrence: 'first_time' as const,
      confidence,
      evidenceCount: d.prepTimes.length,
      timestamp: report.metadata?.generatedAt ?? new Date().toISOString(),
    }))

    return [...detected, ...dishIssues, ...slowIssues]
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Evidence aggregation helpers
  // ─────────────────────────────────────────────────────────────────────────

  private evidenceEvents(report: StructuredIntelligenceReport): OperationalEvent[] {
    const registry = report.evidence as { events?: Map<string, OperationalEvent> | Record<string, OperationalEvent> } | undefined
    if (!registry?.events) return []
    if (registry.events instanceof Map) return Array.from(registry.events.values())
    return Object.values(registry.events)
  }

  private aggregateDishes(events: OperationalEvent[]): Map<string, DishStats> {
    const dishes = new Map<string, DishStats>()
    const countedItems = new Set<string>()

    for (const e of events) {
      const name = e.data?.itemName as string | undefined
      if (!name) continue
      const dish = dishes.get(name) ?? { name, ordered: 0, delivered: 0, canceled: 0, prepTimes: [] }
      if (e.stationName) dish.station = e.stationName

      const itemId = (e.data?.saleItemId as string) ?? `${e.orderId}:${name}`
      if (e.type === 'item_routed' && !countedItems.has(itemId)) {
        countedItems.add(itemId)
        dish.ordered++
      }
      if (e.type === 'item_delivered') dish.delivered++
      if (e.type === 'item_canceled') dish.canceled++
      if (typeof e.data?.prepTimeSeconds === 'number') dish.prepTimes.push(e.data.prepTimeSeconds)

      dishes.set(name, dish)
    }
    return dishes
  }

  private completionRate(d: DishStats): number {
    const terminal = d.delivered + d.canceled
    return terminal > 0 ? d.delivered / terminal : 0
  }

  private toDishMetrics(
    dishes: DishStats[],
    value: (d: DishStats) => number,
    metric: string,
    confidence: number,
    replayLink?: string
  ): DishMetric[] {
    return dishes.map((d) => ({
      dishName: d.name,
      value: value(d),
      metric,
      orderCount: d.ordered,
      confidence,
      evidenceCount: d.ordered + d.delivered + d.canceled + d.prepTimes.length,
      replayLink,
    }))
  }

  private statusFromScore(score: number): 'excellent' | 'good' | 'fair' | 'needs_attention' | 'critical' {
    if (score >= 90) return 'excellent'
    if (score >= 75) return 'good'
    if (score >= 60) return 'fair'
    if (score >= 40) return 'needs_attention'
    return 'critical'
  }

  private mean(xs: number[]): number {
    return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0
  }

  private variance(xs: number[]): number {
    if (xs.length === 0) return 0
    const m = this.mean(xs)
    return xs.reduce((s, x) => s + (x - m) ** 2, 0) / xs.length
  }

  private cv(xs: number[]): number {
    if (xs.length < 2) return 0
    const m = this.mean(xs)
    return m === 0 ? 0 : Math.sqrt(this.variance(xs)) / m
  }
}
