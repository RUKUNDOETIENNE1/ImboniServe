# STAGE 6 — SUBSCRIPTION ENGINE CONCURRENCY HARDENING (R5.1)

**Date:** 2026-11-20
**Branch:** `integration/canonical-baseline-2026-11-17`
**Commit:** `9a1967c` (engine CAS + cron docstring + concurrency suite)
**Scope:** Compare-and-swap hardening of all `SubscriptionEngine` state transitions. No schema/migration changes.

## 1. Root-cause analysis (R5.1)

`processExpiredSubscriptions` performed a non-transactional `findMany` followed by per-row **unconditional** `prisma.subscription.update`:

- **Double-transition/double-audit:** two concurrent invokers (the pre-existing `subscription-reminders.ts` caller and the Stage-5 `subscription-expiry.ts` endpoint) both read the same expired rows and both emitted `SUBSCRIPTION_EXPIRED` audit + billing-ledger events.
- **Renewal clobber (the severe case):** a payment renewal committing between the worker's `findMany` and its `update` was overwritten back to `GRACE_PERIOD`/`EXPIRED`. Because the renewal had already extended `endDate` into the future, the grace-lapsed query (`endDate < now-3d`) would **never re-select the row** — a paying customer could be denied indefinitely.
- **Secondary:** `extendSubscriptionInTransaction` used an unconditional in-transaction `update`, so two concurrent renewals with different payments computed extensions from the same `endDate` base — last writer won, one paid extension lost. `cancelSubscription`/`suspendSubscription` were likewise unconditional.

## 2. Affected update paths & invokers

| Path | Before | After |
|---|---|---|
| `extendSubscriptionInTransaction` (used by `activateSubscription` G2-D.5 routing + `renewSubscription`) | unconditional `update` in tx | `updateMany` CAS on `{id, status, endDate}` read-state; `count===0` → `SubscriptionConflictError` → tx rollback (payment claim undone) |
| `activateSubscription` / `renewSubscription` | single tx attempt | `withSubscriptionConflictRetry` — exactly one retry on conflict, then explicit `subscription_concurrently_modified:<id>` |
| `processExpiredSubscriptions` (invoked by `cron/subscription-reminders.ts` + `cron/subscription-expiry.ts`) | unconditional per-row `update` + unconditional events | per-row CAS; events only on won transition; counts = actual transitions |
| `cancelSubscription` / `suspendSubscription` (zero src/ callers) | unconditional `update` | same read-state CAS; explicit conflict return |

Payment claim `updateMany {id, subscriptionId:null}` was already CAS — unchanged.

## 3. Design & rationale

**No schema change.** CAS reuses existing `status`+`endDate` columns as the read-state fingerprint. Every engine writer changes at least one of them, so a concurrent commit always invalidates the loser's `WHERE`. PG serializes the row update; the loser's predicate re-evaluates post-lock → `count=0`.

- Renewal-vs-renewal: loser rolls back (payment claim undone), retries once on fresh `endDate` → both payments extend sequentially. Verified: ~+60d final for two monthly payments.
- Renewal-vs-expiry: whichever commits first wins; the loser either skips (cron) or retries onto the new state (renewal reactivates GRACE→ACTIVE). Payment always wins eventually — correct semantics.
- Cron-vs-cron: each row transitions exactly once; events emitted exactly once.
- Cancel/suspend: explicit conflict instead of silent overwrite; callers (none today) can retry.

## 4. Changed files

- `src/lib/payments/subscription.engine.ts` (+136/−32 net across hunks)
- `src/pages/api/cron/subscription-expiry.ts` (docstring corrected)
- `tests/integration/subscription-concurrency.test.ts` (new, 6 tests)

## 5. Test results — disposable PG 16.15 @127.0.0.1:5544

Fresh temp cluster, `imboni_rehearsal` DB, **44/44 migrations applied clean** (no new migration needed). Datadir verified disposable/loopback-only; instance stopped + datadir deleted + port verified closed post-run.

**New concurrency suite — 6/6 PASS, stable across 3 consecutive runs:**

| # | Scenario | Result |
|---|---|---|
| 1 | Two simultaneous activations/renewals, same sub | Both succeed; endDate extended ~+60d (two stacked months); single sub row; both payments linked; 2 RENEWED events |
| 2 | Renewal vs `processExpiredSubscriptions` on expired sub | Final ACTIVE + future endDate + payment linked — paid renewal never clobbered |
| 3 | Renewal vs `cancelSubscription` | Payment applied exactly once; legal outcomes only (CANCELLED-with-extension or ACTIVE reactivation); CAS-loser gets explicit conflict |
| 4 | Two concurrent cron runs over 3 subs (2 grace-entry + 1 grace-lapse) | Exactly 3 transitions total; single EXPIRED event per sub — no double-audit |
| 5 | Stale worker (mocked pre-commit `findMany` snapshot vs moved-on row) | CAS matches 0 rows → skip, zero events |
| 6 | Idempotent re-run | Second run transitions nothing; event counts unchanged |

