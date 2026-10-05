/**
 * SURFACE SWEEP — remaining implemented capabilities exercised via real services.
 * Reservations, CRM/customer, loyalty, digital tipping, notification surface.
 */
import { prisma, section, check, show } from './_lib'
import { ReservationService } from '../../src/lib/services/reservation.service'
import { CustomerService } from '../../src/lib/services/customer.service'
import { LoyaltyService } from '../../src/lib/services/loyalty.service'
import { isDigitalTippingEnabled, createTipForSale } from '../../src/lib/services/digital-tipping.service'

async function main() {
  const biz = await prisma.business.findFirst({ where: { name: { startsWith: 'SIM BUSINESS' } }, orderBy: { createdAt: 'desc' } })
  const bizB = await prisma.business.findFirst({ where: { name: { contains: 'EMPTY' } } })
  if (!biz || !bizB) throw new Error('fixtures missing')
  const businessId = biz.id
  const run = Date.now().toString(36)

  // ──────────────────────────────────────────────────────────────────────────
  section('S1 — CRM / CUSTOMER')
  // ──────────────────────────────────────────────────────────────────────────
  const cust = await CustomerService.findOrCreateByPhone('+250788110001', businessId, `Sim Customer ${run}`)
  check(!!cust?.id, 'customer created/resolved by phone', { id: cust.id.slice(0, 12), businessId: cust.businessId === businessId })
  const same = await CustomerService.findOrCreateByPhone('+250788110001', businessId)
  check(same.id === cust.id, 'repeat lookup resolves same customer (no dup)')

  // ──────────────────────────────────────────────────────────────────────────
  section('S2 — RESERVATIONS')
  // ──────────────────────────────────────────────────────────────────────────
  const table = await prisma.table.findFirst({ where: { businessId, number: 'T1' } })
  const res = await ReservationService.createReservation({
    businessId,
    customerName: `Sim Guest ${run}`,
    customerPhone: '+250788110001',
    reservationDate: new Date(Date.now() + 86400000),
    reservationTime: '19:00',
    partySize: 4,
    tableId: table?.id,
  })
  check(!!res?.confirmationCode, 'reservation created', { code: res.confirmationCode, status: res.status, customerLinked: !!res.customerId })
  const byCode = await ReservationService.getByConfirmationCode(res.confirmationCode)
  check(byCode?.id === res.id, 'reservation retrievable by confirmation code')
  const confirmed = await ReservationService.confirmReservation(res.id)
  check((confirmed as any)?.status === 'CONFIRMED', 'reservation confirmed', (confirmed as any)?.status)
  const bList = await ReservationService.getBusinessReservations(bizB.id)
  check(!bList.some((r: any) => r.id === res.id), 'Business B cannot see sim reservations', bList.length)

  // ──────────────────────────────────────────────────────────────────────────
  section('S3 — LOYALTY')
  // ──────────────────────────────────────────────────────────────────────────
  const earn = await LoyaltyService.earnPoints({ customerId: cust.id, businessId, amountCents: 1_150_000, description: 'sim earn' })
  check(earn.pointsEarned > 0, 'loyalty points earned', earn)
  const bal = await LoyaltyService.getBalance(cust.id, businessId)
  check(bal === earn.pointsEarned || bal >= earn.pointsEarned, 'loyalty balance reflects earn', bal)

  // ──────────────────────────────────────────────────────────────────────────
  section('S4 — DIGITAL TIPPING')
  // ──────────────────────────────────────────────────────────────────────────
  const enabled = await isDigitalTippingEnabled(businessId)
  show('tipping enabled for sim business', enabled)
  const sale = await prisma.sale.findFirst({ where: { businessId, status: 'COMPLETED' }, orderBy: { createdAt: 'desc' } })
  const staffUser = await prisma.user.findFirst({ where: { businessId, roles: { hasSome: ['WAITER', 'OWNER', 'MANAGER'] } } })
  const tip = await createTipForSale(sale!.id, staffUser!.id, 50000)
  check(!!tip?.id && tip.amountCents === 50000, 'tip record created with platform fee split', {
    gross: tip.amountCents, fee: tip.platformFeeCents, net: tip.netToStaffCents,
  })
  check(tip.platformFeeCents + tip.netToStaffCents === tip.amountCents, 'tip fee math consistent')

  console.log('\nSIM SURFACE COMPLETE')
  await prisma.$disconnect()
  setTimeout(() => process.exit(process.exitCode ?? 0), 1500).unref()
}

main().catch((e) => { console.error(e); process.exit(1) })
