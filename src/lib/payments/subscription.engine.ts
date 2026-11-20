/**
 * Subscription Engine
 * Manages subscription lifecycle independent of payment providers
 */

import { prisma } from '../prisma'
import {
  BillingCycle,
  SubscriptionActivationRequest,
  SubscriptionRenewalRequest,
  AuditEventType,
  AuditLogEntry,
} from './types'
import { Prisma, SubscriptionStatus, PaymentTransactionStatus, BillingEventType } from '@prisma/client'
import type { PaymentTransaction, Subscription } from '@prisma/client'
import { logBillingEvent } from '@/lib/services/billing-ledger.service'

export class SubscriptionEngine {
  /**
   * Activate a new subscription after successful payment
   */
  static async activateSubscription(request: SubscriptionActivationRequest) {
    const { businessId, planId, paymentTransactionId, startDate, billingCycle } = request

    try {
      // G2-D.4: validation + coverage + activation claim run atomically.
      // The conditional updateMany on subscriptionId IS NULL is the
      // single-activation invariant — a concurrent loser re-reads the
      // winner's subscription instead of creating an orphan.
      // R5.1: retried once on SubscriptionConflictError — a concurrent
      // writer changed the target subscription between read and CAS.
      const outcome = await this.withSubscriptionConflictRetry(() => prisma.$transaction(async (trx) => {
        const transaction = await trx.paymentTransaction.findUnique({
          where: { id: paymentTransactionId },
        })

        if (!transaction) {
          throw new Error('Payment transaction not found')
        }
        if (transaction.businessId !== businessId) {
          throw new Error('Payment transaction does not belong to this business')
        }
        // REFUNDED is terminal (D.3); never activate against it.
        if (transaction.status === PaymentTransactionStatus.REFUNDED) {
          return { rejected: 'payment_refunded' as const }
        }
        if (transaction.status !== PaymentTransactionStatus.SUCCESS) {
          return { rejected: 'payment_not_successful' as const }
        }

        // Already activated (idempotent replay): return the linked subscription.
        if (transaction.subscriptionId) {
          const existing = await trx.subscription.findUnique({
            where: { id: transaction.subscriptionId },
          })
          if (existing) return { subscription: existing, alreadyActivated: true as const }
        }

        const plan = await trx.plan.findUnique({ where: { id: planId } })
        if (!plan || !plan.isActive) {
          return { rejected: 'plan_not_found' as const }
        }

        const business = await trx.business.findUnique({ where: { id: businessId } })

        // G2-D.4 coverage invariant: net-paid must cover the server-derived
        // required amount — never the amount paid redefining the price.
        const requiredCents = this.computeSubscriptionPriceCents(plan, billingCycle, business)
        const netPaidCents = transaction.amountCents - transaction.refundedAmountCents
        if (netPaidCents < requiredCents) {
          return { rejected: 'insufficient_coverage' as const, requiredCents, netPaidCents }
        }

        // G2-D.5 routing: a qualifying payment on a business that already has a
        // subscription renews/extends that row — never stack a second ACTIVE.
        // The check lives inside the claim transaction so a concurrent
        // activation-then-renewal pair resolves deterministically.
        const latestSubscription = await trx.subscription.findFirst({
          where: { businessId },
          orderBy: { endDate: 'desc' },
        })
        if (latestSubscription) {
          if (latestSubscription.status === SubscriptionStatus.SUSPENDED) {
            return { rejected: 'subscription_suspended' as const }
          }
          const renewed = await this.extendSubscriptionInTransaction(
            trx, transaction, latestSubscription, plan, billingCycle, requiredCents,
          )
          return { subscription: renewed, alreadyActivated: false as const, renewed: true as const, requiredCents }
        }

        // Calculate subscription dates
        const start = startDate || new Date()
        const { endDate, nextBillingDate } = this.calculateSubscriptionDates(start, billingCycle)

        const subscription = await trx.subscription.create({
          data: {
            businessId,
            planId,
            status: SubscriptionStatus.ACTIVE,
            amountCents: requiredCents,
            currency: transaction.currency,
            paymentMethod: transaction.paymentMethod,
            paymentReference: transaction.transactionId,
            startDate: start,
            endDate,
            nextBillingDate,
            isAutoRenew: true,
          },
        })

        // Atomic claim: exactly one execution links this payment.
        const claim = await trx.paymentTransaction.updateMany({
          where: { id: paymentTransactionId, subscriptionId: null },
          data: { subscriptionId: subscription.id },
        })
        if (claim.count === 0) {
          throw new ActivationLostError()
        }

        // Update business plan
        await trx.business.update({
          where: { id: businessId },
          data: { planId },
        })

        return { subscription, alreadyActivated: false as const, requiredCents }
      }))

      if ('rejected' in outcome) {
        return {
          success: false,
          error: outcome.rejected,
          ...('requiredCents' in outcome ? { requiredCents: outcome.requiredCents, netPaidCents: outcome.netPaidCents } : {}),
        }
      }

      // Log audit event
      if (!outcome.alreadyActivated) {
        const renewed = 'renewed' in outcome && outcome.renewed
        await this.logAuditEvent({
          eventType: renewed ? AuditEventType.SUBSCRIPTION_RENEWED : AuditEventType.SUBSCRIPTION_CREATED,
          businessId,
          subscriptionId: outcome.subscription.id,
          transactionId: paymentTransactionId,
          metadata: {
            planId,
            billingCycle,
            amountCents: (outcome as any).requiredCents,
          },
          timestamp: new Date(),
        })

        if (renewed) {
          await logBillingEvent({
            businessId,
            subscriptionId: outcome.subscription.id,
            paymentTransactionId,
            eventType: BillingEventType.SUBSCRIPTION_RENEWED,
            metadata: {
              billingCycle,
              amountCents: (outcome as any).requiredCents,
              currency: outcome.subscription.currency,
              newEndDate: outcome.subscription.endDate,
            },
          })
        }

        console.log(`[SubscriptionEngine] Subscription ${renewed ? 'renewed' : 'activated'}:`, {
          subscriptionId: outcome.subscription.id,
          businessId,
          planId,
        })
      }

      return {
        success: true,
        subscription: outcome.subscription,
        alreadyActivated: outcome.alreadyActivated,
        renewed: 'renewed' in outcome ? outcome.renewed : false,
      }
    } catch (error: any) {
      // A concurrent activation won the claim — converge on its subscription.
      if (error instanceof ActivationLostError) {
        const winner = await prisma.paymentTransaction.findUnique({
          where: { id: paymentTransactionId },
          select: { subscriptionId: true },
        })
        const subscription = winner?.subscriptionId
          ? await prisma.subscription.findUnique({ where: { id: winner.subscriptionId } })
          : null
        if (subscription) {
          return { success: true, subscription, alreadyActivated: true }
        }
      }
      console.error('[SubscriptionEngine] Activation error:', error)
      return {
        success: false,
        error: error.message,
      }
    }
  }

