-- G2-D.3: append-only refund + commission reversal records.
-- Additive only: new enums/tables + one nullable-equivalent column with default.

CREATE TYPE "PaymentRefundStatus" AS ENUM ('PENDING', 'SUCCEEDED', 'FAILED');
CREATE TYPE "CommissionReversalSourceType" AS ENUM ('FOUNDER', 'MARKETER', 'AFFILIATE');

CREATE TABLE "PaymentRefund" (
    "id" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "paymentTransactionId" TEXT NOT NULL,
    "businessId" TEXT NOT NULL,
    "refundReference" TEXT NOT NULL,
    "amountCents" INTEGER NOT NULL,
    "reason" TEXT,
    "status" "PaymentRefundStatus" NOT NULL DEFAULT 'PENDING',
    "gatewayRefundReference" TEXT,
    CONSTRAINT "PaymentRefund_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "CommissionReversal" (
    "id" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "paymentRefundId" TEXT NOT NULL,
    "paymentTransactionId" TEXT NOT NULL,
    "businessId" TEXT NOT NULL,
    "sourceType" "CommissionReversalSourceType" NOT NULL,
    "sourceId" TEXT NOT NULL,
    "beneficiaryId" TEXT NOT NULL,
    "amountCents" INTEGER NOT NULL,
    CONSTRAINT "CommissionReversal_pkey" PRIMARY KEY ("id")
);

ALTER TABLE "PaymentTransaction" ADD COLUMN "refundedAmountCents" INTEGER NOT NULL DEFAULT 0;

CREATE UNIQUE INDEX "PaymentRefund_refundReference_key" ON "PaymentRefund"("refundReference");
CREATE INDEX "PaymentRefund_paymentTransactionId_idx" ON "PaymentRefund"("paymentTransactionId");
CREATE INDEX "PaymentRefund_businessId_idx" ON "PaymentRefund"("businessId");
CREATE UNIQUE INDEX "CommissionReversal_paymentRefundId_sourceType_sourceId_key" ON "CommissionReversal"("paymentRefundId", "sourceType", "sourceId");
CREATE INDEX "CommissionReversal_paymentTransactionId_idx" ON "CommissionReversal"("paymentTransactionId");
CREATE INDEX "CommissionReversal_businessId_idx" ON "CommissionReversal"("businessId");
CREATE INDEX "CommissionReversal_sourceType_beneficiaryId_idx" ON "CommissionReversal"("sourceType", "beneficiaryId");

ALTER TABLE "PaymentRefund" ADD CONSTRAINT "PaymentRefund_paymentTransactionId_fkey" FOREIGN KEY ("paymentTransactionId") REFERENCES "PaymentTransaction"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "CommissionReversal" ADD CONSTRAINT "CommissionReversal_paymentRefundId_fkey" FOREIGN KEY ("paymentRefundId") REFERENCES "PaymentRefund"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Negative-forward settlement markers: a reversal nets against exactly one payout.
ALTER TABLE "CommissionReversal" ADD COLUMN "offsetByPayoutId" TEXT;
ALTER TABLE "CommissionReversal" ADD COLUMN "offsetAt" TIMESTAMP(3);
