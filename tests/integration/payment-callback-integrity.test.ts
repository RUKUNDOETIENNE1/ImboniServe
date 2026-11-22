/**
 * R6.1/R6.2/R6.3 — Payment callback & subscription integrity tests.
 *
 * Real rehearsal DB (TEST_DATABASE_URL via db-guard). Provider boundaries
 * are spied (InTouchService.getPaymentStatus, IremboPayService
 * verifyWebhookSignature/getInvoiceStatus) — everything else is genuine
 * Postgres, including the partial unique index and CAS guards.
 */

import { Readable } from 'stream'
import { prisma } from '@/lib/prisma'
import { SubscriptionEngine } from '@/lib/payments/subscription.engine'
import { InTouchService } from '@/lib/services/intouch.service'
import { IremboPayService } from '@/lib/services/irembopay.service'
import mtnCallbackHandler from '@/pages/api/payments/mtn-momo/callback'
import iremboWebhookHandler from '@/pages/api/payments/irembo/webhook'

let suffix: string
let ownerId: string
let planId: string
const businessIds: string[] = []
const userIds: string[] = []

const PLAN_PRICE = 100000
const dayMs = 24 * 60 * 60 * 1000
const daysFromNow = (d: number) => new Date(Date.now() + d * dayMs)

const makeRes = () => {
  const state: { status?: number; json?: any } = {}
  const res: any = {
    status(code: number) { state.status = code; return this },
    json(payload: any) { state.json = payload; return this },
  }
  return { res, state }
}

function makeUser() {
  return prisma.user.create({
    data: {
      name: 'R6 Test User',
      email: `r6-${Date.now()}-${Math.random().toString(36).slice(2)}@example.com`,
      phone: `+25078${Math.floor(Math.random() * 10000000)}`,
      password: 'test',
    },
  })
}

async function makeBusiness() {
  const b = await prisma.business.create({
    data: { name: `R6 Biz ${suffix}`, phone: `+25078${Math.floor(Math.random() * 10000000)}`, ownerId },
  })
  businessIds.push(b.id)
  return b
}

async function makeSubscription(businessId: string, overrides: Record<string, any> = {}) {
  return prisma.subscription.create({
    data: {
      businessId, planId, status: 'ACTIVE', amountCents: PLAN_PRICE, currency: 'RWF',
      paymentMethod: 'WEB', startDate: daysFromNow(-15), endDate: daysFromNow(15),
      nextBillingDate: daysFromNow(15), isAutoRenew: true, ...overrides,
    },
  })
}

/** INTOUCH-style payment: subscriptionId NULL until engine claims it. */
async function makeIntouchPayment(businessId: string, overrides: Record<string, any> = {}) {
  return prisma.paymentTransaction.create({
    data: {
      businessId,
      invoiceNumber: `R6-INV-${suffix}-${Math.random().toString(36).slice(2, 8)}`,
      transactionId: `R6_TXN_${suffix}_${Math.random().toString(36).slice(2, 8)}`,
      referenceId: `R6-REF-${suffix}-${Math.random().toString(36).slice(2, 8)}`,
      gateway: 'INTOUCH', paymentMethod: 'MTN_MOBILE_MONEY',
      amountCents: PLAN_PRICE, currency: 'RWF', vatAmountCents: 0,
      exVatAmountCents: PLAN_PRICE, gatewayFeeEstimatedCents: 0, netToBusinessCents: PLAN_PRICE,
      status: 'SUCCESS', rawRequest: { planId, billingCycle: 'MONTHLY' },
      ...overrides,
    },
  })
}

/** IREMBO-style payment: subscriptionId pre-linked at invoice creation. */
async function makeIremboPayment(businessId: string, subscriptionId: string, overrides: Record<string, any> = {}) {
  return prisma.paymentTransaction.create({
    data: {
      businessId, subscriptionId,
      invoiceNumber: `R6-IRE-${suffix}-${Math.random().toString(36).slice(2, 8)}`,
      transactionId: `R6_ITXN_${suffix}_${Math.random().toString(36).slice(2, 8)}`,
      gateway: 'IREMBO_PAY', paymentMethod: 'WEB',
      amountCents: PLAN_PRICE, currency: 'RWF', vatAmountCents: 0,
      exVatAmountCents: PLAN_PRICE, gatewayFeeEstimatedCents: 0, netToBusinessCents: PLAN_PRICE,
      status: 'PENDING', rawRequest: {},
      ...overrides,
    },
  })
}

