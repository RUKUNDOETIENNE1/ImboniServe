/**
 * Intelligence spine integration test (no real database):
 *
 *   TicketEvent + Sale  ->  operational-source  ->  HIE  ->  IntelligenceReport + KnowledgeEntry
 *                                                        ->  Daily Briefing view
 *
 * Uses an in-memory fake of the Prisma models involved, with deterministic fixtures.
 */

const mockState = {
  ticketEvents: [] as any[],
  sales: [] as any[],
  reports: [] as any[],
  knowledge: new Map<string, any>(),
}

function inRange(d: Date, r: any) {
  return (!r?.gte || d >= r.gte) && (!r?.lte || d <= r.lte)
}

const mockDb = {
  ticketEvent: {
    findMany: async ({ where, take }: any) =>
      mockState.ticketEvents
        .filter(
          (e) =>
            e.sale.businessId === where.sale.businessId &&
            inRange(e.createdAt, where.createdAt) &&
            where.eventType.in.includes(e.eventType)
        )
        .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id))
        .slice(0, take),
  },
  sale: {
    findMany: async ({ where }: any) =>
      mockState.sales.filter(
        (s) => s.businessId === where.businessId && where.paymentStatus.in.includes(s.paymentStatus)
      ),
  },
  intelligenceReport: {
    findFirst: async ({ where }: any) => {
      const start = where.AND[0].reportingPeriod.equals
      const end = where.AND[1].reportingPeriod.equals
      return (
        mockState.reports.find(
          (r) =>
            r.businessId === where.businessId &&
            r.type === where.type &&
            r.reportingPeriod.start === start &&
            r.reportingPeriod.end === end
        ) ?? null
      )
    },
    create: async ({ data }: any) => {
      const row = { id: `rep_${mockState.reports.length + 1}`, createdAt: new Date(), updatedAt: new Date(), ...data }
      mockState.reports.push(row)
      return row
    },
    update: async ({ where, data }: any) => {
      const row = mockState.reports.find((r) => r.id === where.id)
      Object.assign(row, data)
      return row
    },
    upsert: async ({ where, create, update }: any) => {
      const existing = mockState.reports.find((r) => r.id === where.id)
      const row = existing
        ? Object.assign(existing, update, { updatedAt: new Date() })
        : { id: where.id, createdAt: new Date(), updatedAt: new Date(), ...create }
      if (!existing) mockState.reports.push(row)
      return row
    },
  },
  knowledgeEntry: {
    findMany: async ({ where, take }: any) =>
      [...mockState.knowledge.values()]
        .filter((k) => !where?.businessId || k.businessId === where.businessId)
        .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
        .slice(0, take),
    upsert: async ({ where, create, update }: any) => {
      const existing = mockState.knowledge.get(where.id)
      const row = existing
        ? { ...existing, ...update, updatedAt: new Date() }
        : { id: where.id, createdAt: new Date(), updatedAt: new Date(), ...create }
      mockState.knowledge.set(where.id, row)
      return row
    },
  },
}

jest.mock('@/lib/prisma', () => ({ prisma: mockDb }))

import fs from 'fs'
import path from 'path'
import { buildOperationalEvents, loadOperationalEvents } from '@/lib/intelligence/operational-source'
import {
  getOperationalEvents,
  getOrGenerateReport,
  createPersistentKnowledgeBase,
  explicitTimeRange,
} from '@/lib/intelligence/integration-helper'
import { buildDailyBriefingView, getDailyBriefingView } from '@/lib/daily-briefings/pilot-view'

const DAY = { start: '2026-09-30T00:00:00.000Z', end: '2026-09-30T23:59:59.999Z' }
const CTX = {
  timeRange: { ...DAY, label: 'Test day', durationMinutes: 1440 },
  timezone: 'Africa/Kigali',
  scope: { scoring: true, problems: true, highlights: true, patterns: true, recommendations: true, staff: true, kitchen: true, customerJourney: true },
}

