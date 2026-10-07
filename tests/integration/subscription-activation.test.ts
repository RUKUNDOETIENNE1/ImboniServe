/**
 * G2-D.4 — Subscription Activation Coverage + Self-Heal Integration Tests
 *
 * Real rehearsal DB (TEST_DATABASE_URL). The atomic single-activation claim
 * and the coverage invariant are exercised against genuine Postgres locking —
 * no prisma mocks. External InTouch status calls are spied on InTouchService.
 */

import { prisma } from '@/lib/prisma'
import { SubscriptionEngine } from '@/lib/payments/subscription.engine'
import { InTouchService } from '@/lib/services/intouch.service'
import { CommissionAccrualService } from '@/lib/services/commission-accrual.service'
import verifyHandler from '@/pages/api/subscriptions/verify-payment'
import webhookHandler from '@/pages/api/webhooks/intouch'

jest.mock('next-auth', () => ({
  __esModule: true,
  default: jest.fn(() => () => {}), // NextAuth(authOptions) → handler fn
  getServerSession: jest.fn(),
}))
import { getServerSession } from 'next-auth'

let suffix: string
let ownerId: string
let planId: string
let otherBizId: string

const businessIds: string[] = []
const txnIds: string[] = []
const subscriptionIds: string[] = []
const partnerIds: string[] = []
const codeIds: string[] = []
const userIds: string[] = []

const PLAN_PRICE = 100000 // cents

function makeUser() {
  return prisma.user.create({
    data: {
      name: 'D4 Test User',
      email: `d4-${Date.now()}-${Math.random().toString(36).slice(2)}@example.com`,
      phone: `+25078${Math.floor(Math.random() * 10000000)}`,
      password: 'test',
    },
  })
}

async function makeBusiness(ownerUserId: string) {
  const b = await prisma.business.create({
    data: {
      name: `D4 Biz ${suffix}`,
      phone: `+25078${Math.floor(Math.random() * 10000000)}`,
      ownerId: ownerUserId,
    },
  })
  businessIds.push(b.id)
  return b
}

