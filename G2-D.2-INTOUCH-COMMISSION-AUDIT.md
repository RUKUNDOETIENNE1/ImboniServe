# G2-D.2 — InTouch Commission Trigger + Payment Linkage Audit

**Status:** AUDIT ONLY — no code, schema, migration, or config changes made.
**Basis:** HEAD `561b905` (G2-D.1 merged: `CommissionRateService` canonical).
**Date:** 2026-10-07

---

## 1. Executive Verdict

**READY FOR D.2 IMPLEMENTATION** — with one schema decision confirmed as genuinely required (payment linkage + uniqueness keys on `FounderCommission`/`MarketerCommission`) and one policy clarification flagged (whether commission qualifies on subscription payments only, or any business payment).

The subscription commission trigger is cleanly bounded: there is exactly **one** InTouch subscription-completion point (`webhooks/intouch.ts`), one canonical rate service, and one canonical attribution row per business. The work is: accrual service + unique-keyed linkage + trigger wiring + self-heal fallback.

---

## 2. Current InTouch Payment Flow (verified, not inferred)

```
api/subscriptions/initiate-payment.ts        (dormant — no UI callers)
  ├─ PaymentTransaction PENDING → PROCESSING
  │    businessId, planId+billingCycle in rawRequest,
  │    exVatAmountCents/vatAmountCents set (:109-113),
  │    NO convenience fee applied (subscription payments don't carry PD-01 fee),
  │    subscriptionId NOT set at creation
  └─ InTouchProvider.createPayment → customer phone prompt

api/webhooks/intouch.ts  ← canonical webhook (Basic-auth mandatory + optional HMAC)
  ├─ txn lookup by referenceId/transactionId (:109-118)
  ├─ idempotency: webhookVerified && SUCCESS → early return (:127)
  ├─ mappedStatus → txn update + webhookVerified=true (:276-287)
  ├─ IF linked Sale → PaymentCompletionService (G2-C, coverage-checked)
  ├─ IF rawRequest.planId && SUCCESS → SubscriptionEngine.activateSubscription (:355-382)
  │     → creates Subscription ACTIVE, writes paymentTransaction.subscriptionId,
  │        updates Business.planId, cycle-aware dates
  └─ Tap&Leave / Reservation / Marketplace branches
  *** NO commission creation anywhere ***

api/subscriptions/verify-payment.ts  (client polling; dormant UI)
  └─ InTouch branch reads DB status; if SUCCESS → activateSubscription (:137-152)
     — early-returns if txn already SUCCESS (:63), so it never retries a failed activation

api/payments/intouch/status/[id].ts — order-slip polling only; no subscription/commission logic
api/payments/intouch/webhook.ts — 11-line delegate to the hardened webhook (single path ✓)
api/payments/mtn-momo/callback.ts — dead (verifyPayment always PROCESSING); unauthenticated
```

## 3. Current Commission Flow

Only producer: **`api/payments/irembo/webhook.ts`** (parked provider — HMAC-verified, server-side invoice re-verification, atomic `updateMany(status != SUCCESS)` firstProcess guard at :86-91).

On `firstProcess` SUCCESS:
- `createAffiliateCommissions` (:183) — requires `transaction.subscriptionId` + `subscription.business.referredByAffiliateId`; base `exVatAmountCents`; rate now via `CommissionRateService.resolveAffiliateRateFraction`; writes `paymentTransactionId`+`subscriptionId` (real FKs, no unique constraint).
- `createFounderCommissions` (:299) — requires only `businessId` + positive amount — **fires on ANY successful business payment**, not just subscriptions (addon payments accrue founder commission today); base `exVatAmountCents ‖ amountCents`; writes **no payment link** (param accepted, silently dropped — `founder-commission.service.ts:20` never destructures `paymentTransactionId`; no such column anyway).
- `createMarketerCommissions` (:319) — requires `subscription.business` (so subscription-linked in practice); base `exVatAmountCents`; signup bonus deduped by findFirst; recurring capped at 12; writes `invoiceId: transaction.id` (free-form string, no FK).

No other commission writers exist in `src/`.

## 4. Exact Divergence

| Link | Irembo (parked) | InTouch (launch rail) |
|---|---|---|
| Payment SUCCESS | ✓ | ✓ |
| Subscription activation | `subscription.update` fixed +30d | `SubscriptionEngine.activateSubscription` (cycle-aware) |
| Commission accrual | **Yes — all 3 families** | **None** |
| Invite qualification | `BusinessInviteService.processPaymentQualification` | **None** |
| Payment→commission linkage | partial (affiliate only) | n/a |

