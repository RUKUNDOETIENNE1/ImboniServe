/**
 * RefundService — G2-D.3
 *
 * Canonical append-only refund processor. Replaces the in-place status-flip
 * refund with PD-04/PD-06 reversal semantics:
 *
 *   processRefund → PaymentRefund (unique refundReference)
 *                 → provider refund (InTouch requestDeposit) unless already
 *                   provider-confirmed (webhook path)
 *                 → PaymentTransaction.refundedAmountCents atomic increment
 *                 → REFUNDED status only when cumulative refunds reach the
 *                   original amount
 *                 → PAYMENT_REFUNDED FinancialLedgerEntry keyed by refund id
 *                 → CommissionReversal rows, proportional to the refunded
 *                   share of the original payment
 *
 * Money-safety invariants are DB-enforced, not if-checked:
 *   - over-refund: conditional UPDATE ... WHERE refundedAmountCents <= amount-delta
 *     acquires the row lock; concurrent second attempt re-reads the new value
 *     and fails
 *   - replay: PaymentRefund.refundReference @unique
 *   - double-clawback: CommissionReversal @@unique([paymentRefundId, sourceType, sourceId])
 *   - double ledger reversal: FinancialLedgerEntry.idempotencyKey @unique
 *
 * The original commission rows are never rewritten — net commission =
 * commission.amountCents - SUM(reversals.amountCents). A reversal on an
 * already-PAID commission simply nets negative-forward against future payouts.
 */

import { randomBytes } from 'crypto'
import { prisma } from '@/lib/prisma'
import { InTouchService } from '@/lib/services/intouch.service'
import { logBillingEvent } from '@/lib/services/billing-ledger.service'
import { BillingEventType } from '@prisma/client'

export interface ProcessRefundInput {
  paymentTransactionId: string
  /** Undefined = refund the full remaining refundable amount. */
  amountCents?: number
  reason?: string
  /**
   * Caller/provider-supplied replay-dedupe key. Generated when absent —
   * callers that may be retried (webhooks, queued jobs) MUST supply a
   * deterministic reference.
   */
  refundReference?: string
  /** InTouch's own refund transaction id, when known (webhook path). */
  gatewayRefundReference?: string
  /**
   * True when the refund is already confirmed at the provider (e.g. an
   * InTouch refund callback). Skips the requestDeposit call entirely —
   * we must never refund at the provider twice.
   */
  providerConfirmed?: boolean
}

export type ProcessRefundResult =
  | { kind: 'refunded'; refundId: string; refundReference: string; amountCents: number; fullyRefunded: boolean; reversalsCreated: number }
  | { kind: 'already_processed'; refundId: string; refundReference: string }
  | { kind: 'in_progress'; refundReference: string }
  | {
      kind: 'rejected'
      reason:
        | 'not_found'
        | 'not_successful'
        | 'already_fully_refunded'
        | 'over_refund'
        | 'gateway_not_supported'
        | 'missing_payer_phone'
        | 'provider_failed'
        | 'invalid_amount'
      detail?: string
    }

