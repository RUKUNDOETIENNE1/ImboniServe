/**
 * G2-D.5 — Safe Subscription Renewals Integration Tests
 *
 * Real rehearsal DB (TEST_DATABASE_URL). The atomic renewal claim, lifecycle
 * transitions and webhook+verify races are exercised against genuine Postgres
 * locking — no prisma mocks. External InTouch calls are spied on InTouchService.
 */

import { prisma } from '@/lib/prisma'
import { SubscriptionEngine } from '@/lib/payments/subscription.engine'
import { InTouchService } from '@/lib/services/intouch.service'
import { RefundService } from '@/lib/services/refund.service'
import { CommissionAccrualService } from '@/lib/services/commission-accrual.service'
import verifyHandler from '@/pages/api/subscriptions/verify-payment'
import webhookHandler from '@/pages/api/webhooks/intouch'

jest.mock('next-auth', () => ({
  __esModule: true,
  default: jest.fn(() => () => {}), // NextAuth(authOptions) → handler fn
  getServerSession: jest.fn(),
}))
import { getServerSession } from 'next-auth'

jest.spyOn(InTouchService, 'requestDeposit').mockImplementation(async () => ({
  responsecode: '200',
  responsemsg: 'OK',
  transactionid: `GW-${Date.now()}`,
}) as any)

let suffix: string
let ownerId: string
let planId: string
let plan2Id: string

const businessIds: string[] = []
const txnIds: string[] = []
const subscriptionIds: string[] = []
const partnerIds: string[] = []
const codeIds: string[] = []
const userIds: string[] = []

const PLAN_PRICE = 100000 // cents

const dayMs = 24 * 60 * 60 * 1000
const daysFromNow = (d: number) => new Date(Date.now() + d * dayMs)

function makeUser() {
  return prisma.user.create({
    data: {
      name: 'D5 Test User',
      email: `d5-${Date.now()}-${Math.random().toString(36).slice(2)}@example.com`,
      phone: `+25078${Math.floor(Math.random() * 10000000)}`,
      password: 'test',
    },
  })
}

async function makeBusiness(ownerUserId: string) {
  const b = await prisma.business.create({
    data: {
      name: `D5 Biz ${suffix}`,
      phone: `+25078${Math.floor(Math.random() * 10000000)}`,
      ownerId: ownerUserId,
    },
  })
  businessIds.push(b.id)
  return b
}

/** Existing subscription row in whatever lifecycle state the test needs. */
async function makeSubscription(
  businessId: string,
  overrides: Partial<Parameters<typeof prisma.subscription.create>[0]['data']> = {},
) {
  const start = daysFromNow(-15)
  const end = daysFromNow(15)
  const s = await prisma.subscription.create({
    data: {
      businessId,
      planId,
      status: 'ACTIVE',
      amountCents: PLAN_PRICE,
      currency: 'RWF',
      paymentMethod: 'MTN_MOBILE_MONEY',
      startDate: start,
      endDate: end,
      nextBillingDate: end,
      isAutoRenew: true,
      ...overrides,
    },
  })
  subscriptionIds.push(s.id)
  return s
}

/** Renewal-attempt txn: rawRequest carries planId/billingCycle (server-frozen). */
async function makeSubPayment(
  businessId: string,
  overrides: Partial<Parameters<typeof prisma.paymentTransaction.create>[0]['data']> = {},
) {
  const t = await prisma.paymentTransaction.create({
    data: {
      businessId,
      invoiceNumber: `D5-INV-${suffix}-${txnIds.length}`,
      transactionId: `D5_TXN_${suffix}_${txnIds.length}`,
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
      ...overrides,
    },
  })
  txnIds.push(t.id)
  return t
}

async function callVerify(txnId: string, sessionUserId: string) {
  ;(getServerSession as jest.Mock).mockResolvedValue({ user: { id: sessionUserId } })
  const resState: { status?: number; json?: any } = {}
  const res: any = {
    status(code: number) {
      resState.status = code
      return this
    },
    json(payload: any) {
      resState.json = payload
      return this
    },
  }
  await verifyHandler({ method: 'POST', body: { transactionId: txnId } } as any, res)
  return resState
}

