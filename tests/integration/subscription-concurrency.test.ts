/**
 * R5.1 — Subscription engine concurrency hardening tests.
 *
 * Real rehearsal DB (TEST_DATABASE_URL via db-guard). Exercises the CAS
 * guards added to SubscriptionEngine against genuine Postgres row locking:
 * concurrent renewals, renewal-vs-expiry, renewal-vs-cancel, concurrent cron
 * invocations, stale-worker reads, retry-after-conflict, idempotent re-runs
 * and independent subscriptions. No prisma mocks except the stale-worker
 * findMany snapshot, which deterministically simulates a worker that read
 * before a competing commit.
 */

import { prisma } from '@/lib/prisma'
import { SubscriptionEngine } from '@/lib/payments/subscription.engine'

let suffix: string
let ownerId: string
let planId: string

const businessIds: string[] = []
const userIds: string[] = []

const PLAN_PRICE = 100000 // cents
const dayMs = 24 * 60 * 60 * 1000
const daysFromNow = (d: number) => new Date(Date.now() + d * dayMs)

function makeUser() {
  return prisma.user.create({
    data: {
      name: 'R51 Test User',
      email: `r51-${Date.now()}-${Math.random().toString(36).slice(2)}@example.com`,
      phone: `+25078${Math.floor(Math.random() * 10000000)}`,
      password: 'test',
    },
  })
}

async function makeBusiness() {
  const b = await prisma.business.create({
    data: {
      name: `R51 Biz ${suffix}`,
      phone: `+25078${Math.floor(Math.random() * 10000000)}`,
      ownerId,
    },
  })
  businessIds.push(b.id)
  return b
}

async function makeSubscription(
  businessId: string,
  overrides: Record<string, any> = {},
) {
  return prisma.subscription.create({
    data: {
      businessId,
      planId,
      status: 'ACTIVE',
      amountCents: PLAN_PRICE,
      currency: 'RWF',
      paymentMethod: 'MTN_MOBILE_MONEY',
      startDate: daysFromNow(-15),
      endDate: daysFromNow(15),
      nextBillingDate: daysFromNow(15),
      isAutoRenew: true,
      ...overrides,
    },
  })
}

async function makeSubPayment(businessId: string) {
  return prisma.paymentTransaction.create({
    data: {
      businessId,
      invoiceNumber: `R51-INV-${suffix}-${Math.random().toString(36).slice(2, 8)}`,
      transactionId: `R51_TXN_${suffix}_${Math.random().toString(36).slice(2, 8)}`,
      gateway: 'INTOUCH',
      paymentMethod: 'MTN_MOBILE_MONEY',
      amountCents: PLAN_PRICE,
      currency: 'RWF',
      vatAmountCents: 0,
      exVatAmountCents: PLAN_PRICE,
      gatewayFeeEstimatedCents: 0,
      netToBusinessCents: PLAN_PRICE,
      status: 'SUCCESS',
      rawRequest: { planId, billingCycle: 'MONTHLY' },
    },
  })
}

const getSub = (id: string) => prisma.subscription.findUnique({ where: { id } })
const getTxn = (id: string) => prisma.paymentTransaction.findUnique({ where: { id } })

const countEvents = (subscriptionId: string, eventType: string) =>
  prisma.billingEvent.count({ where: { subscriptionId, eventType: eventType as any } })

beforeAll(async () => {
  suffix = `${Date.now()}`
  const owner = await makeUser()
  ownerId = owner.id
  userIds.push(ownerId)
  const plan = await prisma.plan.create({
    data: {
      name: 'R51 Plan',
      code: `R51_PLAN_${suffix}`,
      priceCents: PLAN_PRICE,
      currency: 'RWF',
      features: {},
    },
  })
  planId = plan.id
})

afterAll(async () => {
  for (const bid of businessIds) {
    await prisma.billingEvent.deleteMany({ where: { businessId: bid } }).catch(() => {})
    await prisma.activityLog.deleteMany({ where: { businessId: bid } }).catch(() => {})
    await prisma.paymentTransaction.deleteMany({ where: { businessId: bid } }).catch(() => {})
    await prisma.subscription.deleteMany({ where: { businessId: bid } }).catch(() => {})
    await prisma.business.delete({ where: { id: bid } }).catch(() => {})
  }
  for (const uid of userIds) {
    await prisma.user.delete({ where: { id: uid } }).catch(() => {})
  }
  await prisma.plan.delete({ where: { id: planId } }).catch(() => {})
  await prisma.$disconnect()
})

