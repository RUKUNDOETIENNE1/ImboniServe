/**
 * G2-D.3 — Refund + Commission Clawback Integration Tests
 *
 * Runs against the disposable rehearsal DB (TEST_DATABASE_URL — resolved by
 * tests/utils/setup.ts). No prisma mocks: the DB unique constraints and the
 * conditional UPDATE row-lock are the money-safety invariants under test.
 *
 * InTouchService.requestDeposit is spied (external provider only).
 */

import { prisma } from '@/lib/prisma'
import { RefundService } from '@/lib/services/refund.service'
import { InTouchService } from '@/lib/services/intouch.service'
import webhookHandler from '@/pages/api/webhooks/intouch'

jest.spyOn(InTouchService, 'requestDeposit').mockImplementation(async () => ({
  responsecode: '200',
  responsemsg: 'OK',
  transactionid: `GW-${Date.now()}`,
}) as any)

let suffix: string
let ownerId: string
let planId: string

const businessIds: string[] = []
const txnIds: string[] = []
const refundIds: string[] = []
const partnerIds: string[] = []
const codeIds: string[] = []
const marketerIds: string[] = []
const affiliateIds: string[] = []
const affiliateUserIds: string[] = []
const subscriptionIds: string[] = []

function makeUser() {
  return prisma.user.create({
    data: {
      name: 'D3 Test User',
      email: `d3-${Date.now()}-${Math.random().toString(36).slice(2)}@example.com`,
      phone: `+25078${Math.floor(Math.random() * 10000000)}`,
      password: 'test',
    },
  })
}

async function makeBusiness(ownerUserId: string) {
  const b = await prisma.business.create({
    data: {
      name: `D3 Biz ${suffix}`,
      phone: `+25078${Math.floor(Math.random() * 10000000)}`,
      ownerId: ownerUserId,
    },
  })
  businessIds.push(b.id)
  return b
}

async function makeSubscription(businessId: string) {
  const now = new Date()
  const s = await prisma.subscription.create({
    data: {
      businessId,
      planId,
      status: 'ACTIVE',
      amountCents: 10000,
      paymentMethod: 'MTN_MOBILE_MONEY',
      startDate: now,
      endDate: new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000),
      nextBillingDate: new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000),
    },
  })
  subscriptionIds.push(s.id)
  return s
}

async function makePayment(
  businessId: string,
  overrides: Partial<Parameters<typeof prisma.paymentTransaction.create>[0]['data']> = {},
) {
  const t = await prisma.paymentTransaction.create({
    data: {
      businessId,
      invoiceNumber: `D3-INV-${suffix}-${txnIds.length}`,
      transactionId: `D3_TXN_${suffix}_${txnIds.length}`,
      gateway: 'INTOUCH',
      paymentMethod: 'MTN_MOBILE_MONEY',
      amountCents: 118000,
      currency: 'RWF',
      vatAmountCents: 18000,
      exVatAmountCents: 100000,
      gatewayFeeEstimatedCents: 3540,
      netToBusinessCents: 114460,
      status: 'SUCCESS',
      payerPhone: '+250788001122',
      ...overrides,
    },
  })
  txnIds.push(t.id)
  return t
}

async function linkSubscription(txnId: string, subscriptionId: string) {
  await prisma.paymentTransaction.update({ where: { id: txnId }, data: { subscriptionId } })
}

async function makeFounderSetup(businessId: string, ratePercent = 12) {
  const partner = await prisma.founderPartner.create({
    data: {
      name: 'D3 Partner',
      email: `d3p-${suffix}-${partnerIds.length}@ex.com`,
      phone: `+25079${Math.floor(Math.random() * 10000000)}`,
      status: 'ACTIVE',
    },
  })
  partnerIds.push(partner.id)
  const code = await prisma.founderCode.create({
    data: { code: `D3CODE${suffix}${codeIds.length}`, partnerId: partner.id },
  })
  codeIds.push(code.id)
  await prisma.acquisitionAttribution.create({
    data: { businessId, sourceType: 'FOUNDER_CODE', sourceId: code.id },
  })
  await prisma.partnerAgreement.create({
    data: { partnerId: partner.id, version: '1.0', status: 'ACTIVE', terms: { commissionRatePercent: ratePercent } },
  })
  return partner
}

