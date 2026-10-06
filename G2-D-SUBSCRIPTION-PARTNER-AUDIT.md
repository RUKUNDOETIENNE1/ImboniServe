# G2-D — Subscription + Partner Commission Reconciliation Audit

**Status:** AUDIT ONLY — no code, schema, config, or production changes were made.
**Basis:** HEAD `2e84de9` (post G2-C + fee correction). All findings verified against current source, not historical reports.
**Date:** 2026-10-06

---

## 1. Executive Verdict

**The system is NOT one coherent subscription + partner commission system.** It is five parallel commission domains where only the IremboPay webhook writes commission rows, while the launch payment provider (InTouch) accrues **zero** commissions. The canonical agreement model mandated by the locked policy (`PartnershipAgreement`) is written by onboarding but **never read** by any commission calculation; the model that *is* read (`PartnerAgreement`) is **never written** anywhere. Commissions are mostly not linked to their qualifying payment event at the schema level. Refunds perform no commission clawback and leave refunded subscriptions ACTIVE. There is no production renewal machinery at all.

**Bottom line:** for the InTouch-only launch strategy, the partner commission system is functionally non-existent end-to-end, and where commissions do exist (Irembo path) they use hardcoded rates that ignore negotiated agreements.

**G2-D readiness: NOT READY — remediation required before this surface can be called launch-coherent.**

---

## 2. Current Architecture

Five parallel commission/attribution domains coexist:

| Domain | Models | Live writers | Verdict |
|---|---|---|---|
| Legacy affiliate | `Affiliate`, `AffiliateCommission`, `AffiliatePayout` | `AffiliateService.createCommissionForInvoice` — **no callers** | DEAD accrual; approval cron still runs |
| Subscription affiliate | `AffiliateCommissionNew` | `payments/irembo/webhook.ts:236,273` | ACTIVE — Irembo only |
| Professional marketer | `ProfessionalMarketer`, `MarketerCommission`, `MarketerWallet`, `MarketerPayout`, `MarketerAttribution`, `MarketerRiskProfile` | `MarketerCommissionService` via `irembo/webhook.ts:360,368` | ACTIVE (Irembo only) — but `MarketerAttribution` is read-only-forever (writer never invoked) |
| Founder partner | `FounderPartner`, `PartnerAgreement`, `FounderCode`, `FounderCodeRedemption`, `FounderCommission` | `FounderCommissionService` via `irembo/webhook.ts:307`; `FounderCodeService.redeemCode` via `auth/signup.ts:194` | ACTIVE (Irembo only) — `PartnerAgreement` never written |
| Generalized partnership | `Partnership`, `PartnershipAgreement`, `PartnershipCode`, `PartnershipCodeRedemption`, `PartnershipAttribution`, `PartnershipCommission`, `PartnershipPayout` | Partnership/agreement lifecycle via admin onboarding; **commission/attribution accrual has no production callers** | HALF-DEAD — admin lifecycle UI acts on a table nothing populates |

Canonical attribution row: `AcquisitionAttribution` (`schema.prisma:5380`, `@unique(businessId)`), written once at signup by `AttributionService.recordAttribution` (`src/lib/services/attribution.service.ts:32-99`). This is the row the Irembo webhook consults for founder/marketer commissions; affiliate commissions instead use `Business.referredByAffiliateId`.

Canonical billing truth: `PaymentTransaction` (`schema.prisma:1411`) + append-only `BillingEvent` + `FinancialLedgerEntry` (`admin/revenue-operations/index.ts:52-60` treats `SUBSCRIPTION` ledger entries as revenue truth).

---

## 3. Canonical Subscription Payment Path

There is **no UI entry point** — verified by repo-wide search: no `.tsx` calls `/api/subscriptions/initiate-payment` or `/api/subscriptions/verify-payment` (consistent with `LAUNCH-CAPABILITY-MATRIX.md:68,76` — dormant endpoints, G3 wiring decision). The intended path exists but is dormant:

| Step | File | Behavior |
|---|---|---|
| Initiation | `src/pages/api/subscriptions/initiate-payment.ts` | Session-auth POST; MoMo methods → `PaymentProviderType.INTOUCH` (:86-92); card methods → `IREMBO_PAY` (:93-97). Creates `PaymentTransaction` PENDING with `planId`/`billingCycle` in `rawRequest` — **`subscriptionId` is NOT set** (:120-149). `gatewayFeeEstimatedCents` = flat 2% estimate (:129). |
| Provider call | `src/lib/payments/providers/intouch.provider.ts` | `createPayment` :103-233; `verifyPayment` :246-254 **always returns PROCESSING** ("status comes via webhook"); `validateWebhook` accepts-all at provider level. |
| Confirmation | `src/pages/api/webhooks/intouch.ts` | Basic auth **mandatory** (:30-64, 503 if unconfigured, 401 on bad credentials) + optional HMAC (:70-97). Maps provider status (:132-142). |
| Activation | `webhooks/intouch.ts:355-382` | On SUCCESS + `rawRequest.planId` → `SubscriptionEngine.activateSubscription` → creates `Subscription` ACTIVE, links `paymentTransaction.subscriptionId` (`subscription.engine.ts:57-77`), updates `Business.planId` (:80-83). |
| Client polling | `src/pages/api/subscriptions/verify-payment.ts` | InTouch branch reads DB status only (:85-94) — works if webhook already landed; activates if SUCCESS (:137-152). |

**Payment completion requires full coverage?** For order-sales yes (`PaymentCompletionService` underpayment guard). For subscriptions: **no** — the InTouch webhook's subscription branch checks only `mappedStatus === SUCCESS`; InTouch payloads carry no amount (`intouch.provider.ts:274`), so amount coverage is never verified for subscriptions.

**Idempotent?** Replays are caught by `webhookVerified && status === SUCCESS` (`webhooks/intouch.ts:127-130`). Races are not: two concurrent deliveries both pass the check before either sets `webhookVerified`, and `activateSubscription` creates a new `Subscription` row unconditionally (`subscription.engine.ts:57`) — `Subscription.businessId` has no uniqueness (`schema.prisma:638-659`).

**Failed payment:** txn → FAILED/CANCELLED; activation block guarded by SUCCESS → no activation. Correct.

**Delayed callback:** `verify-payment.ts` lets the customer poll; for InTouch it reads DB status, so it cannot force-confirm — it can only activate once webhook has marked SUCCESS.

**PaymentCompletionService reuse:** used for sale-linked transactions only (`webhooks/intouch.ts:238-258`). Subscriptions bypass it — separate code path, consistent with its sale-specific scope but meaning subscription payments get no full-coverage check.

---

## 4. InTouch Lifecycle

| Event | Current handling | Assessment |
|---|---|---|
| `payment.initiated` | `initiate-payment.ts` → txn PENDING → PROCESSING | OK |
| Webhook SUCCESS (subscription) | txn → SUCCESS, `webhookVerified=true`, `SubscriptionEngine.activateSubscription` | Works, but **no commission, no invite qualification, no amount check, no subscriptionId dedupe** |
| Webhook SUCCESS (sale) | `PaymentCompletionService.onPaymentSuccess` — atomic, coverage-checked, tenant-checked | Correct (G2-C) |
| Webhook FAILED/CANCELLED | txn status updated, billing event, no activation | Correct |
| Webhook replay | `webhookVerified && SUCCESS` → early return | Idempotent for sequential replays; race window exists |
| Activation failure after SUCCESS | logged at `webhooks/intouch.ts:379` — txn stays SUCCESS permanently; `verify-payment.ts:63` early-returns "already completed" without retrying activation | **Permanent missed-activation gap (F6)** |
| Refund | `payments/refunds.ts` → `InTouchService.requestDeposit` → txn REFUNDED | **No commission clawback; subscription stays ACTIVE; in-place status mutation (not append-only)** |

Secondary paths:
- `src/pages/api/payments/intouch/webhook.ts` — secondary webhook for the order initiate path.
- `src/pages/api/payments/intouch/status/[id].ts` — order-status polling.
- `src/pages/api/payments/mtn-momo/callback.ts` — **functionally dead**: `InTouchProvider.verifyPayment` always returns PROCESSING (:22 vs provider :246-254), so the SUCCESS branch (:49-91, incl. subscription activation :82-90) is unreachable. Also has **no authentication** — it can only degrade a txn to PROCESSING, but it is an unauthenticated write endpoint.
- `src/lib/cron.ts:472-543` — in-process Tap&Leave InTouch reconciler; only reachable if `lib/cron` is booted (only import found: `src/pages/api/reports/send-now.ts:4`) — boot wiring unverified.

---

## 5. Partner Attribution Path

```
code landing (api/f/[code].ts FounderCode | api/r/[code].ts referral)
  → cookies im_ref / referral_code
  → auth/signup.ts:44-60 collects candidates
  → AttributionResolver.resolveFromCandidates (priority: FounderCode → PartnershipCode → Affiliate → ProfessionalMarketer → ReferralLink → CustomerReferral → BusinessInvite)
  → AttributionService.recordAttribution (attribution.service.ts:32-99)
       → AcquisitionAttribution row, @unique(businessId), CONFIRMED, immutable
  → FOUNDER_CODE → FounderCodeService.redeemCode (founder-code.service.ts:139-205, @unique(codeId,businessId))
  → BUSINESS_INVITE → BusinessInviteService.attributeInvite
  → qualifying payment → commission (Irembo webhook only)
```

