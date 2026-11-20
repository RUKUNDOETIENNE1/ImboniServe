-- R6.3: enforce at most one ACTIVE subscription per business.
-- Two concurrent first-activation attempts previously both passed the
-- application-level "no existing subscription" check and inserted two
-- ACTIVE rows. The engine's G2-D.5 routing intends a single current
-- subscription per business; this partial unique index makes the
-- invariant database-enforced so the loser's insert fails (P2002) and
-- retries onto the winner's row.
--
-- Compatibility: fails loudly (does not silently merge/delete) if
-- pre-existing duplicate ACTIVE rows exist. Pre-deploy check:
--   SELECT "businessId", COUNT(*) FROM "Subscription"
--   WHERE "status" = 'ACTIVE' GROUP BY "businessId" HAVING COUNT(*) > 1;
-- Any rows returned must be resolved manually before this migration runs.

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM "Subscription"
    WHERE "status" = 'ACTIVE'
    GROUP BY "businessId"
    HAVING COUNT(*) > 1
  ) THEN
    RAISE EXCEPTION 'subscription_one_active_per_business: duplicate ACTIVE subscriptions exist; resolve manually before applying this migration';
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS "Subscription_one_active_per_business"
  ON "Subscription" ("businessId")
  WHERE "status" = 'ACTIVE';
