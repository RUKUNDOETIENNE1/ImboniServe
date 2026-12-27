# Financial Policy Decisions — LOCKED

**Status:** OWNER-LOCKED — authoritative for all downstream phases.
**Date:** 2026-10-06
**Supersedes for locked items:** `FINANCIAL-POLICY-DECISION-QUEUE.md`,
`FINANCIAL-POLICY-DECISION-PACK.md` (both remain as evidence/trail).
**Governing scope:** G2-C Unified Order Engine, G2-D subscription/commission
remediation, G3 InTouch payment rail, and all later financial work.

---

## Decision summary

| ID | Decision | Locked value |
|---|---|---|
| PD-01 | Digital payment convenience fee placement | **RAIL-ONLY** |
| PD-02 | Tax + currency policy | **CONFIGURABLE WITH RWANDA DEFAULTS** |
| PD-04 | Refund representation | **APPEND-ONLY REVERSAL** |
| PD-05 | Partner commission base + rate source | **EX-VAT base; `PartnershipAgreement` canonical** |
| PD-06 | Commission clawback boundary | **Governed by PD-04 refund/reversal model** |

Not locked here (remain open from the decision queue): PD-03 revenue labeling,
PD-06-queue deposit balance collection UX, PD-07 status-field split, PD-08
add-on bill semantics — the pack's recommendations stand pending owner
confirmation; none block the decisions below.

> Numbering note: this document follows the lock request's numbering, under
> which "PD-06" is the commission-clawback boundary. The earlier queue's PD-06
> (deposit balance UX) is a different, still-open item.

---

## PD-01 — Digital payment convenience fee → RAIL-ONLY

**Decision:** The **DIGITAL PAYMENT CONVENIENCE FEE** (5%) is a customer-facing,
platform-policy fee associated with an **actual supported digital payment rail
being used**. It is applied at the payment rail — **never** embedded in the
canonical basket/`Sale` total.

> **Owner clarification (G2-C kickoff, incorporated):**
> - The fee is named **Digital Payment Convenience Fee** — never "gateway fee."
> - It applies **only when an actual supported digital rail is used**:
>   - Cash → no fee.
>   - Staff/manual payment confirmation → **no fee** merely because a
>     "digital" method was selected.
>   - Actual InTouch digital transaction → 5% (QR→InTouch, WhatsApp→InTouch,
>     future customer-WhatsApp→InTouch).
>   - Failed/non-settled digital transaction → no final fee.
> - InTouch's own processing fee (~3%) is the **provider's cost** — it must
>   come from provider/reconciliation data, not be hardcoded as an
>   ImboniServe pricing rule, and is never added to the order.
>
> **Canonical financial chain:**
> ```
> ORDER AMOUNT
> + DIGITAL PAYMENT CONVENIENCE FEE
> = CUSTOMER PAYMENT AMOUNT
>
> CUSTOMER PAYMENT AMOUNT
> − INTOUCH PROVIDER PROCESSING FEE
> = NET SETTLEMENT
> ```

### Rationale / evidence

- Published customer terms (`src/pages/service-terms.tsx`): digital payments
  incur a **flat 5% Digital Payment Convenience Fee — no minimum or maximum**;
  cash does not. The fee follows the **payment method chosen**, which is only
  certain at payment time.
- **Owner correction (final):** the fee is exactly `amount × 5%` with normal
  integer rounding — no min/max caps. A 118 RWF basket carries ≈6 RWF; a
  200,000 RWF order carries 10,000 RWF. `FEE_CONFIG` minFee/maxFee removed.
- InTouch initiation (`payments/intouch/initiate.ts`) already implements the
  rail model: `orderAmountCents` (pre-fee order amount) vs
  `paymentAmountCents` (fee-inclusive charged gross), and the webhook
  validates `orderAmountCents == Sale.totalAmountCents`.
- The double-application defect (staff MoMo order with embedded fee + InTouch
  rail fee ≈ 10.25%) only exists because `SalesService` folds the fee into the
  total — rail-only eliminates that class of bug structurally.

### Explicit constraints

- The canonical model must distinguish, as separate concepts:
  basket/subtotal · tax · order-priced fees (if any) · payment-rail
  convenience fee · actual payment-provider processing cost.
- The 5% convenience fee ≠ InTouch's ~3% processing cost. Provider cost is
  settlement/reconciliation data, never a customer-facing basket component.
- No double charging: the fee appears exactly once, on the transaction.
- Cash and staff-attested/manual confirmations remain fee-free (the fee is
  triggered by an actual digital rail transaction, not by a declared
  payment-method label).
- Existing estimate fields (`gatewayFeeEstimatedCents`) may persist provider
  estimates, but the authoritative provider fee comes from
  provider/reconciliation data.

