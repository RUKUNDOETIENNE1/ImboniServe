# G2-D.5 — Safe Subscription Renewals Implementation Report

Commit basis: `d222ff1` (audit) + `dd942f9` (safety report augmentation).
Audit: `G2-D.5-RENEWALS-AUDIT.md`. Scope: activate + harden the existing
renewal architecture. No schema changes. No new engine. No D.6/D.7 work.

## 1. Files changed

| File | Change |
|---|---|
| `src/lib/payments/subscription.engine.ts` | Renewal routing inside `activateSubscription`; hardened `renewSubscription`; new `extendSubscriptionInTransaction`; GRACE→EXPIRED gap fix in `processExpiredSubscriptions` |
| `src/pages/api/webhooks/intouch.ts` | Skip `SUBSCRIPTION_ACTIVATED` event when engine renewed (engine emits `SUBSCRIPTION_RENEWED` itself) |
| `src/pages/api/subscriptions/verify-payment.ts` | Same event guard, both the normal path and `healActivation` |
| `src/pages/api/cron/subscription-reminders.ts` | Invoke `processExpiredSubscriptions()` at cron start (existing scheduler surface) |
| `src/lib/services/financial-truth.service.ts` | One-char typo fix `CostSourcep` → `CostSource` (pre-impl cleanup; file is now identical to HEAD — the typo was its only unstaged change) |
| `tests/integration/subscription-renewal.test.ts` | New — 34 tests on real rehearsal Postgres |

Unchanged by design: `initiate-payment.ts` (renewal reuses the existing
payment-initiation flow; the engine routes internally), schema.prisma,
`calculateSubscriptionDates`, D.2 accrual services, D.3 refund service.

## 2. Renewal architecture

```
PaymentTransaction (SUCCESS, rawRequest.planId/billingCycle)
  → SubscriptionEngine.activateSubscription            (single entry point)
      → tx: txn load → tenant check → REFUNDED reject → SUCCESS required
      → idempotent: txn.subscriptionId already set → return linked sub
      → plan + business load → requiredCents = computeSubscriptionPriceCents
      → coverage: netPaid >= requiredCents
      → latest subscription for business?
          yes → extendSubscriptionInTransaction (renew existing row)
          no  → create + claim (D.4 initial activation, unchanged)
  → SUBSCRIPTION_RENEWED audit + BillingEvent (renewal)
    or SUBSCRIPTION_CREATED audit + caller-side SUBSCRIPTION_ACTIVATED event
```

`renewSubscription(subscriptionId, paymentTransactionId, cycle)` remains as
the explicit-subscription entry point, now hardened to the same standard.

## 3. Initial vs renewal routing

Routing lives **inside** `activateSubscription`'s claim transaction, not in
the callers — so a concurrent activation-then-renewal pair on the same
business resolves deterministically against real Postgres state, never on a
stale read. Webhook and verify-payment are unchanged apart from the event
guard: both call the single canonical operation.

- No existing subscription → D.4 activation path (create + claim + business.planId).
- Any existing subscription (ACTIVE/TRIAL/GRACE_PERIOD/PAST_DUE/EXPIRED/
  CANCELLED) → renewal path (claim + extend existing row).
- SUSPENDED → rejected `subscription_suspended`. Suspension is treated as
  deliberate administrative hold; a payment must not silently override it.

## 4. Renewal price rule

Owner decision 1: **current authoritative plan price at renewal initiation.**
`computeSubscriptionPriceCents(plan, cycle, business)` — the same canonical
function used by initiation and D.4 activation — computes the required amount.
The payment's `rawRequest.planId`/`billingCycle` drives which plan/cycle is
priced on the activation-routed path; `renewSubscription` uses
`subscription.plan` + supplied/inferred cycle. Client-supplied amounts never
redefine price: `subscription.amountCents` is updated to the *required*
amount, not the paid amount (verified by tests at old→new price change).

## 5. Coverage rule

Identical invariant to D.4:

