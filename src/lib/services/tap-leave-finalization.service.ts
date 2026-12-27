import { prisma } from '@/lib/prisma'
import type { PaymentTransaction } from '@prisma/client'
import { DiningSessionSlipService } from '@/lib/services/dining-session-slip.service'
import { PaymentCompletionService } from '@/lib/services/payment-completion.service'
import { createTipForSale } from '@/lib/services/digital-tipping.service'
import { InTouchService } from '@/lib/services/intouch.service'
import { logger } from '@/lib/logger'
import { ensurePaymentLedgerEvent } from '@/lib/services/payment-ledger-events.service'
import { casTransactionStatus } from '@/lib/services/payment-status-cas.service'

export type FinalizeSource = 'webhook' | 'poll' | 'cron' | 'sweeper'

export class TapLeaveFinalizationService {
  static async finalize(paymentId: string, source: FinalizeSource): Promise<{ alreadyFinalized?: boolean }> {
    const startedAt = Date.now()
    try { logger.info('[Tap&Leave Finalize] start', { paymentId, source }) } catch {}
    // Load payment
    const payment = await prisma.paymentTransaction.findUnique({ where: { id: paymentId } })
    if (!payment) {
      try { logger.warn('[Tap&Leave Finalize] payment not found', { paymentId, source }) } catch {}
      return { alreadyFinalized: true }
    }

    if ((payment.status as any) !== 'SUCCESS') {
      try { logger.info('[Tap&Leave Finalize] skip: not SUCCESS', { paymentId, source, status: payment.status }) } catch {}
      return { alreadyFinalized: true }
    }

    const rawReq: any = payment.rawRequest || {}
    const rawStatus: any = payment.rawStatus || {}

    if (rawStatus.finalizedAt) {
      try { logger.info('[Tap&Leave Finalize] already finalized', { paymentId }) } catch {}
      return { alreadyFinalized: true }
    }

    // Stage 10c / R10-06: atomic finalization claim. The previous
    // read-check-then-blind-update let two concurrent finalizers (webhook +
    // poll + cron + sweeper) both pass the check and both run every
    // downstream effect (duplicate checkout events, duplicate TipChoice).
    // The marker is now set by a single conditional UPDATE whose predicate
    // (status still SUCCESS, no finalizedAt) is evaluated under the row
    // lock — exactly one caller wins; every other caller observes zero rows.
    const nowIso = new Date().toISOString()
    const claimed = await prisma.$executeRaw`
      UPDATE "PaymentTransaction"
      SET "rawStatus" = (CASE WHEN jsonb_typeof("rawStatus") = 'object' THEN "rawStatus" ELSE '{}'::jsonb END)
            || jsonb_build_object('finalizedAt', ${nowIso}::text, 'finalizedSource', ${source}::text),
          "updatedAt" = NOW()
      WHERE "id" = ${payment.id}
        AND "status" = 'SUCCESS'
        AND (jsonb_typeof("rawStatus") IS DISTINCT FROM 'object' OR "rawStatus"->>'finalizedAt' IS NULL)`
    if (claimed === 0) {
      try { logger.info('[Tap&Leave Finalize] claim lost — already finalized or no longer SUCCESS', { paymentId, source }) } catch {}
      return { alreadyFinalized: true }
    }

    const sessionId: string | undefined = rawReq.sessionId
    const slipId: string | undefined = rawReq.slipId
    if (!sessionId || !slipId) return { alreadyFinalized: false }

    try {
      return await TapLeaveFinalizationService.applyFinalization(payment, sessionId, slipId, source, startedAt)
    } catch (err) {
      // Release OUR claim (token = nowIso) so the sweeper/next trigger can
      // retry; every downstream step is idempotent. A genuine failure still
      // propagates to the caller.
      await prisma.$executeRaw`
        UPDATE "PaymentTransaction"
        SET "rawStatus" = "rawStatus" - 'finalizedAt' - 'finalizedSource', "updatedAt" = NOW()
        WHERE "id" = ${payment.id}
          AND jsonb_typeof("rawStatus") = 'object'
          AND "rawStatus"->>'finalizedAt' = ${nowIso}::text`.catch((releaseErr: unknown) => {
        try { logger.error('[Tap&Leave Finalize] failed to release claim', { paymentId, err: String(releaseErr) }) } catch {}
      })
      throw err
    }
  }

