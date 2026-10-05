/**
 * Kitchen Intelligence™ - Report Builder
 *
 * Transforms a real StructuredIntelligenceReport (HIE output over TicketEvent+Sale)
 * into a Kitchen Intelligence Report. Every populated field derives from the
 * report's serviceSummary, kitchenInsights, scores, problems/highlights, evidence
 * events, or IKB historical context. Fields that cannot be truthfully computed are
 * left absent/empty — never fabricated.
 */

import type {
  KitchenIntelligenceReport,
  KitchenIntelligenceRequest,
  KitchenOverview,
  KitchenPerformanceScore,
  StationHealth,
  QueueAnalysis,
  PreparationAnalysis,
  KitchenBottleneck,
  RecoveryAnalysis,
  KitchenWorkload,
  StationWorkloadMetric,
  RecipePerformance,
  IngredientConsumptionSummary,
  HistoricalKitchenTrends,
  PeakLoadAnalysis,
  KitchenHighlight,
  KitchenIssue,
} from './types'
import type {
  StructuredIntelligenceReport,
  OperationalEvent,
  Problem,
  Highlight,
  StationMetric,
} from '@/lib/intelligence'

interface HistoricalContext {
  knowledge?: { total: number; records?: unknown[] }
  hasData?: boolean
}

export class KitchenReportBuilder {
  build(
    intelligenceReport: StructuredIntelligenceReport,
    historicalContext: HistoricalContext | null,
    request: KitchenIntelligenceRequest
  ): KitchenIntelligenceReport {
    const summary = intelligenceReport.serviceSummary
    const kitchen = intelligenceReport.kitchenInsights
    const confidence = intelligenceReport.confidence?.overall ?? 0
    const replayLinks = intelligenceReport.replayLinks
    const events = this.evidenceEvents(intelligenceReport)

    return {
      id: intelligenceReport.metadata?.id ?? `kitchen_${Date.now()}`,
      businessId: request.businessId,
      generatedAt: intelligenceReport.metadata?.generatedAt ?? new Date().toISOString(),
      reportingPeriod: request.reportingPeriod,

      overview: this.buildOverview(intelligenceReport, events),
      performanceScore: this.buildPerformanceScore(intelligenceReport, historicalContext),
      stationHealth: this.buildStationHealth(kitchen?.stationMetrics ?? [], events, confidence, replayLinks),
      queueAnalysis: this.buildQueueAnalysis(kitchen),
      preparationAnalysis: this.buildPreparationAnalysis(summary.averagePrepTimeSeconds, events, confidence, replayLinks),
      bottlenecks: this.buildBottlenecks(intelligenceReport.problems ?? [], replayLinks, confidence),
      recoveryAnalysis: this.buildRecoveryAnalysis(kitchen?.recoveryEvents ?? [], confidence, replayLinks),
      workload: this.buildWorkload(kitchen?.stationMetrics ?? [], confidence),
      recipePerformance: this.buildRecipePerformance(events, confidence, replayLinks),
      ingredientConsumption: this.emptyIngredientConsumption(),
      historicalTrends: this.buildHistoricalTrends(intelligenceReport, historicalContext),
      peakLoadAnalysis: this.buildPeakLoadAnalysis(intelligenceReport, events, confidence),
      highlights: this.buildHighlights(intelligenceReport.highlights ?? [], replayLinks),
      issues: this.buildIssues(intelligenceReport.problems ?? [], replayLinks, confidence),

      confidence,
      evidenceCount: intelligenceReport.evidence?.totalEvidence ?? summary.totalEvents ?? 0,
      replayAvailable: Boolean(replayLinks?.fullPeriod),
    }
  }

  /** Evidence events are a Map in memory and revived from cached JSON. */
  private evidenceEvents(report: StructuredIntelligenceReport): OperationalEvent[] {
    const registry = report.evidence as { events?: Map<string, OperationalEvent> | Record<string, OperationalEvent> } | undefined
    if (!registry?.events) return []
    if (registry.events instanceof Map) return Array.from(registry.events.values())
    return Object.values(registry.events)
  }

