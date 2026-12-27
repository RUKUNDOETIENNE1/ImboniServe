# STAGE 10b — PAYMENT EVENT INTEGRITY
## Implementation & Verification Report

**Authorization:** Founder-approved, limited implementation — R10-02, R10-03, R10-05, R10-18 only
**Branch:** `integration/canonical-baseline-2026-11-17`
**Starting HEAD:** `31ed770` (Stage 10a report commit) — verified clean before work began
**Implementation commit:** `7e7a7ac`
**Date:** 2026-11-22

---

## 1. Executive summary

Four payment-integrity defects were corrected so that duplicated, delayed, reordered, or contradictory provider events can no longer corrupt payment state, billing records, or customer-facing status text:

- **R10-02** — InTouch webhook downstream effects (tap-and-leave slip finalize/fail, reservation deposit updates, subscription activation, commission accrual, marketplace order reversal) are now gated on the transaction's CAS status transition actually applying. A stale FAILED/PROCESSING event arriving after SUCCESS returns 200 but triggers zero side effects.
- **R10-03** — The non-sale webhook CAS now excludes the incoming status itself, so same-status replays (FAILED/FAILED, CANCELLED/CANCELLED, PROCESSING/PROCESSING) match zero rows and cannot create duplicate `BillingEvent`/`FinancialLedgerEntry` records. Dedup is status-based under the row lock — no timestamp bucket, no schema change.
- **R10-05** — `PaymentCompletionService.onPaymentFailure` now treats `PAID` as terminal for the sale guard and emits `PAYMENT_FAILED` billing/audit events only when at least one conditional update applied. `momo/status` only invokes the failure path for `PENDING`/`PROCESSING` transactions.
- **R10-18** — `intouch/status/[id]` and `checkout/tap-and-leave/status/[id]` now report `REFUNDED` payments as `refunded` / "Payment refunded" instead of `failed` / "Payment failed". Tap-and-leave also early-returns on REFUNDED without polling the provider.

**Result: 55/55 suite tests + 222/222 regression tests pass on disposable PostgreSQL (45/45 migrations). GO for Stage 10b.**

## 2. Founder-authorized scope

| Finding | Scope |
|---|---|
| R10-02 | Stale webhook downstream effects — gate on applied transition |
| R10-03 | Duplicate billing events — same-status replay idempotency, no migration |
| R10-05 | Contradictory payment-failure events — PCS `onPaymentFailure` + MTN/status handlers |
| R10-18 | Customer-facing REFUNDED status text on affected status surfaces |

Explicitly NOT implemented: R10-04, R10-06, R10-07, R10-09 through R10-17 (except none), marketplace redesign, IremboPay changes, new providers, schema/migration changes, Stage 10c.

## 3. Starting branch and HEAD

- Branch: `integration/canonical-baseline-2026-11-17` ✔
- HEAD at start: `31ed770 docs: Stage 10a correct-Stage-9 report` ✔
- Stage 10a commits present: `9172f13`, `31ed770` ✔
- `git status --short`: clean (0 lines); pre-existing stash `stash@{0}` untouched ✔

## 4. Exact files changed

| File | Change |
|---|---|
| `src/pages/api/webhooks/intouch.ts` | R10-02 transition-applied gate + R10-03 same-status CAS exclusion |
| `src/lib/services/payment-completion.service.ts` | R10-05 PAID terminal guard + event gating on applied count |
| `src/pages/api/payments/momo/status/[transactionId].ts` | R10-05 failure path restricted to PENDING/PROCESSING |
| `src/pages/api/payments/intouch/status/[id].ts` | R10-18 REFUNDED → 'refunded'/'Payment refunded' |
| `src/pages/api/checkout/tap-and-leave/status/[id].ts` | R10-18 REFUNDED early-return + accurate status/message |
| `tests/integration/refund-terminality.test.ts` | +21 Stage 10b tests; MoMoService/table-session-auth mocks; imports |
| `tests/reliability/mpca-001a-intouch-webhook-financial-integrity.test.ts` | Two CAS `notIn` expectations updated for R10-03 |

No schema or migration files changed.

## 5. R10-02 implementation details

`webhooks/intouch.ts`:

- Added `paymentTransitionApplied` flag. Set `true` only when (a) the sale path completed via `PaymentCompletionService.onPaymentSuccess`, or (b) the non-sale `updateMany` CAS returned `count > 0`.
- The CAS `where` is evaluated under the row lock at write time — no read-then-write race.
- After metrics counters, `if (!paymentTransitionApplied) return 200` — before any downstream block (slip finalize/fail, reservation deposit, subscription activation, commission accrual, marketplace reversal).
- REFUNDED terminal protections (lines ~154-163) and the SUCCESS+SUCCESS duplicate early-return are unchanged.
- Legitimate first-time FAILED/PROCESSING/CANCELLED still transition and run their downstream effects.

## 6. R10-03 implementation details

Same CAS site: `status: { notIn: [SUCCESS, REFUNDED, mappedStatus] }`.

