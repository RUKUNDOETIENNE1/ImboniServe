# Canonical Financial Model — ImboniServe (Hospitality)

> **STATUS UPDATE:** The owner has locked the open policy decisions this
> document deferred (PD-01 fee = rail-only; PD-02 = configurable tax/currency
> with Rwanda defaults RWF/VAT 18%/INCLUSIVE; PD-04 = append-only reversal;
> PD-05 = ex-VAT commission on `PartnershipAgreement`). Where this document
> describes a decision as pending, **`FINANCIAL-POLICY-DECISIONS-LOCKED.md` is
> authoritative** — the locked values match this document's recommendations.

**Status:** Authoritative for G2-B and downstream gates (G2-C Order Engine, G2-D
subscriptions/commission, G3 InTouch checkout).
**Established:** from repository evidence + product decisions (InTouch-only launch;
hospitality domain). Where the repository does not establish a rule, this
document says so and points to `FINANCIAL-POLICY-DECISION-QUEUE.md`.

---

## 1. Core invariant

> **For the same hospitality transaction, every channel must produce the same
> financial truth.** Channel determines *how* an order arrives and *how* it is
> paid for — never *what* it costs.

A basket of menu items, at a given business, with a given tax configuration and
discounts, has exactly one canonical economic result regardless of whether it
arrives via QR, staff POS, staff WhatsApp, customer WhatsApp, or any future
channel.

---

## 2. Canonical terminology

