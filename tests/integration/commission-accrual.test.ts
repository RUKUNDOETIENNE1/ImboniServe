/**
 * G2-D.2 — InTouch Commission Accrual Integration Tests
 *
 * Runs against the disposable rehearsal DB (TEST_DATABASE_URL —
 * resolved by tests/utils/setup.ts).
 * No prisma mocks: the real DB unique constraints are the thing under
 * test, so real Prisma P2002 behavior is exercised.
 */

import { prisma } from '@/lib/prisma'
import { CommissionAccrualService } from '@/lib/services/commission-accrual.service'

let suffix: string
let ownerId: string
let otherUserId: string
let planId: string

const businessIds: string[] = []
const txnIds: string[] = []
const partnerIds: string[] = []
const codeIds: string[] = []
const marketerIds: string[] = []
const affiliateIds: string[] = []
const subscriptionIds: string[] = []

function makeUser() {
  return prisma.user.create({
    data: {
      name: 'D2 Test User',
      email: `d2-${Date.now()}-${Math.random().toString(36).slice(2)}@example.com`,
      phone: `+25078${Math.floor(Math.random() * 10000000)}`,
      password: 'test',
    },
  })
}

async function makeBusiness(ownerUserId: string) {
  const b = await prisma.business.create({
    data: {
      name: `D2 Biz ${suffix}`,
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
      invoiceNumber: `D2-INV-${suffix}-${txnIds.length}`,
      transactionId: `D2_TXN_${suffix}_${txnIds.length}`,
      gateway: 'INTOUCH',
      paymentMethod: 'MTN_MOBILE_MONEY',
      amountCents: 118000,
      currency: 'RWF',
      vatAmountCents: 18000,
      exVatAmountCents: 100000,
      gatewayFeeEstimatedCents: 3540, // provider ~3% estimate — must NOT enter base
      netToBusinessCents: 114460,
      status: 'SUCCESS',
      ...overrides,
    },
  })
  txnIds.push(t.id)
  return t
}

async function linkSubscription(txnId: string, subscriptionId: string) {
  await prisma.paymentTransaction.update({
    where: { id: txnId },
    data: { subscriptionId },
  })
}

async function makeFounderSetup(businessId: string, ratePercent = 12) {
  const partner = await prisma.founderPartner.create({
    data: {
      name: 'D2 Partner',
      email: `partner-${suffix}-${partnerIds.length}@ex.com`,
      phone: `+25079${Math.floor(Math.random() * 10000000)}`,
      status: 'ACTIVE',
    },
  })
  partnerIds.push(partner.id)
  const code = await prisma.founderCode.create({
    data: { code: `D2CODE${suffix}${codeIds.length}`, partnerId: partner.id },
  })
  codeIds.push(code.id)
  await prisma.acquisitionAttribution.create({
    data: { businessId, sourceType: 'FOUNDER_CODE', sourceId: code.id },
  })
  if (ratePercent !== null) {
    await prisma.partnerAgreement.create({
      data: {
        partnerId: partner.id,
        version: '1.0',
        status: 'ACTIVE',
        terms: { commissionRatePercent: ratePercent },
      },
    })
  }
  return partner
}