  /**
   * Renew an existing subscription after successful payment.
   * G2-D.5 hardened: coverage + status allow-list + atomic payment claim +
   * max(endDate, now) extension base — all inside one transaction.
   */
  static async renewSubscription(request: SubscriptionRenewalRequest) {
    const { subscriptionId, paymentTransactionId, billingCycle } = request

    try {
      // R5.1: retried once on SubscriptionConflictError (see activateSubscription).
      const outcome = await this.withSubscriptionConflictRetry(() => prisma.$transaction(async (trx) => {
        const subscription = await trx.subscription.findUnique({
          where: { id: subscriptionId },
          include: { plan: true },
        })
        if (!subscription) {
          return { rejected: 'subscription_not_found' as const }
        }

        const transaction = await trx.paymentTransaction.findUnique({
          where: { id: paymentTransactionId },
        })
        if (!transaction) {
          return { rejected: 'payment_not_found' as const }
        }
        if (transaction.businessId !== subscription.businessId) {
          return { rejected: 'tenant_mismatch' as const }
        }
        if (transaction.status === PaymentTransactionStatus.REFUNDED) {
          return { rejected: 'payment_refunded' as const }
        }
        if (transaction.status !== PaymentTransactionStatus.SUCCESS) {
          return { rejected: 'payment_not_successful' as const }
        }

        // Idempotent replay: payment already linked to this subscription.
        if (transaction.subscriptionId === subscriptionId) {
          return { subscription, alreadyRenewed: true as const }
        }
        if (transaction.subscriptionId) {
          return { rejected: 'payment_already_linked' as const }
        }

        if (subscription.status === SubscriptionStatus.SUSPENDED) {
          return { rejected: 'subscription_suspended' as const }
        }

        const business = await trx.business.findUnique({
          where: { id: subscription.businessId },
        })
        const cycle = billingCycle || this.inferBillingCycle(subscription)

        // G2-D.5: renewal uses the CURRENT authoritative plan price.
        const requiredCents = this.computeSubscriptionPriceCents(subscription.plan, cycle, business)
        const netPaidCents = transaction.amountCents - transaction.refundedAmountCents
        if (netPaidCents < requiredCents) {
          return { rejected: 'insufficient_coverage' as const, requiredCents, netPaidCents }
        }

        const renewed = await this.extendSubscriptionInTransaction(
          trx, transaction, subscription, subscription.plan, cycle, requiredCents,
        )
        return { subscription: renewed, alreadyRenewed: false as const, cycle, requiredCents }
      }))

      if ('rejected' in outcome) {
        return {
          success: false,
          error: outcome.rejected,
          ...('requiredCents' in outcome ? { requiredCents: outcome.requiredCents, netPaidCents: outcome.netPaidCents } : {}),
        }
      }

      if (!outcome.alreadyRenewed) {
        await this.logAuditEvent({
          eventType: AuditEventType.SUBSCRIPTION_RENEWED,
          businessId: outcome.subscription.businessId,
          subscriptionId,
          transactionId: paymentTransactionId,
          metadata: {
            billingCycle: (outcome as any).cycle,
            amountCents: (outcome as any).requiredCents,
            newEndDate: outcome.subscription.endDate,
          },
          timestamp: new Date(),
        })

        await logBillingEvent({
          businessId: outcome.subscription.businessId,
          subscriptionId,
          paymentTransactionId,
          eventType: BillingEventType.SUBSCRIPTION_RENEWED,
          metadata: {
            billingCycle: (outcome as any).cycle,
            amountCents: (outcome as any).requiredCents,
            currency: outcome.subscription.currency,
            newEndDate: outcome.subscription.endDate,
          },
        })
      }

      return {
        success: true,
        subscription: outcome.subscription,
        alreadyRenewed: outcome.alreadyRenewed,
      }
    } catch (error: any) {
      // A concurrent renewal won the claim — converge on its result.
      if (error instanceof ActivationLostError) {
        const winner = await prisma.paymentTransaction.findUnique({
          where: { id: paymentTransactionId },
          select: { subscriptionId: true },
        })
        const subscription = winner?.subscriptionId
          ? await prisma.subscription.findUnique({ where: { id: winner.subscriptionId } })
          : null
        if (subscription) {
          return { success: true, subscription, alreadyRenewed: true }
        }
      }
      console.error('[SubscriptionEngine] Renewal error:', error)
      return {
        success: false,
        error: error.message,
      }
    }
  }

