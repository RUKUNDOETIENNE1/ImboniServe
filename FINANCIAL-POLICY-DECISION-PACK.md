# Financial Policy Decision Pack — G2-B.1

> **STATUS UPDATE — superseded for locked items.** The product owner has locked
> PD-01, PD-02, PD-04, PD-05, and the commission-clawback boundary.
> **Authoritative document: `FINANCIAL-POLICY-DECISIONS-LOCKED.md`.**
> This pack remains as the evidence trail; where it and the locked document
> differ, the locked document wins. Still-open items: PD-03 (labeling),
> decision-queue PD-06 (deposit balance UX), PD-07, PD-08.

**For:** Product owner decision
**Prepared from:** `CANONICAL-FINANCIAL-MODEL.md`, `FINANCIAL-POLICY-DECISION-QUEUE.md`,
`G2-B-FINANCIAL-RECONCILIATION-REPORT.md`, plus cited code and prior decision docs.
**Scope:** documentation only. No code was changed.

> Reading guide: every option below is grounded in existing repository behavior
> or a prior approved decision doc. Nothing here is an invented preference.
> Options are stated neutrally; the owner chooses.

---

## 1. Executive Summary

G2-B established one canonical financial model and fixed six unambiguous
defects. Eight policy questions remain that only the product owner can settle.
Four are **load-bearing** — G2-C (Order Engine) or G3 (InTouch checkout)
cannot be implemented truthfully without them:

| ID | Question | Blocks | Existing evidence |
|---|---|---|---|
| **PD-01** | Where does the customer-facing digital fee live — in the order total or on the payment rail? | G3, G2-C | Both exist today; ToS already publishes the fee |
| **PD-02** | Are customer-facing prices VAT-inclusive or VAT-exclusive? | G2-C, G3 | Prior decision doc GPV-D009 already decided: **INCLUSIVE** for RW/UG/TZ, configurable per business |
| **PD-04** | How is a refund represented in financial history? | G2-D | Approved governance standard requires the ledger to "reflect the final revenue impact" — which refunds currently break |
| **PD-05** | What is the commission base and which agreement model is authoritative? | G2-D | All three commission creators already use **ex-VAT**; the rate-source model mismatch is a confirmed bug |

The remaining four (PD-03, PD-06, PD-07, PD-08) are smaller and summarized in §4.

---

## 2. Decisions Required Before G2-C

The Order Engine hardcodes whatever answers it is given. Implementing it
before these answers exist would bake in an accidental policy:

- **PD-02 (VAT)** — the engine's pricing math depends on it.
- **PD-01 (fee placement)** — the engine's output shape depends on it.
- **PD-08 (add-on bill semantics)** — the engine's order-mutation model.
- **PD-07 (status-field split)** — schema design input.

G3 additionally needs PD-01 + PD-02 + PD-06. G2-D needs PD-04 + PD-05.

---

## 3. Load-Bearing Decisions

---

### PD-01 — Customer-facing digital payment fee: where is it applied? 🔒 LOCKED: Option B — see FINANCIAL-POLICY-DECISIONS-LOCKED.md

**1. Decision ID:** PD-01

**2. Exact policy question:** The platform has a published 5% digital payment
convenience fee. Should it be (A) priced into `Sale.totalAmountCents` at order
creation, or (B) added at the payment rail when the customer pays — never both?

**3. Current implementation:**
- `src/lib/pricing/fee-config.ts`: `digitalPayment` — 5%, min RWF 100, max
  RWF 3,500, applies to `WEB`/`MTN_MOBILE_MONEY`/`AIRTEL_MONEY`, excludes
  `CASH`/`BANK_TRANSFER`, excludes tips, "VAT-inclusive presentation".
- `src/lib/services/sales.service.ts`: folds the fee **into**
  `Sale.totalAmountCents` for staff-entered digital orders (option A).
- `src/lib/services/qr-order.service.ts`: platform fee hardcoded to 0 — QR
  orders never get the convenience fee at order time.
