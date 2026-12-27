/**
 * Kitchen + Menu Intelligence — truthfulness regression tests
 *
 * Guarantees the builders emit only values derivable from the incoming
 * StructuredIntelligenceReport — no demo dishes, no hardcoded scores,
 * no fabricated comparisons.
 */

import { describe, it, expect } from 'vitest'
import { KitchenReportBuilder } from '../report-builder'
import type { KitchenIntelligenceRequest } from '../types'
import { MenuReportBuilder } from '../../menu-intelligence/report-builder'
import type { MenuIntelligenceRequest } from '../../menu-intelligence/types'
import type { StructuredIntelligenceReport, OperationalEvent } from '@/lib/intelligence'

const DEMO_DISHES = ['Grilled Ribeye', 'House Burger', 'Pasta Carbonara', 'Fish of the Day', 'Lamb Chops', 'French Fries', 'House Salad']
const DEMO_STATIONS = ['Grill', 'Fryer', 'Cold Kitchen', 'Dessert', 'Bar']

function evt(partial: Partial<OperationalEvent>): OperationalEvent {
  return {
    id: partial.id ?? `e_${Math.random()}`,
    businessId: 'biz_test',
    orderId: 'order_1',
    type: 'item_routed',
    timestamp: '2025-01-01T12:00:00.000Z',
    ...partial,
  } as OperationalEvent
}

function makeReport(events: OperationalEvent[]): StructuredIntelligenceReport {
  return {
    metadata: { id: 'rep_1', generatedAt: '2025-01-01T15:00:00.000Z' },
    serviceSummary: {
      totalOrders: 3,
      completedOrders: 2,
      cancelledOrders: 1,
      averagePrepTimeSeconds: 300,
      averageServiceTimeSeconds: 600,
      totalEvents: events.length,
    },
    overallScore: { overall: 72, trend: 'stable' },
    dimensionScores: [
      { id: 'prep_time', score: 68 },
      { id: 'completion_rate', score: 80 },
    ],
    confidence: { overall: 0.61 },
    problems: [],
    highlights: [],
    kitchenInsights: {
      stationMetrics: [
        {
          stationId: 'st_main',
          stationName: 'Main Kitchen',
          itemsProcessed: 4,
          averagePrepTimeSeconds: 310,
          peakQueueSize: 3,
          utilizationPercent: 55,
          efficiency: 78,
        },
      ],
      queueAnalysis: { averageQueueSize: 1.5, maxQueueSize: 3, queueGrowthEvents: 2, queueReductionEvents: 1 },
      recoveryEvents: [],
      peakLoad: { timestamp: '2025-01-01T12:30:00.000Z', queueSize: 3, durationSeconds: 600, activeOrders: 2 },
      overallUtilization: 55,
    },
    evidence: {
      totalEvidence: events.length,
      events: new Map(events.map((e) => [e.id, e])),
    },
    replayLinks: { fullPeriod: '/replay/p1' },
  } as unknown as StructuredIntelligenceReport
}

const REAL_EVENTS: OperationalEvent[] = [
  evt({ id: 'e1', orderId: 'o1', type: 'item_routed', stationId: 'st_main', stationName: 'Main Kitchen', data: { itemName: 'Rehearsal Burger', saleItemId: 'si1' } }),
  evt({ id: 'e2', orderId: 'o1', type: 'item_ready', stationId: 'st_main', stationName: 'Main Kitchen', data: { itemName: 'Rehearsal Burger', saleItemId: 'si1', prepTimeSeconds: 420 } }),
  evt({ id: 'e3', orderId: 'o2', type: 'item_routed', stationId: 'st_main', stationName: 'Main Kitchen', data: { itemName: 'Rehearsal Fries', saleItemId: 'si2' } }),
  evt({ id: 'e4', orderId: 'o2', type: 'item_ready', stationId: 'st_main', stationName: 'Main Kitchen', data: { itemName: 'Rehearsal Fries', saleItemId: 'si2', prepTimeSeconds: 180 } }),
  evt({ id: 'e5', orderId: 'o3', type: 'item_routed', stationId: 'st_main', stationName: 'Main Kitchen', data: { itemName: 'Rehearsal Burger', saleItemId: 'si3' } }),
  evt({ id: 'e6', orderId: 'o3', type: 'item_canceled', stationId: 'st_main', stationName: 'Main Kitchen', data: { itemName: 'Rehearsal Burger', saleItemId: 'si3' } }),
]

