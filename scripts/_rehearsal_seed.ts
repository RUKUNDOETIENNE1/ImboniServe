/**
 * CONTROLLED INTELLIGENCE REHEARSAL — disposable seed
 *
 * Seeds a realistic service day into the DISPOSABLE LOCAL database only.
 * Hard-fails unless DATABASE_URL points at 127.0.0.1:5433/imboni_rehearsal.
 *
 * Rows match the shape TicketEventService.recordEvent writes (idempotencyKey +
 * sequenceNumber); createdAt is set explicitly because the service does not
 * accept historical timestamps.
 */
import { PrismaClient, TicketEventType, PaymentMethod, PaymentStatus, UserRole } from '@prisma/client'
import { randomBytes } from 'crypto'

const REQUIRED_DB = '127.0.0.1:5433/imboni_rehearsal'
if (!process.env.DATABASE_URL?.includes(REQUIRED_DB)) {
  console.error(`REFUSING TO RUN: DATABASE_URL must point at disposable local DB (${REQUIRED_DB})`)
  process.exit(1)
}

const prisma = new PrismaClient()
const NOW = Date.now()
const MIN = 60_000

// All activity within today's business day (Africa/Kigali boundary covers it):
// orders spread from ~5h ago to ~30min ago.
const T = (minutesAgo: number) => new Date(NOW - minutesAgo * MIN)

const idem = (scope: string, type: string) => `${scope}:${type}:${Date.now()}:${randomBytes(4).toString('hex')}`

