# STAGE 8 — PAYMENT COMPLETION INTEGRITY

**Date:** 2026-11-20 · **Branch:** `integration/canonical-baseline-2026-11-17`
**Commits:** `d42ded8` (implementation) + report commit

## 1. Root causes

- **R7.1:** `PaymentCompletionService` guarded terminal states with `not:'COMPLETED'`/`not:'SUCCESS'` — REFUNDED matched both, so stale/replayed SUCCESS resurrected refunded sales (→COMPLETED, revenue) and transactions (→SUCCESS). Independent review found the same pattern live in `intouch/status/[id]` (unguarded tx write), `tap-and-leave/status/[id]` + `tap-leave-finalization` (unguarded session-sale PAID marking), `onPaymentFailure` sale guard, and irembo webhook idempotency guard (latent).
- **R7.2:** `casExtendSubscriptionRow`'s `updateMany` could throw P2002 when flipping a non-ACTIVE row to ACTIVE while another ACTIVE existed (partial unique index) — uncaught, no retry.

## 2. Files changed

| File | Change |
|---|---|
| `payment-completion.service.ts` | sale guard `notIn:[COMPLETED,REFUNDED]`; tx guard `notIn:[SUCCESS,REFUNDED]`; failure-path sale+tx guards include REFUNDED |
| `payments/intouch/status/[id].ts` | REFUNDED added to terminal early-return |
| `checkout/tap-and-leave/status/[id].ts` | REFUNDED tx never overwritten |
| `tap-leave-finalization.service.ts` | session-sale PAID marking guards `notIn:[PAID,REFUNDED,COMPLETED]` |
| `payments/irembo/webhook.ts` | tx guard `notIn:[SUCCESS,REFUNDED]` (latent hardening) |
| `subscription.engine.ts` | casExtend updateMany P2002→SubscriptionConflictError→retry |

## 3. Verification — disposable PG 16 @127.0.0.1:5544

45/45 migrations; cluster stopped + datadir deleted + port verified closed.
**178/178 tests, 8/8 suites:** payment-callback-integrity (12), refund-clawback, payment-lifecycle, subscription-concurrency, subscription-renewal, subscription-activation, commission-accrual, entitlement-enforcement. tsc clean on touched files.

## 4. Independent review — findings disposition

- **HIGH ×2 fixed:** intouch/status + tap-and-leave resurrection vectors closed.
- **MED fixed:** onPaymentFailure sale-guard asymmetry; irembo webhook latent guard.
- **MED deferred → R8.1:** re-pay-after-refund has no deliberate design — `intouch/initiate` accepts refunded orderIds but PCS correctly refuses resurrection; silent money-taken-nothing-recorded outcome on that rail. Needs product decision + staff re-attestation path definition. **Not fixed** (would be payment redesign — out of scope).
- **LOW backlog:** verify-payment IREMBO branch asymmetry, initiate-momo REFUNDED, webhooks/intouch non-sale stale-FAILED regression, cancelSale/deleteSale terminal gaps, updateSale direct paymentStatus writes, conflict-message cosmetic, casExtend indentation.
- **INFO:** test gaps (R7.4) partially remain.

## 5. Provider policy confirmation

- **IntouchPay** remains the only customer-facing provider (MTN MoMo + Airtel Money) — untouched.
- **IremboPay** backend integration, schema, callbacks fully preserved; only the latent REFUNDED guard was hardened (minimal defect-prevention change). No UI/provider/config work done; remains hidden from customer/guest interfaces.

## 6. Risk register

| ID | Sev | Status |
|---|---|---|
| R7.1 PCS resurrection | MED | **CLOSED** (+ review-found vectors) |
| R7.2 casExtend P2002 | LOW-MED | **CLOSED** |
| **R8.1** re-pay-after-refund design gap | MED | NEW — needs product decision |
| R8.2 status-route residual writers (verify-payment irembo branch, initiate-momo, webhooks/intouch, sales.service) | LOW | NEW — backlog |
| R5.x / F-series | — | unchanged |

## 7. Stage 9 recommendation

1. **R8.1 product decision:** define re-payment-after-refund (new tx + explicit completion override vs staff re-attestation); fix `intouch/initiate` silent no-op.
2. **R8.2:** align remaining status writers (verify-payment irembo branch, initiate-momo REFUNDED, webhooks/intouch stale-FAILED, sales.service terminal guards).
3. Then R5.2 runbook + R5.3 public-intake decision; R5.6 sweep; founder-gated items; F2 still blocked.

**Stopping — awaiting separate founder authorization.**
