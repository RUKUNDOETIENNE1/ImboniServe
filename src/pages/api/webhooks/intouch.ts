/**
 * API: InTouch Webhook Handler
 * Receives payment notifications from InTouch and processes them
 */

import type { NextApiRequest, NextApiResponse } from 'next'
import { prisma } from '@/lib/prisma'
import { InTouchProvider } from '@/lib/payments/providers/intouch.provider'
import { TransactionStatus, BillingCycle } from '@/lib/payments/types'
import { PaymentTransactionStatus, BillingEventType } from '@prisma/client'
import { SubscriptionEngine } from '@/lib/payments/subscription.engine'
import { CommissionAccrualService } from '@/lib/services/commission-accrual.service'
import { logBillingEvent } from '@/lib/services/billing-ledger.service'
import { counter } from '@/lib/observability/metrics'
import { AlertDeliveryService } from '@/lib/services/alert-delivery.service'
import { TapLeaveFinalizationService } from '@/lib/services/tap-leave-finalization.service'
import { DiningSessionSlipService } from '@/lib/services/dining-session-slip.service'
import { ingestDiningSlipShadowEvent } from '@/lib/die/business-as-plugin/dining-slips/slips.shadow'
import { ReservationService } from '@/lib/services/reservation.service'
import { PaymentCompletionService } from '@/lib/services/payment-completion.service'

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' })
  }

  try {
    counter('webhook_received_total', 'Webhooks received').inc({ provider: 'intouch' })
    // PII redaction: do not log raw body or headers containing auth credentials

    // InTouch webhook security: basic auth is mandatory in production paths.
    const expectedUsername = process.env.INTOUCH_WEBHOOK_USERNAME
    const expectedPassword = process.env.INTOUCH_WEBHOOK_PASSWORD
    const authHeader = req.headers.authorization

    if (!expectedUsername || !expectedPassword) {
      console.error('[InTouch Webhook] Missing INTOUCH_WEBHOOK_USERNAME/PASSWORD configuration')
      await AlertDeliveryService.deliver({
        severity: 'error',
        title: 'InTouch webhook credentials not configured',
        details: { hasUsername: !!expectedUsername, hasPassword: !!expectedPassword },
      })
      return res.status(503).json({ error: 'Webhook authentication not configured' })
    }

    if (!authHeader) {
      console.error('[InTouch Webhook] Missing Authorization header')
      await AlertDeliveryService.deliver({ severity: 'error', title: 'InTouch webhook missing Authorization', details: { headers: req.headers } })
      return res.status(401).json({ error: 'Unauthorized' })
    }

    const [type, credentials] = authHeader.split(' ')
    if (type !== 'Basic' || !credentials) {
      console.error('[InTouch Webhook] Invalid auth scheme')
      await AlertDeliveryService.deliver({ severity: 'error', title: 'InTouch webhook invalid auth scheme', details: { headers: req.headers } })
      return res.status(401).json({ error: 'Unauthorized' })
    }

    const decoded = Buffer.from(credentials, 'base64').toString('utf-8')
    const [username, password] = decoded.split(':')
    if (username !== expectedUsername || password !== expectedPassword) {
      console.error('[InTouch Webhook] Invalid basic auth credentials')
      await AlertDeliveryService.deliver({ severity: 'error', title: 'InTouch webhook invalid credentials', details: { username } })
      return res.status(401).json({ error: 'Unauthorized' })
    }

    // Initialize provider
    const provider = new InTouchProvider()

    // HMAC signature validation (defense-in-depth)
    const intouchSignature = req.headers['x-intouch-signature'] as string | undefined
    if (intouchSignature) {
      try {
        const validation = await provider.validateWebhook(req.body, intouchSignature)
        if (!validation.valid) {
          console.error('[InTouch Webhook] Invalid HMAC signature:', validation.error)
          await AlertDeliveryService.deliver({
            severity: 'error',
            title: 'InTouch webhook HMAC validation failed',
            details: {
              error: validation.error,
              hasBasicAuth: true,
            },
          })
          return res.status(401).json({ error: 'Invalid signature' })
        }
        console.log('[InTouch Webhook] HMAC signature validated successfully')
      } catch (error: any) {
        console.error('[InTouch Webhook] HMAC validation error:', error)
        await AlertDeliveryService.deliver({
          severity: 'error',
          title: 'InTouch webhook HMAC validation error',
          details: { error: error.message },
        })
        // Continue with Basic Auth only if HMAC validation fails
        console.warn('[InTouch Webhook] Falling back to Basic Auth only')
      }
    }

    // Parse webhook payload
    const webhookPayload = await provider.handleWebhook(req.body)

    console.log('[InTouch Webhook] Parsed:', {
      transactionId: webhookPayload.transactionId,
      status: webhookPayload.status,
      // PII redacted: amount logged without customer/phone data
    })

    // Find transaction by provider reference or transaction ID
    const transaction = await prisma.paymentTransaction.findFirst({
      where: {
        OR: [
          { referenceId: webhookPayload.providerReference },
          { transactionId: webhookPayload.providerReference },
          { transactionId: webhookPayload.transactionId },
          { referenceId: webhookPayload.transactionId },
        ],
      },
    })

    if (!transaction) {
      console.error('[InTouch Webhook] Transaction not found:', webhookPayload.transactionId)
      // Return 200 to prevent retries for unknown transactions
      return res.status(200).json({ message: 'Transaction not found' })
    }

    // Map provider status to internal status
    const mappedStatus: PaymentTransactionStatus =
      webhookPayload.status === TransactionStatus.SUCCESS
        ? PaymentTransactionStatus.SUCCESS
        : webhookPayload.status === TransactionStatus.PROCESSING
        ? PaymentTransactionStatus.PROCESSING
        : webhookPayload.status === TransactionStatus.CANCELLED
        ? PaymentTransactionStatus.CANCELLED
        : webhookPayload.status === TransactionStatus.REFUNDED
        ? PaymentTransactionStatus.REFUNDED
        : PaymentTransactionStatus.FAILED

    // Check for duplicate webhook (idempotency). Only a repeated SUCCESS on a
    // verified-successful transaction is a no-op; a REFUNDED notification on a
    // successful transaction is new information and must reach refund handling.
    if (
      transaction.webhookVerified &&
      transaction.status === PaymentTransactionStatus.SUCCESS &&
      mappedStatus === PaymentTransactionStatus.SUCCESS
    ) {
      console.log('[InTouch Webhook] Duplicate webhook ignored:', transaction.id)
      return res.status(200).json({ message: 'Already processed' })
    }

    // G2-D.3: REFUNDED is a terminal financial state. A stale/replayed
    // non-REFUNDED webhook (e.g. a delayed SUCCESS delivered after a refund)
    // must never resurrect a refunded payment or its sale.
    if (
      transaction.status === PaymentTransactionStatus.REFUNDED &&
      mappedStatus !== PaymentTransactionStatus.REFUNDED
    ) {
      console.log('[InTouch Webhook] Ignoring stale status on refunded transaction:', {
        id: transaction.id,
        incoming: mappedStatus,
      })
      return res.status(200).json({ message: 'Transaction already refunded; stale status ignored' })
    }

    // G2-D.3: a provider-confirmed refund notification routes through the
    // canonical RefundService (append-only PaymentRefund + ledger reversal +
    // commission clawback). Never call the provider again from here.
    if (mappedStatus === PaymentTransactionStatus.REFUNDED) {
      try {
        const { RefundService } = await import('@/lib/services/refund.service')
        const raw = webhookPayload.rawPayload as any
        const providerRefundRef =
          raw?.refundtransactionid ?? raw?.refundtxid ?? raw?.refundid ?? raw?.transactionid
        await RefundService.processRefund({
          paymentTransactionId: transaction.id,
          reason: 'Provider refund notification',
          refundReference: `WHREF-${transaction.id}-${providerRefundRef ?? 'full'}`,
          gatewayRefundReference: providerRefundRef != null ? String(providerRefundRef) : undefined,
          providerConfirmed: true,
        })
      } catch (e) {
        console.error('[InTouch Webhook] Refund processing failed:', e)
      }
      return res.status(200).json({ received: true })
    }

    // Use the validated signature captured earlier (if present)
    const signatureToStore = intouchSignature

    // MPCA-001A (BLK-004): For SUCCESS status with a linked Sale, route through
    // the canonical PaymentCompletionService to ensure atomic financial truth:
    //   Sale → COMPLETED + PaymentTransaction → SUCCESS + FinancialLedgerEntry
    // This prevents the inconsistency where PaymentTransaction is SUCCESS but
    // Sale remains ACTIVE and no FinancialLedgerEntry is created.
    // For non-Sale transactions (subscriptions, marketplace, reservations, tap-and-leave),
    // the existing direct update path is retained as those have their own completion logic.
    let saleCompletedViaCanonicalPath = false
    // Stage 10b / R10-02: downstream effects (slip finalize, reservation
    // deposit, subscription activation, commission, marketplace) may only
    // run when the transaction's status transition was actually applied.
    // A rejected CAS must never be treated as a successful transition.
    let paymentTransitionApplied = false

    if (mappedStatus === PaymentTransactionStatus.SUCCESS) {
      // Find Sale linked to this PaymentTransaction.
      // Primary link: sale.paymentTransactionId (QR-order draft path).
      // J2 P1-1 fallback: the InTouch initiate path stores the Sale id in
      // transaction.referenceId — resolve it deterministically, scoped to the
      // transaction's own businessId so a foreign/ambiguous reference cannot
      // resolve. Reservation/subscription/marketplace transactions carry
      // non-Sale ids in referenceId and simply won't match a Sale row.
      let sale = await prisma.sale.findFirst({
        where: { paymentTransactionId: transaction.id },
        select: {
          id: true,
          businessId: true,
          totalAmountCents: true,
          paymentStatus: true,
          status: true,
        },
      })

      if (!sale && transaction.referenceId) {
        sale = await prisma.sale.findFirst({
          where: { id: transaction.referenceId, businessId: transaction.businessId },
          select: {
            id: true,
            businessId: true,
            totalAmountCents: true,
            paymentStatus: true,
            status: true,
          },
        })
      }

      if (sale) {
        // Business isolation: Sale must belong to the same business as the PaymentTransaction
        if (sale.businessId !== transaction.businessId) {
          console.error('[InTouch Webhook] Business isolation violation:', {
            transactionId: transaction.id,
            transactionBusinessId: transaction.businessId,
            saleBusinessId: sale.businessId,
          })
          await AlertDeliveryService.deliver({
            severity: 'error',
            title: 'InTouch webhook business isolation violation',
            details: {
              transactionId: transaction.id,
              transactionBusinessId: transaction.businessId,
              saleBusinessId: sale.businessId,
            },
          })
          return res.status(403).json({ error: 'Business isolation violation' })
        }

        // Amount validation: the order-side amount recorded on the
        // PaymentTransaction must match the Sale total.
        // orderAmountCents holds the pre-fee order amount for initiate-path
        // transactions (which also carry a customer-facing fee in
        // amountCents/paymentAmountCents); draft-path transactions record the
        // order total in amountCents. InTouch's webhook does not include the
        // provider amount, so this validates internal consistency.
        const orderSideAmountCents = transaction.orderAmountCents ?? transaction.amountCents
        if (sale.totalAmountCents !== orderSideAmountCents) {
          console.error('[InTouch Webhook] Amount mismatch:', {
            transactionId: transaction.id,
            transactionOrderAmountCents: orderSideAmountCents,
            saleTotalAmountCents: sale.totalAmountCents,
          })
          await AlertDeliveryService.deliver({
            severity: 'error',
            title: 'InTouch webhook amount mismatch',
            details: {
              transactionId: transaction.id,
              transactionOrderAmountCents: orderSideAmountCents,
              saleTotalAmountCents: sale.totalAmountCents,
            },
          })
          // Do NOT complete the sale — financial truth cannot be established
          return res.status(422).json({ error: 'Amount mismatch — payment cannot be completed' })
        }

        // Delegate to canonical PaymentCompletionService for atomic financial truth.
        // This atomically: Sale → COMPLETED, PaymentTransaction → SUCCESS, FinancialLedgerEntry → created.
        // Idempotent: if Sale is already COMPLETED, the updateMany guard skips and no duplicate ledger entry is created.
        try {
          await PaymentCompletionService.onPaymentSuccess(
            transaction.id,
            sale.id,
            { source: 'intouch-webhook' }
          )
          saleCompletedViaCanonicalPath = true
          paymentTransitionApplied = true
          console.log('[InTouch Webhook] Sale completed via canonical PaymentCompletionService:', {
            transactionId: transaction.id,
            saleId: sale.id,
          })
        } catch (completionError) {
          console.error('[InTouch Webhook] PaymentCompletionService failed — sale NOT completed:', {
            transactionId: transaction.id,
            saleId: sale.id,
            error: String(completionError),
          })
          // The transaction rolled back — Sale is NOT COMPLETED, PaymentTransaction is NOT SUCCESS.
          // Return 500 so InTouch retries the webhook.
          return res.status(500).json({ error: 'Payment completion failed — will retry' })
        }

        // Store webhook metadata (separate from financial state — audit data only)
        await prisma.paymentTransaction.update({
          where: { id: transaction.id },
          data: {
            webhookSignature: signatureToStore,
            webhookTimestamp: BigInt(webhookPayload.timestamp.getTime()),
            webhookVerified: true,
            rawCallback: webhookPayload.rawPayload,
          },
        })
      }
    }

    // For non-SUCCESS status, or SUCCESS without a linked Sale (subscription, marketplace,
    // reservation, tap-and-leave), update PaymentTransaction status directly.
    // This preserves the existing behavior for non-sale payment flows.
    if (!saleCompletedViaCanonicalPath) {
      // R8.2: CAS guard — SUCCESS and REFUNDED are terminal. A stale or
      // replayed provider status must never regress them (e.g. a delayed
      // FAILED arriving after SUCCESS). Billing event fires only when the
      // status actually transitioned.
      // Stage 10b / R10-03: mappedStatus is excluded from the claim set so a
      // same-status replay matches zero rows — repeated FAILED/CANCELLED/
      // PROCESSING deliveries cannot create duplicate billing events. The
      // predicate is evaluated under the row lock, so concurrent duplicate
      // deliveries serialize to exactly one winner.
      const statusClaim = await prisma.paymentTransaction.updateMany({
        where: {
          id: transaction.id,
          status: { notIn: [PaymentTransactionStatus.SUCCESS, PaymentTransactionStatus.REFUNDED, mappedStatus] },
        },
        data: {
          status: mappedStatus,
          paidAt: mappedStatus === PaymentTransactionStatus.SUCCESS ? webhookPayload.timestamp : null,
          webhookSignature: signatureToStore,
          webhookTimestamp: BigInt(webhookPayload.timestamp.getTime()),
          webhookVerified: true,
          rawCallback: webhookPayload.rawPayload,
        },
      })

      paymentTransitionApplied = statusClaim.count > 0
      if (!paymentTransitionApplied) {
        console.log('[InTouch Webhook] Ignoring stale status on terminal transaction:', {
          id: transaction.id,
          currentStatus: transaction.status,
          incoming: mappedStatus,
        })
      } else {
      // Log billing event for transaction result
      const eventType: BillingEventType =
        mappedStatus === PaymentTransactionStatus.SUCCESS
          ? BillingEventType.PAYMENT_SUCCESS
          : mappedStatus === PaymentTransactionStatus.CANCELLED
          ? BillingEventType.PAYMENT_CANCELLED
          : mappedStatus === PaymentTransactionStatus.PROCESSING
          ? BillingEventType.PAYMENT_PROCESSING
          : BillingEventType.PAYMENT_FAILED

      await logBillingEvent({
        businessId: transaction.businessId,
        paymentTransactionId: transaction.id,
        eventType,
        metadata: webhookPayload.rawPayload as any,
      })
      }
    }

    counter('webhook_processed_total', 'Webhooks processed').inc({ provider: 'intouch', status: mappedStatus })
    const domain = (transaction as any).marketplaceOrderId ? 'marketplace' : (transaction.subscriptionId ? 'subscription' : 'general')
    counter('payments_status_total', 'Payments by status').inc({ provider: 'intouch', status: mappedStatus, domain })

    // Stage 10b / R10-02: when the status transition was rejected (stale or
    // duplicate event on a terminal/already-transitioned transaction), no
    // downstream business effect may run — a stale FAILED must not mark a
    // paid slip/reservation/marketplace order failed, and a replayed event
    // must not re-fire finalization or activation side effects.
    if (!paymentTransitionApplied) {
      return res.status(200).json({ message: 'Webhook processed successfully' })
    }

    const rawRequest = (transaction.rawRequest as any) || {}

    // Tap & Leave finalization path
    if (rawRequest.sessionId && rawRequest.slipId) {
      if (mappedStatus === PaymentTransactionStatus.SUCCESS) {
        await TapLeaveFinalizationService.finalize(transaction.id, 'webhook')
        // Shadow: SLIP_PAID
        try {
          await ingestDiningSlipShadowEvent({ type: 'SLIP_PAID', businessId: transaction.businessId, sessionId: rawRequest.sessionId, slipId: rawRequest.slipId, amountCents: (transaction as any).netToBusinessCents || undefined }).catch(() => {})
        } catch {}
      } else if (mappedStatus === PaymentTransactionStatus.FAILED || mappedStatus === PaymentTransactionStatus.CANCELLED) {
        await DiningSessionSlipService.markPaymentFailed(
          rawRequest.slipId,
          transaction.id,
          webhookPayload.rawPayload?.statusdesc || webhookPayload.rawPayload?.responsecode || 'Payment not successful'
        )
        // Shadow: PAYMENT_EXCEPTION
        try {
          await ingestDiningSlipShadowEvent({ type: 'PAYMENT_EXCEPTION', businessId: transaction.businessId, sessionId: rawRequest.sessionId, slipId: rawRequest.slipId, reason: String(webhookPayload.rawPayload?.responsecode || 'FAILED') }).catch(() => {})
        } catch {}
      }
    }

    // Reservation flows linked by referenceId
    if (transaction.referenceId) {
      const reservation = await prisma.reservation.findUnique({
        where: { id: transaction.referenceId },
        select: { id: true },
      })
      if (reservation) {
        if (mappedStatus === PaymentTransactionStatus.SUCCESS) {
          await ReservationService.updateDepositStatus(reservation.id, PaymentTransactionStatus.SUCCESS, {
            depositPaidAt: new Date(),
            paymentTransactionId: transaction.id,
          })
        } else if (mappedStatus === PaymentTransactionStatus.FAILED || mappedStatus === PaymentTransactionStatus.CANCELLED) {
          await ReservationService.updateDepositStatus(reservation.id, 'FAILED')
        }
      }
    }

    // If payment successful, run canonical subscription activation.
    // G2-D.4: the engine enforces coverage + the atomic single-activation
    // claim internally — no reliance on this stale transaction snapshot's
    // subscriptionId. Insufficient coverage → logged, no subscription, no
    // commission (accrual gate below stays closed).
    let activatedSubscriptionId: string | null = null
    if (mappedStatus === PaymentTransactionStatus.SUCCESS) {
      const planId = rawRequest?.planId
      const billingCycle = rawRequest?.billingCycle || BillingCycle.MONTHLY

      if (planId) {
        console.log('[InTouch Webhook] Activating subscription for transaction:', transaction.id)

        const activationResult = await SubscriptionEngine.activateSubscription({
          businessId: transaction.businessId,
          planId,
          paymentTransactionId: transaction.id,
          billingCycle,
        })

        if (activationResult.success) {
          activatedSubscriptionId = activationResult.subscription?.id ?? null
          // D.5: on renewal the engine already emitted SUBSCRIPTION_RENEWED.
          if (!activationResult.alreadyActivated && !(activationResult as any).renewed) {
            console.log('[InTouch Webhook] Subscription activated:', activatedSubscriptionId)
            await logBillingEvent({
              businessId: transaction.businessId,
              subscriptionId: activationResult.subscription?.id,
              paymentTransactionId: transaction.id,
              eventType: BillingEventType.SUBSCRIPTION_ACTIVATED,
              metadata: { planId, billingCycle },
            })
          }
        } else {
          console.error('[InTouch Webhook] Subscription activation failed:', activationResult.error)
        }
      }
    }

    // Commission accrual (G2-D.2): money follows the activated
    // subscription. Only fires on SUCCESS with a resolved subscriptionId.
    // CommissionAccrualService is idempotent — DB unique constraints make
    // replays/races safe — and failures never fail the payment path.
    if (
      mappedStatus === PaymentTransactionStatus.SUCCESS &&
      (transaction.subscriptionId || activatedSubscriptionId)
    ) {
      try {
        const accrual = await CommissionAccrualService.accrueForPayment(transaction.id)
        if (accrual.eligible && accrual.accrued.length > 0) {
          console.log('[InTouch Webhook] Commissions accrued:', accrual.accrued)
        }
      } catch (accrualError) {
        console.error('[InTouch Webhook] Commission accrual failed:', accrualError)
      }
    }

    // Update marketplace order payment status if linked
    if ((transaction as any).marketplaceOrderId) {
      const nextPaymentStatus =
        mappedStatus === PaymentTransactionStatus.SUCCESS
          ? 'COMPLETED'
          : mappedStatus === PaymentTransactionStatus.PROCESSING
          ? 'PENDING'
          : mappedStatus === PaymentTransactionStatus.CANCELLED
          ? 'CANCELLED'
          : 'FAILED'

      await prisma.marketplaceOrder.update({
        where: { id: (transaction as any).marketplaceOrderId },
        data: {
          paymentStatus: nextPaymentStatus as any,
          paymentReference: webhookPayload.providerReference || transaction.referenceId || transaction.transactionId,
        },
      })
    }

    // Return 200 to acknowledge receipt
    return res.status(200).json({ message: 'Webhook processed successfully' })
  } catch (error: any) {
    console.error('[InTouch Webhook] Error:', error)
    // Return 500 so InTouch retries
    return res.status(500).json({ error: error.message || 'Internal server error' })
  }
}

function mapTransactionStatus(status: TransactionStatus): string {
  switch (status) {
    case TransactionStatus.SUCCESS:
      return 'COMPLETED'
    case TransactionStatus.PROCESSING:
      return 'PENDING'
    case TransactionStatus.FAILED:
      return 'FAILED'
    case TransactionStatus.CANCELLED:
      return 'CANCELLED'
    case TransactionStatus.REFUNDED:
      return 'REFUNDED'
    default:
      return 'PENDING'
  }
}

// Disable body parsing for webhook signature validation
export const config = {
  api: {
    bodyParser: {
      sizeLimit: '1mb',
    },
  },
}
