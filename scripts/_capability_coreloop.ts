/**
 * Capability Verification — REAL CORE OPERATING LOOP
 *
 * Drives the actual application services against the disposable rehearsal DB
 * (127.0.0.1:5433) — no manual event inserts:
 *
 *   createSale → dispatchToKitchen → item transitions (PREPARING/READY/DELIVERED)
 *   → onPaymentSuccess → cancelSale (second sale)
 *   → spine consumes whatever the real pathways emitted
 *
 * Verifies the Phase-3 claim: ONE operational event → canonical TicketEvent
 * truth → correct downstream consumers.
 */
import { prisma } from '../src/lib/prisma'
import { SalesService } from '../src/lib/services/sales.service'
import { KitchenDispatchService } from '../src/lib/services/kitchen-dispatch.service'
import { SaleItemStatusService } from '../src/lib/services/sale-item-status.service'
import { PaymentCompletionService } from '../src/lib/services/payment-completion.service'
import { getOrGenerateReport, getOperationalEvents, buildTimeRange } from '../src/lib/intelligence/integration-helper'

const DB = process.env.DATABASE_URL || ''
if (!DB.match(/127\.0\.0\.1:\d+\/imboni_rehearsal/)) {
  console.error('REFUSING: DATABASE_URL is not the disposable rehearsal DB')
  process.exit(1)
}

