import type { PaymentStatus } from '@prisma/client'

/**
 * Canonical definition of "completed revenue" for Sale rows.
 *
 * A sale counts as revenue when its payment has been completed:
 *  - COMPLETED: written by PaymentCompletionService (the normal path; also sets isPaid + status)
 *  - PAID:      written by tap-and-leave finalization
 *
 * PENDING / INITIATED / FAILED / EXPIRED / CANCELLED / REFUNDED are never revenue.
 * Refunds are tracked separately (REFUNDED) and are not part of gross completed revenue.
 */
export const COMPLETED_PAYMENT_STATUSES: PaymentStatus[] = ['COMPLETED', 'PAID']

/** Prisma `where` fragment for Sale: spread into any sale filter. */
export function completedRevenueWhere(): { paymentStatus: { in: PaymentStatus[] } } {
  return { paymentStatus: { in: [...COMPLETED_PAYMENT_STATUSES] } }
}

/** In-memory equivalent of completedRevenueWhere for already-loaded rows. */
export function isCompletedRevenueSale(sale: { paymentStatus?: string | null }): boolean {
  return !!sale.paymentStatus && (COMPLETED_PAYMENT_STATUSES as string[]).includes(sale.paymentStatus)
}