describe('R5.1 — concurrent renewal attempts', () => {
  it('two simultaneous activations on one subscription both apply their extension', async () => {
    const biz = await makeBusiness()
    const sub = await makeSubscription(biz.id)
    const initialEnd = sub.endDate.getTime()

    const [txnA, txnB] = await Promise.all([makeSubPayment(biz.id), makeSubPayment(biz.id)])
    const [resA, resB] = await Promise.all([
      SubscriptionEngine.activateSubscription({
        businessId: biz.id, planId, paymentTransactionId: txnA.id, billingCycle: 'MONTHLY' as any,
      }),
      SubscriptionEngine.activateSubscription({
        businessId: biz.id, planId, paymentTransactionId: txnB.id, billingCycle: 'MONTHLY' as any,
      }),
    ])

    // Both payments must be honoured — the CAS loser retries on fresh state.
    expect(resA.success).toBe(true)
    expect(resB.success).toBe(true)

    const final = await getSub(sub.id)
    expect(final!.status).toBe('ACTIVE')
    // Two monthly extensions stacked on the original endDate (~+60 days).
    const extendedByDays = (final!.endDate.getTime() - initialEnd) / dayMs
    expect(extendedByDays).toBeGreaterThan(55)
    expect(extendedByDays).toBeLessThan(70)

    // Each payment linked exactly once; still exactly one subscription row.
    expect((await getTxn(txnA.id))!.subscriptionId).toBe(sub.id)
    expect((await getTxn(txnB.id))!.subscriptionId).toBe(sub.id)
    expect(await prisma.subscription.count({ where: { businessId: biz.id } })).toBe(1)
    expect(await countEvents(sub.id, 'SUBSCRIPTION_RENEWED')).toBe(2)
  })
})

describe('R5.1 — renewal vs expiration worker', () => {
  it('a committed renewal is never dragged back to GRACE/EXPIRED', async () => {
    const biz = await makeBusiness()
    // Expired 1 day ago → inside the 3-day grace window.
    const sub = await makeSubscription(biz.id, { endDate: daysFromNow(-1), nextBillingDate: daysFromNow(-1) })
    const txn = await makeSubPayment(biz.id)

    await Promise.all([
      SubscriptionEngine.activateSubscription({
        businessId: biz.id, planId, paymentTransactionId: txn.id, billingCycle: 'MONTHLY' as any,
      }),
      SubscriptionEngine.processExpiredSubscriptions(),
    ])

    const final = await getSub(sub.id)
    // However the race resolved, the paid renewal must stand: ACTIVE with a
    // future endDate and the payment linked. The expiry worker may have
    // emitted one SUBSCRIPTION_EXPIRED event before losing the CAS — that is
    // a legitimate grace-entry record, not a clobber.
    expect(final!.status).toBe('ACTIVE')
    expect(final!.endDate.getTime()).toBeGreaterThan(Date.now())
    expect((await getTxn(txn.id))!.subscriptionId).toBe(sub.id)
    expect(await countEvents(sub.id, 'SUBSCRIPTION_RENEWED')).toBe(1)
  })
})

describe('R5.1 — renewal vs cancellation', () => {
  it('cancel and renewal cannot corrupt each other; payment applies exactly once', async () => {
    const biz = await makeBusiness()
    const sub = await makeSubscription(biz.id)
    const txn = await makeSubPayment(biz.id)

    const [renewal, cancel] = await Promise.all([
      SubscriptionEngine.activateSubscription({
        businessId: biz.id, planId, paymentTransactionId: txn.id, billingCycle: 'MONTHLY' as any,
      }),
      SubscriptionEngine.cancelSubscription(sub.id, ownerId, 'r51-race'),
    ])

    const final = await getSub(sub.id)
    // Payment was honoured exactly once regardless of who won the race —
    // and because it was honoured, the row always carries the extension.
    expect((await getTxn(txn.id))!.subscriptionId).toBe(sub.id)
    expect(await countEvents(sub.id, 'SUBSCRIPTION_RENEWED')).toBe(1)
    expect(final!.endDate.getTime()).toBeGreaterThan(sub.endDate.getTime())

    // Two legal outcomes, no third:
    //  - renewal committed first, cancel read the extended row and won →
    //    CANCELLED with the paid-through endDate preserved;
    //  - cancel committed first (or hit the CAS guard), then the paid
    //    renewal reactivated per G2-D.5 payment-wins semantics → ACTIVE.
    //  A cancel that lost the CAS returns an explicit conflict — it can
    //  never silently overwrite the renewal.
    if (final!.status === 'CANCELLED') {
      expect(cancel.success).toBe(true)
      expect(final!.isAutoRenew).toBe(false)
    } else {
      expect(final!.status).toBe('ACTIVE')
      if (!cancel.success) {
        expect(cancel.error).toBe('subscription_concurrently_modified')
      }
    }
    expect(renewal.success).toBe(true)
  })
})

