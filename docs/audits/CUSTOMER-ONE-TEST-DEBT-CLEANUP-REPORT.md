# CUSTOMER ONE — TEST-DEBT CLEANUP — REPORT

**Project:** ImboniServe
**Scope:** `tests/api/kitchen-sales.smoke.test.ts` (4 failures) + `tests/security/phase-a-lock.test.ts` (8 failures) only
**Branch:** `integration/canonical-baseline-2026-11-17`
**Baseline HEAD:** `561359c` (Stage 10c report) — verified clean tree, Stage 10c commits `a6fa57d`/`561359c` present
**Implementation commit:** `f675e84` — 2 test files, +58/−3

---

## 1. Baseline reproduction (before changes)

`npx jest tests/api/kitchen-sales.smoke.test.ts tests/security/phase-a-lock.test.ts --runInBand`

**Result: 12 failed / 24 passed / 36 total** — exactly the reported failures:

- kitchen-sales.smoke (4): `Kitchen GET /orders MANAGER → expected 200, got 402`; `update-status MANAGER pending→accepted → 200/402`; `invalid status → 400/402`; `cross-business → 403/402`.
- phase-a-lock (8): 4× QR draft `expected 201, got 500` (`TypeError: tx.orderToken.updateMany is not a function`); 4× dashboard `REDIS_URL is not set`.

## 2. Root causes (independently confirmed)

**A. kitchen-sales — entitlement mock drift.** `withFeatureCheck`→`buildCommercialContext`→`checkFeatureAccess` (fail-closed since `d5068c2`) maps the mocked business `{plan:STARTER, subscriptions:[], trialEndDate:null}` to subscriptionStatus `NONE`, no grants, no trial → `getEffectivePlanCode` returns null → 402 for `hasKitchenTickets` (STARTER plan has it `false`; PROFESSIONAL+ `true`). The test file's last update (`5b6c5e1`) predates `d5068c2`. **Test drift, not a production defect** — enforcement behaved exactly as designed.

**B1. phase-a-lock QR draft — stale `orderToken` mock.** `draft.ts:288` consumes the single-use QR token via `tx.orderToken.updateMany({where:{jti,used:false}})` expecting `count===1` (added in `6dca03f`). The suite's `orderToken` mock had only `findUnique` → TypeError → 500. Same stale-mock class as the Stage 10c p3r/p4r repairs.

**B2. phase-a-lock dashboard — missing Redis isolation.** The four dashboard tests `await import()` the handlers inside the test body. `ceo.ts`→`queue-watchdog.service`→`@/lib/die/queue/queues` throws `REDIS_URL is not set` at module top-level; `cooldown`/`suppression`/`cache` services instantiate `ioredis` at module level. No mock or env covered this chain.

## 3. Files changed (test-only)

- `tests/api/kitchen-sales.smoke.test.ts` — business fixture now has `trialEndDate` = now+30d and `entitlementGrants: []`. In-trial businesses constitutionally receive PROFESSIONAL entitlements (`getEffectivePlanCode` trial branch) → `hasKitchenTickets: true`. Real middleware, policy and plan data all still execute.
- `tests/security/phase-a-lock.test.ts` — (a) `orderToken.updateMany` mock added, `{count:1}` in `setupDraft`; (b) `jest.mock('@/lib/die/queue/queues')` stubbing the six exports `queue-watchdog` uses (queue count/waiting/active/job-counts + metrics fns → zeros); (c) `jest.mock('ioredis')` returning an in-memory no-op client (exists/get/set/setex/del/ttl/incr/hgetall/multi/pipeline/on/status…). No real Redis connection is possible; production Redis requirements untouched.

## 4. Results — before → after

| Suite | Before | After |
|---|---|---|
| kitchen-sales.smoke | 6/10 (4× 402) | **10/10 PASS** |
| phase-a-lock | 18/26 (4× 500, 4× REDIS_URL) | **26/26 PASS** |
| **Combined** | **24/36** | **36/36** |

All 12 previously failing tests pass for the correct reasons: entitlement allowed via a genuinely entitled (in-trial) fixture; draft orders consume the token via the real CAS write; dashboard role gates (401/403 denials, ADMIN pass-through) verified with Redis fully isolated.

## 5. Regression evidence (actually executed)

`jest entitlement-enforcement entitlement-grant-admin plan-entitlements-coverage dbe-f4a-stale-lock-recovery order-draft-mode kitchen-sales phase-a-lock --runInBand` → **163/166 pass, 6/7 suites green**:

- entitlement-enforcement, entitlement-grant-admin, plan-entitlements-coverage: **PASS** (entitlement policy unweakened)
- dbe-f4a-stale-lock-recovery: **PASS** (order-token/lock protections intact)
- kitchen-sales, phase-a-lock: **PASS**
- `order-draft-mode`: **3 pre-existing failures** — `tx.orderToken.updateMany` undefined in *its own* stale mock (same `6dca03f` drift, different file). Discovered during this regression run; **not in authorized scope, not caused by this change** (jest module isolation; neither touched file is imported by it). Documented for a follow-up test-debt stage.

## 6. Verification

- `tsc --noEmit` filtered to touched files: **0 errors**
- `git diff --check`: clean
- Only 2 test files modified; **zero production code changed** — no payment/webhook/sales logic, no entitlement policy, no order-token locking behavior, no Redis requirements altered
- No database was needed (all suites fully mocked); **no shared/production data touched, nothing deleted**

## 7. Remaining risks

- `order-draft-mode.test.ts` (3 failures, same stale-mock class) — recommend including in the next test-debt pass.
- The `ioredis`/`queues` mocks are file-local to phase-a-lock; any future suite importing dashboard/watchdog routes needs the same isolation pattern.
- Jest still prints "did not exit" open-handle warnings (pre-existing suite hygiene, unchanged).

## 8. Commits

- Implementation: `f675e84`
- This report: (see `git log`)

**GO. Stopping — awaiting founder review before the Customer One readiness audit.**
