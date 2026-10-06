# G2-C — Unified Order Engine: Current-State Audit & Implementation Blueprint

**Status:** Audit + architecture planning only. No code, schema, pricing,
payment, tax, currency, or refund behavior was changed.
**Policy authority:** `FINANCIAL-POLICY-DECISIONS-LOCKED.md` (commit `b063a51`).
**Base:** `b063a51` on `main`.

---

## 1. Executive Summary

The repository has **six real `Sale` writers** (plus one dev-only bootstrap and
one offline-sync delegation that routes through an existing writer). There is
**no canonical order engine** — F-05 verified. Each writer resolves menu prices
server-side (good), but pricing composition diverges exactly as F-01 reported:
`Sale.totalAmountCents` currently means four different things.

Two pieces of the target architecture already exist and are genuinely
canonical:

- **`PaymentCompletionService`** — the single orchestrator for payment
  completion → financial closure → kitchen release → ledger → events.
  G2-C does NOT need to rebuild this; the engine ends at the Sale boundary and
  payment continues through the existing canonical path.
- **`completedRevenueWhere()`** — one revenue predicate, now applied uniformly
  (G2-B).

The cleanest target is: **extract one pricing/persistence boundary behind the
existing writers, migrate channels one at a time, keep
`PaymentCompletionService` untouched.**

---

## 2. Current Order/Sale Path Inventory (Deliverable 1)

| # | Path | Entry point | Writer/service | Pricing | Tax | Fees | Currency | Sale fields set | Payment | Kitchen | Events/Intelligence |
|---|------|-------------|----------------|---------|-----|------|----------|-----------------|---------|---------|---------------------|
| 1 | **QR in-venue / QR remote draft** | `POST /api/public/order/draft.ts` | `calculateOrderPricing` + `createDraftOrder` in `src/lib/services/qr-order.service.ts` | `priceCents×qty` server-resolved; platformFee=0 | ✅ `business.taxMode/taxRate` (both modes) | platformFee=0 (no convenience fee) | `business.currency` on txn | `totalAmountCents=totalCents`, `PENDING`, `orderSource=QR_IN_VENUE/QR_REMOTE`, `depositCents`, `orderTokenJti`, `paymentTransactionId` | `PaymentTransaction` w/ `amountCents=deposit||total` | `public/order/confirm.ts` → dispatch; completion path also dispatches idempotently | confirm → `status=ACTIVE`; shadow ingest events |
| 2 | **Staff POS** | `POST /api/sales` (`src/pages/api/sales/index.ts`) | `SalesService.createSale` (`src/lib/services/sales.service.ts`) | `priceCents×qty` server-resolved | ❌ **no VAT applied** | ⚠ 5% convenience fee folded INTO `totalAmountCents` for WEB/MTN/AIRTEL | `business?.currency \|\| 'RWF'` (fallback) | `totalAmountCents`=items+fee, `PENDING`, `WAITER_POS`/`POS` | CASH → `onPaymentSuccess('', …)` immediately; digital → pending txn | kitchen release on payment completion | `ORDER_COMPLETED` via completion; cancel → `ORDER_CANCELED` |
| 3 | **Offline sync replay** | `POST /api/sync/batch.ts` | delegates → `SalesService.createSale` | same as #2 | same | same | same | same | same | same | same |
| 4 | **Staff WhatsApp** | `POST /api/webhooks/twilio/whatsapp.ts` → `WhatsAppOrderService` | `createOrder` (`whatsapp-order.service.ts:390`) | `priceCents×qty` only | ❌ none | ❌ none | `business?.currency \|\| 'RWF'` (display) | `totalAmountCents`=items only, `CASH`+`PENDING`, `WHATSAPP` | none — never creates a `PaymentTransaction`; settles via manual confirm | **immediate dispatch at creation** (pre-payment) | post-attribution + dispatch events |
| 5 | **Add-on order** | `POST /api/orders/[id]/add-items.ts` | inline `prisma.sale.create` | `priceCents×qty` only | ❌ none | ❌ none | inherits | new `PENDING` Sale (separate bill unit) | inherits parent flow | immediate dispatch | — |
| 6 | **Pre-order / scheduled** | `POST /api/pre-order/schedule.ts` | inline `prisma.sale.create` | `priceCents×qty` only | ❌ none | ❌ none | — | `CASH`+`PENDING`, `QR_REMOTE`, `scheduledAt` | none at create | via normal flow | — |
| 7 | **Dev bootstrap (Tap & Leave)** | `src/pages/api/dev/bootstrap-tap-leave.ts` | inline `sale.create` | dev fixture | — | — | — | session-bound sales | dev-only | — | — |

