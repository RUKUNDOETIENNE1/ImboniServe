-- G2-D.1: canonical commission rate foundation
-- Additive, nullable columns only — non-breaking.
-- ProfessionalMarketer gains negotiated commission terms;
-- MarketerCommission gains the historical rate snapshot.

ALTER TABLE "ProfessionalMarketer"
  ADD COLUMN "commissionRatePercent" DOUBLE PRECISION,
  ADD COLUMN "signupBonusCents" INTEGER;

ALTER TABLE "MarketerCommission"
  ADD COLUMN "ratePercent" DOUBLE PRECISION;
