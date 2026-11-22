# STAGE 10c — CONCURRENCY & CONDITIONAL-WRITE HARDENING — IMPLEMENTATION REPORT

**Project:** ImboniServe
**Stage:** 10c
**Scope:** R10-04, R10-06, R10-07, R10-14 only
**Branch:** `integration/canonical-baseline-2026-11-17`
**Baseline HEAD:** `456fda1` (MTN callback enum correction report)
**Implementation commit:** `a6fa57d` — `fix(payments): Stage 10c concurrency and conditional-write hardening (R10-04/06/07/14)` — 22 files, +1921/−395

---

## 1. Baseline verification

| Check | Result |
|---|---|
| Branch | `integration/canonical-baseline-2026-11-17` ✓ |
| HEAD at start | `456fda1` ✓ |
| Working tree at start | clean ✓ |
| `7e7a7ac` (Stage 10b impl), `c312a34` (Stage 10b report), `5654ddc` + `456fda1` (MTN correction) | all present ✓ |

The referenced assessment document `docs/audits/STAGE10-READ-ONLY-PAYMENT-INTEGRITY-ASSESSMENT.md` is not committed in this repository; implementation proceeded from the founder authorization text plus direct code inspection.

## 2. What changed

### R10-04 — Initiation-response blind-write race

New shared helper `src/lib/services/payment-status-cas.service.ts` (`casTransactionStatus`): a single `updateMany` whose `status IN (from)` predicate is evaluated under the row lock. Returns `{ applied, current }`; on a lost claim it re-reads the authoritative status. `initiationClosed()` distinguishes a legitimately in-flight transaction (SUCCESS/PENDING/PROCESSING) from a terminal one.

All six initiation-response persistence paths converted from `paymentTransaction.update` to the CAS, with downstream effects gated on `applied`:

- `src/pages/api/payments/intouch/initiate.ts` — ledger event gated; immediate-failure 400 only when applied; response reports authoritative state; `409 PAYMENT_TERMINAL` when the transaction already closed.
- `src/pages/api/checkout/tap-and-leave.ts` — ledger event, DIE shadow events, and the slip `markPaymentFailed` call all gated on `applied` (a stale failure response can no longer mark a paid slip failed); dev-simulate path also CAS'd; `409 PAYMENT_TERMINAL` on closed state.
- `src/pages/api/reservations/[id]/deposit/initiate.ts` — same pattern; `409 PAYMENT_TERMINAL`.
- `src/pages/api/reservations/[id]/cancel.ts` — cancellation-fee initiation write CAS'd; ledger event gated.
- `src/pages/api/subscriptions/initiate-payment.ts` — provider-failure write CAS'd (failure billing event gated); PROCESSING write CAS'd (PROCESSING event gated); `409 PAYMENT_TERMINAL`.
- `src/pages/api/marketplace/orders/pay.ts` — failure write CAS'd; PROCESSING write CAS'd; the `marketplaceOrder` PENDING/reference write and PROCESSING billing event run only when applied, so a paid order cannot be regressed to PENDING by a stale initiation response.

Provider references/metadata are still persisted whenever the conditional write wins; rejected writes persist nothing and trigger no downstream effects.

### R10-06 — Reconciler and payment-finalization races