- `src/pages/api/payments/intouch/initiate.ts`: adds a **second** 5% "payment
  fee" at charge time; records `orderAmountCents` (pre-fee) +
  `paymentAmountCents` (fee-inclusive gross) — option B.
- Net effect today: a staff MoMo order paid via InTouch is surcharged twice
  (~10.25%); a QR MoMo order pays the rail fee only; a QR order paid cash pays
  no fee; a staff CASH order pays no fee.

**4. Existing product evidence:**
- `src/pages/service-terms.tsx` (published ToS): *"Digital payments incur a
  5% convenience fee (min RWF 100, max RWF 3,500). Cash transactions do not
  incur convenience fees."*
- `src/locales/en.json` FAQ: *"The 5% convenience fee shown to you is
  VAT-inclusive."*
- `src/components/checkout/FeeDisplay.tsx`: customer-facing fee breakdown at
  checkout (subtotal → fee → total) with bilingual copy.
- `getFeeDescription()`: *"Paying by card or mobile money includes a 5% digital
  payment convenience fee (VAT included). Pay with cash to avoid this fee."*

**What the fee IS, per repository evidence:** a **customer-facing surcharge
for choosing a digital payment method** — platform policy published in ToS,
VAT-inclusive, capped. It is not a business-side fee and not an internal
provider cost (the 3% InTouch gateway cost is a separate transaction field).
It is a combination of (A) customer pricing and (B) payment-method
pass-through: the platform monetizes digital collection while keeping cash
fee-free.

**5. Why it matters:** customers currently pay different totals for the same
basket depending on channel, and can be double-charged. ToS says the fee
follows the *payment method* — which is only certain at payment time.

**6. Option A — fee inside `Sale.totalAmountCents` at order creation:**
the order total includes the fee when a digital method is chosen at creation.
- Financial consequence: bill total = payment amount; simple per-sale truth;
  but if the customer pays cash instead, the embedded fee must be removed
  (re-pricing) or the customer overpays.
- Customer-facing: sees the fee on the bill itself.
- Business consequence: "order total" includes fee revenue not attributable to
  menu items; refunds of the order also return the fee.
- Reporting consequence: revenue includes customer-facing fee income inside
  `totalAmountCents` — needs decomposition fields to report separately.
- Payment consequence: `paymentAmountCents == totalAmountCents`; the InTouch
  webhook's `orderAmountCents` check works unchanged.
- Commission consequence: fee revenue inside the sale total could leak into
  any total-based commission base (PD-05 base choice mitigates).

**7. Option B — fee at the payment rail only (recommended):**
`Sale.totalAmountCents` = basket total (menu + VAT) identical across all
channels and payment methods; the rail adds the 5% at charge time, recorded
as `paymentAmountCents` (gross) with `orderAmountCents` = order total.
- Financial consequence: the order/bill is pure basket economics; the fee is
  a payment-layer attribute on `PaymentTransaction`; no double charge because
  `SalesService` stops embedding it (G2-C change).
- Customer-facing: sees the fee at payment ("card/MoMo adds 5%") — matches
  ToS wording exactly.
- Business consequence: the bill shows basket truth; fee income isolated on
  transactions; a cash-paying customer never carries a digital fee.
- Reporting consequence: order revenue = `totalAmountCents`; fee revenue =
  `paymentAmountCents − orderAmountCents` — clean separation, no schema change.
- Payment consequence: matches InTouch initiate's existing
  `orderAmountCents`/`paymentAmountCents` split and the webhook amount check.
- Commission consequence: commission base is unaffected by payment method
  (ex-VAT order base).

**8. Option C:** none supported — the repository does not establish a third
model (e.g. business-absorbed fee).

**9–14.** Consequences listed per option above.

**15. Recommended option: B.**
**16. Why:** (i) ToS ties the fee to the payment *method*, and B applies it
only when a digital method is actually used — cash fallback is free
automatically; (ii) the InTouch rail already implements B's field semantics
(`orderAmountCents`/`paymentAmountCents`) and its webhook validates against
them; (iii) B makes `Sale.totalAmountCents` truly channel- and method-
independent — the G2-B core invariant; (iv) B eliminates the double-charge by
removing the fee from `SalesService`. Under B the convenience fee becomes a
payment-layer charge uniformly — which is what the published ToS describes.

