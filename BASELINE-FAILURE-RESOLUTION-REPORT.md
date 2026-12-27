# Baseline Failure Resolution Report

Date: post-capability-re-certification (commits `7cd6c98`, `c2e649d`, `8fe6f7f`)

## Starting state

- **126 test suites / 2,903 tests**
- **18 failed suites / 71 failed tests**
- All failures were previously labeled "known baseline" — this mission investigated each
  to root cause rather than accepting the label.

## Ending state

- **125 test suites / 2,926 tests — 0 failed**
- Two consecutive clean `npx jest` runs (22.9s / 26.9s)
- `npm run build` green (392 pages)
- Focused re-verification: intelligence spine, kitchen/menu intelligence, daily
  briefings, AI copilot, security/tenant isolation, financial unit suites, and the
  payment-lifecycle integration suite — 46 suites / 549 tests, all pass.
- No `.skip` added. No assertion weakened to pass. No fake data introduced.

## Classification key

A = real application defect · B = stale/incorrect test · C = test infrastructure ·
D = flaky · E = obsolete

## Failure inventory (all 18 baseline-failing suites)

| Suite | Root cause | Cat | Resolution |
|---|---|---|---|
| `components/coo-operating-center` | Rebrand "Restaurant" → "Hospitality business"; tests asserted old copy | B | Assertions updated to current intentional copy |
| `components/ceo-operating-center` | Same rebrand drift | B | Assertions updated |
| `components/cmo-operating-center` | Same rebrand drift (`GrowthPulse`, `RegionalGrowthIntelligence` verified rendering new copy correctly) | B | Assertions updated |
| `components/founder-portal` | Components legitimately call `useCurrency()`; renders lacked `LocaleProvider` | C | Context hook mocked in test |
| `api/founder-partner` | (1) vitest-shim `export const vi = globalThis.jest` — `jest` is a module-wrapper param, not on `globalThis`; (2) stale assertion: `validateCodeFormat('isimbi')` uppercases input so lowercase is intentionally valid | C + B | Shim fixed to import `jest` from `@jest/globals`; expectation corrected |
| `api/kitchen-sales.smoke` | (1) `nanoid` v5 ESM parse failure via KDS-shadow import chain; (2) `withFeatureCheck` needs `business.findUnique` returning plan; (3) handler uses `prisma.$transaction` and `sale.update` result shape incl. `items` | C | nanoid Jest shim via `moduleNameMapper`; mocks completed — no route behavior weakened |
| `api/seats-routes.smoke` | `withFeatureCheck` calls `business.findUnique`; mock only had `findFirst` → 404 before route logic | C | Mock supplies `findUnique` with feature-bearing plan |
| `unit/calculations/payment-vat` | Handler resolves `orderId` via `prisma.sale.findFirst` (security fix: amount derived from business-owned Sale, not client input); mock lacked `sale` model | C | `sale` model added to mock — confirms correct security predicate |
| `unit/currency/fx-conversion` | Historical-lookup test used a past effective date; service correctly rejected it as stale (>168h) | B | Test now passes `allowStale` for the historical scenario; freshness enforcement preserved |
| `unit/calculations/business-commission` | Module-level `feeCache` (60s TTL) leaked 5%/0% across tests changing the mocked rate | C | Existing `clearFeeCache()` export used in `beforeEach` — no production change |
| `edge-cases/order-edge-cases` | Tests `throw`d inside the body instead of asserting rejection; **plus real defects**: `calculateOrderPricing` accepted empty `items` (zero-price order) and rejected legitimate duplicate `menuItemId` lines (raw-id count vs unique fetched) | B + **A** | Service: reject empty orders, require positive-integer quantities, dedupe ids for lookup while pricing all line items (Zod already validates at API boundary — this is defense-in-depth). Tests rewritten to assert real `rejects.toThrow` behavior |
| `edge-cases/seating-conflicts` | `throw` statements in test bodies + incomplete `table.findUnique`/seat mocks | B + C | Rejection assertions + completed mocks |
| `service-replay/service-replay` | `findEventIndexAtTime` linearly parsed 10k ISO dates per call >10ms budget | **A** | Binary search over chronologically sorted events (per the function's own invariant) — O(n)→O(log n) |
| `build/vercel-cron-hobby-compatibility` | Test required minute=0 (`0 N * * *`); real Hobby invariant is ≤1 run/day — `30 6 * * *` for BNR sync is legal | B | Invariant corrected: fixed minute+hour, no steps/lists/ranges, exactly once daily. `vercel.json` unchanged |
| `scheduler/guardian-scheduler` | Same over-strict cron invariant | B | Same fix |
| `services/staff-performance` | Fixture `avgServiceTime:120s` scores 10/30 speed points under the test's own formula → 80 total vs ≥95 expected | B | Fixture corrected to a genuinely excellent service time consistent with the formula |
| `accessibility/a11y` | Playwright spec collected by Jest → "needs `npx playwright test`" | C | Moved to `tests/e2e/a11y.spec.ts` (Playwright `testDir`) + Jest `testPathIgnorePatterns` for `tests/accessibility`/`tests/e2e` |
| `formatDateTimeRW` | `Intl.DateTimeFormat('rw-RW')` legitimately yields `2024-03-10 14:34`; test regex only matched `MM/DD/YYYY`. File was also a top-level-throw script, not a Jest test | B + C | Converted to real `describe/it` tests asserting the actual `rw-RW` output shape |
| `integration/payment-lifecycle` | Real `PrismaClient` resolved `DATABASE_URL` → **production Supabase**; currently unreachable, and the suite creates/deletes rows — unsafe for prod | **C + safety defect** | `tests/utils/setup.ts` loads `.env.test`; when `TEST_DATABASE_URL` is set it overrides `DATABASE_URL` before `PrismaClient` construction. `.env.test` points at disposable Postgres `127.0.0.1:5544/imboni_rehearsal`. Suite now deterministic and can never touch prod |

## Real application defects fixed (category A)

1. **`src/lib/services/qr-order.service.ts` — `calculateOrderPricing`**
   - Empty `items` array passed the length check → zero-value order. Now rejected.
   - Duplicate `menuItemId` lines (same item on multiple QR lines) falsely rejected
     because raw id count was compared to unique fetched rows. Ids now deduped for
     lookup; all input line items still priced.
   - Non-positive/fractional quantities now rejected at service level
     (API boundary already enforced by Zod — this closes the direct-service path).

2. **`src/lib/service-replay/time-utils.ts` — `findEventIndexAtTime`**
   - O(n) scan parsing every ISO timestamp → binary search on the chronologically
     sorted event array the function already assumes.

No other production code changed. The intelligence spine, financial predicates,
kitchen/menu builders, and tenant isolation are untouched.

## Changes made — files

- `jest.config.ts` — nanoid CJS shim mapping; `testPathIgnorePatterns` for
  Playwright dirs.
- `tests/utils/setup.ts` — `.env.test` load + `TEST_DATABASE_URL` → `DATABASE_URL`
  override before Prisma construction.
- `tests/utils/vitest-shim.ts` — `vi` bound to real `@jest/globals` `jest`.
- `tests/utils/nanoid-shim.ts` — new CJS `nanoid()` replacement for Jest.
- `.env.test` — new; `TEST_DATABASE_URL` → disposable local Postgres.
- `src/lib/services/qr-order.service.ts`, `src/lib/service-replay/time-utils.ts` —
  the two category-A fixes above.
- 17 test files updated per the inventory table (stale copy, mock completion,
  malformed-throw rewrites, fixture corrections, invariant corrections).

## Tests remaining

None. 0 failures. No skips introduced.

One residual warning to note (not a failure): Jest reports a worker "failed to exit
gracefully" — a pre-existing open-handle leak in some suite's teardown (likely a
Prisma/redis/pusher handle in an unmocked module). Not a correctness issue; worth a
future `--detectOpenHandles` pass, documented here rather than fixed silently.

## External dependency note

`tests/integration/payment-lifecycle.test.ts` is a true integration test and
requires a Postgres with the Prisma schema applied at `TEST_DATABASE_URL`
(`.env.test` ships a disposable-local default). If that DB is absent the suite
fails loudly — it can no longer silently fall back to production. Playwright e2e
specs (incl. the relocated a11y suite) run under `npx playwright test`, not Jest.

## Regression verification

- Focused post-fix batches: each touched suite re-run immediately after its fix.
- Full suite ×2 consecutive: **125/125 suites, 2,926/2,926 tests, both runs.**
- Spine-sensitive focus run: 46 suites / 549 tests (intelligence, briefings,
  copilot, security, financial units, integration) — all pass.
- `npm run build`: green, 392 pages.

## Final verdict

**FULL TEST SUITE CLEAN**