| Term | Definition | Storage today |
|---|---|---|
| **SUBTOTAL** | Sum of `menuItem.priceCents × quantity` for the ordered items, before tax, fees, or discounts. Server-resolved; client prices are never trusted. | Not persisted as its own field. Reconstructable from `SaleItem.unitPriceCents × quantity`; carried on `PaymentTransaction.exVatAmountCents` when a transaction exists. |
| **TAX (VAT)** | Rwanda VAT applied per `Business.taxMode` / `Business.taxRate` (default EXCLUSIVE 18%). See §4. | Not persisted on Sale; on `PaymentTransaction.vatAmountCents` / `exVatAmountCents`. |
| **FEES** | Customer-facing and provider-side surcharges. See §5 for the full taxonomy and the double-application hazard. | `PaymentTransaction.gatewayFeeEstimatedCents` / `gatewayFeeActualCents` / `platformFeeCents` / `netToBusinessCents`. Not itemized on Sale. |
| **DISCOUNT** | Not supported by the current schema or any pricing path. No channel implements discounts. If introduced, must be a first-class canonical field — G2-C decision. | — |
| **ORDER TOTAL** | `Sale.totalAmountCents` — the canonical customer-facing amount for the basket **including tax, including customer-facing fees already priced in at order creation**. ONE meaning — see §3. | `Sale.totalAmountCents` |
| **PAYMENT AMOUNT** | The amount a single `PaymentTransaction` actually collects. May equal the order total, a deposit, or a split-share. The transaction records both `amountCents`/`paymentAmountCents` (what is charged, fee-inclusive gross where applicable) and `orderAmountCents` (the order-side amount the payment covers). | `PaymentTransaction.amountCents`, `paymentAmountCents`, `orderAmountCents` |
| **PAYMENT STATE** | `PaymentTransaction.status` (`PENDING`/`PROCESSING`/`SUCCESS`/`FAILED`/`CANCELLED`/`REFUNDED`) + `Sale.paymentStatus` (`PENDING`/`INITIATED`/`COMPLETED`/`PAID`/`FAILED`/`EXPIRED`/`CANCELLED`/`REFUNDED`). See §6. | `PaymentTransaction.status`, `Sale.paymentStatus`, `Sale.isPaid` |
| **OPERATIONAL STATE** | Kitchen/fulfillment progress — `Sale.kitchenStatus` (`pending→accepted→preparing→almost_ready→ready→served`), per-item `SaleItem.itemStatus`, and `Sale.status` order states (`PENDING/ACTIVE/PREPARING/READY/ASSIGNED/.../DELIVERED`). | `Sale.kitchenStatus`, `SaleItem.itemStatus`, `Sale.status` |
| **FINANCIAL COMPLETION** | `Sale.status = 'COMPLETED'` + `Sale.paymentStatus ∈ {COMPLETED, PAID}` + `Sale.isPaid = true`. Written **only** by `PaymentCompletionService.onPaymentSuccess` (and tap-leave finalization's `PAID` marker). `orders/[id]/status.ts` explicitly documents `COMPLETED` as financial truth that can never be a direct status-write target. | `Sale.status`, `Sale.paymentStatus`, `Sale.isPaid` |
| **REVENUE** | Gross collected order revenue = `Sale.totalAmountCents` where `paymentStatus ∈ {COMPLETED, PAID}`. Canonical predicate: `completedRevenueWhere()` in `src/lib/revenue/completed-revenue.ts`. `PENDING/INITIATED/FAILED/EXPIRED/CANCELLED/REFUNDED` are never revenue. | Shared predicate |
| **REFUND** | Reversal of a completed payment: `PaymentTransaction.status = REFUNDED`, `Sale.paymentStatus = REFUNDED`, `Sale.isPaid = false`, `PAYMENT_REFUNDED` billing/ledger event. Removes the sale from revenue and payouts. | `src/pages/api/payments/refunds.ts` |
| **PAYOUT** | Net amount owed to the business for completed, non-refunded sales minus platform commission. Base = completed-revenue sales only. | `business-payout.service.ts` |
| **DEPOSIT** | A partial advance payment. Two distinct forms exist — see §9. | `Sale.depositCents`, `Reservation.depositCents` |
| **COMMISSION** | Partner/marketer/affiliate compensation calculated on qualifying transactions. Financial boundary defined in §10; implementation is G2-D. | `AffiliateCommission`, `AffiliateCommissionNew`, founder/partnership commission services |

---

## 3. `Sale.totalAmountCents` — the canonical total

**Definition:** the full customer-facing order total for the basket: subtotal +
tax + any customer-facing fee included at order-creation time, minus discounts
(none today).

**Hard rules:**

1. It is the amount the business is owed for the basket — NOT the amount any
   single payment collects.
2. It is set once at order creation by server-authoritative pricing.
3. It must be identical across channels for the same basket.
4. A `PaymentTransaction` may collect less (deposit/split) or more
   (provider-added fee) — the relationship is expressed through
   `orderAmountCents`, never by mutating `totalAmountCents`.

**Current divergence (documented, fix is G2-C Order Engine scope):**

| Channel | What lands in `totalAmountCents` |
|---|---|
| QR/public (`qr-order.service.ts`, `public/order/draft.ts`) | subtotal + VAT per business `taxMode`; platform fee = 0 |
| Staff POS (`sales.service.ts`) | item sum + convenience fee for configured digital methods (5% WEB/MTN/AIRTEL via `fee-calculator.ts`); **no VAT applied** |
| Staff WhatsApp (`whatsapp-order.service.ts`) | item sum only — no VAT, no fee, `CASH + PENDING` |
| Add-on order (`orders/[id]/add-items.ts`) | item sum only — no VAT, no fee, creates a **separate** `PENDING` Sale |

So today the same basket can produce three different totals. The canonical rule
is established; harmonizing the writers is G2-C work, and two of the divergences
(staff convenience fee, exclusive-vs-inclusive VAT) require a business policy
decision — see the decision queue.

---

## 4. Tax semantics

**What the repository establishes:**

- `Business.taxMode`: `INCLUSIVE | EXCLUSIVE` — default `EXCLUSIVE`.
- `Business.taxRate`: percent — default `18.0` (Rwanda VAT).
- QR pricing honors both modes:
  - INCLUSIVE: `total = subtotal`; `VAT = total × rate/(100+rate)`; `exVat = total − VAT`
  - EXCLUSIVE: `VAT = subtotal × rate/100`; `total = subtotal + VAT`
- `PaymentTransaction` carries `vatAmountCents` + `exVatAmountCents`.
- InTouch initiate extracts VAT **from the fee-inclusive payment gross** —
  i.e. it treats the payment fee as VAT-inclusive and computes VAT on
  `(order + fee)`, not on the basket subtotal alone.

**Canonical rule (adopted):** tax is a property of the basket, computed once at
pricing time from the business's configured `taxMode`/`taxRate`. Channel must
not alter it. The same business must therefore not have channels silently
disagreeing on inclusivity — which is precisely what QR (tax applied) vs
SalesService/WhatsApp (no tax applied) do today.

**Unresolved policy** (decision queue, blocks G2-C): are Rwandan hospitality
menu prices *presented* VAT-inclusive on menus (common practice) while the
business declares EXCLUSIVE mode, or are prices truly ex-VAT? The schema default
EXCLUSIVE + QR implementation treats them as ex-VAT; fee-config comments
describe the payment fee as VAT-inclusive. Owner must confirm intended
presentation and remittance semantics.

---

## 5. Fee semantics — taxonomy and double-application hazard

Three *distinct* fee concepts exist and are currently conflated:

| Fee | Who pays | Where applied | Today |
|---|---|---|---|
| **Digital Payment Convenience Fee** (customer-facing digital surcharge) | Customer | `fee-calculator.ts` — **flat 5%, no min/max**, on WEB/MTN/AIRTEL; applied only at the actual InTouch rail | **Not** in `Sale.totalAmountCents` — transaction-level charge only |
| **Provider fee** (InTouch payment surcharge) | Customer | `intouch/initiate.ts` — 5% "all-inclusive payment fee" on top of the order amount | Added to the **payment charge**, recorded in `paymentAmountCents`; NOT in `Sale.totalAmountCents`; `orderAmountCents` preserves the pre-fee total |
| **Gateway cost** (InTouch's 3% fee to Imboni) | Platform/business economics | `intouch/initiate.ts` — `gatewayFeeEstimatedCents`; net `platformFeeCents` = customer fee − gateway cost | Internal margin accounting on the transaction |

**The double-application hazard (documented, confirmed in code):** a staff
MoMo order priced by `SalesService` already embeds the 5% convenience fee in
`totalAmountCents`. If that order is then paid through `intouch/initiate.ts`,
the customer is charged 5% *again* on the fee-inflated base → up to ~10.25%
total surcharge, and the provider fee itself is computed on an inflated base.
This is the F-01 "another fee" finding made concrete.

**Canonical rule (adopted):** a customer-facing fee is charged **once**. Either
it is priced into the order at creation (in `totalAmountCents`) OR added at the
payment rail (in `paymentAmountCents`, `orderAmountCents` preserving the pre-fee
order amount) — never both. Which model applies per payment method is a
business policy decision (decision queue, blocks G3).

**Canonical rule (adopted):** provider-side gateway cost and platform margin
live on the `PaymentTransaction` and in the ledger — they never alter
`Sale.totalAmountCents` and are never customer-visible basket components.

---

## 6. Payment state machine

### `PaymentTransaction.status`

```
PENDING ──→ PROCESSING ──→ SUCCESS ──→ REFUNDED
   │            │
   └──→ CANCELLED    └──→ FAILED
```

- `PENDING`: record created, provider not yet engaged.
- `PROCESSING`: initiation sent to provider (MoMo/InTouch).
- `SUCCESS`: provider confirmed funds received.
- `FAILED`: provider declined / timed out.
- `CANCELLED`: abandoned/cancelled before completion.
- `REFUNDED`: completed payment reversed to the payer.

### `Sale.paymentStatus` (PaymentStatus enum)

`PENDING → INITIATED → COMPLETED | PAID` on success;
`FAILED | EXPIRED | CANCELLED | REFUNDED` on the corresponding terminal events.

- `COMPLETED` — written by `PaymentCompletionService` (canonical path).
- `PAID` — written by tap-leave session finalization (per-session batch marker);
  semantically equivalent for revenue (`COMPLETED_PAYMENT_STATUSES = {COMPLETED, PAID}`).
- `REFUNDED` — set by `payments/refunds.ts` together with `isPaid=false`.
- `Sale.isPaid` is a redundant boolean mirror of the completed-payment set —
  maintained for compatibility, always kept consistent with `paymentStatus`.

### Relationship rules

- A `PaymentTransaction` is linked to at most one `Sale` (`Sale.paymentTransactionId`, `PaymentTransaction.sale`), or to a `Reservation` (deposit), or to a subscription/marketplace entity, or to a `SalePayment` (split share).
- **SUCCESS(txn) ≠ COMPLETED(sale) unconditionally.** Canonical completion
  requires the transaction's *order-side coverage* to reach the sale total:
  `orderAmountCents ?? amountCents >= sale.totalAmountCents`.
  This rule is enforced in `PaymentCompletionService.onPaymentSuccess` for all
  provider/callback sources (momo-polling, intouch-\*, irembopay-webhook,
  mtn-momo-callback, reconciliation-autofix, tap-leave-\*) — the same check the
  InTouch webhook performs at line ~215 (`intouch.ts`). Staff-attested sources
  (`manual-confirmation`, `sale-update`, `cash-sale`) are exempt: staff attest
  the balance was collected off-transaction (e.g. deposit + cash balance).
- **Split shares** (`SalePayment` → own `PaymentTransaction`) are the
  legitimate partial-payment primitive. No per-share transaction currently
  calls `onPaymentSuccess` — cumulative-coverage completion across multiple
  transactions is G2-C scope.
- `onPaymentFailure` marks the sale `FAILED` (unless terminal) and the txn
  `FAILED`. Failure ≠ cancellation.

---

## 7. Order/sale lifecycle semantics

The repository already separates two axes — the conflation risk is naming, not
structure:

| Axis | Field(s) | Terminal states | Writers |
|---|---|---|---|
| **Operational / fulfillment** | `Sale.kitchenStatus` (pending→accepted→preparing→almost_ready→ready→served), `SaleItem.itemStatus` (NEW→PREPARING→READY→DELIVERED / CANCELED), order status transitions in `orders/[id]/status.ts` (PENDING→…→DELIVERED) | `served`, `DELIVERED` | Kitchen endpoints, station endpoints, status API |
| **Financial closure** | `Sale.status = 'COMPLETED'`, `paymentStatus`, `isPaid` | `COMPLETED` (paid), `CANCELLED` (unpaid cancel), plus `REFUNDED`/`FAILED` on `paymentStatus` | `PaymentCompletionService` only (enforced by `orders/[id]/status.ts`: `COMPLETED` is never a direct status target) |

**Canonical definitions:**

- **ORDER_CREATED** — Sale exists; operational pipeline may begin.
- **Operational completion** — food served / delivery delivered
  (`kitchenStatus='served'` + `servedAt`, or order status `DELIVERED`).
  `ORDER_COMPLETED` ticket/shadow events fire on `served`.
- **Financial completion** — `Sale.status='COMPLETED'` means *the order's
  payment obligation is settled*. It does NOT assert the food was served.
- The two axes are independent: pay-first QR orders complete financially before
  service; dine-and-pay orders serve operationally before payment. Neither
  implies the other.

**KNOWN SEMANTIC DEBT (documented for G2-C):** `Sale.status='COMPLETED'` doubles
as both "financially closed" and the order-lifecycle terminal state, which makes
reports written against `status` ambiguous. The canonical accessor for
"is this revenue" is `paymentStatus` (via `completedRevenueWhere`), not `status`.
A G2-C Order Engine should consider a dedicated `financialStatus`/`closedAt`
split rather than overloading `status` — decision queued.

---

## 8. Revenue truth

**Canonical definition:**

> Revenue (gross sales) = `SUM(Sale.totalAmountCents)` where
> `Sale.paymentStatus IN (COMPLETED, PAID)` — `completedRevenueWhere()`.

Never revenue: `PENDING, INITIATED, FAILED, EXPIRED, CANCELLED, REFUNDED`.

This is **gross** revenue. Derived figures keep separate names:

- **Net-to-business** — `PaymentTransaction.netToBusinessCents` (collected minus gateway cost).
- **Payout** — completed revenue minus platform commission (`business-payout.service.ts`).
- **Refunded revenue** — excluded from revenue the moment refund lands; tracked via `paymentStatus=REFUNDED` + `PAYMENT_REFUNDED` ledger events.

**Fixed in G2-B** (all consumers now share the predicate):
`SalesService.getDailySales`, `ReportService.generateDailyReport` payment
breakdown, `ProfitService` (4 queries), `getBusinessPayoutSummary`,
`analytics/qr.ts`, `crm/customers.ts`, `staff/performance.ts`,
`admin.service.ts`, `analytics.service.ts` (3 queries),
`analytics-insights.service.ts`, `insight.service.ts` (2 queries),
`guest-recognition.service.ts` (3 queries). `close-day.ts` was already canonical.

---

## 9. Deposit semantics

Two distinct deposit forms exist — do not merge them:

1. **Reservation deposit** (`Reservation.depositCents`): a payment against a
   *future* reservation — a separate financial object. Its `PaymentTransaction`
   links to the reservation, NOT a Sale; VAT is extracted from the VAT-inclusive
   gross. Deposits never complete a Sale.
2. **Remote-order deposit** (`Sale.depositCents` via `requireDepositRemote`):
   a partial payment against a real Sale. `draft.ts` creates the
   `PaymentTransaction` with `amountCents = deposit` while
   `sale.totalAmountCents` stays the full total.

**Canonical rule (adopted):** a deposit payment is recorded as a transaction
covering part of the order. It does NOT complete the Sale financially — the
sale remains payable until coverage reaches `totalAmountCents`. This is what
G2-B enforces via the underpayment guard in `PaymentCompletionService`
(previously a MoMo-polled deposit success could mark the whole sale paid).
The deposit *balance collection* flow (second txn or staff cash attestation) is
a G2-C/UX concern; manual staff confirmation is the legitimate balance-settle
path today.

---

## 10. Partner commission — financial boundary for G2-D

What G2-B establishes (do NOT implement here):

- **Triggering transaction:** commission is earned on a *successful platform
  transaction for the referred business* (subscription payment, marketplace
  payment — per existing `AffiliateCommissionNew` / founder commission code).
  Today commission creation lives ONLY in the parked IremboPay webhook
  (`createAffiliateCommissions`, `createFounderCommissions`,
  `createMarketerCommissions` in `payments/irembo/webhook.ts`) — the InTouch
  path creates none.
- **Base amount:** current code computes `commissionAmountCents =
  round(amountCents × rate/100)` on the transaction amount. Whether the base
  should be gross, ex-VAT, or net-of-gateway-fee is NOT established — decision
  queue.
- **Rate source (the F-04 bug):** the commission engine reads
  `PartnerAgreement.terms.commissionRatePercent` (model on `FounderPartner`,
  fallback 15%), while onboarding writes `PartnershipAgreement.terms.commissionRatePercent`
  (model on `Partnership`, default 10%). The engine's model is never populated
  by onboarding → every commission falls back to 15%. G2-D must unify on ONE
  agreement model + rate source.
- **Refund/cancellation interaction:** not currently modeled — decision queue.
- **Commission scheduling/recurring window:** existing code caps recurring
  commissions at 12 paid months; scheduling entry points are provider-specific
  and broken — G2-D.

---

## 11. Channel reconciliation principle

| Channel | Basket pricing (should be) | Basket pricing (today) | Payment rails allowed |
|---|---|---|---|
| QR in-venue / remote | canonical: subtotal + tax | ✅ canonical | manual methods; WEB parked; InTouch planned (G3) |
| Staff POS | canonical | ⚠ adds convenience fee into total; **no VAT** | all manual + provider paths |
| Staff WhatsApp | canonical | ✗ item sum only | CASH pending only |
| Add-on order | canonical | ✗ item sum only | inherits parent flow |
| Customer WhatsApp | canonical (when built — G5) | n/a | n/a |
| Tap & Leave session | canonical | pays slip total via InTouch (whole session) | InTouch |

**Canonical rule:** channel may determine `orderSource`, payment rails
available, and operational routing — never the basket economics. The divergent
writers are queued for G2-C (Order Engine) and the policy ambiguities are in
the decision queue.

---

## 12. What this model deliberately does NOT decide

- Whether convenience fee is customer-facing or business-absorbed (policy).
- Menu-price VAT inclusivity as presented to customers (policy).
- Commission base / rate resolution (G2-D + policy).
- Whether `Sale` needs explicit persisted `subtotalCents`/`taxCents`/`feeCents`
  fields (G2-C schema decision — today they live only on `PaymentTransaction`).
- Split-payment cumulative-completion semantics (G2-C).
- Partial refunds (refund endpoint accepts `refundAmountCents` but applies the
  full REFUNDED status — policy on partial-refund representation queued).
