# STAGE 10a — CORRECT STAGE 9: MANUAL REFUND RESTORATION & TEST HYGIENE

**Date:** 2026-11-21
**Branch:** `integration/canonical-baseline-2026-11-17`
**Baseline HEAD:** `de2a536` (Stage 9 report)
**Implementation commit:** `9172f13`
**Mode:** Scoped implementation — R10-01, R10-08, R10-19 only

---

## 1. Executive summary

Stage 9 introduced a functional regression: completed cash/manual sales could
not be marked `REFUNDED` through any path. Stage 10a restores that capability
under an explicitly approved **administrator-only** policy (founder decision
D1), closes the guest-QR cancellation hole for paid/completed/refunded orders
(founder decision D2), and repairs the four stale mocked test expectations
identified in the Stage 10 read-only assessment (R10-19).

All authorized work is complete and verified on a disposable PostgreSQL 17
cluster. No Stage 10b/10c findings were touched.

## 2. Founder-authorized scope

| Decision | Rule implemented |
|---|---|
| **D1** | Manual refund of a completed cash/manual sale is **administrator-only** (OWNER or platform ADMIN — the same administrator set `sales/[id]` already bypasses for payment mutations). Auditable, atomic, concurrency-safe. INTOUCH refund path unchanged. |
| **D2** | Guest QR cancellation must reject COMPLETED, PAID and REFUNDED orders even when `customerConfirmedAt` is null. Legitimate cancellation preserved. |

## 3. Starting branch and HEAD

- Branch: `integration/canonical-baseline-2026-11-17` (verified)
- HEAD at start: `de2a536 docs: Stage 9 refund terminality report` (verified)
- `git status --short`: clean (0 lines) before any edit; only pre-existing
  `stash@{0}: On release/v1.0.0-rc1` untouched.

## 4. Exact files changed

| File | Change |
|---|---|
| `src/lib/services/sales.service.ts` | +`AuditLogService` import; `updateSale` REFUNDED branch now always rejects; new `markRefundedManually` |
| `src/pages/api/sales/[id].ts` | PUT/PATCH intercepts `paymentStatus:'REFUNDED'` → OWNER/ADMIN gate → `markRefundedManually` |
| `src/pages/api/public/order/confirm.ts` | Cancel branch: unconditional `sale.update` → conditional `sale.updateMany` + `count=0` classification → stable 409 |
| `tests/integration/refund-terminality.test.ts` | +3 mocks (csrf, delivery.shadow, kitchen-dispatch); +2 imports + `requireOrderAccess`; `callRoute` method/query params; stale `updateSale`-REFUNDED test updated; +17 Stage 10a tests; auditLog cleanup |
| `tests/security/p3r-channel-remediation.test.ts` | P1-5 `beforeEach`: `paymentTransaction.updateMany` + `sale.updateMany` → `{count:1}` |
| `tests/reliability/mpca-001a-intouch-webhook-financial-integrity.test.ts` | Scenario D + non-sale SUCCESS: `update`→`updateMany` assertions + CAS where-clause; E/F/G `updateMany` mocks added |
| `tests/security/p1b-public-order-access.test.ts` | `sale.updateMany` mock added; cancel test asserts guarded `updateMany` (directly affected by R10-08) |

No schema, migration, or infrastructure changes.

## 5. R10-01 implementation — manual refund restoration

**Pathway identified:** `PUT/PATCH /api/sales/[id]` with
`{ paymentStatus: 'REFUNDED' }` → `SalesService.updateSale` was the existing
manual sale-update/refund pathway. It is now the admin-gated entry point.

**`SalesService.markRefundedManually(id, businessId, actorId)`:**

1. **Ownership** — `businessId` must match or `Forbidden`.
2. **Idempotent** — already `REFUNDED` returns the sale unchanged, no audit.
3. **Eligibility** — source must be `COMPLETED` or `PAID` **and** `isPaid:true`.
   `PENDING`/`FAILED`/`CANCELLED`/`INITIATED` and `COMPLETED`-but-`isPaid:false`
   are rejected — no unpaid order can be falsely marked refunded.
4. **INTOUCH exclusion** — resolves the linked `PaymentTransaction` via the
   `paymentTransactionId` FK then the `referenceId` fallback (same convention
   as `updateSale`/RefundService); `gateway==='INTOUCH'` → `'Use the refund
   endpoint'` so provider refunds keep PaymentRefund + ledger reversal +
   commission clawback.
5. **Atomic transition** — single `sale.updateMany` with
   `where: { id, businessId, paymentStatus: { in: ['COMPLETED','PAID'] }, isPaid: true }`
   → `data: { paymentStatus: 'REFUNDED', isPaid: false }`. The source-state
   predicate is evaluated under the row lock at write time — no blind update.
