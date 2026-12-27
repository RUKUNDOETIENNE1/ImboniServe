# Financial Policy Decision Queue — G2-B

Each item below is a financial/business policy the repository does **not**
unambiguously establish. G2-B deliberately did not invent answers.

For every decision: **Question · Current behavior · Competing interpretations ·
Impact · Recommended default · Decision required · Blocking gate.**

---

## PD-01 — Customer-facing digital payment fee: once, where?

- **Question:** Should the customer-facing digital payment surcharge be priced
  into the order total at order-creation time, or added at the payment rail
  at initiation time?
- **Current behavior:** BOTH exist. `SalesService` adds a 5% convenience fee
  (min RWF 100 / max RWF 3,500) into `Sale.totalAmountCents` for WEB/MTN/AIRTEL
  staff orders. `intouch/initiate.ts` adds a separate 5% "payment fee" at
  charge time. A staff MoMo order paid via InTouch is surcharged twice.
- **Competing interpretations:**
  (a) Fee is an order-level commercial surcharge → belongs in `totalAmountCents`,
      shown on the bill, identical across channels.
  (b) Fee is a payment-method pass-through → belongs on the transaction only,
      `orderAmountCents` keeps the pre-fee basket total; the bill shows the
      basket price and the payer sees the charge fee at pay time.
- **Impact:** Same basket costs different amounts by channel and payment method;
  fee is VAT-treated differently in each path; double-charge is a live defect
  for staff-digital + InTouch combinations.
- **Recommended default:** (b) — fee at the rail, because `orderAmountCents` /
  `paymentAmountCents` separation already exists and the InTouch webhook's
  amount check (`orderAmountCents` vs `totalAmountCents`) already assumes the
  fee is NOT in the sale total. Under (b), `SalesService` should stop folding
  the convenience fee into `totalAmountCents`.
- **Decision required:** Owner decision — surcharge model + whether the
  convenience fee applies to staff-initiated digital payments at all.
- **Blocks:** G3 (InTouch checkout amounts), G2-C (pricing engine interface).

## PD-02 — Menu price VAT inclusivity

- **Question:** Are menu `priceCents` values VAT-inclusive (price shown = price
  paid, VAT carved out) or VAT-exclusive (VAT added on top at bill time)?
- **Current behavior:** `Business.taxMode` defaults to `EXCLUSIVE` at 18%; QR
  pricing implements both modes correctly. But `SalesService` and WhatsApp
  never apply VAT at all, so the business's configured mode is silently
  ignored on staff channels.
- **Competing interpretations:** (a) Prices are ex-VAT; customer pays
  subtotal + 18% (schema default). (b) Rwandan menu convention — displayed
  price includes VAT; tax is carved out (INCLUSIVE).
- **Impact:** 18% swing on the same basket between channels; wrong VAT
  remittance accounting in the ledger if mis-set.
- **Recommended default:** Honor `Business.taxMode`/`taxRate` on every channel
  (channel never overrides tax) — that's structural and already decided by the
  schema. The open question is which default/onboarding value Rwandan
  hospitality businesses actually use.
- **Decision required:** Owner confirms the launch-market convention and whether
  onboarding must ask per-business.
- **Blocks:** G2-C (canonical pricing), G3 (InTouch charge amounts), reporting.

## PD-03 — Revenue basis: gross collected vs net-of-fees for reports

- **Question:** Should customer-facing "revenue" dashboards show gross order
  totals (menu + VAT + customer fees) or the net amount reaching the business?
- **Current behavior:** All sale-side aggregates sum `totalAmountCents`
  (gross order total). `netToBusinessCents` exists per-transaction but is not
  surfaced in business-facing revenue reports.
- **Competing interpretations:** (a) Gross = what the business "sold" (current,
  simplest, matches Close Day). (b) Net = what the business actually receives.
- **Impact:** Owner-facing dashboards vs payout reality diverge by gateway fee %
  and commission %; "revenue" means different things in reports vs payouts.
- **Recommended default:** Keep **gross** as canonical revenue (already adopted
  in `completed-revenue.ts`); expose net/payout as a separate labeled figure —
  which is what G2-B's payout service already computes.
- **Decision required:** Owner sign-off on labeling: "Sales" (gross) vs
  "Payout" (net) in dashboards — naming only, no calculation change.
- **Blocks:** G2-C report consolidation; not blocking the Order Engine.

## PD-04 — Refund representation: status reversal vs negative adjustment

- **Question:** Should a refund flip the original sale's payment status
  (REFUNDED, excluded from revenue), or keep the sale completed and record a
  separate negative adjustment row?
- **Current behavior:** Status flip — `PaymentTransaction.status=REFUNDED`,
  `Sale.paymentStatus=REFUNDED`, `isPaid=false` (fixed in G2-B), plus a
  `PAYMENT_REFUNDED` billing/ledger event. No negative ledger entry reversing
  the original PAYMENT_SUCCESS amount.
- **Competing interpretations:** (a) Status flip (current) — simple; revenue
  queries exclude refunded via the canonical predicate. (b) Double-entry —
  original stays COMPLETED, a reversal entry nets it; better audit trail,
  preserves "was once paid" history.