async function main() {
  console.log('Seeding disposable rehearsal business...')

  const owner = await prisma.user.create({
    data: {
      name: 'Rehearsal Owner',
      email: `rehearsal-owner-${NOW}@disposable.test`,
      password: 'not-a-real-login-hash',
      phone: `+25078${String(NOW).slice(-7)}`,
      roles: [UserRole.OWNER],
    },
  })
  const waiter = await prisma.user.create({
    data: {
      name: 'Rehearsal Waiter',
      email: `rehearsal-waiter-${NOW}@disposable.test`,
      password: 'not-a-real-login-hash',
      phone: `+25079${String(NOW).slice(-7)}`,
      roles: [UserRole.WAITER],
    },
  })
  const chef = await prisma.user.create({
    data: {
      name: 'Rehearsal Chef',
      email: `rehearsal-chef-${NOW}@disposable.test`,
      password: 'not-a-real-login-hash',
      phone: `+25077${String(NOW).slice(-7)}`,
      roles: [UserRole.KITCHEN_MANAGER],
    },
  })

  const biz = await prisma.business.create({
    data: {
      name: 'INTELLIGENCE REHEARSAL — DISPOSABLE',
      phone: `+25070${String(NOW).slice(-7)}`,
      ownerId: owner.id,
    },
  })
  await prisma.user.update({ where: { id: owner.id }, data: { businessId: biz.id } })
  await prisma.user.update({ where: { id: waiter.id }, data: { businessId: biz.id } })
  await prisma.user.update({ where: { id: chef.id }, data: { businessId: biz.id } })

  const emptyOwner = await prisma.user.create({
    data: {
      name: 'Rehearsal Empty Owner',
      email: `rehearsal-empty-${NOW}@disposable.test`,
      password: 'not-a-real-login-hash',
      phone: `+25071${String(NOW).slice(-7)}`,
      roles: [UserRole.OWNER],
    },
  })
  const emptyBiz = await prisma.business.create({
    data: {
      name: 'INTELLIGENCE REHEARSAL — EMPTY',
      phone: `+25072${String(NOW).slice(-7)}`,
      ownerId: emptyOwner.id,
    },
  })
  await prisma.user.update({ where: { id: emptyOwner.id }, data: { businessId: emptyBiz.id } })

  const kitchen = await prisma.station.create({
    data: { businessId: biz.id, name: 'Kitchen', code: 'KITCHEN' },
  })
  const table = await prisma.table.create({
    data: { businessId: biz.id, number: '1', assignedWaiterId: waiter.id },
  })
  const burger = await prisma.menuItem.create({
    data: { businessId: biz.id, name: 'Rehearsal Burger', priceCents: 500000, costCents: 200000 },
  })

  // ── Service day: 8 orders ──────────────────────────────────────────────
  // o1–o4: normal complete lifecycle (~6 min prep), paid COMPLETED
  // o5: 32-min prep (delay detector >15min), completed, paid
  // o6: canceled after ITEM_PREPARING; sale CANCELLED (no revenue)
  // o7: still open (ITEM_PREPARING only); sale PENDING (no revenue)
  // o8: normal complete lifecycle, paid PAID (second canonical status)
  const base = 5 * 60 // first order starts 5h ago
  let seq = 0

  async function order(opts: {
    n: number
    offsetMin: number
    prepMin: number
    cancel?: boolean
    open?: boolean
    paymentStatus: PaymentStatus
    paymentMethod?: PaymentMethod
  }) {
    const { n, offsetMin, prepMin, cancel, open, paymentStatus, paymentMethod } = opts
    const t0 = base - offsetMin
    const sale = await prisma.sale.create({
      data: {
        orderNumber: `REH-${NOW}-${n}`,
        userId: waiter.id,
        businessId: biz.id,
        tableId: table.id,
        totalAmountCents: 500000,
        paymentMethod: paymentMethod ?? PaymentMethod.CASH,
        paymentStatus,
        status: cancel ? 'CANCELLED' : 'COMPLETED',
        createdAt: T(t0),
        updatedAt: T(t0 - prepMin - 4),
      },
    })
    const item = await prisma.saleItem.create({
      data: {
        saleId: sale.id,
        menuItemId: burger.id,
        quantity: 1,
        unitPriceCents: 500000,
        totalPriceCents: 500000,
      },
    })

    const ev = async (
      type: TicketEventType,
      atMin: number,
      extra: { saleItemId?: string; newState?: string; actorId?: string; actorName?: string; stationId?: string } = {}
    ) => {
      await prisma.ticketEvent.create({
        data: {
          saleId: sale.id,
          eventType: type,
          saleItemId: extra.saleItemId ?? null,
          stationId: extra.stationId ?? (extra.saleItemId ? kitchen.id : null),
          actorId: extra.actorId ?? null,
          actorName: extra.actorName ?? null,
          newState: extra.newState ?? null,
          metadata: {},
          idempotencyKey: idem(extra.saleItemId ?? sale.id, type),
          sequenceNumber: extra.saleItemId ? ++seq : null,
          createdAt: T(atMin),
        },
      })
    }

    await ev('ORDER_CREATED', t0, { newState: 'ACTIVE', actorId: waiter.id, actorName: waiter.name })
    await ev('ITEM_ROUTED', t0 - 1, { saleItemId: item.id, newState: 'NEW', actorId: waiter.id, actorName: waiter.name })
    await ev('ITEM_PREPARING', t0 - 2, { saleItemId: item.id, newState: 'PREPARING', actorId: chef.id, actorName: chef.name })

    if (cancel) {
      await ev('ORDER_CANCELED', t0 - 10, { newState: 'CANCELED', actorId: waiter.id, actorName: waiter.name })
      return sale
    }
    if (open) return sale

    await ev('ITEM_READY', t0 - 2 - prepMin, { saleItemId: item.id, newState: 'READY', actorId: chef.id, actorName: chef.name })
    await ev('ITEM_DELIVERED', t0 - 3 - prepMin, { saleItemId: item.id, newState: 'DELIVERED', actorId: waiter.id, actorName: waiter.name })
    await ev('ORDER_COMPLETED', t0 - 4 - prepMin, { newState: 'COMPLETED', actorId: waiter.id, actorName: waiter.name })
    return sale
  }

  for (let n = 1; n <= 4; n++) {
    await order({ n, offsetMin: n * 35, prepMin: 6, paymentStatus: PaymentStatus.COMPLETED })
  }
  await order({ n: 5, offsetMin: 170, prepMin: 32, paymentStatus: PaymentStatus.COMPLETED })
  await order({ n: 6, offsetMin: 130, prepMin: 0, cancel: true, paymentStatus: PaymentStatus.CANCELLED })
  await order({ n: 7, offsetMin: 60, prepMin: 0, open: true, paymentStatus: PaymentStatus.PENDING })
  await order({ n: 8, offsetMin: 45, prepMin: 5, paymentStatus: PaymentStatus.PAID, paymentMethod: PaymentMethod.MTN_MOBILE_MONEY })

  const counts = {
    businesses: await prisma.business.count(),
    sales: await prisma.sale.count({ where: { businessId: biz.id } }),
    ticketEvents: await prisma.ticketEvent.count({ where: { sale: { businessId: biz.id } } }),
  }
  console.log('Seeded.', { businessId: biz.id, emptyBusinessId: emptyBiz.id, ownerId: owner.id, waiterId: waiter.id })
  console.log('Counts:', counts)
}

main().finally(() => prisma.$disconnect())