(Retry-after-conflict is exercised deterministically inside tests 1–3: the CAS loser must retry to succeed — both outcomes asserted.)

**Regression — all green:**

| Suite set | Result |
|---|---|
| subscription-activation, subscription-renewal, payment-lifecycle, commission-accrual, refund-clawback | **98/98** |
| entitlement-enforcement, entitlement-grant-admin, order-engine-canonical, dbe-f1-f3-f4-hardening, dbe-f4a-stale-lock-recovery, close-day-tenant-scope, custom-role-permissions, staff-role-escalation, dbe-seat-selection-token-gate | **324/324** |
| `tsc --noEmit` | zero errors in touched files |

## 6. Independent review — APPROVE-WITH-NOTES (no Critical/High in diff)

Non-implementer review verified: CAS fingerprint sufficient for all engine writers; retry sound (claim rolls back, events emit once post-commit); exactly-once cron semantics; return-shape changes backward-compatible (only log/JSON consumers); no new bugs.

| # | Sev | Finding | Disposition |
|---|---|---|---|
| R6.1 | **HIGH (pre-existing)** | `mtn-momo/callback.ts:82-91` + `irembo/webhook.ts:100-108` remain **unconditional** subscription writers outside the engine — can clobber a committed renewal, force ACTIVE + reset endDate to +30d (ignoring paid cycle), resurrect CANCELLED/SUSPENDED; mtn-momo route is unauthenticated | **Not fixed — payment-path scope.** Registered as new risk; Stage 7 candidate: route through engine or remove/guard the branches |
| R6.2 | MEDIUM (pre-existing) | Payment claim `{id, subscriptionId:null}` lacks status/refund re-check — ms-window race vs `RefundService` Phase-3 | Backlog: add `status:SUCCESS` to claim WHERE |
| R6.3 | LOW (pre-existing) | Two concurrent *first* activations (no existing sub) can both `create` → duplicate ACTIVE rows | Backlog: partial unique index on businessId-where-active or advisory lock |
| R6.4 | LOW | Test gaps: no deterministic retry-fired assertion; no suspend CAS test; `renewSubscription` standalone untested | Acceptable — retry proven implicitly; suspend has zero callers |

## 7. Risk register update

| ID | Sev | Status |
|---|---|---|
| R5.1 engine non-transactional transitions | MEDIUM | **CLOSED at engine level** — residual payment-callback writers tracked as R6.1 |
| F3.2 / F4.3 / F1.3 / F4.4 | MED/LOW | Open — unchanged |
| R5.2–R5.7 | MED/LOW | Open — unchanged (exclusions honored) |
| **R6.1** payment-callback unconditional subscription writes | **HIGH** | **NEW — pre-existing, Stage 7 priority** |
| **R6.2** payment-claim missing status guard | MEDIUM | NEW — backlog |
| **R6.3** first-activation duplicate-subscription race | LOW | NEW — backlog |
| **R6.4** concurrency-test coverage gaps | LOW | NEW — informational |

## 8. Exclusions & preservation

- No excluded work touched: MFA, `pendingToken`, `DB_GUARD_DEV_HOSTS`, F2, Demand Radar, locales/signup/DashboardLayout, R5.2/R5.3/R5.6, Customer One scope, cron schedules, infrastructure.
- Payment callbacks deliberately NOT modified — flagged as R6.1 rather than silently expanding scope into payment-path behavior.
- Preserve branches intact (`f1fe512`/`4b554b0`/`669bf59`); original workspaces untouched; canonical clean; no pushes/merges.

## 9. Stage 7 recommendation

1. **R6.1 (priority):** neutralize unconditional subscription writes in `mtn-momo/callback.ts` + `irembo/webhook.ts` — route through `SubscriptionEngine` or delete the branches; include auth/replay review of the mtn-momo callback.
2. **R6.2:** add `status:'SUCCESS'` (+ refunded-amount bound) to the payment claim WHERE.
3. **R6.3:** first-activation uniqueness (partial unique index or advisory lock).
4. Then previously-ranked items: R5.2 ops runbook + R5.3 public-intake decision; R5.6 trial-reader sweep; founder-gated MFA/`pendingToken`/`DB_GUARD_DEV_HOSTS`; F2 remains blocked.

**Stopping — awaiting separate founder authorization.**