**17. Code depending on this decision:** `sales.service.ts` (remove fee fold-in),
`fee-calculator.ts`/`FeeDisplay.tsx` (re-point at payment-time display),
`payments/intouch/initiate.ts` (fee % + caps consistency with `FEE_CONFIG`),
`whatsapp-order.service.ts` (G2-C), Order Engine pricing output shape.

**18. Gate dependency:** **G3** (InTouch charge amounts) and **G2-C** (engine
output contract).

---

### PD-02 — VAT inclusivity of customer-facing prices 🔒 LOCKED: Option C (configurable; RW = RWF / VAT 18% / INCLUSIVE) — see FINANCIAL-POLICY-DECISIONS-LOCKED.md

**1. Decision ID:** PD-02

**2. Exact policy question:** Should menu/item prices presented to customers
be (A) VAT-inclusive, (B) VAT-exclusive, or (C) configurable per hospitality
business with a country default?

**3. Current implementation:**
- `Business.taxMode: INCLUSIVE | EXCLUSIVE` (schema default `EXCLUSIVE`),
  `Business.taxRate` (default 18%).
- `src/lib/utils/country-config.ts`: RW, UG, TZ, KE — and in fact every
  configured country — default `INCLUSIVE`.
- `signup.ts` applies `getCountryDefaults(country)` → `taxMode`+`taxRate`.
- `qr-order.service.ts` implements both modes correctly.
- `sales.service.ts` and `whatsapp-order.service.ts` ignore tax entirely.
- `intouch/initiate.ts` extracts VAT from the fee-inclusive payment gross.

**4. Existing product evidence — this decision was already made:**
`docs/GPV-D009-Tax-Architecture-Decision.md` (status: *DECISION MADE*):
*Rwanda, Uganda, and Tanzania all have inclusive VAT for consumer-facing
prices — confirmed by RRA. New signups default to INCLUSIVE.* It deliberately
did not force-migrate existing businesses (owner may switch in settings).
Customer copy also confirms EBM-style receipts show a VAT breakdown —
compatible with inclusive pricing (VAT carved out at receipt time).

**5. Why it matters:** an 18% swing on the same basket between a business
configured INCLUSIVE vs EXCLUSIVE; wrong setting → wrong VAT remittance in the
ledger; staff channels ignoring `taxMode` entirely is the deeper defect.

**6. Option A — VAT-inclusive prices (fixed):** menu price = customer price;
VAT carved out. Financial: `totalAmountCents` = menu sum; VAT = total ×
rate/(100+rate). Matches Rwandan consumer convention and GPV-D009.
**7. Option B — VAT-exclusive prices (fixed):** menu price + 18% added at
bill. Financial: total = subtotal×1.18. Common in B2B/US; contradicts RW
consumer convention and GPV-D009.
**8. Option C — per-business configurable with country default (recommended):
**keep `taxMode` on Business, default INCLUSIVE for RW signups, owner may
change in settings. Already implemented end-to-end for signup + QR.

**9–14.** Consequences:
- Financial: A/C fix customer price = menu price; B adds VAT on top.
- Customer-facing: A/C show "what you see is what you pay"; B adds a tax line
  at checkout.
- Business consequence: owner controls their own pricing convention (C);
  misconfiguration risk documented in GPV-D009 (business confirms at setup).
- Reporting consequence: identical either way once `taxMode` is honored —
  VAT lines exist on transactions/receipts regardless.
- Payment consequence: none — VAT does not change what is charged, only how
  it is decomposed. InTouch's VAT extraction must use the basket VAT, not
  recompute on the fee gross (G2-C alignment).
- Commission consequence: ex-VAT base needs correct `exVatAmountCents` —
  depends on honoring `taxMode` on every channel (ties to PD-05).

