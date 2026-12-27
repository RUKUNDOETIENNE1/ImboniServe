/**
 * API: Verify Subscription Payment
 * Check payment status and activate subscription if successful
 */

import type { NextApiRequest, NextApiResponse } from 'next'
import { getServerSession } from 'next-auth'
import { authOptions } from '../auth/[...nextauth]'
import { prisma } from '@/lib/prisma'
import { PaymentProviderFactory } from '@/lib/payments/providers'
import { PaymentProviderType, TransactionStatus, BillingCycle } from '@/lib/payments/types'
import { PaymentTransactionStatus } from '@prisma/client'
import { SubscriptionEngine } from '@/lib/payments/subscription.engine'
import { CommissionAccrualService } from '@/lib/services/commission-accrual.service'
import { logBillingEvent } from '@/lib/services/billing-ledger.service'
import { BillingEventType } from '@prisma/client'
import { ensurePaymentLedgerEvent } from '@/lib/services/payment-ledger-events.service'

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' })
  }

  try {
    // Authenticate user
    const session = await getServerSession(req, res, authOptions)
    if (!session?.user) {
      return res.status(401).json({ error: 'Unauthorized' })
    }

    const userId = (session.user as any).id
    if (!userId) {
      return res.status(401).json({ error: 'User ID not found' })
    }

    const { transactionId } = req.body

    if (!transactionId) {
      return res.status(400).json({ error: 'Missing transactionId' })
    }

    // Get transaction
    const transaction = await prisma.paymentTransaction.findUnique({
      where: { id: transactionId },
      include: { business: true },
    })

    if (!transaction) {
      return res.status(404).json({ error: 'Transaction not found' })
    }

    // Verify user owns this business
    const user = await prisma.user.findUnique({
      where: { id: userId },
      include: { ownedBusinesses: true },
    })

    const ownsBusinesss = user?.ownedBusinesses.some((b) => b.id === transaction.businessId)
    if (!ownsBusinesss) {
      return res.status(403).json({ error: 'Forbidden' })
    }

    // If already completed: heal the accrual gap when linked, and — G2-D.4 —
    // self-heal the activation gap when the webhook recorded SUCCESS but the
    // subscription was never created.
    if (transaction.status === PaymentTransactionStatus.SUCCESS) {
      if (!transaction.subscriptionId && transaction.gateway === 'INTOUCH') {
        const healed = await healActivation(transaction, res)
        if (healed) return healed
      }
      if (transaction.subscriptionId && transaction.gateway === 'INTOUCH') {
        try {
          await CommissionAccrualService.accrueForPayment(transaction.id)
        } catch (accrualError) {
          console.error('[Subscription Payment] Commission accrual failed:', accrualError)
        }
      }
      return res.status(200).json({
        success: true,
        status: PaymentTransactionStatus.SUCCESS,
        message: 'Payment already completed',
        subscriptionId: transaction.subscriptionId,
      })
    }

    // If already failed, return failure
    if (transaction.status === PaymentTransactionStatus.FAILED || transaction.status === PaymentTransactionStatus.CANCELLED) {
      return res.status(200).json({
        success: false,
        status: transaction.status,
        message: 'Payment failed or cancelled',
      })
    }

    // For InTouch: Status comes via webhook, just check current database status
    // For other providers: Call provider API to verify
    let currentStatus: PaymentTransactionStatus = transaction.status as PaymentTransactionStatus

    if (transaction.gateway === 'INTOUCH') {
      // G2-D.4: poll the real provider status endpoint (lost-webhook
      // recovery) — the provider stub previously returned a static
      // "wait for callback" and could never heal a PENDING payment.
      console.log('[Subscription Payment] InTouch - querying provider status:', {
        transactionId: transaction.id,
        currentStatus: transaction.status,
      })

      const provider = PaymentProviderFactory.getProvider(PaymentProviderType.INTOUCH)
      const verificationResponse = await provider.verifyPayment({
        transactionId: transaction.transactionId,
        providerReference: (transaction.rawCallback as any)?.transactionid
          ? String((transaction.rawCallback as any).transactionid)
          : undefined,
      })

      const mappedStatus = mapTransactionStatus(verificationResponse.status)

      if (mappedStatus !== transaction.status) {
        // D.3 invariant: a refund is never resurrected by a later status.
        if (
          transaction.status === PaymentTransactionStatus.REFUNDED &&
          mappedStatus !== PaymentTransactionStatus.REFUNDED
        ) {
          currentStatus = PaymentTransactionStatus.REFUNDED
        } else {
          await prisma.paymentTransaction.update({
            where: { id: transaction.id },
            data: {
              status: mappedStatus,
              paidAt: mappedStatus === PaymentTransactionStatus.SUCCESS
                ? (verificationResponse.paidAt ?? new Date())
                : transaction.paidAt,
              rawStatus: {
                ...(transaction.rawStatus as any),
                verifyPoll: { ...verificationResponse.metadata, polledAt: new Date().toISOString() },
              },
            },
          })
          await ensurePaymentLedgerEvent(transaction.id, mappedStatus, {
            source: 'subscriptions/verify-payment',
            provider: transaction.gateway,
          })
          currentStatus = mappedStatus
          transaction.status = mappedStatus
        }
      } else {
        currentStatus = transaction.status
      }
    } else {
      // Other providers: call verification API
      let providerType: PaymentProviderType
      if (transaction.gateway === 'IREMBO_PAY') {
        providerType = PaymentProviderType.IREMBO_PAY
      } else {
        return res.status(400).json({ error: 'Unknown payment gateway' })
      }

      const provider = PaymentProviderFactory.getProvider(providerType)

      const verificationResponse = await provider.verifyPayment({
        transactionId: transaction.transactionId,
        providerReference: transaction.referenceId || undefined,
      })

      console.log('[Subscription Payment] Verification result:', {
        transactionId: transaction.id,
        status: verificationResponse.status,
        success: verificationResponse.success,
      })

      // Update transaction status — R8.2: SUCCESS and REFUNDED are terminal;
      // a stale provider response must never regress them (mirrors the
      // INTOUCH branch's REFUNDED invariant, extended to SUCCESS).
      const mappedStatus = mapTransactionStatus(verificationResponse.status)
      const txStatus = transaction.status as PaymentTransactionStatus
      const isTerminal =
        txStatus === PaymentTransactionStatus.SUCCESS ||
        txStatus === PaymentTransactionStatus.REFUNDED
      if (isTerminal && mappedStatus !== txStatus) {
        console.log('[Subscription Payment] Ignoring stale provider status on terminal transaction:', {
          transactionId: transaction.id,
          current: transaction.status,
          incoming: mappedStatus,
        })
        currentStatus = transaction.status
      } else {
        await prisma.paymentTransaction.update({
          where: { id: transaction.id },
          data: {
            status: mappedStatus,
            paidAt: verificationResponse.paidAt,
            rawStatus: verificationResponse.metadata,
          },
        })

        await ensurePaymentLedgerEvent(transaction.id, mappedStatus, {
          source: 'subscriptions/verify-payment',
          provider: transaction.gateway,
        })

        currentStatus = mappedStatus
      }
    }

    // If payment successful, activate subscription
    if (currentStatus === PaymentTransactionStatus.SUCCESS) {
      const rawRequest = transaction.rawRequest as any
      const planId = rawRequest?.planId
      const billingCycle = rawRequest?.billingCycle || BillingCycle.MONTHLY

      if (!planId) {
        return res.status(400).json({ error: 'Plan ID not found in transaction' })
      }

      // Activate subscription
      const activationResult = await SubscriptionEngine.activateSubscription({
        businessId: transaction.businessId,
        planId,
        paymentTransactionId: transaction.id,
        billingCycle,
      })

      if (!activationResult.success) {
        // G2-D.4: insufficient coverage is a 422-style rejection, not a 500
        if (activationResult.error === 'insufficient_coverage') {
          return res.status(422).json({
            success: false,
            error: 'Payment does not cover the required subscription amount',
            code: 'INSUFFICIENT_COVERAGE',
            requiredCents: (activationResult as any).requiredCents,
            netPaidCents: (activationResult as any).netPaidCents,
          })
        }
        return res.status(500).json({
          success: false,
          error: activationResult.error || 'Subscription activation failed',
        })
      }

      if (!activationResult.alreadyActivated && !(activationResult as any).renewed) {
        await logBillingEvent({
          businessId: transaction.businessId,
          subscriptionId: activationResult.subscription?.id,
          paymentTransactionId: transaction.id,
          eventType: BillingEventType.SUBSCRIPTION_ACTIVATED,
          metadata: { planId, billingCycle },
        })
      }

      // Commission accrual — money follows the activated subscription.
      // Idempotent; a webhook that already accrued is a no-op here.
      if (transaction.gateway === 'INTOUCH' && activationResult.subscription?.id) {
        try {
          await CommissionAccrualService.accrueForPayment(transaction.id)
        } catch (accrualError) {
          console.error('[Subscription Payment] Commission accrual failed:', accrualError)
        }
      }

      return res.status(200).json({
        success: true,
        status: PaymentTransactionStatus.SUCCESS,
        message: 'Payment successful. Subscription activated.',
        subscriptionId: activationResult.subscription?.id,
        subscription: activationResult.subscription,
      })
    } else if (currentStatus === PaymentTransactionStatus.PENDING || currentStatus === PaymentTransactionStatus.PROCESSING) {
      await logBillingEvent({
        businessId: transaction.businessId,
        paymentTransactionId: transaction.id,
        eventType: BillingEventType.PAYMENT_PROCESSING,
      })
      return res.status(200).json({
        success: false,
        status: PaymentTransactionStatus.PROCESSING,
        message: 'Payment is still processing. Please check again shortly.',
      })
    } else {
      return res.status(200).json({
        success: false,
        status: currentStatus,
        message: 'Payment verification failed or still pending',
      })
    }
  } catch (error: any) {
    console.error('[Subscription Payment Verification] Error:', error)
    return res.status(500).json({ error: error.message || 'Internal server error' })
  }
}