### Intentionally NOT decided here

- Whether the fee % or method applicability change (flat 5%, no caps, is the
  locked rule — `FEE_CONFIG` minFee/maxFee removed).
- How the fee is displayed at payment time (G3 UX).

### G2-C implications

- The pricing engine must compute the basket/order amount **independently**
  of the payment-rail amount. `Sale.totalAmountCents` = basket economics only.
- `SalesService`'s fold-in of `calculateConvenienceFee` into the total is
  non-canonical and must not be replicated by the engine.

### Later-phase implications

- G3 charges `paymentAmountCents` and validates `orderAmountCents ==
  totalAmountCents` (existing webhook semantics).
- Refund of a rail fee follows PD-04 (whether convenience fees are refundable
  is a G3/G2-D detail to surface, not assumed here).

---

## PD-02 — Tax + currency policy → CONFIGURABLE, RWANDA DEFAULTS

**Decision:** Tax and currency are **business/configuration-level concepts**,
not global hardcoded assumptions. Rwanda defaults: currency **RWF**, tax name
**VAT**, rate **18%**, pricing mode **INCLUSIVE**. These are defaults — not
universal constants.

### Rationale / evidence

- `Business.currency` (schema default `"RWF"`) and `Business.taxMode` /
  `taxRate` already exist per business.
- `src/lib/utils/country-config.ts` maps countries to currency + tax defaults
  (all configured countries default INCLUSIVE); `signup.ts` applies them.
- Approved prior decision `docs/GPV-D009-Tax-Architecture-Decision.md`:
  RW/UG/TZ consumer prices are VAT-inclusive per local law; owner may override
  in settings.
- `currency-exchange.service.ts` + `bnr-client.service.ts` +
  `bnr-rate-ingestion.service.ts` already implement provider-backed FX with
  rate-source provenance (`source`, `sourceRecordId`, snapshot fields on
  `PaymentTransaction`).

### Explicit constraints

- Do **not** hardcode: `RWF` as the platform currency; `18%` as the global tax
  rate; the word `VAT` as universal tax terminology; Rwanda-specific tax
  behavior as the global pricing model.
- `RWF`/`18%`/`VAT`/`INCLUSIVE` are the **Rwanda defaults** applied at
  business setup — nothing more.
- Currency remains configurable at the business level (`Business.currency`).
- Exchange rates must be **provider-backed, never hardcoded**. BNR is the
  initial Rwanda provider/integration; the architecture stays
  provider-agnostic for other countries/providers.
- Schema-level `@default("RWF")` values are acceptable as Rwanda-first
  defaults; scattered code-level RWF/VAT assumptions are not.

### Intentionally NOT decided here

- FX provider selection for non-Rwanda markets; rate staleness/refresh policy;
  multi-currency UX; any redesign of the exchange-rate system itself.

### G2-C implications

- The Order Engine must read currency/tax from business configuration
  (`Business.currency`, `taxMode`, `taxRate`, and country config), with no
  channel overriding them.
- Pricing output must carry explicit components so downstream rails/reports
  don't re-derive them differently.

### Later-phase implications

- G3 (InTouch) consumes business currency + provider-backed FX — already
  partially implemented via `exchangeRate*` fields on `PaymentTransaction`.
- Multi-country expansion is enabled by the configuration boundary, not
  blocked by Rwanda constants.

---

## PD-04 — Refund representation → APPEND-ONLY REVERSAL

**Decision:** Refunds preserve the original financial history and are
represented as **reversals**, not by rewriting or deleting the original
transaction/sale record.

### Rationale / evidence

- Approved standard `FINANCIAL_DATA_GOVERNANCE.md`: *"PaymentTransaction
  tracks payment execution state, not revenue recognition…
  FinancialLedgerEntry reflects the final revenue impact."* — ledger truth
  requires the refund to be represented as its own event that nets revenue.
- The append-only ledger convention already exists (`PAYMENT_REFUNDED` event
  type; AI-credit ledger documents the same append-only model).
- G2-B confirmed the current status-flip model cannot represent partial
  refunds and leaves ledger revenue overstated — reversal semantics fix both.

### Explicit constraints

- The model must ultimately support: **full refunds, partial refunds, final
  revenue impact, auditability**.
- The original `PAYMENT_SUCCESS` entry and the sale/payment history remain
  preserved; the refund is a distinct reversal event (entry), not an erasure.
- Refunded amounts are excluded from revenue and payouts — through reversal
  netting, not by pretending the payment never happened.

### Intentionally NOT decided here

- Exact storage shape (negative-amount entry vs positive `PAYMENT_REFUNDED`
  entry netted at read time vs a refund record entity) — G2-D implementation
  detail.
- Refund UX, approval workflow, provider refund automation specifics.
- Whether convenience fees are refundable.