const kitchenRequest: KitchenIntelligenceRequest = {
  businessId: 'biz_test',
  reportingPeriod: { type: 'today', label: 'Today', startTime: '2025-01-01T00:00:00.000Z', endTime: '2025-01-01T23:59:59.000Z' },
}
const menuRequest: MenuIntelligenceRequest = {
  businessId: 'biz_test',
  reportingPeriod: { type: 'today', label: 'Today', startTime: '2025-01-01T00:00:00.000Z', endTime: '2025-01-01T23:59:59.000Z' },
} as MenuIntelligenceRequest

function allStrings(value: unknown, acc: string[] = []): string[] {
  if (typeof value === 'string') acc.push(value)
  else if (Array.isArray(value)) value.forEach((v) => allStrings(v, acc))
  else if (value && typeof value === 'object') Object.values(value).forEach((v) => allStrings(v, acc))
  return acc
}

describe('KitchenReportBuilder truthfulness', () => {
  const report = new KitchenReportBuilder().build(makeReport(REAL_EVENTS), null, kitchenRequest)
  const strings = allStrings(report)

  it('contains no demo dish or station names', () => {
    for (const fake of [...DEMO_DISHES, ...DEMO_STATIONS]) {
      expect(strings.filter((s) => s.includes(fake))).toEqual([])
    }
  })

  it('emits only real station names', () => {
    expect(report.stationHealth.map((s) => s.stationName)).toEqual(['Main Kitchen'])
  })

  it('derives recipe performance from real item names', () => {
    const names = [
      ...report.recipePerformance.fastestRecipes.map((r) => r.recipeName),
      ...report.recipePerformance.slowestRecipes.map((r) => r.recipeName),
    ]
    expect(names.length).toBeGreaterThan(0)
    for (const n of names) expect(['Rehearsal Burger', 'Rehearsal Fries']).toContain(n)
  })

  it('reports real scores and counts', () => {
    expect(report.overview.operationalScore).toBe(72)
    expect(report.overview.ordersProcessed).toBe(3)
    expect(report.confidence).toBe(0.61)
  })

  it('leaves unmeasurable sections honestly empty', () => {
    expect(report.ingredientConsumption.highestConsumption).toEqual([])
    expect(report.historicalTrends.improving).toEqual([])
  })
})

describe('MenuReportBuilder truthfulness', () => {
  const report = new MenuReportBuilder().build(makeReport(REAL_EVENTS), null, menuRequest)
  const strings = allStrings(report)

  it('contains no demo dish names', () => {
    for (const fake of DEMO_DISHES) {
      expect(strings.filter((s) => s.includes(fake))).toEqual([])
    }
  })

  it('lists only real dishes', () => {
    const ordered = report.topPerforming.mostOrdered.map((d) => d.dishName).sort()
    expect(ordered).toEqual(['Rehearsal Burger', 'Rehearsal Fries'].sort())
    expect(report.overview.popularItems.sort()).toEqual(['Rehearsal Burger', 'Rehearsal Fries'].sort())
  })

  it('derives real order counts', () => {
    const burger = report.topPerforming.mostOrdered.find((d) => d.dishName === 'Rehearsal Burger')
    expect(burger?.orderCount).toBe(2)
  })

  it('flags real cancellations only', () => {
    expect(report.cancellationAnalysis.cancelledDishes.map((d) => d.dishName)).toEqual(['Rehearsal Burger'])
    expect(report.cancellationAnalysis.cancelledDishes[0].cancellationCount).toBe(1)
  })

  it('returns honest empty states for unmeasurable insights', () => {
    expect(report.modificationAnalysis.mostModified).toEqual([])
    expect(report.historicalTrends.longTermPopularity).toEqual([])
  })
})
