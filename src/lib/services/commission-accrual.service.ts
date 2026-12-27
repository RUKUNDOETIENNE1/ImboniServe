/**
 * CommissionAccrualService — canonical commission accrual boundary (G2-D.2).
 *
 * Single trigger for partner/affiliate/marketer commission on a successful
 * InTouch subscription payment. Policy: money follows the activated
 * subscription — accrual requires status SUCCESS, gateway INTOUCH, and a
 * resolved subscriptionId.
 *
 * Idempotency is enforced by the database unique constraints
 *   FounderCommission        @@unique([paymentTransactionId, type])
 *   MarketerCommission       @@unique([paymentTransactionId, type])
 *   AffiliateCommissionNew   @@unique([paymentTransactionId, commissionType])
 * A Prisma P2002 on the paymentTransactionId constraint is interpreted as
 * "already accrued" for that family — never fatal, never a second row.
 *
 * Rate resolution delegates to CommissionRateService (G2-D.1). The
 * commission base is the payment's exVatAmountCents (EX-VAT per locked
 * policy); provider processing cost and the customer convenience fee are
 * never part of it.
 */

import { prisma } from '@/lib/prisma'
import { logger } from '@/lib/logger'
import { CommissionRateService } from './commission-rate.service'
import { FounderCommissionService } from './founder-commission.service'
import { MarketerCommissionService } from './marketer-commission.service'

const log = logger.child({ service: 'commission-accrual' })

export type AccrualFamily = 'FOUNDER' | 'MARKETER' | 'AFFILIATE'

export interface AccrualResult {
  /** Whether the payment qualified for accrual at all. */
  eligible: boolean
  /** Per-family outcome. */
  accrued: AccrualFamily[]
  alreadyAccrued: AccrualFamily[]
  skipped: AccrualFamily[]
  /** Reason when not eligible. */
  reason?: string
}

/** Prisma P2002 on a constraint that includes paymentTransactionId. */
function isPaymentLinkageConflict(error: any): boolean {
  if (error?.code !== 'P2002') return false
  const target = error?.meta?.target
  const fields = Array.isArray(target) ? target : [target].filter(Boolean)
  return fields.includes('paymentTransactionId')
}

export class CommissionAccrualService {
  /**
   * Accrue commissions for a qualifying payment transaction.
   * Idempotent — safe to call from webhook replays and verify-payment.
   */
  static async accrueForPayment(paymentTransactionId: string): Promise<AccrualResult> {
    const transaction = await prisma.paymentTransaction.findUnique({
      where: { id: paymentTransactionId },
      include: {
        subscription: {
          include: {
            business: {
              select: { id: true, ownerId: true, referredByAffiliateId: true },
            },
          },
        },
      },
    })

    const notEligible = (reason: string): AccrualResult => ({
      eligible: false,
      accrued: [],
      alreadyAccrued: [],
      skipped: [],
      reason,
    })

    if (!transaction) return notEligible('transaction_not_found')
    if (transaction.status !== 'SUCCESS') return notEligible(`status_${transaction.status}`)
    if (transaction.gateway !== 'INTOUCH') return notEligible('not_intouch')
    if (!transaction.subscriptionId) return notEligible('no_subscription')
    if (!transaction.businessId) return notEligible('no_business')

    const businessId = transaction.businessId
    const baseCents = transaction.exVatAmountCents ?? transaction.amountCents ?? 0
    if (baseCents <= 0) return notEligible('zero_base')

    const result: AccrualResult = {
      eligible: true,
      accrued: [],
      alreadyAccrued: [],
      skipped: [],
    }

    await Promise.all([
      this.accrueFounder(transaction, businessId, baseCents, result),
      this.accrueMarketer(transaction, businessId, baseCents, result),
      this.accrueAffiliate(transaction, businessId, baseCents, result),
    ])

    log.info('Commission accrual complete', {
      paymentTransactionId,
      subscriptionId: transaction.subscriptionId,
      businessId,
      accrued: result.accrued,
      alreadyAccrued: result.alreadyAccrued,
      skipped: result.skipped,
    })

    return result
  }

  /**
   * Founder / partner commission — attribution via AcquisitionAttribution
   * (FOUNDER_CODE); rate via CommissionRateService canonical chain.
   */
  private static async accrueFounder(
    transaction: any,
    businessId: string,
    baseCents: number,
    result: AccrualResult,
  ) {
    try {
      const commission = await FounderCommissionService.createCommissionForPayment({
        businessId,
        paymentTransactionId: transaction.id,
        amountCents: baseCents,
        currency: transaction.paymentCurrency || transaction.orderCurrency || 'RWF',
      })
      commission ? result.accrued.push('FOUNDER') : result.skipped.push('FOUNDER')
    } catch (error) {
      if (isPaymentLinkageConflict(error)) {
        result.alreadyAccrued.push('FOUNDER')
      } else {
        result.skipped.push('FOUNDER')
        log.error('Founder accrual failed', { error, transactionId: transaction.id })
      }
    }
  }

