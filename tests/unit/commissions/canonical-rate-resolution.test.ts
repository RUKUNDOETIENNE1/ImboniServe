/**
 * G2-D.1 — Canonical commission rate resolution tests
 *
 * Proves negotiated rates actually reach commission calculation:
 *   - PartnershipAgreement (canonical) → founder commission
 *   - Legacy PartnerAgreement → founder commission (bridge)
 *   - Program default only when no agreement exists
 *   - Rate snapshot on the commission row (historical explainability)
 *   - approvePartner persists commissionRatePercent
 *   - Marketer negotiated terms / defaults
 *   - Affiliate configured rate / default
 *   - Tenant isolation: resolution is scoped to the partner's own links
 */

import { mockPrisma, resetAllMocks } from '../../utils/mock-prisma'
import { CommissionRateService } from '@/lib/services/commission-rate.service'
import { FounderCommissionService } from '@/lib/services/founder-commission.service'
import { MarketerCommissionService } from '@/lib/services/marketer-commission.service'
import { FounderPartnerService } from '@/lib/services/founder-partner.service'

function model() {
  return {
    findUnique: jest.fn(),
    findFirst: jest.fn(),
    findMany: jest.fn(),
    create: jest.fn(),
    update: jest.fn(),
    updateMany: jest.fn(),
    upsert: jest.fn(),
    count: jest.fn(),
    aggregate: jest.fn(),
  }
}

beforeAll(() => {
  const m = mockPrisma as any
  for (const name of [
    'acquisitionAttribution', 'founderCode', 'founderPartner',
    'founderPartnerApplication', 'partnershipAgreement', 'partnerAgreement',
    'founderCommission', 'marketerCommission', 'professionalMarketer',
    'marketerWallet', 'business', 'affiliate', 'partnershipEvent',
    'revenueEvent', 'affiliateCommissionNew',
  ]) {
    if (!m[name]) m[name] = model()
  }
})

beforeEach(() => {
  resetAllMocks()
  // Events are fire-and-forget
  ;(mockPrisma as any).partnershipEvent?.create?.mockResolvedValue({ id: 'evt' })
  ;(mockPrisma as any).revenueEvent?.create?.mockResolvedValue({ id: 'evt' })
})

const businessId = 'biz-1'
const partnerBase = { id: 'partner-1', status: 'ACTIVE' }

function seedFounderCommissionPath(partnerOverrides: Record<string, any> = {}) {
  const partner = { ...partnerBase, ...partnerOverrides }
  ;(mockPrisma as any).acquisitionAttribution.findUnique.mockResolvedValue({
    businessId,
    sourceType: 'FOUNDER_CODE',
    sourceId: 'code-1',
  })
  ;(mockPrisma as any).founderCode.findUnique.mockResolvedValue({
    id: 'code-1',
    partner,
  })
  ;(mockPrisma as any).founderCommission.count.mockResolvedValue(0)
  ;(mockPrisma as any).founderCommission.create.mockImplementation(async ({ data }: any) => data)
  ;(mockPrisma as any).business.findUnique.mockResolvedValue({ currency: 'RWF' })
}