  /**
   * D.5 shared renewal extension — runs inside the caller's transaction.
   * Claims the payment atomically (subscriptionId IS NULL → this sub), then
   * extends/reactivates the EXISTING row from max(endDate, now).
   */
  private static async extendSubscriptionInTransaction(
    trx: Prisma.TransactionClient,
    transaction: PaymentTransaction,
    subscription: Pick<Subscription, 'id' | 'endDate' | 'status'>,
    plan: { id: string },
    billingCycle: BillingCycle,
    requiredCents: number,
  ) {
    // Atomic claim: exactly one execution links this payment to the sub.
    const claim = await trx.paymentTransaction.updateMany({
      where: { id: transaction.id, subscriptionId: null },
      data: { subscriptionId: subscription.id },
    })
    if (claim.count === 0) {
      throw new ActivationLostError()
    }

    const now = new Date()
    const base = subscription.endDate > now ? subscription.endDate : now
    const { endDate, nextBillingDate } = this.calculateSubscriptionDates(base, billingCycle)

    // R5.1 CAS: the extension is applied only if the subscription still
    // matches the state this transaction read (status + endDate). A
    // concurrent renewal, expiry transition, cancel or suspend changes at
    // least one of those fields, so the loser's update matches zero rows,
    // the transaction rolls back (payment claim undone) and the caller
    // retries against fresh state.
    const claimSub = await trx.subscription.updateMany({
      where: {
        id: subscription.id,
        status: subscription.status,
        endDate: subscription.endDate,
      },
      data: {
        status: SubscriptionStatus.ACTIVE,
        planId: plan.id,
        amountCents: requiredCents,
        currency: transaction.currency,
        paymentMethod: transaction.paymentMethod,
        paymentReference: transaction.transactionId,
        endDate,
        nextBillingDate,
        isAutoRenew: true,
      },
    })
    if (claimSub.count === 0) {
      throw new SubscriptionConflictError(subscription.id)
    }

    return trx.subscription.findUniqueOrThrow({
      where: { id: subscription.id },
    })
  }

