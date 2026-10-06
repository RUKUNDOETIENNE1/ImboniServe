# G2-B — Financial Reconciliation Report

**Mission:** CANONICAL FINANCIAL TRUTH & LIFECYCLE SEMANTICS
**Date:** 2026-10-06
**Base commit:** `7544cca` (G2-A fail-closed database guards)
**Companion documents:** `CANONICAL-FINANCIAL-MODEL.md`, `FINANCIAL-POLICY-DECISION-QUEUE.md`

---

## 1. Executive Summary

The core question — *"for the same hospitality transaction, does every channel
produce the same financial truth?"* — has a confirmed answer today: **no**, and
the divergences are now fully mapped, measured, and (where unambiguous) fixed.

What the audit found:

- The repository already contained a canonical revenue predicate
  (`src/lib/revenue/completed-revenue.ts`: `paymentStatus ∈ {COMPLETED, PAID}`)
  adopted by ~half the revenue consumers. The other half used `isPaid`,
  `status='COMPLETED'`, or no filter — each silently counting
  pending/cancelled/refunded sales.
- `Sale.totalAmountCents` means four different things across four writers
  (QR = subtotal+VAT; staff = item-sum+convenience-fee, no VAT; WhatsApp and
  add-on = item sum only).
- `PaymentCompletionService` is already the recognized canonical completion
  orchestrator, but it trusted any linked transaction unconditionally —
  allowing a deposit-only payment to mark the whole sale paid — and consumed
  the wrong QR order token.
- Commission creation exists only inside the parked IremboPay webhook and reads
  an agreement model that onboarding never writes.

G2-B delivered: one canonical model document, one decision queue (8 items),
**six safe implementation fixes** (token binding, underpayment guard,
refund → `isPaid` reversal, and canonical-revenue filters across 10 files),
7 new semantic tests, zero schema migrations, zero provider changes.

---

## 2. Current Financial Architecture

```
                      ┌──────────────────────────────────────────────┐
                      │              Sale (the order)                │
                      │  totalAmountCents · paymentStatus · isPaid   │
                      │  status (financial terminal) · kitchenStatus │
                      │  depositCents · orderTokenJti · orderSource  │
                      └───────┬───────────────────────┬──────────────┘
             creates (4 divergent paths)              │ completes (canonical)
   ┌──────────┬─────────────┬──────────────┐         │
   │ qr-order │ sales.svc   │ whatsapp.svc │ add-items
   │ + draft  │ (staff POS) │ (staff WA)   │ (addon) │
   └──────────┴──────┬──────┴──────────────┴─────────┘
                     │  PaymentTransaction (per payment attempt)
                     │  amountCents · orderAmountCents · paymentAmountCents
                     │  vat/exVat · gatewayFee · platformFee · netToBusiness
                     ▼
      PaymentCompletionService.onPaymentSuccess  ←── ALL providers delegate
        ├─ Sale: status=COMPLETED, paymentStatus=COMPLETED, isPaid
        ├─ Txn: SUCCESS
        ├─ FinancialLedgerEntry (PAYMENT_SUCCESS, domain SALES)
        ├─ kitchen release, ticket events, settlement intelligence
        └─ order-token consumption
```

Revenue layers:
1. **Operational/business-facing** — Sale aggregates (daily reports, payouts,
   dashboards, CRM, staff performance). Now uniformly canonical post-G2-B.
2. **Executive intelligence** — `FinancialLedgerEntry` aggregations on
   `eventType=PAYMENT_SUCCESS` across ~16 files
   (`revenue-intelligence.service.ts`, CFO/CEO dashboards, watchdog, finance
   APIs). Refund entries exist as `PAYMENT_REFUNDED` events but are never
   netted — see §10 and the G2-D queue.

---

## 3. Canonical Definitions

Defined in full in `CANONICAL-FINANCIAL-MODEL.md`. Summary:

- **Subtotal** = Σ `menuItem.priceCents × quantity`, server-resolved.
- **Tax** = business `taxMode`/`taxRate` (EXCLUSIVE 18% default), computed once
  at pricing time; channel never overrides.
- **Fees** = three distinct concepts (customer surcharge, provider fee,
  gateway cost) — charged once, never double-applied.