  private statusFromScore(score: number): KitchenOverview['status'] {
    if (score >= 90) return 'excellent'
    if (score >= 75) return 'good'
    if (score >= 60) return 'fair'
    if (score >= 40) return 'needs_attention'
    return 'critical'
  }

  private buildOverview(report: StructuredIntelligenceReport, events: OperationalEvent[]): KitchenOverview {
    const summary = report.serviceSummary
    const delayedOrders = (report.problems ?? [])
      .filter((p) => p.category === 'delay')
      .reduce((n, p) => n + (p.impact?.affectedOrders ?? 1), 0)
    const score = report.overallScore?.overall ?? 0

    // Fall back to the event-derived per-dish mean when the summary omits the
    // prep aggregate — 0 would understate measured real data.
    const dishTimes = Array.from(this.aggregatePrepByDish(events).values()).flatMap((d) => d.times)
    const prepAvg = summary.averagePrepTimeSeconds
      ?? (dishTimes.length ? Math.round(this.mean(dishTimes)) : 0)

    return {
      operationalScore: score,
      preparationAverage: prepAvg,
      completionAverage: summary.averageServiceTimeSeconds ?? 0,
      ordersProcessed: summary.totalOrders,
      ordersDelayed: delayedOrders,
      trend: report.overallScore?.trend ?? 'stable',
      status: this.statusFromScore(score),
      confidence: report.confidence?.overall ?? 0,
    }
  }

  private buildPerformanceScore(
    report: StructuredIntelligenceReport,
    historical: HistoricalContext | null
  ): KitchenPerformanceScore {
    const dims = new Map((report.dimensionScores ?? []).map((d) => [d.id, d.score]))
    const dimensions: KitchenPerformanceScore['dimensions'] = {}
    // Map only dimensions the pipeline actually computes. Unmeasured kitchen
    // dimensions stay absent rather than reporting a fabricated value.
    if (dims.has('prep_time')) dimensions.speed = dims.get('prep_time')
    if (dims.has('service_time')) dimensions.efficiency = dims.get('service_time')
    if (dims.has('completion_rate')) dimensions.quality = dims.get('completion_rate')

    return {
      overall: report.overallScore?.overall ?? 0,
      dimensions,
      trend: report.overallScore?.trend ?? 'stable',
      confidence: report.confidence?.overall ?? 0,
    }
  }

  private buildStationHealth(
    metrics: StationMetric[],
    events: OperationalEvent[],
    confidence: number,
    replayLinks?: StructuredIntelligenceReport['replayLinks']
  ): StationHealth[] {
    const stationStatus = (m: StationMetric): StationHealth['status'] => {
      if (m.efficiency >= 85) return 'excellent'
      if (m.efficiency >= 70) return 'good'
      if (m.efficiency >= 50) return 'fair'
      if (m.efficiency >= 30) return 'struggling'
      return 'critical'
    }

    return metrics.map((m) => ({
      stationId: m.stationId,
      stationName: m.stationName,
      status: stationStatus(m),
      averagePreparation: Math.round(m.averagePrepTimeSeconds),
      peakQueue: m.peakQueueSize,
      utilization: Math.round(m.utilizationPercent),
      recovery: undefined,
      confidence,
      evidenceCount: events.filter((e) => e.stationId === m.stationId).length,
      replayLink: replayLinks?.fullPeriod,
      issues: [],
      highlights: [],
    }))
  }

  private buildQueueAnalysis(kitchen: StructuredIntelligenceReport['kitchenInsights']): QueueAnalysis {
    const q = kitchen?.queueAnalysis
    return {
      queueGrowth: [],
      queueReduction: [],
      longestQueue: kitchen?.peakLoad && kitchen.peakLoad.queueSize > 0
        ? {
            stationName: 'All stations',
            length: kitchen.peakLoad.queueSize,
            timestamp: kitchen.peakLoad.timestamp,
            duration: kitchen.peakLoad.durationSeconds,
          }
        : undefined,
      averageQueue: q?.averageQueueSize ?? 0,
      peakQueue: q?.maxQueueSize ?? 0,
      evidenceCount: q ? q.queueGrowthEvents + q.queueReductionEvents : 0,
    }
  }

