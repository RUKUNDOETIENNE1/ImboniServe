/**
 * CUSTOMER CHANNELS — verify ordering entry points converge on one engine.
 *
 *  QR in-venue: mint real access token → POST /api/public/order/draft (real
 *    handler) → POST /api/public/order/confirm (real handler) → kitchen
 *    dispatch + TicketEvents
 *  Token replay: same jti cannot create a second order
 *  Staff channel: createSale already proven in wf-abc — here we verify the
 *    QR order reaches the same Sale/TicketEvent/kitchen truth.
 */
import { prisma, mkReq, mkRes, section, check, ok, fail, show, RUN } from './_lib'
import { generateAccessToken } from '../../src/lib/services/qr-token.service'
import draftHandler from '../../src/pages/api/public/order/draft'
import confirmHandler from '../../src/pages/api/public/order/confirm'

async function eventsFor(saleId: string) {
  const ev = await prisma.ticketEvent.findMany({ where: { saleId }, select: { eventType: true } })
  return ev.map((e) => e.eventType)
}

async function main() {
  const business = await prisma.business.findFirst({ where: { name: { startsWith: 'SIM BUSINESS' } }, orderBy: { createdAt: 'desc' } })
  if (!business) throw new Error('run wf-abc-operations.ts first')
  const menuItems = await prisma.menuItem.findMany({ where: { businessId: business.id, isAvailable: true }, take: 2 })
  const table = await prisma.table.findFirst({ where: { businessId: business.id } })

  // Enable in-venue QR ordering (product flag — required by draft handler)
  await prisma.business.update({ where: { id: business.id }, data: { enableQRInVenue: true, enableQRRemote: true } })

  // ──────────────────────────────────────────────────────────────────────────
  section('QR IN-VENUE — real token → draft → confirm → kitchen')
  // ──────────────────────────────────────────────────────────────────────────
  const token = await generateAccessToken(business.id, 'QR_IN_VENUE', table?.id)
  check(!!token, 'QR access token minted (jti persisted)')

  const draftRes = mkRes()
  await draftHandler(mkReq({
    method: 'POST',
    body: {
      accessToken: token,
      items: [
        { menuItemId: menuItems[0].id, quantity: 1 },
        { menuItemId: menuItems[1].id, quantity: 2 },
      ],
      mode: 'invenue',
      branchId: business.id,
      paymentMethod: 'CASH',
    },
  }) as any, draftRes)
  check(draftRes.statusCode === 200 || draftRes.statusCode === 201, 'draft order accepted', { status: draftRes.statusCode, body: draftRes.body?.error })
  const saleId = draftRes.body?.orderId || draftRes.body?.saleId || draftRes.body?.order?.id
  show('draft response', draftRes.body)

  // Token replay — the same jti must not mint a second order
  const replayRes = mkRes()
  await draftHandler(mkReq({
    method: 'POST',
    body: { accessToken: token, items: [{ menuItemId: menuItems[0].id, quantity: 1 }], mode: 'invenue', branchId: business.id, paymentMethod: 'CASH' },
  }) as any, replayRes)
  check(replayRes.statusCode === 401 || replayRes.statusCode === 400 || replayRes.statusCode === 403, 'token replay rejected', replayRes.statusCode)

  if (saleId) {
    const confirmRes = mkRes()
    await confirmHandler(mkReq({
      method: 'POST',
      headers: { origin: 'http://localhost:3000' },
      body: { orderId: saleId, confirmed: true, accessToken: token },
    }) as any, confirmRes)
    check(confirmRes.statusCode === 200, 'order confirm accepted', { status: confirmRes.statusCode, body: confirmRes.body?.error })

    const sale = await prisma.sale.findUnique({ where: { id: saleId }, include: { items: true } })
    check(!!sale?.customerConfirmedAt, 'sale confirmed', { customerConfirmedAt: sale?.customerConfirmedAt, status: sale?.status, orderSource: sale?.orderSource, dispatch: sale?.kitchenDispatchStatus })
    const ev = await eventsFor(saleId)
    show('QR order TicketEvents', ev)
    check(ev.includes('ITEM_ROUTED'), 'QR order reached kitchen routing (ITEM_ROUTED)')
    check(ev.includes('ORDER_CREATED'), 'QR order recorded ORDER_CREATED')
    check(sale?.items.length === 2, 'QR order items persisted', sale?.items.length)

    // Confirm replay — already-confirmed must be rejected, not re-dispatched
    const confirmReplay = mkRes()
    await confirmHandler(mkReq({ method: 'POST', headers: { origin: 'http://localhost:3000' }, body: { orderId: saleId, confirmed: true, accessToken: token } }) as any, confirmReplay)
    check(confirmReplay.statusCode === 400, 'double-confirm rejected', confirmReplay.statusCode)
  }

  // ──────────────────────────────────────────────────────────────────────────
  section('CONVERGENCE — QR order lands in the same operational truth as staff orders')
  // ──────────────────────────────────────────────────────────────────────────
  if (saleId) {
    const kitchenView = await prisma.sale.findFirst({
      where: { id: saleId, businessId: business.id, kitchenDispatchStatus: 'dispatched' },
    })
    check(!!kitchenView, 'QR order visible to kitchen (dispatched)')
    const routed = await prisma.saleItem.count({ where: { saleId, stationId: { not: null } } })
    check(routed > 0, 'QR order items station-routed', routed)
  }

  console.log('\nSIM CHANNELS COMPLETE')
  await prisma.$disconnect()
  setTimeout(() => process.exit(process.exitCode ?? 0), 1500).unref()
}

main().catch((e) => { console.error(e); process.exit(1) })