async function callWebhook(body: any) {
  const auth = Buffer.from(
    `${process.env.INTOUCH_WEBHOOK_USERNAME}:${process.env.INTOUCH_WEBHOOK_PASSWORD}`
  ).toString('base64')
  const resState: { status?: number; json?: any } = {}
  const res: any = {
    status(code: number) {
      resState.status = code
      return this
    },
    json(payload: any) {
      resState.json = payload
      return this
    },
  }
  await webhookHandler({ method: 'POST', headers: { authorization: `Basic ${auth}` }, body } as any, res)
  return resState
}

const bizSubCount = async (businessId: string) =>
  prisma.subscription.count({ where: { businessId } })

const getSub = async (id: string) => prisma.subscription.findUnique({ where: { id } })

beforeAll(async () => {
  suffix = `${Date.now()}`
  process.env.INTOUCH_WEBHOOK_USERNAME = 'd5-user'
  process.env.INTOUCH_WEBHOOK_PASSWORD = 'd5-pass'
  const owner = await makeUser()
  ownerId = owner.id
  userIds.push(ownerId)
  const plan = await prisma.plan.create({
    data: { name: 'D5 Plan', code: `D5_PLAN_${suffix}`, priceCents: PLAN_PRICE, currency: 'RWF', features: {} },
  })
  planId = plan.id
  const plan2 = await prisma.plan.create({
    data: { name: 'D5 Plan 2', code: `D5_PLAN2_${suffix}`, priceCents: PLAN_PRICE, currency: 'RWF', features: {} },
  })
  plan2Id = plan2.id
})

afterAll(async () => {
  for (const bid of businessIds) {
    await prisma.commissionReversal.deleteMany({ where: { businessId: bid } }).catch(() => {})
    await prisma.paymentRefund.deleteMany({ where: { businessId: bid } }).catch(() => {})
    await prisma.founderCommission.deleteMany({ where: { businessId: bid } }).catch(() => {})
    await prisma.marketerCommission.deleteMany({ where: { businessId: bid } }).catch(() => {})
    await prisma.affiliateCommissionNew.deleteMany({ where: { businessId: bid } }).catch(() => {})
    await prisma.financialLedgerEntry.deleteMany({ where: { businessId: bid } }).catch(() => {})
    await prisma.billingEvent.deleteMany({ where: { businessId: bid } }).catch(() => {})
    await prisma.acquisitionAttribution.deleteMany({ where: { businessId: bid } }).catch(() => {})
    await prisma.paymentTransaction.deleteMany({ where: { businessId: bid } }).catch(() => {})
    await prisma.subscription.deleteMany({ where: { businessId: bid } }).catch(() => {})
    await prisma.activityLog.deleteMany({ where: { businessId: bid } }).catch(() => {})
    await prisma.business.delete({ where: { id: bid } }).catch(() => {})
  }
  for (const pid of partnerIds) {
    await prisma.partnerAgreement.deleteMany({ where: { partnerId: pid } }).catch(() => {})
    await prisma.founderCode.deleteMany({ where: { partnerId: pid } }).catch(() => {})
    await prisma.founderPartner.delete({ where: { id: pid } }).catch(() => {})
  }
  for (const uid of userIds) {
    await prisma.user.delete({ where: { id: uid } }).catch(() => {})
  }
  await prisma.plan.deleteMany({ where: { id: { in: [planId, plan2Id] } } }).catch(() => {})
  await prisma.$disconnect()
})

