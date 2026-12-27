-- DBE hardening F4-A: persist the committed Sale id on the idempotency row
-- inside the order-creation transaction, so a retry can recover the order
-- even if the process dies between commit and storeResponse.
ALTER TABLE "IdempotencyKey" ADD COLUMN "saleId" TEXT;
