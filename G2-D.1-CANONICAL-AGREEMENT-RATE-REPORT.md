# G2-D.1 — Canonical Partner Agreement + Commission Rate Foundation

**Scope:** Remediate ONLY the agreement/rate-source divergence (audit finding F2). No InTouch commission trigger, no renewals, no refunds/clawbacks, no activation changes.
**Date:** 2026-10-07
**Depends on:** `G2-D-SUBSCRIPTION-PARTNER-AUDIT.md` (F2, F3 partially)

---

## 1. Current model before change

| Commission family | Rate source (before) | Problem |
|---|---|---|
| `FounderCommission` | `PartnerAgreement.terms.commissionRatePercent` — a model with **zero writers** | Always fell back to hardcoded 15%; canonical `PartnershipAgreement` (10% onboarding default, negotiated terms) never consulted |
| `AffiliateCommissionNew` | hardcoded `0.15` in `payments/irembo/webhook.ts` | `Affiliate.commissionRatePercent` (admin-set) ignored |
| `MarketerCommission` | hardcoded `RECURRING_RATE_PERCENT = 15`, `SIGNUP_BONUS_CENTS = 5,000,000` | No configured surface existed; `MarketerCommission` had no `ratePercent` snapshot field |
| `PartnershipCommission` | caller-supplied `ratePercent` via `PartnershipCommissionService.accrue` | Dormant — no production callers (unchanged by design) |

`FounderPartnerService.approvePartner` accepted `commissionRatePercent` and silently discarded it — a negotiated rate could not exist in any persisted form.

## 2. Canonical model after change

New service: **`src/lib/services/commission-rate.service.ts`** (`CommissionRateService`) — single resolution point.

### Founder / partner domain — resolution order

1. **`PartnershipAgreement`** (canonical per locked policy) — latest non-terminal agreement (`ACTIVE | SIGNED | SENT | DRAFT`) on `FounderPartner.partnershipId` → `terms.commissionRatePercent`, `terms.signupBonusCents`. Non-terminal statuses are included because the onboarding workspace drafts negotiated terms before countersignature; `AMENDED`/`EXPIRED`/`TERMINATED` never supply rates.
2. **`PartnerAgreement`** (legacy bridge) — only for `FounderPartner` rows with no linked `Partnership`; now actually written by `approvePartner` when a rate is supplied.
3. **`DEFAULT_FOUNDER_COMMISSION_RATE_PERCENT = 15`** — documented program default, identical to the previous effective value; used only when no agreement exists.

### Affiliate domain

`Affiliate.commissionRatePercent` (percent units, admin-set via `api/admin/affiliates`) → fraction via `resolveAffiliateRateFraction`. Default when unset: 15% (identical to previous hardcode — economics unchanged for unconfigured affiliates).

### Marketer domain

No agreement/rule model exists for marketers (`MarketerCommissionRule` does not exist in schema). Negotiated terms now live on the `ProfessionalMarketer` record itself:

- `commissionRatePercent` (percent units) — recurring rate
- `signupBonusCents` — signup bonus override

Defaults when unconfigured: 15% recurring / 50,000 RWF bonus — identical to previous hardcodes; economics unchanged for unconfigured marketers. Admin registration (`api/marketer/register.ts` → `ProfessionalMarketerService.createMarketer`) accepts both fields (validated: rate `0 < x ≤ 100`, bonus non-negative int).

## 3. Commission families inspected

| Family | Launch status | Rate source now |
|---|---|---|
| `FounderCommission` | Active (Irembo webhook only) | `CommissionRateService.resolveFounderTerms` → canonical agreement chain |
| `MarketerCommission` | Active (Irembo webhook only) | `resolveMarketerTerms` → `ProfessionalMarketer` negotiated fields |
| `AffiliateCommissionNew` | Active (Irembo webhook only) | `resolveAffiliateRateFraction` → `Affiliate.commissionRatePercent` |
| `PartnershipCommission` | Dormant (no accrual callers) | Unchanged — caller-supplied; will use the resolver when wired in a later stage |
| `AffiliateCommission` (legacy), `CommissionInvoice`, `PartnerAgreement` reads | Dead/dormant | Not deleted; legacy read retained only as documented bridge |

## 4. Rate-source changes (files)

| File | Change |
|---|---|
| `src/lib/services/commission-rate.service.ts` | **New.** Single canonical resolution point + documented defaults |
| `src/lib/services/founder-commission.service.ts` | Reads resolved terms (rate + signup bonus) instead of never-written `PartnerAgreement`; removed local `DEFAULT_COMMISSION_RATE` constant |
| `src/lib/services/founder-partner.service.ts` | `approvePartner` now persists `commissionRatePercent`: updates latest non-terminal `PartnershipAgreement` terms (merge, not overwrite) or creates one when a `Partnership` is linked; otherwise upserts legacy `PartnerAgreement` ACTIVE v1.0 |
| `src/pages/api/payments/irembo/webhook.ts` | Affiliate commission uses `resolveAffiliateRateFraction(affiliate)` instead of hardcoded `0.15` |
| `src/lib/services/marketer-commission.service.ts` | Recurring rate + signup bonus resolved from `ProfessionalMarketer` negotiated fields; hardcoded constants removed; `ratePercent` snapshot written on both commission types |
| `src/lib/services/professional-marketer.service.ts` | `createMarketer` accepts/persists negotiated terms |
| `src/pages/api/marketer/register.ts` | Optional `commissionRatePercent`, `signupBonusCents` in schema (admin-only endpoint) |