- **One-per-business:** enforced — `recordAttribution` returns the existing row; `@unique(businessId)` at DB level. A business cannot be attributed to multiple partners.
- **Overwrite:** impossible via service; immutable once created. A business signed up organic stays `DIRECT_ORGANIC` forever — a later code cannot retro-attribute (note: this means "attribution created after signup but before payment" is **not supported**; answer to audit question B is NO — attribution is signup-time only).
- **No-partner signup:** records `DIRECT_ORGANIC` — clean.
- **Same payment twice:** see §8 — safe on Irembo (atomic firstProcess), race-unsafe on InTouch, but moot since InTouch writes no commissions.
- **Tenant safety:** attribution is keyed by `businessId`; commission creation resolves the partner from the business's own attribution row. No cross-business path found.
- **PARTNERSHIP_CODE gap:** `AttributionResolver` resolves it (sign-up can attribute to a `PartnershipCode`), but `signup.ts` never calls `PartnershipCodeService.redeemCode` — no `PartnershipCodeRedemption`, no `PartnershipAttribution` row → the partnership funnel never sees it and `PartnershipCommissionService.accrue` has no trigger anyway.

---

## 6. Agreement Model Analysis

| Question | Evidence | Answer |
|---|---|---|
| Which model is canonical per policy? | `FINANCIAL-POLICY-DECISIONS-LOCKED.md` (PD) | `PartnershipAgreement` |
| Which does onboarding create? | `founder-partner-onboarding.service.ts:104-112` (DRAFT v1.0, `DEFAULT_AGREEMENT_TERMS` 10% :35-42); `admin/partnership-activation/[partnershipId].ts:171` | `PartnershipAgreement` |
| Which does commission calculation read? | `founder-commission.service.ts:58-64` | `PartnerAgreement` (legacy) — **different table** |
| Which does admin UI read? | `partnership-agreement.service.ts` (lifecycle), `AgreementCard.tsx` renders `terms.commissionRatePercent`, executive APIs count `partnershipAgreement` | `PartnershipAgreement` |
| `partnerAgreement.create/update/upsert` writers | repo grep: **zero matches in `src/`** | `PartnerAgreement` is write-orphaned — `terms.commissionRatePercent` can only exist via manual DB writes |
| Hardcoded fallbacks | `founder-commission.service.ts:8` `DEFAULT_COMMISSION_RATE = 15`; `marketer-commission.service.ts:15-16` signup bonus 50,000 RWF + `RECURRING_RATE_PERCENT = 15`; `irembo/webhook.ts:232` affiliate `commissionRate = 0.15` | Yes — everywhere |
| 10% onboarding default | `founder-partner-onboarding.service.ts:37`; `admin/partnership-activation/[partnershipId].ts:174` | Yes — PartnershipAgreement defaults 10% |
| Negotiated rate reaching commission? | Commission reads `PartnerAgreement.terms.commissionRatePercent`; approval param `commissionRatePercent` in `founder-partner.service.ts:91-95` is **accepted and silently discarded** — never persisted (:107-126) | **No** — negotiated rates cannot reach calculation through any code path |
| Fallback behavior | 15% founder, 15% marketer recurring, 15% affiliate (all hardcoded) | Consistent 15% but not from any policy document — the drafted agreement says 10% |
| Rate snapshotted on commission? | `FounderCommission.ratePercent` (:5585), `AffiliateCommissionNew.commissionRate` (:1491), `PartnershipCommission.ratePercent` (:6084) | Yes — snapshot exists |
| Retroactive changes? | Amendments create new `PartnershipAgreement` versions (`partnership-agreement.service.ts:136`); historical commission rows keep their snapshot | No retroactivity — but moot while agreement isn't consulted |

**Conclusion:** `PartnershipAgreement` is canonical by policy and by what onboarding/UI actually create — but it is **never consulted** when money is computed. `PartnerAgreement` is read but never written. Effective rate is always the hardcoded fallback.

---

## 7. Commission Calculation Path

Only live writer: `src/pages/api/payments/irembo/webhook.ts` (HMAC-verified :30-36; server-to-server invoice status re-verification :45; atomic `updateMany(status != SUCCESS)` firstProcess guard :86-91).