async function main() {
  const biz = await prisma.business.findFirst({ where: { name: { contains: 'DISPOSABLE' } } })
  const menuItem = await prisma.menuItem.findFirst({ where: { businessId: biz!.id } })
  const waiter = await prisma.user.findFirst({ where: { businessId: biz!.id, roles: { has: 'WAITER' } } })
    ?? await prisma.user.findFirst({ where: { businessId: biz!.id } })
  if (!biz || !menuItem || !waiter) throw new Error('missing rehearsal fixtures')

  console.log('=== CORE LOOP VERIFICATION (real service pathways) ===')
  console.log('business:', biz.id, biz.name)

  // ── ORDER 1: full lifecycle through real services ──────────────────────
  const sale1 = await SalesService.createSale(waiter.id, {
    businessId: biz.id,
    items: [{ menuItemId: menuItem.id, quantity: 2, unitPriceCents: 5000 }],
    paymentMethod: 'MTN_MOBILE_MONEY',
  } as any)
  console.log('\n1. createSale → sale:', sale1.id, '| paymentStatus:', sale1.paymentStatus)

  // Real dispatch path (same call the public confirm + payment-completion use)
  const dispatch = await KitchenDispatchService.dispatchToKitchen({
    saleId: sale1.id,
    businessId: biz.id,
    orderNumber: sale1.orderNumber,
    orderSource: 'POS',
    items: [{ menuItemName: menuItem.name, quantity: 2, unitPriceCents: 5000 }],
  })
  console.log('2. dispatchToKitchen:', JSON.stringify(dispatch))

  const item1 = await prisma.saleItem.findFirst({ where: { saleId: sale1.id } })
  console.log('   item routed to station:', item1!.stationId, '| status:', item1!.itemStatus)

  // Real item transitions via the canonical service
  for (const s of ['PREPARING', 'READY', 'DELIVERED'] as const) {
    await SaleItemStatusService.transition({
      saleItemId: item1!.id,
      newStatus: s,
      actorUserId: waiter.id,
    } as any)
    console.log(`3. item → ${s} (via SaleItemStatusService)`)
  }

  // Real payment completion path (the single canonical orchestrator)
  await PaymentCompletionService.onPaymentSuccess('', sale1.id, { source: 'capability-lab' })
  const sale1After = await prisma.sale.findUnique({ where: { id: sale1.id } })
  console.log('4. onPaymentSuccess → status:', sale1After!.status,
    '| paymentStatus:', sale1After!.paymentStatus, '| isPaid:', sale1After!.isPaid)

  // ── ORDER 2: cancel path through real service ──────────────────────────
  const sale2 = await SalesService.createSale(waiter.id, {
    businessId: biz.id,
    items: [{ menuItemId: menuItem.id, quantity: 1, unitPriceCents: 5000 }],
    paymentMethod: 'MTN_MOBILE_MONEY',
  } as any)
  await SalesService.cancelSale(sale2.id, { reason: 'Customer walked out' } as any, biz.id)
  const sale2After = await prisma.sale.findUnique({ where: { id: sale2.id } })
  console.log('5. cancelSale → status:', sale2After!.status, '| paymentStatus:', sale2After!.paymentStatus)

  // ── LEDGER EVIDENCE ────────────────────────────────────────────────────
  const events1 = await prisma.ticketEvent.findMany({
    where: { saleId: sale1.id },
    orderBy: { createdAt: 'asc' },
    select: { eventType: true, newState: true, saleItemId: true, stationId: true, actorId: true },
  })
  const events2 = await prisma.ticketEvent.findMany({
    where: { saleId: sale2.id },
    select: { eventType: true, newState: true },
  })
  console.log('\n=== TICKET EVENT LEDGER (sale1) ===')
  for (const e of events1) console.log('   ', e.eventType, '→', e.newState ?? '-')
  console.log('=== TICKET EVENT LEDGER (sale2/cancelled) ===')
  for (const e of events2) console.log('   ', e.eventType, '→', e.newState ?? '-')

  const types1 = events1.map(e => e.eventType)
  const types2 = events2.map(e => e.eventType)
  console.log('\n  ledger assertions:')
  console.log('    ORDER_CREATED emitted by real path:', types1.includes('ORDER_CREATED'))
  console.log('    ITEM_ROUTED emitted:', types1.includes('ITEM_ROUTED'))
  console.log('    ITEM_PREPARING/READY/DELIVERED emitted:',
    types1.includes('ITEM_PREPARING'), types1.includes('ITEM_READY'), types1.includes('ITEM_DELIVERED'))
  console.log('    ORDER_COMPLETED emitted by payment completion (NEW FIX):', types1.includes('ORDER_COMPLETED'))
  console.log('    ORDER_CANCELED emitted by cancelSale (NEW FIX):', types2.includes('ORDER_CANCELED'))

  // Ledger entry check (financial truth)
  const ledger = await prisma.financialLedgerEntry.findMany({
    where: { businessId: biz.id },
    select: { eventType: true, domain: true, amountCents: true },
    orderBy: { occurredAt: 'desc' },
    take: 3,
  })
  console.log('\n=== FINANCIAL LEDGER (latest 3) ===')
  for (const l of ledger) console.log('   ', l.eventType, l.domain, l.amountCents)

  // ── SPINE CONSUMES REAL-PATH EVENTS ────────────────────────────────────
  const timeRange = buildTimeRange('today', undefined, biz.timezone || 'Africa/Kigali')
  const events = await getOperationalEvents({ businessId: biz.id, timeRange })
  const report = await getOrGenerateReport(
    { businessId: biz.id, type: 'daily_briefing', timeRange, forceRegenerate: true },
    { businessId: biz.id, timeRange, timezone: biz.timezone || 'Africa/Kigali', scope: 'operations' } as any,
    events
  )
  if (!report) throw new Error('report is null')
  const s = report.serviceSummary
  console.log('\n=== SPINE OVER REAL-PATH DATA ===')
  console.log('   totalOrders:', s.totalOrders, '| totalEvents:', s.totalEvents)
  console.log('   completedOrders:', s.completedOrders, '| cancelledOrders:', s.cancelledOrders)
  console.log('   completionRate:', s.completionRate.toFixed(2), '%')
  console.log('   problems:', report.problems.length, '| highlights:', report.highlights.length)
  console.log('   overallScore:', report.overallScore?.overall, '| confidence:', report.confidence?.overall ?? report.confidence)

  process.exit(0)
}
main().catch((e) => { console.error('FAILED:', e); process.exit(1) })
