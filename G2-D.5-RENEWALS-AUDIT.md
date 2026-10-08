# G2-D.5 — Renewals Audit

**Status:** AUDIT ONLY — no code, schema, or migration changes.
**Basis:** HEAD `f7861fc` (D.1–D.4 merged, safety gate passed).
**Date:** 2026-10-08

---

## 1. Executive Verdict

**READY FOR D.5 IMPLEMENTATION — one owner policy decision required.**

The architecture already *intends* the renewal model the audit describes:

- `SubscriptionEngine.renewSubscription` exists with correct extension semantics (`endDate + cycle`, links txn, emits `SUBSCRIPTION_RENEWED` ledger + audit) — but has **zero callers**.
- `processExpiredSubscriptions` (ACTIVE → GRACE_PERIOD → EXPIRED, 3-day grace) also has **zero callers** — expiry is dead code too.
- `FounderCommissionType.RECURRING_REVENUE`, `MarketerCommissionType.RECURRING_REVENUE`, affiliate `CommissionType.RECURRING` — the schema explicitly reserves renewal-cycle commissions, so D.2's per-payment linkage already supports renewal accrual with no commission changes.

The dangerous gap: **there is no renewal entry point at all.** A customer renewing today must re-run `subscriptions/initiate-payment` → new payment → `activateSubscription` → **a second ACTIVE `Subscription` row stacked on the first** — nothing routes it to `renewSubscription`, and D.4's single-activation claim only dedupes *per payment*, not *per business*.

One genuine owner decision: **renewal pricing basis** (current plan price vs historical). Everything else is mechanically determined by the existing architecture.

## 2. Current Renewal Architecture

There isn't one. The complete chain `renewal intent → renewal payment → extension` does not exist end-to-end:

| Stage | Reality |
|---|---|
| Checkout | Only `subscriptions/initiate-payment.ts` — always an *initial*-activation payload; no `subscriptionId`/renewal input |
| Payment → activation | `activateSubscription` creates a new `Subscription` unconditionally |
| Extension | `renewSubscription(subscriptionId, paymentTransactionId, billingCycle?)` — correct but dead: extends `endDate + cycle`, links txn, writes ledger+audit |
| Expiry | `processExpiredSubscriptions` — correct but dead: ACTIVE→GRACE_PERIOD (endDate+3d) →EXPIRED; no cron caller |
| Reminders | `cron/subscription-reminders.ts` sends 7d/3d/1d/± emails on `isAutoRenew: true` — notification only, not a renewal mechanism |
| Auto-charge | `isAutoRenew` is a stored flag with **no charging machinery anywhere** — no saved instrument, no auto-debit; renewals at launch are necessarily manual re-checkout |

## 3. Initial Activation vs Renewal — the actual model

`Subscription` **is** the continuous-entitlement record (startDate/endDate/status). The architecture's intended model is clearly **extend-in-place**, not new-row-per-period:

- `renewSubscription` extends `subscription.endDate` — no second row.
- `paymentTransactions[]` is a *relation* on Subscription — many payments attach to one subscription over its life.
- `Invoice.subscriptionId` exists for per-period billing docs (currently unused).
- Renewal = `renewal payment → coverage → extend existing entitlement`, keeping history on the same Subscription.

## 4. Subscription Identity

- No `@@unique(businessId)` on Subscription — legitimately, since successive periods are allowed, but **multiple ACTIVE rows per business are undefined** in `requiresActiveSubscription`/`billing/subscription.ts` (`findFirst` picks arbitrarily).
- Safest invariant: **at most one "current" (ACTIVE/GRACE/PAST_DUE) subscription per business**; a qualifying payment renews the current one rather than stacking a parallel ACTIVE row. D.4's per-payment claim composes: `subscriptionId IS NULL` conditional link still serializes concurrent renewals of the same payment.

## 5. Billing-Cycle Analysis

`calculateSubscriptionDates` honors MONTHLY/QUARTERLY/SEMI_ANNUAL/ANNUAL (D.4 confirmed; CUSTOM defaults monthly). `inferBillingCycle` (month-delta inference: 1/3/6/12) is the renewal-cycle fallback. `renewSubscription` extends from `subscription.endDate` — **no +30d hardcode anywhere**. No change needed.

## 6. Renewal Pricing — OWNER DECISION REQUIRED

`computeSubscriptionPriceCents(plan, cycle, business)` — the D.4 canonical function — computes at *current* plan price. Locked policy (PD docs) fixes *commission economics* and the *initial* quote, but says nothing about renewal price basis:

| # | Question | Recommendation |
|---|---|---|
| 1 | Original sub 100,000; plan now 120,000 — renewal costs? | **Current plan price at renewal time** (standard subscription semantics; plan-price changes apply at next period) — *confirm* |
| 2 | Founding discount | Persists through renewals (it's `business.isFoundingMember` — a business attribute, not per-order) — consistent either way |
| 3 | Billing-cycle switch at renewal | Supported naturally — pass the new cycle; required amount recomputed for that cycle |

## 7. Coverage Invariant (renewal equivalent)

Identical shape to D.4 — `netPaid = txn.amountCents − refundedAmountCents ≥ requiredCents` where `requiredCents = computeSubscriptionPriceCents(plan, renewalCycle, business)`. Underpayment → reject, no extension, no link, no commission. Overpayment → renew at required price. D.3's `refundedAmountCents` already supplies net-paid for refunded-before-renewal cases.

## 8. Timing / Expiry

`renewSubscription` already implements the sensible base — `endDate = calculateSubscriptionDates(subscription.endDate, cycle)`:

| When | Result | Correct? |
|---|---|---|
| Before expiry | extends from current endDate | ✓ standard |
| In GRACE (endDate < now < endDate+3d) | extends from endDate → short period if deep into grace | ✓ acceptable |
| After EXPIRED | endDate + cycle → could produce a *still-past* endDate for long-lapsed subs | ⚠ needs `max(endDate, now)` base |
| After CANCELLED | renews cancelled sub → status ACTIVE | policy flag — see §18 |
| Status guard | **none** — renews ANY status (TRIAL, CANCELLED, SUSPENDED) | ⚠ P1 gap |

## 9. Idempotency

Same shape as D.4: conditional `txn.subscriptionId IS NULL` claim inside one `$transaction` — one payment ⇒ at most one extension; loser reads the winner's result. Replays return the already-linked subscription. **No schema change needed.**

Residual: `renewSubscription` currently does plain `update` — not atomic, no coverage check, no status guard — needs the same hardening D.4 gave activation.

## 10. Commission Interaction

D.2 accrual is **per-payment** (`paymentTransactionId` uniqueness): a renewal payment linked to a subscription accrues again — founder/marketer `RECURRING_REVENUE` and affiliate `RECURRING` types exist precisely for this. Attribution re-resolves from `AcquisitionAttribution`/`referredByAffiliateId` (still live) — original attribution persists across renewals; no new attribution is created. Rates resolve *at renewal time* via CommissionRateService — historical snapshot policy applies per commission row (each payment's commission gets its own snapshot — correct).

**Owner confirm:** renewal commissions = yes per schema design; verify PD-02 doesn't cap commission to first payment.

## 11. Refund Interaction

D.3 works unchanged — refund of a renewal payment → `CommissionReversal` per linked commissions → `netPaid` drops. D.3 deliberately keeps entitlement ACTIVE after refund — applies equally to renewals (a refunded renewal leaves the extended endDate in place; revocation remains a D.6+ policy question).

## 12. Self-Healing

D.4's machinery covers renewal payments *if* they share the canonical path: webhook → engine (renew vs activate decided server-side), verify-payment heal, provider poll — all dispatch through one "process qualifying subscription payment" operation. `healActivation` must become payment-kind-aware: for a business with an existing subscription it should heal the **renewal**, not create a new sub.

## 13. Tenant Isolation

`renewSubscription` already checks `transaction.businessId !== subscription.businessId`. Renewal resolution must find the subscription **by txn.businessId** — never accept a client-supplied subscriptionId. Plans are platform-global (no cross-tenant plan issue). Attribution lookups are business-scoped.

## 14. `renewSubscription` Assessment

| Aspect | Verdict |
|---|---|
| Extension base (`endDate`) | ✓ correct for on-time renewals; needs `max(endDate, now)` for lapsed |
| Tenant check | ✓ present |
| Atomicity | ✗ plain update — same race as pre-D.4 activation (concurrent renewal → double extension) |
| Coverage check | ✗ none — any SUCCESS txn extends regardless of amount |
| Status guard | ✗ renews CANCELLED/SUSPENDED/TRIAL indiscriminately |
| Reusability | **Harden in place** — same shape as D.4's hardened `activateSubscription`; do NOT replace or duplicate |

## 15. Required Schema Changes

**None.** `PaymentTransaction.subscriptionId` link, `refundedAmountCents`, Subscription lifecycle fields — all sufficient. Optional later: `SubscriptionRenewal` audit table — **not required** (BillingEvent+ActivityLog already capture it).

## 16. Required Code Changes

1. `subscription.engine.ts` — harden `renewSubscription` identically to D.4 activation: in-tx status+tenant+coverage+claim; `max(endDate, now)` base; status allow-list (ACTIVE/GRACE_PERIOD/PAST_DUE/EXPIRED); `requiredCents` via the shared pricing function.
2. Unified resolution — engine-side: a qualifying payment routes to renewal when the business has a current/latest subscription, else activation. One canonical "subscription payment completion" entry the webhook/verify-payment both call.
3. `initiate-payment` — allow an explicit renewal checkout (detect existing sub → renewal amount/label) or reuse unchanged flow letting the engine route — pick the minimal-diff option.
4. `cron/subscription-reminders` or new tiny cron hook → call `processExpiredSubscriptions` (expiry machinery is dead code today — decide whether D.5 activates it).
5. Verify-payment heal dispatch — renewal-aware.

## 17. Required Tests (real rehearsal DB)

Renewal before/at/after expiry (extension base), long-lapsed `max(endDate,now)` case, CANCELLED handling per policy, duplicate webhook, webhook+verify race → single extension, concurrent renewals → one extension, exact/over/under coverage, provider-poll recovery of a lost renewal webhook, renewal commission accrual once (all three families), refund-of-renewal clawback, price-changed-since-initial pricing, cross-tenant rejection, stacked-subscription prevention.

## 18. Owner Decisions

| # | Decision | Recommendation |
|---|---|---|
| 1 | Renewal price = current plan price vs historical lock | **Current price at renewal** |
| 2 | Renewal commissions accrue again | **Yes** — schema's RECURRING types intend it |
| 3 | Payment while CANCELLED | **Reactivate via renewal** (bounded) or treat as new activation — *needs decision*; recommend renewal-reactivate to preserve history |
| 4 | Activate `processExpiredSubscriptions` cron | **Yes** — it's already built; D.5 is when expiry semantics become observable |

## 19. Explicit D.6/D.7 Exclusions

Auto-charge/saved-instrument renewals (none exist), renewal dashboards/read models, admin renewal tooling, billing-unlock entitlement gating, grace-period product policy beyond the existing 3-day window, renewal invoices.

## 20. Recommended Implementation Sequence

1. Harden `renewSubscription` (coverage + status allow-list + atomic claim + `max(endDate,now)`).
2. Engine-level routing: qualifying payment → existing-sub renewal vs first activation.
3. Wire renewal checkout through `initiate-payment` + webhook/verify heal dispatch.
4. Activate expiry cron via `processExpiredSubscriptions`.
5. Tests §17 → full suite → build → report.

## 21. Risk Assessment

| Risk | Level |
|---|---|
| Second checkout creates stacked ACTIVE subscription (double entitlement reads, doubled accrual surface) | **P0** — the live renewal path today |
| Any-status renewal (CANCELLED/SUSPENDED silently reactivated with no coverage) | **P1** |
| No coverage check on renewal — underpaid extension | **P1** |
| Renewal race → double extension (endDate + 2×cycle) | **P1** — same atomic-claim fix |
| Lapsed-renewal computes a still-past endDate | **P1** — `max(endDate, now)` |
| Dead expiry machinery (subs never actually EXPIRE) | **P1** — no callers today |
| Renewal price basis unresolved | policy flag, not blocking |

## 22. Scenario Matrix (summary)

| # | Case | Current | Desired | D.5? |
|---|---|---|---|---|
| 1–3 | before/at/after expiry | stacked new ACTIVE sub | in-place extension | yes |
| 4 | CANCELLED payment | stacked new sub | reactivate-or-new per §18.3 | yes |
| 5 | refunded renewal | n/a | net coverage + clawback | yes (via D.3) |
| 6–8 | dup webhook / race / concurrent | double extension risk | single extension | yes |
| 9–11 | exact/over/under | no coverage | coverage invariant | yes |
| 12–14 | provider pending/failed/lost | dead | D.4 poll+heal | yes |
| 15 | renewal commission | would accrue on stacked sub | accrues once on renewal | yes |
| 16 | refund+clawback | works via D.3 | same | no |
| 17 | price changed | paid amount = price | current plan price | yes |
| 18 | cycle changed | n/a | recompute for new cycle | yes |
| 19 | cross-tenant | n/a | reject | yes |
| 20 | post-clawback renewal | n/a | normal renewal | yes |

---

**VERDICT: READY FOR D.5 IMPLEMENTATION** — pending §18 confirmations (renewal price basis + CANCELLED-payment semantics are the only real policy asks; recommendations provided).