- **Total** = `Sale.totalAmountCents` = customer-facing order total
  (subtotal + tax + order-priced fees).
- **Payment amount** = per-transaction coverage; may be deposit/split/full.
- **Revenue** = Σ `totalAmountCents` where `paymentStatus ∈ {COMPLETED, PAID}`.
- **Financial completion** = `status='COMPLETED'` + completed paymentStatus +
  `isPaid`, written only by `PaymentCompletionService` / tap-leave finalize.
- **Operational completion** = `kitchenStatus='served'`/`DELIVERED` —
  independent axis, never implied by payment.

---

## 4. Sale Total Semantics

Canonical: **the full customer-facing basket total** (subtotal + tax + any
fee folded in at order creation). One meaning, all channels.

Current divergence (writers not changed — G2-C Order Engine scope):

| Writer | File | `totalAmountCents` contains |
|---|---|---|
| QR draft/in-venue | `src/lib/services/qr-order.service.ts`, `src/pages/api/public/order/draft.ts` | subtotal + VAT (mode-aware); platformFee = 0 |
| Staff POS | `src/lib/services/sales.service.ts` | item sum + 5% convenience fee on WEB/MTN/AIRTEL; **no VAT** |
| Staff WhatsApp | `src/lib/services/whatsapp-order.service.ts` | item sum only; `CASH`+`PENDING` |
| Add-on order | `src/pages/api/orders/[id]/add-items.ts` | item sum only; new `PENDING` Sale |

---

## 5. Tax Semantics

- Canonical rule: tax is basket-level, computed once from
  `Business.taxMode`/`taxRate`; both modes implemented correctly in
  `qr-order.service.ts` (`INCLUSIVE`: VAT carved out; `EXCLUSIVE`: VAT added).
- Persisted per-payment on `PaymentTransaction.vatAmountCents` /
  `exVatAmountCents`; not persisted on Sale.