describe('Renewal — lifecycle transitions', () => {
  it('ACTIVE renewal before expiry extends from the current endDate', async () => {
    const biz = await makeBusiness(ownerId)
    const end = daysFromNow(10)
    const sub = await makeSubscription(biz.id, { endDate: end, nextBillingDate: end })
    const txn = await makeSubPayment(biz.id)
    const res = await SubscriptionEngine.renewSubscription({
      subscriptionId: sub.id, paymentTransactionId: txn.id, billingCycle: 'MONTHLY' as any,
    })
    expect(res.success).toBe(true)
    const after = await getSub(sub.id)
    // ~10 days remaining + 1 month ≈ 40 days out — base was old endDate, not now
    expect(after!.endDate.getTime()).toBeGreaterThan(daysFromNow(35).getTime())
    expect(after!.status).toBe('ACTIVE')
    const tx = await prisma.paymentTransaction.findUnique({ where: { id: txn.id } })
    expect(tx!.subscriptionId).toBe(sub.id)
  })

  it('GRACE_PERIOD renewal returns to ACTIVE', async () => {
    const biz = await makeBusiness(ownerId)
    const sub = await makeSubscription(biz.id, {
      status: 'GRACE_PERIOD', endDate: daysFromNow(-1), nextBillingDate: daysFromNow(-1),
    })
    const txn = await makeSubPayment(biz.id)
    const res = await SubscriptionEngine.renewSubscription({
      subscriptionId: sub.id, paymentTransactionId: txn.id, billingCycle: 'MONTHLY' as any,
    })
    expect(res.success).toBe(true)
    expect((await getSub(sub.id))!.status).toBe('ACTIVE')
  })

  it('EXPIRED renewal reactivates with base = now (max(endDate, now))', async () => {
    const biz = await makeBusiness(ownerId)
    const sub = await makeSubscription(biz.id, {
      status: 'EXPIRED', endDate: daysFromNow(-60), nextBillingDate: daysFromNow(-60),
    })
    const txn = await makeSubPayment(biz.id)
    const res = await SubscriptionEngine.renewSubscription({
      subscriptionId: sub.id, paymentTransactionId: txn.id, billingCycle: 'MONTHLY' as any,
    })
    expect(res.success).toBe(true)
    const after = await getSub(sub.id)
    expect(after!.status).toBe('ACTIVE')
    // base was now, not the 60-day-old endDate: new end ≈ +1 month, not -1 month
    expect(after!.endDate.getTime()).toBeGreaterThan(daysFromNow(25).getTime())
    expect(after!.endDate.getTime()).toBeLessThan(daysFromNow(35).getTime())
  })

  it('CANCELLED renewal reactivates the SAME row — no second subscription', async () => {
    const biz = await makeBusiness(ownerId)
    const sub = await makeSubscription(biz.id, {
      status: 'CANCELLED', isAutoRenew: false, endDate: daysFromNow(5), nextBillingDate: daysFromNow(5),
    })
    const txn = await makeSubPayment(biz.id)
    const res = await SubscriptionEngine.renewSubscription({
      subscriptionId: sub.id, paymentTransactionId: txn.id, billingCycle: 'MONTHLY' as any,
    })
    expect(res.success).toBe(true)
    const after = await getSub(sub.id)
    expect(after!.status).toBe('ACTIVE')
    expect(await bizSubCount(biz.id)).toBe(1)
  })

  it('SUSPENDED subscription is not reactivated by a payment', async () => {
    const biz = await makeBusiness(ownerId)
    const sub = await makeSubscription(biz.id, { status: 'SUSPENDED' })
    const txn = await makeSubPayment(biz.id)
    const res = await SubscriptionEngine.renewSubscription({
      subscriptionId: sub.id, paymentTransactionId: txn.id, billingCycle: 'MONTHLY' as any,
    })
    expect(res.success).toBe(false)
    expect((res as any).error).toBe('subscription_suspended')
    expect((await getSub(sub.id))!.status).toBe('SUSPENDED')
    const tx = await prisma.paymentTransaction.findUnique({ where: { id: txn.id } })
    expect(tx!.subscriptionId).toBeNull()
  })

  it('TRIAL subscription converts to ACTIVE on first real payment', async () => {
    const biz = await makeBusiness(ownerId)
    const sub = await makeSubscription(biz.id, { status: 'TRIAL' })
    const txn = await makeSubPayment(biz.id)
    const res = await SubscriptionEngine.renewSubscription({
      subscriptionId: sub.id, paymentTransactionId: txn.id, billingCycle: 'MONTHLY' as any,
    })
    expect(res.success).toBe(true)
    expect((await getSub(sub.id))!.status).toBe('ACTIVE')
  })
})