**Non-sale financial objects (distinct by design — do not merge):**
`Reservation` + deposit `PaymentTransaction` (`reservations/[id]/deposit/initiate.ts`),
`Subscription` payments, `MarketplaceOrder`, `SalePayment` (split shares,
`split-payment.service.ts`), `PaymentTransaction` for standalone charges.

**Mutation (non-creation) paths:** `orders/[id]/status.ts` (bounded status
machine — `COMPLETED` is never a write target), `kitchen/update-status.ts` +
`station/update-item-status.ts` (`kitchenStatus`/`itemStatus` operational
axis), `SalesService.updateSale`/`cancelSale`, `payments/refunds.ts`,
`tap-leave-finalization.service.ts` (PAID on all session sales + full
completion on the primary only), `orders/[id]/confirm-payment.ts` (staff
manual-confirmation → `onPaymentSuccess`).

**Verified:** F-01 confirmed (four different totals for one basket — see the
G2-B report §13). F-05 confirmed (six writers). Previously claimed paths all
exist; no additional hidden writers found beyond the six.

---

## 3. Logic Duplication Map (Deliverable 2)

| Concern | Current implementations | Canonical candidate | Divergences | Class / Risk |
|---|---|---|---|---|
| Item price resolution | All writers server-resolve `menuItem.priceCents` scoped to businessId | shared | consistent | **A — genuinely shared pattern** (re-implemented per writer but same rule) |
| Subtotal (Σ price×qty) | all six writers | shared | consistent | A |
| Quantity validation | Zod schemas differ per endpoint (`sales.schema`, draft schema, WhatsApp parsing) | shared schema | draft path has stricter token flow | B — duplicated |
| Modifiers/options | **do not exist** — no modifier model; `instructions`/`instructionTags` are free-text only | n/a | n/a | — not implemented anywhere |
| Discounts | `Promotion`/`PromotionRedemption` models + `PromotionService.applyPromotion` exist but **no order path calls it**; `discountCents` never affects a total | n/a | modelled but unwired | **D — intentionally dormant** (schema ahead of feature) |
| Tax (VAT) | `qr-order.service.calculateOrderPricing` (mode-aware) — only path that applies it | qr-order logic (params `taxMode`, `taxRate` passed by caller) | staff/WhatsApp/pre-order/add-on ignore `business.taxMode` entirely | **C — duplicated intent, different behavior** — HIGH RISK (F-01) |
| Convenience fee | `fee-calculator.calculateConvenienceFee` (folded into total by SalesService only); `intouch/initiate.ts` rail fee (5% separate) | rail-only per PD-01 | QR/WhatsApp never apply it; staff embeds it; InTouch adds again → double charge | **C** — HIGH RISK |
| Order-priced fees | none exist today | n/a | platformFee=0 everywhere | — |
| Total calc | `totalAmountCents` = items+VAT (QR) / items+fee (staff) / items (WA, addon, preorder) | engine | **four meanings** | C — HIGH RISK |
| Currency | `Business.currency` read on some paths; `\|\| 'RWF'` fallbacks scattered | business config (PD-02) | fallbacks can mask unset currency | B |
| Exchange rate | `currency-exchange.service.ts` (canonical, provider-backed, provenance); deprecated `currency.service.ts`, `utils/currency.ts`, `currency-conversion.service.ts` compat wrappers | canonical svc | deprecated services still imported in places | B |
| Payment amount | `draft.ts` `amountToCharge` (deposit-aware); `intouch/initiate` fee-inclusive gross; momo charges `txn.amountCents` | engine+rails | deposit/order/fee amounts diverge per path | C |
| `paymentStatus` | PENDING everywhere at create; COMPLETED/PAID via canonical completion; REFUNDED on refund | canonical (G2-B) | WhatsApp/pre-order items never reach payment without manual confirm | B |
| Operational status | `kitchenStatus` axis (kitchen endpoints), `status` axis (status.ts machine + COMPLETED financial) | keep as-is | dual axes already documented | A |
| Kitchen dispatch | `KitchenDispatchService.dispatchToKitchen` — one service, four call sites (confirm.ts, completion svc, whatsapp svc, add-items) | keep single service | WhatsApp/add-on dispatch at creation (pre-payment); QR at confirm; staff at payment | **C — dispatch timing differs by channel** |
| TicketEvent | `TicketEventService.recordEvent` — ORDER_CANCELED (cancelSale), ORDER_COMPLETED (completion); kitchen emits item events | keep | coverage varies by path | B |
| Customer upsert | `createDraftOrder` upserts Customer by phone; other paths don't | engine | inconsistent customer linkage | C |