async function callMtnCallback(referenceId: string) {
  const { res, state } = makeRes()
  await mtnCallbackHandler({ method: 'POST', body: { referenceId } } as any, res)
  return state
}

async function callIremboWebhook(payload: any, opts: { validSig?: boolean } = {}) {
  const bodyString = JSON.stringify(payload)
  const req: any = Readable.from([Buffer.from(bodyString)])
  req.method = 'POST'
  req.headers = { 'irembopay-signature': opts.validSig === false ? 't=1,v1=bad,s=bad' : 't=1,v1=ok,s=ok' }
  const { res, state } = makeRes()
  await iremboWebhookHandler(req, res)
  return state
}

const countBilling = (txId: string, eventType: string) =>
  prisma.billingEvent.count({ where: { paymentTransactionId: txId, eventType: eventType as any } })

beforeAll(async () => {
  suffix = `${Date.now()}`
  const owner = await makeUser()
  ownerId = owner.id
  userIds.push(ownerId)
  const plan = await prisma.plan.create({
    data: { name: 'R6 Plan', code: `R6_PLAN_${suffix}`, priceCents: PLAN_PRICE, currency: 'RWF', features: {} },
  })
  planId = plan.id
})

afterAll(async () => {
  jest.restoreAllMocks()
  for (const bid of businessIds) {
    await prisma.billingEvent.deleteMany({ where: { businessId: bid } }).catch(() => {})
    await prisma.activityLog.deleteMany({ where: { businessId: bid } }).catch(() => {})
    await prisma.paymentTransaction.deleteMany({ where: { businessId: bid } }).catch(() => {})
    await prisma.subscription.deleteMany({ where: { businessId: bid } }).catch(() => {})
    await prisma.business.delete({ where: { id: bid } }).catch(() => {})
  }
  for (const uid of userIds) await prisma.user.delete({ where: { id: uid } }).catch(() => {})
  await prisma.plan.delete({ where: { id: planId } }).catch(() => {})
  await prisma.$disconnect()
})

