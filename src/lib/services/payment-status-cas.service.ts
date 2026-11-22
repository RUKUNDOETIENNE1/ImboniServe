import { prisma } from '@/lib/prisma'
import type { Prisma, PaymentTransactionStatus } from '@prisma/client'

/**
 * Stage 10c — conditional PaymentTransaction status transitions.
 *
 * Every writer that decides a transition from a previously-read row (provider
 * initiation response, reconciler, timeout handler, status poller) must apply
 * it only while the transaction is still in the state the decision was based
 * on. The source-state predicate is evaluated by the database under the row
 * lock at write time, so a webhook that committed in between wins and the
 * stale writer observes `applied: false`.
 *
 * Callers must gate every downstream effect (billing/ledger events, slip or
 * order updates, finalization) on `applied`.
 */
export interface CasTransitionResult {
  applied: boolean
  /** Authoritative status after the attempt (re-read when the CAS lost). */
  current: PaymentTransactionStatus | null
}

export async function casTransactionStatus(
  id: string,
  from: PaymentTransactionStatus[],
  data: Prisma.PaymentTransactionUpdateManyMutationInput,
): Promise<CasTransitionResult> {
  const claim = await prisma.paymentTransaction.updateMany({
    where: { id, status: { in: from } },
    data,
  })
  if (claim.count > 0) {
    return { applied: true, current: (data.status as PaymentTransactionStatus | undefined) ?? null }
  }
  const row = await prisma.paymentTransaction.findUnique({ where: { id }, select: { status: true } })
  return { applied: false, current: row?.status ?? null }
}

/**
 * True when a lost initiation write left the transaction in a state that can
 * no longer progress through this initiation (refunded, failed, cancelled or
 * missing) — the caller must not report the attempt as live.
 */
export function initiationClosed(result: CasTransitionResult): boolean {
  return (
    !result.applied &&
    !(result.current === 'SUCCESS' || result.current === 'PENDING' || result.current === 'PROCESSING')
  )
}