---

## 4. Canonical Order Engine Boundary (Deliverable 3)

Proposed boundary — a single **pricing + persistence module**, deliberately
thin; NOT a new orchestration layer over kitchen/payment (those already exist).

### Inputs

```ts
OrderEngine.createOrder({
  businessId,                       // tenant anchor — required, authoritative
  channel: 'QR_IN_VENUE' | 'QR_REMOTE' | 'WAITER_POS' | 'POS' | 'WHATSAPP' | …,
  basket: Array<{ menuItemId, quantity, notes?, instructionTags? }>,
  customer?: { phone?, name?, id? },           // for upsert/linkage
  session?: { tableId?, tableSessionId?, participantId?, orderTokenJti? },
  scheduling?: { scheduledAt?, isRemote?, depositPercent? },
  paymentContext: {
    method: PaymentMethod,          // declared method; rail fee NOT computed here
  },
  // server-resolved context (engine fetches, never trusts caller):
  //   business.taxMode/taxRate/currency, menuItem prices, deposit config
})
```

### Calculates

`subtotalCents` (Σ price×qty) → `discountCents` (0 today; promotion hook
reserved) → `taxCents` per `business.taxMode/taxRate` → `orderFeeCents`
(order-priced fees — none today, kept as an explicit 0 component) →
`totalCents` (the canonical customer-facing basket total) → `depositCents` /
`remainingCents` when remote-deposit applies.

**Explicitly excluded from the engine's output:** the payment-rail convenience
fee (PD-01 — rail-only) and provider processing cost.

### Persists

`Sale` (with `totalAmountCents = totalCents`, `orderSource = channel`,
`paymentStatus = 'PENDING'`, `status = 'PENDING'` [or channel-appropriate
initial], `depositCents`, `orderTokenJti`, session fields, `notes`) +
`SaleItem[]` (server-resolved `unitPriceCents`/`totalPriceCents`) +
`Customer` upsert when phone present.

**Does NOT persist:** `PaymentTransaction` — creation of the payment record is
a caller/payment-layer concern (deposit-aware `amountToCharge` semantics live
with the rail/draft flow). Rationale: QR creates its txn in the same DB
transaction today; staff CASH has no txn; keeping txn creation outside keeps
the engine payment-agnostic per PD-01. *Alternative worth considering at
implementation time: engine accepts a `tx` client so callers can keep their
existing transactional scope (draft.ts already runs serializable slot
locking).*

### Returns

`{ sale, pricing: { subtotalCents, taxCents, taxMode, taxRate, orderFeeCents,
totalCents, depositCents, remainingCents, currency } }` — the pricing object is
the canonical decomposition that callers persist onto `PaymentTransaction`
(`exVatAmountCents`, `vatAmountCents`, `orderAmountCents`).

### Remains outside

- `PaymentCompletionService` (completion orchestration — untouched).
- `KitchenDispatchService` (dispatch — callers keep their trigger points).
- `TicketEventService` + DIE shadow ingestors (unchanged).
- Payment initiation/webhook endpoints (unchanged).
- FX conversion (PD-02 — conversion happens at the payment rail, not pricing;
  orders are denominated in `business.currency`).

### Answers to the required boundary questions

1. **Inputs:** businessId, channel enum, basket, customer/session/scheduling
   hints, declared payment method.
2. **Calculates:** subtotal, discount(0), tax, order-fee(0), total, deposit.
3. **Persists:** Sale + items (+ customer upsert). Accepts optional
   `Prisma.TransactionClient`.
4. **Returns:** Sale + canonical pricing decomposition.
5. **Outside:** payment txn, kitchen dispatch, events, notifications, FX.
6. **Rail fee separation:** the engine never sees it; `paymentAmountCents`
   is computed by the rail layer at charge time (`orderAmountCents =
   sale.totalAmountCents` — the invariant the InTouch webhook already checks).
