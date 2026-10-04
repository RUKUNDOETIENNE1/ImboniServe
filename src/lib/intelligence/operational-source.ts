/**
 * Operational Intelligence Source (read adapter)
 *
 * The single, read-only bridge from ImboniServe operational truth to HIE.
 *
 *   TicketEvent (durable event ledger)  ──┐
 *   Sale / PaymentTransaction (money)   ──┼─► OperationalEvent[]  ─► HIE pipeline
 *   Replay transformer (shared mapping) ──┘
 *
 * Rules:
 *  - NO new tables, NO copies of operational data, NO writes.
 *  - Every query is scoped by an explicit businessId.
 *  - Payment events are DERIVED from completed Sales (canonical revenue predicate);
 *    they are never fabricated into TicketEvent.
 *  - Deterministic: ordered by (timestamp, id).
 *  - Event types are lower-cased (e.g. ITEM_READY -> item_ready) because HIE analysers
 *    match on substrings such as 'ready', 'preparing', 'completed'.
 */

import { prisma } from '@/lib/prisma'
import type { OperationalEvent } from './types'
import {
  transformTicketEvents,
  transformPaymentEvent,
  REPLAYABLE_TICKET_EVENT_TYPES,
} from '@/lib/service-replay/transformer'
import type { ReplayEvent } from '@/lib/service-replay/types'
import { completedRevenueWhere } from '@/lib/revenue/completed-revenue'

export interface OperationalSourceQuery {
  businessId: string
  timeRange: { start: string; end: string }
  /** Optional filter on lower-cased operational event types (e.g. ['item_ready']) */
  eventTypes?: string[]
  /** Safety cap on ledger rows read (default 10_000) */
  limit?: number
}

type SourceDb = Pick<typeof prisma, 'ticketEvent' | 'sale'>

const DEFAULT_LIMIT = 10_000

const TICKET_INCLUDE = {
  sale: {
    select: {
      id: true,
      orderNumber: true,
      tableId: true,
      customerId: true,
      customerName: true,
      table: {
        select: {
          id: true,
          number: true,
          assignedWaiterId: true,
          assignedWaiter: { select: { id: true, name: true } },
        },
      },
      customer: { select: { id: true, name: true } },
    },
  },
  saleItem: { select: { id: true, menuItem: { select: { name: true } } } },
  station: { select: { id: true, name: true, code: true } },
  actor: { select: { id: true, name: true } },
} as const

/** Minimal shape of a completed sale needed to derive a payment event. */
export interface CompletedSaleRow {
  id: string
  orderNumber: string
  totalAmountCents: number
  paymentMethod: string | null
  paymentStatus: string
  updatedAt: Date
  customerId?: string | null
  table?: { number: string } | null
  paymentTransaction?: { id: string; paidAt: Date | null } | null
}

/** Read TicketEvent + completed Sales for one business and return HIE input. */
export async function loadOperationalEvents(
  query: OperationalSourceQuery,
  db: SourceDb = prisma
): Promise<OperationalEvent[]> {
  const { businessId } = query
  if (!businessId) throw new Error('loadOperationalEvents requires an explicit businessId')

  const start = new Date(query.timeRange.start)
  const end = new Date(query.timeRange.end)

  const ticketEvents = await db.ticketEvent.findMany({
    where: {
      createdAt: { gte: start, lte: end },
      eventType: { in: REPLAYABLE_TICKET_EVENT_TYPES as any },
      sale: { businessId },
    },
    include: TICKET_INCLUDE,
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    take: query.limit ?? DEFAULT_LIMIT,
  })

  const sales = (await db.sale.findMany({
    where: {
      businessId,
      ...completedRevenueWhere(),
      OR: [
        { paymentTransaction: { paidAt: { gte: start, lte: end } } },
        { updatedAt: { gte: start, lte: end } },
      ],
    },
    select: {
      id: true,
      orderNumber: true,
      totalAmountCents: true,
      paymentMethod: true,
      paymentStatus: true,
      updatedAt: true,
      customerId: true,
      table: { select: { number: true } },
      paymentTransaction: { select: { id: true, paidAt: true } },
    },
    orderBy: [{ updatedAt: 'asc' }, { id: 'asc' }],
    take: query.limit ?? DEFAULT_LIMIT,
  })) as unknown as CompletedSaleRow[]

  const events = buildOperationalEvents(ticketEvents as any[], sales, query.timeRange)
  return query.eventTypes?.length
    ? events.filter((e) => query.eventTypes!.includes(e.type))
    : events
}

/**
 * Pure mapping (no I/O): TicketEvent rows + completed Sale rows -> OperationalEvent[].
 * Exported for deterministic tests.
 */