async function makeMarketerSetup(businessId: string, ratePercent = 8) {
  const marketer = await prisma.professionalMarketer.create({
    data: {
      name: 'D3 Marketer',
      email: `d3mk-${suffix}-${marketerIds.length}@ex.com`,
      phone: `+25077${Math.floor(Math.random() * 10000000)}`,
      referralCode: `MKT-D3-${suffix}-${marketerIds.length}`,
      status: 'ACTIVE',
      commissionRatePercent: ratePercent,
      signupBonusCents: 0,
      wallet: { create: {} },
    },
  })
  marketerIds.push(marketer.id)
  await prisma.acquisitionAttribution.create({
    data: { businessId, sourceType: 'PROFESSIONAL_MARKETER', sourceId: marketer.id },
  })
  return marketer
}

async function makeAffiliateSetup(businessId: string, ratePercent = 20) {
  const affiliateUser = await makeUser()
  affiliateUserIds.push(affiliateUser.id)
  const affiliate = await prisma.affiliate.create({
    data: {
      code: `AFF-D3-${suffix}-${affiliateIds.length}`,
      name: 'D3 Affiliate',
      commissionRatePercent: ratePercent,
      userId: affiliateUser.id,
    },
  })
  affiliateIds.push(affiliate.id)
  await prisma.business.update({ where: { id: businessId }, data: { referredByAffiliateId: affiliate.id } })
  return affiliate
}

/** Minimal req/res harness for the real webhook handler. */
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
  const req: any = { method: 'POST', headers: { authorization: `Basic ${auth}` }, body }
  await webhookHandler(req, res)
  return resState
}

beforeAll(async () => {
  suffix = `${Date.now()}`
  process.env.INTOUCH_WEBHOOK_USERNAME = 'd3-user'
  process.env.INTOUCH_WEBHOOK_PASSWORD = 'd3-pass'
  const owner = await makeUser()
  ownerId = owner.id
  const plan = await prisma.plan.create({
    data: { name: 'D3 Plan', code: `D3_PLAN_${suffix}`, priceCents: 10000, currency: 'RWF', features: {} },
  })
  planId = plan.id
})

afterAll(async () => {
  for (const rid of refundIds) {
    await prisma.commissionReversal.deleteMany({ where: { paymentRefundId: rid } }).catch(() => {})
    await prisma.paymentRefund.delete({ where: { id: rid } }).catch(() => {})
  }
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
  }
  for (const pid of partnerIds) {
    await prisma.partnerAgreement.deleteMany({ where: { partnerId: pid } }).catch(() => {})
    await prisma.founderCode.deleteMany({ where: { partnerId: pid } }).catch(() => {})
    await prisma.founderPartner.delete({ where: { id: pid } }).catch(() => {})
  }
  for (const mid of marketerIds) {
    await prisma.professionalMarketer.delete({ where: { id: mid } }).catch(() => {})
  }
  for (const aid of affiliateIds) {
    await prisma.affiliate.delete({ where: { id: aid } }).catch(() => {})
  }
  for (const bid of businessIds) {
    await prisma.business.delete({ where: { id: bid } }).catch(() => {})
  }
  await prisma.plan.delete({ where: { id: planId } }).catch(() => {})
  await prisma.user.delete({ where: { id: ownerId } }).catch(() => {})
  for (const uid of affiliateUserIds) {
    await prisma.user.delete({ where: { id: uid } }).catch(() => {})
  }
  await prisma.$disconnect()
})

// Track created refunds for cleanup
async function processAndTrack(input: Parameters<typeof RefundService.processRefund>[0]) {
  const r = await RefundService.processRefund(input)
  if ((r.kind === 'refunded' || r.kind === 'already_processed') && 'refundId' in r) refundIds.push(r.refundId)
  return r
}