7. **Tax config enters:** engine reads `business.taxMode/taxRate` itself —
   callers cannot supply tax params (kills the current
   `calculateOrderPricing(taxMode?, taxRate?)` caller-supplied default hazard).
8. **Currency:** engine reads `business.currency`; all output amounts are in
   that currency; no conversion inside pricing.
9. **FX location:** at the payment rail when `paymentCurrency ≠
   orderCurrency` (existing `currency-exchange.service.ts`), and in reporting
   — never inside basket pricing.
10. **Channel metadata:** `orderSource` enum + free-form `notes`/
    `instructionTags.source` strings — channel is data, never a pricing
    branch.

---

## 5. Sale Financial Boundary (Deliverable 4)

**`Sale.totalAmountCents` = canonical basket economics:**
`subtotal − discount + tax + order-priced fees`. (PD-01/PD-02 locked.)

| Value | Belongs on | Today |
|---|---|---|
| `subtotal`/`tax`/`discount`/`orderFee` decomposition | not persisted on Sale; derivable via items + `PaymentTransaction.exVatAmountCents`/`vatAmountCents` | schema gap — engine should return the decomposition; whether to add fields is a G2-C design choice (avoid speculative fields; `PaymentTransaction` already carries them when a txn exists) |
| `Sale.totalAmountCents` | **Sale** — basket economics | currently overloaded (staff embeds rail fee) |
| `Sale.depositCents` | Sale — partial-payment intent | exists |
| Convenience fee | **PaymentTransaction** (`paymentAmountCents − orderAmountCents`) | mixed: embedded in total by SalesService |
| Provider processing cost | **PaymentTransaction** (`gatewayFee*`, `platformFeeCents`, `netToBusinessCents`) | correct place already |
| `orderAmountCents` | **PaymentTransaction** — the amount of the order the txn covers | exists |

**Writers affected by the boundary (all six listed in §2).**
**Readers affected:** every revenue/payout/report consumer — post-G2-B all
read `totalAmountCents` under the canonical predicate, so making
`totalAmountCents` mean one thing makes them uniformly correct without
touching them again.

---

## 6. Tax + Currency + FX Audit (Deliverable 5)

### Hardcoded/implicit assumption sweep

| Class | Occurrences (representative) | Verdict |
|---|---|---|
| **A — legit Rwanda default** | `country-config.ts` country table (RWF/18%/INCLUSIVE + all other countries); `fee-config.ts` Rwanda fee policy (5%/RWF caps); schema `@default("RWF")`/`taxRate 18` on `Business`; EBM formatter (`ebm-formatter.ts` — Rwanda-specific module by design) | Keep |
| **B — display/localization** | `locales/*.json` ("VAT", fee copy); `formatRWF`; components (`CurrencySelector`, `TipSuggestionModal`, ToS/FAQ copy); `service-terms.tsx` fee text | Keep — display strings |
| **C — dangerous global hardcoding** | `qr-order.service.ts:54-55` param defaults `EXCLUSIVE`/`18.0` (silent fallback if caller omits); `sales/index.ts:92-93` `currency \|\| 'RWF'`, `taxRate ?? 18` (EBM fallback); `whatsapp-order.service.ts:442,529` `\|\| 'RWF'`; `momo/initiate.ts:91` `\|\| 'RWF'`; `payment-completion.service.ts` ledger `currency \|\| 'RWF'`; `tap-and-leave.ts`, `reservations/deposit/initiate.ts` fallbacks; `split-payment-whatsapp.service.ts` | Migration surface — all should read `business.currency`/config with fail-closed behavior |
| **Provider-embedded (legit constraint, flag)** | `intouch/initiate.ts` `paymentCurrency = 'RWF'`; `irembo/initiate-momo.ts` rejects non-RWF ("MoMo push only supports RWF") — these are **provider limitations**, not bugs: correct as provider capabilities, must be modeled as such in G2-C (rail capability, not pricing assumption) | Keep + model as capability |
| **D — test fixtures** | `tests/unit/calculations/*`, `gpv-d009`, currency test fixtures | Keep |
| **E — docs/examples** | decision docs, governance docs | Keep |
| **F — dead/legacy** | `currency.service.ts` (DEPRECATED header), `utils/currency.ts` (DEPRECATED), `currency-conversion.service.ts` (compat wrapper — still imported by some callers); `tax.service.ts` TaxConfiguration system (documented inactive by GPV-D009 — per-country VAT table, defaultVAT=0); `src/lib/currency/exchange-rates.ts` (cache wrapper over canonical svc) | Do not extend; consolidate reads at canonical service |