export function buildOperationalEvents(
  ticketEvents: any[],
  completedSales: CompletedSaleRow[],
  timeRange?: { start: string; end: string }
): OperationalEvent[] {
  const replayEvents: ReplayEvent[] = transformTicketEvents(ticketEvents)
  const prepSeconds = computePrepSeconds(replayEvents)

  const fromLedger = replayEvents.map((r) => toOperationalEvent(r, prepSeconds.get(r.id)))

  const startMs = timeRange ? new Date(timeRange.start).getTime() : -Infinity
  const endMs = timeRange ? new Date(timeRange.end).getTime() : Infinity

  const fromSales: OperationalEvent[] = []
  for (const sale of completedSales) {
    const ts = sale.paymentTransaction?.paidAt ?? sale.updatedAt
    const ms = ts.getTime()
    if (ms < startMs || ms > endMs) continue
    const replay = transformPaymentEvent({
      id: sale.paymentTransaction?.id ?? sale.id,
      orderId: sale.id,
      orderNumber: sale.orderNumber,
      status: 'COMPLETED',
      paymentMethod: sale.paymentMethod ?? 'UNKNOWN',
      amountCents: sale.totalAmountCents,
      timestamp: ts,
      tableNumber: sale.table?.number,
    })
    const op = toOperationalEvent(replay)
    if (sale.customerId) op.customerId = sale.customerId
    op.data = { ...op.data, amountCents: sale.totalAmountCents, source: 'sale' }
    fromSales.push(op)
  }

  return [...fromLedger, ...fromSales].sort(
    (a, b) => a.timestamp.localeCompare(b.timestamp) || a.id.localeCompare(b.id)
  )
}

function categoryFor(replayType: string, replayCategory: string): string {
  if (replayType.startsWith('ORDER_')) return 'order'
  if (replayType.startsWith('ITEM_') || replayType === 'STATION_CHANGED') return 'kitchen'
  if (replayType.startsWith('PAYMENT_')) return 'payment'
  if (
    replayType.startsWith('SLA_') ||
    replayType.startsWith('PROMISE_') ||
    ['MANUAL_OVERRIDE', 'RECONCILIATION', 'CONFLICT_DETECTED', 'INVALID_TRANSITION'].includes(replayType)
  ) {
    return 'system'
  }
  const fallback: Record<string, string> = {
    waiter: 'service',
    table: 'service',
    reservation: 'customer',
    kitchen: 'kitchen',
    order: 'order',
    payment: 'payment',
  }
  return fallback[replayCategory] ?? 'system'
}

function toOperationalEvent(r: ReplayEvent, prepTimeSeconds?: number): OperationalEvent {
  const data: Record<string, unknown> = {
    description: r.description,
    ...(r.metadata ?? {}),
  }
  if (prepTimeSeconds !== undefined) data.prepTimeSeconds = prepTimeSeconds

  return {
    id: r.id,
    timestamp: r.timestamp,
    type: r.eventType.toLowerCase(),
    category: categoryFor(r.eventType, r.category),
    orderId: r.orderId,
    orderNumber: r.orderNumber,
    tableId: r.tableId,
    tableNumber: r.tableNumber,
    staffId: r.waiterId,
    staffName: r.waiterName,
    stationId: r.stationId,
    stationName: r.stationName,
    customerId: r.customerId,
    paymentId: r.paymentId,
    previousState: r.previousState,
    newState: r.newState,
    actorId: r.actorId,
    actorName: r.actorName,
    actorSource: r.actorSource,
    correlationId: r.correlationId,
    data,
  }
}

/**
 * Derived (never stored) prep duration: for each ITEM_READY, seconds since the earliest of
 * ITEM_PREPARING / ITEM_ACCEPTED / ITEM_ROUTED for the same saleItem. Only emitted when the
 * ledger actually contains a start event for that item.
 */
function computePrepSeconds(events: ReplayEvent[]): Map<string, number> {
  const START_PRIORITY = ['ITEM_PREPARING', 'ITEM_ACCEPTED', 'ITEM_ROUTED']
  const startsByItem = new Map<string, Map<string, number>>()
  for (const e of events) {
    const itemId = (e.metadata as any)?.saleItemId as string | undefined
    if (!itemId || !START_PRIORITY.includes(e.eventType)) continue
    const m = startsByItem.get(itemId) ?? new Map<string, number>()
    const t = new Date(e.timestamp).getTime()
    if (!m.has(e.eventType) || t < m.get(e.eventType)!) m.set(e.eventType, t)
    startsByItem.set(itemId, m)
  }

  const out = new Map<string, number>()
  for (const e of events) {
    if (e.eventType !== 'ITEM_READY') continue
    const itemId = (e.metadata as any)?.saleItemId as string | undefined
    const starts = itemId ? startsByItem.get(itemId) : undefined
    if (!starts) continue
    const readyMs = new Date(e.timestamp).getTime()
    for (const type of START_PRIORITY) {
      const s = starts.get(type)
      if (s !== undefined && s <= readyMs) {
        out.set(e.id, Math.round((readyMs - s) / 1000))
        break
      }
    }
  }
  return out
}