describe('R6.1 — MTN MoMo callback', () => {
  it('valid SUCCESS callback marks tx SUCCESS once, never touches subscription', async () => {
    const biz = await makeBusiness()
    const sub = await makeSubscription(biz.id)
    const extendedEnd = daysFromNow(45)
    await prisma.subscription.update({ where: { id: sub.id }, data: { endDate: extendedEnd, nextBillingDate: extendedEnd } })
    const txn = await makeIntouchPayment(biz.id, { subscriptionId: sub.id, status: 'PROCESSING' })

    jest.spyOn(InTouchService, 'getPaymentStatus').mockResolvedValue({ responsecode: '01', transactionid: 'x' } as any)
    const r1 = await callMtnCallback(txn.referenceId!)
    expect(r1.status).toBe(200)
    expect((await prisma.paymentTransaction.findUnique({ where: { id: txn.id } }))!.status).toBe('SUCCESS')

    // Replay twice — no regression, no duplicate events, NO subscription write.
    await callMtnCallback(txn.referenceId!)
    await callMtnCallback(txn.referenceId!)
    const finalSub = await prisma.subscription.findUnique({ where: { id: sub.id } })
    expect(finalSub!.endDate.getTime()).toBe(extendedEnd.getTime()) // NOT reset to +30d
    expect(finalSub!.status).toBe('ACTIVE')
    expect(await countBilling(txn.id, 'PAYMENT_SUCCESS')).toBe(1)
  })

  it('non-SUCCESS provider status does not mark payment paid', async () => {
    const biz = await makeBusiness()
    const txn = await makeIntouchPayment(biz.id, { status: 'PROCESSING' })
    jest.spyOn(InTouchService, 'getPaymentStatus').mockResolvedValue({ responsecode: '500', transactionid: 'x' } as any)
    await callMtnCallback(txn.referenceId!)
    const after = await prisma.paymentTransaction.findUnique({ where: { id: txn.id } })
    expect(after!.status).not.toBe('SUCCESS')
    expect(await countBilling(txn.id, 'PAYMENT_SUCCESS')).toBe(0)
  })

  it('non-success PROCESSING transition records PAYMENT_PROCESSING billing event', async () => {
    const biz = await makeBusiness()
    const txn = await makeIntouchPayment(biz.id, { status: 'PENDING' })
    // responsecode '1000' → InTouchService.isPending → TransactionStatus.PROCESSING
    jest.spyOn(InTouchService, 'getPaymentStatus').mockResolvedValue({ responsecode: '1000', transactionid: 'x' } as any)
    const r = await callMtnCallback(txn.referenceId!)
    expect(r.status).toBe(200)
    const after = await prisma.paymentTransaction.findUnique({ where: { id: txn.id } })
    expect(after!.status).toBe('PROCESSING')
    expect(await countBilling(txn.id, 'PAYMENT_PROCESSING')).toBe(1)
    expect(await countBilling(txn.id, 'PAYMENT_FAILED')).toBe(0)
    expect(await countBilling(txn.id, 'PAYMENT_SUCCESS')).toBe(0)
  })

  it('non-success FAILED transition still records PAYMENT_FAILED billing event', async () => {
    const biz = await makeBusiness()
    const txn = await makeIntouchPayment(biz.id, { status: 'PENDING' })
    jest.spyOn(InTouchService, 'getPaymentStatus').mockResolvedValue({ responsecode: '500', transactionid: 'x' } as any)
    const r = await callMtnCallback(txn.referenceId!)
    expect(r.status).toBe(200)
    const after = await prisma.paymentTransaction.findUnique({ where: { id: txn.id } })
    expect(after!.status).toBe('FAILED')
    expect(await countBilling(txn.id, 'PAYMENT_FAILED')).toBe(1)
    expect(await countBilling(txn.id, 'PAYMENT_PROCESSING')).toBe(0)
  })
})

