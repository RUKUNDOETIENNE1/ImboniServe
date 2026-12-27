# G2-D.4 — Subscription Activation Self-Heal + Amount Coverage Audit

**Status:** AUDIT ONLY — no code, schema, or migration changes.
**Basis:** HEAD `d6a71d6` (D.1 rates, D.2 accrual/linkage, D.3 refunds merged).
**Date:** 2026-10-07

---

## 1. Executive Verdict

**READY FOR D.4 IMPLEMENTATION** — with one owner-confirmable default (coverage = net-paid ≥ server-recomputed required amount; existing-ACTIVE-subscription payment treated as already-activated idempotent result). No new models needed; the fix is an activation-boundary hardening inside `SubscriptionEngine.activateSubscription` plus wiring the dormant provider status API into `verify-payment`.

The audit's central finding stands and is worse than reported:

- **No coverage check exists at all.** `activateSubscription` verifies only `status === SUCCESS` + a vacuous `businessId` comparison, then copies `subscription.amountCents = transaction.amountCents` — whatever was paid becomes the "subscription amount" by definition.
- **Duplicate activation is a real race:** `subscription.create` + unconditional `txn.subscriptionId` write. Concurrent webhook+verify (or redelivery during the write window) → two ACTIVE subscriptions, last-write-wins link, one orphan.
- **The self-heal edge is structurally dead for InTouch:** `verify-payment.ts` early-returns "already completed" on SUCCESS even when `subscriptionId` is missing (activation never heals), and for PENDING txns it consults `InTouchProvider.verifyPayment` — a stub returning "webhook only" — while the **real** `InTouchService.getPaymentStatus` (`/api/gettransactionstatus/`) exists unused.

## 2. Current InTouch Subscription Flow

```
subscriptions/initiate-payment.ts  (session auth)
  → plan lookup + server-computed amount:
      priceCents | annualPriceCents | ×3 | ×6
      − foundingDiscount (isFoundingMember, default 50%)
  → VAT split at business.taxRate
  → PaymentTransaction{ PENDING, amountCents=required, rawRequest:{planId,billingCycle,foundingDiscountApplied} }
  → provider.createPayment → PROCESSING + referenceId

webhooks/intouch.ts (Basic-auth + optional HMAC)
  → txn lookup → mappedStatus
  → D.3 guard: REFUNDED terminal; REFUNDED → RefundService
  → SUCCESS + !transaction.subscriptionId + rawRequest.planId
      → SubscriptionEngine.activateSubscription{ businessId, planId, txnId, billingCycle }
          txn.status===SUCCESS ✓   businessId===txn.businessId (vacuous)
          → plan fetch → calculateSubscriptionDates(cycle)
          → subscription.create{ ACTIVE, amountCents=txn.amountCents }
          → txn.subscriptionId = sub.id   (unconditional — last write wins)
          → business.planId = planId
      → SUBSCRIPTION_ACTIVATED billing event
  → CommissionAccrualService.accrueForPayment (D.2, idempotent)
```

## 3. Current verify-payment Flow

```
verify-payment.ts (session auth + ownership check :58)
  → txn SUCCESS?
      ├─ subscriptionId set → D.2 accrual heal + return   ✓
      └─ subscriptionId NULL → returns "already completed" — NEVER ACTIVATES  ✗ P1
  → FAILED/CANCELLED → return
  → gateway INTOUCH → currentStatus = DB status (no provider call — stub :95-104)
      PENDING → "still processing" forever (no recovery path)            ✗ P1
  → gateway IREMBO → provider.verifyPayment → activate (parked provider path)
```

`InTouchService.getPaymentStatus(requestTransactionId, transactionId?)` exists at `intouch.service.ts:261` — real `/api/gettransactionstatus/` endpoint, unused by the provider abstraction.

## 4. Canonical Amount Analysis

| Quantity | Source | Semantics |
|---|---|---|
| `txn.amountCents` | server-computed at initiation (plan × cycle − founding discount), gross incl. VAT | What the customer was asked to pay = canonical required amount at offer time |
| `txn.exVatAmountCents` | amount/(1+taxRate) | commission base (D.1/D.2) — NOT the coverage basis |
| `txn.refundedAmountCents` | D.3 running total | net-paid = amountCents − refundedAmountCents |
| `plan.priceCents/annualPriceCents` | current plan config | recomputable required amount at activation time |

**Units:** integer cents, RWF, VAT-inclusive gross, no convenience fee on subscriptions (locked), provider fee excluded by design. Cents-safe comparison throughout.