### FX architecture

- **Canonical:** `currency-exchange.service.ts` — DB-backed rates with
  provenance (`source`, `sourceRecordId`, `effectiveDate`, snapshots persisted
  on `PaymentTransaction.exchangeRate*`), "never silently falls back to 1:1,
  never silently switches providers".
- **Provider:** `bnr-client.service.ts` + `bnr-rate-ingestion.service.ts`
  (BNR = initial Rwanda provider — PD-02 boundary satisfied by design).
- **Used by:** `intouch/initiate.ts` (orderCurrency→RWF conversion at charge
  time — correct rail location), `/api/currency/*` endpoints.
- **Order pricing does NOT depend on FX today** — correct; orders are
  denominated in business currency.
- **G2-C should NOT own:** rate ingestion, conversion engine, provider
  selection. G2-C only ensures order amounts carry `business.currency` and
  that the rail converts when `paymentCurrency` differs.

---

## 7. Channel Convergence Plan (Deliverable 6)

Derived sequence — safest-first by risk profile:

### Phase A — Extract the canonical boundary (foundation, zero behavior change)
Create `src/lib/order-engine/` module implementing the pricing+persistence
boundary from §4. **Adopt no callers yet.** Lock semantics with new unit tests
(same basket → same decomposition across all simulated channel inputs).

### Phase B — Migrate Staff POS (`SalesService.createSale`)
Highest-value divergence (VAT missing + fee embedded). Move pricing to the
engine; **fee fold-in removed → this is the PD-01 compliance change**
(behavior change: staff digital orders' `totalAmountCents` drops the fee; rail
adds it at payment). Requires owner-visible sign-off note in release notes —
totals will change for digital-method staff orders.
- Untouched: kitchen release, completion, events, `sync/batch.ts` (inherits
  automatically since it delegates to `createSale`).

### Phase C — Migrate QR (`calculateOrderPricing` + `createDraftOrder`)
QR already computes the closest-to-canonical pricing — migration is mostly
mechanical. Preserve: token consumption, seat-session locking, serializable
capacity transaction, deposit calc, `orderTokenJti` linkage,
`customerConfirmedAt` confirm flow.
- The draft's `PaymentTransaction` creation stays in `draft.ts` (rail layer).

### Phase D — Migrate WhatsApp staff (`whatsapp-order.service.ts`)
- Engine pricing; `orderSource='WHATSAPP'` unchanged; kitchen dispatch stays
  immediate (pre-payment dispatch is an intentional ops choice — flag for
  owner confirmation, not a pricing concern).
- Decide: keep `CASH+PENDING` settlement via manual confirm (current) — yes
  for launch.

### Phase E — Migrate `add-items.ts` + `pre-order/schedule.ts`
- add-items: engine-priced separate sale (PD-08 open item — keep separate
  sales, one bill at slip layer).
- pre-order: engine-priced with scheduling metadata; deposit semantics
  preserved.

### Phase F — Equivalence verification
Cross-channel fixture suite: identical basket × every channel → identical
`subtotalCents/taxCents/totalCents`; then diff `Sale` rows field-by-field.

### Phase G — Customer WhatsApp (G5 groundwork, not now)
Engine already channel-agnostic; G5 adds an adapter only.

**Why this order:** staff is the most-divergent real channel and has the most
test coverage → highest correction value; QR second (already near-canonical);
WhatsApp third (smallest surface); the leaf writers last. Rollback at every
phase = revert the single writer's engine call (writers remain thin adapters).

---

## 8. Do-Not-Break Inventory (Deliverable 7)