| Commission | Trigger | Base | Rate | Linkage |
|---|---|---|---|---|
| `AffiliateCommissionNew` | `firstProcess` + `subscriptionId` set | `exVatAmountCents` :233 (**EX-VAT ✓**) | **hardcoded `0.15`** :232 — `Affiliate.commissionRatePercent` ignored | `paymentTransactionId` + `subscriptionId` real FKs (:241-242); **no unique constraint** — only `@@index` (:1509-1514) |
| `FounderCommission` | via `FounderCommissionService.createCommissionForPayment` :307 | `exVatAmountCents ‖ amountCents` :304 (**EX-VAT ✓**) | `PartnerAgreement.terms.commissionRatePercent ?? 15` — table never written → **always 15** | `paymentTransactionId` param accepted at :16 but **not destructured** (:20) and **no such schema field** (:5572-5601); only free-form `invoiceId`, which the webhook doesn't even pass |
| `MarketerCommission` | via `MarketerCommissionService` :360,:368 | `exVatAmountCents ‖ amountCents` :325 (**EX-VAT ✓**) | **hardcoded** signup 50,000 RWF + recurring 15% (`marketer-commission.service.ts:15-16`) — `MarketerCommissionRule` (first 20% / recurring 10%) bypassed | `invoiceId` free-form set to txn id (:147); **no `paymentTransactionId`/`subscriptionId` fields** (:3930-3960) |
| `PartnershipCommission` | `PartnershipCommissionService.accrue` | caller-supplied | caller-supplied | `invoiceId` only (:6079); **no payment/subscription FK** |

`AcquisitionAttribution` is the real commission gate for founder/marketer; affiliate uses `Business.referredByAffiliateId` — two attribution sources for three commission types.

---

## 8. Commission Idempotency

| Path | Guard | Verdict |
|---|---|---|
| Irembo webhook | `updateMany({status: {not: 'SUCCESS'}})` atomic + commissions only on `firstProcess` (:91,:140-149) | Sound for sequential+concurrent replays |
| InTouch webhook | `webhookVerified && SUCCESS` early-return (:127) | Fine for sequential; **concurrent race can double-run everything below the check** — moot for commissions (none written), but same race can double-create a `Subscription` |
| `FounderCommission` | none at DB level (no unique on payment/business/period); recurring cap `existingCount >= 12` (:76) | Duplicate-safe only because the single caller is guarded; a second writer would silently double-pay |
| `MarketerCommission` | bonus deduped by `findFirst` (:32-46); recurring count-capped (:111-121) | Same — application-level only |
| `AffiliateCommissionNew` | `@@index` only, no unique | Same |

No commission is keyed uniquely to its qualifying payment; the "exactly-once" guarantee lives entirely in the webhook's firstProcess flag.

---

## 9. Renewal Behavior

**There is no renewal machinery.**

- `SubscriptionEngine.renewSubscription` (`subscription.engine.ts:122-213`) exists, correctly requires a SUCCESS `PaymentTransaction`, extends dates cycle-aware, writes `SUBSCRIPTION_RENEWED` billing event + audit. **Zero production callers** (repo grep: only its definition, a test, and stale docs).
- `SubscriptionEngine.processExpiredSubscriptions` (:317-397) — grace→EXPIRED. **Zero production callers**; no cron route invokes it. Subscriptions never transition to GRACE_PERIOD/EXPIRED automatically.
- `isAutoRenew: true` is set on activation but nothing charges anyone — `subscription-reminders` cron only emails (`cron/subscription-reminders.ts:48-69`); `addon-renewals` cron creates new **Irembo** invoices for addon txns only (`cron/addon-renewals.ts:39-141`) — no plan-renewal invoicing exists for InTouch.
- If a customer does pay again via `initiate-payment` → `activateSubscription` creates a **second** `Subscription` row (no existing-ACTIVE check, no `businessId` uniqueness) — a duplicate subscription, not a renewal.
- Partner recurring commission on renewal: only via Irembo webhook (each new SUCCESS txn → new RECURRING row, capped at 12). On InTouch — none.
- Rate at renewal time: snapshot per commission row exists; but since the agreement is never read, "agreement rate at time of renewal" is meaningless today.

---

## 10. Refund / Reversal / Clawback Behavior

