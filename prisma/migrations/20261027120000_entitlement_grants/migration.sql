-- Entitlement Grant Model (Remediation 3 / E4)
-- Adds GrantType enum and EntitlementGrant table.
-- SAFE, ADDITIVE migration. No destructive changes, no data writes.
-- Distinguishes payment-backed Subscription records from administratively
-- authorized TRIAL / COMPLIMENTARY access with full provenance.

-- ============================================
-- 1) CREATE GrantType enum
-- ============================================
DO $$ BEGIN
  CREATE TYPE "GrantType" AS ENUM ('TRIAL', 'COMPLIMENTARY');
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

-- ============================================
-- 2) CREATE EntitlementGrant table
-- ============================================
CREATE TABLE IF NOT EXISTS "EntitlementGrant" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "businessId" TEXT NOT NULL,
  "type" "GrantType" NOT NULL,
  "planId" TEXT NOT NULL,
  "startDate" TIMESTAMP NOT NULL,
  "endDate" TIMESTAMP NOT NULL,
  "reason" TEXT NOT NULL,
  "reference" TEXT,
  "grantedByUserId" TEXT NOT NULL,
  "revokedAt" TIMESTAMP,
  "revokedByUserId" TEXT,
  "createdAt" TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- ============================================
-- 3) Indexes
-- ============================================
CREATE INDEX IF NOT EXISTS "EntitlementGrant_businessId_revokedAt_endDate_idx"
  ON "EntitlementGrant"("businessId", "revokedAt", "endDate");

CREATE INDEX IF NOT EXISTS "EntitlementGrant_grantedByUserId_idx"
  ON "EntitlementGrant"("grantedByUserId");

-- ============================================
-- 4) Foreign keys
-- ============================================
DO $$ BEGIN
  ALTER TABLE "EntitlementGrant"
    ADD CONSTRAINT "EntitlementGrant_businessId_fkey"
    FOREIGN KEY ("businessId") REFERENCES "Restaurant"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  ALTER TABLE "EntitlementGrant"
    ADD CONSTRAINT "EntitlementGrant_planId_fkey"
    FOREIGN KEY ("planId") REFERENCES "Plan"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  ALTER TABLE "EntitlementGrant"
    ADD CONSTRAINT "EntitlementGrant_grantedByUserId_fkey"
    FOREIGN KEY ("grantedByUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  ALTER TABLE "EntitlementGrant"
    ADD CONSTRAINT "EntitlementGrant_revokedByUserId_fkey"
    FOREIGN KEY ("revokedByUserId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;