**15. Recommended option: C** (per-business, RW default INCLUSIVE).
**16. Why:** it is already the implemented + documented architecture
(GPV-D009 is an approved decision; country-config applies it at signup;
settings allow override). The only residual work is making every channel
*honor* the configured mode — that's G2-C execution, not a new policy. Option
A would hardcode one convention; option B contradicts the approved decision.

**17. Code depending on this decision:** `qr-order.service.ts`,
`sales.service.ts`, `whatsapp-order.service.ts`, `add-items.ts`,
`intouch/initiate.ts` VAT extraction, Z-report/close-day VAT display, Order
Engine tax stage.

**18. Gate dependency:** **G2-C** and **G3**.

---

### PD-04 — Refund representation in financial history 🔒 LOCKED: Option B (append-only reversal) — see FINANCIAL-POLICY-DECISIONS-LOCKED.md

**1. Decision ID:** PD-04

**2. Exact policy question:** How should financial history represent the
original sale *and* the subsequent refund? (A) status flip on the existing
rows (current), or (B) append-only reversal entries preserving the original
record?

**3. Current implementation:**
- `payments/refunds.ts`: `PaymentTransaction.status=REFUNDED`,
  `Sale.paymentStatus=REFUNDED`, `isPaid=false` (G2-B fix); a
  `PAYMENT_REFUNDED` ledger event is emitted via `logBillingEvent` — with a
  **positive** `amountCents` equal to the original amount.
- The original `PAYMENT_SUCCESS` ledger entry is untouched.
- Revenue: sale-side aggregates exclude REFUNDED via the canonical predicate
  (fixed in G2-B). Ledger-side exec revenue sums `PAYMENT_SUCCESS` only and
  never nets `PAYMENT_REFUNDED` — refunded amounts remain in exec revenue.
- `refundAmountCents` (partial) is accepted by the API but flips the entire
  transaction to REFUNDED — a partial refund currently misrepresents as a full
  reversal.

**4. Existing product evidence:** `FINANCIAL_DATA_GOVERNANCE.md`
(**approved standard, v1.0**): *"PaymentTransaction tracks payment execution
state, not revenue recognition. A payment may succeed but later be refunded,
disputed, or reversed. **FinancialLedgerEntry reflects the final revenue
impact.**"* — i.e., the approved model already requires the ledger to net
refunds; the current implementation does not satisfy it. The AI-credit ledger
doc also establishes an append-only precedent (`REFUND` as a positive-typed
event in an immutable ledger).

**5. Why it matters:** under the approved standard, exec revenue
(MRR/GMV/revenue-by-*) is overstated after refunds; partial refunds cannot be
represented truthfully at all today; Z-report "outstanding refund liability"
queries depend on `paymentStatus=REFUNDED` rows.

**6. Option A — status flip (current, extended):** keep `paymentStatus=
REFUNDED` reversal; additionally emit the existing `PAYMENT_REFUNDED` ledger
entry and have ledger-revenue queries net it (Σ SUCCESS − Σ REFUNDED per
scope). History exists as two ledger events; the Sale row loses its paid
state.
- Financial: simple; correct after netting is added (G2-D work, ~16 query
  sites or a shared helper).
- Consequence: cannot represent *partial* refunds — the row can only be fully
  REFUNDED. Historical "was once paid" is recoverable only via ledger events.

**7. Option B — append-only reversal (recommended):** original sale/txn keep
terminal history (`paymentStatus` records REFUNDED as a *separate* payment
state, not overwriting whether payment once succeeded — or equivalently a
dedicated `refundedAt`/refund record); ledger carries `PAYMENT_REFUNDED`
entries that queries net. Partial refunds = refund entries for the partial
amount.
- Financial: full audit fidelity; supports partial refunds; ledger
  "final revenue impact" holds by construction.
- Consequence: requires netting in revenue queries (same work as A) plus a
  refund representation richer than a single status flip.

