/**
 * Tap & Leave™ Payment Status Polling
 * 
 * Allows frontend to poll payment status
 * Returns current state of payment and session
 */

import type { NextApiRequest, NextApiResponse } from 'next'
import { prisma } from '@/lib/prisma'
import { InTouchService } from '@/lib/services/intouch.service'
import { DiningSessionSlipService } from '@/lib/services/dining-session-slip.service'
import { withRateLimit } from '@/lib/middleware/withRateLimit'
import { withErrorHandler } from '@/lib/middleware/error-handler.middleware'
import { successResponse, errorResponse } from '@/lib/api/response-helpers'
import { TapLeaveFinalizationService } from '@/lib/services/tap-leave-finalization.service'
import { ensurePaymentLedgerEvent } from '@/lib/services/payment-ledger-events.service'
import { casTransactionStatus } from '@/lib/services/payment-status-cas.service'
import { requireTableSessionAccess } from '@/lib/api/table-session-auth'

async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'GET') {
    return res.status(405).json(errorResponse('Method not allowed'))
  }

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

    // Authorization: status polling can finalize/fail payment state, so the
    // caller must prove capability for the dining session this payment is
    // bound to (referenceId = sessionId) or be staff of the owning business.
    const boundSessionId = payment.referenceId || (payment.rawRequest as any)?.sessionId
    if (!boundSessionId || typeof boundSessionId !== 'string') {
      return res.status(403).json(errorResponse('Payment is not bound to a dining session'))
    }
    const access = await requireTableSessionAccess(req, res, boundSessionId)
    if (!access) return
    if (access.session.businessId !== payment.businessId) {
      return res.status(403).json(errorResponse('Forbidden'))
    }

    // If already completed, failed or refunded, return current status.
    // Stage 10b / R10-18: REFUNDED is terminal — report it accurately and
    // never poll the provider for a state we already know.
    if (payment.status === 'SUCCESS' || payment.status === 'FAILED' || payment.status === 'REFUNDED') {
      const slipId = (payment.rawRequest as any)?.slipId
      let slip = null
      if (slipId) {
        slip = await DiningSessionSlipService.getSlipById(slipId)
      }

      return res.status(200).json(
        successResponse({
          paymentId: payment.id,
          status: payment.status === 'SUCCESS' ? 'paid' : payment.status === 'REFUNDED' ? 'refunded' : 'failed',
          amount: payment.amountCents / 100,
          message: payment.status === 'SUCCESS' ? 'Payment completed' : payment.status === 'REFUNDED' ? 'Payment refunded' : 'Payment failed',
          sessionStatus: slip?.status || 'unknown',
          slipNumber: slip?.slipNumber,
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

    // Update payment if status changed — R7.1: never overwrite REFUNDED.
    // (REFUNDED is normally caught by the early return above; the cast keeps
    // this guard correct even if that narrowing changes.)
    // Stage 10c / R10-06: the write is a CAS from the status this poll decided
    // from — a webhook that committed SUCCESS while the provider call was in
    // flight wins, and the stale FAILED poll then marks no slip failed.
    let effectiveStatus: string = newStatus
    let applied = false
    if ((payment.status as string) !== 'REFUNDED' && newStatus !== payment.status) {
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
        source: 'checkout/tap-and-leave/status',
        responsecode: statusResponse.responsecode,
      })
      // Delegate finalization to shared flow
      const slipId = (payment.rawRequest as any)?.slipId
      if (slipId) {
        if (newStatus === 'SUCCESS') {
          await TapLeaveFinalizationService.finalize(payment.id, 'poll')
        } else if (newStatus === 'FAILED') {
          await DiningSessionSlipService.markPaymentFailed(
            slipId,
            payment.id,
            InTouchService.getErrorMessage(statusResponse.responsecode)
          )
        }
      }
    }

    // Get updated slip status
    const slipId = (payment.rawRequest as any)?.slipId
    let slip = null
    if (slipId) {
      slip = await DiningSessionSlipService.getSlipById(slipId)
    }

    return res.status(200).json(
      successResponse({
        paymentId: payment.id,
        // Stage 10b / R10-18: a REFUNDED payment reports 'refunded', not the
        // provider's latest poll status — the stored state is authoritative.
        status: (payment.status as string) === 'REFUNDED' || effectiveStatus === 'REFUNDED' ? 'refunded' : effectiveStatus.toLowerCase(),
        amount: payment.amountCents / 100,
        message: (payment.status as string) === 'REFUNDED' || effectiveStatus === 'REFUNDED'
          ? 'Payment refunded'
          : effectiveStatus === newStatus
          ? InTouchService.getErrorMessage(statusResponse.responsecode)
          : effectiveStatus === 'SUCCESS' ? 'Payment completed' : effectiveStatus === 'FAILED' ? 'Payment failed' : InTouchService.getErrorMessage(statusResponse.responsecode),
        responseCode: statusResponse.responsecode,
        sessionStatus: slip?.status || 'unknown',
        slipNumber: slip?.slipNumber,
      })
    )
  } catch (error: any) {
    console.error('[Tap & Leave Status] Error:', error)
    return res.status(500).json(errorResponse(error.message || 'Failed to check payment status'))
  }
}

export default withRateLimit(withErrorHandler(handler), {
  maxRequests: 30,
  windowMs: 60 * 1000, // 30 requests per minute (for polling)
})
