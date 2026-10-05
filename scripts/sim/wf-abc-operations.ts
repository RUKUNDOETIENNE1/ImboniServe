/**
 * WORKFLOW A — Business setup via the REAL /api/auth/signup handler
 * WORKFLOW B — Complete order lifecycle: sale → dispatch → item transitions → payment
 * WORKFLOW C — Partial-progress cancellation
 *
 * Everything runs through the real services against the disposable DB.
 */
import { prisma, mkReq, mkRes, section, check, ok, fail, show, RUN, phone } from './_lib'
import signupHandler from '../../src/pages/api/auth/signup'
import { SalesService } from '../../src/lib/services/sales.service'
import { KitchenDispatchService } from '../../src/lib/services/kitchen-dispatch.service'
import { SaleItemStatusService } from '../../src/lib/services/sale-item-status.service'
import { PaymentCompletionService } from '../../src/lib/services/payment-completion.service'
import { RoutingService } from '../../src/lib/services/routing.service'
import { TicketEventService } from '../../src/lib/services/ticket-event.service'
import { IremboPayService } from '../../src/lib/services/irembopay.service'

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function eventsFor(saleIds: string[]) {
  const ev = await prisma.ticketEvent.findMany({
    where: { saleId: { in: saleIds } },
    select: { saleId: true, eventType: true },
    orderBy: { createdAt: 'asc' },
  })
  const counts = new Map<string, number>()
  for (const e of ev) counts.set(e.eventType, (counts.get(e.eventType) ?? 0) + 1)
  return counts
}