  /**
   * Cancel a subscription
   */
  static async cancelSubscription(subscriptionId: string, userId?: string, reason?: string) {
    try {
      const subscription = await prisma.subscription.findUnique({
        where: { id: subscriptionId },
      })

      if (!subscription) {
        throw new Error('Subscription not found')
      }

      // R5.1 CAS: cancel only while the row still matches the read state.
      // A concurrent renewal/cancel/suspend/expiry transition makes this
      // match zero rows — return an explicit conflict instead of silently
      // overwriting newer state (e.g. a just-paid extension).
      const cancelClaim = await prisma.subscription.updateMany({
        where: {
          id: subscriptionId,
          status: subscription.status,
          endDate: subscription.endDate,
        },
        data: {
          status: SubscriptionStatus.CANCELLED,
          isAutoRenew: false,
        },
      })
      if (cancelClaim.count === 0) {
        return {
          success: false,
          error: 'subscription_concurrently_modified',
        }
      }
      const updatedSubscription = await prisma.subscription.findUniqueOrThrow({
        where: { id: subscriptionId },
      })

      await this.logAuditEvent({
        eventType: AuditEventType.SUBSCRIPTION_CANCELLED,
        businessId: subscription.businessId,
        subscriptionId,
        userId,
        metadata: { reason },
        timestamp: new Date(),
      })

      // Ledger entry for cancellation (non-monetary but financially relevant lifecycle event)
      await logBillingEvent({
        businessId: subscription.businessId,
        subscriptionId,
        eventType: BillingEventType.SUBSCRIPTION_CANCELLED,
        metadata: { reason },
      })

      console.log('[SubscriptionEngine] Subscription cancelled:', subscriptionId)

      return {
        success: true,
        subscription: updatedSubscription,
      }
    } catch (error: any) {
      console.error('[SubscriptionEngine] Cancellation error:', error)
      return {
        success: false,
        error: error.message,
      }
    }
  }

  /**
   * Suspend a subscription (manual admin action)
   */
  static async suspendSubscription(subscriptionId: string, reason: string, userId?: string) {
    try {
      const subscription = await prisma.subscription.findUnique({
        where: { id: subscriptionId },
      })

      if (!subscription) {
        throw new Error('Subscription not found')
      }

      // R5.1 CAS: same read-state guard as cancelSubscription.
      const suspendClaim = await prisma.subscription.updateMany({
        where: {
          id: subscriptionId,
          status: subscription.status,
          endDate: subscription.endDate,
        },
        data: {
          status: SubscriptionStatus.SUSPENDED,
        },
      })
      if (suspendClaim.count === 0) {
        return {
          success: false,
          error: 'subscription_concurrently_modified',
        }
      }
      const updatedSubscription = await prisma.subscription.findUniqueOrThrow({
        where: { id: subscriptionId },
      })

      await this.logAuditEvent({
        eventType: AuditEventType.SUBSCRIPTION_SUSPENDED,
        businessId: subscription.businessId,
        subscriptionId,
        userId,
        metadata: { reason },
        timestamp: new Date(),
      })

      console.log('[SubscriptionEngine] Subscription suspended:', subscriptionId)

      return {
        success: true,
        subscription: updatedSubscription,
      }
    } catch (error: any) {
      console.error('[SubscriptionEngine] Suspension error:', error)
      return {
        success: false,
        error: error.message,
      }
    }
  }