- A same-status replay now matches zero rows → `count = 0` → no `BillingEvent`, no `FinancialLedgerEntry`, no downstream effects.
- Genuine new transitions still record: FAILED→SUCCESS allowed (FAILED not excluded), PENDING→PROCESSING/FAILED/CANCELLED/SUCCESS all allowed.
- Concurrent duplicate deliveries serialize on the row lock: exactly one winner emits the event (verified by test).
- Dedup is purely status-based — immune to the previous one-second `idempotencyKey` bucket in `logBillingEvent` (that bucket only ever guarded the ledger mirror, which already caught P2002; the `BillingEvent` row itself had no dedup — now unreachable for replays).
- **No migration required** — `BillingEvent` has no uniqueness constraint and none was needed because the webhook CAS is the authoritative gate.

## 7. R10-05 implementation details

`payment-completion.service.ts` `onPaymentFailure`:

- Sale guard `notIn` now includes `'PAID'` — a paid sale can never transition to FAILED here.
- Both `updateMany` results captured; if `saleClaim.count + txClaimCount === 0`, the method logs and returns before emitting `PAYMENT_FAILED` billing event or `PAYMENT_FAILED` audit entry.
- Tx guard already excluded SUCCESS/CANCELLED/REFUNDED; combined with the count gate, SUCCESS/REFUNDED transactions produce zero contradictory events.

`momo/status/[transactionId].ts`:

- Failure branch now requires `paymentTx.status ∈ {PENDING, PROCESSING}` — a stale provider FAILED on SUCCESS/FAILED/REFUNDED/CANCELLED transactions never reaches the failure handler.

`intouch/status/[id].ts` already early-returns on SUCCESS/FAILED/REFUNDED before polling; its `newStatus === 'FAILED'` branch can therefore only fire for non-terminal stored states, and the PCS count-gate covers any residual case.

## 8. R10-18 implementation details

