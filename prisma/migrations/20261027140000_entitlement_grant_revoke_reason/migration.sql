-- EntitlementGrant.revokedReason (Remediation 3 / P2)
-- Adds the mandatory-reason provenance column for grant revocation.
-- SAFE, ADDITIVE migration: nullable column only. No data writes,
-- no existing rows modified, no constraints tightened.

ALTER TABLE "EntitlementGrant"
  ADD COLUMN IF NOT EXISTS "revokedReason" TEXT;