describe('R6.1 — IremboPay webhook', () => {
  const iremboPayload = (invoiceNumber: string, amount = PLAN_PRICE / 100) => ({
    data: { invoiceNumber, paymentStatus: 'PAID', paidAt: new Date().toISOString(), paymentMethod: 'MTN_MOMO', paymentReference: 'ref' },
    _amount: amount,
  })

  beforeEach(() => {
    jest.spyOn(IremboPayService, 'verifyWebhookSignature').mockReturnValue(true)
  })

  it('valid signed PAID webhook extends subscription via engine (monthly-derived)', async () => {
    const biz = await makeBusiness()
    const sub = await makeSubscription(biz.id, { endDate: daysFromNow(10), nextBillingDate: daysFromNow(10) })
    const txn = await makeIremboPayment(biz.id, sub.id)
    jest.spyOn(IremboPayService, 'getInvoiceStatus').mockResolvedValue({ invoiceNumber: txn.invoiceNumber, paymentStatus: 'PAID', amount: PLAN_PRICE / 100, currency: 'RWF' } as any)

    const r = await callIremboWebhook(iremboPayload(txn.invoiceNumber))
    expect(r.status).toBe(200)
    const final = await prisma.subscription.findUnique({ where: { id: sub.id } })
    // Monthly extension from max(endDate, now): ~+40d, NOT flat +30d-from-now (~+30d)
    expect(final!.endDate.getTime()).toBeGreaterThan(daysFromNow(35).getTime())
    expect(final!.paymentReference).toBe(txn.transactionId)
    expect(await countBilling(txn.id, 'SUBSCRIPTION_RENEWED')).toBe(1)
  })

  it('invalid signature → 401, nothing changes', async () => {
    jest.spyOn(IremboPayService, 'verifyWebhookSignature').mockReturnValue(false)
    const biz = await makeBusiness()
    const sub = await makeSubscription(biz.id)
    const txn = await makeIremboPayment(biz.id, sub.id)
    const r = await callIremboWebhook(iremboPayload(txn.invoiceNumber), { validSig: false })
    expect(r.status).toBe(401)
    expect((await prisma.paymentTransaction.findUnique({ where: { id: txn.id } }))!.status).toBe('PENDING')
    expect((await prisma.subscription.findUnique({ where: { id: sub.id } }))!.endDate.getTime()).toBe(sub.endDate.getTime())
  })

  it('replayed webhook does not double-extend', async () => {
    const biz = await makeBusiness()
    const sub = await makeSubscription(biz.id, { endDate: daysFromNow(10), nextBillingDate: daysFromNow(10) })
    const txn = await makeIremboPayment(biz.id, sub.id)
    jest.spyOn(IremboPayService, 'getInvoiceStatus').mockResolvedValue({ invoiceNumber: txn.invoiceNumber, paymentStatus: 'PAID', amount: PLAN_PRICE / 100, currency: 'RWF' } as any)

    await callIremboWebhook(iremboPayload(txn.invoiceNumber))
    const after1 = await prisma.subscription.findUnique({ where: { id: sub.id } })
    await callIremboWebhook(iremboPayload(txn.invoiceNumber))
    await callIremboWebhook(iremboPayload(txn.invoiceNumber))
    const after2 = await prisma.subscription.findUnique({ where: { id: sub.id } })
    expect(after2!.endDate.getTime()).toBe(after1!.endDate.getTime())
    expect(await countBilling(txn.id, 'SUBSCRIPTION_RENEWED')).toBe(1)
  })

  it('amount mismatch → 422, no state change', async () => {
    const biz = await makeBusiness()
    const sub = await makeSubscription(biz.id)
    const txn = await makeIremboPayment(biz.id, sub.id)
    jest.spyOn(IremboPayService, 'getInvoiceStatus').mockResolvedValue({ invoiceNumber: txn.invoiceNumber, paymentStatus: 'PAID', amount: 1, currency: 'RWF' } as any)
    const r = await callIremboWebhook(iremboPayload(txn.invoiceNumber))
    expect(r.status).toBe(422)
    expect((await prisma.paymentTransaction.findUnique({ where: { id: txn.id } }))!.status).toBe('PENDING')
  })

  it('SUSPENDED subscription is not resurrected by payment', async () => {
    const biz = await makeBusiness()
    const sub = await makeSubscription(biz.id, { status: 'SUSPENDED' })
    const txn = await makeIremboPayment(biz.id, sub.id)
    jest.spyOn(IremboPayService, 'getInvoiceStatus').mockResolvedValue({ invoiceNumber: txn.invoiceNumber, paymentStatus: 'PAID', amount: PLAN_PRICE / 100, currency: 'RWF' } as any)
    const r = await callIremboWebhook(iremboPayload(txn.invoiceNumber))
    expect(r.status).toBe(200) // permanent rejection acked
    expect((await prisma.subscription.findUnique({ where: { id: sub.id } }))!.status).toBe('SUSPENDED')
  })

  it('cross-tenant linked subscription is rejected', async () => {
    const bizA = await makeBusiness()
    const bizB = await makeBusiness()
    const subA = await makeSubscription(bizA.id)
    // Payment on bizB but linked to bizA's subscription — tenant violation.
    const txn = await prisma.paymentTransaction.create({
      data: {
        businessId: bizB.id, subscriptionId: subA.id,
        invoiceNumber: `R6-X-${suffix}`, transactionId: `R6_XT_${suffix}`,
        gateway: 'IREMBO_PAY', paymentMethod: 'WEB', amountCents: PLAN_PRICE, currency: 'RWF',
        vatAmountCents: 0, exVatAmountCents: PLAN_PRICE, gatewayFeeEstimatedCents: 0,
        netToBusinessCents: PLAN_PRICE, status: 'PENDING', rawRequest: {},
      },
    })
    jest.spyOn(IremboPayService, 'getInvoiceStatus').mockResolvedValue({ invoiceNumber: txn.invoiceNumber, paymentStatus: 'PAID', amount: PLAN_PRICE / 100, currency: 'RWF' } as any)
    const r = await callIremboWebhook(iremboPayload(txn.invoiceNumber))
    expect(r.status).toBe(200) // permanent rejection acked
    expect((await prisma.subscription.findUnique({ where: { id: subA.id } }))!.status).toBe('ACTIVE')
    expect((await prisma.subscription.findUnique({ where: { id: subA.id } }))!.paymentReference).not.toBe(txn.transactionId)
  })

  it('concurrent webhooks for the same payment extend exactly once', async () => {
    const biz = await makeBusiness()
    const sub = await makeSubscription(biz.id, { endDate: daysFromNow(10), nextBillingDate: daysFromNow(10) })
    const txn = await makeIremboPayment(biz.id, sub.id)
    jest.spyOn(IremboPayService, 'getInvoiceStatus').mockResolvedValue({ invoiceNumber: txn.invoiceNumber, paymentStatus: 'PAID', amount: PLAN_PRICE / 100, currency: 'RWF' } as any)
    await Promise.all([
      callIremboWebhook(iremboPayload(txn.invoiceNumber)),
      callIremboWebhook(iremboPayload(txn.invoiceNumber)),
    ])
    expect(await countBilling(txn.id, 'SUBSCRIPTION_RENEWED')).toBe(1)
  })
})