- `intouch/status/[id].ts`: terminal-state response maps REFUNDED → `status: 'refunded'`, `message: 'Payment refunded'` (was `'failed'`/`'Payment failed'`).
- `tap-and-leave/status/[id].ts`: REFUNDED added to the terminal early-return (previously fell through to a provider poll and reported the provider's latest status); response reports `'refunded'`/`'Payment refunded'`. The post-poll response path also reports REFUNDED accurately as defense-in-depth.
- No localization keys changed — these routes return English status strings per existing convention; no translation project undertaken.

## 9. Authorization and audit verification

- Manual refund admin gate (Stage 10a) untouched; `updateSale` REFUNDED rejection intact.
- No new permissions, roles, or auth surfaces introduced.
- Failure-path audit (`PAYMENT_FAILED`) now fires only on applied transitions — verified: 0 audit rows on stale/terminal inputs, 1 on legitimate failure.

## 10. Database test evidence

Disposable PostgreSQL 17 cluster (`D:/Dev/_s10b_pg/data`), port 5544, database `imoni_rehearsal` (the db-guard-pinned disposable target), **45/45 migrations applied** (`SELECT count(*) FROM _prisma_migrations` = 45). No production access.

New Stage 10b tests (21) in `tests/integration/refund-terminality.test.ts`, all against real PostgreSQL:

- **R10-02 (7):** stale FAILED on SUCCESS → status stays SUCCESS + 0 PAYMENT_FAILED events + all 5 downstream spies uncalled; stale PROCESSING same; marketplace-linked tx → `marketplaceOrder.update` never called + `paymentStatus` stays COMPLETED (real MarketplaceOrder row); reservation-reference tx → `updateDepositStatus` never called; valid first FAILED works; valid first PROCESSING works; REFUNDED rejects stale FAILED.
- **R10-03 (6):** repeated FAILED → exactly 1 event; repeated CANCELLED → 1; repeated PROCESSING → 1; FAILED→SUCCESS genuine transition records both events; concurrent duplicate FAILED (`Promise.all`) → 1 event; replay after simulated time offset → still 1 (status-based, not time-bucket).
- **R10-05 (5):** PAID sale + SUCCESS tx → unchanged state, 0 events, 0 audit; REFUNDED tx → unchanged, 0 events; legitimate PENDING failure → FAILED + 1 event + 1 audit; momo/status stale FAILED on SUCCESS → no event; momo/status eligible PENDING failure → works.
- **R10-18 (3):** intouch/status REFUNDED → 'refunded'/'Payment refunded' (not 'Payment failed'); intouch/status FAILED → 'failed' preserved; tap-and-leave/status REFUNDED → 'refunded' without provider poll.

## 11. Concurrency test evidence

- Concurrent duplicate FAILED webhooks via `Promise.all` on the same PENDING transaction → exactly one `PAYMENT_FAILED` BillingEvent (row-lock serialization, deterministic — no sleeps).
- All race assertions use conditional-write counts, not timing.

## 12. Regression results

| Suite | Result |
|---|---|
| `tests/integration/refund-terminality.test.ts` (Stage 9 + 10a + 10b) | **55/55 PASS** |
| `tests/integration/payment-callback-integrity.test.ts` | PASS |
| `tests/integration/payment-lifecycle.test.ts` | PASS |
| `tests/integration/subscription-concurrency.test.ts` | PASS |
| `tests/integration/refund-clawback.test.ts` | PASS |
| `tests/integration/subscription-activation.test.ts` | PASS |
| `tests/integration/subscription-renewal.test.ts` | PASS |
| `tests/security/p1b-public-order-access.test.ts` | PASS |
| `tests/security/p3r-channel-remediation.test.ts` | PASS |
| `tests/reliability/mpca-001a-intouch-webhook-financial-integrity.test.ts` | PASS (after mock update) |
| `tests/reliability/j2-intouch-remediation.test.ts` | PASS |
| `tests/security/addon-payment-success-webhook.test.ts` | PASS |
| `tests/services/sales-cancel-ledger.test.ts` | PASS |

**Totals: 55 + 222 = 277 tests passed, 0 failed** across 13 suites.

TypeScript: `npx tsc --noEmit -p tsconfig.json` — zero errors in all touched files. (Repo-wide tsc has pre-existing unrelated errors in `src/app/api/*`, `src/components`, `src/lib/intelligence`, `scripts/`, and `src/pages/api/payments/mtn-momo/callback.ts:118` `BillingEventType.PAYMENT_PENDING` — see §14.)

`git diff --check`: clean.

## 13. Exact commands executed

```bash
# baseline
git branch --show-current && git log --oneline -3 && git status --short && git stash list

# disposable DB (PG17 binaries at D:/Dev/_f1_pg17/pgsql/bin)
initdb -D /d/Dev/_s10b_pg/data -U postgres --auth=trust
pg_ctl -D /d/Dev/_s10b_pg/data -o "-p 5544" -l /d/Dev/_s10b_pg/log start
createdb -h 127.0.0.1 -p 5544 -U postgres -E UTF8 -T template0 imboni_rehearsal
DATABASE_URL="postgresql://postgres:postgres@127.0.0.1:5544/imboni_rehearsal" \
DIRECT_URL="postgresql://postgres:postgres@127.0.0.1:5544/imboni_rehearsal" \
  npx prisma migrate deploy        # 45/45 applied
psql ... -tAc "SELECT count(*) FROM _prisma_migrations WHERE finished_at IS NOT NULL"  # 45

# tests
npx jest tests/integration/refund-terminality.test.ts --runInBand          # 55/55
npx jest <12-suite regression batch> --runInBand                           # 179+2f → fixed
npx jest tests/reliability/mpca-001a-... j2-... addon-... sales-cancel-ledger --runInBand  # 43/43

# checks
git diff --check        # clean
npx tsc --noEmit -p tsconfig.json | grep <touched files>   # 0 errors
git add -A && git commit   # 7e7a7ac
```

## 14. Remaining limitations

- **Pre-existing typecheck error (not introduced, not fixed — out of scope):** `src/pages/api/payments/mtn-momo/callback.ts:118` references `BillingEventType.PAYMENT_PENDING`, which does not exist in the enum (actual member is `PAYMENT_PROCESSING`). This is a latent runtime bug on the non-success/non-failed branch of the MTN callback, present since Stage 7 (`4dbf01e`). Flagging for founder decision — fixing it is a one-word change but outside Stage 10b scope.
- Repo-wide `tsc` has numerous pre-existing errors unrelated to this stage (`src/app/api/*`, `src/components/FeatureGate.tsx`, `src/lib/intelligence/*`, `scripts/*`).
- Different-status concurrent webhooks (e.g., FAILED vs SUCCESS arriving simultaneously) can still both win their CAS — last-writer-wins on status with both events recorded. This is inherent provider-ordering ambiguity; the mandate's same-status dedup (R10-03) and stale-after-terminal gating (R10-02) are addressed. Full cross-status ordering is Stage 10c territory (R10-06 reconciler).
- `PaymentCompletionService.onPaymentSuccess` idempotent-skip still allows downstream effects to re-run on the canonical path — each downstream effect has its own idempotency (finalizedAt marker, CAS guards, unique constraints). Unchanged from prior behavior.
- Marketplace payment policy, IremboPay, webhook authenticity (R10-16), PCS tenant assertion (R10-17) remain deferred per authorization.

## 15. Stage 10b/10c confirmation

**No Stage 10c work was implemented.** No R10-04/06/07/09/10/11/12/13/14/16/17 changes. No marketplace policy changes. No IremboPay changes. No new providers. No schema or migration changes. No production access, push, merge, or deploy.

## 16. Final GO/NO-GO assessment

**GO for Stage 10b.**

- R10-02: stale webhook events can no longer trigger downstream effects — verified on real PostgreSQL with spies proving zero side-effect invocations.
- R10-03: same-status replays produce exactly one billing event — verified sequentially, concurrently, and across time offsets; no migration needed.
- R10-05: failure handlers cannot regress PAID/SUCCESS/REFUNDED states and emit no contradictory events — verified at service and route level.
- R10-18: REFUNDED reported accurately on both affected customer-facing status surfaces.
- All Stage 9/10a terminality protections intact (55/55 in the combined suite).
- 277 tests pass; touched files typecheck clean; diff is minimal (7 files, +396/−18).

**Stopping here per authorization — awaiting founder review before any Stage 10c work.**