## 5. Recommended Canonical Trigger

**New service:** `CommissionAccrualService.accrueForPayment(paymentTransactionId)` — invoked from the InTouch webhook inside the existing `mappedStatus === SUCCESS` subscription branch (after activation attempt, or when `subscriptionId` already present), plus from `verify-payment.ts`'s SUCCESS branch as the self-healing edge.

Rationale for trigger placement:
- **Inside the payment-success boundary, not inside `PaymentCompletionService`** — that service is sale-scoped (Sale atomics). Subscription payments deliberately bypass it; keep it untouched (G2-C closed).
- **Keyed on the PaymentTransaction, not the Subscription** — commission follows money; the payment event is the qualifying fact and the idempotency anchor.
- **Activation-outcome coupling (recommended):** accrue when `transaction.subscriptionId` resolves (just-activated OR pre-existing). `AffiliateCommissionNew.subscriptionId`/`paymentTransactionId` are **required** FKs — accrual cannot complete for affiliate/marketer without a linked subscription anyway. If activation fails, accrual is skipped and retried on the next trigger (webhook retry / verify-payment) once subscriptionId lands — consistent with the F6 self-heal recommendation. *Alternative:* accrue for founder immediately on SUCCESS even without subscription — **policy decision flag** (see §8 note).

Do **not** create a second webhook path or a cron polling accrual — one trigger point plus the existing self-heal edge keeps the invariant single-sourced.

## 6. Payment Linkage Analysis

| Family | Current linkage | Schema supports link? | Required change |
|---|---|---|---|
| `AffiliateCommissionNew` | `paymentTransactionId` + `subscriptionId` real FKs | Yes — already there | Add uniqueness only (§7) |
| `FounderCommission` | **none** — `invoiceId` free-form, never set; `paymentTransactionId` param dropped in service | No — field does not exist | **Add `paymentTransactionId String?` + relation** |
| `MarketerCommission` | `invoiceId` free-form string set to txn.id (no FK, no constraint) | No | **Add `paymentTransactionId String?` + relation; optionally `subscriptionId`** |
| `PartnershipCommission` | `invoiceId` only | Dormant | Defer to when accrual is wired |

**Why existing fields can't provide the invariant:** free-form `invoiceId` has no FK and no uniqueness; it cannot prove the qualifying payment nor enforce exactly-once. These are the minimal fields the locked policy ("commission linked to qualifying payment/subscription event") requires.

## 7. Idempotency / Uniqueness Analysis

Threats: duplicate webhook delivery, webhook+verify-payment overlap, retry-after-timeout, concurrent processing, multiple commission types per payment.

**Application checks alone are insufficient** — the webhook's `webhookVerified` flag is set before activation runs, and accrual may be invoked from two call sites; a concurrent or retried path can double-insert. **DB uniqueness required** (money-critical):

| Constraint | Justification |
|---|---|
| `FounderCommission @@unique([paymentTransactionId, type])` | One RECURRING_REVENUE + one SIGNUP_BONUS per payment |
| `MarketerCommission @@unique([paymentTransactionId, type])` | Same shape |
| `AffiliateCommissionNew @@unique([paymentTransactionId, commissionType])` | Same payment carries RECURRING + WELCOME_RECRUITER rows |

Nullable `paymentTransactionId` keeps legacy rows valid (Postgres treats NULLs as distinct — no uniqueness violation on backfill-free migration). For `AffiliateCommissionNew` the field is non-nullable — the unique index must be verified against existing rehearsal/prod data for duplicates before applying (deploy-time check, not a blocker).