describe('Renewal — coverage + pricing', () => {
  it('exact payment renews', async () => {
    const biz = await makeBusiness(ownerId)
    const sub = await makeSubscription(biz.id)
    const txn = await makeSubPayment(biz.id)
    const res = await SubscriptionEngine.renewSubscription({
      subscriptionId: sub.id, paymentTransactionId: txn.id, billingCycle: 'MONTHLY' as any,
    })
    expect(res.success).toBe(true)
    expect((await getSub(sub.id))!.amountCents).toBe(PLAN_PRICE)
  })

  it('overpayment renews but paid amount does not redefine the price', async () => {
    const biz = await makeBusiness(ownerId)
    const sub = await makeSubscription(biz.id)
    const txn = await makeSubPayment(biz.id, { amountCents: 150000 })
    const res = await SubscriptionEngine.renewSubscription({
      subscriptionId: sub.id, paymentTransactionId: txn.id, billingCycle: 'MONTHLY' as any,
    })
    expect(res.success).toBe(true)
    expect((await getSub(sub.id))!.amountCents).toBe(PLAN_PRICE)
  })

  it('underpayment is rejected — subscription and link unchanged', async () => {
    const biz = await makeBusiness(ownerId)
    const end = daysFromNow(10)
    const sub = await makeSubscription(biz.id, { endDate: end, nextBillingDate: end })
    const txn = await makeSubPayment(biz.id, { amountCents: 40000 })
    const res = await SubscriptionEngine.renewSubscription({
      subscriptionId: sub.id, paymentTransactionId: txn.id, billingCycle: 'MONTHLY' as any,
    })
    expect(res.success).toBe(false)
    expect((res as any).error).toBe('insufficient_coverage')
    const after = await getSub(sub.id)
    expect(after!.endDate.getTime()).toBe(end.getTime())
    const tx = await prisma.paymentTransaction.findUnique({ where: { id: txn.id } })
    expect(tx!.subscriptionId).toBeNull()
  })

  it('partial refund below coverage blocks renewal', async () => {
    const biz = await makeBusiness(ownerId)
    const sub = await makeSubscription(biz.id)
    const txn = await makeSubPayment(biz.id, { refundedAmountCents: 20000 })
    const res = await SubscriptionEngine.renewSubscription({
      subscriptionId: sub.id, paymentTransactionId: txn.id, billingCycle: 'MONTHLY' as any,
    })
    expect(res.success).toBe(false)
    expect((res as any).error).toBe('insufficient_coverage')
  })

  it('REFUNDED payment never renews', async () => {
    const biz = await makeBusiness(ownerId)
    const sub = await makeSubscription(biz.id)
    const txn = await makeSubPayment(biz.id, { status: 'REFUNDED' })
    const res = await SubscriptionEngine.renewSubscription({
      subscriptionId: sub.id, paymentTransactionId: txn.id, billingCycle: 'MONTHLY' as any,
    })
    expect(res.success).toBe(false)
    expect((res as any).error).toBe('payment_refunded')
  })

  it('PENDING payment does not renew', async () => {
    const biz = await makeBusiness(ownerId)
    const sub = await makeSubscription(biz.id)
    const txn = await makeSubPayment(biz.id, { status: 'PENDING' })
    const res = await SubscriptionEngine.renewSubscription({
      subscriptionId: sub.id, paymentTransactionId: txn.id, billingCycle: 'MONTHLY' as any,
    })
    expect(res.success).toBe(false)
    expect((res as any).error).toBe('payment_not_successful')
  })

  it('renewal uses the CURRENT plan price, not the historical amount', async () => {
    const biz = await makeBusiness(ownerId)
    const sub = await makeSubscription(biz.id, { planId: plan2Id, amountCents: PLAN_PRICE })
    // Plan price increased since the subscription was created
    await prisma.plan.update({ where: { id: plan2Id }, data: { priceCents: 120000 } })

    const underTxn = await makeSubPayment(biz.id, {
      amountCents: PLAN_PRICE, rawRequest: { planId: plan2Id, billingCycle: 'MONTHLY' },
    })
    const under = await SubscriptionEngine.renewSubscription({
      subscriptionId: sub.id, paymentTransactionId: underTxn.id, billingCycle: 'MONTHLY' as any,
    })
    expect(under.success).toBe(false)
    expect((under as any).requiredCents).toBe(120000)

    const txn = await makeSubPayment(biz.id, {
      amountCents: 120000, rawRequest: { planId: plan2Id, billingCycle: 'MONTHLY' },
    })
    const res = await SubscriptionEngine.renewSubscription({
      subscriptionId: sub.id, paymentTransactionId: txn.id, billingCycle: 'MONTHLY' as any,
    })
    expect(res.success).toBe(true)
    expect((await getSub(sub.id))!.amountCents).toBe(120000)
    await prisma.plan.update({ where: { id: plan2Id }, data: { priceCents: PLAN_PRICE } })
  })

  it('QUARTERLY renewal extends roughly three months', async () => {
    const biz = await makeBusiness(ownerId)
    const sub = await makeSubscription(biz.id, { endDate: daysFromNow(5), nextBillingDate: daysFromNow(5) })
    // QUARTERLY price = plan.priceCents * 3
    const txn = await makeSubPayment(biz.id, { amountCents: PLAN_PRICE * 3 })
    const res = await SubscriptionEngine.renewSubscription({
      subscriptionId: sub.id, paymentTransactionId: txn.id, billingCycle: 'QUARTERLY' as any,
    })
    expect(res.success).toBe(true)
    const after = await getSub(sub.id)
    // ~5 days remaining + ~3 months ≈ 90–100 days out
    expect(after!.endDate.getTime()).toBeGreaterThan(daysFromNow(90).getTime())
    expect(after!.endDate.getTime()).toBeLessThan(daysFromNow(105).getTime())
  })
})

