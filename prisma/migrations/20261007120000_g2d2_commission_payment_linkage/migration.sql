-- G2-D.2: canonical payment linkage + idempotency for commission accrual
-- Additive: nullable FK columns + unique constraints.
-- FounderCommission / MarketerCommission gain paymentTransactionId
-- (nullable so legacy rows remain valid; Postgres treats NULLs as distinct).
-- AffiliateCommissionNew already has paymentTransactionId; it gains the
-- uniqueness invariant (paymentTransactionId, commissionType) that permits
-- RECURRING + WELCOME_RECRUITER per payment but never duplicates either.

ALTER TABLE "FounderCommission"
  ADD COLUMN "paymentTransactionId" TEXT;

ALTER TABLE "MarketerCommission"
  ADD COLUMN "paymentTransactionId" TEXT;

ALTER TABLE "FounderCommission"
  ADD CONSTRAINT "FounderCommission_paymentTransactionId_fkey"
    FOREIGN KEY ("paymentTransactionId") REFERENCES "PaymentTransaction"("id")
    ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "MarketerCommission"
  ADD CONSTRAINT "MarketerCommission_paymentTransactionId_fkey"
    FOREIGN KEY ("paymentTransactionId") REFERENCES "PaymentTransaction"("id")
    ON DELETE SET NULL ON UPDATE CASCADE;

CREATE UNIQUE INDEX "FounderCommission_paymentTransactionId_type_key"
  ON "FounderCommission"("paymentTransactionId", "type");

CREATE UNIQUE INDEX "MarketerCommission_paymentTransactionId_type_key"
  ON "MarketerCommission"("paymentTransactionId", "type");

CREATE UNIQUE INDEX "AffiliateCommissionNew_paymentTransactionId_commissionType_key"
  ON "AffiliateCommissionNew"("paymentTransactionId", "commissionType");