describe('RefundService — eligibility gates', () => {
  it('rejects a refund on a FAILED transaction', async () => {
    const biz = await makeBusiness(ownerId)
    const txn = await makePayment(biz.id, { status: 'FAILED' })
    const res = await processAndTrack({ paymentTransactionId: txn.id })
    expect(res.kind).toBe('rejected')
    expect((res as any).reason).toBe('not_successful')
  })

  it('rejects a refund on a PENDING transaction', async () => {
    const biz = await makeBusiness(ownerId)
    const txn = await makePayment(biz.id, { status: 'PENDING' })
    const res = await processAndTrack({ paymentTransactionId: txn.id })
    expect(res.kind).toBe('rejected')
  })

  it('rejects a refund on a non-InTouch transaction', async () => {
    const biz = await makeBusiness(ownerId)
    const txn = await makePayment(biz.id, { gateway: 'PESAPAL' })
    const res = await processAndTrack({ paymentTransactionId: txn.id })
    expect(res.kind).toBe('rejected')
    expect((res as any).reason).toBe('gateway_not_supported')
  })
})

describe('RefundService — full refund', () => {
  it('marks the transaction REFUNDED and writes a reversal ledger entry', async () => {
    const biz = await makeBusiness(ownerId)
    const txn = await makePayment(biz.id)
    const res = await processAndTrack({ paymentTransactionId: txn.id, reason: 'test full' })
    expect(res.kind).toBe('refunded')
    expect((res as any).fullyRefunded).toBe(true)

    const after = await prisma.paymentTransaction.findUnique({ where: { id: txn.id } })
    expect(after!.status).toBe('REFUNDED')
    expect(after!.refundedAmountCents).toBe(118000)

    const fle = await prisma.financialLedgerEntry.findFirst({
      where: { paymentTransactionId: txn.id, eventType: 'PAYMENT_REFUNDED' },
    })
    expect(fle).not.toBeNull()
    expect(fle!.amountCents).toBe(118000)
  })

  it('does not revoke subscription entitlement', async () => {
    const biz = await makeBusiness(ownerId)
    const sub = await makeSubscription(biz.id)
    const txn = await makePayment(biz.id)
    await linkSubscription(txn.id, sub.id)
    await processAndTrack({ paymentTransactionId: txn.id })
    const after = await prisma.subscription.findUnique({ where: { id: sub.id } })
    expect(after!.status).toBe('ACTIVE')
  })
})

describe('RefundService — partial refunds', () => {
  it('keeps the transaction SUCCESS on a partial refund', async () => {
    const biz = await makeBusiness(ownerId)
    const txn = await makePayment(biz.id)
    const res = await processAndTrack({ paymentTransactionId: txn.id, amountCents: 25000 })
    expect(res.kind).toBe('refunded')
    expect((res as any).fullyRefunded).toBe(false)
    const after = await prisma.paymentTransaction.findUnique({ where: { id: txn.id } })
    expect(after!.status).toBe('SUCCESS')
    expect(after!.refundedAmountCents).toBe(25000)
    const fle = await prisma.financialLedgerEntry.findFirst({
      where: { paymentTransactionId: txn.id, eventType: 'PAYMENT_REFUNDED' },
    })
    expect(fle!.amountCents).toBe(25000)
  })

  it('accumulates partials to exactly the full amount, then rejects a fourth', async () => {
    const biz = await makeBusiness(ownerId)
    const txn = await makePayment(biz.id)
    await processAndTrack({ paymentTransactionId: txn.id, amountCents: 25000 })
    await processAndTrack({ paymentTransactionId: txn.id, amountCents: 20000 })
    const third = await processAndTrack({ paymentTransactionId: txn.id, amountCents: 73000 })
    expect(third.kind).toBe('refunded')
    const after = await prisma.paymentTransaction.findUnique({ where: { id: txn.id } })
    expect(after!.status).toBe('REFUNDED')
    const fourth = await processAndTrack({ paymentTransactionId: txn.id, amountCents: 1 })
    expect(fourth.kind).toBe('rejected')
  })

  it('rejects an over-refund', async () => {
    const biz = await makeBusiness(ownerId)
    const txn = await makePayment(biz.id)
    await processAndTrack({ paymentTransactionId: txn.id, amountCents: 100000 })
    const res = await processAndTrack({ paymentTransactionId: txn.id, amountCents: 50000 })
    expect(res.kind).toBe('rejected')
    expect((res as any).reason).toBe('over_refund')
  })
})