export class RefundService {
  /**
   * Canonical refund entry point. Idempotent on `refundReference`.
   */
  static async processRefund(input: ProcessRefundInput): Promise<ProcessRefundResult> {
    const tx = await prisma.paymentTransaction.findUnique({
      where: { id: input.paymentTransactionId },
      include: { sale: { select: { id: true } } },
    })
    if (!tx) return { kind: 'rejected', reason: 'not_found' }
    if (tx.status === 'REFUNDED') return { kind: 'rejected', reason: 'already_fully_refunded' }
    if (tx.status !== 'SUCCESS') {
      return { kind: 'rejected', reason: 'not_successful', detail: `status=${tx.status}` }
    }
    if (tx.gateway !== 'INTOUCH') return { kind: 'rejected', reason: 'gateway_not_supported' }

    const remainingCents = tx.amountCents - tx.refundedAmountCents
    const refundCents = input.amountCents ?? remainingCents
    if (!Number.isInteger(refundCents) || refundCents <= 0) {
      return { kind: 'rejected', reason: 'invalid_amount', detail: `amount=${refundCents}` }
    }
    if (!input.providerConfirmed && !tx.payerPhone) {
      return { kind: 'rejected', reason: 'missing_payer_phone' }
    }

    const refundReference =
      input.refundReference ?? `REF-${tx.id}-${randomBytes(6).toString('hex')}`

    // ── Phase 1: atomic claim ────────────────────────────────────────────
    // The conditional increment is a single UPDATE — Postgres holds the row
    // lock, so a concurrent claim re-reads the post-lock value and fails.
    let refund
    try {
      refund = await prisma.$transaction(async (trx) => {
        const claimed = await trx.paymentTransaction.updateMany({
          where: {
            id: tx.id,
            refundedAmountCents: { lte: tx.amountCents - refundCents },
          },
          data: { refundedAmountCents: { increment: refundCents } },
        })
        if (claimed.count === 0) {
          throw new OverRefundError()
        }
        return trx.paymentRefund.create({
          data: {
            paymentTransactionId: tx.id,
            businessId: tx.businessId,
            refundReference,
            amountCents: refundCents,
            reason: input.reason ?? null,
            gatewayRefundReference: input.gatewayRefundReference ?? null,
            status: 'PENDING',
          },
        })
      })
    } catch (e: any) {
      if (e instanceof OverRefundError) {
        return { kind: 'rejected', reason: 'over_refund' }
      }
      if (e?.code === 'P2002' && String(e?.meta?.target ?? '').includes('refundReference')) {
        const existing = await prisma.paymentRefund.findUnique({
          where: { refundReference },
          select: { id: true, status: true },
        })
        if (existing?.status === 'SUCCEEDED') {
          return { kind: 'already_processed', refundId: existing.id, refundReference }
        }
        return { kind: 'in_progress', refundReference }
      }
      throw e
    }

    // ── Phase 2: provider refund (skipped when provider-confirmed) ───────
    let gatewayRefundReference = input.gatewayRefundReference ?? null
    if (!input.providerConfirmed) {
      const deposit = await InTouchService.requestDeposit({
        amount: Math.round(refundCents / 100),
        mobilePhoneNo: tx.payerPhone!,
        requestTransactionId: refundReference,
      })
      // PAY-003: the documented InTouch deposit success code is '2001'
      // ("Transaction Successful for Deposit Transaction"); the legacy
      // endpoint compared '200'. Accept both defensively.
      if (deposit.responsecode !== '2001' && deposit.responsecode !== '200') {
        // Release the claim: refund never happened. The FAILED row preserves
        // the attempt history; callers retry under a NEW reference.
        await prisma.$transaction([
          prisma.paymentRefund.update({
            where: { id: refund.id },
            data: { status: 'FAILED', gatewayRefundReference: deposit.transactionid ?? null },
          }),
          prisma.paymentTransaction.updateMany({
            where: { id: tx.id, refundedAmountCents: { gte: refundCents } },
            data: { refundedAmountCents: { decrement: refundCents } },
          }),
        ])
        return {
          kind: 'rejected',
          reason: 'provider_failed',
          detail: deposit.responsemsg ?? `responsecode=${deposit.responsecode}`,
        }
      }
      gatewayRefundReference = deposit.transactionid ?? gatewayRefundReference
    }

    // ── Phase 3: finalize ────────────────────────────────────────────────
    const { fullyRefunded, reversalsCreated } = await prisma.$transaction(async (trx) => {
      const current = await trx.paymentTransaction.findUniqueOrThrow({
        where: { id: tx.id },
        select: { refundedAmountCents: true, amountCents: true },
      })
      const fully = current.refundedAmountCents >= current.amountCents

      await trx.paymentRefund.update({
        where: { id: refund.id },
        data: { status: 'SUCCEEDED', gatewayRefundReference },
      })
      await trx.paymentTransaction.update({
        where: { id: tx.id },
        data: fully ? { status: 'REFUNDED' } : {},
      })
      if (fully) {
        // R9/F1: the canonical sale link is Sale.paymentTransactionId, but
        // the intouch/initiate rail stores the Sale id in referenceId and
        // never sets that FK. Resolve the same fallback the InTouch webhook
        // uses (id + businessId scoped) so a refunded order is actually
        // marked REFUNDED — otherwise Option-A guards downstream never fire
        // and no path can close the order.
        let saleId = tx.sale?.id ?? null
        if (!saleId && tx.referenceId) {
          const linked = await trx.sale.findFirst({
            where: { id: tx.referenceId, businessId: tx.businessId },
            select: { id: true },
          })
          saleId = linked?.id ?? null
        }
        if (saleId) {
          await trx.sale.update({
            where: { id: saleId },
            data: { paymentStatus: 'REFUNDED' as any, isPaid: false },
          })
        }
      }
      if (fully && tx.marketplaceOrderId) {
        await trx.marketplaceOrder.update({
          where: { id: tx.marketplaceOrderId },
          data: { paymentStatus: 'REFUNDED' as any },
        })
      }

      const reversalsCreated = await this.createCommissionReversals(
        trx,
        tx.id,
        tx.businessId,
        tx.amountCents,
        current.refundedAmountCents,
        refund.id
      )
      return { fullyRefunded: fully, reversalsCreated }
    })

    // Append-only ledger reversal: refund-amount, refund-keyed.
    await logBillingEvent({
      businessId: tx.businessId,
      paymentTransactionId: tx.id,
      eventType: BillingEventType.PAYMENT_REFUNDED,
      amountCents: refundCents,
      idempotencyKey: `refund:${refund.id}`,
      metadata: {
        refundId: refund.id,
        refundReference,
        gatewayRefundReference,
        reason: input.reason,
      },
      message: `Refund ${refundReference}: ${refundCents}c`,
    })

    return {
      kind: 'refunded',
      refundId: refund.id,
      refundReference,
      amountCents: refundCents,
      fullyRefunded,
      reversalsCreated,
    }
  }