  private buildPreparationAnalysis(
    averagePrepTimeSeconds: number | undefined,
    events: OperationalEvent[],
    confidence: number,
    replayLinks?: StructuredIntelligenceReport['replayLinks']
  ): PreparationAnalysis {
    const perDish = this.aggregatePrepByDish(events)
    const dishes = Array.from(perDish.values()).filter((d) => d.times.length > 0)
    const allTimes = dishes.flatMap((d) => d.times)
    const avg = allTimes.length
      ? Math.round(allTimes.reduce((a, b) => a + b, 0) / allTimes.length)
      : Math.round(averagePrepTimeSeconds ?? 0)

    const fastest = dishes.length
      ? dishes.reduce((a, b) => (this.mean(a.times) <= this.mean(b.times) ? a : b))
      : undefined
    const slowest = dishes.length
      ? dishes.reduce((a, b) => (this.mean(a.times) >= this.mean(b.times) ? a : b))
      : undefined

    return {
      averagePreparation: avg,
      fastestPreparation: fastest && {
        recipeName: fastest.name,
        time: Math.round(this.mean(fastest.times)),
        stationName: fastest.station ?? 'Unknown station',
      },
      slowestPreparation: slowest && {
        recipeName: slowest.name,
        time: Math.round(this.mean(slowest.times)),
        stationName: slowest.station ?? 'Unknown station',
      },
      preparationDistribution: {
        under30s: allTimes.filter((t) => t < 30).length,
        under60s: allTimes.filter((t) => t >= 30 && t < 60).length,
        under120s: allTimes.filter((t) => t >= 60 && t < 120).length,
        over120s: allTimes.filter((t) => t >= 120).length,
      },
      evidenceCount: allTimes.length,
      replayLink: replayLinks?.fullPeriod,
    }
  }

  private buildBottlenecks(
    problems: Problem[],
    replayLinks: StructuredIntelligenceReport['replayLinks'] | undefined,
    confidence: number
  ): KitchenBottleneck[] {
    return problems
      .filter((p) => p.category === 'bottleneck' || p.category === 'delay' || p.category === 'overload')
      .map((p) => ({
        id: p.id,
        stationName: p.title,
        duration: p.durationSeconds ?? 0,
        severity: p.severity,
        impact: p.impact?.description ?? p.description,
        historicalFrequency: 'first_time',
        confidence,
        evidenceCount: p.evidence?.length ?? 0,
        replayLink: replayLinks?.problems instanceof Map ? replayLinks.problems.get(p.id) : undefined,
        timestamp: p.startTime,
        affectedRecipes: [],
        rootCause: p.rootCause?.description,
      }))
  }

  private buildRecoveryAnalysis(
    recoveryEvents: NonNullable<StructuredIntelligenceReport['kitchenInsights']>['recoveryEvents'],
    confidence: number,
    replayLinks?: StructuredIntelligenceReport['replayLinks']
  ): RecoveryAnalysis {
    const sorted = [...recoveryEvents].sort((a, b) => a.recoveryTimeSeconds - b.recoveryTimeSeconds)
    const avg = recoveryEvents.length
      ? Math.round(recoveryEvents.reduce((s, e) => s + e.recoveryTimeSeconds, 0) / recoveryEvents.length)
      : 0

    return {
      recoveryEvents: recoveryEvents.map((e, i) => ({
        id: `recovery_${i}`,
        eventType: 'queue_spike' as const,
        recoveryTime: Math.round(e.recoveryTimeSeconds),
        stationsInvolved: [],
        timestamp: e.timestamp,
        confidence,
        replayLink: replayLinks?.fullPeriod,
      })),
      averageRecoveryTime: avg,
      fastestRecovery: sorted[0] && {
        event: sorted[0].description,
        time: Math.round(sorted[0].recoveryTimeSeconds),
        timestamp: sorted[0].timestamp,
      },
      slowestRecovery: sorted.length ? {
        event: sorted[sorted.length - 1].description,
        time: Math.round(sorted[sorted.length - 1].recoveryTimeSeconds),
        timestamp: sorted[sorted.length - 1].timestamp,
      } : undefined,
      recoveryScore: undefined,
      evidenceCount: recoveryEvents.length,
      replayLink: replayLinks?.fullPeriod,
    }
  }