## 5. Hardcoded/default behavior removed

- `irembo/webhook.ts` `commissionRate = 0.15` → configured affiliate rate (fallback preserves the same 15% when unconfigured).
- `marketer-commission.service.ts` `RECURRING_RATE_PERCENT = 15`, `SIGNUP_BONUS_CENTS` → negotiated marketer fields (same defaults when unconfigured).
- `founder-commission.service.ts` `DEFAULT_COMMISSION_RATE = 15` → moved to `CommissionRateService` as documented program default, now *behind* two agreement sources instead of in front of them.
- Retained defaults are documented in `commission-rate.service.ts` and preserve existing economics — no new default was invented.

## 6. Historical-rate handling

- `FounderCommission.ratePercent` (existing field) — snapshot written on create; unchanged.
- `AffiliateCommissionNew.commissionRate` — snapshot written on create; unchanged.
- `MarketerCommission.ratePercent Float?` — **new field** (this family genuinely could not preserve the effective rate; description text previously carried it). New schema addition was required here — it is the only schema change.
- Amending an agreement creates a new `PartnershipAgreement` version; historical commission rows keep their stored snapshot → historical economics explainable.

## 7. Schema changes

`prisma/migrations/20261007000000_g2d1_marketer_commission_terms/migration.sql` — additive, nullable only:

```sql
ALTER TABLE "ProfessionalMarketer" ADD "commissionRatePercent" DOUBLE PRECISION, ADD "signupBonusCents" INTEGER;
ALTER TABLE "MarketerCommission" ADD "ratePercent" DOUBLE PRECISION;
```

Applied to the disposable rehearsal DB (`127.0.0.1:5544/imboni_rehearsal`) via `psql` — **2 ALTERs, no drops**. Full `db push` was deliberately NOT used: the rehearsal DB diverges from the working schema in unrelated areas (pending user schema changes), and push requested a destructive drop of `FinancialLedgerEntry`. Production was never contacted.

## 8. Tests

New suite: `tests/unit/commissions/canonical-rate-resolution.test.ts` — **14 tests**:

- A/B: negotiated PartnershipAgreement rates 12% and 18% produce exact amounts (`ratePercent` + `amountCents` asserted on the created row).
- C: rate is snapshotted onto the commission (`ratePercent` in `create` payload) — later agreement edits cannot rewrite it.
- D: default (15%) applies only when no agreement of any kind exists; canonical source is consulted first (`partnerAgreement.findUnique` not called when a `PartnershipAgreement` supplies the rate).
- E: `approvePartner` persists negotiated rate → `PartnershipAgreement` terms merge (or legacy `PartnerAgreement` upsert when no `Partnership` link).
- F: resolution queries scoped strictly to the partner's own `partnershipId`/`partnerId`; terminal agreements excluded.
- Marketer: negotiated 8% → exact 8%; default 15%; negotiated bonus.
- Affiliate: configured 20 → 0.20; unset → 0.15.

**Full suite: 133/133 suites, 3015/3015 tests pass** (was 132/3001 before this stage).

## 9. Build

`next build` green — 404/404 static pages generated (built to temporary `.next-verify` to avoid the dev-server `.next` race; config reverted, directory removed).

## 10. Safety verification

- No production DB contact. Only the disposable rehearsal DB was touched, with additive ALTERs.
- No changes to `Sale.totalAmountCents`, convenience fee, order pricing, tax, `PaymentCompletionService`, subscription activation, attribution semantics, or the G2-C order engine.
- `AcquisitionAttribution` untouched; no cross-business/cross-partner reads introduced (resolution is keyed only by the partner's own links).
- Legacy models/services preserved (`PartnerAgreement` still exists and is now actually writable as the bridge; dormant `PartnershipCommission` accrual left dormant).
- User's uncommitted files (BusinessProfile experience fields, locales, DashboardLayout, etc.) left unstaged.

## 11. Remaining G2-D work

Per the audit remediation order — **not done here**:

- **G2-D.2:** canonical accrual service on the InTouch subscription-SUCCESS path; `paymentTransactionId` linkage + DB-level uniqueness on commission rows (F1, F3, F13 — needs schema).
- **G2-D.3:** refund/clawback integration + append-only reversal (F4).
- **G2-D.4:** activation self-heal, amount coverage, 30-day hardcode, duplicate-subscription dedupe (F6, F7, F10, F14).
- **G2-D.5:** renewal path (F5).
- **G2-D.6:** read-model alignment for portal/marketer dashboards; single approval pipeline (F8, F9, F12, F15).
- **G2-D.7:** billing unlock + card/Irembo branch posture (F11).

---

*Verdict: the commission rate foundation is coherent — negotiated rates are persistable, resolvable, applied, and snapshotted. G2-D is NOT complete; this is stage 1.*
