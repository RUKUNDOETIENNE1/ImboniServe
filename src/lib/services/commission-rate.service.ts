/**
 * CommissionRateService — canonical commission rate resolution (G2-D.1).
 *
 * Locked policy:
 *   - PartnershipAgreement is the canonical commission-rate source.
 *   - Negotiated rates win.
 *   - Commission base is EX-VAT (enforced by callers, not here).
 *   - The rate applied is snapshotted onto the commission row
 *     (ratePercent / commissionRate fields) so historical commissions
 *     remain explainable after later agreement edits.
 *
 * Resolution order (founder/partnership domain):
 *   1. Latest non-terminal PartnershipAgreement on the partner's
 *      linked Partnership (canonical, admin-negotiated terms).
 *   2. Legacy PartnerAgreement (one-per-partner bridge; only written
 *      for FounderPartner rows without a linked Partnership).
 *   3. DEFAULT_FOUNDER_COMMISSION_RATE_PERCENT — documented program
 *      default used only when no agreement of any kind exists.
 *
 * Non-terminal statuses are used because the onboarding workspace
 * drafts terms before countersignature; DRAFT/SENT terms are the
 * admin-authored negotiated terms. AMENDED/EXPIRED/TERMINATED
 * agreements never supply a rate.
 *
 * Marketer domain: negotiated terms live on the ProfessionalMarketer
 * record (commissionRatePercent / signupBonusCents). There is no
 * separate marketer agreement model; absent negotiated values fall
 * back to the documented program defaults below.
 *
 * Affiliate domain: Affiliate.commissionRatePercent is the admin-set
 * negotiated rate (percent units, e.g. 20 = 20%).
 */

import { prisma } from '@/lib/prisma'

/** Percent units (e.g. 15 means 15%). */
export const DEFAULT_FOUNDER_COMMISSION_RATE_PERCENT = 15
export const DEFAULT_MARKETER_COMMISSION_RATE_PERCENT = 15
export const DEFAULT_MARKETER_SIGNUP_BONUS_CENTS = 5_000_000 // 50,000 RWF
export const DEFAULT_AFFILIATE_COMMISSION_RATE_PERCENT = 15

/** Agreement statuses whose terms may supply a negotiated rate. */
const RATE_SOURCE_STATUSES = ['ACTIVE', 'SIGNED', 'SENT', 'DRAFT'] as const

export interface ResolvedCommissionTerms {
  /** Commission rate in percent units (e.g. 12 = 12%). */
  ratePercent: number
  /** Optional one-time signup bonus in cents. */
  signupBonusCents: number
  /** Where the rate came from — auditability, not a pricing input. */
  source: 'PARTNERSHIP_AGREEMENT' | 'PARTNER_AGREEMENT_LEGACY' | 'MARKETER_TERMS' | 'AFFILIATE_TERMS' | 'DEFAULT'
}

export class CommissionRateService {
  /**
   * Resolve the effective commission terms for a FounderPartner.
   * Canonical PartnershipAgreement wins; legacy PartnerAgreement is the
   * bridge for partners without a linked Partnership; otherwise the
   * documented program default.
   */
  static async resolveFounderTerms(partner: {
    id: string
    partnershipId?: string | null
  }): Promise<ResolvedCommissionTerms> {
    if (partner.partnershipId) {
      const agreement = await prisma.partnershipAgreement.findFirst({
        where: {
          partnershipId: partner.partnershipId,
          status: { in: [...RATE_SOURCE_STATUSES] },
        },
        orderBy: { createdAt: 'desc' },
      })
      const rate = (agreement?.terms as any)?.commissionRatePercent
      if (agreement && typeof rate === 'number' && rate > 0) {
        return {
          ratePercent: rate,
          signupBonusCents: (agreement.terms as any)?.signupBonusCents ?? 0,
          source: 'PARTNERSHIP_AGREEMENT',
        }
      }
    }

    const legacy = await prisma.partnerAgreement.findUnique({
      where: { partnerId: partner.id },
    })
    const legacyRate = (legacy?.terms as any)?.commissionRatePercent
    if (legacy && typeof legacyRate === 'number' && legacyRate > 0) {
      return {
        ratePercent: legacyRate,
        signupBonusCents: (legacy.terms as any)?.signupBonusCents ?? 0,
        source: 'PARTNER_AGREEMENT_LEGACY',
      }
    }

    return {
      ratePercent: DEFAULT_FOUNDER_COMMISSION_RATE_PERCENT,
      signupBonusCents: 0,
      source: 'DEFAULT',
    }
  }

  /**
   * Resolve negotiated terms for a ProfessionalMarketer.
   * Negotiated values live on the marketer record; absent values fall
   * back to the documented program defaults.
   */
  static resolveMarketerTerms(marketer: {
    commissionRatePercent?: number | null
    signupBonusCents?: number | null
  }): ResolvedCommissionTerms {
    const negotiated = typeof marketer.commissionRatePercent === 'number' && marketer.commissionRatePercent > 0
    return {
      ratePercent: negotiated
        ? (marketer.commissionRatePercent as number)
        : DEFAULT_MARKETER_COMMISSION_RATE_PERCENT,
      signupBonusCents: marketer.signupBonusCents ?? DEFAULT_MARKETER_SIGNUP_BONUS_CENTS,
      source: negotiated ? 'MARKETER_TERMS' : 'DEFAULT',
    }
  }

  /**
   * Resolve the affiliate commission rate as a fraction (e.g. 0.2).
   * `Affiliate.commissionRatePercent` is stored in percent units.
   */
  static resolveAffiliateRateFraction(affiliate: {
    commissionRatePercent?: number | null
  }): number {
    const rate = affiliate.commissionRatePercent
    const percent = typeof rate === 'number' && rate > 0 ? rate : DEFAULT_AFFILIATE_COMMISSION_RATE_PERCENT
    return percent / 100
  }
}