/**
 * G2-D.4 activation self-heal: run the canonical engine on a SUCCESS InTouch
 * transaction that has no linked subscription. Returns true when the heal
 * produced a response (activation or rejection); false to fall through to
 * the standard "already completed" reply.
 */
async function healActivation(
  transaction: { id: string; businessId: string; rawRequest: any },
  res: NextApiResponse
): Promise<boolean> {
  const rawRequest = (transaction.rawRequest as any) || {}
  const planId = rawRequest.planId
  const billingCycle = rawRequest.billingCycle || BillingCycle.MONTHLY
  if (!planId) return false

  const activationResult = await SubscriptionEngine.activateSubscription({
    businessId: transaction.businessId,
    planId,
    paymentTransactionId: transaction.id,
    billingCycle,
  })

  if (!activationResult.success) {
    if (activationResult.error === 'insufficient_coverage') {
      res.status(422).json({
        success: false,
        error: 'Payment does not cover the required subscription amount',
        code: 'INSUFFICIENT_COVERAGE',
        requiredCents: (activationResult as any).requiredCents,
        netPaidCents: (activationResult as any).netPaidCents,
      })
      return true
    }
    console.error('[Subscription Payment] Activation self-heal failed:', activationResult.error)
    return false
  }

  if (!activationResult.alreadyActivated && !(activationResult as any).renewed) {
    await logBillingEvent({
      businessId: transaction.businessId,
      subscriptionId: activationResult.subscription?.id,
      paymentTransactionId: transaction.id,
      eventType: BillingEventType.SUBSCRIPTION_ACTIVATED,
      metadata: { planId, billingCycle, healedVia: 'verify-payment' },
    })
  }

  try {
    await CommissionAccrualService.accrueForPayment(transaction.id)
  } catch (accrualError) {
    console.error('[Subscription Payment] Commission accrual failed:', accrualError)
  }

  res.status(200).json({
    success: true,
    status: PaymentTransactionStatus.SUCCESS,
    message: 'Payment completed. Subscription activated.',
    subscriptionId: activationResult.subscription?.id,
  })
  return true
}

// Helper to map TransactionStatus to Prisma PaymentTransactionStatus
function mapTransactionStatus(status: TransactionStatus): PaymentTransactionStatus {
    switch (status) {
      case TransactionStatus.SUCCESS:
        return PaymentTransactionStatus.SUCCESS
      case TransactionStatus.PROCESSING:
        return PaymentTransactionStatus.PROCESSING
      case TransactionStatus.FAILED:
        return PaymentTransactionStatus.FAILED
      case TransactionStatus.CANCELLED:
        return PaymentTransactionStatus.CANCELLED
      case TransactionStatus.REFUNDED:
        return PaymentTransactionStatus.REFUNDED
      default:
        return PaymentTransactionStatus.PENDING
    }
}
