import type { NextApiRequest, NextApiResponse } from 'next'
import { prisma } from '@/lib/prisma'
import { PaymentProviderFactory } from '@/lib/payments/providers'
import { PaymentProviderType } from '@/lib/payments/types'
import { PaymentTransactionStatus, BillingEventType } from '@prisma/client'
import { logBillingEvent } from '@/lib/services/billing-ledger.service'
import { PaymentCompletionService } from '@/lib/services/payment-completion.service'

/**
 * MTN MoMo / InTouch payment callback.
 *
 * R6.1 hardening:
 * - Subscription state is owned exclusively by SubscriptionEngine
 *   (activateSubscription via verify-payment / webhooks/intouch). This
 *   route previously performed an unconditional +30d subscription write
 *   whenever transaction.subscriptionId was set — replaying the callback
 *   extended the subscription indefinitely and could resurrect
 *   CANCELLED/SUSPENDED rows or reset cycle-correct endDates. Removed.
 * - The transaction status write is now a CAS on the read status and
 *   never regresses terminal states (SUCCESS/REFUNDED) or clears paidAt.
 * - Billing events fire only on an actual status transition, so provider
 *   retries cannot duplicate PAYMENT_SUCCESS records.
 * - Payment authenticity is unchanged: status always comes from the
 *   server-side provider verification (InTouch getPaymentStatus), never
 *   from client-supplied claims. MTN MoMo/IntoTouch callbacks carry no
 *   provider signature; the referenceId + provider re-query is the
 *   supported verification mechanism.
 */
export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' })
  }

  try {
    const { referenceId } = req.body

    if (!referenceId) {
      return res.status(400).json({ error: 'Missing referenceId' })
    }

    // MTN MoMo is routed through InTouch provider abstraction
    const provider = PaymentProviderFactory.getProvider(PaymentProviderType.INTOUCH)
    const verificationResult = await provider.verifyPayment({ transactionId: referenceId })

    const transaction = await prisma.paymentTransaction.findFirst({
      where: {
        referenceId
      }
    })

    if (!transaction) {
      console.error('Transaction not found for referenceId:', referenceId)
      return res.status(404).json({ error: 'Transaction not found' })
    }

    // Map provider status to canonical enum
    const newStatus = verificationResult.status as PaymentTransactionStatus

    // CAS status update: never overwrite terminal states and never regress
    // a committed SUCCESS/REFUNDED back to PENDING/FAILED on a stale read.
    const terminal =
      transaction.status === PaymentTransactionStatus.SUCCESS ||
      transaction.status === PaymentTransactionStatus.REFUNDED

    let transitioned = false
    if (!terminal && newStatus !== transaction.status) {
      const claim = await prisma.paymentTransaction.updateMany({
        where: { id: transaction.id, status: transaction.status },
        data: {
          status: newStatus,
          rawStatus: verificationResult.metadata as any,
          updatedAt: new Date(),
          paidAt: newStatus === PaymentTransactionStatus.SUCCESS
            ? new Date()
            : transaction.paidAt,
        }
      })
      transitioned = claim.count > 0
    }

    if (newStatus === PaymentTransactionStatus.SUCCESS) {
      // Check if this transaction is associated with a sale (order payment)
      const sale = await prisma.sale.findFirst({
        where: { paymentTransactionId: transaction.id },
      })

      if (sale) {
        // Delegate all post-payment side effects to canonical PaymentCompletionService
        // This handles: sale status update, dining slip, guest recognition, notification,
        // broadcast, ledger entry, audit log, order token
        // Phase 3R — P2-2: propagate completion failure as 500 so the
        // provider retries rather than leaving the sale unpaid with a
        // SUCCESS transaction. PaymentCompletionService is idempotent.
        try {
          await PaymentCompletionService.onPaymentSuccess(
            transaction.id,
            sale.id,
            { source: 'mtn-momo-callback' }
          )
        } catch (error) {
          console.error('MTN MoMo callback: PaymentCompletionService error:', error)
          return res.status(500).json({ error: 'Payment completion failed' })
        }
      } else if (transitioned) {
        // Subscription/other payments: log the billing event exactly once,
        // on the transition that recorded SUCCESS.
        await logBillingEvent({
          businessId: transaction.businessId,
          paymentTransactionId: transaction.id,
          eventType: BillingEventType.PAYMENT_SUCCESS,
          metadata: { source: 'payments/mtn-momo/callback', referenceId, provider: 'INTOUCH' },
        })
      }
    } else if (transitioned) {
      // Non-success transition: log billing event once per actual transition.
      const eventType = newStatus === PaymentTransactionStatus.FAILED
        ? BillingEventType.PAYMENT_FAILED
        : BillingEventType.PAYMENT_PROCESSING

      await logBillingEvent({
        businessId: transaction.businessId,
        paymentTransactionId: transaction.id,
        eventType,
        metadata: { source: 'payments/mtn-momo/callback', referenceId, provider: 'INTOUCH' },
      })
    }

    return res.status(200).json({ success: true })
  } catch (error) {
    console.error('MTN MoMo callback error:', error)
    return res.status(500).json({ error: 'Internal server error' })
  }
}