**Coverage invariant (recommended):** `netPaidCents = amountCents − refundedAmountCents ≥ requiredCents` where `requiredCents` is server-recomputed from `(plan, billingCycle, foundingDiscount)` inside the activation transaction — protecting plan-price drift and tampered amounts while preserving the initiation-time offer semantics when prices move *down*.

Note: `OrderSource`-style `orderAmountCents ?? amountCents ≥ totalAmountCents` G2-B rule does NOT transplant cleanly — subscription `amountCents` IS the required amount; there is no separate order-side total. The equivalent is above.

## 5. Payment/Activation State Model

| Payment | Subscription | Correct? |
|---|---|---|
| PENDING/PROCESSING | none | pending is fine |
| SUCCESS (net < required) | **must NOT activate** — currently ACTIVATES | **P0 gap** |
| SUCCESS (net ≥ required) | ACTIVE — once | needs single-activation invariant |
| REFUNDED | terminal — no activation ever | enforced (D.3 + engine status check) |
| SUCCESS + activation crash | stuck "paid, no sub" — **verify-payment cannot heal** | **P1 gap** |

Subscription statuses: TRIAL/ACTIVE/GRACE_PERIOD/PAST_DUE/CANCELLED/EXPIRED/SUSPENDED — activation writes ACTIVE directly (no PENDING_ACTIVATION state; not required if the invariant is atomic inside `$transaction`).

## 6. Coverage Invariant (proposed)

```
requiredCents = priceFor(plan, billingCycle) − foundingDiscount   // server-recomputed
netPaidCents  = txn.amountCents − txn.refundedAmountCents
activate ⟺  txn.status === 'SUCCESS'
         && txn.businessId === businessId           (keep — cross-check)
         && netPaidCents >= requiredCents
         && plan.isActive
```

Failure → `{success:false, error:'insufficient_payment'}` — txn stays SUCCESS (payment itself was valid), no subscription, no accrual, logged as a reviewable event (money collected without entitlement → admin-visible exception).

## 7. Partial/Insufficient Payment Behavior

MoMo provider flow debits the full requested amount — genuine partial *collection* isn't a live provider path today. But the invariant must still hold for: manipulated txns, plan-price increases between initiate & activate, partial-refund-then-activate (`netPaid` drops below required after refund — the refund-aware form is essential), and future partial-payment features.

| Scenario | Current | Required |
|---|---|---|
| underpayment / stale price | activates at paid amount | reject — no activation, no accrual |
| partial refund ≥ activation | txn stays SUCCESS → activates at net<required | reject |
| second payment while ACTIVE | **creates a 2nd ACTIVE subscription** | treat as already-activated (D.5 owns real renewal) |
| multiple payments for one sub | each creates its own sub | unchanged for D.4 (payment→one sub) |

## 8. Self-Healing Analysis

| Failure | Today | Required |
|---|---|---|
| SUCCESS + activation threw (webhook crashed post-status) | unrecoverable — verify-payment says "already completed" | verify-payment SUCCESS+no-sub branch → canonical activation |
| Webhook lost entirely (PENDING forever) | unrecoverable — provider stub returns "wait for callback" | verify-payment calls `InTouchService.getPaymentStatus` → if SUCCESS → run canonical completion (status+activation+ledger+accrual) |
| webhook + verify race | 2 subscriptions possible | conditional claim makes at most one win |
| replayed SUCCESS webhook on ACTIVE | skipped (subscriptionId set) | same |

`activateSubscription` is already the single shared operation — the fix is strengthening its boundary, not extracting a new service.

## 9. Idempotency Analysis

**Required invariant:** one qualifying payment → at most one subscription; the claim must be atomic.

Mechanism (no schema change needed): inside `$transaction` —
1. re-verify `txn.status==='SUCCESS'` + `netPaid ≥ required`
2. `txn.subscriptionId` already set → return that subscription (idempotent)
3. conditional `updateMany(WHERE id=txn AND subscriptionId IS NULL, SET subscriptionId=:newSubId)` — Postgres row lock serializes concurrent claimers; loser re-reads and returns the winner's subscription.
4. create subscription BEFORE claim inside same tx → rollback-safe.

Residual hole: two DIFFERENT payments for one business → two subscriptions (allowed — each payment legitimately buys a period; stacking-while-ACTIVE is the §7 policy flag).

## 10. Webhook Race Analysis