  /**
   * Proportional clawback for every D.2-linked commission on this payment.
   *
   * Reversal math is CUMULATIVE-TARGET based, not per-refund fractional:
   *   target = round(commission.amountCents * totalRefunded / tx.amountCents)
   *   delta  = target - alreadyReversed
   * so Σ reversals converges exactly to the commission at a full refund and
   * can never exceed it. Integer-cent math only.
   */
  private static async createCommissionReversals(
    trx: any,
    paymentTransactionId: string,
    businessId: string,
    originalAmountCents: number,
    totalRefundedCents: number,
    paymentRefundId: string
  ): Promise<number> {
    const commissions: Array<{
      sourceType: 'FOUNDER' | 'MARKETER' | 'AFFILIATE'
      id: string
      beneficiaryId: string
      amountCents: number
      status: string
    }> = []

    const [founders, marketers, affiliates] = await Promise.all([
      trx.founderCommission.findMany({
        where: { paymentTransactionId },
        select: { id: true, partnerId: true, amountCents: true, status: true },
      }),
      trx.marketerCommission.findMany({
        where: { paymentTransactionId },
        select: { id: true, marketerId: true, amountCents: true, status: true },
      }),
      trx.affiliateCommissionNew.findMany({
        where: { paymentTransactionId },
        select: { id: true, affiliateId: true, commissionAmountCents: true, status: true },
      }),
    ])

    for (const c of founders) {
      commissions.push({ sourceType: 'FOUNDER', id: c.id, beneficiaryId: c.partnerId, amountCents: c.amountCents, status: c.status })
    }
    for (const c of marketers) {
      commissions.push({ sourceType: 'MARKETER', id: c.id, beneficiaryId: c.marketerId, amountCents: c.amountCents, status: c.status })
    }
    for (const c of affiliates) {
      commissions.push({ sourceType: 'AFFILIATE', id: c.id, beneficiaryId: c.affiliateId, amountCents: c.commissionAmountCents, status: c.status })
    }

    let created = 0
    for (const c of commissions) {
      const already = await trx.commissionReversal.aggregate({
        where: { sourceType: c.sourceType, sourceId: c.id },
        _sum: { amountCents: true },
      })
      const alreadyReversed = already._sum.amountCents ?? 0
      const target = Math.round((c.amountCents * totalRefundedCents) / originalAmountCents)
      const delta = target - alreadyReversed
      if (delta <= 0) continue
      try {
        await trx.commissionReversal.create({
          data: {
            paymentRefundId,
            paymentTransactionId,
            businessId,
            sourceType: c.sourceType,
            sourceId: c.id,
            beneficiaryId: c.beneficiaryId,
            amountCents: delta,
          },
        })
        created++

        // Unpaid commission → reduce the outstanding payable bucket.
        // PAID commission → decrement availableBalance so the debt nets
        // negative-forward against the marketer's next payout.
        if (c.sourceType === 'MARKETER') {
          if (c.status === 'PENDING') {
            await trx.marketerWallet.updateMany({
              where: { marketerId: c.beneficiaryId },
              data: { pendingBalance: { decrement: delta } },
            })
          } else if (c.status === 'VALIDATED' || c.status === 'PAID') {
            await trx.marketerWallet.updateMany({
              where: { marketerId: c.beneficiaryId },
              data: { availableBalance: { decrement: delta } },
            })
          }
        }
      } catch (e: any) {
        if (e?.code !== 'P2002') throw e // replayed finalize → already reversed
      }
    }
    return created
  }

  /**
   * Net-outstanding helper for payout/stats readers (negative-forward for
   * PAID commissions): SUM(commissions) - SUM(reversals) per beneficiary.
   */
  static async reversedTotalsForBeneficiary(
    sourceType: 'FOUNDER' | 'MARKETER' | 'AFFILIATE',
    beneficiaryId: string
  ): Promise<number> {
    const r = await prisma.commissionReversal.aggregate({
      where: { sourceType, beneficiaryId },
      _sum: { amountCents: true },
    })
    return r._sum.amountCents ?? 0
  }
}

class OverRefundError extends Error {}