| Capability | Mechanism that must survive | Guard |
|---|---|---|
| QR order flow | draft → customer confirm → kitchen; `OrderToken.jti` consumption (G2-B bound to `orderTokenJti`); seat-session locking; remote slot capacity; deposit txn split | `tests/api/order-draft-mode.test.ts`, `p1b-public-order-access`, `qr-signature`, new equivalence tests |
| Staff ordering | `SalesService.createSale` incl. CASH instant-complete via `onPaymentSuccess` | `sales-cancel-ledger`, kitchen-sales smoke |
| WhatsApp staff | message → parse → Sale → immediate kitchen dispatch + confirmation text | `whatsapp-order`/`whatsapp-service` unit tests |
| Kitchen/item lifecycle | `kitchenStatus`/`itemStatus` machines, `SaleItemStatusService`, consumption triggers | `sale-item-status`, `consumption-engine`, kitchen tests |
| Payment completion | `PaymentCompletionService` — atomic COMPLETED + txn SUCCESS + ledger + idempotent guard + token consumption + underpayment guard (all G2-B) | `gpv-d010`, `payment-lifecycle`, new `payment-completion-canonical` |
| TicketEvent ledger | `ORDER_CANCELED`/`ORDER_COMPLETED` + idempotency keys | existing |
| Intelligence | shadow ingestors (`ingestKDSShadowEvent` etc.), settlement intelligence, dispatch events | intelligence-spine suite |
| Tenant isolation | business-scoped resolution everywhere; webhook isolation check | `staff-order-read-permission`, mpca-001a |
| Idempotency | `IdempotencyService` on draft, `updateMany` guards, ledger idempotency keys | existing |
| Cancellation | `cancelSale` paid-order refusal + event | `sales-cancel-ledger` |
| Payment failure | `onPaymentFailure` terminal handling | payment-lifecycle |
| Deposit/partial | coverage guard (G2-B); deposit txn semantics | new canonical tests |
| Refunds | append-only direction (PD-04) — no regression from current status-flip | refund-math |

---

## 9. Customer WhatsApp Readiness (Deliverable 8)

- **Already supports it:** WhatsApp channel infra exists for staff
  (`whatsapp-order.service.ts`, Twilio webhook at
  `webhooks/twilio/whatsapp.ts`, `whatsapp-cloud.service.ts` Meta API,
  `whatsapp-meta-webhook` tests). `OrderSource.WHATSAPP` enum value exists.
  `Customer` upsert-by-phone pattern exists in `createDraftOrder`.
- **What it needs from the engine:** channel adapter supplies basket
  (menuItemId+qty) + businessId + phone-derived customer + declared payment
  method → engine handles the rest. **Customer WhatsApp must be a new channel
  adapter, not a new pricing implementation** — the locked architecture
  supports exactly this.
- **Current blockers:** staff WhatsApp flow assumes a *staff* actor
  (`staff.id`, `tableId` required, order tied to a table); customer WhatsApp
  needs remote/session-less ordering semantics + its own auth/payment-link
  flow; WhatsApp order parsing is staff-command-oriented (item resolution
  against menu). Payment initiation for a customer-initiated order is a G3/G5
  concern (InTouch payment link delivery over WhatsApp).
- **Generalization needed:** `WhatsAppOrderService.createOrder` is staff-bound
  (table + staff required); the engine's `channel`/`session` inputs already
  accommodate making table/staff optional for the customer variant.

---

## 10. Test Strategy (Deliverable 9)

New suite `tests/order-engine/`:

| # | Test | Encodes |
|---|---|---|
| 1 | Same basket × Staff/QR → identical `subtotal/tax/total` | PD-02 + F-01 |
| 2 | Same basket × Staff/WhatsApp → identical | F-01 |
| 3 | CASH method → no convenience fee anywhere in engine output | PD-01 |
| 4 | Digital method → engine output has NO fee; rail layer adds it exactly once (`paymentAmountCents − orderAmountCents = fee`) | PD-01 |
| 5 | RW business INCLUSIVE 18% → total = menu sum; `vatCents = total×18/118` | PD-02 |
| 6 | Business `taxMode→EXCLUSIVE`/`taxRate` changed → output follows config, no literal "VAT"/18 dependency | PD-02 |
| 7 | Business `currency='USD'` → engine uses USD; grep-assert no `RWF` literal in engine module | PD-02 |
| 8 | Tax-name-agnostic: calculation never branches on the string "VAT" | PD-02 |
| 9 | Deposit txn success → sale stays PENDING (coverage guard — already tested in `payment-completion-canonical`) | G2-B |
| 10 | Cancel unpaid → `CANCELLED`; cancel paid → refused | existing + keep |
| 11 | Refund → reversal-compatible shape (paymentStatus=REFUNDED + ledger event; history preserved) | PD-04 |
| 12 | Cross-tenant basket (items from two businesses) → rejected | tenant isolation |
| 13 | Same idempotency key → one Sale | draft path |
| 14 | Double `onPaymentSuccess` → single ledger entry, no double completion | gpv-d010 pattern |
| 15 | Kitchen dispatch + ticket events + shadow ingest fire identically per channel | continuity |