- `src/lib/services/tap-leave-finalization.service.ts`
  - `finalize()` now claims finalization with one conditional `UPDATE` on the existing `rawStatus` jsonb (`status='SUCCESS' AND finalizedAt IS NULL`), evaluated under the row lock — exactly one of webhook/poll/cron/sweeper wins; losers return `alreadyFinalized` before any side effect.
  - On downstream failure the claim is released **only if the token matches** (`finalizedAt` value written by this caller), so a retry can proceed; the genuine error still propagates.
  - `checkout_completed` event creation is guarded by a `findFirst` — sequential replay cannot duplicate it.
  - `reconcilePendingPayments()` (previously only reachable via cron's private copy) now performs every transition as `casTransactionStatus(id, ['PENDING'], …)`: success→finalize, provider-failure→slip failure, >20 min timeout→failure — each with ledger/slip effects gated on `applied`. A SUCCESS committed mid-poll is never overwritten; if the CAS loses to an already-committed SUCCESS the reconciler still runs the idempotent `finalize` to recover a missed finalization.
- `src/lib/cron.ts` — `scheduleTapLeavePaymentReconcile` duplicate body deleted; delegates to `TapLeaveFinalizationService.reconcilePendingPayments()`. Unused `InTouchService`/`DiningSessionSlipService` imports removed.
- `src/lib/services/reconciliation.service.ts` — nightly expiry is `casTransactionStatus(id, ['PENDING','PROCESSING'], {status:'CANCELLED'})`; a SUCCESS/REFUNDED committed since the candidate scan is authoritative, the write matches zero rows, and no `ReconciliationLog` row is written.
- `src/pages/api/payments/intouch/status/[id].ts` and `src/pages/api/checkout/tap-and-leave/status/[id].ts` — poll-result writes are CAS from the status the poll decided from; ledger events, `PaymentCompletionService`, slip failure marking and finalization run only when `applied`; responses report the authoritative state on a lost CAS (`refunded` wording preserved).

### R10-07 — Sales cancellation, deletion and update concurrency

`src/lib/services/sales.service.ts`:

- New `SaleConflictError` (`code: 'SALE_STATE_CONFLICT'`).
- `updateSale` — the write is now `updateMany` conditioned on `paymentStatus NOT IN (COMPLETED, PAID, REFUNDED)` whenever payment state is touched, evaluated under the row lock. A pure `COMPLETED+isPaid` completion signal strips both fields (PaymentCompletionService performs the real transition) and skips the empty `updateMany` (Prisma matches 0 rows on empty data). `count===0` → re-read → `SaleConflictError` with an accurate message.
- `cancelSale` — read → classify → single conditional `updateMany` (`status` unchanged since read, `isPaid:false`, non-terminal payment state). A payment completing after the pre-read makes the write match zero rows; unrelated concurrent status changes are retried (≤3 attempts); persistent ineligibility/conflict raises `SaleConflictError`. All Stage 8/10a terminal guards (paid, REFUNDED, already-cancelled) preserved.
- `deleteSale` — conditional `deleteMany` with the same unpaid/non-terminal predicate; `count===0` → re-read → classify → `SaleConflictError` or accurate error.
- `src/pages/api/sales/[id].ts` and `src/pages/api/sales/[id]/cancel.ts` map `SaleConflictError` → HTTP 409.

### R10-14 — Addon payment-success double-fulfilment

New `src/lib/services/addon-fulfillment-claim.service.ts` — no schema change; uses the existing `rawRequest` jsonb column:

- `claimAddonFulfillment` — one conditional `UPDATE` setting `fulfillmentClaim`/`fulfillmentClaimedAt`, predicate: `status='SUCCESS'`, `activated<>'true'`, no live claim (lease 10 min). Exactly one concurrent caller wins.
- Winner runs the existing fulfilment switch unchanged, then `markAddonActivated` (token-conditional; sets `activated:true`, clears claim, never touches `status` — a concurrent REFUNDED is not overwritten).
- Fulfilment error → `releaseAddonClaim` (token-matched) → error propagates as 500; retry can proceed. A crashed claim expires after the lease.
- Claim lost → re-read: already-activated → 200 idempotent; non-SUCCESS → 200 not-confirmed; live in-flight claim → 409 `FULFILLMENT_IN_PROGRESS` (caller retries).

## 3. Test evidence

### New deterministic suite — `tests/integration/stage10c-concurrency.test.ts` (1,097 lines)

Deferred-promise barriers and explicit interleavings; no timing sleeps. Real disposable PostgreSQL; database state and side effects asserted, not just responses.

**43/43 PASS**, covering:

- **R10-07 (13):** cancel/delete/update racing payment completion; payment-then-manual-refund vs cancel; eligible unpaid cancel/delete/update still work; REFUNDED cannot be cancelled/deleted/modified; cross-business forbidden; two concurrent cancellations → exactly one wins; API DELETE/cancel racing payment → 409 `SALE_STATE_CONFLICT` with row preserved; pre-read rejection keeps 400 contract.
- **R10-04 (7):** webhook SUCCESS committed while initiation response parked → SUCCESS preserved, response metadata not applied, no duplicate effects; REFUNDED vs late initiation → 409 `PAYMENT_TERMINAL`; PROCESSING/FAILED committed first → no regression; normal pending/success/failure persistence still works; `casTransactionStatus` unit semantics.
- **R10-06 (9):** timeout parked at provider call vs late SUCCESS (both orders); reconciler stale candidate list vs SUCCESS; stale provider FAILED vs committed SUCCESS; reconciler vs REFUNDED; nightly CANCELLED expiry vs SUCCESS (no EXPIRED log) and genuine expiry still logs once; status poller stale FAILED vs webhook SUCCESS; two concurrent finalizations → one checkout event/TipChoice/StaffTip; sequential replays idempotent; REFUNDED never finalized; refund between read and claim blocks finalization; failed finalization releases claim → retry completes once.
- **R10-14 (11):** two concurrent SUCCESS handlers → one fulfilment; handler during in-flight fulfilment → 409 retry, no fulfil; sequential replays fulfil once; legacy additive credit path granted once; refund mid-fulfilment not overwritten; independent second purchase fulfils; failed fulfilment → 500 + claim released + retry succeeds; crashed claim expires after lease; non-addon/non-SUCCESS never claimed.

### Regression suites (all run against the disposable DB unless noted)

| Suite | Result |
|---|---|
| `tests/integration/refund-terminality.test.ts` (Stage 9/10a/10b) | **55/55 PASS** |
| `payment-callback-integrity`, `payment-lifecycle`, `payment-completion-canonical`, `mpca-001a-intouch-webhook-financial-integrity`, `pay-002-tap-and-leave-callback-url`, `pay-002-intouch-document-conformance` | **PASS** (117-test batch; the single failure was the `updateSale` empty-data regression introduced mid-stage — fixed and suite re-verified green) |
| `sales-cancel-ledger`, `sale-item-status`, `addon-payment-success-webhook`, `api/reservations`, `gpv-d012-reservation-lifecycle`, `subscription-activation`, `subscription-concurrency`, `subscription-renewal`, `refund-clawback`, `vercel-cron-hobby-compatibility` | **PASS** (246/250; 4 failures are pre-existing, see §5) |
| `stage10c-concurrency` + `sales-cancel-ledger` + `sale-item-status` + `payment-completion-canonical` (post-fix re-run) | **74/74 PASS** |
| `p3r-channel-remediation` | **36/36 PASS** (after mock repair) |
| `p4r-p1-remediation` | **35/35 PASS** (after mock repair) |
| `j2-intouch-remediation`, `oec-001b-remediation`, `pay-003-callback-url-consistency`, `payment-vat`, `payment-currency-consistency`, `tap-and-leave-fx` | **PASS** |
| `kitchen-sales.smoke` | **6/10 — 4 pre-existing failures** (see §5) |
| `phase-a-lock` | **14/22 — 8 pre-existing failures** (see §5) |

Mock repairs required by the intentional production change (same class as Stage 10a/10b): `p3r` (`sale.findUniqueOrThrow` + P1-2 `updateMany`/`findUniqueOrThrow` resolved values), `p4r` (`paymentTransaction.updateMany` + per-test `{count:1}`), `addon-payment-success-webhook` (`$executeRaw` claim/mark mocks + claim-lost 409 test), `sales-cancel-ledger` (conditional-write mocks).

## 4. Environment & hygiene verification

- Disposable PostgreSQL 17 cluster (`D:\Dev\_s10c_pg`), port 5544, database `imboni_rehearsal` — **45/45 migrations** applied (`SELECT count(*) FROM _prisma_migrations WHERE finished_at IS NOT NULL` → 45).
- `npx tsc --noEmit -p tsconfig.json` filtered to touched files: **0 errors**. (One unrelated pre-existing error remains in untouched `src/pages/api/reservations/[id].ts(87,11)` — `Date | null` vs `Date | undefined`; file not modified by this stage.)
- `git diff --check`: clean.
- **No schema changes, no migrations, no new models/constraints.** Addon claim and finalization claim reuse existing jsonb columns via conditional raw SQL.
- No production access, no push, no merge, no deploy.

## 5. Pre-existing baseline failures (NOT caused by Stage 10c — flagged for founder)

Both suites fail identically at baseline; none of their real (unmocked) module-graph files are in this stage's diff:

1. **`tests/api/kitchen-sales.smoke.test.ts` — 4 failures, all HTTP 402.** The `business.findUnique` mock returns `plan STARTER`, `subscriptions: []`, `trialEndDate: null`, no `entitlementGrants`. Stage 5 commit `d5068c2` (fail-closed entitlement enforcement) post-dates the test's last update (`5b6c5e1`); `withFeatureCheck`→`checkFeatureAccess` correctly denies a business with no ACTIVE subscription/trial/grant. Stale mock, needs an entitlement-shaped fixture — out of scope here.
2. **`tests/security/phase-a-lock.test.ts` — 8 failures.**
   - 4× QR draft (`public/order/draft`): `TypeError: tx.orderToken.updateMany is not a function` — draft.ts:288 consumes QR tokens via `updateMany` (added in `6dca03f`); the suite's `orderToken` mock only has `findUnique`. Stale mock.
   - 4× Executive dashboard (`/api/dashboard/ceo`, `/cfo`): `REDIS_URL is not set` — routes use a Redis-backed dependency with no mock/env in the suite. Environment gap.

Recommendation: a separate test-debt stage should repair both suites (mock entitlement context; add `orderToken.updateMany`; mock or env-stub the dashboard Redis dependency). Neither blocks Stage 10c conclusions — all payment/sales/reservation/subscription/marketplace/addon paths exercised by this stage are green.

## 6. Remaining risks / deferred findings

- R10-09 (CANCELLED→COMPLETED policy), R10-10 (refund provider crash recovery), R10-11/12/13 (marketplace lifecycle/price/reachability), R10-16 (webhook authenticity), R10-17 (tenant assertion review) — explicitly out of scope, untouched.
- `initiationClosed` treats PROCESSING as in-flight; a provider that never confirms leaves the transaction PROCESSING until reconciler timeout paths handle it (unchanged lifecycle).
- The addon claim lease (10 min) bounds crash recovery; a fulfilment slower than the lease could allow a second claim — fulfilment services' own idempotency is the second line of defence (verified for the legacy additive path in tests).
- `cancelSale` retry loop (≤3) converts persistent races to `SaleConflictError`; callers should surface 409/retry to users.
- Pre-existing suite failures in §5 should be scheduled before they mask future regressions.

## 7. Commit

- `a6fa57d` — implementation (22 files: 15 modified routes/services, 2 new services, 4 modified test files, 1 new 1,097-line integration suite).

**GO for Stage 10c. Stopping — awaiting founder review before any further stage.**