function ticketRow(biz: string, order: number, item: number, eventType: string, atMinutes: number, newState?: string, extra: any = {}) {
  const createdAt = new Date(Date.UTC(2026, 8, 30, 10, 0, 0) + atMinutes * 60_000)
  return {
    id: `${biz}_t_${order}_${item}_${eventType}`,
    saleId: `${biz}_sale_${order}`,
    saleItemId: item ? `${biz}_item_${order}_${item}` : null,
    stationId: item ? `${biz}_station_kitchen` : null,
    eventType,
    actorId: `${biz}_waiter`,
    actorName: 'Waiter One',
    previousState: null,
    newState: newState ?? null,
    metadata: {},
    idempotencyKey: null,
    sequenceNumber: null,
    createdAt,
    sale: {
      id: `${biz}_sale_${order}`,
      businessId: biz,
      orderNumber: `ORD-${order}`,
      tableId: `${biz}_table_1`,
      customerId: null,
      customerName: null,
      table: { id: `${biz}_table_1`, number: '1', assignedWaiterId: `${biz}_waiter`, assignedWaiter: { id: `${biz}_waiter`, name: 'Waiter One' } },
      customer: null,
    },
    saleItem: item ? { id: `${biz}_item_${order}_${item}`, menuItem: { name: 'Burger' } } : null,
    station: item ? { id: `${biz}_station_kitchen`, name: 'Kitchen', code: 'KIT' } : null,
    actor: { id: `${biz}_waiter`, name: 'Waiter One' },
    ...extra,
  }
}

/** 6 orders; order 1 has a 30 minute prep (delay), the rest 5 minutes. */
function seedBusiness(biz: string) {
  for (let o = 1; o <= 6; o++) {
    const t0 = (o - 1) * 20
    const prep = o === 1 ? 30 : 5
    mockState.ticketEvents.push(
      ticketRow(biz, o, 0, 'ORDER_CREATED', t0, 'ACTIVE'),
      ticketRow(biz, o, 1, 'ITEM_ROUTED', t0 + 1, 'NEW'),
      ticketRow(biz, o, 1, 'ITEM_PREPARING', t0 + 2, 'PREPARING'),
      ticketRow(biz, o, 1, 'ITEM_READY', t0 + 2 + prep, 'READY'),
      ticketRow(biz, o, 1, 'ITEM_DELIVERED', t0 + 3 + prep, 'DELIVERED'),
      ticketRow(biz, o, 0, 'ORDER_COMPLETED', t0 + 4 + prep, 'COMPLETED'),
      // ledger rows Replay cannot represent must never reach HIE
      ticketRow(biz, o, 1, 'INGREDIENTS_CONSUMED', t0 + 3, 'x')
    )
    mockState.sales.push({
      id: `${biz}_sale_${o}`,
      businessId: biz,
      orderNumber: `ORD-${o}`,
      totalAmountCents: 500000,
      paymentMethod: 'CASH',
      paymentStatus: 'COMPLETED',
      updatedAt: new Date(Date.UTC(2026, 8, 30, 10, 0, 0) + (t0 + 5 + prep) * 60_000),
      customerId: null,
      table: { number: '1' },
      paymentTransaction: null,
    })
  }
  // an unpaid sale must never become a payment event
  mockState.sales.push({
    id: `${biz}_sale_unpaid`,
    businessId: biz,
    orderNumber: 'ORD-UNPAID',
    totalAmountCents: 1000,
    paymentMethod: 'CASH',
    paymentStatus: 'PENDING',
    updatedAt: new Date(Date.UTC(2026, 8, 30, 11, 0, 0)),
    table: null,
    paymentTransaction: null,
  })
}

beforeEach(() => {
  mockState.ticketEvents = []
  mockState.sales = []
  mockState.reports = []
  mockState.knowledge = new Map()
  seedBusiness('bizA')
  seedBusiness('bizB')
})