```
netPaid = amountCents - refundedAmountCents
require netPaid >= requiredCents(current plan, cycle, business)
```

Exact and overpayments renew; underpayment rejects
`insufficient_coverage` with `requiredCents`/`netPaidCents` in the response
(verify-payment maps it to 422 `INSUFFICIENT_COVERAGE`). Partial refunds
reduce net coverage; fully refunded payments reject `payment_refunded`.

## 6. Atomic/idempotency mechanism

Same mechanism as D.4: inside the transaction, a conditional
`updateMany({ id: txn, subscriptionId: null } → { subscriptionId: sub.id })`
is the single claim. Claim-loser's transaction rolls back (including any
extension) and re-reads the winner's subscription via `ActivationLostError`
convergence — for renewal the loser returns `alreadyRenewed: true`.

Idempotency ordering: `txn.subscriptionId === sub.id` → `alreadyRenewed`
(short-circuit, no re-extension); `txn.subscriptionId` set to a *different*
sub → rejected `payment_already_linked`.

One qualifying payment → exactly one renewal effect. A *new* payment is a
legitimate new renewal — verified by the sequential-renewals test (two
payments, two extensions, both linked to the same row).

## 7. Lifecycle transitions

Renewal allow-list: TRIAL, ACTIVE, GRACE_PERIOD, PAST_DUE, EXPIRED,
CANCELLED → ACTIVE on the same row. CANCELLED reactivation preserves the
existing Subscription record and all historical audit/billing events; the
cancellation event remains in history (nothing deleted). SUSPENDED is the
only payment-immune status.

## 8. Expiry processor

`processExpiredSubscriptions` now runs at the top of the existing
`subscription-reminders` cron (CRON-secret-authenticated route — the repo's
established scheduler surface; no new scheduler invented).

Preserved 3-day grace. **Defect fixed:** the original only queried
`status: ACTIVE` — subscriptions already in GRACE_PERIOD were never
re-scanned, so GRACE→EXPIRED could never fire. A second pass now finds
`GRACE_PERIOD` rows with `endDate < now - 3d` and expires them. Repeated
execution is idempotent; future-dated ACTIVE and terminal EXPIRED rows are
untouched (verified including `updatedAt` non-mutation).

## 9. verify-payment behavior

- SUCCESS + linked sub → idempotent already-activated result.
- SUCCESS + no link → `healActivation` → canonical engine → routes to
  activation or renewal internally → `healedVia` ledger event.
- PENDING → provider poll → SUCCESS runs the same canonical path
  (lost-webhook renewal recovery verified); PENDING stays pending;
  FAILED → FAILED; REFUNDED remains terminal (D.3).
- `INSUFFICIENT_COVERAGE` → 422 for renewal payments exactly as activation.

## 10. Webhook behavior

Unchanged resolution/auth/D.3 ordering. On success it calls
`activateSubscription` — which now renews when the business already has a
subscription. `SUBSCRIPTION_ACTIVATED` is only emitted for genuine new
activations; renewals emit `SUBSCRIPTION_RENEWED` from inside the engine
(exactly once — the post-tx emission is gated on `!alreadyActivated`).

## 11. Commission behavior

No changes to D.2. Renewal payments flow through
`CommissionAccrualService.accrueForPayment` exactly like activations: the
renewal txn lands with `subscriptionId` set → existing attribution +
agreement → recurring commission row linked to the renewal payment. Verified
end-to-end against the rehearsal DB (founder commission created on renewal
txn). Welcome/signup semantics are untouched.

## 12. Refund interaction

No changes to D.3. `RefundService.processRefund` on a renewal payment
produces `PaymentRefund`, `refundedAmountCents` increment, and
`CommissionReversal` (verified). A refunded renewal payment cannot re-renew
(`payment_refunded`), cannot resurrect a REFUNDED txn through the provider
poll, and never re-extends entitlement. Note: per D.3's established scope,
refund does not roll back the already-granted extension — the payment is
terminal but the entitlement window stands (unchanged from D.3/D.4 policy).

