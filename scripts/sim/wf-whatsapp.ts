/**
 * WHATSAPP BASELINE — existing capability verification (staff-assisted ordering).
 *
 * Meta inbound = log-only (explicitly out of scope / PARKED for customer ordering).
 * Twilio inbound staff ORDER command → sale → kitchen dispatch. Exercised here.
 */
import { prisma, section, check, ok, show } from './_lib'
import { WhatsAppOrderService } from '../../src/lib/services/whatsapp-order.service'

async function main() {
  const biz = await prisma.business.findFirst({ where: { name: { startsWith: 'SIM BUSINESS' } }, orderBy: { createdAt: 'desc' } })
  if (!biz) throw new Error('sim business missing')
  const businessId = biz.id
  const phone = '+250788990001'
  const run = Date.now().toString(36)

  // Staff user bound to the business (staff→business is the tenant source)
  let staff = await prisma.user.findFirst({ where: { businessId, phone } })
  if (!staff) {
    staff = await prisma.user.create({
      data: { businessId, phone, name: `SIM WA Waiter ${run}`, email: `wa-${run}@sim.invalid`, password: 'x', roles: ['WAITER'] } as any,
    })
  }
  check(!!staff, 'staff user with phone bound to business')

  const table = await prisma.table.findFirst({ where: { businessId, number: 'T1' } })
  const items = await prisma.menuItem.findMany({ where: { businessId, isAvailable: true }, take: 2 })
  check(items.length >= 1 && !!table, 'menu + table fixtures exist', { items: items.map(i => i.name), table: table?.number })

  // ──────────────────────────────────────────────────────────────────────────
  section('WA1 — STAFF ORDER COMMAND')
  // ──────────────────────────────────────────────────────────────────────────
  const sid = `SM-SIM-${run}`
  const body = `ORDER ${table!.number} 2x ${items[0].name}, 1x ${items[1].name} NOTES: simulation order`
  const res = await WhatsAppOrderService.processIncomingMessage(`whatsapp:${phone}`, body, { messageSid: sid })
  check(res.success, 'staff ORDER processed', { orderId: res.orderId?.slice(0, 14), reply: res.reply?.split('\n')[0] })

  const waSale = await prisma.sale.findUnique({ where: { id: res.orderId! }, include: { items: true } })
  check(!!waSale && waSale.orderSource === 'WHATSAPP', 'sale persisted with WHATSAPP source', {
    status: waSale?.status, payment: waSale?.paymentStatus, total: waSale?.totalAmountCents, itemCount: waSale?.items.length,
  })
  check(waSale?.kitchenDispatchStatus === 'dispatched', 'kitchen dispatched', waSale?.kitchenDispatchStatus)
  const waEvents = await prisma.ticketEvent.groupBy({ by: ['eventType'], where: { saleId: waSale!.id }, _count: true })
  show('events for WA sale', waEvents)

  // ──────────────────────────────────────────────────────────────────────────
  section('WA2 — PROVIDER REDELIVERY (idempotency)')
  // ──────────────────────────────────────────────────────────────────────────
  const dup = await WhatsAppOrderService.processIncomingMessage(`whatsapp:${phone}`, body, { messageSid: sid })
  check(dup.duplicate === true, 'redelivery short-circuits as duplicate', { success: dup.success })
  const saleCount = await prisma.sale.count({ where: { businessId, orderSource: 'WHATSAPP', id: res.orderId! } })
  check(saleCount === 1 && dup.orderId === undefined, 'redelivery created no second sale', { salesForThisMessage: saleCount })

  // ──────────────────────────────────────────────────────────────────────────
  section('WA3 — REJECTIONS')
  // ──────────────────────────────────────────────────────────────────────────
  const unknown = await WhatsAppOrderService.processIncomingMessage('whatsapp:+250700000999', `ORDER ${table!.number} 1x ${items[0].name}`, { messageSid: `SM-BAD-${run}` })
  check(!unknown.success && /unauthorized/i.test(unknown.reply), 'unregistered phone rejected', unknown.reply?.slice(0, 70))

  const badItem = await WhatsAppOrderService.processIncomingMessage(`whatsapp:${phone}`, `ORDER ${table!.number} 1x Totally Nonexistent Dish`, { messageSid: `SM-BAD2-${run}` })
  check(!badItem.success, 'unknown menu item rejected without creating order', badItem.reply?.slice(0, 80))

  const badTable = await WhatsAppOrderService.processIncomingMessage(`whatsapp:${phone}`, `ORDER ZZ99 1x ${items[0].name}`, { messageSid: `SM-BAD3-${run}` })
  check(!badTable.success, 'unknown table rejected', badTable.reply?.slice(0, 70))

  // ──────────────────────────────────────────────────────────────────────────
  section('WA4 — SPINE CONVERGENCE AUDIT (vs SalesService path)')
  // ──────────────────────────────────────────────────────────────────────────
  const evtTypes = waEvents.map(e => e.eventType)
  check(evtTypes.includes('ITEM_ROUTED'), 'ITEM_ROUTED emitted (dispatch converges)', evtTypes)
  show('ORDER_CREATED present?', evtTypes.includes('ORDER_CREATED'))
  show('paymentMethod/paymentStatus', { pm: waSale?.paymentMethod, ps: waSale?.paymentStatus })
  const waTxn = await prisma.paymentTransaction.count({ where: { sale: { id: waSale!.id } } })
  show('PaymentTransaction rows', waTxn)
  const expectedNoFee = 2 * items[0].priceCents + items[1].priceCents
  show('total vs raw item sum (no pricing-engine fees)', { total: waSale?.totalAmountCents, raw: expectedNoFee, equal: waSale?.totalAmountCents === expectedNoFee })

  console.log('\nSIM WA COMPLETE')
  await prisma.$disconnect()
  setTimeout(() => process.exit(process.exitCode ?? 0), 1500).unref()
}

main().catch((e) => { console.error(e); process.exit(1) })