- Refund endpoint: `src/pages/api/payments/refunds.ts` — session + `payments.refund` permission + rate limit; **InTouch only** (:67-72); business-scoped (:52); blocked if already REFUNDED (:56) or not SUCCESS (:60); calls `InTouchService.requestDeposit`; on success sets txn `REFUNDED` + linked `Sale.paymentStatus=REFUNDED, isPaid=false` (:99-117) + `REFUNDED` ledger event (:119) + audit log.
- **Not append-only:** mutates `PaymentTransaction.status` in place — no reversal row. Diverges from PD-04 append-only reversal model (previously documented).
- **Partial refunds:** `refundAmountCents` capped at original (:82-87) but a partial refund still marks the **entire** transaction + sale REFUNDED.
- **Subscription refunds:** no subscription handling — a refunded subscription payment leaves the `Subscription` ACTIVE (paid access retained).
- **Commission clawback:** **none invoked.** `PartnershipCommissionService.clawback` exists (`partnership-commission.service.ts:229-282`, PAID→CLAWED_BACK, manual via `admin/revenue-operations` PATCH) but acts on the never-populated table. `FounderCommission` has `CLAWED_BACK` enum but no code path sets it; `MarketerCommissionService.voidCommission` refuses PAID (:347-349) and has no clawback.
- **Wallet correctness:** `marketer-commission.service` decrements `MarketerWallet` on void of PENDING only (:361-368); a refund after payout leaves wallet/ledger inflated.
- Duplicate clawbacks: n/a — no automatic clawback exists.

---

## 11. Partner Experience

- **Founder partner:** apply (`api/founder-partners/apply.ts`) → approval via **two parallel pipelines** (legacy `admin/founder-partners/[id]/approve.ts` → `FounderPartner` ACTIVE, no agreement; new `admin/partnership-applications/[id].ts` → onboarding creates `Partnership`+`FounderPartner`+`PartnershipAgreement` DRAFT 10%) → codes via activation workspace (`FounderCode`) → dashboard `dashboard/partner.tsx` + `api/founder-partners/{dashboard,commissions,payout}.ts` reads `FounderCommission` — real rows **if** the referred business paid via Irembo. Payouts via `FounderPartnerPayout` (manual markPaid).
- **Founder Success Portal (`/portal`)**: reads `Partnership`, `PartnershipCodeRedemption`, `PartnershipAttribution`, `PartnershipCommission` (`api/portal/index.ts:45-77`) — **all never-populated tables** → funnel/earnings show zeros even when the partner actually earned `FounderCommission`. `Partnership` rollup counters (`totalSignups`, `totalCommissionCents`…) are never written.
- **Marketer:** `dashboard/marketer.tsx` → `api/marketer/*` — commissions/wallet real (Irembo-only), but `api/marketer/businesses.ts:31` + `dashboard.ts:41` read `MarketerAttribution` via `MarketerAttributionService`, whose writer `recordAttribution` (`marketer-attribution.service.ts:43`) **is never called** → "my businesses" list is always empty.
- **Affiliate:** `affiliate/{index,dashboard,program}.tsx` — commissions real only via Irembo.

---

## 12. Admin / Operations

- `admin/revenue-operations.tsx` + `api/admin/revenue-operations/index.ts` — role-gated (:14-24), full commission lifecycle + payout ops **on `PartnershipCommission` — the table nothing populates.** The one surface designed to manage commissions manages an empty ledger.
- `admin/founder-partners.tsx`, `admin/founder-codes.tsx`, `admin/partnership-applications/*`, `admin/partnership-activation/[partnershipId].tsx`, `admin/growth-workspace/[partnershipId].tsx` — approval/agreement/code/campaign management; create `FounderCode` (not `PartnershipCode`).
- `admin/affiliates.tsx` — sets `Affiliate.commissionRatePercent` (default display 20%) — **silently ignored** by the webhook's hardcoded 0.15.
- `admin/payout-control.tsx` — marketer payout queue, suspend; `admin/subscriptions.tsx` — read-only list.
- `billing/subscription.ts` is gated by `requiresActiveSubscription` → a business whose trial ended with no ACTIVE subscription gets **402 on its own billing page** — and there is no payment UI to fix it (self-lockout).

---

## 13. Tenant Isolation

| Surface | Check | Result |
|---|---|---|
| `api/marketer/commissions.ts` | marketer resolved from session email → all queries scoped `marketerId` | OK |
| `api/founder-partners/commissions.ts` | partner from `session.userId` → scoped `partnerId` | OK |
| `api/billing/subscription.ts` | `ownedBusinesses[0]` → scoped `businessId` | OK |
| `api/portal/index.ts` | `partnership.findUnique({userId})` → all reads scoped `partnershipId` | OK |
| `payments/refunds.ts` | `tx.businessId !== session businessId` → 403 | OK |
| InTouch webhook sale path | `sale.businessId !== transaction.businessId` → 403 | OK (G2-C) |
| Commission creation | resolves partner/marketer from the **business's own** `AcquisitionAttribution`/`referredByAffiliateId` | OK — no cross-tenant vector |
| `mtn-momo/callback.ts` | **no auth at all** | Unauthenticated write endpoint; blast radius limited (verifyPayment always PROCESSING) but should not exist open |