  /** Idempotent downstream finalization effects; runs only for the claim winner. */
  private static async applyFinalization(
    payment: PaymentTransaction,
    sessionId: string,
    slipId: string,
    source: FinalizeSource,
    startedAt: number,
  ): Promise<{ alreadyFinalized?: boolean }> {
    const paymentId = payment.id
    // Mark slip paid (idempotent inside service)
    await DiningSessionSlipService.markPaymentConfirmed(slipId, payment.id)

    // Update all orders as paid (idempotent)
    // R7.1: never resurrect REFUNDED/PAID/COMPLETED session sales.
    await prisma.sale.updateMany({ where: { tableSessionId: sessionId, paymentStatus: { notIn: ['PAID', 'REFUNDED', 'COMPLETED'] as any } }, data: { paymentStatus: 'PAID' as any, isPaid: true } })

    // Get slip & orders
    const slip = await DiningSessionSlipService.getSlipById(slipId)
    const orders = await prisma.sale.findMany({ where: { tableSessionId: sessionId }, include: { items: { include: { menuItem: true } } } })

    if (orders.length > 0 && slip) {
      const primary = orders[0]

      // TipChoice + StaffTip idempotent creation based on slip.metadata.tipChoice
      try {
        const tipMeta: any = (slip.metadata as any)?.tipChoice
        if (tipMeta) {
          const accepted: boolean = !!tipMeta.accepted
          const amountCents: number = Math.max(0, Math.round(tipMeta.amountCents || 0))

          const existingChoice = await prisma.tipChoice.findFirst({ where: { saleId: primary.id } })
          if (!existingChoice) {
            await prisma.tipChoice.create({ data: { saleId: primary.id, accepted, suggestedAmountCents: amountCents } })
          }

          if (accepted && amountCents > 0) {
            const staffId: string | null = (slip.session as any)?.table?.assignedWaiterId || (primary as any).userId || null
            if (staffId) {
              const existingByPayment = await prisma.staffTip.findFirst({ where: { paymentTransactionId: payment.id } })
              const existingBySaleAmount = await prisma.staffTip.findFirst({ where: { saleId: primary.id, amountCents } })
              if (!existingByPayment && !existingBySaleAmount) {
                const tip = await createTipForSale(primary.id, staffId, amountCents)
                await prisma.staffTip.update({ where: { id: tip.id }, data: { paymentTransactionId: payment.id } })
              }
            }
          }
        }
      } catch (e) {
        // Non-critical
        try { logger.warn('[Tap&Leave Finalize] tip allocation error', { paymentId: payment.id, err: String(e) }) } catch {}
      }

      // Delegate post-payment side effects to canonical PaymentCompletionService
      // This handles: sale status update, dining slip, guest recognition, notification,
      // broadcast, ledger entry, audit log, order token
      try {
        await PaymentCompletionService.onPaymentSuccess(
          payment.id,
          primary.id,
          {
            clientPhone: payment.payerPhone || undefined,
            clientConsentedWhatsApp: false,
            source: `tap-leave-${source}`,
          }
        )
      } catch (e) {
        // Idempotent — ignore duplicate processing errors
        try { logger.warn('[Tap&Leave Finalize] PaymentCompletionService warning', { paymentId: payment.id, err: String(e) }) } catch {}
      }
    }

    // Close session (idempotent)
    await DiningSessionSlipService.closeSession(slipId)

    // Mark payment finalized (rawStatus already updated above). Guarded so a
    // retry after a partial failure cannot record a second logical event.
    const existingEvent = await prisma.checkoutEvent.findFirst({
      where: { paymentId: payment.id, eventType: 'checkout_completed' },
      select: { id: true },
    })
    if (!existingEvent) {
      await prisma.checkoutEvent.create({
        data: {
          sessionId,
          slipId,
          businessId: payment.businessId,
          eventType: 'checkout_completed',
          eventStatus: 'success',
          paymentId: payment.id,
          metadata: { finalized_source: source },
        },
      })
    }

    try { logger.info('[Tap&Leave Finalize] success', { paymentId, source, msDuration: Date.now() - startedAt }) } catch {}
    return { alreadyFinalized: false }
  }