- **Impact:** Ledger totals vs sale-based revenue can disagree under (a)
  unless ledger queries also filter REFUNDED txns (they must). Partial
  refunds (`refundAmountCents` is accepted by the API) cannot be represented
  faithfully under (a) — a partial refund currently flips the whole txn to
  REFUNDED.
- **Recommended default:** Keep (a) for launch (it is coherent now that revenue
  + payout both use the canonical predicate), and add a negative
  `FinancialLedgerEntry` on refund so the ledger nets correctly. Partial
  refunds: disallow until (b) is implemented — the API currently accepts
  `refundAmountCents` but marks the transaction fully REFUNDED, which is a
  misrepresentation.
- **Decision required:** Owner/GA decision on partial refunds at launch.
- **Blocks:** G2-D ledger reporting; G3 refund automation.

## PD-05 — Partner commission base and rate source

- **Question:** What amount is commission calculated on (gross txn, ex-VAT,
  net-of-gateway-fee), which agreement model is authoritative, and how do
  refunds/cancellations claw back commission?
- **Current behavior:** Engine reads `PartnerAgreement` (FounderPartner) with
  15% fallback; onboarding writes `PartnershipAgreement` (Partnership) with
  10% default → negotiated rates never reach the engine. Commission creation
  exists only in the parked IremboPay webhook; no InTouch path creates
  commission. Recurring commissions cap at 12 paid months.
- **Competing interpretations:** commission on (a) collected gross;
  (b) ex-VAT amount; (c) net-to-platform.
- **Impact:** Every commission row today is calculated at a rate that was never
  agreed, and none fire on the launch provider — revenue-share promises to
  partners are currently unpayable truthfully.
- **Recommended default:** Unify on `PartnershipAgreement` (the richer model
  with amendment chain + effective dates); base = the subscription/marketplace
  transaction's `exVatAmountCents` (commission on net revenue, not on tax
  collected for the state). Commission on a REFUNDED transaction should be
  clawed back or voided.
- **Decision required:** Owner confirms base definition + clawback policy;
  G2-D implements.
- **Blocks:** G2-D (full commission architecture).

## PD-06 — Deposit balance collection

- **Question:** For `requireDepositRemote` orders, how is the remaining balance
  collected — second provider transaction, cash at pickup, or staff confirmation?
- **Current behavior:** Draft creates a txn for `depositCents` only. InTouch
  webhook REFUSES to complete (amount mismatch → 422); MoMo poll path
  previously completed the whole sale on the deposit alone — now blocked by
  the G2-B coverage guard. Staff manual confirmation completes it (staff
  attests balance collected off-transaction).
- **Competing interpretations:** (a) Deposit + cash balance (today's implicit
  model). (b) Deposit + second digital payment link for the remainder.
- **Impact:** Without a defined balance path, deposit orders rely on staff
  knowing to collect the remainder — fine for launch ops, needs UX design for
  remote pickup flows.
- **Recommended default:** Keep staff-attested balance collection for launch;
  a customer-facing "pay remaining balance" link is a G3/G5 candidate.
- **Decision required:** Owner confirms deposit UX for remote orders.
- **Blocks:** G3 (if a digital balance-payment link is wanted).

## PD-07 — `Sale.status` dual meaning (financial closure vs order terminal)

- **Question:** Should `Sale.status='COMPLETED'` remain the single terminal
  state for both "paid" and "order closed", or should financial closure get a
  dedicated field/state?
- **Current behavior:** `status='COMPLETED'` is written by
  `PaymentCompletionService` (financial) and excluded from the operational
  status machine. Kitchen/delivery completion is tracked via `kitchenStatus`,
  `itemStatus`, `servedAt`, and order statuses up to `DELIVERED`.
- **Competing interpretations:** (a) Keep the overload, treat `status` as the
  financial terminal (current — works, documented in `orders/[id]/status.ts`).
  (b) Split into `operationalStatus` + `financialStatus` — cleaner for
  multi-payment and partial states, but is a schema migration + writer refactor.
- **Impact:** Any query filtering `status='COMPLETED'` means "paid" — correct
  today only because only the completion service writes it; fragile under G2-C.
- **Recommended default:** Keep (a) for launch; G2-C Order Engine should
  evaluate (b) when introducing partial-payment states.
- **Decision required:** Architect decision during G2-C design.
- **Blocks:** G2-C (schema design input).

## PD-08 — Add-on orders: separate sale or line-merge?

- **Question:** When items are added to an existing unpaid order
  (`orders/[id]/add-items.ts` creates a SECOND `Sale` with `paymentStatus:
  PENDING`), should add-ons be separate sales or merge into the parent sale?
- **Current behavior:** Separate Sale, item-sum-only pricing (no VAT/fee) —
  a fourth divergent pricing writer.
- **Competing interpretations:** (a) Separate sales (simpler kitchen routing,
  each billable unit independent). (b) Line items merged into the parent order
  (one bill, one total — closer to hospitality "check" semantics).
- **Impact:** Determines whether a table produces one bill or several;
  interacts with Tap & Leave session totals and split payments.
- **Recommended default:** Keep separate sales at the data layer; present them
  as one bill at the session/slip layer (which `DiningSessionSlipService`
  already does for Tap & Leave). Pricing must still go through the canonical
  engine regardless — queued for G2-C.
- **Decision required:** Owner confirm single-bill presentation expectation.
- **Blocks:** G2-C (order mutation semantics), G3 (session checkout).