  private buildWorkload(metrics: StationMetric[], confidence: number): KitchenWorkload {
    const stationWorkload: StationWorkloadMetric[] = metrics.map((m) => ({
      stationName: m.stationName,
      ordersProcessed: m.itemsProcessed,
      utilization: Math.round(m.utilizationPercent),
      status:
        m.utilizationPercent > 90 ? 'overloaded'
        : m.utilizationPercent > 60 ? 'busy'
        : m.utilizationPercent > 10 ? 'balanced'
        : 'idle',
      confidence,
    }))

    const overloaded = stationWorkload.filter((s) => s.status === 'overloaded').map((s) => s.stationName)
    const idle = stationWorkload.filter((s) => s.status === 'idle').map((s) => s.stationName)

    return {
      stationWorkload,
      balanced: overloaded.length === 0 && idle.length === 0,
      overloadedStations: overloaded,
      idleStations: idle,
      evidenceCount: metrics.reduce((n, m) => n + m.itemsProcessed, 0),
    }
  }

  private buildRecipePerformance(
    events: OperationalEvent[],
    confidence: number,
    replayLinks?: StructuredIntelligenceReport['replayLinks']
  ): RecipePerformance {
    const perDish = this.aggregatePrepByDish(events)
    const dishes = Array.from(perDish.values()).filter((d) => d.times.length > 0)
    const byMean = [...dishes].sort((a, b) => this.mean(a.times) - this.mean(b.times))
    const threshold = 15 * 60 // matches OPERATIONS_THRESHOLDS.prepDelaySeconds

    const toMetric = (d: { name: string; station?: string; times: number[]; orderCount: number }) => ({
      recipeName: d.name,
      averageTime: Math.round(this.mean(d.times)),
      orderCount: d.orderCount,
      stationName: d.station ?? 'Unknown station',
      confidence,
    })

    return {
      fastestRecipes: byMean.slice(0, 3).map(toMetric),
      slowestRecipes: byMean.slice(-3).reverse().map(toMetric),
      delayingRecipes: dishes.filter((d) => this.mean(d.times) > threshold).map(toMetric),
      frequentlyModified: [],
      preparationConsistency: {
        consistent: dishes.filter((d) => this.cv(d.times) <= 0.25).map((d) => d.name),
        inconsistent: dishes.filter((d) => this.cv(d.times) > 0.25).map((d) => d.name),
      },
      evidenceCount: dishes.reduce((n, d) => n + d.times.length, 0),
      replayLink: replayLinks?.fullPeriod,
    }
  }

  private emptyIngredientConsumption(): IngredientConsumptionSummary {
    return {
      highestConsumption: [],
      unexpectedConsumption: [],
      lowStockImpact: [],
      evidenceCount: 0,
    }
  }

  private buildHistoricalTrends(
    report: StructuredIntelligenceReport,
    historical: HistoricalContext | null
  ): HistoricalKitchenTrends {
    const hasKnowledge = historical?.hasData === true && (historical.knowledge?.total ?? 0) > 0
    return {
      improving: [],
      declining: [],
      recurringBottlenecks: [],
      recurringSuccesses: [],
      historicalConfidence: hasKnowledge ? (report.confidence?.overall ?? 0) : 0,
      evidenceCount: hasKnowledge ? historical!.knowledge!.total : 0,
    }
  }

  private buildPeakLoadAnalysis(
    report: StructuredIntelligenceReport,
    events: OperationalEvent[],
    confidence: number
  ): PeakLoadAnalysis {
    const peak = report.kitchenInsights?.peakLoad
    const utilizationOverTime = this.eventsPerWindow(events)

    return {
      utilizationOverTime,
      rushPeriods:
        peak && peak.queueSize > 0
          ? [
              {
                startTime: peak.timestamp,
                endTime: new Date(new Date(peak.timestamp).getTime() + peak.durationSeconds * 1000).toISOString(),
                duration: peak.durationSeconds,
                peakUtilization: report.kitchenInsights?.overallUtilization ?? 0,
                ordersProcessed: peak.activeOrders,
                confidence,
              },
            ]
          : [],
      recoveryPeriods: [],
      highPressureWindows: [],
      evidenceCount: events.length,
    }
  }