- Defects (documented, not fixed — G2-C): SalesService and WhatsApp paths
  ignore tax entirely; InTouch extracts VAT from the fee-inclusive gross
  (VAT on order+fee vs QR's VAT on subtotal).
- Policy: menu-price inclusivity convention → **PD-02**.

---

## 6. Fee Semantics

Three fee concepts confirmed in code:

1. **Convenience fee** (`fee-config.ts`/`fee-calculator.ts`): 5%, RWF 100–3,500
   bounds, applies to WEB/MTN/AIRTEL — folded into `Sale.totalAmountCents` by
   SalesService only.
2. **Provider payment fee** (`payments/intouch/initiate.ts`): 5% on the order
   amount, added at charge time; `paymentAmountCents` = fee-inclusive gross,
   `orderAmountCents` = pre-fee order total (the webhook compares
   `orderAmountCents` to `Sale.totalAmountCents`).
3. **Gateway cost** (3% InTouch): internal, on the transaction, yields
   `platformFeeCents` = customer fee − gateway cost.

**Double-application defect confirmed:** staff digital order (fee already in
total) paid via InTouch → second 5% on the inflated base (~10.25% effective).
Canonical rule adopted: a customer-facing fee is charged once — either in the
order total or on the payment rail, never both. Policy on which model →
**PD-01**.

---

## 7. Payment State Machine

`PaymentTransaction.status`: `PENDING → PROCESSING → SUCCESS/FAILED/CANCELLED`;
`SUCCESS → REFUNDED`.

`Sale.paymentStatus`: `PENDING → INITIATED → COMPLETED|PAID`; terminals
`FAILED/EXPIRED/CANCELLED/REFUNDED`.

**G2-B rule implemented:** transaction `SUCCESS` completes the Sale **only if**
`orderAmountCents ?? amountCents >= sale.totalAmountCents` — the same coverage
check `webhooks/intouch.ts` already performs — now enforced inside
`PaymentCompletionService.onPaymentSuccess` for every provider/callback source
(`momo-polling`, `intouch-*`, `irembopay-webhook`, `mtn-momo-callback`,
`reconciliation-autofix`, `tap-leave-*`). Staff-attested sources
(`manual-confirmation`, `sale-update`, `cash-sale`) are exempt: staff attest
the balance was collected off-transaction.

All completion paths verified to route through `onPaymentSuccess`:
InTouch webhook (with its own amount pre-check), InTouch/MoMo status polling,
MTN callback, manual confirmation, `sale-update`, `cash-sale`,
tap-leave finalization, reconciliation autofix.

---

## 8. Order/Sale Lifecycle Semantics

Two axes already exist and are kept separate:

- **Operational:** `kitchenStatus` (`pending→accepted→preparing→almost_ready→
  ready→served`), `SaleItem.itemStatus`, order status machine in
  `orders/[id]/status.ts` (`PENDING→ACTIVE→PREPARING→READY→…→DELIVERED`).
  `ORDER_COMPLETED` fires from kitchen `served` (shadow/intelligence event).
- **Financial:** `status='COMPLETED'` + `paymentStatus` + `isPaid` — the
  bounded status machine explicitly forbids `COMPLETED` as a direct target:
  *"`COMPLETED` is financial truth and is set ONLY by PaymentCompletionService"*
  (`orders/[id]/status.ts:14-16`).

Canonical meaning of `ORDER_COMPLETED` (event): **operational fulfillment
complete** (served). Canonical meaning of `Sale.status='COMPLETED'`:
**financially closed**. Neither implies the other — pay-first and
dine-then-pay flows both exist.

Semantic debt (queued, not fixed): `status` still doubles as financial
terminal + order terminal; queries should use `paymentStatus` for revenue
→ **PD-07**.

---

## 9. Revenue Reconciliation

Canonical predicate: `completedRevenueWhere()` = `paymentStatus IN (COMPLETED,
PAID)`. Already canonical before G2-B: `dashboard/stats.ts`,
`dashboard/sales-chart.ts`, `dashboard/live-metrics.ts`, `reports/close-day.ts`.

**Violations found & fixed (all now use the canonical predicate):**

| File | Was | Fixed |
|---|---|---|
| `sales.service.ts` `getDailySales` | summed **all** daily sales (pending/cancelled/refunded counted as revenue) | revenue + count now filter `isCompletedRevenueSale`; `sales` array stays the full order log |
| `business-payout.service.ts` | `isPaid: true` → refunded sales paid out | `isPaid` + `completedRevenueWhere()` |
| `analytics/qr.ts` | `status==='COMPLETED' \|\| 'PAID'` — wrong field; `'PAID'` is never a status value; misses tap-leave siblings | `isCompletedRevenueSale()` |
| `report.service.ts` payment breakdown | unfiltered groupBy | `completedRevenueWhere()` |
| `profit.service.ts` ×4 | `paymentStatus: COMPLETED` only — excluded tap-leave `PAID` | `completedRevenueWhere()` |
| `crm/customers.ts`, `staff/performance.ts`, `admin.service.ts`, `analytics.service.ts` ×3, `analytics-insights.service.ts`, `insight.service.ts` ×2, `guest-recognition.service.ts` ×3 | `isPaid: true` only → refunded included | `isPaid` + `completedRevenueWhere()` |

**Known remaining gap (documented, G2-D):** executive-ledger layer —
~16 files summing `PAYMENT_SUCCESS` ledger entries
(`intelligence/revenue-intelligence`, `financial-health`,
`cfo-financial-impact`, `executive-summary`, `financial-operations`,
`branch-health-score`, `payments-ops`, `revenue-watchdog`,
`die/finance/finance-intelligence`, `admin/finance/revenue`,
`admin/revenue-operations`, `admin/operations-intelligence`, `dashboard/ceo`)
never subtract `PAYMENT_REFUNDED` entries → refunded amounts remain in
exec revenue. Implementation is PD-04-dependent.

---

## 10. Cancellation/Reversal/Refund Reconciliation

| Event | Meaning | Writes |
|---|---|---|
| **Cancel** | Unpaid order abandoned | `cancelSale`: requires not-paid (`Cannot cancel paid orders. Process refund first.`); sets `status=CANCELLED`, `paymentStatus=CANCELLED`; `ORDER_CANCELED` event (idempotent) |
| **Payment failure** | Provider declined/timeout | `onPaymentFailure`: `paymentStatus=FAILED` (unless terminal), txn `FAILED`, billing+audit events |
| **Refund** | Paid money returned | `payments/refunds.ts`: InTouch-only automated path; txn `REFUNDED`, `paymentStatus=REFUNDED`, **`isPaid=false` (G2-B fix)**, `PAYMENT_REFUNDED` billing/ledger event |
| **Expiry** | Payment window lapsed | `EXPIRED` (enum; reconciler timeouts write `FAILED`) |

Canonical rule now coherent: cancelled unpaid order ≠ refunded paid order;
refund removes the sale from every sale-side revenue and payout query.
Ledger-netting for exec revenue remains queued (PD-04). Partial refunds:
`refundAmountCents` is accepted but flips the whole txn REFUNDED —
misrepresentation documented → PD-04.

Canonical cancellation endpoint has no UI caller (staff cancels via order
status / kitchen paths) — noted for G2-C UX wiring, not a financial defect.

---

## 11. Deposit Semantics

Two distinct forms (do not merge):

- **Reservation deposit** — payment against a `Reservation` (separate object),
  txn VAT-extracts from inclusive gross; never completes a Sale.
- **Remote-order deposit** — `depositCents` on a real Sale; `draft.ts` creates
  the txn with `amountCents = deposit`.

Canonical rule: **a deposit is a partial payment and does not financially
complete the sale.** Previously: InTouch webhook refused deposit-completion
entirely (422 amount mismatch — order could never be paid via InTouch);
MoMo polling had NO amount check → deposit success marked the whole sale
COMPLETED+paid+ledgered (the F-finding). G2-B's coverage guard now enforces
full coverage on every provider path; staff manual confirmation remains the
legitimate balance-settlement path. Balance-collection UX → **PD-06**.

---

## 12. Partner Commission Financial Boundary

Established for G2-D (not implemented):

- **Trigger:** successful platform transaction (subscription/marketplace).
  Today commissions are created **only** in the parked `irembo/webhook.ts`
  (`createAffiliateCommissions`, `createFounderCommissions`,
  `createMarketerCommissions`); the InTouch webhook creates none → F-03.
- **Rate source bug confirmed:** `founder-commission.service.ts` reads
  `PartnerAgreement` (→ `FounderPartner`, fallback 15%) while
  `founder-partner-onboarding.service.ts` writes `PartnershipAgreement`
  (→ `Partnership`, default `commissionRatePercent: 10`). The written model is
  never read → **every commission calculates at a rate that was never
  negotiated** → F-04.
- Base (gross/ex-VAT/net), clawback on refund, and recurring-window semantics
  are **not established** → **PD-05**.

---

## 13. QR vs Staff vs WhatsApp — Same-Basket Comparison

Basket: 2 × item @ 5,000¢ (business defaults: EXCLUSIVE 18%).

| | QR in-venue (`draft`) | Staff POS (`SalesService`, CASH) | Staff POS (MTN MoMo) | Staff WhatsApp |
|---|---|---|---|---|
| Subtotal | 10,000 | 10,000 | 10,000 | 10,000 |
| VAT | 1,800 | — | — | — |
| Convenience fee | — | — | 500 | — |
| **`totalAmountCents`** | **11,800** | **10,000** | **10,500** | **10,000** |
| paymentStatus at create | PENDING (+txn) | PENDING→COMPLETED via completion svc | PENDING (+txn) | PENDING (no txn) |
| InTouch charge | n/a (G1: WEB parked) | n/a | **+5% again → 11,025** | n/a |
| Kitchen dispatch | yes | yes | yes | yes (direct) |

Four different totals for one basket; a fifth divergence appears when the
staff MoMo order pays via InTouch (double fee). This is the measured evidence
behind F-01. Harmonization is G2-C (Order Engine) + PD-01/PD-02 — deliberately
not papered over in G2-B.

---

## 14. Tap & Leave Finding

Current reality (corrected from earlier assumption — NOT a working rail):

- `checkout/tap-and-leave.ts` requires an existing `DiningSessionSlip` for the
  session — the slip generator is only invoked by a **dev-only route** → a live
  table session cannot currently receive a bill to pay (F-06).
- Payment → `tap-leave-finalization.service.ts` marks ALL session sales
  `paymentStatus='PAID'`+`isPaid`, then runs `onPaymentSuccess` on the primary
  sale only → **sibling sales get `PAID` but their `status` stays
  `ACTIVE`** (not `COMPLETED`) and only one ledger entry exists per session
  payment. This is why the revenue predicate includes `PAID` — preserved.
- Canonical primitive for G3: the session slip IS the bill; G3 must wire
  slip creation into the live order flow, charge `Σ session order totals`,
  and finalize per-sale completion for all session sales — not just the
  primary.

---

## 15. Safe Fixes Implemented

| # | Fix | File | Rule encoded |
|---|---|---|---|
| 1 | Order-token binding by `sale.orderTokenJti` | `payment-completion.service.ts` | consume only the token bound to this sale; never burn another table's live token |
| 2 | Underpayment coverage guard | `payment-completion.service.ts` | provider-attested completion requires `orderAmountCents ?? amountCents >= totalAmountCents`; staff-attested sources exempt |
| 3 | Refund clears `isPaid` | `payments/refunds.ts` | refunded money is not paid |
| 4 | Daily revenue + payout canonical filters | `sales.service.ts`, `business-payout.service.ts`, `report.service.ts`, `profit.service.ts` ×4, `analytics/qr.ts`, `crm/customers.ts`, `staff/performance.ts`, `admin.service.ts`, `analytics.service.ts` ×3, `analytics-insights.service.ts`, `insight.service.ts` ×2, `guest-recognition.service.ts` ×3 | `completedRevenueWhere()` everywhere |

No schema migrations. No provider changes. No pricing-path rewrites.

---

## 16. G2-C Queue (Order Engine)

- Single canonical pricing writer for all channels (kills the 4-way divergence).
- Persist subtotal/tax/fee decomposition or document `PaymentTransaction` as
  the component source (decide before writing more aggregates).
- Apply `Business.taxMode/taxRate` on staff/WhatsApp paths via the engine.
- Add-on order pricing through the engine; decide merge-vs-separate (PD-08).
- Canonical cancellation UI caller; deposit balance-collection flow (PD-06).
- Cumulative-coverage completion for split payments (`SalePayment` sums).
- Evaluate dedicated `financialStatus`/`closedAt` vs `status` overload (PD-07).

## 17. G2-D Queue (Subscription/Commission + Ledger)

- Unify agreement model: engine reads `PartnerAgreement`, onboarding writes
  `PartnershipAgreement` — pick one (recommended: `PartnershipAgreement`),
  wire negotiated rate through.
- Commission triggers on InTouch/subscription paths (not Irembo-only).
- Commission base + refund clawback (PD-05); fix 12-month scheduling wiring.
- Ledger refund netting across ~16 `PAYMENT_SUCCESS` aggregation sites
  (listed in §9) — pair with PD-04 representation decision.
- No UI currently starts subscription payment — surface it or mark deferred.

## 18. G3 Queue (InTouch)

- Live checkout wiring; deposit-aware initiation
  (`orderAmountCents` semantics already defined).
- Fee model per PD-01 (fee at rail vs in order total — never both).
- Tap & Leave: live slip generation + per-sale finalization for all session
  sales (today only the primary sale gets full completion).
- Balance-payment link for deposit orders if chosen (PD-06).

---

## 19. Business Policy Decisions Required

See `FINANCIAL-POLICY-DECISION-QUEUE.md` — 8 items:
PD-01 fee placement (blocks G3) · PD-02 VAT inclusivity (blocks G2-C/G3) ·
PD-03 revenue labeling · PD-04 refund representation + partial refunds
(blocks G2-D ledger) · PD-05 commission base/rate/clawback (blocks G2-D) ·
PD-06 deposit balance UX · PD-07 status-field split (G2-C design) ·
PD-08 add-on bill semantics.

---

## 20. Tests

- New suite: `tests/services/payment-completion-canonical.test.ts` — 7 tests:
  deposit-only refusal (UNDERPAID, no status write), fee-inclusive
  `orderAmountCents` precedence, staff-attestation exemption, pure-cash no
  coverage check, token binding by `orderTokenJti` (+ no-token no-op),
  `getDailySales` completed-revenue semantics. **7/7 pass.**
- Targeted financial regression: gpv-d010 truth chain, payment-lifecycle,
  sales-cancel-ledger, completed-revenue, refund-math, payment-fees,
  payment-vat, mpca-001a webhook integrity, j2-intouch-remediation,
  payment/order edge cases, addon-payment webhook, order-draft-mode —
  **13 suites / 158 tests, all pass.**
- Full suite after all fixes: **128/128 suites, 2955/2955 tests pass**
  (G2-A baseline: 127/2928; +1 suite is this new file, the remainder is
  concurrent worktree test growth — all green).
- No tests weakened, skipped, or deleted.

## 21. Build

`next build` executed post-change: **compiled successfully, 396/396 pages
generated**. A first attempt failed static export of the user-owned WIP
`/experience` page due to stale `.next` vendor chunks shared with the running
`next dev` server — a clean rebuild passed all pages including `/experience`.
No type/lint gate changes.

## 22. Git Commit

`0c98b01 fix(financial): establish canonical financial semantics` on `main`
(18 files: 14 source fixes + 1 new test file + 3 deliverables). Not pushed.
Base: `7544cca` (G2-A).

## 23. Remaining Risks

- **RISK:** Four divergent pricing writers remain live until G2-C.
  **SEVERITY:** HIGH · **CURRENT BEHAVIOR:** same basket → different totals
  (§13). **WHY IT MATTERS:** Customer #1 can produce contradicting bills
  across channels today; staff MoMo + InTouch double-charges the customer.
  **RECOMMENDED FOLLOW-UP:** G2-C canonical pricing engine; until then,
  staff digital orders should not be routed through InTouch initiation.

- **RISK:** Ledger-layer revenue never nets refunds.
  **SEVERITY:** MEDIUM · **CURRENT BEHAVIOR:** exec/intelligence revenue
  counts refunded amounts (~16 aggregation sites). **WHY IT MATTERS:**
  business-facing reports are correct post-G2-B but founder/CFO dashboards
  overstate revenue after refunds. **RECOMMENDED FOLLOW-UP:** G2-D with
  PD-04 — net `PAYMENT_REFUNDED` per period or adopt negative reversal
  entries.

- **RISK:** Commission rows are provably wrong-rate and never fire on the
  launch provider.
  **SEVERITY:** MEDIUM · **CURRENT BEHAVIOR:** engine reads unwritten
  agreement model → 15% fallback; creation only in parked Irembo webhook.
  **WHY IT MATTERS:** partner revenue-share promises are untruthful; no
  commission accrues on InTouch. **RECOMMENDED FOLLOW-UP:** G2-D (PD-05).

- **RISK:** Tap & Leave multi-sale sessions leave siblings `PAID` but not
  `COMPLETED`, with a single ledger entry.
  **SEVERITY:** MEDIUM · **CURRENT BEHAVIOR:** §14. **WHY IT MATTERS:**
  per-order status/ledger truth fragments inside one paid session.
  **RECOMMENDED FOLLOW-UP:** G3 finalize per-sale for all session sales.

- **RISK:** Partial refunds misrepresented.
  **SEVERITY:** MEDIUM · **CURRENT BEHAVIOR:** `refundAmountCents` accepted but
  flips the entire transaction `REFUNDED`. **WHY IT MATTERS:** a partial
  refund erases full revenue — financial truth misstates.
  **RECOMMENDED FOLLOW-UP:** reject partial amounts at the API until PD-04
  representation is decided (G2-D).

- **RISK:** Deposit orders have no customer-facing balance-payment path.
  **SEVERITY:** LOW · **CURRENT BEHAVIOR:** provider deposit success no longer
  completes the sale (guard); balance relies on staff manual confirmation.
  **WHY IT MATTERS:** remote deposit orders stay `PENDING` until staff act.
  **RECOMMENDED FOLLOW-UP:** PD-06 decision; G3 balance link if chosen.

## 24. Final Verdict

Canonical semantics are established and the six unambiguous defects are fixed
with honest tests — but launch-grade money truth still needs eight owner
decisions before G2-C/G3 can implement without inventing policy.

**READY FOR G2-C WITH POLICY DECISIONS REQUIRED**