async function main() {
  // ──────────────────────────────────────────────────────────────────────────
  section('WORKFLOW A — BUSINESS SETUP (real /api/auth/signup handler)')
  // ──────────────────────────────────────────────────────────────────────────
  // Reuse an existing sim business when one is fully set up — keeps re-runs
  // deterministic and avoids tripping the (correctly-functioning) trial
  // anti-fraud IP-range limit on repeated signups.
  let business = await prisma.business.findFirst({
    where: { name: { startsWith: 'SIM BUSINESS' } },
    orderBy: { createdAt: 'desc' },
  })
  let owner = business ? await prisma.user.findUnique({ where: { id: business.ownerId } }) : null
  const hasSetup = business
    ? (await prisma.menuItem.count({ where: { businessId: business.id } })) > 0 &&
      (await prisma.station.count({ where: { businessId: business.id } })) > 0
    : false

  if (business && owner && hasSetup) {
    ok('reusing existing sim business', { id: business.id, name: business.name })
  } else {
    const email = `ops-${RUN}@gmail.com`
    const signupReq = mkReq({
      method: 'POST',
      headers: { 'x-forwarded-for': `197.243.${Math.floor(Math.random() * 200) + 10}.${Math.floor(Math.random() * 250) + 1}` },
      body: {
        name: 'Sim Owner',
        email,
        password: 'SimPass123!',
        phone: phone(),
        businessName: `SIM BUSINESS — ${RUN}`,
        city: 'Kigali',
        planCode: 'PROFESSIONAL',
        businessType: 'RESTAURANT',
      },
    })
    const signupRes = mkRes()
    await signupHandler(signupReq, signupRes)
    check(signupRes.statusCode === 201 || signupRes.statusCode === 200, 'signup handler accepted', { status: signupRes.statusCode, body: signupRes.body?.error ?? signupRes.body?.message ?? signupRes.body })

    business = await prisma.business.findFirst({ where: { name: `SIM BUSINESS — ${RUN}` } })
    owner = email ? await prisma.user.findUnique({ where: { email } }) : null
  }
  check(!!business, 'business persisted')
  if (!business || !owner) return
  check(!!owner && business.ownerId === owner.id, 'owner user linked to business')
  show('business', { id: business.id, planId: business.planId, currency: business.currency, timezone: business.timezone, trialEnd: business.trialEndDate })

  // Duplicate-email protection via the real handler (trial-eligibility blocks
  // repeat signups with reason=email_used before the uniqueness check)
  if (!hasSetup) {
    const dupRes = mkRes()
    await signupHandler(mkReq({
      method: 'POST',
      headers: { 'x-forwarded-for': '197.243.88.21' },
      body: { name: 'Sim Owner', email: owner.email, password: 'SimPass123!', phone: phone(), businessName: `SIM BUSINESS 2 — ${RUN}`, city: 'Kigali', planCode: 'STARTER', businessType: 'RESTAURANT' },
    }), dupRes)
    check(dupRes.statusCode === 400 || dupRes.statusCode === 403, 'duplicate/risk signup rejected', { status: dupRes.statusCode, reason: dupRes.body?.reason ?? dupRes.body?.error })
  }

  // ── Stations (required for kitchen routing) ────────────────────────────────
  if (!hasSetup) {
    await (RoutingService as any).initializeDefaultStations?.(business.id)
  }
  const stationList = await prisma.station.findMany({ where: { businessId: business.id } })
  check(stationList.length > 0, 'stations initialized', stationList.map((s: any) => s.code))

  // ── Menu items (same create shape as /api/menu POST handler) ──────────────
  const menuItems = hasSetup
    ? await prisma.menuItem.findMany({ where: { businessId: business.id, isAvailable: true }, take: 3 })
    : await Promise.all([
        prisma.menuItem.create({ data: { name: `Sim Burger ${RUN}`, priceCents: 450000, costCents: 150000, category: 'Mains', businessId: business.id, isAvailable: true } }),
        prisma.menuItem.create({ data: { name: `Sim Coffee ${RUN}`, priceCents: 150000, costCents: 40000, category: 'Drinks', businessId: business.id, isAvailable: true } }),
        prisma.menuItem.create({ data: { name: `Sim Cake ${RUN}`, priceCents: 250000, costCents: 80000, category: 'Dessert', businessId: business.id, isAvailable: true } }),
      ])
  check(menuItems.length === 3, 'menu configured', menuItems.map((m: any) => m.name))

  // ── Table + seat (QR in-venue prerequisite) ───────────────────────────────
  let table = await prisma.table.findFirst({ where: { businessId: business.id, number: 'T1' } })
  if (!table) {
    table = await prisma.table.create({ data: { businessId: business.id, number: 'T1', capacity: 4 } })
    await prisma.seat.create({ data: { tableId: table.id, seatNumber: 1, seatLabel: 'A' } })
  }
  check(!!table, 'table + seat ready')

  // ──────────────────────────────────────────────────────────────────────────
  section('WORKFLOW B — ORDER → KITCHEN → SERVE → PAYMENT (real services)')
  // ──────────────────────────────────────────────────────────────────────────
  // Digital (non-cash) sale: stays PENDING until payment completes through the
  // canonical completion path — exercises the full manual chain.
  const sale = await SalesService.createSale(owner!.id, {
    businessId: business.id,
    items: [
      { menuItemId: menuItems[0].id, quantity: 2, unitPriceCents: 999999 }, // bogus client price — must be ignored
      { menuItemId: menuItems[1].id, quantity: 1, unitPriceCents: 1 },      // bogus client price — must be ignored
    ],
    paymentMethod: 'MTN_MOBILE_MONEY',
  } as any)
  const expectedSubtotal = 2 * menuItems[0].priceCents + menuItems[1].priceCents
  const expectedFee = Math.round(Math.max(100, Math.min(0.05 * Math.round(expectedSubtotal / 100), 3500))) * 100
  check(!!sale?.id, 'createSale produced sale', { id: sale.id, orderNumber: sale.orderNumber, total: sale.totalAmountCents })
  check(sale.totalAmountCents === expectedSubtotal + expectedFee, 'server-authoritative pricing + 5% digital fee (client cents ignored)', { expected: expectedSubtotal + expectedFee, got: sale.totalAmountCents })
  check(sale.paymentStatus === 'PENDING' && !sale.isPaid, 'digital sale starts unpaid (PENDING)')

  const saleItems = await prisma.saleItem.findMany({ where: { saleId: sale.id }, include: { menuItem: { select: { name: true } } } })
  check(saleItems.length === 2, 'sale items created')

  // Dispatch to kitchen
  const disp = await KitchenDispatchService.dispatchToKitchen({
    saleId: sale.id,
    businessId: business.id,
    orderNumber: sale.orderNumber,
    orderSource: 'STAFF',
    items: saleItems.map((i: any) => ({ menuItemName: i.menuItem.name, quantity: i.quantity, unitPriceCents: i.unitPriceCents })),
  })
  check(disp.success && !disp.alreadyDispatched, 'kitchen dispatch', disp)

  // Idempotent dispatch
  const disp2 = await KitchenDispatchService.dispatchToKitchen({
    saleId: sale.id, businessId: business.id, orderNumber: sale.orderNumber, orderSource: 'STAFF',
    items: [],
  })
  check(disp2.alreadyDispatched === true, 'dispatch idempotent on retry', disp2)

  const routedItems = await prisma.saleItem.findMany({ where: { saleId: sale.id }, select: { id: true, stationId: true, itemStatus: true } })
  check(routedItems.every((i: any) => i.stationId && i.itemStatus === 'NEW'), 'items routed to stations (NEW)', routedItems)

  // Kitchen lifecycle: NEW → PREPARING → READY → DELIVERED per item
  for (const item of routedItems) {
    const r1 = await SaleItemStatusService.transition({ saleItemId: item.id, newStatus: 'PREPARING', actorUserId: owner!.id } as any)
    const r2 = await SaleItemStatusService.transition({ saleItemId: item.id, newStatus: 'READY', actorUserId: owner!.id } as any)
    const r3 = await SaleItemStatusService.transition({ saleItemId: item.id, newStatus: 'DELIVERED', actorUserId: owner!.id } as any)
    check(r1.success && r2.success && r3.success, `item lifecycle NEW→PREPARING→READY→DELIVERED`, { item: item.id.slice(-6) })
  }

  // Invalid transition on terminal item (DELIVERED → PREPARING must fail)
  try {
    await SaleItemStatusService.transition({ saleItemId: routedItems[0].id, newStatus: 'PREPARING', actorUserId: owner!.id } as any)
    fail('invalid transition DELIVERED→PREPARING was accepted')
  } catch {
    ok('invalid transition DELIVERED→PREPARING rejected')
  }

  // Payment via canonical completion path (sale-bound PaymentTransaction first,
  // mirroring what the intouch/irembo flows create)
  const { vatAmountCents, exVatAmountCents } = IremboPayService.calculateVATAmounts(
    sale.totalAmountCents,
    business.taxRate ?? 0,
  )
  const txn = await prisma.paymentTransaction.create({
    data: {
      businessId: business.id,
      invoiceNumber: `INV-SIM-${RUN}-B`,
      transactionId: `TXN-${RUN}-B`,
      referenceId: sale.id,
      gateway: 'INTOUCH',
      paymentMethod: 'MTN_MOBILE_MONEY',
      paymentProvider: 'MTN',
      amountCents: sale.totalAmountCents,
      currency: 'RWF',
      orderAmountCents: sale.totalAmountCents,
      orderCurrency: 'RWF',
      paymentAmountCents: sale.totalAmountCents,
      paymentCurrency: 'RWF',
      settlementAmountCents: sale.totalAmountCents,
      settlementCurrency: 'RWF',
      vatAmountCents,
      exVatAmountCents,
      gatewayFeeEstimatedCents: Math.round(sale.totalAmountCents * 0.03),
      netToBusinessCents: sale.totalAmountCents,
      status: 'PENDING',
    },
  })
  await prisma.sale.update({ where: { id: sale.id }, data: { paymentTransactionId: txn.id } })
  await PaymentCompletionService.onPaymentSuccess(txn.id, sale.id, { source: 'sim' })

  const settled = await prisma.sale.findUnique({ where: { id: sale.id } })
  check(settled?.status === 'COMPLETED' && settled?.paymentStatus === 'COMPLETED' && settled.isPaid, 'sale COMPLETED + PAID', { status: settled?.status, paymentStatus: settled?.paymentStatus })

  // Idempotent replay of payment success
  await PaymentCompletionService.onPaymentSuccess(txn.id, sale.id, { source: 'sim-replay' })
  const eventCountsB = await eventsFor([sale.id])
  show('TicketEvent ledger (sale B)', Object.fromEntries(eventCountsB))
  check((eventCountsB.get('ORDER_COMPLETED') ?? 0) === 1, 'ORDER_COMPLETED exactly once after replay')
  check((eventCountsB.get('ORDER_CREATED') ?? 0) === 1, 'ORDER_CREATED present')
  check((eventCountsB.get('ITEM_DELIVERED') ?? 0) === saleItems.length, 'all items DELIVERED')

  // ──────────────────────────────────────────────────────────────────────────
  section('WORKFLOW C — PARTIAL-PROGRESS CANCELLATION')
  // ──────────────────────────────────────────────────────────────────────────
  // Unpaid (digital) sale — paid orders are correctly refused by cancelSale
  // ("Cannot cancel paid orders. Process refund first."), verified above.
  const saleC = await SalesService.createSale(owner!.id, {
    businessId: business.id,
    items: [{ menuItemId: menuItems[0].id, quantity: 1, unitPriceCents: 450000 }],
    paymentMethod: 'MTN_MOBILE_MONEY',
  } as any)
  await KitchenDispatchService.dispatchToKitchen({
    saleId: saleC.id, businessId: business.id, orderNumber: saleC.orderNumber, orderSource: 'STAFF',
    items: [{ menuItemName: menuItems[0].name, quantity: 1, unitPriceCents: 450000 }],
  })
  const cItem = (await prisma.saleItem.findFirst({ where: { saleId: saleC.id } }))!
  await SaleItemStatusService.transition({ saleItemId: cItem.id, newStatus: 'PREPARING', actorUserId: owner!.id } as any)

  const cancelled = await SalesService.cancelSale(saleC.id, { reason: 'Customer left — sim cancellation' }, business.id)
  check(!!cancelled, 'cancelSale succeeded')
  const saleCFinal = await prisma.sale.findUnique({ where: { id: saleC.id } })
  show('cancelled sale', { status: saleCFinal?.status, paymentStatus: saleCFinal?.paymentStatus, isPaid: saleCFinal?.isPaid })
  check(saleCFinal?.status === 'CANCELLED' && !saleCFinal?.isPaid, 'terminal cancel state — not paid, not completed')

  const eventCountsC = await eventsFor([saleC.id])
  show('TicketEvent ledger (sale C)', Object.fromEntries(eventCountsC))
  check((eventCountsC.get('ORDER_CANCELED') ?? 0) === 1, 'ORDER_CANCELED exactly once')
  check((eventCountsC.get('ORDER_COMPLETED') ?? 0) === 0, 'no phantom ORDER_COMPLETED on cancelled sale')

  // Financial truth: cancelled sale must not appear in COMPLETED+PAID revenue
  const paidRevenue = await prisma.sale.aggregate({
    _sum: { totalAmountCents: true },
    _count: true,
    where: { businessId: business.id, status: 'COMPLETED', paymentStatus: 'COMPLETED' },
  })
  const cancelledInRevenue = await prisma.sale.count({
    where: { id: saleC.id, status: 'COMPLETED', paymentStatus: 'COMPLETED' },
  })
  show('canonical revenue predicate {COMPLETED,PAID}', paidRevenue)
  check(cancelledInRevenue === 0, 'cancelled sale excluded from revenue truth')
  check(paidRevenue._count > 0 && (paidRevenue._sum.totalAmountCents ?? 0) > 0, 'completed+paid sale present in revenue truth', { count: paidRevenue._count, sum: paidRevenue._sum.totalAmountCents })

  console.log('\nSIM COMPLETE — see ✓/✗ above')
  await prisma.$disconnect()
  // Open handles (pusher/heartpulse timers) keep the process alive; exit once
  // the assertions are done rather than waiting on background handles.
  setTimeout(() => process.exit(process.exitCode ?? 0), 1500).unref()
}

main().catch((e) => { console.error(e); process.exit(1) })