Create-side handling: catch `P2002` → treat as already-accrued (like irembo webhook's existing pattern) — replay-safe.

**Multi-channel attribution safety:** `AcquisitionAttribution @unique(businessId)` re-verified (`schema.prisma:5385`) — one beneficiary source per business; a business cannot fan out to multiple partners.

## 8. Commission-Base Analysis

Locked policy: **base = EX-VAT**. PaymentTransaction carries `exVatAmountCents` (inclusive-priced base minus configured tax) — correct base for subscription payments.

| Question | Finding |
|---|---|
| Gross vs ex-VAT | Use `transaction.exVatAmountCents` (set at `initiate-payment.ts:112-113`). Fallback `amountCents` if null (existing irembo convention). |
| Provider fee excluded? | InTouch ~3% is settlement data (`gatewayFeeEstimatedCents`); never in `exVatAmountCents`. ✓ excluded. |
| 5% convenience fee included? | Subscription payments carry **no** convenience fee today (initiate-payment applies none) → base is clean. ⚠️ For order-linked txns, `payments/intouch/initiate.ts:125` computes `exVatAmountCents` on the **fee-inclusive** `paymentAmountCents` — order txns' exVat field embeds the 5% fee. Irrelevant if commissions stay subscription-scoped; **must be excluded if scope ever widens**. |
| Partial/deposit qualifying? | PaymentTransaction has no partial marker; SUCCESS implies provider-confirmed. No partial-subscription semantics exist. Non-issue. |
| Subscription vs Sale | **Policy dependency flagged:** existing commission semantics are subscription-period-based (periodMonth, 12-month caps, welcome bonuses) and irembo affiliate/marketer already require `subscriptionId`. Recommend D.2 scope = **subscription payments only** (`rawRequest.planId` or linked `subscriptionId`). Founder currently accrues on any irembo payment — divergent; recommend normalizing to subscription payments and noting the parked behavior change. |

## 9. Attribution Analysis

| Path | Mechanism | Verdict |
|---|---|---|
| Founder | `AcquisitionAttribution(sourceType=FOUNDER_CODE, sourceId=FounderCode.id)` → `founderCode.partner` → must be `ACTIVE` | Sound; one-per-business; immutable |
| Marketer | `AcquisitionAttribution(sourceType=PROFESSIONAL_MARKETER, sourceId=marketer.id)` → must be `ACTIVE` + self-referral check | Sound |
| Affiliate | `Business.referredByAffiliateId` → `Affiliate` + self-referral + 12-month window | Sound; **different attribution source** than the other two (pre-existing divergence — flag, don't redesign in D.2) |

No-attribution payment → no commission (all three paths no-op cleanly). Tenant isolation: everything resolved from the transaction's own `businessId`. No fallback can cross-attribute.

## 10. Failure / Edge-Case Matrix

| # | Case | Current | Desired | D.2 change? |
|---|---|---|---|---|
| 1 | InTouch success (subscription) | Activates; **no commission** | Activate + accrue | YES — core |
| 2 | InTouch failed | txn FAILED; nothing else | Same | No |
| 3 | InTouch pending | txn PROCESSING | Same; no accrual | No |
| 4 | Duplicate success callback | `webhookVerified` early-return | Same; DB-unique as backstop | YES (constraint) |
| 5 | Replay after processed | Same as 4 | Same | YES (constraint) |
| 6 | Webhook + polling race | Both can pass SUCCESS check → double activation AND (future) double accrual | Unique constraints + P2002 handling | YES (constraint); sub dedupe → D.4 |
| 7 | SUCCESS but activation fails | txn SUCCESS forever; sub never activates (F6) | Accrual waits for subscriptionId; self-heal via verify-payment | YES (accrue gated on subscriptionId); full heal → D.4 |
| 8 | SUCCESS, no attribution | n/a today | No commission | Already correct — must not regress |
| 9 | SUCCESS + founder attribution | Only via irembo | Accrue via canonical resolver | YES |
| 10 | SUCCESS + marketer attribution | Only via irembo | Same | YES |
| 11 | SUCCESS + affiliate attribution | Only via irembo | Same | YES |
| 12 | Amount < required | Subscription branch has **no coverage check** (F7) | Verify amount ≥ expected before commission | Partial — flag to D.4; commission should not precede coverage |
| 13 | Partial/deposit payment | No subscription-partial concept | n/a | No |
| 14 | Already-commissioned payment | Possible (no payment link) | P2002 → no-op | YES |
| 15 | Cross-tenant lookup | None found — all keyed by txn.businessId | Same | No (regression test) |

## 11. Required Schema Changes

Genuinely required (existing fields cannot express the invariant):

| Model | Change | Impact |
|---|---|---|
| `FounderCommission` | `+ paymentTransactionId String?` + FK `paymentTransaction` + `@@unique([paymentTransactionId, type])` | Additive; NULL-safe |
| `MarketerCommission` | `+ paymentTransactionId String?` + FK + `@@unique([paymentTransactionId, type])` | Additive; NULL-safe |
| `AffiliateCommissionNew` | `@@unique([paymentTransactionId, commissionType])` | **Non-additive constraint** — deploy must verify no existing duplicates |
| `PartnershipCommission` | none now | Deferred until accrual is wired (D.5+) |

## 12. Required Code Changes

1. `src/lib/services/commission-accrual.service.ts` **(new)** — `accrueForPayment(paymentTransactionId)`: loads txn + business; returns early unless SUCCESS + subscription-linked; resolves attribution; delegates per family; catches P2002.
2. `founder-commission.service.ts` — accept + **persist** `paymentTransactionId`; pass through `subscriptionId` where applicable; keep `ratePercent` snapshot (already written).
3. `marketer-commission.service.ts` — persist `paymentTransactionId` (replace the `invoiceId` string-carry); write `ratePercent` (G2-D.1 already writes it — keep).
4. `webhooks/intouch.ts` — inside subscription-SUCCESS path: after activation/`subscriptionId` resolution → `accrueForPayment`; also run `BusinessInviteService.processPaymentQualification` parity? *(flag: irembo fires it; include for lifecycle parity — cheap)*
5. `verify-payment.ts` — on SUCCESS with resolved `subscriptionId` → same accrual call (self-heal edge; dedupe makes it safe).
6. No changes to `PaymentCompletionService`, order engine, activation logic, refunds, renewals.

## 13. Required Tests

- InTouch subscription SUCCESS → all applicable commission rows created with correct `paymentTransactionId`, `ratePercent`, ex-VAT base.
- Replay/duplicate webhook → exactly one row per (payment, type) — P2002 path.
- Webhook + verify-payment double invocation → idempotent.
- FAILED/CANCELLED/pending → zero commission rows.
- No attribution → zero rows; each attribution type → correct family.
- Tenant isolation: business A's payment cannot produce partner B's commission.
- Negotiated rate flows (CommissionRateService integration — already unit-tested in D.1; add one integration assertion).
- Activation-failure case: accrual skipped, retried successfully when subscriptionId resolves.

Existing coverage: `mpca-001a`/`j2` cover InTouch webhook integrity for **sales**; `payment-lifecycle` covers SubscriptionEngine on real DB; `canonical-rate-resolution` (D.1) covers rate sourcing. **Nothing covers InTouch→commission** — all tests above are new.

## 14. Explicit Non-Scope (D.3–D.7)

- Refund/clawback integration (D.3)
- Activation self-heal completeness, subscription amount-coverage, 30-day hardcode, duplicate-subscription dedupe (D.4)
- Renewal machinery (D.5)
- Portal/marketer read-model alignment, single approval pipeline (D.6)
- Billing unlock + card/Irembo posture (D.7)
- IremboPay remains parked; its commission block stays as legacy reference, not the architecture

## 15. Recommended Implementation Sequence

1. Schema: add `paymentTransactionId` (+FK, +unique[type]) to `FounderCommission`/`MarketerCommission`; add `@@unique` to `AffiliateCommissionNew`. Migration + rehearsal-DB apply.
2. `CommissionAccrualService` (new) + persist linkage in the two commission services.
3. Wire `webhooks/intouch.ts` + `verify-payment.ts` call sites.
4. Invite-qualification parity on InTouch success (one-liner parity with irembo).
5. Tests §13; full suite; build; report.

## 16. Risk Assessment

| Risk | Level | Mitigation |
|---|---|---|
| Duplicate commissions on replay/race | High → contained | DB unique constraints + P2002-as-success |
| `AffiliateCommissionNew` unique constraint fails on prod data | Medium | Pre-deploy duplicate scan required |
| Commission on underpaid subscription | Medium | F7 coverage check is D.4; interim: accrue only when subscriptionId resolves (activation path already requires txn SUCCESS) |
| Scope creep into orders | Low | Qualifying event = subscription payments only (planId/subscriptionId) |
| Founder accrual on non-subscription payments diverges from parked irembo behavior | Low | Document normalization; irembo parked |
| Order-txn `exVatAmountCents` includes convenience fee | Low (P2) | Only matters if commission scope widens to orders — recorded, not fixed |

**One policy clarification for the implementer:** whether founder commission should accrue on payment SUCCESS even when subscription activation fails (money-follows-payment) vs. gated on `subscriptionId` (money-follows-activated-subscription). Recommended: gate on `subscriptionId` — consistent with affiliate/marketer FK requirements and defensible under the locked "qualifying payment/subscription event" wording.

---

**VERDICT: READY FOR D.2 IMPLEMENTATION** — bounded plan in §15. The only hard dependency is the flagged policy clarification (default recommendation provided) and the pre-deploy duplicate check on `AffiliateCommissionNew`.