**Property/invariant tests:**
- `total == subtotal − discount + tax + orderFee` (engine arithmetic identity
  under both tax modes, randomized baskets).
- `orderAmountCents == totalAmountCents` whenever a txn is created for the
  order (rail invariant).
- Channel-invariance property: `engine.price(basket, ctxA) ==
  engine.price(basket, ctxB)` for any two channels sharing business config.
- Monotonicity: increasing any quantity never decreases total.

---

## 11. Phased Implementation Plan (Deliverable 10)

**PHASE 1 — Foundation (no behavior change)**
- Create `src/lib/order-engine/` — pure pricing function +
  `createOrder` persistence boundary; output decomposition object.
- Unit-test the engine in isolation (tests §10.3–§10.8, property tests).
- Keep existing `calculateOrderPricing` as the reference implementation to
  diff against (shadow-run mode: compute both, log divergence, discard).

**PHASE 2 — Canonical engine adoption**
- Migrate writers per §7 order: B staff → C QR → D WhatsApp → E add-items +
  pre-order. Each phase: adapter-thin caller change + equivalence diff +
  channel regression suite.
- The PD-01 staff-fee change ships with Phase B (flagged behavior change).
- `sales/index.ts` EBM/taxRate fallback and `|| 'RWF'` fallbacks normalized to
  business config (fail-closed, not silent default).

**PHASE 3 — Channel convergence verification**
- Equivalence suite across all channels; field-level Sale diff; update
  docs/`LAUNCH-CAPABILITY-MATRIX.md`.

**PHASE 4 — Financial/payment integration**
- Ensure rail (`orderAmountCents == totalAmountCents`) invariant holds on all
  paths; deposit path preserved; convenience-fee single-charge verified
  end-to-end (staff MoMo via InTouch no longer double-charges).
- No new payment provider work (G3).

**PHASE 5 — Verification**
- Full suite + build; shadow-divergence report shows zero pricing diffs;
  sign-off checklist against `FINANCIAL-POLICY-DECISIONS-LOCKED.md`.

**Explicitly NOT in G2-C:** InTouch rail implementation (G3), commission
(G2-D), customer WhatsApp (G5), schema additions unless proven necessary
(engine can return decomposition without new Sale fields —
`PaymentTransaction` already carries them), discount wiring (model exists,
application deferred), modifier system (does not exist anywhere).

---

## 12. Risks & Blockers

- **RISK:** Staff digital-order totals change when the embedded fee moves to
  the rail (PD-01 compliance). `Sale.totalAmountCents` drops 5% for
  WEB/MTN/AIRTEL staff orders; the customer charge is unchanged only if the
  rail applies it. If a staff digital order is paid *off-rail* (e.g. manual
  MTN transfer confirmed manually), the fee is never collected → revenue loss
  vs today. **Mitigation:** flag to owner; either apply rail fee at manual-
  confirmation for digital methods, or accept fee-free manual confirmation.
  *This is the one genuine behavioral edge the lock creates — needs owner
  awareness at implementation kickoff.*
- **RISK:** `pre-order/schedule.ts` + `add-items.ts` create `PENDING` sales
  that may never pass through payment — engine migration must preserve that
  lifecycle.
- **RISK:** WhatsApp pre-payment kitchen dispatch is a deliberate ops choice
  (verified in code comment) — keep; document as channel metadata, not engine
  behavior.
- **RISK:** `tax.service.ts` (inactive TaxConfiguration) and deprecated
  currency services are still imported — migration must not re-activate them.
- **BLOCKER:** none. All evidence gathered; no production access needed.

---

## 13. Files Changed

- `G2-C-ORDER-PATH-AUDIT.md` — created (this document).

No application code, schema, config, tests, or env files touched.

## 14. Commit

Recorded in final report.

## 15. Confirmation

No push, no deploy, no DB access, no secrets exposed.