async function makeMarketerSetup(businessId: string, ratePercent = 8) {
  const marketer = await prisma.professionalMarketer.create({
    data: {
      name: 'D2 Marketer',
      email: `mk-${suffix}-${marketerIds.length}@ex.com`,
      phone: `+25077${Math.floor(Math.random() * 10000000)}`,
      referralCode: `MKT-D2-${suffix}-${marketerIds.length}`,
      status: 'ACTIVE',
      commissionRatePercent: ratePercent,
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
  const affiliateUser = await makeUser() // affiliateId FK targets User; userId is @unique
  const affiliate = await prisma.affiliate.create({
    data: {
      code: `AFF-D2-${suffix}-${affiliateIds.length}`,
      name: 'D2 Affiliate',
      commissionRatePercent: ratePercent,
      userId: affiliateUser.id,
    },
  })
  affiliateIds.push(affiliate.id)
  await prisma.business.update({
    where: { id: businessId },
    data: { referredByAffiliateId: affiliate.id },
  })
  return affiliate
}

beforeAll(async () => {
  suffix = `${Date.now()}`
  const owner = await makeUser()
  const other = await makeUser()
  ownerId = owner.id
  otherUserId = other.id
  const plan = await prisma.plan.create({
    data: {
      name: 'D2 Plan',
      code: `D2_PLAN_${suffix}`,
      priceCents: 10000,
      currency: 'RWF',
      features: {},
    },
  })
  planId = plan.id
})

afterAll(async () => {
  for (const bid of businessIds) {
    await prisma.founderCommission.deleteMany({ where: { businessId: bid } }).catch(() => {})
    await prisma.marketerCommission.deleteMany({ where: { businessId: bid } }).catch(() => {})
    await prisma.affiliateCommissionNew.deleteMany({ where: { businessId: bid } }).catch(() => {})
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
  await prisma.user.delete({ where: { id: otherUserId } }).catch(() => {})
  await prisma.$disconnect()
})

describe('CommissionAccrualService — eligibility gates', () => {
  it('accrues nothing for a failed payment', async () => {
    const biz = await makeBusiness(ownerId)
    await makeFounderSetup(biz.id)
    const txn = await makePayment(biz.id, { status: 'FAILED' })
    const res = await CommissionAccrualService.accrueForPayment(txn.id)
    expect(res.eligible).toBe(false)
    expect(await prisma.founderCommission.count({ where: { businessId: biz.id } })).toBe(0)
  })

  it('accrues nothing for a pending payment', async () => {
    const biz = await makeBusiness(ownerId)
    await makeFounderSetup(biz.id)
    const txn = await makePayment(biz.id, { status: 'PENDING' })
    const res = await CommissionAccrualService.accrueForPayment(txn.id)
    expect(res.eligible).toBe(false)
  })

  it('accrues nothing for a cancelled payment', async () => {
    const biz = await makeBusiness(ownerId)
    await makeFounderSetup(biz.id)
    const txn = await makePayment(biz.id, { status: 'CANCELLED' })
    const res = await CommissionAccrualService.accrueForPayment(txn.id)
    expect(res.eligible).toBe(false)
  })

  it('accrues nothing for SUCCESS without subscriptionId (money follows activated subscription)', async () => {
    const biz = await makeBusiness(ownerId)
    await makeFounderSetup(biz.id)
    const txn = await makePayment(biz.id) // no subscriptionId
    const res = await CommissionAccrualService.accrueForPayment(txn.id)
    expect(res.eligible).toBe(false)
    expect(res.reason).toBe('no_subscription')
    expect(await prisma.founderCommission.count({ where: { businessId: biz.id } })).toBe(0)
  })

  it('accrues nothing for a non-InTouch gateway', async () => {
    const biz = await makeBusiness(ownerId)
    await makeFounderSetup(biz.id)
    const txn = await makePayment(biz.id, { gateway: 'IREMBO_PAY' })
    const res = await CommissionAccrualService.accrueForPayment(txn.id)
    expect(res.eligible).toBe(false)
    expect(res.reason).toBe('not_intouch')
  })

  it('accrues nothing when there is no attribution', async () => {
    const biz = await makeBusiness(ownerId) // no attribution at all
    const sub = await makeSubscription(biz.id)
    const txn = await makePayment(biz.id)
    await linkSubscription(txn.id, sub.id)
    const res = await CommissionAccrualService.accrueForPayment(txn.id)
    expect(res.eligible).toBe(true)
    expect(res.accrued).toEqual([])
    expect(res.skipped.sort()).toEqual(['AFFILIATE', 'FOUNDER', 'MARKETER'])
    expect(await prisma.founderCommission.count({ where: { businessId: biz.id } })).toBe(0)
    expect(await prisma.marketerCommission.count({ where: { businessId: biz.id } })).toBe(0)
    expect(await prisma.affiliateCommissionNew.count({ where: { businessId: biz.id } })).toBe(0)
  })
})

describe('CommissionAccrualService — founder commission', () => {
  it('creates a linked commission at the negotiated rate on the EX-VAT base', async () => {
    const biz = await makeBusiness(ownerId)
    const partner = await makeFounderSetup(biz.id, 12)
    const sub = await makeSubscription(biz.id)
    const txn = await makePayment(biz.id) // amount 118000, exVat 100000, fee est 3540
    await linkSubscription(txn.id, sub.id)

    const res = await CommissionAccrualService.accrueForPayment(txn.id)
    expect(res.accrued).toContain('FOUNDER')

    const rows = await prisma.founderCommission.findMany({ where: { businessId: biz.id } })
    const recurring = rows.filter((r: any) => r.type === 'RECURRING_REVENUE')
    expect(recurring).toHaveLength(1)
    const c = recurring[0] as any
    expect(c.partnerId).toBe(partner.id)
    expect(c.paymentTransactionId).toBe(txn.id) // payment linkage
    expect(c.ratePercent).toBe(12)              // negotiated rate + snapshot
    // EX-VAT base: 12% of 100_000, NOT 12% of 118_000 and not fee-inclusive
    expect(c.amountCents).toBe(12000)
  })

  it('second accrual for same payment is idempotent (DB unique constraint)', async () => {
    const biz = await makeBusiness(ownerId)
    await makeFounderSetup(biz.id)
    const sub = await makeSubscription(biz.id)
    const txn = await makePayment(biz.id)
    await linkSubscription(txn.id, sub.id)

    const first = await CommissionAccrualService.accrueForPayment(txn.id)
    expect(first.accrued).toContain('FOUNDER')

    const second = await CommissionAccrualService.accrueForPayment(txn.id)
    expect(second.accrued).not.toContain('FOUNDER')
    expect(second.alreadyAccrued).toContain('FOUNDER')

    expect(
      await prisma.founderCommission.count({
        where: { businessId: biz.id, type: 'RECURRING_REVENUE' },
      }),
    ).toBe(1)
  })

  it('concurrent accrual for the same payment produces exactly one commission', async () => {
    const biz = await makeBusiness(ownerId)
    await makeFounderSetup(biz.id)
    const sub = await makeSubscription(biz.id)
    const txn = await makePayment(biz.id)
    await linkSubscription(txn.id, sub.id)

    const [a, b] = await Promise.all([
      CommissionAccrualService.accrueForPayment(txn.id),
      CommissionAccrualService.accrueForPayment(txn.id),
    ])
    const totalAccrued = a.accrued.length + b.accrued.length
    const totalAlready = a.alreadyAccrued.length + b.alreadyAccrued.length
    // Exactly one caller accrued; the other resolved to alreadyAccrued
    // (or skipped under P2002 handling) — never two rows.
    expect(
      await prisma.founderCommission.count({
        where: { businessId: biz.id, type: 'RECURRING_REVENUE' },
      }),
    ).toBe(1)
    expect(totalAccrued + totalAlready).toBeGreaterThan(0)
  })
})

describe('CommissionAccrualService — marketer commission', () => {
  it('creates linked signup bonus + recurring at negotiated rate', async () => {
    const biz = await makeBusiness(ownerId)
    const marketer = await makeMarketerSetup(biz.id, 8)
    const sub = await makeSubscription(biz.id)
    const txn = await makePayment(biz.id)
    await linkSubscription(txn.id, sub.id)

    const res = await CommissionAccrualService.accrueForPayment(txn.id)
    expect(res.accrued).toContain('MARKETER')

    const rows = await prisma.marketerCommission.findMany({ where: { businessId: biz.id } })
    const recurring = rows.filter((r: any) => r.type === 'RECURRING_REVENUE')
    const bonus = rows.filter((r: any) => r.type === 'SIGNUP_BONUS')
    expect(recurring).toHaveLength(1)
    expect(bonus).toHaveLength(1)

    const c = recurring[0] as any
    expect(c.marketerId).toBe(marketer.id)
    expect(c.paymentTransactionId).toBe(txn.id)
    expect(c.ratePercent).toBe(8)
    expect(c.amountCents).toBe(8000) // 8% of exVat 100_000
    expect((bonus[0] as any).paymentTransactionId).toBe(txn.id)
  })

  it('replay does not duplicate marketer commissions', async () => {
    const biz = await makeBusiness(ownerId)
    await makeMarketerSetup(biz.id, 8)
    const sub = await makeSubscription(biz.id)
    const txn = await makePayment(biz.id)
    await linkSubscription(txn.id, sub.id)

    await CommissionAccrualService.accrueForPayment(txn.id)
    const second = await CommissionAccrualService.accrueForPayment(txn.id)

    expect(second.alreadyAccrued).toContain('MARKETER')
    expect(
      await prisma.marketerCommission.count({
        where: { businessId: biz.id, type: 'RECURRING_REVENUE' },
      }),
    ).toBe(1)
    expect(
      await prisma.marketerCommission.count({
        where: { businessId: biz.id, type: 'SIGNUP_BONUS' },
      }),
    ).toBe(1)
  })

  it('self-referral produces no marketer commission', async () => {
    const biz = await makeBusiness(ownerId)
    const marketer = await makeMarketerSetup(biz.id)
    // marketer userId = business owner → self-referral
    await prisma.professionalMarketer.update({
      where: { id: marketer.id },
      data: { userId: ownerId },
    })
    const sub = await makeSubscription(biz.id)
    const txn = await makePayment(biz.id)
    await linkSubscription(txn.id, sub.id)

    const res = await CommissionAccrualService.accrueForPayment(txn.id)
    expect(res.skipped).toContain('MARKETER')
    expect(await prisma.marketerCommission.count({ where: { businessId: biz.id } })).toBe(0)
  })
})

describe('CommissionAccrualService — affiliate commission', () => {
  it('creates a linked commission at the configured affiliate rate', async () => {
    const biz = await makeBusiness(ownerId)
    const affiliate = await makeAffiliateSetup(biz.id, 20)
    const sub = await makeSubscription(biz.id)
    const txn = await makePayment(biz.id)
    await linkSubscription(txn.id, sub.id)

    const res = await CommissionAccrualService.accrueForPayment(txn.id)
    expect(res.accrued).toContain('AFFILIATE')

    const rows = await prisma.affiliateCommissionNew.findMany({ where: { businessId: biz.id } })
    expect(rows).toHaveLength(1)
    const c = rows[0] as any
    expect(c.affiliateId).toBe(affiliate.userId) // FK targets the affiliate's User
    expect(c.paymentTransactionId).toBe(txn.id)
    expect(c.subscriptionId).toBe(sub.id)
    expect(c.commissionType).toBe('RECURRING')
    expect(c.commissionRate).toBeCloseTo(0.2)
    expect(c.baseAmountCents).toBe(100000)
    expect(c.commissionAmountCents).toBe(20000)
  })

  it('one payment may hold RECURRING + WELCOME_RECRUITER but never two of one type', async () => {
    const biz = await makeBusiness(ownerId)
    const affiliate = await makeAffiliateSetup(biz.id)
    const sub = await makeSubscription(biz.id)
    const txn = await makePayment(biz.id)
    await linkSubscription(txn.id, sub.id)

    await prisma.affiliateCommissionNew.create({
      data: {
        affiliateId: affiliate.userId!,
        businessId: biz.id,
        paymentTransactionId: txn.id,
        subscriptionId: sub.id,
        commissionType: 'RECURRING',
        baseAmountCents: 100000,
        commissionRate: 0.15,
        commissionAmountCents: 15000,
        status: 'ACCRUED',
        lockUntil: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
      },
    })

    // A second type on the same payment is legitimate
    const welcome = await prisma.affiliateCommissionNew.create({
      data: {
        affiliateId: affiliate.userId!,
        businessId: biz.id,
        paymentTransactionId: txn.id,
        subscriptionId: sub.id,
        commissionType: 'WELCOME_RECRUITER',
        baseAmountCents: 100000,
        commissionRate: 1.0,
        commissionAmountCents: 100000,
        status: 'ACCRUED',
        lockUntil: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
      },
    })
    expect(welcome.id).toBeTruthy()

    // A duplicate type on the same payment must violate the constraint
    await expect(
      prisma.affiliateCommissionNew.create({
        data: {
          affiliateId: affiliate.userId!,
          businessId: biz.id,
          paymentTransactionId: txn.id,
          subscriptionId: sub.id,
          commissionType: 'RECURRING',
          baseAmountCents: 100000,
          commissionRate: 0.15,
          commissionAmountCents: 15000,
          status: 'ACCRUED',
          lockUntil: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
        },
      }),
    ).rejects.toMatchObject({ code: 'P2002' })

    const second = await CommissionAccrualService.accrueForPayment(txn.id)
    expect(second.alreadyAccrued).toContain('AFFILIATE')
  })
})

describe('CommissionAccrualService — tenant isolation', () => {
  it('business A payment never accrues to another business or partner', async () => {
    const bizA = await makeBusiness(ownerId)
    const bizB = await makeBusiness(ownerId)
    const partnerA = await makeFounderSetup(bizA.id, 12)
    await makeFounderSetup(bizB.id, 33)
    const sub = await makeSubscription(bizA.id)
    const txn = await makePayment(bizA.id)
    await linkSubscription(txn.id, sub.id)

    await CommissionAccrualService.accrueForPayment(txn.id)

    const rowsA = await prisma.founderCommission.findMany({ where: { businessId: bizA.id } })
    const rowsB = await prisma.founderCommission.findMany({ where: { businessId: bizB.id } })
    expect(rowsA).toHaveLength(1)
    expect((rowsA[0] as any).partnerId).toBe(partnerA.id) // A's own partner, not B's
    expect(rowsB).toHaveLength(0)                        // nothing leaked to B
  })
})
