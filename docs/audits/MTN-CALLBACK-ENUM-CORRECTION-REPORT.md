# MTN CALLBACK — ENUM MISMATCH CORRECTION
## Report

**Authorization:** Founder-approved, narrowly scoped post-Stage-10b corrective task
**Branch:** `integration/canonical-baseline-2026-11-17`
**Starting HEAD:** `c312a34` (Stage 10b report commit) — verified clean before work began
**Implementation commit:** `5654ddc`
**Date:** 2026-11-22

---

## 1. Baseline

- Branch: `integration/canonical-baseline-2026-11-17` ✔
- HEAD: `c312a34 docs: Stage 10b payment event integrity report` ✔
- Stage 10b commits present: `7e7a7ac`, `c312a34` ✔
- `git status --short`: clean; pre-existing stash untouched ✔

## 2. Root cause

`src/pages/api/payments/mtn-momo/callback.ts:118` referenced `BillingEventType.PAYMENT_PENDING`, which **does not exist** in the `BillingEventType` enum (`prisma/schema.prisma:2442-2447`: `PAYMENT_INITIATED`, `PAYMENT_PROCESSING`, `PAYMENT_SUCCESS`, `PAYMENT_FAILED`, `PAYMENT_CANCELLED`, `PAYMENT_REFUNDED`, …).

The invalid reference sat in the non-success transition branch:

```ts
} else if (transitioned) {
  const eventType = newStatus === PaymentTransactionStatus.FAILED
    ? BillingEventType.PAYMENT_FAILED
    : BillingEventType.PAYMENT_PENDING   // ← invalid member
```

This produced a TypeScript error (`Property 'PAYMENT_PENDING' does not exist`) and would have thrown a runtime `TypeError`/`undefined` enum value whenever a non-success, non-failed provider status (e.g., PROCESSING/PENDING) transitioned a transaction — the `logBillingEvent` call would receive `eventType: undefined`.

Introduced in Stage 7 (`4dbf01e`); detected during Stage 10b verification.

## 3. Why PAYMENT_PROCESSING is semantically correct

- The branch fires only when `transitioned === true` and `newStatus` is neither SUCCESS nor FAILED — i.e., an **in-flight/non-terminal** payment state (PROCESSING/PENDING/CANCELLED per provider mapping).
- `PAYMENT_PROCESSING` is the established billing event for in-flight payments across the codebase: `webhooks/intouch.ts:365`, `subscriptions/initiate-payment.ts:217`, `subscriptions/verify-payment.ts:271`, `marketplace/orders/pay.ts:192`, `payment-ledger-events.service.ts:16`, `ledger-integrity.service.ts:19`.
- The sibling ternary branch already uses `PAYMENT_FAILED` for FAILED; `PAYMENT_PROCESSING` is the direct non-terminal counterpart. No new enum value was needed or added.
- Scope discipline: the ternary does not distinguish CANCELLED from other non-terminal statuses; refining that would change control flow, which the authorization forbids. `PAYMENT_PROCESSING` preserves the existing "one event per actual non-success transition" intent.

## 4. Exact files changed

| File | Change |
|---|---|
| `src/pages/api/payments/mtn-momo/callback.ts` | `PAYMENT_PENDING` → `PAYMENT_PROCESSING` (1 line) |
| `tests/integration/payment-callback-integrity.test.ts` | +2 focused regression tests (26 lines) |

No control flow, CAS logic, provider verification, auth, retry, or other billing-event changes. Diff: **2 files, +27/−1**.

## 5. Test evidence (actual results)

Disposable PostgreSQL 17 @127.0.0.1:5544, database `imoni_rehearsal`, **45/45 migrations applied**.

`npx jest tests/integration/payment-callback-integrity.test.ts --runInBand` → **14/14 PASS**, including:

- `non-success PROCESSING transition records PAYMENT_PROCESSING billing event` — PENDING tx + provider responsecode `1000` (isPending → PROCESSING) → tx becomes PROCESSING, exactly 1 `PAYMENT_PROCESSING` BillingEvent, 0 FAILED/SUCCESS events. **This test fails on the pre-fix code** (eventType undefined → no valid event row).
- `non-success FAILED transition still records PAYMENT_FAILED billing event` — PENDING tx + responsecode `500` → FAILED + 1 `PAYMENT_FAILED` event (sibling branch unchanged).
- All 12 pre-existing tests pass unchanged (SUCCESS idempotency, IremboPay webhook suite, engine guards).

## 6. TypeScript and diff verification

- `npx tsc --noEmit -p tsconfig.json` filtered to touched files: **0 errors**. The previously reported `callback.ts(118,28) PAYMENT_PENDING` error is **resolved**.
- `grep -rn "PAYMENT_PENDING" src/ tests/ prisma/`: **0 matches** — no other invalid references.
- `git diff --check`: clean.

## 7. Schema/migration confirmation

**No schema changes, no new enum values, no migrations, no database structure changes.** `prisma/schema.prisma` untouched; all 45 existing migrations only.

## 8. Remaining risks

- The ternary still maps any non-FAILED non-SUCCESS transition (including provider CANCELLED) to `PAYMENT_PROCESSING`. This is pre-existing coarseness, not a regression; refining it would exceed this task's scope.
- Repo-wide `tsc` retains unrelated pre-existing errors (`src/app/api/*`, `src/components`, `src/lib/intelligence`, `scripts/*`) — none in touched files.
- MTN callback remains covered only by `payment-callback-integrity.test.ts`; no additional hardening was performed per scope.

## 9. Commits

- Implementation: `5654ddc fix(payments): correct MTN callback billing event enum (PAYMENT_PENDING → PAYMENT_PROCESSING)`
- This report: (see `git log` — docs commit follows)

No push, merge, deploy, or release performed.

## 10. Verdict

**GO.** Root cause confirmed, minimal correction applied, semantics verified against established codebase conventions, focused + full suite regression green on disposable PostgreSQL, no schema/migration changes, no unrelated behavior altered.