  /**
   * Marketer commission — attribution via AcquisitionAttribution
   * (PROFESSIONAL_MARKETER); rate via negotiated ProfessionalMarketer terms.
   */
  private static async accrueMarketer(
    transaction: any,
    businessId: string,
    baseCents: number,
    result: AccrualResult,
  ) {
    try {
      const attribution = await prisma.acquisitionAttribution.findUnique({
        where: { businessId },
      })
      if (!attribution || attribution.sourceType !== 'PROFESSIONAL_MARKETER' || !attribution.sourceId) {
        result.skipped.push('MARKETER')
        return
      }

      const marketer = await prisma.professionalMarketer.findUnique({
        where: { id: attribution.sourceId },
      })
      if (!marketer || marketer.status !== 'ACTIVE') {
        result.skipped.push('MARKETER')
        return
      }

      // Anti-fraud: a business owner cannot earn commission on their own business
      if (transaction.subscription?.business?.ownerId === marketer.userId) {
        log.info('Marketer self-referral — no commission', {
          marketerId: marketer.id,
          businessId,
        })
        result.skipped.push('MARKETER')
        return
      }

      const existingBonus = await prisma.marketerCommission.findFirst({
        where: { marketerId: marketer.id, businessId, type: 'SIGNUP_BONUS' },
      })
      if (!existingBonus) {
        await MarketerCommissionService.createSignupBonus({
          marketerId: marketer.id,
          businessId,
          paymentTransactionId: transaction.id,
          description: 'Signup bonus for first referred payment',
        })
      }

      await MarketerCommissionService.createRecurringCommission({
        marketerId: marketer.id,
        businessId,
        paymentTransactionId: transaction.id,
        invoiceAmountCents: baseCents,
      })

      result.accrued.push('MARKETER')
    } catch (error) {
      if (isPaymentLinkageConflict(error)) {
        result.alreadyAccrued.push('MARKETER')
      } else {
        result.skipped.push('MARKETER')
        log.error('Marketer accrual failed', { error, transactionId: transaction.id })
      }
    }
  }

  /**
   * Affiliate commission — attribution via Business.referredByAffiliateId;
   * rate via Affiliate.commissionRatePercent (CommissionRateService).
   * A first paid commission also accrues the recruiter welcome bonus —
   * the unique key includes commissionType so both are legitimate.
   */
  private static async accrueAffiliate(
    transaction: any,
    businessId: string,
    baseCents: number,
    result: AccrualResult,
  ) {
    try {
      const business = transaction.subscription?.business
      if (!business?.referredByAffiliateId) {
        result.skipped.push('AFFILIATE')
        return
      }

      const affiliate = await prisma.affiliate.findUnique({
        where: { id: business.referredByAffiliateId },
      })
      // AffiliateCommissionNew.affiliateId is a FK to User — the
      // commission row keys the affiliate's linked user account.
      if (!affiliate || !affiliate.userId) {
        result.skipped.push('AFFILIATE')
        return
      }

      // Anti-fraud: self-referral
      if (business.ownerId === affiliate.userId) {
        log.info('Affiliate self-referral — no commission', {
          affiliateId: affiliate.id,
          businessId,
        })
        result.skipped.push('AFFILIATE')
        return
      }

      const commissionRate = CommissionRateService.resolveAffiliateRateFraction(affiliate)

      const twelveMonthsAgo = new Date()
      twelveMonthsAgo.setMonth(twelveMonthsAgo.getMonth() - 12)

      // Commissionable period: subscription must have started within 12 months
      if (
        transaction.subscription?.createdAt &&
        new Date(transaction.subscription.createdAt) < twelveMonthsAgo
      ) {
        result.skipped.push('AFFILIATE')
        return
      }

      // Recurring cap: max 12 paid commissions per affiliate+business
      const paidRecurringCount = await prisma.affiliateCommissionNew.count({
        where: {
          affiliateId: affiliate.userId,
          businessId,
          commissionType: 'RECURRING',
          status: 'PAID',
        },
      })
      if (paidRecurringCount >= 12) {
        result.skipped.push('AFFILIATE')
        return
      }

      const commissionAmountCents = Math.round(baseCents * commissionRate)

      await prisma.affiliateCommissionNew.create({
        data: {
          affiliateId: affiliate.userId,
          businessId,
          paymentTransactionId: transaction.id,
          subscriptionId: transaction.subscriptionId,
          commissionType: 'RECURRING',
          baseAmountCents: baseCents,
          commissionRate,
          commissionAmountCents,
          status: 'ACCRUED',
          lockUntil: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
        },
      })

      // NOTE: the parked Irembo path also attempted a WELCOME_RECRUITER
      // bonus, but it read affiliate.referredByAffiliateId — a field that
      // does not exist on the Affiliate model — so it could never fire.
      // Not replicated here. The schema uniqueness still permits a future
      // WELCOME_RECRUITER row per payment if that program is ever defined.

      result.accrued.push('AFFILIATE')
    } catch (error) {
      if (isPaymentLinkageConflict(error)) {
        result.alreadyAccrued.push('AFFILIATE')
      } else {
        result.skipped.push('AFFILIATE')
        log.error('Affiliate accrual failed', { error, transactionId: transaction.id })
      }
    }
  }
}