No cross-business or cross-partner leakage found in queries reviewed. Isolation is structural (all lookups keyed by business/partner ids derived from session or the payment's own businessId).

---

## 14. Dormant / Dead / Duplicate Paths

| Item | Status | Evidence |
|---|---|---|
| `subscriptions/initiate-payment.ts`, `verify-payment.ts` | DORMANT | No `.tsx` callers (G1/G3 documented) |
| `payments/mtn-momo/callback.ts` | DEAD | SUCCESS unreachable (`verifyPayment` always PROCESSING); unauthenticated |
| `webhooks/intouch.ts` `mapTransactionStatus` :415-430 | DEAD | Unused function |
| `PartnerAgreement` model | DEAD (read-orphaned) | Never written; read only by `founder-commission.service.ts:58` |
| `AffiliateCommission` (legacy) + `createCommissionForInvoice` | DEAD | No callers; superseded by `AffiliateCommissionNew` |
| `PartnershipCodeService` (create/redeem) | DORMANT | Only test callers; admin UI writes `FounderCode` instead |
| `PartnershipAttribution` model | DEAD | No writer |
| `MarketerAttribution` writer | DEAD | `recordAttribution` never invoked; dashboards read the empty table |
| `PartnershipCommission` + lifecycle service | DORMANT | `accrue`/`accrueRecurring` no callers; admin lifecycle ops act on empty table |
| `CommissionInvoice`, `Invoice` models | DEAD/DORMANT | No writers found |
| `SubscriptionEngine.renewSubscription`, `processExpiredSubscriptions` | DEAD | No callers |
| `SubscriptionStatus.TRIAL` | DEAD enum value | Never written; trial lives on `Business.trialEndDate` |
| IremboPay routes (`payments/irembo/*`, `irembopay.provider.ts`) | ACTIVE-PARKED | Still wired for addons/credits + card branch of dormant initiate-payment; **the only commission-producing path** |
| `PaymentFlow.tsx` (Irembo order invoice) | DEAD | No importers |
| PesaPal | DORMANT | Enum-only (`PaymentGateway.PESAPAL`, `PESAPAL_CARD`); no implementation |
| `webhooks/addons/payment-success.ts` | ACTIVE-PARKED | Irembo addon entitlement activation |
| `lib/cron.ts` interval jobs | UNKNOWN | Boot wiring unverified (only imported by `api/reports/send-now.ts`) |

Customer-facing safety: order checkout is InTouch-only (G1 held — `draft.ts:274` WEB parked; `confirmation.tsx` uses `MoMoPaymentFlow`); subscription checkout UI doesn't exist, so no dormant provider is exposed to customers; IremboPay remains reachable only via API for addons/subscription-card paths.

---

## 15. Real Workflow Verification

Executed (safe local/test infra — `.env.test` database, no production access):

`npx jest tests/integration/payment-lifecycle.test.ts tests/services/partnership-platform.test.ts tests/services/partnership-operational.test.ts tests/api/founder-partner.test.ts tests/unit/calculations/business-commission.test.ts tests/unit/calculations/refund-math.test.ts` → **6/6 suites, 162/162 tests pass** (pre-existing console noise: expected engine error paths exercised by tests). `payment-lifecycle.test.ts` uses a real test DB and covers SubscriptionEngine activation, renewal, duplicate-webhook handling.

| Required scenario | Executable? | Result |
|---|---|---|
| 1. Attribution → InTouch subscription → commission | **NO** | No UI entry; even via API+webhook, InTouch path writes **zero** commissions. Fails by construction (F1). |
| 2. Payment/webhook replayed → exactly one commission | PARTIAL | Irembo: atomic firstProcess guard → exactly once (code-verified; duplicate-webhook covered in payment-lifecycle test). InTouch: sequential replays safe; concurrent race can double-activate subscription (F6/F14). |
| 3. Failed InTouch payment → no activation/commission | YES (code) | `SUCCESS`-gated activation; FAILED → status+billing event only. |
| 4. Negotiated rate → exact negotiated rate | **NO** | Impossible — negotiated value can only live in `PartnerAgreement` (never written) or `PartnershipAgreement` (never read); approve API discards the rate. F2. |
| 5. No negotiated rate → documented fallback | YES | Always falls back to hardcoded 15% (all three domains) — this is the *only* reachable rate today. |
| 6. Renewal → recurring commission | **NO** | No renewal execution path exists; `renewSubscription` uncalled; re-payment would create a duplicate subscription and (Irembo only) a recurring commission. |
| 7. Refund → append-only reversal + commission treatment | **NO** | In-place status mutation; no clawback; refunded subscription stays ACTIVE. F4. |
| 8. Tenant isolation | YES | Reviewed surfaces all scope by session-derived business/partner id; no cross-tenant query found. |

---

## 16. Defects / Divergences

| # | Severity | File / Function | Current | Expected (locked policy) | Work type |
|---|---|---|---|---|---|
| F1 | **P0** | `webhooks/intouch.ts` (whole file) | InTouch subscription SUCCESS → activates subscription, creates **no** `AffiliateCommissionNew`/`FounderCommission`/`MarketerCommission`, no invite qualification | Launch rail triggers full payment→subscription→attribution→commission lifecycle | code |
| F2 | **P0** | `founder-commission.service.ts:58-64`; `founder-partner-onboarding.service.ts:104`; `founder-partner.service.ts:91-126`; `irembo/webhook.ts:232`; `marketer-commission.service.ts:15-16` | Rate read from never-written `PartnerAgreement`; canonical `PartnershipAgreement` (10%) never read; approval drops `commissionRatePercent`; affiliate 15% + marketer 15% hardcoded vs `Affiliate.commissionRatePercent`/`MarketerCommissionRule` | `PartnershipAgreement` canonical; negotiated rates win | code |
| F3 | **P0** | `schema.prisma:5572-5601,3930-3960,6070-6115`; `founder-commission.service.ts:20,90-105` | `FounderCommission`/`MarketerCommission`/`PartnershipCommission` have no `paymentTransactionId` FK; accepted param is silently dropped; `invoiceId` is free-form | Commission linked to qualifying payment/subscription event | schema + code |
| F4 | **P0** | `payments/refunds.ts:99-124` | REFUNDED set in-place; **no commission clawback; subscription stays ACTIVE**; partial refund marks whole txn refunded | Append-only reversal (PD-04); commission clawback; subscription/access reversal policy | code (+schema for reversal records if adopted) |
| F5 | **P1** | `subscription.engine.ts:122,317` (uncalled); no renewal cron; no renewal UI | Renewals never run; expiries never processed; re-payment creates duplicate `Subscription` | Working renewal path (payment → `renewSubscription` → commission) | code + wiring |
| F6 | **P1** | `webhooks/intouch.ts:369-380` + `verify-payment.ts:63-70` | Activation failure after txn SUCCESS is permanent — verify-payment early-returns without retrying activation | Self-healing activation (idempotent activation check on SUCCESS transactions) | code |
| F7 | **P1** | `webhooks/intouch.ts:355-382` | Subscription activation with no amount-coverage check (provider payload carries no amount, `intouch.provider.ts:274`) | Payment amount verified before activating paid access | code + provider semantics |
| F8 | **P1** | `api/portal/index.ts:45-77`; `api/marketer/{businesses,dashboard}.ts` | Partner/marketer/portal surfaces read never-written tables → dashboards show zeros while real commissions sit in `FounderCommission`/`MarketerCommission` | Dashboards reflect canonical commission truth | code |
| F9 | **P1** | `admin/founder-partners/[id]/approve.ts` vs `admin/partnership-applications/[id].ts` | Two approval pipelines produce structurally different partner states | One canonical approval pipeline | code |
| F10 | **P1** | `irembo/webhook.ts:100-107`; `mtn-momo/callback.ts:88` | Fixed +30d regardless of `billingCycle` (QUARTERLY/ANNUAL payments get 30 days of access) | Period follows billing cycle (SubscriptionEngine already does this) | code |
| F11 | **P2** | `initiate-payment.ts` + `billing/subscription.ts` (`requiresActiveSubscription`) | Billing page returns 402 to expired businesses; no pay UI exists → self-lockout | Billing/pay accessible pre-activation | code + UI (G3 wiring) |
| F12 | **P2** | `api/marketer/*` reads `MarketerAttribution`; `partnership-operational-query` reads `PartnershipAttribution` | Attribution side-tables never populated | Either write them or read canonical `AcquisitionAttribution` | code |
| F13 | **P2** | `AffiliateCommissionNew` (`schema:1485-1515`) | No unique constraint on `(paymentTransactionId, affiliateId)` — dedupe is application-only | DB-level idempotency key on qualifying payment | schema |
| F14 | **P2** | `Subscription` (`schema:638-659`); `subscription.engine.ts:57` | No `businessId` uniqueness/ACTIVE dedupe → concurrent webhooks or re-payment create duplicate subs | One active subscription per business (or explicit multi-sub design) | schema/code + policy |
| F15 | **P3** | `Partnership` rollup counters (`schema:5846+`); `partnership.service.ts` | Counters never written; portal shows stale zeros | Compute or drop | code |
| F16 | **P3** | `webhooks/intouch.ts:415-430`; `PaymentFlow.tsx`; `MarketerAttribution`; `PartnerAgreement`; `AffiliateCommission`; `Invoice` | Dead code/models kept live in build | Classify & quarantine | cleanup |
| F17 | **P3** | `partnership-agreement.service.ts:70-76` | `AGREEMENT_SENT` event emitted while status stays DRAFT | Event/status consistency | code |
| F18 | **P3** | `mtn-momo/callback.ts` | Dead unauthenticated endpoint | Remove or gate | cleanup |
| F19 | **P3** | `SubscriptionStatus.TRIAL` | Never written; trial state lives on `Business.trialEndDate` | Reconcile | docs/schema |

---

## 17. Severity Classification

- **P0 (money/launch-blocking):** F1 (InTouch never accrues commission), F2 (negotiated rates unreachable; canonical agreement ignored), F3 (commissions unlinked from qualifying payment), F4 (refund → no clawback + access retained + non-append-only).
- **P1 (major lifecycle divergence):** F5 (no renewal machinery), F6 (missed-activation gap), F7 (no subscription amount coverage), F8 (partner-facing truth divergence), F9 (dual approval pipelines), F10 (30-day hardcode).
- **P2:** F11–F14.
- **P3:** F15–F19.

---

## 18. Recommended Remediation Order

1. **G2-D.1 — Single commission-write boundary:** create one canonical accrual service invoked from the InTouch subscription-SUCCESS path (and retained for Irembo while parked), keyed on `paymentTransactionId` with DB-level uniqueness. Resolves F1 + F13 + idempotency.
2. **G2-D.2 — Agreement resolution:** commission service resolves rate from `PartnershipAgreement` (canonical, negotiated, amendment-aware); persist `commissionRatePercent` at approval; eliminate 15% hardcodes (or make them a documented policy default). Resolves F2.
3. **G2-D.3 — Payment linkage:** schema change to add `paymentTransactionId`/`subscriptionId` (unique on payment) to `FounderCommission`/`MarketerCommission`/`PartnershipCommission`. Resolves F3.
4. **G2-D.4 — Refund/clawback integration:** refunds produce append-only reversal + commission clawback (or void if unpaid) + subscription access decision. Resolves F4.
5. **G2-D.5 — Activation self-heal + coverage:** retry activation on SUCCESS at verify/status time; define amount-coverage rule for subscription payments (F6, F7); fix 30-day hardcode (F10); dedupe ACTIVE subscriptions (F14).
6. **G2-D.6 — Renewal path:** decide renewal UX (auto-invoice + customer pay vs. auto-charge), wire `renewSubscription` + expiry cron, ensure renewal commissions accrue per payment. Resolves F5.
7. **G2-D.7 — Read-model alignment:** portal/marketer dashboards read canonical commission + `AcquisitionAttribution`; collapse duplicate approval pipeline (F8, F9, F12, F15).
8. **G2-D.8 — Billing unlock + provider posture:** let expired businesses reach pay flow; confirm card/Irembo branch handling under InTouch-only launch (F11).

---

## 19. Explicitly Parked Items

- IremboPay remains parked for launch — do not extend it; the commission remediation must target InTouch. (Its addon paths remain ACTIVE-PARKED, unchanged.)
- PesaPal — enum-only; no action.
- `CommissionInvoice`/marketplace commission invoicing — separate domain, out of G2-D scope.
- `PartnerAgreement` legacy model — deprecate during remediation, don't build on it.
- Customer WhatsApp — separate phase.
- Supplier marketplace, Site Builder activation — parked phases.

---

## 20. G2-D Readiness Verdict

**G2-D READY (remediation scope defined): YES — as an audit.**
**Subscription + commission system LAUNCH-COHERENT: NO.**

The four P0s mean that under the InTouch-only launch strategy, partner commissions do not exist end-to-end, negotiated rates cannot take effect, commissions are not linked to qualifying payments, and refunds leave both money and access state incorrect. The audit scope for remediation is fully defined in §18.

---

*Audit completed without modifying application code, schema, configuration, or production. Verification used `.env.test` disposable database only. Nothing pushed or deployed.*
