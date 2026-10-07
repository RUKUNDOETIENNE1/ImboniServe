import type { NextApiRequest, NextApiResponse } from 'next'
import { z } from 'zod'
import { prisma } from '@/lib/prisma'
import { AuditLogService } from '@/lib/services/audit-log.service'
import { RefundService } from '@/lib/services/refund.service'
import { requirePermission } from '@/lib/middleware/permission.middleware'
import { withRateLimit } from '@/lib/middleware/rateLimit.redis'
import { getServerSession } from 'next-auth/next'
import { authOptions } from '@/pages/api/auth/[...nextauth]'

const refundSchema = z.object({
  transactionId: z.string().min(1),
  reason: z.string().min(1).max(500),
  refundAmountCents: z.number().int().positive().optional(),
  /**
   * Optional client-supplied replay-dedupe key. Retried submissions with the
   * same reference return the already-processed refund instead of refunding
   * twice at the provider.
   */
  refundReference: z.string().min(4).max(200).optional(),
})

async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed', code: 'METHOD_NOT_ALLOWED' })
  }

  const session = await getServerSession(req, res, authOptions)
  if (!session?.user) {
    return res.status(401).json({ error: 'Unauthorized', code: 'UNAUTHORIZED' })
  }

  const actorId = (session.user as any).id as string
  const businessId = (session.user as any).businessId as string | null

  if (!businessId) {
    return res.status(400).json({ error: 'No business associated with account', code: 'NO_BUSINESS' })
  }

  const parsed = refundSchema.safeParse(req.body)
  if (!parsed.success) {
    return res.status(400).json({ error: 'Invalid input', code: 'VALIDATION_ERROR', issues: parsed.error.issues })
  }

  const { transactionId, reason, refundAmountCents, refundReference } = parsed.data

  try {
    const tx = await prisma.paymentTransaction.findUnique({
      where: { id: transactionId },
      select: { id: true, businessId: true },
    })

    if (!tx) {
      return res.status(404).json({ error: 'Transaction not found', code: 'NOT_FOUND' })
    }

    if (tx.businessId !== businessId) {
      return res.status(403).json({ error: 'Insufficient permissions', code: 'PERMISSION_DENIED' })
    }

    const result = await RefundService.processRefund({
      paymentTransactionId: transactionId,
      amountCents: refundAmountCents,
      reason,
      refundReference,
    })

    await AuditLogService.log({
      actorId,
      action: 'PAYMENT_REFUND_INITIATED',
      entityType: 'PaymentTransaction',
      entityId: transactionId,
      metadata: { reason, resultKind: result.kind, ...(result.kind === 'refunded' || result.kind === 'already_processed' ? { refundId: result.refundId, refundReference: result.refundReference } : { refundReference }) },
    })

    switch (result.kind) {
      case 'refunded':
        return res.status(200).json({
          success: true,
          refundId: result.refundId,
          refundTxId: result.refundReference,
          refundCents: result.amountCents,
          fullyRefunded: result.fullyRefunded,
        })
      case 'already_processed':
        return res.status(200).json({
          success: true,
          alreadyProcessed: true,
          refundId: result.refundId,
          refundTxId: result.refundReference,
        })
      case 'in_progress':
        return res.status(409).json({ error: 'Refund already in progress', code: 'REFUND_IN_PROGRESS' })
      case 'rejected':
        switch (result.reason) {
          case 'already_fully_refunded':
            return res.status(409).json({ error: 'Transaction already refunded', code: 'ALREADY_REFUNDED' })
          case 'not_successful':
            return res.status(422).json({ error: 'Cannot refund a non-successful transaction', code: 'INVALID_STATUS', detail: result.detail })
          case 'gateway_not_supported':
            return res.status(422).json({ error: 'Automated refunds are only supported for InTouch (Mobile Money) transactions', code: 'GATEWAY_NOT_SUPPORTED' })
          case 'missing_payer_phone':
            return res.status(422).json({ error: 'Payer phone number not recorded on transaction; manual refund required', code: 'MISSING_PAYER_PHONE' })
          case 'over_refund':
            return res.status(422).json({ error: 'Refund amount cannot exceed remaining refundable amount', code: 'REFUND_EXCEEDS_ORIGINAL' })
          case 'invalid_amount':
            return res.status(400).json({ error: 'Invalid refund amount', code: 'INVALID_AMOUNT' })
          case 'provider_failed':
          default:
            return res.status(502).json({ error: 'Refund request failed at payment gateway', code: 'GATEWAY_ERROR', detail: result.detail })
        }
    }
  } catch (error: any) {
    console.error('[Refunds API] Error:', error)
    return res.status(500).json({ error: 'Internal server error', code: 'INTERNAL_ERROR' })
  }
}

export default withRateLimit({ maxRequests: 10, windowMs: 15 * 60_000, keyPrefix: 'refunds' })(
  requirePermission('payments.refund')(handler)
)