/** Subscription-attempt txn: rawRequest carries planId/billingCycle (server-frozen). */
async function makeSubPayment(
  businessId: string,
  overrides: Partial<Parameters<typeof prisma.paymentTransaction.create>[0]['data']> = {},
) {
  const t = await prisma.paymentTransaction.create({
    data: {
      businessId,
      invoiceNumber: `D4-INV-${suffix}-${txnIds.length}`,
      transactionId: `D4_TXN_${suffix}_${txnIds.length}`,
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

const subCount = async (txnId: string) =>
  prisma.subscription.count({ where: { paymentTransactions: { some: { id: txnId } } } })

beforeAll(async () => {
  suffix = `${Date.now()}`
  process.env.INTOUCH_WEBHOOK_USERNAME = 'd4-user'
  process.env.INTOUCH_WEBHOOK_PASSWORD = 'd4-pass'
  const owner = await makeUser()
  ownerId = owner.id
  userIds.push(ownerId)
  const plan = await prisma.plan.create({
    data: { name: 'D4 Plan', code: `D4_PLAN_${suffix}`, priceCents: PLAN_PRICE, currency: 'RWF', features: {} },
  })
  planId = plan.id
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
  await prisma.plan.delete({ where: { id: planId } }).catch(() => {})
  await prisma.$disconnect()
})

describe('Activation — coverage invariant', () => {
  it('exact payment activates a subscription', async () => {
    const biz = await makeBusiness(ownerId)
    const txn = await makeSubPayment(biz.id)
    const res = await SubscriptionEngine.activateSubscription({
      businessId: biz.id, planId, paymentTransactionId: txn.id, billingCycle: 'MONTHLY' as any,
    })
    expect(res.success).toBe(true)
    const sub = res.subscription!
    subscriptionIds.push(sub.id)
    expect(sub.status).toBe('ACTIVE')
    expect(sub.amountCents).toBe(PLAN_PRICE)
    const after = await prisma.paymentTransaction.findUnique({ where: { id: txn.id } })
    expect(after!.subscriptionId).toBe(sub.id)
    const biz2 = await prisma.business.findUnique({ where: { id: biz.id } })
    expect(biz2!.planId).toBe(planId)
  })

  it('overpayment activates but the paid amount does not redefine the price', async () => {
    const biz = await makeBusiness(ownerId)
    const txn = await makeSubPayment(biz.id, { amountCents: 150000 })
    const res = await SubscriptionEngine.activateSubscription({
      businessId: biz.id, planId, paymentTransactionId: txn.id, billingCycle: 'MONTHLY' as any,
    })
    expect(res.success).toBe(true)
    subscriptionIds.push(res.subscription!.id)
    expect(res.subscription!.amountCents).toBe(PLAN_PRICE) // server-derived, not 150000
  })

  it('underpayment is rejected — no subscription, no link', async () => {
    const biz = await makeBusiness(ownerId)
    const txn = await makeSubPayment(biz.id, { amountCents: 50000 })
    const res = await SubscriptionEngine.activateSubscription({
      businessId: biz.id, planId, paymentTransactionId: txn.id, billingCycle: 'MONTHLY' as any,
    })
    expect(res.success).toBe(false)
    expect((res as any).error).toBe('insufficient_coverage')
    const after = await prisma.paymentTransaction.findUnique({ where: { id: txn.id } })
    expect(after!.subscriptionId).toBeNull()
    expect(await subCount(txn.id)).toBe(0)
  })

  it('zero payment does not activate', async () => {
    const biz = await makeBusiness(ownerId)
    const txn = await makeSubPayment(biz.id, { amountCents: 0 })
    const res = await SubscriptionEngine.activateSubscription({
      businessId: biz.id, planId, paymentTransactionId: txn.id, billingCycle: 'MONTHLY' as any,
    })
    expect(res.success).toBe(false)
  })

  it('pending payment does not activate', async () => {
    const biz = await makeBusiness(ownerId)
    const txn = await makeSubPayment(biz.id, { status: 'PENDING' })
    const res = await SubscriptionEngine.activateSubscription({
      businessId: biz.id, planId, paymentTransactionId: txn.id, billingCycle: 'MONTHLY' as any,
    })
    expect(res.success).toBe(false)
    expect((res as any).error).toBe('payment_not_successful')
  })

  it('failed payment does not activate', async () => {
    const biz = await makeBusiness(ownerId)
    const txn = await makeSubPayment(biz.id, { status: 'FAILED' })
    const res = await SubscriptionEngine.activateSubscription({
      businessId: biz.id, planId, paymentTransactionId: txn.id, billingCycle: 'MONTHLY' as any,
    })
    expect(res.success).toBe(false)
  })

  it('refunded payment never activates', async () => {
    const biz = await makeBusiness(ownerId)
    const txn = await makeSubPayment(biz.id, { status: 'REFUNDED' })
    const res = await SubscriptionEngine.activateSubscription({
      businessId: biz.id, planId, paymentTransactionId: txn.id, billingCycle: 'MONTHLY' as any,
    })
    expect(res.success).toBe(false)
    expect((res as any).error).toBe('payment_refunded')
  })

  it('partial refund below required coverage blocks activation', async () => {
    const biz = await makeBusiness(ownerId)
    const txn = await makeSubPayment(biz.id, { refundedAmountCents: 10000 })
    const res = await SubscriptionEngine.activateSubscription({
      businessId: biz.id, planId, paymentTransactionId: txn.id, billingCycle: 'MONTHLY' as any,
    })
    // netPaid = 90000 < 100000 required
    expect(res.success).toBe(false)
    expect((res as any).error).toBe('insufficient_coverage')
  })

  it('a small partial refund still allows activation when coverage holds', async () => {
    const biz = await makeBusiness(ownerId)
    const txn = await makeSubPayment(biz.id, { amountCents: 120000, refundedAmountCents: 15000 })
    const res = await SubscriptionEngine.activateSubscription({
      businessId: biz.id, planId, paymentTransactionId: txn.id, billingCycle: 'MONTHLY' as any,
    })
    expect(res.success).toBe(true)
    subscriptionIds.push(res.subscription!.id)
  })
})

describe('Activation — idempotency + races', () => {
  it('second activation returns the same subscription (idempotent)', async () => {
    const biz = await makeBusiness(ownerId)
    const txn = await makeSubPayment(biz.id)
    const first = await SubscriptionEngine.activateSubscription({
      businessId: biz.id, planId, paymentTransactionId: txn.id, billingCycle: 'MONTHLY' as any,
    })
    subscriptionIds.push(first.subscription!.id)
    const second = await SubscriptionEngine.activateSubscription({
      businessId: biz.id, planId, paymentTransactionId: txn.id, billingCycle: 'MONTHLY' as any,
    })
    expect(second.success).toBe(true)
    expect(second.alreadyActivated).toBe(true)
    expect(second.subscription!.id).toBe(first.subscription!.id)
    expect(await subCount(txn.id)).toBe(1)
  })

  it('concurrent activations converge on exactly one subscription', async () => {
    const biz = await makeBusiness(ownerId)
    const txn = await makeSubPayment(biz.id)
    const [a, b] = await Promise.all([
      SubscriptionEngine.activateSubscription({ businessId: biz.id, planId, paymentTransactionId: txn.id, billingCycle: 'MONTHLY' as any }),
      SubscriptionEngine.activateSubscription({ businessId: biz.id, planId, paymentTransactionId: txn.id, billingCycle: 'MONTHLY' as any }),
    ])
    expect(a.success && b.success).toBe(true)
    expect(a.subscription!.id).toBe(b.subscription!.id)
    subscriptionIds.push(a.subscription!.id)
    expect(await subCount(txn.id)).toBe(1)
    const after = await prisma.paymentTransaction.findUnique({ where: { id: txn.id } })
    expect(after!.subscriptionId).toBe(a.subscription!.id)
  })

  it('webhook + verify-payment race converges on one subscription', async () => {
    const biz = await makeBusiness(ownerId)
    const txn = await makeSubPayment(biz.id)
    const [w, v] = await Promise.all([
      callWebhook({ status: 'successful', transactionid: 'GW-1', requesttransactionid: txn.transactionId }),
      callVerify(txn.id, ownerId),
    ])
    expect(w.status).toBe(200)
    expect(v.status).toBe(200)
    expect(await subCount(txn.id)).toBe(1)
    const subs = await prisma.subscription.findMany({
      where: { paymentTransactions: { some: { id: txn.id } } },
    })
    subscriptionIds.push(subs[0].id)
    const after = await prisma.paymentTransaction.findUnique({ where: { id: txn.id } })
    expect(after!.subscriptionId).toBe(subs[0].id)
  })
})

describe('verify-payment — self-heal', () => {
  it('SUCCESS + missing subscription self-heals via verify-payment', async () => {
    const biz = await makeBusiness(ownerId)
    const txn = await makeSubPayment(biz.id, { webhookVerified: true })
    const res = await callVerify(txn.id, ownerId)
    expect(res.status).toBe(200)
    expect(res.json!.success).toBe(true)
    expect(res.json!.subscriptionId).toBeTruthy()
    const after = await prisma.paymentTransaction.findUnique({ where: { id: txn.id } })
    expect(after!.subscriptionId).toBe(res.json!.subscriptionId)
    const sub = await prisma.subscription.findUnique({ where: { id: res.json!.subscriptionId } })
    subscriptionIds.push(sub!.id)
  })

  it('SUCCESS + insufficient coverage returns 422, not "already completed"', async () => {
    const biz = await makeBusiness(ownerId)
    const txn = await makeSubPayment(biz.id, { amountCents: 5000, webhookVerified: true })
    const res = await callVerify(txn.id, ownerId)
    expect(res.status).toBe(422)
    expect(res.json!.code).toBe('INSUFFICIENT_COVERAGE')
    expect(await subCount(txn.id)).toBe(0)
  })

  it('lost webhook recovery: provider poll SUCCESS drives full activation + accrual', async () => {
    const biz = await makeBusiness(ownerId)
    const partner = await prisma.founderPartner.create({
      data: { name: 'D4P', email: `d4p-${suffix}@ex.com`, phone: `+25079${Math.floor(Math.random() * 10000000)}`, status: 'ACTIVE' },
    })
    partnerIds.push(partner.id)
    const code = await prisma.founderCode.create({
      data: { code: `D4C${suffix}`, partnerId: partner.id },
    })
    codeIds.push(code.id)
    await prisma.acquisitionAttribution.create({
      data: { businessId: biz.id, sourceType: 'FOUNDER_CODE', sourceId: code.id },
    })
    await prisma.partnerAgreement.create({
      data: { partnerId: partner.id, version: '1.0', status: 'ACTIVE', terms: { commissionRatePercent: 12 } },
    })

    const txn = await makeSubPayment(biz.id, { status: 'PENDING' })
    jest.spyOn(InTouchService, 'getPaymentStatus').mockResolvedValueOnce({
      responsecode: '01', responsemsg: 'Successful', transactionid: 'GW-9', requesttransactionid: txn.transactionId,
    } as any)

    const res = await callVerify(txn.id, ownerId)
    expect(res.status).toBe(200)
    expect(res.json!.success).toBe(true)
    const after = await prisma.paymentTransaction.findUnique({ where: { id: txn.id } })
    expect(after!.status).toBe('SUCCESS')
    expect(after!.subscriptionId).toBeTruthy()
    subscriptionIds.push(after!.subscriptionId!)
    // D.2 accrual fired through the healed path
    const commission = await prisma.founderCommission.findFirst({ where: { paymentTransactionId: txn.id } })
    expect(commission).not.toBeNull()
  })

  it('provider pending keeps the transaction processing — no activation', async () => {
    const biz = await makeBusiness(ownerId)
    const txn = await makeSubPayment(biz.id, { status: 'PENDING' })
    jest.spyOn(InTouchService, 'getPaymentStatus').mockResolvedValueOnce({
      responsecode: '1000', responsemsg: 'Pending', requesttransactionid: txn.transactionId,
    } as any)
    const res = await callVerify(txn.id, ownerId)
    expect(res.json!.success).toBe(false)
    const after = await prisma.paymentTransaction.findUnique({ where: { id: txn.id } })
    expect(['PENDING', 'PROCESSING']).toContain(after!.status)
    expect(after!.subscriptionId).toBeNull()
  })

  it('provider failed transitions to FAILED — no activation', async () => {
    const biz = await makeBusiness(ownerId)
    const txn = await makeSubPayment(biz.id, { status: 'PENDING' })
    jest.spyOn(InTouchService, 'getPaymentStatus').mockResolvedValueOnce({
      responsecode: '500', responsemsg: 'Failed', requesttransactionid: txn.transactionId,
    } as any)
    const res = await callVerify(txn.id, ownerId)
    expect(res.json!.success).toBe(false)
    const after = await prisma.paymentTransaction.findUnique({ where: { id: txn.id } })
    expect(after!.status).toBe('FAILED')
    expect(after!.subscriptionId).toBeNull()
  })

  it('provider SUCCESS cannot resurrect a REFUNDED transaction', async () => {
    const biz = await makeBusiness(ownerId)
    const txn = await makeSubPayment(biz.id, { status: 'REFUNDED' })
    jest.spyOn(InTouchService, 'getPaymentStatus').mockResolvedValueOnce({
      responsecode: '01', responsemsg: 'Successful', transactionid: 'GW-8', requesttransactionid: txn.transactionId,
    } as any)
    const res = await callVerify(txn.id, ownerId)
    expect(res.json!.success).toBe(false)
    const after = await prisma.paymentTransaction.findUnique({ where: { id: txn.id } })
    expect(after!.status).toBe('REFUNDED')
    expect(after!.subscriptionId).toBeNull()
  })

  it('cross-tenant verify is rejected (user owns no matching business)', async () => {
    const biz = await makeBusiness(ownerId)
    const other = await makeUser()
    userIds.push(other.id)
    const txn = await makeSubPayment(biz.id)
    const res = await callVerify(txn.id, other.id)
    expect(res.status).toBe(403)
  })

  it('engine rejects a foreign businessId', async () => {
    const bizA = await makeBusiness(ownerId)
    const bizB = await makeBusiness(ownerId)
    const txn = await makeSubPayment(bizA.id)
    const res = await SubscriptionEngine.activateSubscription({
      businessId: bizB.id, planId, paymentTransactionId: txn.id, billingCycle: 'MONTHLY' as any,
    })
    expect(res.success).toBe(false)
    expect(await subCount(txn.id)).toBe(0)
  })
})

describe('Commission coupling', () => {
  it('insufficient payment produces no commission', async () => {
    const biz = await makeBusiness(ownerId)
    const partner = await prisma.founderPartner.create({
      data: { name: 'D4P2', email: `d4p2-${suffix}@ex.com`, phone: `+25079${Math.floor(Math.random() * 10000000)}`, status: 'ACTIVE' },
    })
    partnerIds.push(partner.id)
    const code = await prisma.founderCode.create({
      data: { code: `D4C2${suffix}`, partnerId: partner.id },
    })
    codeIds.push(code.id)
    await prisma.acquisitionAttribution.create({
      data: { businessId: biz.id, sourceType: 'FOUNDER_CODE', sourceId: code.id },
    })
    await prisma.partnerAgreement.create({
      data: { partnerId: partner.id, version: '1.0', status: 'ACTIVE', terms: { commissionRatePercent: 12 } },
    })

    const txn = await makeSubPayment(biz.id, { amountCents: 1000 })
    const res = await SubscriptionEngine.activateSubscription({
      businessId: biz.id, planId, paymentTransactionId: txn.id, billingCycle: 'MONTHLY' as any,
    })
    expect(res.success).toBe(false)
    const accrual = await CommissionAccrualService.accrueForPayment(txn.id)
    expect(accrual.accrued).toHaveLength(0)
    const rows = await prisma.founderCommission.count({ where: { paymentTransactionId: txn.id } })
    expect(rows).toBe(0)
  })
})
