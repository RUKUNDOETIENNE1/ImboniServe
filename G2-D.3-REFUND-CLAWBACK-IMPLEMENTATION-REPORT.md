# G2-D.3 — Refunds + Commission Clawback — Implementation Report

**Scope:** Append-only, idempotent refunds + proportional commission clawback per PD-04/PD-06. InTouch only. Subscription entitlement deliberately unchanged.
**Date:** 2026-10-07

## 1. Files changed

| File | Change |
|---|---|
| `prisma/schema.prisma` | `PaymentRefund` + `CommissionReversal` models; `PaymentRefundStatus` + `CommissionReversalSourceType` enums; `PaymentTransaction.refundedAmountCents` + `refunds` relation |
| `prisma/migrations/20261007130000_g2d3_refund_clawback/migration.sql` | **New.** 2 enums, 2 tables, `refundedAmountCents`, unique + FK indexes, settle markers |
| `src/lib/services/refund.service.ts` | **New.** `RefundService.processRefund` — canonical refund processor |
| `src/lib/services/billing-ledger.service.ts` | `BillingEventInput` gains `amountCents` + `idempotencyKey` overrides (refund-scoped entries) |
| `src/lib/payments/providers/intouch.provider.ts` | `mapInTouchStatus` maps `refunded/refund/reversed/reversal` → `REFUNDED` (was silently → PENDING→FAILED) |
| `src/pages/api/webhooks/intouch.ts` | REFUNDED-terminal transition guard; REFUNDED branch → `RefundService.processRefund(providerConfirmed)`; duplicate check now only skips repeated SUCCESS |
| `src/pages/api/payments/refunds.ts` | Rewritten to delegate to `RefundService`; optional client `refundReference` for replay dedupe |
| `src/lib/services/founder-commission.service.ts` | `requestPayout` nets unsettled reversals (negative-forward) + stamps `offsetByPayoutId`; `getCommissionStats` exposes `reversed`/`net` |
| `src/lib/services/marketer-commission.service.ts` | `getCommissionStats` exposes `reversed`/`net` |
| `src/pages/api/admin/founder-partners/payouts/[id].ts` | Reject branch un-stamps reversal offsets so the debt re-nets |
| `src/pages/api/admin/revenue-operations/index.ts` | All 5 SUBSCRIPTION-domain revenue reads net `PAYMENT_REFUNDED` entries |
| `tests/integration/refund-clawback.test.ts` | **New.** 21 real-DB tests |
| `tests/reliability/oec-001f-remediation.test.ts` | Updated source-grep assertions for the delegated architecture (same semantics, now in service) |
| `tests/reliability/pay-003-callback-url-consistency.test.ts` | Flipped documented-P0 assertion to the fixed `'2001'` code |

## 2–3. Schema / migration

`20261007130000_g2d3_refund_clawback` — additive only:
- `PaymentRefund(id, paymentTransactionId FK CASCADE, businessId, refundReference UNIQUE, amountCents, reason, status PENDING|SUCCEEDED|FAILED, gatewayRefundReference, timestamps)`
- `CommissionReversal(id, paymentRefundId FK, paymentTransactionId, businessId, sourceType, sourceId, beneficiaryId, amountCents, offsetByPayoutId, offsetAt)` + `@@unique([paymentRefundId, sourceType, sourceId])`
- `PaymentTransaction.refundedAmountCents Int @default(0)`

Applied to rehearsal DB `127.0.0.1:5545/imboni_rehearsal` via `prisma db execute` — verified: both tables + column present. NOTE: the rehearsal cluster moved to **port 5545** this session — port 5544 refused socket binds (Windows-level denial, not exhaustion). `.env.test` still says 5544; tests were run with `TEST_DATABASE_URL` env override so the tracked file is unchanged. **If 5544 remains unbindable, `.env.test` needs updating when convenient.**