  /**
   * Finalization sweeper: recover SUCCESS Tap & Leave payments that missed finalization.
   * Safe to call multiple times (idempotent via rawStatus.finalizedAt).
   */
  static async runSweeper(): Promise<{ processed: number; skipped: number }> {
    const twoMinutesAgo = new Date(Date.now() - 2 * 60 * 1000)
    const candidates = await prisma.paymentTransaction.findMany({
      where: { status: 'SUCCESS' as any, gateway: 'INTOUCH' as any, updatedAt: { lt: twoMinutesAgo } },
      take: 50,
      orderBy: { updatedAt: 'asc' },
    })

    let processed = 0
    let skipped = 0
    for (const p of candidates) {
      if (processed >= 20) break
      const rawReq: any = p.rawRequest || {}
      const rawStatus: any = p.rawStatus || {}
      if (!rawReq.sessionId || !rawReq.slipId) { skipped++; continue }
      if (rawStatus.finalizedAt) { skipped++; continue }
      try {
        await TapLeaveFinalizationService.finalize(p.id, 'sweeper' as any)
        processed++
      } catch (err) {
        logger.error('[Tap&Leave Sweeper] finalization error', { paymentId: p.id, error: String(err) })
        skipped++
      }
    }
    return { processed, skipped }
  }

  /**
   * Reconciler: polls pending InTouch transactions and resolves them.
   * Handles success → finalize, failure → mark failed, timeout → mark failed.
   */
  static async reconcilePendingPayments(): Promise<{ resolved: number; timedOut: number; failed: number }> {
    const now = new Date()
    const twoHoursAgo = new Date(now.getTime() - 2 * 60 * 60 * 1000)
    const pending = await prisma.paymentTransaction.findMany({
      where: { status: 'PENDING' as any, gateway: 'INTOUCH' as any, createdAt: { gte: twoHoursAgo } },
    })

    let resolved = 0, timedOut = 0, failed = 0
    for (const p of pending) {
      const meta: any = p.rawRequest || {}
      const slipId: string | undefined = meta.slipId
      const sessionId: string | undefined = meta.sessionId
      if (!slipId || !sessionId) continue

      try {
        // PAY-002: GetTransactionStatus requires both requesttransactionid
        // and transactionid (doc Section 4.5).
        const providerTransactionId = (p.rawCallback as any)?.transactionid
          ? String((p.rawCallback as any).transactionid)
          : undefined
        const status = await InTouchService.getPaymentStatus(p.transactionId, providerTransactionId)
        const isSuccess = InTouchService.isSuccess(status.responsecode)
        const isPending = InTouchService.isPending(status.responsecode)

        // Stage 10c / R10-06: every transition is a CAS from PENDING — the
        // state this decision was read in. A webhook/poll that committed
        // SUCCESS while the provider status call was in flight wins; the
        // stale FAILED/timeout write then matches zero rows and none of its
        // downstream effects (ledger event, slip failure) run.
        if (isSuccess) {
          const won = await casTransactionStatus(p.id, ['PENDING'], {
            status: 'SUCCESS' as any, paidAt: new Date(), rawStatus: { ...(p.rawStatus as any), reconciled: status } as any,
          })
          if (won.applied) {
            await ensurePaymentLedgerEvent(p.id, 'SUCCESS', { source: 'tap-leave/reconciler', responsecode: status.responsecode })
            await TapLeaveFinalizationService.finalize(p.id, 'cron')
            resolved++
          } else if (won.current === 'SUCCESS') {
            // Another path already recorded SUCCESS — finalize is idempotent
            // and recovers a finalization that path may not have completed.
            await TapLeaveFinalizationService.finalize(p.id, 'cron')
          }
          continue
        }

        if (!isPending) {
          const won = await casTransactionStatus(p.id, ['PENDING'], {
            status: 'FAILED' as any, rawStatus: { ...(p.rawStatus as any), reconciled: status } as any,
          })
          if (won.applied) {
            await ensurePaymentLedgerEvent(p.id, 'FAILED', { source: 'tap-leave/reconciler', responsecode: status.responsecode })
            await DiningSessionSlipService.markPaymentFailed(slipId, p.id, InTouchService.getErrorMessage(status.responsecode))
            failed++
          }
          continue
        }

        const ageMs = now.getTime() - new Date(p.createdAt).getTime()
        if (ageMs > 20 * 60 * 1000) {
          const won = await casTransactionStatus(p.id, ['PENDING'], {
            status: 'FAILED' as any, rawStatus: { ...(p.rawStatus as any), timeout: true } as any,
          })
          if (won.applied) {
            await ensurePaymentLedgerEvent(p.id, 'FAILED', { source: 'tap-leave/reconciler', timeout: true })
            await DiningSessionSlipService.markPaymentFailed(slipId, p.id, 'Payment timeout (reconciler)')
            timedOut++
          }
        }
      } catch (err) {
        logger.error('[Tap&Leave Reconciler] error', { paymentId: p.id, error: String(err) })
      }
    }
    return { resolved, timedOut, failed }
  }
}
