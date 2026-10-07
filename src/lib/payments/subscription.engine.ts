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
import { SubscriptionStatus, PaymentTransactionStatus, BillingEventType } from '@prisma/client'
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
      const outcome = await prisma.$transaction(async (trx) => {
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
      })

      if ('rejected' in outcome) {
        return {
          success: false,
          error: outcome.rejected,
          ...('requiredCents' in outcome ? { requiredCents: outcome.requiredCents, netPaidCents: outcome.netPaidCents } : {}),
        }
      }

      // Log audit event
      if (!outcome.alreadyActivated) {
        await this.logAuditEvent({
          eventType: AuditEventType.SUBSCRIPTION_CREATED,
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

        console.log('[SubscriptionEngine] Subscription activated:', {
          subscriptionId: outcome.subscription.id,
          businessId,
          planId,
        })
      }

      return {
        success: true,
        subscription: outcome.subscription,
        alreadyActivated: outcome.alreadyActivated,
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
   * Renew an existing subscription after successful payment
   */
  static async renewSubscription(request: SubscriptionRenewalRequest) {
    const { subscriptionId, paymentTransactionId, billingCycle } = request

    try {
      // Get existing subscription
      const subscription = await prisma.subscription.findUnique({
        where: { id: subscriptionId },
        include: { business: true, plan: true },
      })

      if (!subscription) {
        throw new Error('Subscription not found')
      }

      // Verify payment transaction
      const transaction = await prisma.paymentTransaction.findUnique({
        where: { id: paymentTransactionId },
      })

      if (!transaction) {
        throw new Error('Payment transaction not found')
      }

      if (transaction.status !== PaymentTransactionStatus.SUCCESS) {
        throw new Error('Payment transaction not completed')
      }

      if (transaction.businessId !== subscription.businessId) {
        throw new Error('Payment transaction does not belong to this business')
      }

      // Calculate new dates from current end date
      const cycle = billingCycle || this.inferBillingCycle(subscription)
      const { endDate, nextBillingDate } = this.calculateSubscriptionDates(subscription.endDate, cycle)

      // Update subscription
      const updatedSubscription = await prisma.subscription.update({
        where: { id: subscriptionId },
        data: {
          status: SubscriptionStatus.ACTIVE,
          endDate,
          nextBillingDate,
          updatedAt: new Date(),
        },
      })

      // Link transaction to subscription
      await prisma.paymentTransaction.update({
        where: { id: paymentTransactionId },
        data: { subscriptionId },
      })

      // Log audit event
      await this.logAuditEvent({
        eventType: AuditEventType.SUBSCRIPTION_RENEWED,
        businessId: subscription.businessId,
        subscriptionId,
        transactionId: paymentTransactionId,
        metadata: {
          billingCycle: cycle,
          amountCents: transaction.amountCents,
          newEndDate: endDate,
        },
        timestamp: new Date(),
      })

      // Ledger entry for renewal (money-impacting lifecycle event)
      await logBillingEvent({
        businessId: subscription.businessId,
        subscriptionId,
        paymentTransactionId,
        eventType: BillingEventType.SUBSCRIPTION_RENEWED,
        metadata: { billingCycle: cycle, amountCents: transaction.amountCents, newEndDate: endDate },
      })

      console.log('[SubscriptionEngine] Subscription renewed:', {
        subscriptionId,
        newEndDate: endDate,
      })

      return {
        success: true,
        subscription: updatedSubscription,
      }
    } catch (error: any) {
      console.error('[SubscriptionEngine] Renewal error:', error)
      return {
        success: false,
        error: error.message,
      }
    }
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

      const updatedSubscription = await prisma.subscription.update({
        where: { id: subscriptionId },
        data: {
          status: SubscriptionStatus.CANCELLED,
          isAutoRenew: false,
          updatedAt: new Date(),
        },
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

      const updatedSubscription = await prisma.subscription.update({
        where: { id: subscriptionId },
        data: {
          status: SubscriptionStatus.SUSPENDED,
          updatedAt: new Date(),
        },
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

      console.log(`[SubscriptionEngine] Processing ${expiredSubscriptions.length} expired subscriptions`)

      for (const subscription of expiredSubscriptions) {
        // Move to grace period first (e.g., 3 days)
        const gracePeriodEnd = new Date(subscription.endDate)
        gracePeriodEnd.setDate(gracePeriodEnd.getDate() + 3)

        if (now < gracePeriodEnd) {
          await prisma.subscription.update({
            where: { id: subscription.id },
            data: { status: SubscriptionStatus.GRACE_PERIOD },
          })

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
          // Grace period over, mark as expired
          await prisma.subscription.update({
            where: { id: subscription.id },
            data: { status: SubscriptionStatus.EXPIRED },
          })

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
        processed: expiredSubscriptions.length,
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
