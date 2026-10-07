# G2-D.4 — Activation Coverage + Self-Heal — Implementation Report

**Scope:** Canonical activation hardening — payment coverage invariant, atomic single-activation claim, verify-payment self-heal, real InTouch status polling.
**Date:** 2026-10-07. No schema changes; no migration.

## 1. Files changed

| File | Change |
|---|---|
| `src/lib/payments/subscription.engine.ts` | `activateSubscription` rewritten: validation + coverage + atomic claim inside `$transaction`; `computeSubscriptionPriceCents` added (canonical pricing); `ActivationLostError` for claim-loser convergence |
| `src/pages/api/subscriptions/initiate-payment.ts` | Pricing block replaced by `SubscriptionEngine.computeSubscriptionPriceCents` (removes duplicated algorithm) |
| `src/pages/api/subscriptions/verify-payment.ts` | SUCCESS+no-subscriptionId → `healActivation` self-heal; InTouch branch polls real provider status via provider abstraction; REFUNDED-terminal guard on provider-poll transitions; INSUFFICIENT_COVERAGE → 422 |
| `src/lib/payments/providers/intouch.provider.ts` | `verifyPayment` wired to `InTouchService.getPaymentStatus` (`/api/gettransactionstatus/`) — was a stub |
| `src/pages/api/webhooks/intouch.ts` | Activation no longer gated on the stale in-memory `subscriptionId` — the DB claim is the guarantee; SUBSCRIPTION_ACTIVATED event only on fresh activation |
| `tests/integration/subscription-activation.test.ts` | **New.** 21 real-DB tests |
| `G2-D.4-ACTIVATION-COVERAGE-IMPLEMENTATION-REPORT.md` | **New.** This file |

## 2. Activation invariant

`activate ⟺ txn.status === 'SUCCESS' && txn.businessId === businessId && netPaid ≥ required`, all evaluated inside the activation `$transaction` (REFUNDED rejected explicitly → `payment_refunded`).

## 3. Coverage formula

`netPaid = txn.amountCents − txn.refundedAmountCents` (D.3 field). Rejection → `{success:false, error:'insufficient_coverage', requiredCents, netPaidCents}`; txn stays SUCCESS; no subscription; no subscriptionId; no commission (D.2 linkage precondition never met).

## 4. Required amount source

`SubscriptionEngine.computeSubscriptionPriceCents(plan, billingCycle, business)` — the *same* function now used at initiation (`initiate-payment.ts`) and at activation. `Subscription.amountCents = requiredCents` — the amount actually paid can no longer redefine the subscription price (overpayment test: paid 150000 → subscription 100000).

## 5. Atomic activation mechanism

Inside `prisma.$transaction`: status/tenant/coverage checks → `subscription.create` → **conditional claim** `paymentTransaction.updateMany({id, subscriptionId: null} → {subscriptionId: newId})` → `business.planId`. A concurrent loser whose claim returns `count=0` throws `ActivationLostError` → the whole tx (including the created subscription) rolls back → outer catch re-reads the winner's link → returns `{success:true, alreadyActivated:true, subscription:<winner's>}`.

## 6. Self-healing behavior

`verify-payment.ts`: SUCCESS + `subscriptionId` → existing accrual heal (unchanged). SUCCESS + **missing** `subscriptionId` + `rawRequest.planId` → `healActivation` → canonical engine → ledger event (`healedVia: 'verify-payment'`) → accrual → 200. Insufficient coverage → 422 `INSUFFICIENT_COVERAGE` instead of misleading "already completed".

## 7. InTouch provider-status integration

`InTouchProvider.verifyPayment` now calls `InTouchService.getPaymentStatus(requesttransactionid, transactionid)` — the real `/api/gettransactionstatus/` endpoint (codes: `01`→SUCCESS, `1000`→PROCESSING, else FAILED). verify-payment's InTouch branch uses it on non-terminal statuses: provider SUCCESS → txn updated + ledger event + activation; PENDING → stays; FAILED → transitions. `providerReference` is sourced from `rawCallback.transactionid` (the documented dual-parameter requirement).

## 8. Webhook behavior

SUCCESS → engine invoked whenever `rawRequest.planId` exists — no stale `!subscriptionId` gate; `alreadyActivated` results skip the SUBSCRIPTION_ACTIVATED event. REFUNDED-terminal guard and refund branch (D.3) unchanged.

## 9. Race/idempotency behavior (verified on real Postgres)

- Engine ×2 concurrent → both `success`, same `subscription.id`, exactly 1 Subscription row, txn links to it.
- Webhook handler + verify-payment handler concurrent → same convergence (one subscription, one link).
- Second activation → `alreadyActivated:true`, same subscription.
- Commission accrual in healed path: exactly one founder-commission row.

## 10–11. D.2/D.3 interaction

D.2 untouched — coverage rejection ⇒ no subscriptionId ⇒ accrual returns unaccrued (verified: zero commission rows on underpayment). D.3 untouched — `refundedAmountCents` read for net-paid; REFUNDED rejected; provider-poll success on a REFUNDED txn is explicitly blocked (no resurrection through the new path either). Partial refund below coverage blocks activation; above coverage still activates.

## 12. Tenant isolation

`txn.businessId !== businessId` → rejection inside the claim tx (cross-tenant engine call test); verify-payment retains the `ownedBusinesses` ownership check (cross-tenant 403 test).

## 13–15. Tests / rehearsal DB / build

`tests/integration/subscription-activation.test.ts` — **21/21 on rehearsal Postgres** (`127.0.0.1:5545`): exact/over/under/zero/pending/failed/refunded coverage, partial-refund coverage, idempotent double-activation, concurrent engine race, **webhook+verify race**, SUCCESS-no-sub self-heal, 422 coverage response, provider-poll SUCCESS→activation+accrual, pending/failed provider paths, REFUNDED-terminal under provider poll, cross-tenant 403 + foreign-businessId rejection, no-commission-on-insufficient.

Full suite: **136/136 suites, 3072/3072 tests** (three suites transiently failed on a `git stash pop` accident — recovered; see risks). Build: green, 404/404 pages.

## 16. Remaining risks

- `InTouchService.getPaymentStatus` requires provider `transactionid` per doc §4.5; we pass `rawCallback.transactionid` when present — behavior when absent remains provider-confirmation-required (documented upstream in PAY-002).
- An underpaid-but-collected payment now produces an unentitled SUCCESS txn — no admin surfacing yet (D.6 dashboards); a refund is a manual D.3 op.
- Second payment while a subscription is ACTIVE → returns the existing subscription idempotently; the extra payment stays unlinked. Real renewal semantics: D.5.
- `business.planId` update runs inside the activation tx; a business whose ACTIVE sub was created by an older payment gets planId overwritten on a new activation — acceptable within "one sub per payment" scope.
- **`git stash pop` incident (resolved):** an accidental `git stash pop` applied the user's preserved `stash@{0}` ("temp stash for branch switch") into the working tree — conflict markers appeared in 3 files and 4 files were staged. All conflicted files restored to HEAD, staged files unstaged; the stash entry itself was preserved throughout — no user work lost. `tsconfig.json` was emptied by an ENOSPC-killed `next build` mid-rewrite (Next writes tsconfig during builds) and was restored from HEAD; `.env.test` still references port 5544 which can no longer bind — test runs use the `TEST_DATABASE_URL` env override to 5545.

## 17. Explicit D.5 items not implemented

Renewal scheduling/invoices, `renewSubscription` callers, `isAutoRenew` policy, expiry/grace transitions, stacked-subscription semantics, renewal-linked commissions. `calculateSubscriptionDates` untouched.
