# G2-D.2 — InTouch Commission Accrual + Payment Linkage — Implementation Report

**Scope:** Connect successful InTouch subscription payments to the existing commission system via one canonical, idempotent accrual service. Per `G2-D.2-INTOUCH-COMMISSION-AUDIT.md`.
**Date:** 2026-10-07

## 1. Files changed

| File | Change |
|---|---|
| `prisma/schema.prisma` | `FounderCommission` + `MarketerCommission`: `paymentTransactionId` nullable FK + `@@unique([paymentTransactionId, type])`; `AffiliateCommissionNew`: `@@unique([paymentTransactionId, commissionType])`; `PaymentTransaction`: back-relations |
| `prisma/migrations/20261007120000_g2d2_commission_payment_linkage/migration.sql` | **New.** 2 ALTERs (nullable cols), 2 FK constraints (`ON DELETE SET NULL`), 3 unique indexes |
| `src/lib/services/commission-accrual.service.ts` | **New.** `CommissionAccrualService.accrueForPayment(paymentTransactionId)` — canonical trigger |
| `src/lib/services/founder-commission.service.ts` | Destructures `paymentTransactionId` (was silently dropped) and persists it on both commission creates |
| `src/lib/services/marketer-commission.service.ts` | `createSignupBonus`/`createRecurringCommission` take and persist `paymentTransactionId` (param renamed from `invoiceId` — no longer a hidden payment link) |
| `src/pages/api/payments/irembo/webhook.ts` | Mechanical param rename at the two marketer call sites only — parked-provider behavior unchanged |
| `src/pages/api/webhooks/intouch.ts` | Subscription-SUCCESS branch: captures `activatedSubscriptionId`, calls `accrueForPayment` when `subscriptionId || activatedSubscriptionId` resolves; failures logged, never fail the payment path |
| `src/pages/api/subscriptions/verify-payment.ts` | Self-heal edge: same accrual call on the already-SUCCESS early-return (when `subscriptionId` + `INTOUCH`) and after successful activation |
| `tests/integration/commission-accrual.test.ts` | **New.** 15 real-DB tests |

## 2–4. Canonical trigger, schema, migration

**Trigger:** `CommissionAccrualService.accrueForPayment(paymentTransactionId)` — gates: `status === SUCCESS` && `gateway === 'INTOUCH'` && `subscriptionId` resolved && `businessId` present && `exVatAmountCents > 0`. Money follows the activated subscription: no `subscriptionId` → `not_eligible('no_subscription')`.

**Migration:** `20261007120000_g2d2_commission_payment_linkage` — additive only. Applied to disposable rehearsal DB via `psql -f` (verified: 4 ALTERs + 3 indexes). Pre-check found **0 rows** in `AffiliateCommissionNew` — no duplicate-violation risk there; `Founder`/`Marketer` columns are new (no history can conflict). `prisma db push` was not used; production untouched.

## 5. Idempotency invariant

DB-enforced, not application-checked:

- `FounderCommission @@unique([paymentTransactionId, type])` — one RECURRING + one SIGNUP_BONUS per payment
- `MarketerCommission @@unique([paymentTransactionId, type])` — same
- `AffiliateCommissionNew @@unique([paymentTransactionId, commissionType])` — RECURRING + WELCOME_RECRUITER legitimate, duplicates rejected

P2002 handling is **precise**: only a constraint containing `paymentTransactionId` is treated as "already accrued" (`isPaymentLinkageConflict`); any other error logs and marks the family skipped — never fatal to the payment path. NULL `paymentTransactionId` rows (legacy) coexist — Postgres treats NULLs as distinct.

## 6–8. Linkage, base, attribution

- Every new commission row carries the real `paymentTransactionId` FK; `AffiliateCommissionNew` also carries `subscriptionId`.
- Base = `transaction.exVatAmountCents` (fallback `amountCents`) — proven by test: 118,000 RWF payment → founder commission on 100,000 base (12,000 at 12%), not 118,000 and not fee-inclusive (`gatewayFeeEstimatedCents` 3,540 present in fixture, excluded).
- Attribution: `AcquisitionAttribution @unique(businessId)` for founder (`FOUNDER_CODE`→partner ACTIVE) and marketer (`PROFESSIONAL_MARKETER`→marketer ACTIVE + self-referral check); `Business.referredByAffiliateId` for affiliate (+ self-referral + 12-month window + 12-paid cap). No attribution → skipped, payment unaffected.
- Rates via `CommissionRateService` only (D.1) — snapshots on every row.

## 9. Test results

`tests/integration/commission-accrual.test.ts` — **15/15 pass against the real rehearsal DB** (no prisma mocks — real P2002 behavior): all eligibility gates (FAILED/PENDING/CANCELLED/no-subscription/non-InTouch/no-attribution), negotiated-rate correctness (founder 12%, marketer 8%, affiliate 20%→0.20), EX-VAT base, provider-fee exclusion, replay idempotency (sequential + concurrent `Promise.all`), RECURRING+WELCOME_RECRUITER permitted vs duplicate-type P2002, self-referral, tenant isolation (business A → partner A only, business B zero rows).

**Full suite: 134/134 suites, 3030/3030 tests** (+15). `tsc --noEmit` clean in touched files.

## 10. Build

`next build` green — 404/404 pages. First attempt died at standalone tracing (ENOSPC); freed ~1.6GB regenerable caches and completed with `NEXT_BUILD_NO_STANDALONE=1` env — config reverted after, `.next-verify` removed.

## 11. Disposable DB verification

Rehearsal DB `127.0.0.1:5544/imboni_rehearsal` only. Migration applied via psql; idempotency proven by actual P2002 rejections. No production contact.

## 12. Remaining risks / discoveries

- **Latent bug found (parked path, not fixed per scope):** `AffiliateCommissionNew.affiliateId` FKs to **`User`**, not `Affiliate` — the parked Irembo webhook wrote `affiliate.id` (Affiliate PK) + a non-existent `currency` field, so its affiliate commissions have always failed silently (swallowed by try/catch). The new service correctly maps `affiliate.userId`. Parked path left as-is; flag for a later cleanup decision.
- **Irembo welcome-bonus is structurally dead** (`affiliate.referredByAffiliateId` doesn't exist on the model) — not replicated; uniqueness still permits a future `WELCOME_RECRUITER` row.
- Second `accrueForPayment` invocation after failed activation naturally re-accrues once `subscriptionId` lands — desired self-heal; full activation self-heal is D.4.
- Invite qualification (`BusinessInviteService.processPaymentQualification`) still only fires on the parked Irembo path — noted for a later lifecycle-parity decision, not commission scope.

## 13. Explicit D.3–D.7 items untouched

Refunds/clawbacks (D.3); activation self-heal completeness, amount coverage, 30-day hardcode, duplicate-subscription dedupe (D.4); renewals (D.5); dashboard/read-model alignment (D.6); billing unlock (D.7). `PaymentCompletionService` untouched.