Also noteworthy: this cluster had neither D.1 nor D.2 migrations applied (the earlier sessions' rehearsal target was a different instance); both migrations were applied first — all three now present.

## 4–6. Refund state model

`processRefund` phases:
1. **Atomic claim** — inside `$transaction`: conditional `updateMany(WHERE refundedAmountCents ≤ amountCents−delta)` increments the running total under Postgres row lock (concurrent second claim re-reads post-lock value → fails → `over_refund`), then `PaymentRefund` PENDING created. `refundReference @unique` → P2002 → `already_processed` (SUCCEEDED) / `in_progress` (PENDING).
2. **Provider** — `InTouchService.requestDeposit` with `refundReference` as `requesttransactionid` (skipped entirely when `providerConfirmed` — webhook path). Success = `'2001'` (documented) or legacy `'200'`. Failure → refund FAILED + claim released.
3. **Finalize** — refund SUCCEEDED; `status=REFUNDED` **only when cumulative = original amount** (then sale `REFUNDED`/`isPaid=false` + marketplace order `REFUNDED`); proportional `CommissionReversal` rows; `PAYMENT_REFUNDED` FLE with the **actual refund amount** + key `refund:<refundId>`.

**Partial:** txn stays SUCCESS; `refundedAmountCents` tracks the running total; sale/marketplace untouched. **Full:** terminal REFUNDED only on 100%.

## 7–8. Idempotency + ledger

| Hazard | Invariant |
|---|---|
| Replayed refund reference | `PaymentRefund.refundReference @unique` → already_processed |
| Concurrent full refunds | conditional-UPDATE row lock — one wins |
| Concurrent partials over limit | same — second fails over-refund check |
| Double clawback per refund | `@@unique([paymentRefundId, sourceType, sourceId])` → P2002 skip |
| Duplicate ledger reversal | `FinancialLedgerEntry.idempotencyKey` = `refund:<refundId>` |
| Provider double-debit | `requesttransactionid` = refundReference; refund row PENDING before call |
| Stale SUCCESS after refund | REFUNDED-terminal guard in webhook |

## 9–11. Commission reversal behavior

- Resolution strictly via `paymentTransactionId` (D.2 FKs) — never by business/attribution.
- **Cumulative-target math:** `target = round(commission.amountCents × totalRefunded / tx.amountCents)`; `delta = target − alreadyReversed`. Converges exactly to the original at full refund; can never exceed it; integer cents only.
- Historical basis: reversal nets against the stored `amountCents` — the rate snapshot is never re-read, so a later renegotiation cannot leak into a clawback.
- Unpaid founder/marketer → outstanding economics reduced; **paid founder** → reversal stays unsettled until `requestPayout` nets it and stamps `offsetByPayoutId` (reject un-stamps); **paid marketer** → `availableBalance` decremented (negative-forward blocks overpayment); PENDING→`pendingBalance` decremented. Original rows never modified.

## 12. Delayed-webhook protection

`REFUNDED` is terminal: any non-REFUNDED status on a refunded txn returns early (`stale status ignored`) — placed before the sale-completion path so the canonical engine can't be triggered either. The pre-existing `webhookVerified && SUCCESS` duplicate check was narrowed to `mappedStatus === SUCCESS` only, so a legitimate REFUNDED notification reaches refund processing.

## 13. Revenue correction

`revenue-operations`: all SUBSCRIPTION-domain sums now subtract `PAYMENT_REFUNDED` totals (total, last-month, MRR/current-month, reconciliation, trend — trend renders reversals as negative entries). Canonical `completedRevenueWhere()` unchanged — fully-refunded sales already excluded; partial-refund order sales remain COMPLETED revenue with the FLE reversal carrying the netting (same as before; order-level partial netting at the sale row is intentionally not faked).

## 14. Subscription entitlement boundary

Untouched by design — subscription stays ACTIVE after any refund (verified by test). Lifecycle decisions are D.4/D.5.

## 15–16. Tests + rehearsal DB

`tests/integration/refund-clawback.test.ts` — **21/21 on real rehearsal Postgres** (no prisma mocks): full/partial/multi-partial refunds, over-refund, concurrent claims (real row-lock), replay dedupe, provider failure + retry, per-family proportional reversal, historical snapshot intact, PAID negative-forward, wallet buckets, no-attribution, tenant isolation, stale-SUCCESS guard, provider-REFUNDED webhook → canonical path without re-calling provider.

Stale-suite updates: `oec-001f` source-greps now assert the delegated service (same semantic checks); `pay-003` flips to asserting the **fixed** `'2001'` success code — a real P0 defect repaired as part of this rewrite.

## 17. Remaining risks

- Partial refund of an **order Sale** keeps the sale revenue-complete at row level (FLE nets for reporting) — order-level partial-refund economics is a D.6/read-model consideration.
- A stale FAILED webhook on a partially-refunded SUCCESS txn can still flip status (terminal-SUCCESS regression guard not added — out of audited scope; flagged P2).
- Webhook-initiated refunds use remaining-amount semantics (`WHREF-<txn>-<providerRef>`); if InTouch ever supports provider-initiated partials, payload amount parsing may need revisiting.
- `refundReference` retry after FAILED requires a new reference (documented).
- Affiliate reversals are recorded receivables — `AffiliateCommissionNew` has no live payout writer to net against (pre-existing gap, unchanged).

## 18. Explicit D.4/D.5+ items not implemented

Activation self-heal + amount coverage + duplicate-subscription dedupe + 30-day hardcode (D.4); renewals (D.5); dashboard/read-model reconciliation beyond revenue netting (D.6); billing unlock (D.7); subscription entitlement revocation on refund; Irembo/PesaPal refund parity (parked).