describe('Renewal — idempotency + races', () => {
  it('duplicate renewal call is idempotent — no second extension', async () => {
    const biz = await makeBusiness(ownerId)
    const sub = await makeSubscription(biz.id)
    const txn = await makeSubPayment(biz.id)
    const first = await SubscriptionEngine.renewSubscription({
      subscriptionId: sub.id, paymentTransactionId: txn.id, billingCycle: 'MONTHLY' as any,
    })
    const endAfterFirst = (await getSub(sub.id))!.endDate.getTime()
    const second = await SubscriptionEngine.renewSubscription({
      subscriptionId: sub.id, paymentTransactionId: txn.id, billingCycle: 'MONTHLY' as any,
    })
    expect(first.success).toBe(true)
    expect(second.success).toBe(true)
    expect((second as any).alreadyRenewed).toBe(true)
    expect((await getSub(sub.id))!.endDate.getTime()).toBe(endAfterFirst)
  })

  it('concurrent renewals on the same payment extend exactly once', async () => {
    const biz = await makeBusiness(ownerId)
    const end = daysFromNow(10)
    const sub = await makeSubscription(biz.id, { endDate: end, nextBillingDate: end })
    const txn = await makeSubPayment(biz.id)
    const [a, b] = await Promise.all([
      SubscriptionEngine.renewSubscription({ subscriptionId: sub.id, paymentTransactionId: txn.id, billingCycle: 'MONTHLY' as any }),
      SubscriptionEngine.renewSubscription({ subscriptionId: sub.id, paymentTransactionId: txn.id, billingCycle: 'MONTHLY' as any }),
    ])
    expect(a.success && b.success).toBe(true)
    const after = await getSub(sub.id)
    // Exactly one month added to the 10-day base — not two
    expect(after!.endDate.getTime()).toBeGreaterThan(daysFromNow(35).getTime())
    expect(after!.endDate.getTime()).toBeLessThan(daysFromNow(50).getTime())
  })

  it('webhook + verify race on a renewal payment extends exactly once', async () => {
    const biz = await makeBusiness(ownerId)
    const end = daysFromNow(10)
    await makeSubscription(biz.id, { endDate: end, nextBillingDate: end })
    const txn = await makeSubPayment(biz.id)
    const [w, v] = await Promise.all([
      callWebhook({ status: 'successful', transactionid: 'GW-R1', requesttransactionid: txn.transactionId }),
      callVerify(txn.id, ownerId),
    ])
    expect(w.status).toBe(200)
    expect(v.status).toBe(200)
    const subs = await prisma.subscription.findMany({ where: { businessId: biz.id } })
    expect(subs).toHaveLength(1) // no stacked subscription
    const after = subs[0]
    expect(after.endDate.getTime()).toBeGreaterThan(daysFromNow(35).getTime())
    expect(after.endDate.getTime()).toBeLessThan(daysFromNow(50).getTime())
  })

  it('sequential legitimate renewals each extend the subscription once', async () => {
    const biz = await makeBusiness(ownerId)
    const end = daysFromNow(10)
    const sub = await makeSubscription(biz.id, { endDate: end, nextBillingDate: end })
    const txn1 = await makeSubPayment(biz.id)
    const txn2 = await makeSubPayment(biz.id)
    await SubscriptionEngine.renewSubscription({ subscriptionId: sub.id, paymentTransactionId: txn1.id, billingCycle: 'MONTHLY' as any })
    const mid = (await getSub(sub.id))!.endDate.getTime()
    await SubscriptionEngine.renewSubscription({ subscriptionId: sub.id, paymentTransactionId: txn2.id, billingCycle: 'MONTHLY' as any })
    const final = (await getSub(sub.id))!.endDate.getTime()
    expect(final).toBeGreaterThan(mid + 25 * dayMs)
    // both payments linked to the one subscription
    const linked = await prisma.paymentTransaction.count({ where: { subscriptionId: sub.id } })
    expect(linked).toBe(2)
  })
})