describe('RefundService — idempotency', () => {
  it('returns already_processed for a replayed refundReference', async () => {
    const biz = await makeBusiness(ownerId)
    const txn = await makePayment(biz.id)
    const ref = `REF-REPLAY-${suffix}-1`
    const first = await processAndTrack({ paymentTransactionId: txn.id, amountCents: 10000, refundReference: ref })
    expect(first.kind).toBe('refunded')
    const second = await processAndTrack({ paymentTransactionId: txn.id, amountCents: 10000, refundReference: ref })
    expect(second.kind).toBe('already_processed')
    const refunds = await prisma.paymentRefund.findMany({ where: { refundReference: ref } })
    expect(refunds).toHaveLength(1)
    const after = await prisma.paymentTransaction.findUnique({ where: { id: txn.id } })
    expect(after!.refundedAmountCents).toBe(10000) // claimed exactly once
  })

  it('allows only one of two concurrent full refunds', async () => {
    const biz = await makeBusiness(ownerId)
    const txn = await makePayment(biz.id)
    const [a, b] = await Promise.all([
      processAndTrack({ paymentTransactionId: txn.id }),
      processAndTrack({ paymentTransactionId: txn.id }),
    ])
    const results = [a.kind, b.kind]
    expect(results.filter((k) => k === 'refunded')).toHaveLength(1)
    const after = await prisma.paymentTransaction.findUnique({ where: { id: txn.id } })
    expect(after!.refundedAmountCents).toBe(118000)
    const fleCount = await prisma.financialLedgerEntry.count({
      where: { paymentTransactionId: txn.id, eventType: 'PAYMENT_REFUNDED' },
    })
    expect(fleCount).toBe(1)
  })

  it('blocks concurrent partial refunds that together exceed the original', async () => {
    const biz = await makeBusiness(ownerId)
    const txn = await makePayment(biz.id)
    const [a, b] = await Promise.all([
      processAndTrack({ paymentTransactionId: txn.id, amountCents: 80000 }),
      processAndTrack({ paymentTransactionId: txn.id, amountCents: 80000 }),
    ])
    const ok = [a, b].filter((r) => r.kind === 'refunded')
    expect(ok).toHaveLength(1)
    const after = await prisma.paymentTransaction.findUnique({ where: { id: txn.id } })
    expect(after!.refundedAmountCents).toBe(80000)
  })

  it('records the attempt as FAILED on provider failure and releases the claim', async () => {
    ;(InTouchService.requestDeposit as jest.Mock).mockResolvedValueOnce({
      responsecode: '500',
      responsemsg: 'provider down',
      transactionid: null,
    })
    const biz = await makeBusiness(ownerId)
    const txn = await makePayment(biz.id)
    const res = await processAndTrack({ paymentTransactionId: txn.id, amountCents: 50000 })
    expect(res.kind).toBe('rejected')
    expect((res as any).reason).toBe('provider_failed')
    const after = await prisma.paymentTransaction.findUnique({ where: { id: txn.id } })
    expect(after!.status).toBe('SUCCESS')
    expect(after!.refundedAmountCents).toBe(0) // claim released
    const refund = await prisma.paymentRefund.findFirst({
      where: { paymentTransactionId: txn.id },
    })
    refundIds.push(refund!.id)
    expect(refund!.status).toBe('FAILED')
    // retry under a new reference succeeds
    const retry = await processAndTrack({ paymentTransactionId: txn.id, amountCents: 50000 })
    expect(retry.kind).toBe('refunded')
  })
})

