import type { NextApiRequest, NextApiResponse} from 'next'
import { prisma } from '@/lib/prisma'
import { InTouchService } from '@/lib/services/intouch.service'
import { withRateLimit } from '@/lib/middleware/withRateLimit'
import { withErrorHandler } from '@/lib/middleware/error-handler.middleware'
import { requirePermission } from '@/lib/middleware/permission.middleware'
import { resolveBusinessContext } from '@/lib/api/business-context'
import { successResponse, errorResponse } from '@/lib/api/response-helpers'
import { ensurePaymentLedgerEvent } from '@/lib/services/payment-ledger-events.service'
import { casTransactionStatus } from '@/lib/services/payment-status-cas.service'
import { PaymentCompletionService } from '@/lib/services/payment-completion.service'

/**
 * GET /api/payments/intouch/status/[id]
 * Poll payment status from InTouch
 */
async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'GET') {
    return res.status(405).json(errorResponse('Method not allowed'))
  }

  const ctx = await resolveBusinessContext(req, res)
  if (!ctx) return

  const { id } = req.query

  if (!id || typeof id !== 'string') {
    return res.status(400).json(errorResponse('Payment ID is required'))
  }

  try {
    // Find payment
    const payment = await prisma.paymentTransaction.findUnique({
      where: { id },
    })

    if (!payment) {
      return res.status(404).json(errorResponse('Payment not found'))
    }

    // Verify ownership
    if (payment.businessId !== ctx.businessId) {
      return res.status(403).json(errorResponse('Access denied'))
    }

    // If already completed, failed or refunded, return current status.
    // R7.1: REFUNDED is terminal — a stale provider SUCCESS must not
    // resurrect the transaction.
    if (payment.status === 'SUCCESS' || payment.status === 'FAILED' || payment.status === 'REFUNDED') {
      return res.status(200).json(
        successResponse({
          paymentId: payment.id,
          // Stage 10b / R10-18: REFUNDED is reported accurately — it is
          // neither "paid" nor "failed".
          status: payment.status === 'SUCCESS' ? 'paid' : payment.status === 'REFUNDED' ? 'refunded' : 'failed',
          amount: payment.amountCents / 100,
          message: payment.status === 'SUCCESS' ? 'Payment completed' : payment.status === 'REFUNDED' ? 'Payment refunded' : 'Payment failed',
        })
      )
    }

    // Poll InTouch for status
    if (!payment.transactionId) {
      return res.status(400).json(errorResponse('Invalid payment record'))
    }

    // PAY-002: GetTransactionStatus requires both requesttransactionid and
    // transactionid (doc Section 4.5). The provider's own transactionid is
    // captured in rawCallback from the initial RequestPayment response.
    const providerTransactionId = (payment.rawCallback as any)?.transactionid
      ? String((payment.rawCallback as any).transactionid)
      : undefined
    const statusResponse = await InTouchService.getPaymentStatus(payment.transactionId, providerTransactionId)

    // Determine new status
    const newStatus = InTouchService.isSuccess(statusResponse.responsecode)
      ? 'SUCCESS'
      : InTouchService.isPending(statusResponse.responsecode)
      ? 'PENDING'
      : 'FAILED'

    // Update payment if status changed.
    // Stage 10c / R10-06: CAS from the status this poll decided from — a
    // webhook that committed SUCCESS/REFUNDED while the provider call was in
    // flight wins, and the stale poll result then runs no downstream effect.
    let effectiveStatus: string = newStatus
    let applied = false
    if (newStatus !== payment.status) {
      const polled = await casTransactionStatus(payment.id, [payment.status], {
        status: newStatus,
        paidAt: newStatus === 'SUCCESS' ? new Date() : null,
        rawStatus: {
          ...(payment.rawStatus as any),
          statusPoll: { ...statusResponse, timestamp: new Date().toISOString() },
        },
      })
      applied = polled.applied
      if (!applied) effectiveStatus = polled.current ?? newStatus
    }
    if (applied) {
      await ensurePaymentLedgerEvent(payment.id, undefined, {
        source: 'payments/intouch/status',
        responsecode: statusResponse.responsecode,
      })

      // Update order if payment completed — delegate all side effects to PaymentCompletionService
      if (newStatus === 'SUCCESS' && payment.referenceId) {
        try {
          await PaymentCompletionService.onPaymentSuccess(
            payment.id,
            payment.referenceId,
            { source: 'intouch-status-polling' }
          )
        } catch (error) {
          console.error('[InTouch Status] Error in PaymentCompletionService:', error)
        }
      } else if (newStatus === 'FAILED' && payment.referenceId) {
        try {
          await PaymentCompletionService.onPaymentFailure(
            payment.id,
            payment.referenceId,
            'InTouch payment failed',
            { source: 'intouch-status-polling' }
          )
        } catch (error) {
          console.error('[InTouch Status] Error in PaymentCompletionService failure:', error)
        }
      }
    }

    // When the CAS lost, report the authoritative (webhook-committed) state
    // rather than the stale provider poll result.
    const lostMessage: Record<string, string> = {
      SUCCESS: 'Payment completed',
      REFUNDED: 'Payment refunded',
      FAILED: 'Payment failed',
    }
    return res.status(200).json(
      successResponse({
        paymentId: payment.id,
        status: effectiveStatus.toLowerCase(),
        amount: payment.amountCents / 100,
        message: effectiveStatus === newStatus
          ? InTouchService.getErrorMessage(statusResponse.responsecode)
          : lostMessage[effectiveStatus] ?? InTouchService.getErrorMessage(statusResponse.responsecode),
        responseCode: statusResponse.responsecode,
      })
    )
  } catch (error: any) {
    console.error('[InTouch Status] Error:', error)
    return res.status(500).json(errorResponse(error.message || 'Failed to check payment status'))
  }
}

export default withRateLimit(withErrorHandler(requirePermission('payments.read')(handler)), {
  maxRequests: 30,
  windowMs: 60 * 1000, // 30 requests per minute (for polling)
})