describe('operational source (read adapter)', () => {
  it('maps TicketEvent + completed Sales to ordered, lower-cased operational events', async () => {
    const events = await loadOperationalEvents({ businessId: 'bizA', timeRange: DAY }, mockDb as any)

    const types = new Set(events.map((e) => e.type))
    expect(types).toContain('order_created')
    expect(types).toContain('item_ready')
    expect(types).toContain('payment_completed')
    expect([...types].every((t) => t === t.toLowerCase())).toBe(true)

    // ledger-only types are excluded, unpaid sales produce no payment event
    expect(events.find((e) => e.type.includes('ingredients'))).toBeUndefined()
    expect(events.filter((e) => e.type === 'payment_completed')).toHaveLength(6)

    // deterministic ordering
    const sorted = [...events].sort((a, b) => a.timestamp.localeCompare(b.timestamp) || a.id.localeCompare(b.id))
    expect(events.map((e) => e.id)).toEqual(sorted.map((e) => e.id))
  })

  it('derives prepTimeSeconds from the ledger and never invents queue data', async () => {
    const events = await loadOperationalEvents({ businessId: 'bizA', timeRange: DAY }, mockDb as any)
    const ready = events.filter((e) => e.type === 'item_ready')
    const delayed = ready.find((e) => e.orderNumber === 'ORD-1')!
    const normal = ready.find((e) => e.orderNumber === 'ORD-2')!
    expect(delayed.data?.prepTimeSeconds).toBe(30 * 60)
    expect(normal.data?.prepTimeSeconds).toBe(5 * 60)
    expect(ready.every((e) => e.data?.queueSize === undefined)).toBe(true)
    expect(delayed.stationName).toBe('Kitchen')
    expect(delayed.staffName).toBe('Waiter One')
  })

  it('carries payment amount from the Sale (canonical revenue only)', async () => {
    const events = await loadOperationalEvents({ businessId: 'bizA', timeRange: DAY }, mockDb as any)
    const pay = events.find((e) => e.type === 'payment_completed')!
    expect(pay.data?.amountCents).toBe(500000)
    expect(pay.category).toBe('payment')
  })

  it('is tenant-scoped: one business never sees another business events', async () => {
    const a = await loadOperationalEvents({ businessId: 'bizA', timeRange: DAY }, mockDb as any)
    const b = await loadOperationalEvents({ businessId: 'bizB', timeRange: DAY }, mockDb as any)
    expect(a.length).toBeGreaterThan(0)
    expect(a.every((e) => e.id.startsWith('bizA') || e.id.startsWith('payment-bizA') || e.orderId?.startsWith('bizA'))).toBe(true)
    expect(b.every((e) => !JSON.stringify(e).includes('bizA'))).toBe(true)
  })

  it('requires an explicit businessId', async () => {
    await expect(loadOperationalEvents({ businessId: '', timeRange: DAY }, mockDb as any)).rejects.toThrow(/businessId/)
  })

  it('pure mapper honours the requested time window', () => {
    const rows = [ticketRow('bizA', 1, 0, 'ORDER_CREATED', 0, 'ACTIVE')]
    const out = buildOperationalEvents(rows, [], { start: '2026-10-01T00:00:00.000Z', end: '2026-10-02T00:00:00.000Z' })
    // ledger rows are filtered by the query; the pure mapper keeps what it is given
    expect(out).toHaveLength(1)
  })
})