describe('RefundService — commission clawback', () => {
  it('full refund reverses the full founder commission; original row intact', async () => {
    const biz = await makeBusiness(ownerId)
    const partner = await makeFounderSetup(biz.id, 12)
    const sub = await makeSubscription(biz.id)
    const txn = await makePayment(biz.id)
    await linkSubscription(txn.id, sub.id)
    const { CommissionAccrualService } = await import('@/lib/services/commission-accrual.service')
    await CommissionAccrualService.accrueForPayment(txn.id)

    await processAndTrack({ paymentTransactionId: txn.id })
    const commission = await prisma.founderCommission.findFirst({ where: { paymentTransactionId: txn.id } })
    expect(commission!.amountCents).toBe(12000) // historical row untouched
    expect(commission!.ratePercent).toBe(12)
    const reversal = await prisma.commissionReversal.findFirst({
      where: { paymentTransactionId: txn.id, sourceType: 'FOUNDER' },
    })
    expect(reversal!.amountCents).toBe(12000)
    expect(reversal!.beneficiaryId).toBe(partner.id)
  })

  it('proportional EX-VAT clawback across multiple partial refunds', async () => {
    const biz = await makeBusiness(ownerId)
    await makeFounderSetup(biz.id, 12)
    const sub = await makeSubscription(biz.id)
    const txn = await makePayment(biz.id)
    await linkSubscription(txn.id, sub.id)
    const { CommissionAccrualService } = await import('@/lib/services/commission-accrual.service')
    await CommissionAccrualService.accrueForPayment(txn.id)

    // amountCents=118000 gross; commission 12000 on 100000 ex-VAT.
    await processAndTrack({ paymentTransactionId: txn.id, amountCents: 29500 }) // 25%
    await processAndTrack({ paymentTransactionId: txn.id, amountCents: 23600 }) // 20%
    await processAndTrack({ paymentTransactionId: txn.id, amountCents: 64900 }) // 55%

    const reversals = await prisma.commissionReversal.findMany({
      where: { paymentTransactionId: txn.id, sourceType: 'FOUNDER' },
    })
    const total = reversals.reduce((s, r) => s + r.amountCents, 0)
    expect(reversals).toHaveLength(3)
    expect(total).toBe(12000) // exactly the original, never more
  })

  it('marketer reversal decrements the unpaid pending wallet bucket', async () => {
    const biz = await makeBusiness(ownerId)
    const marketer = await makeMarketerSetup(biz.id, 8)
    const sub = await makeSubscription(biz.id)
    const txn = await makePayment(biz.id)
    await linkSubscription(txn.id, sub.id)
    const { CommissionAccrualService } = await import('@/lib/services/commission-accrual.service')
    await CommissionAccrualService.accrueForPayment(txn.id)

    const walletBefore = await prisma.marketerWallet.findUnique({ where: { marketerId: marketer.id } })
    expect(walletBefore!.pendingBalance).toBe(8000)

    await processAndTrack({ paymentTransactionId: txn.id, amountCents: 59000 }) // 50%

    const walletAfter = await prisma.marketerWallet.findUnique({ where: { marketerId: marketer.id } })
    expect(walletAfter!.pendingBalance).toBe(4000)
    const reversal = await prisma.commissionReversal.findFirst({
      where: { paymentTransactionId: txn.id, sourceType: 'MARKETER' },
    })
    expect(reversal!.amountCents).toBe(4000)
  })

  it('PAID marketer commission reversal nets availableBalance negative-forward', async () => {
    const biz = await makeBusiness(ownerId)
    const marketer = await makeMarketerSetup(biz.id, 8)
    const sub = await makeSubscription(biz.id)
    const txn = await makePayment(biz.id)
    await linkSubscription(txn.id, sub.id)
    const { CommissionAccrualService } = await import('@/lib/services/commission-accrual.service')
    await CommissionAccrualService.accrueForPayment(txn.id)

    // simulate PAID + wallet moved to available
    await prisma.marketerCommission.updateMany({
      where: { paymentTransactionId: txn.id },
      data: { status: 'PAID' },
    })
    await prisma.marketerWallet.update({
      where: { marketerId: marketer.id },
      data: { pendingBalance: 0, availableBalance: 8000 },
    })

    await processAndTrack({ paymentTransactionId: txn.id, amountCents: 59000 }) // 50%
    const walletAfter = await prisma.marketerWallet.findUnique({ where: { marketerId: marketer.id } })
    expect(walletAfter!.availableBalance).toBe(4000)
  })

  it('affiliate commission reverses proportionally and links via paymentTransactionId', async () => {
    const biz = await makeBusiness(ownerId)
    await makeAffiliateSetup(biz.id, 20)
    const sub = await makeSubscription(biz.id)
    const txn = await makePayment(biz.id)
    await linkSubscription(txn.id, sub.id)
    const { CommissionAccrualService } = await import('@/lib/services/commission-accrual.service')
    await CommissionAccrualService.accrueForPayment(txn.id)

    await processAndTrack({ paymentTransactionId: txn.id, amountCents: 59000 }) // 50% → 10000
    const reversal = await prisma.commissionReversal.findFirst({
      where: { paymentTransactionId: txn.id, sourceType: 'AFFILIATE' },
    })
    expect(reversal!.amountCents).toBe(10000)
    const original = await prisma.affiliateCommissionNew.findFirst({ where: { paymentTransactionId: txn.id } })
    expect(original!.commissionAmountCents).toBe(20000) // untouched
  })

  it('refund on a payment with no attribution creates zero reversals', async () => {
    const biz = await makeBusiness(ownerId)
    const txn = await makePayment(biz.id)
    const res = await processAndTrack({ paymentTransactionId: txn.id, amountCents: 118000 })
    expect(res.kind).toBe('refunded')
    expect((res as any).reversalsCreated).toBe(0)
  })

  it('does not reverse another tenant\'s commissions', async () => {
    const bizA = await makeBusiness(ownerId)
    const bizB = await makeBusiness(ownerId)
    await makeFounderSetup(bizA.id, 12)
    await makeFounderSetup(bizB.id, 12)
    const subA = await makeSubscription(bizA.id)
    const subB = await makeSubscription(bizB.id)
    const txnA = await makePayment(bizA.id)
    const txnB = await makePayment(bizB.id)
    await linkSubscription(txnA.id, subA.id)
    await linkSubscription(txnB.id, subB.id)
    const { CommissionAccrualService } = await import('@/lib/services/commission-accrual.service')
    await CommissionAccrualService.accrueForPayment(txnA.id)
    await CommissionAccrualService.accrueForPayment(txnB.id)

    await processAndTrack({ paymentTransactionId: txnA.id })
    const reversalsA = await prisma.commissionReversal.findMany({ where: { businessId: bizA.id } })
    const reversalsB = await prisma.commissionReversal.findMany({ where: { businessId: bizB.id } })
    expect(reversalsA).toHaveLength(1)
    expect(reversalsB).toHaveLength(0)
  })
})