- **webhook ×2 concurrent:** both pass `!subscriptionId` (read at txn load, stale) → race to `subscription.create` → **duplicate today; single winner under the conditional-claim invariant.**
- **webhook + verify-payment:** same race; same fix.
- **refund racing activation:** refund's claim is `updateMany(status→REFUNDED when cumulative=full)` vs activation's conditional link — ordering: if activation's claim wins first, refund still succeeds (D.3 leaves entitlement ACTIVE by policy); if refund completes first, txn is REFUNDED → activation rejects on status. The only bad interleave (refund lands between the engine's status check and claim) is closed by putting the status check + coverage inside the same `$transaction` as the claim.
- **REFUNDED → SUCCESS resurrection:** D.3 guard blocks at webhook entry; engine's in-tx status check blocks any other caller path. Safe.

## 11. Refund Interaction

- Full refund after activation → subscription stays ACTIVE (D.3 locked policy) ✓ unchanged.
- Partial refund before activation → `netPaid < required` → activation correctly refused by the coverage invariant.
- Refund + activation race → §10 ordering argument; no resurrection.
- Commission reversal unaffected — keyed to `paymentTransactionId` regardless of activation outcome.

## 12. Commission Interaction

D.2 accrual requires resolved `subscriptionId` — so a coverage-rejected payment **cannot** produce commissions automatically (the linkage precondition is never met). This is exactly the desired coupling: no activation → no qualifying subscription event → no commission. Replayed accrual on an activated-then-linked txn stays idempotent via D.2 unique keys. No commission changes needed.

## 13. Multi-Tenant Analysis