describe('R6.2/R6.3 — engine guards', () => {
  it('REFUNDED payment cannot activate a subscription', async () => {
    const biz = await makeBusiness()
    const txn = await makeIntouchPayment(biz.id, { status: 'REFUNDED' })
    const res = await SubscriptionEngine.activateSubscription({
      businessId: biz.id, planId, paymentTransactionId: txn.id, billingCycle: 'MONTHLY' as any,
    })
    expect(res.success).toBe(false)
    expect(res.error).toBe('payment_refunded')
    expect(await prisma.subscription.count({ where: { businessId: biz.id } })).toBe(0)
  })

  it('simultaneous first activations produce exactly one subscription row', async () => {
    const biz = await makeBusiness()
    const [txnA, txnB] = await Promise.all([makeIntouchPayment(biz.id), makeIntouchPayment(biz.id)])
    const [resA, resB] = await Promise.all([
      SubscriptionEngine.activateSubscription({ businessId: biz.id, planId, paymentTransactionId: txnA.id, billingCycle: 'MONTHLY' as any }),
      SubscriptionEngine.activateSubscription({ businessId: biz.id, planId, paymentTransactionId: txnB.id, billingCycle: 'MONTHLY' as any }),
    ])
    // One creates, the other hits the unique index → retries → extends the
    // winner's row. Both payments honoured, exactly one subscription.
    expect(resA.success).toBe(true)
    expect(resB.success).toBe(true)
    expect(await prisma.subscription.count({ where: { businessId: biz.id } })).toBe(1)
    const subs = await prisma.subscription.findMany({ where: { businessId: biz.id } })
    expect(subs[0].status).toBe('ACTIVE')
    // Second payment extended the first's period.
    expect(subs[0].endDate.getTime()).toBeGreaterThan(daysFromNow(40).getTime())
  })

  it('billing-cycle duration derives from paid cycle, not flat 30 days', async () => {
    const biz = await makeBusiness()
    const sub = await makeSubscription(biz.id, { endDate: daysFromNow(5), nextBillingDate: daysFromNow(5) })
    const txn = await makeIremboPayment(biz.id, sub.id, { amountCents: PLAN_PRICE * 3, status: 'SUCCESS' })
    const res = await SubscriptionEngine.extendLinkedSubscriptionPayment({
      paymentTransactionId: txn.id, billingCycle: 'QUARTERLY' as any,
    })
    expect(res.success).toBe(true)
    const final = await prisma.subscription.findUnique({ where: { id: sub.id } })
    // Quarterly from base ≈ +5d → ~+3 months out.
    expect(final!.endDate.getTime()).toBeGreaterThan(daysFromNow(80).getTime())
  })
})