describe('Webhook — delayed/stale status protection', () => {
  it('ignores a SUCCESS webhook arriving after a full refund', async () => {
    const biz = await makeBusiness(ownerId)
    const sub = await makeSubscription(biz.id)
    const txn = await makePayment(biz.id, { webhookVerified: true })
    await linkSubscription(txn.id, sub.id)
    await processAndTrack({ paymentTransactionId: txn.id }) // → REFUNDED

    const res = await callWebhook({
      status: 'successful',
      transactionid: txn.transactionId,
      requesttransactionid: txn.transactionId,
    })
    expect(res.status).toBe(200)
    const after = await prisma.paymentTransaction.findUnique({ where: { id: txn.id } })
    expect(after!.status).toBe('REFUNDED')
  })

  it('processes a provider REFUNDED notification through the canonical service', async () => {
    const biz = await makeBusiness(ownerId)
    await makeFounderSetup(biz.id, 12)
    const sub = await makeSubscription(biz.id)
    const txn = await makePayment(biz.id, { webhookVerified: true })
    await linkSubscription(txn.id, sub.id)
    const { CommissionAccrualService } = await import('@/lib/services/commission-accrual.service')
    await CommissionAccrualService.accrueForPayment(txn.id)

    const spy = InTouchService.requestDeposit as jest.Mock
    const callsBefore = spy.mock.calls.length

    const res = await callWebhook({
      status: 'refunded',
      transactionid: 'GATEWAY-REF-1',
      requesttransactionid: txn.transactionId,
      refundtransactionid: `GR-${suffix}-1`,
    })
    expect(res.status).toBe(200)
    expect(spy.mock.calls.length).toBe(callsBefore) // provider not called again

    const after = await prisma.paymentTransaction.findUnique({ where: { id: txn.id } })
    expect(after!.status).toBe('REFUNDED')
    const refund = await prisma.paymentRefund.findFirst({ where: { paymentTransactionId: txn.id } })
    refundIds.push(refund!.id)
    expect(refund!.status).toBe('SUCCEEDED')
    const reversal = await prisma.commissionReversal.findFirst({
      where: { paymentTransactionId: txn.id, sourceType: 'FOUNDER' },
    })
    expect(reversal!.amountCents).toBe(12000)
  })
})
