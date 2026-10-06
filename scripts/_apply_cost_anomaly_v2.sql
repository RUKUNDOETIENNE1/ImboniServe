-- ── db-safety-guard (G2-A) ─────────────────────────────────────────────────
-- Refuses to run unless the connected database is a recognised disposable/test
-- database. To run deliberately against another database, confirm the exact
-- name via a custom GUC, e.g.:
--   PGOPTIONS="-c app.confirm_db_name=<db_name>" psql -f <this file>
-- (psql: \set won't work here; the GUC is read inside the DO block.)
-- ───────────────────────────────────────────────────────────────────────────
DO $dbguard$
BEGIN
  IF current_setting('app.confirm_db_name', true) IS DISTINCT FROM current_database()
     AND current_database() !~* 'rehearsal|_test$|^test_|_test_|_dev$|^dev_|_dev_|_e2e$|^e2e_|_e2e_|scratch|disposable|sandbox' THEN
    RAISE EXCEPTION '[db-guard] refusing to run against database "%" — not a recognised disposable/test database. Re-run with PGOPTIONS="-c app.confirm_db_name=%" to proceed deliberately.', current_database(), current_database();
  END IF;
END
$dbguard$;

-- Apply CostAnomalyAlert using correct live table name "Restaurant" (not "Business")
-- All clauses use IF NOT EXISTS - fully idempotent

CREATE TABLE IF NOT EXISTS "CostAnomalyAlert" (
  "id"                        TEXT      PRIMARY KEY NOT NULL DEFAULT gen_random_uuid()::text,
  "businessId"                TEXT      NOT NULL,
  "supplierId"                TEXT      NOT NULL,
  "grnItemId"                 TEXT,
  "productName"               TEXT      NOT NULL,
  "unit"                      TEXT      NOT NULL,
  "observedUnitPriceCents"    INTEGER   NOT NULL,
  "trailingAvgUnitPriceCents" INTEGER   NOT NULL,
  "trailingStdDevCents"       REAL,
  "deltaPercent"              REAL      NOT NULL,
  "zScore"                    REAL,
  "thresholdPercent"          REAL      NOT NULL DEFAULT 10,
  "severity"                  TEXT      NOT NULL DEFAULT 'MEDIUM',
  "status"                    TEXT      NOT NULL DEFAULT 'OPEN',
  "notes"                     TEXT,
  "createdAt"                 TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "resolvedAt"                TIMESTAMP(3),
  CONSTRAINT "CostAnomalyAlert_businessId_fkey"  FOREIGN KEY ("businessId")  REFERENCES "Restaurant"("id")             ON DELETE CASCADE  ON UPDATE CASCADE,
  CONSTRAINT "CostAnomalyAlert_supplierId_fkey"  FOREIGN KEY ("supplierId")  REFERENCES "Supplier"("id")               ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "CostAnomalyAlert_grnItemId_fkey"   FOREIGN KEY ("grnItemId")   REFERENCES "GoodsReceivedNoteItem"("id")  ON DELETE SET NULL ON UPDATE CASCADE
);

CREATE INDEX IF NOT EXISTS "CostAnomalyAlert_business_status_idx"  ON "CostAnomalyAlert"("businessId", "status");
CREATE INDEX IF NOT EXISTS "CostAnomalyAlert_supplier_status_idx"  ON "CostAnomalyAlert"("supplierId", "status");
CREATE INDEX IF NOT EXISTS "CostAnomalyAlert_business_created_idx" ON "CostAnomalyAlert"("businessId", "createdAt" DESC);