- `planId` is platform-global (no business scope on Plan) — a business can subscribe to any active plan: fine.
- `businessId` passed to the engine comes from the txn's own row — cannot cross tenants.
- Attribution/accrual resolve by `tx.businessId` — tenant-safe.
- verify-payment ownership check uses `user.ownedBusinesses.some(id === txn.businessId)` — sound (note: `ownedBusinesses[0]` in initiate binds to first business only — a user owning multiple businesses can only initiate for business #1: pre-existing limitation, P2).
- `engine.businessId !== businessId` check is vacuous (same source) — harmless; replace with a real cross-check when the caller supplies planId externally.

## 14. Billing-Cycle Analysis

`calculateSubscriptionDates` honors MONTHLY/QUARTERLY/SEMI_ANNUAL/ANNUAL (the "+30-day hardcode" finding from the earlier audit is **stale — resolved**). Remaining D.5 flags: `isAutoRenew:true` hardcoded at activation; `renewSubscription` exists but has zero callers (dead renewal machinery, D.5 owns); `inferBillingCycle` heuristic for renewals. Not D.4 blockers.

## 15. Required Schema Changes

**None required.** `Subscription.businessId` cannot be `@unique` (successive subscriptions are legitimate). The single-activation invariant is achievable with the conditional `subscriptionId` claim; `refundedAmountCents` (D.3) supplies net-paid. Optional nicety: `@@index([businessId, status])` on Subscription for the existing-ACTIVE lookup — non-blocking.

## 16. Required Code Changes

1. `subscription.engine.ts` — restructure `activateSubscription`: all validation + coverage check + conditional claim + create inside one `$transaction`; idempotent result shape `{success, subscription, alreadyActivated?}`.
2. `verify-payment.ts` — SUCCESS+missing-subscriptionId → invoke the same canonical activation (self-heal); InTouch PENDING → `InTouchService.getPaymentStatus` provider poll → on SUCCESS run the canonical completion (status update → activation → accrual), guarded by the same invariants.
3. `webhooks/intouch.ts` — no structural change needed (the engine's hardened boundary absorbs the races); keep accrual wiring as-is.
4. `InTouchProvider.verifyPayment` — wire to `InTouchService.getPaymentStatus` mapping `requesttransactionid`/`transactionid` (documented caveat: provider `transactionid` optional-mandatory — carry `rawCallback.transactionid` when present).

## 17. Required Tests (real rehearsal DB)

Coverage: exact / over / under (stale-price and tampered-amount) / partial-refund-then-activate / zero. Idempotency: double webhook activation, concurrent webhook+verify, replay on ACTIVE. Self-heal: SUCCESS+no-sub via verify → activates once; PENDING→provider-status SUCCESS → full canonical completion. State: REFUNDED never activates; refund-in-flight ordering. Tenant: cross-business plan/subscription IDs rejected. Commission: coverage-rejected payment produces zero commission rows; activated-once → one reversal-linked set. Subscription entitlement unchanged.

## 18. Owner Policy Decisions

| # | Question | Recommendation |
|---|---|---|
| 1 | Required amount = initiation-frozen vs current plan price | **Initiation-frozen (server-recomputed)** — customer paid what was quoted; reject only if net-paid < recomputed required (defense against drift + tampering). **Confirm.** |
| 2 | Second successful payment while subscription ACTIVE | **Treat as already-activated idempotent result** (link payment to existing sub? or leave unlinked + no sub). Recommend: return existing ACTIVE sub, leave txn unlinked to a new sub — real renewal semantics are D.5. **Confirm.** |
| 3 | Underpaid-but-collected money | Admin-visible exception (logged event); refund is a manual D.3 op — no auto-refund. |

## 19. Explicit D.5 Items Left Outside Scope

Renewal machinery + callers, `isAutoRenew` policy, renewal invoices, expiry/grace transitions, `inferBillingCycle` usage, stacked-subscription semantics beyond the D.4 idempotent result, renewal-linked commissions (RECURRING type already reserved in D.2).

## 20. Recommended Implementation Sequence

1. Engine hardening: `$transaction` = status re-check → coverage recompute → conditional `subscriptionId` claim → subscription create → business.planId → event.
2. `verify-payment` SUCCESS+no-sub self-heal via the same engine call.
3. `InTouchService.getPaymentStatus` → `InTouchProvider.verifyPayment` wiring + verify-payment PENDING→provider-poll branch.
4. Tests §17 → full suite → build → report.

## 21. Risk Assessment

| Risk | Level |
|---|---|
| Underpayment activates subscription (financial entitlement without coverage) | **P0** — fixed by coverage invariant |
| Concurrent activation → duplicate ACTIVE subscriptions + orphan | **P0** — fixed by conditional claim |
| SUCCESS + failed activation is unrecoverable for InTouch | **P1** — fixed by self-heal edge |
| Lost webhook → permanent PENDING (money at provider, no entitlement) | **P1** — fixed by provider status polling (real API exists, unused) |
| Refund-before-activation ordering race | **P1** — fixed by in-transaction status+coverage check |
| `isAutoRenew:true` / stacked-subscription semantics | **P2** — flagged to D.5 |
| `ownedBusinesses[0]` initiation limitation | **P2** — pre-existing |

---

## 22. Scenario Matrix

| # | Scenario | Current behavior | Desired | D.4 change? |
|---|---|---|---|---|
| 1 | Exact payment | activates | activates once | invariant only |
| 2 | Overpayment | activates | activates | unchanged |
| 3 | Underpayment (tampered/stale price) | **activates at paid amount** | reject, no sub, no accrual, exception event | **yes** |
| 4 | Zero payment | would activate if SUCCESS | reject | **yes** |
| 5 | Pending payment | no activation | unchanged | no |
| 6 | Failed payment | no activation | unchanged | no |
| 7 | SUCCESS + activation succeeds | ACTIVE + accrual | same | invariant only |
| 8 | SUCCESS + activation throws | **stuck paid, no sub, unrecoverable** | verify-payment heals | **yes** |
| 9 | Webhook replay on activated | skipped (subscriptionId set) | same | no |
| 10 | verify-payment replay | returns already-completed | same + activation heal when needed | **yes** |
| 11 | webhook + verify race | **2 subscriptions possible** | one winner via claim | **yes** |
| 12 | Delayed webhook post-activation | skipped | same | no |
| 13 | Fully refunded payment | REFUNDED terminal, no activation | same | no (D.3) |
| 14 | Refund during activation race | interleave can activate then refund | serialized by in-tx checks | **yes** |
| 15 | Underpaid + attribution | **activates + commissions** | neither | **yes** |
| 16 | Duplicate SUCCESS payment (2nd txn) | **2nd ACTIVE subscription** | already-activated result | **yes** |
| 17 | Cross-tenant plan/sub ids | vacuous check | explicit business match enforced | **yes** |
| 18 | SUCCESS after prior FAILED | activates (status overwritten) | activates (legitimate) | no |
| 19 | Provider timeout after success | webhook later heals; if lost → stuck PENDING | provider poll heals | **yes** |
| 20 | SUCCESS + missing subscription | **verify says "completed", never heals** | canonical activation runs | **yes** |

---

**VERDICT: READY FOR D.4 IMPLEMENTATION** — defaults at §18 recommended for confirmation; none block.