describe('Founder commission — canonical PartnershipAgreement rate', () => {
  it('uses negotiated PartnershipAgreement rate (12%)', async () => {
    seedFounderCommissionPath({ partnershipId: 'pship-1' })
    ;(mockPrisma as any).partnershipAgreement.findFirst.mockResolvedValue({
      id: 'ag-1', status: 'ACTIVE',
      terms: { commissionRatePercent: 12 },
    })

    const c = await FounderCommissionService.createCommissionForPayment({
      businessId, amountCents: 100_000,
    })

    expect(c.ratePercent).toBe(12)
    expect(c.amountCents).toBe(12_000) // 12% of EX-VAT base passed by caller
    expect((mockPrisma as any).partnerAgreement.findUnique).not.toHaveBeenCalled()
  })

  it('uses a different negotiated rate (18%)', async () => {
    seedFounderCommissionPath({ partnershipId: 'pship-1' })
    ;(mockPrisma as any).partnershipAgreement.findFirst.mockResolvedValue({
      id: 'ag-1', status: 'SIGNED',
      terms: { commissionRatePercent: 18 },
    })

    const c = await FounderCommissionService.createCommissionForPayment({
      businessId, amountCents: 100_000,
    })

    expect(c.ratePercent).toBe(18)
    expect(c.amountCents).toBe(18_000)
  })

  it('falls back to legacy PartnerAgreement when no Partnership exists', async () => {
    seedFounderCommissionPath({ partnershipId: null })
    ;(mockPrisma as any).partnerAgreement.findUnique.mockResolvedValue({
      id: 'leg-1', status: 'ACTIVE',
      terms: { commissionRatePercent: 22 },
    })

    const c = await FounderCommissionService.createCommissionForPayment({
      businessId, amountCents: 100_000,
    })

    expect(c.ratePercent).toBe(22)
    expect(c.amountCents).toBe(22_000)
  })

  it('uses documented default (15%) only when no agreement exists', async () => {
    seedFounderCommissionPath({ partnershipId: null })
    ;(mockPrisma as any).partnerAgreement.findUnique.mockResolvedValue(null)

    const c = await FounderCommissionService.createCommissionForPayment({
      businessId, amountCents: 100_000,
    })

    expect(c.ratePercent).toBe(15)
    expect(c.amountCents).toBe(15_000)
  })

  it('snapshots the resolved rate onto the commission row', async () => {
    seedFounderCommissionPath({ partnershipId: 'pship-1' })
    ;(mockPrisma as any).partnershipAgreement.findFirst.mockResolvedValue({
      id: 'ag-1', status: 'ACTIVE',
      terms: { commissionRatePercent: 12 },
    })

    await FounderCommissionService.createCommissionForPayment({
      businessId, amountCents: 100_000,
    })

    const createArg = (mockPrisma as any).founderCommission.create.mock.calls[0][0]
    expect(createArg.data.ratePercent).toBe(12)
    // Later agreement edits cannot rewrite this stored snapshot.
  })
})

describe('approvePartner — negotiated rate persistence', () => {
  it('persists rate to canonical PartnershipAgreement when partnershipId exists', async () => {
    ;(mockPrisma as any).founderPartner.findUnique
      .mockResolvedValueOnce({ id: 'partner-1', status: 'APPLIED', application: null })
      .mockResolvedValueOnce({ id: 'partner-1', partnershipId: 'pship-1' })
      .mockResolvedValueOnce({ id: 'partner-1', status: 'ACTIVE' })
    ;(mockPrisma as any).partnershipAgreement.findFirst.mockResolvedValue({
      id: 'ag-1', status: 'DRAFT', terms: { payoutSchedule: 'MONTHLY' },
    })
    ;(mockPrisma as any).partnershipAgreement.update.mockResolvedValue({})

    await FounderPartnerService.approvePartner({
      partnerId: 'partner-1', reviewedBy: 'admin-1', commissionRatePercent: 17,
    })

    const update = (mockPrisma as any).partnershipAgreement.update.mock.calls[0][0]
    expect(update.data.terms.commissionRatePercent).toBe(17)
    expect(update.data.terms.payoutSchedule).toBe('MONTHLY') // merged, not replaced
    expect((mockPrisma as any).partnerAgreement.upsert).not.toHaveBeenCalled()
  })

  it('persists rate to legacy PartnerAgreement when no partnershipId', async () => {
    ;(mockPrisma as any).founderPartner.findUnique
      .mockResolvedValueOnce({ id: 'partner-1', status: 'APPLIED', application: null })
      .mockResolvedValueOnce({ id: 'partner-1', partnershipId: null })
      .mockResolvedValueOnce({ id: 'partner-1', status: 'ACTIVE' })
    ;(mockPrisma as any).partnerAgreement.upsert.mockResolvedValue({})

    await FounderPartnerService.approvePartner({
      partnerId: 'partner-1', reviewedBy: 'admin-1', commissionRatePercent: 17,
    })

    const upsert = (mockPrisma as any).partnerAgreement.upsert.mock.calls[0][0]
    expect(upsert.where.partnerId).toBe('partner-1')
    expect(upsert.create.terms.commissionRatePercent).toBe(17)
    expect(upsert.create.status).toBe('ACTIVE')
  })
})