6. **Race classification** — `count===0` re-reads; `REFUNDED` → idempotent
   return (concurrent winner), otherwise `please retry`.
7. **Audit** — `AuditLogService.log` `action:'SALE_REFUNDED_MANUALLY'`,
   `entityType:'Sale'`, metadata (orderNumber, paymentMethod, amountCents,
   businessId, previousPaymentStatus, manualRefund:true) — **only** on the
   winning transition, so failed/unauthorized/concurrent-loser attempts
   produce zero audit rows.

**`updateSale` change:** the `paymentStatus==='REFUNDED'` branch now always
throws — `INTOUCH` keeps `'Use the refund endpoint to refund an order'`,
non-INTOUCH throws `'Refunded status requires the administrator
manual-refund path'`. This closes the staff-reachable blind-write path
entirely (defense in depth; the route never passes REFUNDED to `updateSale`).

**Route gate:** `sales/[id]` PUT/PATCH checks `input.paymentStatus==='REFUNDED'`
first → `ctx.roles.includes('OWNER') || ctx.roles.includes('ADMIN')` else 403.
MANAGER/WAITER/CASHIER/KITCHEN_MANAGER and custom staff roles cannot reach it.

**No provider refund is fabricated:** the manual path makes no provider API
call and creates no `PaymentRefund`/`PaymentTransaction` row — it is pure
sale-state bookkeeping for money returned outside the platform, matching how
`RefundService` marks the sale (`paymentStatus`+`isPaid` only; `status` field
untouched, consistent with INTOUCH full-refund behaviour).

## 6. R10-08 implementation — guest QR cancellation guard

`public/order/confirm.ts` cancel branch (`confirmed:false`):

- Replaced unconditional `sale.update({status:'CANCELLED'})` with
  `sale.updateMany({ where: { id, customerConfirmedAt: null,
  paymentStatus: { notIn: ['COMPLETED','PAID','REFUNDED'] } }, data:{status:'CANCELLED'} })`.
- `count===0` → re-read `paymentStatus`; terminal →
  `409 { error:'…paid or refunded…', code:'ORDER_NOT_CANCELLABLE' }`,
  otherwise `409 { error:'Order can no longer be cancelled', code:'ORDER_NOT_CANCELLABLE' }`.
- Pre-read guards (`customerConfirmedAt` → 400, `REFUNDED` → 409) retained as
  early exits; the `updateMany` predicate is the atomic boundary that also
  covers the read→write race.
- Confirmed (`confirmed:true`) path untouched; overall guest QR workflow
  unchanged.

## 7. R10-19 mocked-test corrections

| Suite | Fix |
|---|---|
| `p3r-channel-remediation` | P1-5 `beforeEach` mocks `paymentTransaction.updateMany` + `sale.updateMany` → `{count:1}` so the two momo/initiate success paths exercise the Stage 9 CAS claims instead of `.count` on `undefined` → 500. Test intent (200 + provider call) preserved. |
| `mpca-001a` Scenario D | `updateMany` mock `{count:1}`; assertion changed `paymentTransaction.update` → `updateMany` with `where.status.notIn:[SUCCESS,REFUNDED]` + `data.status:FAILED`. Intent (FAILED recorded, no sale completion) preserved and now asserts the terminal guard. |
| `mpca-001a` non-sale SUCCESS | Same `update`→`updateMany` + CAS-where assertion for `status:SUCCESS`. |
| `mpca-001a` E/F/G | Added `updateMany` `{count:1}` mocks — they previously errored into a silent 500 before reaching the status write; now they exercise the real path. |
| `p1b-public-order-access` | Added `sale.updateMany` mock; cancel test now asserts the guarded `updateMany` (where excludes terminal states + `customerConfirmedAt:null`). Required because R10-08 changed `update`→`updateMany`. |

No production behaviour was changed to satisfy mocks — all edits align
expectations with the Stage 9/10a atomic writes.

## 8. Authorization & audit-event verification

- OWNER ctx → refund succeeds, `auditLog` row `SALE_REFUNDED_MANUALLY` count=1.
- MANAGER and WAITER ctx → 403, sale unchanged, audit count=0.
- No business context → 401, unchanged, audit count=0.
- PENDING / `isPaid:false` / cross-business / INTOUCH-linked → rejected,
  audit count=0.
- Concurrent double-refund → exactly one transition, audit count=1.

## 9. Database test evidence

Disposable PostgreSQL 17 cluster (`/d/Dev/_s10a_pg`, binaries from
`_f1_pg17/pgsql`), `postgresql://postgres@127.0.0.1:5544/imboni_rehearsal`,
**45/45 migrations applied** via `prisma migrate deploy`. No production
access; `.env.test` used for jest.