### G2-C implications

- Order/lifecycle model must not assume "paid" is irreversible; completion
  state and refund state must coexist truthfully.
- Revenue accessors must be prepared for reversal-aware reads (canonical
  predicate already excludes REFUNDED on the sale side).

### Later-phase implications

- **G2-D** implements the reversal representation + ledger netting across
  `PAYMENT_SUCCESS` aggregation sites, and commission clawback on top of it
  (PD-06 boundary below).

---

## PD-05 — Partner commission → EX-VAT base; `PartnershipAgreement` canonical

**Decision:**
- Commission basis: **EX-VAT** transaction amount.
- Canonical agreement/rate source: **`PartnershipAgreement`** (the
  `Partnership` model — the one onboarding writes and the one with versioning/
  effective-dates).
- **Negotiated commission rates must be respected** — never silently replaced
  by a fallback.
- Commission must be linked to the underlying **qualifying
  payment/subscription event**.

### Rationale / evidence

- All three existing commission creators already compute on
  `transaction.exVatAmountCents` (`payments/irembo/webhook.ts:233` affiliate
  recurring 15%×ex-VAT; `:304` founder; `:325` marketer, with
  `|| amountCents` only as fallback) — ex-VAT is the codebase's demonstrated
  base.
- `founder-partner-onboarding.service.ts` writes `PartnershipAgreement`
  (`commissionRatePercent: 10` default); the commission engine reads the
  orphaned `PartnerAgreement`/`FounderPartner` model → negotiated rates never
  reach the engine (F-04). Choosing `PartnershipAgreement` aligns the engine
  with the model actually populated.
- Commission rows already persist `baseAmountCents`, `ratePercent`,
  `paymentTransactionId` — the linkage fields exist.

### Explicit constraints

- VAT collected for the state and payment-rail fees are **never** part of the
  commission base.
- Fallback rates may exist only as explicit defaults when no agreement applies
  — a negotiated `PartnershipAgreement` rate always wins.
- Commission triggers must be provider-independent (today they exist only in
  the parked IremboPay webhook — F-03).

### Intentionally NOT decided here

- Recurring-window mechanics (12-invoice cap), lock periods (14-day
  `LOCKED`), bonus amounts, and payout scheduling specifics — existing
  behavior stands until G2-D reviews it.
- Which transaction types beyond subscriptions qualify.

### G2-C implications

- Order/payment events must expose enough data for G2-D to attach commission
  to the qualifying transaction (`exVatAmountCents`, `paymentTransactionId`).

### Later-phase implications

- **G2-D** unifies the rate lookup on `PartnershipAgreement`, makes triggers
  provider-independent, and implements clawback per PD-06.

---

## PD-06 — Commission clawback boundary → governed by PD-04

**Decision:** Commission clawback is governed by the **final refund/reversal
model (PD-04)**. No separate clawback policy is invented here.

### Constraints / implications

- A refund represented under PD-04 (reversal) is the trigger surface for
  commission reversal: clawback must net against the same reversal, not a
  bespoke rule.
- Detailed implementation — void vs negative adjustment, LOCKED vs PAID
  commission handling — belongs to **G2-D**.

---

## Implementation Boundaries (locked)

### A. Currency
- Business-level configurable (`Business.currency`).
- Rwanda default: **RWF**.
- No scattered RWF hardcoding in code paths (schema Rwanda-first defaults are
  acceptable; logic must not assume RWF).
- Exchange rates: provider-backed abstraction (`currency-exchange.service.ts`
  provenance model).
- **BNR = initial Rwanda provider** (`bnr-*` services); architecture remains
  provider-agnostic.

### B. Tax
- Business-level configurable (`Business.taxMode`, `taxRate`; country-config
  defaults at signup).
- Rwanda default: **VAT 18% INCLUSIVE**.
- Tax name, rate, and inclusion mode are all configuration — `VAT` is not a
  universal term.

### C. Payment fee
- 5% convenience fee is **rail-only**; no double charging.
- Provider processing cost stays distinct (internal transaction fields).

### D. Refunds
- **Append-only reversal** — history preserved, reversal represented, partial
  refunds representable in the final model.

### E. Partner commissions
- **EX-VAT** base; **`PartnershipAgreement`** is the canonical rate source;
  clawback follows PD-04.

---

## Dependency statement

- **G2-C depends on this decision lock.** G2-C will use these decisions to
  design the canonical financial/pricing/order model.
- **G2-D** will implement subscription and partner commission remediation.
- **G3** will implement the InTouch payment rail against the canonical
  commercial model.

## Scope note

This document locks policy only. No code, schema, pricing, payment, tax,
currency, refund, or commission behavior was changed; no migrations or
deployments were performed.