**8. Option C — negative-amount ledger entries:** refund writes a
`PAYMENT_REFUNDED` entry with negative `amountCents`. Equivalent netting
power to A/B but changes ledger write semantics; supported by the schema
(`amountCents` is a signed Int) though no current writer produces negatives.
Offered as a variant within B.

**9–14.** Consequences:
- Financial: A loses partial-refund fidelity; B/C preserve it.
- Customer-facing: none visible; refund UX unchanged.
- Business consequence: honest Z-report liabilities either way; B enables
  true partial refunds later.
- Reporting consequence: sale-side revenue already excludes refunds; ledger
  revenue needs netting under all options (the difference is *how*).
- Payment consequence: none — provider refund call is identical.
- Commission consequence: B/negative-entry styles make commission clawback
  trivially computable (PD-05 linkage).

**15. Recommended option: B** (append-only reversal semantics; whether the
reversal entry is stored negative (C) or positive-and-netted is an
implementation detail inside B).
**16. Why:** the approved governance standard demands the ledger reflect
final revenue impact — a positive REFUNDED entry that no query subtracts
violates it today. B additionally is the only option that can truthfully
represent partial refunds, which the API surface already pretends to accept.

**17. Code depending on this decision:** `payments/refunds.ts`,
`billing-ledger.service.ts` (entry semantics), ~16 `PAYMENT_SUCCESS`
aggregation sites (netting or helper), close-day liabilities,
commission clawback (G2-D).

**18. Gate dependency:** **G2-D**.

---

### PD-05 — Partner commission base and rate source 🔒 LOCKED: Option A (ex-VAT; PartnershipAgreement canonical) — see FINANCIAL-POLICY-DECISIONS-LOCKED.md

**1. Decision ID:** PD-05

**2. Exact policy question:** On what amount is partner/affiliate/marketer
commission calculated (gross customer total, ex-VAT value, or subtotal), which
agreement model is the authoritative rate source, and how do
refunds/cancellations affect commission?

**3. Current implementation (confirmed in code):**
- All three commission creators in the parked Irembo webhook use the **ex-VAT
  base**: `baseAmountCents = transaction.exVatAmountCents`
  (affiliate, `irembo/webhook.ts:233`) and `exVatAmountCents || amountCents`
  fallback (founder `:304`, marketer `:325`).
- Affiliate recurring: hardcoded 15% × ex-VAT, 12-invoice cap, 14-day lock,
  `LOCKED` status, linked to `paymentTransactionId`.
- `founder-commission.service.ts` reads `PartnerAgreement` (FounderPartner
  model, 15% fallback); onboarding writes `PartnershipAgreement` (Partnership
  model, 10% default) — **the written rate is never read** (F-04).
- Commission creation exists only in the Irembo webhook — InTouch creates none
  (F-03).
- No clawback logic exists for refunds/cancellations.

**4. Existing product evidence:** the codebase's demonstrated commission base
is **ex-VAT** consistently across all three engines; the two parallel
agreement models are an acknowledged inconsistency (PartnershipAgreement is
the richer model — amendment chain, effective/expires dates, status
lifecycle).

**5. Why it matters:** commission is a contractual money promise; a wrong base
(including VAT collected for the state, or including payment fees) overpays
partners; the rate bug means every current row is calculated at a rate never
negotiated.