## 10. Concurrency test evidence

Deterministic `Promise.all` races on real PG (no sleeps):

- Two concurrent `markRefundedManually` → both resolve `REFUNDED`, final
  `REFUNDED`, **exactly 1** `SALE_REFUNDED_MANUALLY` audit row.
- `prisma.sale.update(paymentStatus→COMPLETED)` raced against guest cancel →
  final `paymentStatus==='COMPLETED'` always (cancel never writes
  `paymentStatus`; terminal state preserved).
- CAS guards verified: `updateMany` `count===0` paths exercised via the
  concurrent refund (loser → idempotent return, no audit).

## 11. Regression results

| Suite | Result |
|---|---|
| `tests/integration/refund-terminality.test.ts` | **34/34 pass** (17 pre-existing + 17 new) |
| `payment-callback-integrity` | pass |
| `payment-lifecycle` | pass |
| `subscription-concurrency` | pass |
| `refund-clawback` | pass |
| `commission-accrual` | pass |
| `subscription-activation` | pass |
| `subscription-renewal` | pass |
| `payment-completion-canonical` | pass |
| `sales-cancel-ledger` | pass |
| `p1b-public-order-access` | pass |
| `p3r-channel-remediation` | pass (both momo/initiate cases fixed) |
| `mpca-001a-intouch-webhook-financial-integrity` | pass (both CAS cases fixed) |

**Totals: 240/240 tests across 13 suites.**

## 12. Exact commands executed

```bash
# cluster
initdb -D /d/Dev/_s10a_pg/data -U postgres -E UTF8 --auth=trust
pg_ctl -D /d/Dev/_s10a_pg/data -o "-p 5544 -c listen_addresses=127.0.0.1" -l log start
psql -h 127.0.0.1 -p 5544 -U postgres -c "CREATE DATABASE imboni_rehearsal;"
DATABASE_URL=…5544/imboni_rehearsal DIRECT_URL=… npx prisma migrate deploy   # 45/45

# Stage 10a suite
DATABASE_URL=… DIRECT_URL=… npx jest tests/integration/refund-terminality.test.ts --runInBand   # 34/34

# regression (12 suites)
DATABASE_URL=… DIRECT_URL=… npx jest <12 suite paths> --runInBand   # 206/206

# typecheck
npx tsc --noEmit -p tsconfig.json   # 0 errors in touched files
                                     # (pre-existing scripts/* errors only)
git diff --check                    # clean
```

## 13. Commit

- `9172f13 fix(stage10a): restore admin manual refund + guard guest QR cancel`
- Final HEAD: `9172f13` on `integration/canonical-baseline-2026-11-17`

## 14. Remaining limitations

- `markRefundedManually` audit uses `AuditLogService.log` (non-throwing per
  codebase convention, same as `confirm-payment`) — the state transition is
  authoritative; a silent audit-write failure would not roll back the refund
  (consistent with existing audit architecture; flagged, not changed).
- `ADMIN` platform role is treated as administrator alongside `OWNER`,
  matching this route's existing bypass convention; if the founder intends
  OWNER-only, the check is a one-line change.
- Mixed PUT bodies (`{paymentStatus:'REFUNDED', notes:…}`) route to the refund
  path and ignore non-payment fields — documented, not rejected.
- `updateSale`'s read-then-write TOCTOU (R10-07) and other Stage 10b/10c
  findings remain open by design.

## 15. No Stage 10b/10c work implemented

Confirmed: no changes to webhook downstream gating (R10-02), billing-event
dedup (R10-03), initiation CAS (R10-04), failure-event gating (R10-05),
reconcilers/finalization (R10-06), sale cancel/delete race (R10-07),
late-payment-after-cancel policy (R10-09), refund crash recovery (R10-10),
marketplace (R10-11/12/13), addon activation (R10-14), webhook authenticity
(R10-16), or PCS tenant assertion (R10-17). No new providers, no IremboPay
activation, no schema/migration changes, no production access.

## 16. GO/NO-GO assessment

**GO.** All three authorized findings are correctly implemented and verified:

- R10-01 restored under admin-only atomic authorization with audit —
  completed cash/manual refunds work again; staff/unauthorized/PENDING/
  INTOUCH-linked/cross-business all rejected safely.
- R10-08 guest cancellation is atomic at the DB boundary for all three
  terminal states; legitimate cancellation preserved.
- R10-19 all four stale mocked expectations repaired; suites green.

240/240 tests pass on disposable PG17 with 45/45 migrations; touched files
typecheck clean; no forbidden work; Stage 9 terminality protections intact
(34/34 refund-terminality including all Option-A guards).

**Stopping — awaiting founder review before any Stage 10b/10c work.**