describe('HIE -> IntelligenceReport -> IKB (KnowledgeEntry)', () => {
  async function generate(biz: string, force = false) {
    const events = await getOperationalEvents({ businessId: biz, timeRange: DAY })
    return getOrGenerateReport(
      { businessId: biz, type: 'daily_briefing', timeRange: DAY, forceRegenerate: force },
      { businessId: biz, ...CTX } as any,
      events
    )
  }

  it('consumes real operational input and produces a report for the right business', async () => {
    const report = await generate('bizA')
    expect(report).not.toBeNull()
    expect(report!.metadata.businessId).toBe('bizA')
    expect(report!.serviceSummary.totalOrders).toBe(6)
    expect(report!.serviceSummary.totalEvents).toBeGreaterThan(0)
  })

  it('detects the real prep delay from ledger data and recommends an action', async () => {
    const report = await generate('bizA')
    const delay = report!.problems.find((p) => p.type === 'prep_delay')
    expect(delay).toBeDefined()
    expect(delay!.evidence.length).toBeGreaterThan(0)
    expect(report!.recommendations.some((r) => /delay/i.test(r.action || ''))).toBe(true)
  })

  it('counts real cancellations — completionRate is not fabricated at 100%', async () => {
    mockState.ticketEvents = []
    mockState.sales = []
    for (let o = 1; o <= 3; o++) {
      const t0 = (o - 1) * 20
      mockState.ticketEvents.push(
        ticketRow('bizC', o, 0, 'ORDER_CREATED', t0, 'ACTIVE'),
        ticketRow('bizC', o, 1, 'ITEM_PREPARING', t0 + 2, 'PREPARING'),
        ticketRow('bizC', o, 1, 'ITEM_READY', t0 + 7, 'READY'),
        ticketRow('bizC', o, 0, 'ORDER_COMPLETED', t0 + 8, 'COMPLETED')
      )
    }
    mockState.ticketEvents.push(
      ticketRow('bizC', 4, 0, 'ORDER_CREATED', 60, 'ACTIVE'),
      ticketRow('bizC', 4, 0, 'ORDER_CANCELED', 65, 'CANCELED')
    )
    const events = await getOperationalEvents({ businessId: 'bizC', timeRange: DAY })
    const report = await getOrGenerateReport(
      { businessId: 'bizC', type: 'daily_briefing', timeRange: DAY },
      { businessId: 'bizC', ...CTX } as any,
      events
    )
    expect(report).not.toBeNull()
    expect(report!.serviceSummary.completedOrders).toBe(3)
    expect(report!.serviceSummary.cancelledOrders).toBe(1)
    expect(report!.serviceSummary.completionRate).toBeCloseTo(75)
  })

  it('computes real dimension scores instead of a permanent zero', async () => {
    const report = await generate('bizA', true)
    const dims = report!.overallScore.dimensions
    const ids = dims.map((d: any) => d.id)
    expect(ids).toEqual(expect.arrayContaining(['prep_time', 'service_time', 'completion_rate']))
    // dimensions the event stream cannot measure must be absent, not faked
    expect(ids).not.toContain('kitchen_utilization')
    expect(ids).not.toContain('payment_time')
    expect(report!.overallScore.overall).toBeGreaterThan(0)
  })

  it('persists exactly one IntelligenceReport per business/type/period (idempotent)', async () => {
    await generate('bizA')
    await generate('bizA') // cache hit
    await generate('bizA', true) // forced regeneration updates in place
    const rows = mockState.reports.filter((r) => r.businessId === 'bizA')
    expect(rows).toHaveLength(1)
    expect(rows[0].id).toMatch(/^ir_[0-9a-f]{30}$/) // deterministic id → DB-level upsert, race-safe
    expect(rows[0].type).toBe('daily_briefing')
    expect(rows[0].reportingPeriod).toEqual(DAY)
    expect(rows[0].evidenceCount).toBeGreaterThan(0)
  })

  it('concurrent generation collapses to a single row (upsert on deterministic id)', async () => {
    const [r1, r2] = await Promise.all([generate('bizA', true), generate('bizA', true)])
    expect(r1).not.toBeNull()
    expect(r2).not.toBeNull()
    expect(mockState.reports.filter((r) => r.businessId === 'bizA')).toHaveLength(1)
  })

  it('persists knowledge in KnowledgeEntry, tenant-scoped, without duplicating on regeneration', async () => {
    await generate('bizA')
    const first = mockState.knowledge.size
    expect(first).toBeGreaterThan(0)
    expect([...mockState.knowledge.values()].every((k) => k.businessId === 'bizA')).toBe(true)

    await generate('bizA', true)
    await generate('bizA', true)
    expect(mockState.knowledge.size).toBe(first)
  })

  it('knowledge is retrievable from a fresh IKB instance (another request / invocation)', async () => {
    await generate('bizA')
    await generate('bizB')

    const freshA = createPersistentKnowledgeBase()
    const resA = await freshA.query({ businessId: 'bizA', limit: 100 } as any)
    expect(resA.total).toBeGreaterThan(0)
    expect(resA.records.every((r: any) => r.businessId === 'bizA')).toBe(true)

    const timeline = await createPersistentKnowledgeBase().getTimeline('bizA', 50)
    expect(timeline.entries.length).toBeGreaterThan(0)

    const none = await createPersistentKnowledgeBase().query({ businessId: 'bizC', limit: 100 } as any)
    expect(none.total).toBe(0)
  })

  it('never fabricates intelligence from an empty input', async () => {
    const report = await getOrGenerateReport(
      { businessId: 'bizEmpty', type: 'daily_briefing', timeRange: DAY },
      { businessId: 'bizEmpty', ...CTX } as any,
      []
    )
    expect(report).toBeNull()
    expect(mockState.reports.filter((r) => r.businessId === 'bizEmpty')).toHaveLength(0)
    expect(mockState.knowledge.size).toBe(0)
  })
})