**6. Option A — ex-VAT transaction base (recommended):**
`commission = rate% × exVatAmountCents`. Financial: partners earn on real
net-of-tax value. Consistent with all existing code.
**7. Option B — gross (`amountCents`):** includes VAT — partners earn on tax
the business must remit; overpays ~15% more than A at 18% VAT. No code
supports this as intended (the `|| amountCents` is only a fallback).
**8. Option C — subtotal-only base:** for sale-type commissions, exclude both
VAT and fees. For subscription commissions (today's only trigger) subtotal
and ex-VAT coincide — no distinct third model is exercised in the repo; listed
for completeness, not separately recommended.

Treatment of adjustments (applies under any base):
- **Order-priced fees:** excluded if base = ex-VAT basket amount (option A/C);
  included under B.
- **Payment fees (rail surcharge):** excluded under all options — they live on
  `paymentAmountCents`, not `orderAmountCents`/ex-VAT.
- **Discounts:** none exist today; if introduced, base should be post-discount.
- **Refunds:** no mechanism today — requires PD-04; recommend clawback/void
  of commissions on REFUNDED transactions (especially those still `LOCKED` —
  the 14-day lock exists precisely for this).
- **Cancellations:** unpaid/cancelled never produce a successful txn — no
  commission. Already safe.
- **Partial payments:** deposit txns have ex-VAT proportional to the deposit;
  commission should trigger only on the qualifying transaction type
  (subscription/marketplace), not per hospitality deposit — G2-D defines
  trigger enumeration.

**9–14.** Consequences:
- Financial: A is the lowest defensible base; B overpays by the VAT portion.
- Customer-facing: none.
- Business consequence: partner statements match collected, non-tax revenue.
- Reporting consequence: `baseAmountCents` is already persisted on commission
  rows — transparency exists; it must equal the agreed definition.
- Payment consequence: requires `exVatAmountCents` correctly populated on the
  triggering transaction (depends on PD-02 being honored everywhere).
- Commission consequence: rate must come from ONE agreement model —
  recommended `PartnershipAgreement` (it supports versioning/effective dates;
  onboarding already writes it).

**15. Recommended option: A** — ex-VAT base (already what all three engines
compute), with `PartnershipAgreement` as the single rate source and a
clawback rule on refunds (void unpaid/LOCKED commissions; schedule negative
adjustment for paid ones).
**16. Why:** it is the base every existing commission row already claims to
use; it excludes tax held in trust for the state and excludes payment fees —
  partners earn on the platform's actual monetized value.

**17. Code depending on this decision:** `founder-commission.service.ts`,
`affiliate.service.ts`, `marketer-commission.service.ts`,
`partnership-commission.service.ts`, `irembo/webhook.ts` commission block
(to be generalized off-provider), `PartnershipAgreement` reads,
commission-linkage to `paymentTransactionId`, refund→commission clawback.

**18. Gate dependency:** **G2-D**.

---

## 4. Remaining Policy Decisions

### PD-03 — Revenue labeling: gross vs net
- **Question:** label customer-facing "revenue" as gross sales or net receipts?
- **Repo-supported choices:** gross (all Sale aggregates, current dashboards) |
  net (`netToBusinessCents` exists per-transaction).
- **Recommendation:** gross labeled "Sales"; payout shown separately —
  requires only naming, no calculation change.
- **Owner judgment needed:** cosmetic/labeling only. Low stakes for G2-C.

### PD-06 — Deposit balance collection
- **Question:** how is the remainder of a `requireDepositRemote` order
  collected — cash at pickup (staff confirms) or a second digital payment link?
- **Repo-supported choices:** staff-attested balance (manual-confirmation —
  works today post-G2-B) | digital balance link (no UI exists).
- **Recommendation:** staff-attested for launch; balance link is a G3/G5
  candidate if owner wants it.
- **Owner judgment needed:** yes — operational UX choice.

### PD-07 — `Sale.status` split (financial vs operational terminal)
- **Question:** keep `status='COMPLETED'` as the shared terminal (financial
  truth, per `orders/[id]/status.ts` invariant) or split into
  `operationalStatus` + `financialStatus`?
- **Repo-supported choices:** keep overload (current, enforced invariant) |
  split (schema migration).
- **Recommendation:** keep for launch; revisit during G2-C schema design —
  an architecture decision more than a product one.
- **Owner judgment needed:** delegate to G2-C architecture review.

### PD-08 — Add-on orders: separate sale vs merged bill
- **Question:** `orders/[id]/add-items.ts` creates a second PENDING Sale.
  Keep separate sales, or merge lines into the parent order?
- **Repo-supported choices:** separate sales presented as one bill
  (`DiningSessionSlipService` already aggregates session bills for
  Tap & Leave) | line-merge into parent.
- **Recommendation:** separate sales at the data layer, one bill at the
  session/slip layer — the slip already proves this pattern works.
- **Owner judgment needed:** confirm "one check per table" presentation
  expectation.

---

## 5. Recommended Launch Financial Model

If the owner accepts the recommendations above, the launch model is:

- **Menu price = customer price**; VAT carved out per business `taxMode`
  (RW default INCLUSIVE, owner-configurable) — identical on every channel.
- **`Sale.totalAmountCents` = basket total (menu + VAT)** — never contains a
  payment-method fee.
- **Digital payment fee = 5% rail surcharge** (min RWF 100, max RWF 3,500,
  VAT-inclusive per ToS), charged once at the payment layer;
  `paymentAmountCents` = charged gross, `orderAmountCents` = order total.
  Cash stays fee-free automatically.
- **Revenue = completed-payment gross sales** (`COMPLETED`/`PAID`); refunds
  leave revenue and payouts immediately.
- **Refund = preserved history + reversal event**; ledger revenue nets
  PAYMENT_REFUNDED; partial refunds deferred until representation exists.
- **Deposit = partial coverage**; balance settled by staff confirmation
  (launch) with a digital balance-link option later.
- **Commission = rate from `PartnershipAgreement` × ex-VAT transaction base**,
  triggered on qualifying platform transactions (any provider), clawed back on
  refund.

---

## 6. Decisions That G2-C Depends On

- **PD-02** — engine tax math.
- **PD-01** — engine output shape (whether fees are an output component).
- **PD-08** — order-mutation semantics.
- **PD-07** — schema design input (advisory).

## 7. Decisions That G2-D Depends On

- **PD-05** — commission base + rate source + clawback.
- **PD-04** — refund representation (drives ledger netting + clawback).

## 8. Decisions That G3 Depends On

- **PD-01** — what InTouch charges (`paymentAmountCents`) vs what the order is
  (`orderAmountCents`).
- **PD-02** — customer-facing totals shown before payment.
- **PD-06** — whether a balance-payment link exists (optional).

---

## 9. Owner Decision Checklist

Answer each by ticking one option. Nothing is pre-approved.

**PD-01 — Fee placement** *(blocks G3, G2-C)*
- [ ] A — Fee inside `Sale.totalAmountCents` at order creation
- [ ] B — Fee at the payment rail (`paymentAmountCents`), order total stays
  basket-only ← *recommended*

**PD-02 — VAT inclusivity** *(blocks G2-C, G3)*
- [ ] A — All prices VAT-inclusive (fixed)
- [ ] B — All prices VAT-exclusive (fixed)
- [ ] C — Per-business configurable, country default INCLUSIVE for RW ← *recommended; already decided in GPV-D009*

**PD-04 — Refund representation** *(blocks G2-D)*
- [ ] A — Status flip + ledger refund event (current shape, netting added)
- [ ] B — Append-only reversal preserving full history (enables partial
  refunds later) ← *recommended*
- [ ] C — Within B: negative-amount reversal entries (implementation variant)

**PD-05 — Commission base & rate source** *(blocks G2-D)*
- [ ] A — ex-VAT base; rate from `PartnershipAgreement`; clawback on refund ← *recommended*
- [ ] B — gross-amount base
- [ ] C — subtotal-only base (no distinct implementation exists today)

**PD-03 — Revenue labeling**
- [ ] Gross labeled "Sales", payout shown separately ← *recommended*
- [ ] Net-of-fees as headline revenue

**PD-06 — Deposit balance collection**
- [ ] Staff-attested balance at pickup (launch) ← *recommended*
- [ ] Digital balance-payment link (schedule for G3/G5)
- [ ] Both

**PD-07 — `Sale.status` semantics**
- [ ] Keep shared terminal state (current invariant) ← *recommended*
- [ ] Split operational/financial status fields (defer to G2-C design)

**PD-08 — Add-on bill semantics**
- [ ] Separate sales, one bill at session/slip layer ← *recommended*
- [ ] Merge add-on lines into parent sale

---

**Final status: READY FOR OWNER DECISIONS**
