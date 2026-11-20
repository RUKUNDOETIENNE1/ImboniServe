# STAGE 9 — REFUND TERMINALITY & PAYMENT STATUS WRITER ALIGNMENT

**Date:** 2026-11-20 · **Branch:** `integration/canonical-baseline-2026-11-17`
**Commits:** `9d4377d` (implementation) + report commit

## 1. Founder decision implemented — Option A

A fully refunded order is permanently closed; a new purchase requires a new order. No retry/re-payment mechanism was created; PCS terminal protections untouched.

## 2. Files changed (10)

| File | Change |
|---|---|
| `payments/intouch/initiate.ts` | REFUNDED → 409 `ORDER_REFUNDED_CLOSED` pre-write; COMPLETED/PAID → 409 `ORDER_ALREADY_PAID` (closes double-charge: PCS would no-op while customer is charged) |
| `payments/momo/initiate.ts` | REFUNDED order + REFUNDED tx rejected; tx CAS restricted to retryable `{PENDING,FAILED,CANCELLED}`; sale CAS terminal-exclusion; observable `console.error` on post-provider-call claim loss |
| `payments/irembo/initiate-momo.ts` | REFUNDED → 400; in-flight push (`referenceId` set + PENDING/PROCESSING) → 409; CAS `{PENDING,FAILED}` + read `referenceId` (concurrent double-push closed) |
| `subscriptions/verify-payment.ts` | IREMBO branch: SUCCESS/REFUNDED terminal — stale provider status skipped, no ledger event |
| `webhooks/intouch.ts` | Non-sale path → CAS `notIn[SUCCESS,REFUNDED]`; billing event only on real transition |
| `sales.service.ts` | cancelSale/deleteSale refuse REFUNDED; updateSale blocks payment-state changes on COMPLETED/PAID/REFUNDED (idempotent completion preserved); direct REFUNDED marking blocked only for INTOUCH-linked sales |
| `orders/[id]/confirm-payment.ts` | COMPLETED/PAID/REFUNDED → 409 |
| `public/order/confirm.ts` | REFUNDED → 409 (no re-confirm/kitchen re-dispatch); `paymentStatus` added to select |
| `refund.service.ts` | Sale resolution fallback via `referenceId` (initiate rail never sets `Sale.paymentTransactionId`) — full refunds now actually mark orders REFUNDED |
| `tests/integration/refund-terminality.test.ts` | New — 17 real-PG tests |

## 3. Independent review — findings & dispositions

| Finding | Sev | Disposition |
|---|---|---|
| F1: refunded sale never marked REFUNDED on referenceId-linked rail | **HIGH** | **FIXED** — RefundService referenceId fallback + regression test |
| F2: blanket REFUNDED-marking block removed only refund path for non-INTOUCH sales | MED | **FIXED** — block scoped to INTOUCH-linked sales; manual marking preserved where no canonical path exists |
| F3: COMPLETED/PAID orders re-initiable via intouch/initiate (double-charge) | MED | **FIXED** — 409 `ORDER_ALREADY_PAID` |
| F4/F5: CAS permitted PROCESSING overwrite / sequential re-push | MED-LOW | **FIXED** — retryable-status CAS + referenceId optimistic claim + in-flight push block |
| F6: post-provider-call CAS failure silent | LOW | **FIXED** — observable error logging |
| F7/F8: confirm-payment + public confirm lacked terminal guards | LOW | **FIXED** |
| F9: residual TOCTOU writers (intouch/status rawStatus, cron, tap-leave-finalization tx writes, reconciliation, addons/payment-success, momo/status) | LOW | **R9.1 backlog** — same class, narrower windows, beyond identified writers |
| F10: onPaymentFailure emits events on no-op CAS | LOW | R9.2 backlog |
| F11: marketplace pay.ts + webhook lack terminal guards | LOW | R9.3 backlog — needs product decision (Option A scope = storefront orders?) |
| F12/F13/F14: test nits, dead SUCCESS arm, PCS bypass edge | NIT | noted |

## 4. Verification — disposable PG 16 @127.0.0.1:5544

45/45 migrations; **17/17 new tests** (every changed writer, refund→sale linkage, legit-flow preservation, concurrent-claim CAS); **200/200 regression** across 9 suites (callback-integrity, refund-clawback, payment-lifecycle, subscription ×3, commission, entitlement, order-engine); tsc clean on touched files. **Cluster stopped, datadir deleted, port verified closed.**

## 5. Provider policy

IntouchPay remains sole customer-facing provider (MTN + Airtel). IremboPay backend/schema/callbacks preserved and hidden — only minimal defect-prevention guards touched (initiate-momo, verify-payment branch, webhook idempotency). No new providers/methods; no Customer-One scope change.

## 6. Risk register

| ID | Sev | Status |
|---|---|---|
| R8.1 re-pay-after-refund | MED | **CLOSED** — Option A enforced at all initiation rails |
| R8.2 writer alignment | LOW | **CLOSED** for identified writers |
| **R9.1** residual TOCTOU status writers | LOW | NEW — backlog |
| **R9.2** onPaymentFailure event-on-noop | LOW | NEW — backlog |
| **R9.3** marketplace terminal guards | LOW | NEW — needs product decision |
| R5.x / F-series | — | unchanged |

## 7. Stage 10 recommendation

1. R9.1 CAS sweep of remaining status writers (bounded, mechanical)
2. R9.2 gate failure events on CAS win; R9.3 marketplace Option-A decision
3. Then R5.2 runbook + R5.3 public-intake decision; R5.6 sweep; founder-gated items; F2 still blocked

**Stopping — awaiting separate founder authorization.**