describe('Marketer commissions — negotiated terms on marketer record', () => {
  beforeEach(() => {
    ;(mockPrisma as any).marketerCommission.findFirst.mockResolvedValue(null)
    ;(mockPrisma as any).marketerCommission.count.mockResolvedValue(0)
    ;(mockPrisma as any).marketerCommission.create.mockImplementation(async ({ data }: any) => data)
    ;(mockPrisma as any).business.findUnique.mockResolvedValue({ currency: 'RWF' })
    ;(mockPrisma as any).marketerWallet.update.mockResolvedValue({ id: 'wallet-1', pendingBalance: 0 })
    ;(mockPrisma as any).founderPartner.update.mockResolvedValue({})
  })

  it('recurring commission uses negotiated marketer rate (8%)', async () => {
    ;(mockPrisma as any).professionalMarketer.findUnique.mockResolvedValue({
      commissionRatePercent: 8, signupBonusCents: null,
    })

    const c = await MarketerCommissionService.createRecurringCommission({
      marketerId: 'mk-1', businessId, invoiceId: 'tx-1', invoiceAmountCents: 200_000,
    })

    expect(c.ratePercent).toBe(8)
    expect(c.amountCents).toBe(16_000)
  })

  it('recurring commission uses documented default (15%) when unconfigured', async () => {
    ;(mockPrisma as any).professionalMarketer.findUnique.mockResolvedValue({
      commissionRatePercent: null, signupBonusCents: null,
    })

    const c = await MarketerCommissionService.createRecurringCommission({
      marketerId: 'mk-1', businessId, invoiceId: 'tx-1', invoiceAmountCents: 200_000,
    })

    expect(c.ratePercent).toBe(15)
    expect(c.amountCents).toBe(30_000)
  })

  it('signup bonus uses negotiated amount when configured', async () => {
    ;(mockPrisma as any).professionalMarketer.findUnique.mockResolvedValue({
      commissionRatePercent: null, signupBonusCents: 2_500_000,
    })

    const c = await MarketerCommissionService.createSignupBonus({
      marketerId: 'mk-1', businessId,
    })

    expect(c.amountCents).toBe(2_500_000)
  })
})

describe('Affiliate rate resolution', () => {
  it('uses configured commissionRatePercent (20 → 0.20)', () => {
    expect(CommissionRateService.resolveAffiliateRateFraction({ commissionRatePercent: 20 })).toBeCloseTo(0.2)
  })

  it('falls back to documented default (15 → 0.15) when unset', () => {
    expect(CommissionRateService.resolveAffiliateRateFraction({ commissionRatePercent: null })).toBeCloseTo(0.15)
  })
})

describe('Resolution scoping / tenant isolation', () => {
  it('founder resolution queries only the partner own partnershipId', async () => {
    ;(mockPrisma as any).partnershipAgreement.findFirst.mockResolvedValue(null)
    ;(mockPrisma as any).partnerAgreement.findUnique.mockResolvedValue(null)

    await CommissionRateService.resolveFounderTerms({ id: 'p-A', partnershipId: 'pship-A' })

    const q = (mockPrisma as any).partnershipAgreement.findFirst.mock.calls[0][0]
    expect(q.where.partnershipId).toBe('pship-A')
    // The business being commissioned is never an input — agreement is
    // resolved purely from the partner's own canonical links.
    const legacyQ = (mockPrisma as any).partnerAgreement.findUnique.mock.calls[0][0]
    expect(legacyQ.where.partnerId).toBe('p-A')
  })

  it('ignores terminal agreements (AMENDED/EXPIRED/TERMINATED)', async () => {
    ;(mockPrisma as any).partnershipAgreement.findFirst.mockResolvedValue(null)
    ;(mockPrisma as any).partnerAgreement.findUnique.mockResolvedValue(null)

    await CommissionRateService.resolveFounderTerms({ id: 'p-A', partnershipId: 'pship-A' })

    const q = (mockPrisma as any).partnershipAgreement.findFirst.mock.calls[0][0]
    expect(q.where.status.in).toEqual(expect.arrayContaining(['ACTIVE', 'SIGNED', 'SENT', 'DRAFT']))
    expect(q.where.status.in).not.toContain('AMENDED')
    expect(q.where.status.in).not.toContain('TERMINATED')
  })
})