  /**
   * Check and update expired subscriptions (run via cron)
   */
  static async processExpiredSubscriptions() {
    try {
      const now = new Date()

      // Find subscriptions that have expired
      const expiredSubscriptions = await prisma.subscription.findMany({
        where: {
          status: SubscriptionStatus.ACTIVE,
          endDate: {
            lt: now,
          },
        },
      })

      // GRACE_PERIOD subscriptions whose grace window has lapsed → EXPIRED.
      // Without this, grace-period rows are never re-scanned and stall forever.
      const graceExpired = await prisma.subscription.findMany({
        where: {
          status: SubscriptionStatus.GRACE_PERIOD,
          endDate: {
            lt: new Date(now.getTime() - 3 * 24 * 60 * 60 * 1000),
          },
        },
      })

      let processed = 0
      let graceExpiredCount = 0

      for (const subscription of graceExpired) {
        // R5.1 CAS: transition only if the row still matches the state read
        // above. A concurrent renewal (status/endDate change), another cron
        // invoker, or a cancel/suspend makes this match zero rows — skip
        // silently instead of double-auditing or clobbering newer state.
        const transitioned = await prisma.subscription.updateMany({
          where: {
            id: subscription.id,
            status: SubscriptionStatus.GRACE_PERIOD,
            endDate: subscription.endDate,
          },
          data: { status: SubscriptionStatus.EXPIRED },
        })
        if (transitioned.count === 0) continue
        graceExpiredCount++

        await this.logAuditEvent({
          eventType: AuditEventType.SUBSCRIPTION_EXPIRED,
          businessId: subscription.businessId,
          subscriptionId: subscription.id,
          metadata: { gracePeriodExpired: true },
          timestamp: now,
        })

        await logBillingEvent({
          businessId: subscription.businessId,
          subscriptionId: subscription.id,
          eventType: BillingEventType.SUBSCRIPTION_EXPIRED,
          metadata: { gracePeriodExpired: true },
          occurredAt: now,
        })
      }

      console.log(`[SubscriptionEngine] Processing ${expiredSubscriptions.length} expired subscriptions`)

      for (const subscription of expiredSubscriptions) {
        // Move to grace period first (e.g., 3 days)
        const gracePeriodEnd = new Date(subscription.endDate)
        gracePeriodEnd.setDate(gracePeriodEnd.getDate() + 3)

        // R5.1 CAS: claim the row only while it still matches the read
        // state (ACTIVE + same endDate). A renewal that committed between
        // the findMany and this update changes endDate/status → count 0 →
        // the paid subscription is never dragged back to GRACE/EXPIRED.
        const targetStatus = now < gracePeriodEnd
          ? SubscriptionStatus.GRACE_PERIOD
          : SubscriptionStatus.EXPIRED

        const transitioned = await prisma.subscription.updateMany({
          where: {
            id: subscription.id,
            status: SubscriptionStatus.ACTIVE,
            endDate: subscription.endDate,
          },
          data: { status: targetStatus },
        })
        if (transitioned.count === 0) continue
        processed++

        if (now < gracePeriodEnd) {
          await this.logAuditEvent({
            eventType: AuditEventType.SUBSCRIPTION_EXPIRED,
            businessId: subscription.businessId,
            subscriptionId: subscription.id,
            metadata: { gracePeriodEnd },
            timestamp: now,
          })

          // Ledger entry for expiry entering grace period
          await logBillingEvent({
            businessId: subscription.businessId,
            subscriptionId: subscription.id,
            eventType: BillingEventType.SUBSCRIPTION_EXPIRED,
            metadata: { gracePeriodEnd },
            occurredAt: now,
          })
        } else {
          // Grace period over — row already transitioned to EXPIRED above.
          await this.logAuditEvent({
            eventType: AuditEventType.SUBSCRIPTION_EXPIRED,
            businessId: subscription.businessId,
            subscriptionId: subscription.id,
            metadata: { gracePeriodExpired: true },
            timestamp: now,
          })

          // Ledger entry for final expiry
          await logBillingEvent({
            businessId: subscription.businessId,
            subscriptionId: subscription.id,
            eventType: BillingEventType.SUBSCRIPTION_EXPIRED,
            metadata: { gracePeriodExpired: true },
            occurredAt: now,
          })
        }
      }

      return {
        success: true,
        processed,
        graceExpired: graceExpiredCount,
      }
    } catch (error: any) {
      console.error('[SubscriptionEngine] Process expired error:', error)
      return {
        success: false,
        error: error.message,
      }
    }
  }

  /**
   * Calculate subscription end date and next billing date
   */
  /**
   * G2-D.4: canonical server-side subscription price — the same computation
   * used at payment initiation (plan price × billing-cycle multiplier −
   * founding member discount). Shared by initiate-payment and activation so
   * the required amount can never drift between the two.
   */
  static computeSubscriptionPriceCents(
    plan: { priceCents: number; annualPriceCents: number | null },
    billingCycle: BillingCycle,
    business?: { isFoundingMember: boolean; foundingDiscountPercent: number | null } | null
  ): number {
    let amountCents = plan.priceCents
    if (billingCycle === BillingCycle.ANNUAL && plan.annualPriceCents) {
      amountCents = plan.annualPriceCents
    } else if (billingCycle === BillingCycle.QUARTERLY) {
      amountCents = plan.priceCents * 3
    } else if (billingCycle === BillingCycle.SEMI_ANNUAL) {
      amountCents = plan.priceCents * 6
    }
    if (business?.isFoundingMember) {
      const discountPercent = business.foundingDiscountPercent || 50
      amountCents = Math.round(amountCents * (1 - discountPercent / 100))
    }
    return amountCents
  }