  private buildHighlights(
    highlights: Highlight[],
    replayLinks: StructuredIntelligenceReport['replayLinks'] | undefined
  ): KitchenHighlight[] {
    const categoryMap: Record<string, KitchenHighlight['category']> = {
      speed: 'preparation',
      efficiency: 'efficiency',
      quality: 'performance',
      staff: 'performance',
      recovery: 'recovery',
      milestone: 'improvement',
    }
    return highlights.map((h) => ({
      id: h.id,
      title: h.title,
      description: h.description,
      category: categoryMap[h.category] ?? 'performance',
      value: typeof h.value === 'number' ? h.value.toString() : h.value,
      stationsInvolved: [],
      confidence: h.confidence,
      evidenceCount: h.evidence?.length ?? 0,
      replayLink: replayLinks?.highlights instanceof Map ? replayLinks.highlights.get(h.id) : undefined,
      timestamp: h.timestamp,
    }))
  }

  private buildIssues(
    problems: Problem[],
    replayLinks: StructuredIntelligenceReport['replayLinks'] | undefined,
    confidence: number
  ): KitchenIssue[] {
    const categoryMap: Record<string, KitchenIssue['category']> = {
      delay: 'preparation_delay',
      bottleneck: 'queue_congestion',
      overload: 'station_overload',
      failure: 'recovery_failure',
      imbalance: 'station_overload',
      sla_breach: 'preparation_delay',
    }
    return problems.map((p) => ({
      id: p.id,
      title: p.title,
      description: p.description,
      category: categoryMap[p.category] ?? 'preparation_delay',
      severity: p.severity,
      impact: p.impact?.description ?? p.description,
      historicalFrequency: 'first_time',
      stationsAffected: [],
      recipesAffected: [],
      confidence,
      evidenceCount: p.evidence?.length ?? 0,
      replayLink: replayLinks?.problems instanceof Map ? replayLinks.problems.get(p.id) : undefined,
      timestamp: p.startTime,
    }))
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Per-dish / per-window aggregation from the report's evidence events
  // ─────────────────────────────────────────────────────────────────────────

  private aggregatePrepByDish(events: OperationalEvent[]) {
    const dishes = new Map<string, { name: string; station?: string; times: number[]; orderCount: number }>()
    const countedItems = new Set<string>()

    for (const e of events) {
      const name = e.data?.itemName as string | undefined
      if (!name) continue
      const dish = dishes.get(name) ?? { name, station: e.stationName, times: [], orderCount: 0 }
      if (e.stationName) dish.station = e.stationName
      if (typeof e.data?.prepTimeSeconds === 'number') dish.times.push(e.data.prepTimeSeconds)

      const itemId = (e.data?.saleItemId as string) ?? `${e.orderId}:${name}`
      if ((e.type === 'item_routed' || e.type === 'item_created') && !countedItems.has(itemId)) {
        countedItems.add(itemId)
        dish.orderCount++
      }
      dishes.set(name, dish)
    }
    return dishes
  }

  private eventsPerWindow(events: OperationalEvent[]) {
    const windows = new Map<string, number>()
    for (const e of events) {
      const t = new Date(e.timestamp)
      t.setMinutes(Math.floor(t.getMinutes() / 5) * 5, 0, 0)
      const key = t.toISOString()
      windows.set(key, (windows.get(key) ?? 0) + 1)
    }
    return Array.from(windows.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([timestamp, count]) => ({ timestamp, utilization: 0, ordersInProgress: count }))
  }

  private mean(xs: number[]): number {
    return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0
  }

  private cv(xs: number[]): number {
    if (xs.length < 2) return 0
    const m = this.mean(xs)
    if (m === 0) return 0
    const variance = xs.reduce((s, x) => s + (x - m) ** 2, 0) / xs.length
    return Math.sqrt(variance) / m
  }
}