describe('R5.1 — concurrent cron invocations', () => {
  it('two simultaneous processExpiredSubscriptions runs transition each row once', async () => {
    // 2 freshly-expired (→ GRACE_PERIOD) + 1 grace-lapsed (→ EXPIRED),
    // across three different businesses.
    const bizA = await makeBusiness()
    const bizB = await makeBusiness()
    const bizC = await makeBusiness()
    const subA = await makeSubscription(bizA.id, { endDate: daysFromNow(-1), nextBillingDate: daysFromNow(-1) })
    const subB = await makeSubscription(bizB.id, { endDate: daysFromNow(-2), nextBillingDate: daysFromNow(-2) })
    const subC = await makeSubscription(bizC.id, {
      status: 'GRACE_PERIOD',
      endDate: daysFromNow(-4),
      nextBillingDate: daysFromNow(-4),
    })

    const [run1, run2] = await Promise.all([
      SubscriptionEngine.processExpiredSubscriptions(),
      SubscriptionEngine.processExpiredSubscriptions(),
    ])
    expect(run1.success).toBe(true)
    expect(run2.success).toBe(true)

    // Across both invocations exactly 3 rows were transitioned.
    expect(run1.processed! + run2.processed! + run1.graceExpired! + run2.graceExpired!).toBe(3)

    expect((await getSub(subA.id))!.status).toBe('GRACE_PERIOD')
    expect((await getSub(subB.id))!.status).toBe('GRACE_PERIOD')
    expect((await getSub(subC.id))!.status).toBe('EXPIRED')

    // Exactly one expiry event per subscription — no double-audit.
    for (const id of [subA.id, subB.id, subC.id]) {
      expect(await countEvents(id, 'SUBSCRIPTION_EXPIRED')).toBe(1)
    }
  })

  it('a repeated run is a no-op (idempotent)', async () => {
    const biz = await makeBusiness()
    const sub = await makeSubscription(biz.id, { endDate: daysFromNow(-1), nextBillingDate: daysFromNow(-1) })

    const first = await SubscriptionEngine.processExpiredSubscriptions()
    expect(first.success).toBe(true)
    expect(await countEvents(sub.id, 'SUBSCRIPTION_EXPIRED')).toBe(1)

    const second = await SubscriptionEngine.processExpiredSubscriptions()
    expect(second.success).toBe(true)
    // This sub was already transitioned; nothing new to process for it.
    expect(await countEvents(sub.id, 'SUBSCRIPTION_EXPIRED')).toBe(1)
    expect((await getSub(sub.id))!.status).toBe('GRACE_PERIOD')
  })
})

describe('R5.1 — stale worker', () => {
  it('a worker holding a pre-commit snapshot cannot overwrite the winner', async () => {
    const biz = await makeBusiness()
    const sub = await makeSubscription(biz.id, { endDate: daysFromNow(-1), nextBillingDate: daysFromNow(-1) })

    // Snapshot exactly as the stale worker would have read it.
    const staleSnapshot = await getSub(sub.id)

    // The "winner" commits first: ACTIVE/expired → GRACE_PERIOD.
    await prisma.subscription.update({
      where: { id: sub.id },
      data: { status: 'GRACE_PERIOD' },
    })

    // Feed the stale snapshot to the engine's read path while the real row
    // has already moved on.
    const originalFindMany = prisma.subscription.findMany.bind(prisma.subscription)
    const spy = jest.spyOn(prisma.subscription, 'findMany').mockImplementation(
      async (args: any) => {
        if (args?.where?.status === 'ACTIVE' && args?.where?.endDate?.lt) {
          return [staleSnapshot] as any
        }
        return originalFindMany(args as any)
      },
    )

    try {
      const res = await SubscriptionEngine.processExpiredSubscriptions()
      expect(res.success).toBe(true)
    } finally {
      spy.mockRestore()
    }

    // CAS matched zero rows → no transition, no duplicate event.
    expect((await getSub(sub.id))!.status).toBe('GRACE_PERIOD')
    expect(await countEvents(sub.id, 'SUBSCRIPTION_EXPIRED')).toBe(0)
  })
})