describe('Renewal — routing through activateSubscription', () => {
  it('payment on a business with an existing subscription renews it — no stacking', async () => {
    const biz = await makeBusiness(ownerId)
    const end = daysFromNow(10)
    const sub = await makeSubscription(biz.id, { endDate: end, nextBillingDate: end })
    const txn = await makeSubPayment(biz.id)
    const res = await SubscriptionEngine.activateSubscription({
      businessId: biz.id, planId, paymentTransactionId: txn.id, billingCycle: 'MONTHLY' as any,
    })
    expect(res.success).toBe(true)
    expect((res as any).renewed).toBe(true)
    expect(res.subscription!.id).toBe(sub.id)
    expect(await bizSubCount(biz.id)).toBe(1)
    const after = await getSub(sub.id)
    expect(after!.endDate.getTime()).toBeGreaterThan(daysFromNow(35).getTime())
  })

  it('business with no subscription still activates normally (D.4 regression)', async () => {
    const biz = await makeBusiness(ownerId)
    const txn = await makeSubPayment(biz.id)
    const res = await SubscriptionEngine.activateSubscription({
      businessId: biz.id, planId, paymentTransactionId: txn.id, billingCycle: 'MONTHLY' as any,
    })
    expect(res.success).toBe(true)
    expect((res as any).renewed).toBe(false)
    expect(await bizSubCount(biz.id)).toBe(1)
  })

  it('EXPIRED subscription + new payment via activation path reactivates the same row', async () => {
    const biz = await makeBusiness(ownerId)
    const sub = await makeSubscription(biz.id, {
      status: 'EXPIRED', endDate: daysFromNow(-30), nextBillingDate: daysFromNow(-30),
    })
    const txn = await makeSubPayment(biz.id)
    const res = await SubscriptionEngine.activateSubscription({
      businessId: biz.id, planId, paymentTransactionId: txn.id, billingCycle: 'MONTHLY' as any,
    })
    expect(res.success).toBe(true)
    expect(res.subscription!.id).toBe(sub.id)
    expect((await getSub(sub.id))!.status).toBe('ACTIVE')
    expect(await bizSubCount(biz.id)).toBe(1)
  })

  it('cross-tenant renewal is rejected', async () => {
    const bizA = await makeBusiness(ownerId)
    const bizB = await makeBusiness(ownerId)
    const sub = await makeSubscription(bizA.id)
    const txn = await makeSubPayment(bizB.id) // txn belongs to B, sub belongs to A
    const res = await SubscriptionEngine.renewSubscription({
      subscriptionId: sub.id, paymentTransactionId: txn.id, billingCycle: 'MONTHLY' as any,
    })
    expect(res.success).toBe(false)
    expect((res as any).error).toBe('tenant_mismatch')
  })
})