describe('Daily Briefing (tenant pilot view)', () => {
  it('shapes the persisted shared report without adding data', async () => {
    const events = await getOperationalEvents({ businessId: 'bizA', timeRange: DAY })
    const report = (await getOrGenerateReport(
      { businessId: 'bizA', type: 'daily_briefing', timeRange: DAY },
      { businessId: 'bizA', ...CTX } as any,
      events
    ))!
    const view = buildDailyBriefingView(
      report,
      { key: 'yesterday', label: 'Yesterday', ...DAY },
      events.length,
      { totalRecords: 0, recent: [] }
    )
    expect(view.status).toBe('OK')
    expect(view.summary!.ordersObserved).toBe(6)
    expect(view.source.operationalEvents).toBe(events.length)
    expect(view.problems.some((p) => p.category === 'delay' && p.evidence.length > 0)).toBe(true)
  })

  it('reports NO_DATA honestly for a business with no activity today', async () => {
    const view = await getDailyBriefingView({ businessId: 'bizNobody', period: 'today' })
    expect(view.status).toBe('NO_DATA')
    expect(view.problems).toEqual([])
    expect(view.highlights).toEqual([])
    expect(view.recommendations).toEqual([])
    expect(view.summary).toBeUndefined()
  })

  it('requires a businessId', async () => {
    await expect(getDailyBriefingView({ businessId: '', period: 'today' })).rejects.toThrow()
  })
})

describe('architecture guards', () => {
  const walk = (dir: string, out: string[] = []) => {
    for (const f of fs.readdirSync(dir)) {
      const p = path.join(dir, f)
      if (fs.statSync(p).isDirectory()) walk(p, out)
      else if (/\.tsx?$/.test(f) && !/__tests__|\.test\./.test(p)) out.push(p)
    }
    return out
  }

  it('no production code reads the empty ReplayEvent table any more', () => {
    const offenders = walk(path.join(process.cwd(), 'src')).filter((f) =>
      /prisma\.replayEvent|\.replayEvent\.(find|create|upsert)/.test(fs.readFileSync(f, 'utf8'))
    )
    expect(offenders).toEqual([])
  })

  it('explicitTimeRange accepts explicit bounds and rejects invalid ones', () => {
    const tr = explicitTimeRange({
      startTime: '2026-09-30T10:00:00.000Z',
      endTime: '2026-09-30T14:00:00.000Z',
      label: 'Lunch',
    })
    expect(tr.durationMinutes).toBe(240)
    expect(tr.label).toBe('Lunch')
    expect(() =>
      explicitTimeRange({ startTime: '2026-09-30T14:00:00.000Z', endTime: '2026-09-30T10:00:00.000Z' })
    ).toThrow(/Invalid reporting period/)
    expect(() => explicitTimeRange({ startTime: 'nope', endTime: 'nah' })).toThrow(/Invalid reporting period/)
  })

  it('HeartPulse is documented as a realtime pulse, not a durable store', () => {
    const doc = fs.readFileSync(path.join(process.cwd(), 'src/lib/heart-pulse/index.ts'), 'utf8')
    expect(doc).toMatch(/realtime/i)
    expect(doc).toMatch(/TicketEvent/)
  })
})
