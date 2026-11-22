import { randomUUID } from 'crypto'
import { prisma } from '@/lib/prisma'

/**
 * Stage 10c / R10-14 — atomic, retry-safe claim for add-on fulfilment.
 *
 * The add-on payment-success handler used to read `rawRequest.activated`,
 * fulfil the purchase, and only then write the flag back (as a blind update
 * of a stale `rawRequest` copy). Two concurrent success callbacks both read
 * "not activated" and both fulfilled — double credits / double upgrades.
 *
 * The claim is a single conditional UPDATE on the existing `rawRequest` jsonb
 * column (no schema change). Its predicate — transaction still SUCCESS, not
 * yet activated, no live claim — is evaluated under the row lock, so exactly
 * one caller wins. The winner fulfils, then marks the transaction activated
 * (clearing the claim). On a fulfilment error the claim is released so a
 * retry can proceed; a claim that is never released (process crash) expires
 * after the lease so the purchase can never be blocked permanently.
 */
export const ADDON_FULFILLMENT_LEASE_MS = 10 * 60 * 1000

/** Returns the claim token when this caller won the claim, otherwise null. */
export async function claimAddonFulfillment(
  paymentTransactionId: string,
  now: Date = new Date(),
): Promise<string | null> {
  const token = randomUUID()
  const nowIso = now.toISOString()
  const leaseCutoffIso = new Date(now.getTime() - ADDON_FULFILLMENT_LEASE_MS).toISOString()
  const claimed = await prisma.$executeRaw`
    UPDATE "PaymentTransaction"
    SET "rawRequest" = "rawRequest"
          || jsonb_build_object('fulfillmentClaim', ${token}::text, 'fulfillmentClaimedAt', ${nowIso}::text),
        "updatedAt" = NOW()
    WHERE "id" = ${paymentTransactionId}
      AND "status" = 'SUCCESS'
      AND jsonb_typeof("rawRequest") = 'object'
      AND COALESCE("rawRequest"->>'activated', 'false') <> 'true'
      AND ("rawRequest"->>'fulfillmentClaimedAt' IS NULL
           OR ("rawRequest"->>'fulfillmentClaimedAt')::timestamptz < ${leaseCutoffIso}::timestamptz)`
  return claimed > 0 ? token : null
}

/** Marks the purchase activated and clears the claim. False if the claim was lost. */
export async function markAddonActivated(
  paymentTransactionId: string,
  token: string,
  now: Date = new Date(),
): Promise<boolean> {
  const nowIso = now.toISOString()
  const updated = await prisma.$executeRaw`
    UPDATE "PaymentTransaction"
    SET "rawRequest" = (("rawRequest" || jsonb_build_object('activated', true, 'activatedAt', ${nowIso}::text))
          - 'fulfillmentClaim') - 'fulfillmentClaimedAt',
        "updatedAt" = NOW()
    WHERE "id" = ${paymentTransactionId}
      AND "rawRequest"->>'fulfillmentClaim' = ${token}::text`
  return updated > 0
}

/** Releases OUR claim after a failed fulfilment so a retry can proceed. */
export async function releaseAddonClaim(paymentTransactionId: string, token: string): Promise<void> {
  await prisma.$executeRaw`
    UPDATE "PaymentTransaction"
    SET "rawRequest" = ("rawRequest" - 'fulfillmentClaim') - 'fulfillmentClaimedAt',
        "updatedAt" = NOW()
    WHERE "id" = ${paymentTransactionId}
      AND "rawRequest"->>'fulfillmentClaim' = ${token}::text`
}