describe('Renewal — commission + refund interaction', () => {
  async function withFounderAttribution(businessId: string, tag: string) {
    const partner = await prisma.founderPartner.create({
      data: { name: `D5P${tag}`, email: `d5p${tag}-${suffix}@ex.com`, phone: `+25079${Math.floor(Math.random() * 10000000)}`, status: 'ACTIVE' },
    })
    partnerIds.push(partner.id)
    const code = await prisma.founderCode.create({ data: { code: `D5C${tag}${suffix}`, partnerId: partner.id } })
    codeIds.push(code.id)
    await prisma.acquisitionAttribution.create({
      data: { businessId, sourceType: 'FOUNDER_CODE', sourceId: code.id },
    })
    await prisma.partnerAgreement.create({
      data: { partnerId: partner.id, version: '1.0', status: 'ACTIVE', terms: { commissionRatePercent: 12 } },
    })
  }

  it('renewal payment accrues recurring commission through D.2', async () => {
    const biz = await makeBusiness(ownerId)
    const sub = await makeSubscription(biz.id)
    await withFounderAttribution(biz.id, 'a')
    const txn = await makeSubPayment(biz.id)
    const res = await SubscriptionEngine.renewSubscription({
      subscriptionId: sub.id, paymentTransactionId: txn.id, billingCycle: 'MONTHLY' as any,
    })
    expect(res.success).toBe(true)
    await CommissionAccrualService.accrueForPayment(txn.id)
    const commission = await prisma.founderCommission.findFirst({ where: { paymentTransactionId: txn.id } })
    expect(commission).not.toBeNull()
    expect(commission!.amountCents).toBeGreaterThan(0)
  })

  it('renewal refund claws back the commission via D.3', async () => {
    const biz = await makeBusiness(ownerId)
    const sub = await makeSubscription(biz.id)
    await withFounderAttribution(biz.id, 'b')
    const txn = await makeSubPayment(biz.id)
    await SubscriptionEngine.renewSubscription({
      subscriptionId: sub.id, paymentTransactionId: txn.id, billingCycle: 'MONTHLY' as any,
    })
    await CommissionAccrualService.accrueForPayment(txn.id)

    const refund = await RefundService.processRefund({ paymentTransactionId: txn.id, providerConfirmed: true })
    expect(refund.kind).toBe('refunded')
    const reversal = await prisma.commissionReversal.findFirst({ where: { paymentTransactionId: txn.id } })
    expect(reversal).not.toBeNull()
  })

  it('a refunded renewal payment cannot re-renew (D.3 terminal)', async () => {
    const biz = await makeBusiness(ownerId)
    const end = daysFromNow(10)
    const sub = await makeSubscription(biz.id, { endDate: end, nextBillingDate: end })
    const txn = await makeSubPayment(biz.id)
    const refund = await RefundService.processRefund({ paymentTransactionId: txn.id, providerConfirmed: true })
    expect(refund.kind).toBe('refunded')
    const res = await SubscriptionEngine.renewSubscription({
      subscriptionId: sub.id, paymentTransactionId: txn.id, billingCycle: 'MONTHLY' as any,
    })
    expect(res.success).toBe(false)
    expect((res as any).error).toBe('payment_refunded')
    expect((await getSub(sub.id))!.endDate.getTime()).toBe(end.getTime())
  })
})