  private static calculateSubscriptionDates(startDate: Date, cycle: BillingCycle) {
    const start = new Date(startDate)
    const endDate = new Date(start)
    const nextBillingDate = new Date(start)

    switch (cycle) {
      case BillingCycle.MONTHLY:
        endDate.setMonth(endDate.getMonth() + 1)
        nextBillingDate.setMonth(nextBillingDate.getMonth() + 1)
        break
      case BillingCycle.QUARTERLY:
        endDate.setMonth(endDate.getMonth() + 3)
        nextBillingDate.setMonth(nextBillingDate.getMonth() + 3)
        break
      case BillingCycle.SEMI_ANNUAL:
        endDate.setMonth(endDate.getMonth() + 6)
        nextBillingDate.setMonth(nextBillingDate.getMonth() + 6)
        break
      case BillingCycle.ANNUAL:
        endDate.setFullYear(endDate.getFullYear() + 1)
        nextBillingDate.setFullYear(nextBillingDate.getFullYear() + 1)
        break
      default:
        // Default to monthly
        endDate.setMonth(endDate.getMonth() + 1)
        nextBillingDate.setMonth(nextBillingDate.getMonth() + 1)
    }

    return { endDate, nextBillingDate }
  }

  /**
   * Infer billing cycle from subscription dates
   */
  private static inferBillingCycle(subscription: any): BillingCycle {
    const start = new Date(subscription.startDate)
    const end = new Date(subscription.endDate)
    const diffMonths = (end.getFullYear() - start.getFullYear()) * 12 + (end.getMonth() - start.getMonth())

    if (diffMonths === 1) return BillingCycle.MONTHLY
    if (diffMonths === 3) return BillingCycle.QUARTERLY
    if (diffMonths === 6) return BillingCycle.SEMI_ANNUAL
    if (diffMonths === 12) return BillingCycle.ANNUAL

    return BillingCycle.MONTHLY // default
  }

  /**
   * R5.1: run a subscription transaction, retrying exactly once when a CAS
   * guard reports SubscriptionConflictError. The retry re-reads fresh
   * subscription state inside a new transaction; the payment claim is
   * re-attempted because the rolled-back attempt never committed it.
   * A second conflict propagates to the caller's error handling.
   */
  private static async withSubscriptionConflictRetry<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn()
    } catch (error) {
      if (!(error instanceof SubscriptionConflictError)) throw error
      return fn()
    }
  }

  /**
   * Log audit event (store in ActivityLog or dedicated AuditLog table)
   */
  private static async logAuditEvent(entry: AuditLogEntry) {
    try {
      // Store in ActivityLog for now (or create dedicated AuditLog model)
      // ActivityLog schema: id, businessId, actorId, action, details, createdAt
      const details = JSON.stringify({
        eventType: entry.eventType,
        subscriptionId: entry.subscriptionId,
        transactionId: entry.transactionId,
        ...entry.metadata,
      })

      await prisma.activityLog.create({
        data: {
          businessId: entry.businessId,
          actorId: entry.userId || null,
          action: entry.eventType,
          details,
          createdAt: entry.timestamp,
        },
      })
    } catch (error) {
      console.error('[SubscriptionEngine] Audit log error:', error)
      // Don't throw - audit failure shouldn't break subscription operations
    }
  }
}

class ActivationLostError extends Error {}

/**
 * R5.1: thrown inside an activation/renewal transaction when the CAS guard
 * on the target subscription matched zero rows — a concurrent writer
 * (renewal, expiry worker, cancel, suspend) changed status/endDate between
 * this transaction's read and its conditional update. The transaction
 * rolls back (including the payment claim) and the caller retries once
 * against fresh state; a second conflict surfaces as an explicit error.
 */
class SubscriptionConflictError extends Error {
  constructor(subscriptionId: string) {
    super(`subscription_concurrently_modified:${subscriptionId}`)
    this.name = 'SubscriptionConflictError'
  }
}