## 13. Tenant isolation

- `renewSubscription`: `transaction.businessId !== subscription.businessId` →
  `tenant_mismatch` (tested: B's payment cannot renew A's sub).
- `activateSubscription`: `transaction.businessId !== request.businessId`
  check retained from D.4; renewal target is resolved from the *payment's*
  business, not client input.
- Plan, price, commission, and lifecycle mutations are all resolved inside
  the transaction from canonical rows.

## 14. Test results

`tests/integration/subscription-renewal.test.ts` — **34/34 pass** on real
rehearsal Postgres (`127.0.0.1:5544`, disposable):

- Lifecycle: ACTIVE pre-expiry, GRACE, EXPIRED (base=now), CANCELLED (same
  row), SUSPENDED reject, TRIAL convert — 6
- Coverage/pricing: exact, over, under, partial-refund, REFUNDED, PENDING,
  current-plan-price (120k required after price bump), QUARTERLY dates — 8
- Idempotency/races: duplicate call, concurrent same-payment,
  webhook+verify race (1 sub, 1 extension), sequential renewals — 4
- Routing: ACTIVE sub + payment via activateSubscription renews (no stack),
  no-sub still activates (D.4 regression), EXPIRED via activation path,
  cross-tenant reject — 4
- Commission/refund: D.2 accrual on renewal, D.3 clawback, refunded renewal
  terminal — 3
- Provider paths: success-after-lost-webhook renews, pending/failed leave
  untouched — 3
- Expiry processor: ACTIVE→GRACE, idempotent re-runs, GRACE→EXPIRED,
  long-expired ACTIVE→EXPIRED, future-dated untouched, EXPIRED not
  re-mutated — 6

## 15. Rehearsal DB verification

Real concurrency exercised: `Promise.all` webhook+verify on a renewal
payment converged to exactly one subscription row and one extension under
genuine Postgres locking; concurrent `renewSubscription` calls on the same
payment produced a single extension via the conditional claim.

Rehearsal DB note: this cluster (`.tmp/pg5544`, PG16) was missing the D.3
migration — `refundedAmountCents`, `PaymentRefund`, `CommissionReversal`
were absent. Applied `prisma/migrations/20261007130000_g2d3_refund_clawback/migration.sql`
to the disposable DB (the same procedure D.3 used; D.1/D.2 migrations were
already applied). No production contact.

## 16. Build result

`npm run build` — green, 404/404 pages generated, compiled successfully.

## 17. Remaining risks

- **P1 (known):** refund of a renewal does not revoke the granted extension.
  Entitlement revocation-on-refund is a policy decision outside D.3's
  established scope — flagging for owner confirmation before D.6.
- **P2:** `processExpiredSubscriptions` emits a `SUBSCRIPTION_EXPIRED` audit
  event on the ACTIVE→GRACE transition (pre-existing naming; left as is to
  preserve event history shape).
- **P2:** a *second* payment initiated while one renewal is in-flight can
  still race at the business level (two different payments → two extensions).
  Both are legitimate paid renewals under current semantics; if strict
  one-pending-payment-per-business is desired, add a unique partial index in
  a later migration.
- **P2:** SUSPENDED payments reject with `subscription_suspended` and return
  500 from verify-payment (no dedicated status code) — acceptable; the
  payment is neither lost nor applied.

## 18. Explicit D.6/D.7 items not implemented

- No dashboards/read-models for renewal history (D.6).
- No billing-unlock or gating behavior tied to subscription status (D.7).
- No customer-facing renewal UI/checkout changes — renewal rides the
  existing initiation flow; a dedicated renewal checkout surface is a later
  product decision.
- No invoice generation for renewals (`Invoice.subscriptionId` exists but
  invoice issuance remains outside this scope).

## Verdict

**D.5 COMPLETE** — renewal is live, race-safe, coverage-gated, tenant-isolated,
and reuses the canonical activation path without stacking subscriptions.