describe('Renewal — provider status paths (verify-payment)', () => {
  it('provider SUCCESS after lost webhook renews the existing subscription', async () => {
    const biz = await makeBusiness(ownerId)
    const end = daysFromNow(10)
    await makeSubscription(biz.id, { endDate: end, nextBillingDate: end })
    const txn = await makeSubPayment(biz.id, { status: 'PENDING' })
    jest.spyOn(InTouchService, 'getPaymentStatus').mockResolvedValueOnce({
      responsecode: '01', responsemsg: 'Successful', transactionid: 'GW-R9', requesttransactionid: txn.transactionId,
    } as any)
    const res = await callVerify(txn.id, ownerId)
    expect(res.status).toBe(200)
    expect(res.json!.success).toBe(true)
    const subs = await prisma.subscription.findMany({ where: { businessId: biz.id } })
    expect(subs).toHaveLength(1)
    expect(subs[0].endDate.getTime()).toBeGreaterThan(daysFromNow(35).getTime())
  })

  it('provider PENDING leaves the renewal untouched', async () => {
    const biz = await makeBusiness(ownerId)
    const end = daysFromNow(10)
    const sub = await makeSubscription(biz.id, { endDate: end, nextBillingDate: end })
    const txn = await makeSubPayment(biz.id, { status: 'PENDING' })
    jest.spyOn(InTouchService, 'getPaymentStatus').mockResolvedValueOnce({
      responsecode: '1000', responsemsg: 'Pending', requesttransactionid: txn.transactionId,
    } as any)
    const res = await callVerify(txn.id, ownerId)
    expect(res.json!.success).toBe(false)
    expect((await getSub(sub.id))!.endDate.getTime()).toBe(end.getTime())
  })

  it('provider FAILED does not renew', async () => {
    const biz = await makeBusiness(ownerId)
    const end = daysFromNow(10)
    const sub = await makeSubscription(biz.id, { endDate: end, nextBillingDate: end })
    const txn = await makeSubPayment(biz.id, { status: 'PENDING' })
    jest.spyOn(InTouchService, 'getPaymentStatus').mockResolvedValueOnce({
      responsecode: '500', responsemsg: 'Failed', requesttransactionid: txn.transactionId,
    } as any)
    await callVerify(txn.id, ownerId)
    expect((await getSub(sub.id))!.endDate.getTime()).toBe(end.getTime())
  })
})

describe('Expiry processor — ACTIVE → GRACE → EXPIRED', () => {
  it('ACTIVE past endDate moves to GRACE_PERIOD within the 3-day window', async () => {
    const biz = await makeBusiness(ownerId)
    const sub = await makeSubscription(biz.id, { endDate: daysFromNow(-1), nextBillingDate: daysFromNow(-1) })
    const res = await SubscriptionEngine.processExpiredSubscriptions()
    expect(res.success).toBe(true)
    expect((await getSub(sub.id))!.status).toBe('GRACE_PERIOD')
  })

  it('repeated runs do not regress a GRACE subscription back or double-mutate', async () => {
    const biz = await makeBusiness(ownerId)
    const sub = await makeSubscription(biz.id, { endDate: daysFromNow(-1), nextBillingDate: daysFromNow(-1) })
    await SubscriptionEngine.processExpiredSubscriptions()
    await SubscriptionEngine.processExpiredSubscriptions()
    expect((await getSub(sub.id))!.status).toBe('GRACE_PERIOD')
  })

  it('GRACE_PERIOD past the 3-day window transitions to EXPIRED', async () => {
    const biz = await makeBusiness(ownerId)
    const sub = await makeSubscription(biz.id, {
      status: 'GRACE_PERIOD', endDate: daysFromNow(-5), nextBillingDate: daysFromNow(-5),
    })
    await SubscriptionEngine.processExpiredSubscriptions()
    expect((await getSub(sub.id))!.status).toBe('EXPIRED')
  })

  it('ACTIVE more than 3 days past endDate goes straight to EXPIRED', async () => {
    const biz = await makeBusiness(ownerId)
    const sub = await makeSubscription(biz.id, { endDate: daysFromNow(-10), nextBillingDate: daysFromNow(-10) })
    await SubscriptionEngine.processExpiredSubscriptions()
    expect((await getSub(sub.id))!.status).toBe('EXPIRED')
  })

  it('ACTIVE with a future endDate is untouched', async () => {
    const biz = await makeBusiness(ownerId)
    const end = daysFromNow(20)
    const sub = await makeSubscription(biz.id, { endDate: end, nextBillingDate: end })
    await SubscriptionEngine.processExpiredSubscriptions()
    const after = await getSub(sub.id)
    expect(after!.status).toBe('ACTIVE')
    expect(after!.endDate.getTime()).toBe(end.getTime())
  })

  it('EXPIRED subscriptions are not re-mutated on repeated runs', async () => {
    const biz = await makeBusiness(ownerId)
    const sub = await makeSubscription(biz.id, {
      status: 'EXPIRED', endDate: daysFromNow(-30), nextBillingDate: daysFromNow(-30),
    })
    const before = await getSub(sub.id)
    await SubscriptionEngine.processExpiredSubscriptions()
    const after = await getSub(sub.id)
    expect(after!.status).toBe('EXPIRED')
    expect(after!.updatedAt.getTime()).toBe(before!.updatedAt.getTime())
  })
})
