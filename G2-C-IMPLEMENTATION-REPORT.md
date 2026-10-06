# G2-C IMPLEMENTATION REPORT — Canonical Order Engine

**Date:** 2026-01-21
**Branch:** `main` (local only — nothing pushed/deployed)
**Audit:** `G2-C-ORDER-PATH-AUDIT.md` (commit `e4f296d`)
**Policy:** `FINANCIAL-POLICY-DECISIONS-LOCKED.md` (clarification commit `9176d3a`)

---

## 1. Executive Summary

G2-C is implemented. One canonical Order Engine now prices every order
and persists every Sale across all five production order channels:

- **Staff POS** (`SalesService.createSale`, incl. offline-sync delegation)
- **QR draft** (`calculateOrderPricing` / `createDraftOrder`)
- **Staff WhatsApp** (`WhatsAppOrderService.createOrder`)
- **Add-items** (`orders/[id]/add-items`)
- **Pre-order** (`pre-order/schedule`)

The core invariant is proven by tests:

> one basket + one business configuration = one canonical `Sale.totalAmountCents`
> across all migrated channels.

PD-01 is now structurally enforced: `Sale.totalAmountCents` contains
**basket economics only**. The 5% Digital Payment Convenience Fee was
removed from staff sale totals (previously embedded at creation) and now
exists only on the actual InTouch rail, where it follows `FEE_CONFIG`
policy (5%, min RWF 100 / max RWF 3,500) exactly once.

**Verification:** 2983/2983 tests pass (130/130 suites), production
`next build` succeeds, cross-channel equivalence + workflow-simulation
suites drive the real adapters end-to-end.

---

## 2. Canonical Order Engine

**Location:** `src/lib/order-engine/index.ts`

### Responsibilities

| Concern | Engine | Adapter | Downstream |
|---|---|---|---|
| Basket validation (items, quantities) | ✅ | | |
| Menu-item resolution, tenant-scoped | ✅ | | |
| Business config resolution (taxMode/taxRate/currency) | ✅ | | |
| Basket economics (subtotal, tax, fees, total) | ✅ | | |
| Deposit/remaining split | ✅ | | |
| Sale + SaleItem persistence | ✅ | | |
| Channel metadata (orderSource, token, session, add-on, scheduling) | input passthrough | ✅ supplies | |
| Customer upsert (staff) / guest recognition | | ✅ | |
| Payment transaction / initiation | | | `PaymentCompletionService`, InTouch |
| Kitchen dispatch | | | `KitchenDispatchService` |
| Ticket events | | | `TicketEventService` |
| FX conversion | | | `currency-exchange.service` |

### Public API

- `priceBasket(input)` → `OrderEconomics` — pricing only, no persistence.
- `createOrder(input, db?)` → `{ sale, economics }` — full persistence;
  generic over `include` so callers keep their exact include types.
- `computeOrderEconomics` — pure decomposition (exported for tests).
- `OrderValidationError` — typed validation failure.

### Invariants enforced inside the module

- `totalCents = subtotalCents − discountCents + taxCents + orderFeeCents`
  — invariant-test enforced in both tax modes.
- No `RWF`, `VAT`, or `18` literals anywhere in the module (grep-tested).
- No payment-rail convenience fee, no provider cost — the fee does not
  exist as a concept inside the engine.
- Channel is **data** (`orderSource` field), never a pricing branch.

---

## 3. Migrated Paths

| Path | File | Change |
|---|---|---|
| Staff POS | `src/lib/services/sales.service.ts` | `createSale` now calls `createOrder`. Removed `calculateConvenienceFee` import + 5% embedding. `totalAmountCents` = engine economics. CASH still routes to `PaymentCompletionService.onPaymentSuccess` (source `cash-sale`); digital methods stay `PENDING` for rail/manual settlement. |
| Offline sync | `src/pages/api/sync/batch.ts` | Delegates to `SalesService.createSale` — migrated transitively, zero changes needed. |
| QR draft | `src/lib/services/qr-order.service.ts` | `calculateOrderPricing` delegates to `priceBasket` (business-config tax replaces caller-supplied `taxMode/taxRate` params; signature preserved). `createDraftOrder` delegates to `createOrder` with `precomputed` economics. Token/session/table/customer-UPSERT logic unchanged. |
| Staff WhatsApp | `src/lib/services/whatsapp-order.service.ts` | `createOrder` delegates to engine; kitchen dispatch in `processIncomingMessage` untouched (intentional pre-payment dispatch preserved per audit). |
| Add-items | `src/pages/api/orders/[id]/add-items.ts` | Engine persists add-on Sale with `isAddon`/`parentOrderId`/`addedAt` via `extraData`. Auth, feature-gate, kitchen dispatch, realtime emit unchanged. |
| Pre-order | `src/pages/api/pre-order/schedule.ts` | Engine persists scheduled Sale (`scheduledAt`, `status: 'PENDING'`, `PRE-*` order number). |
| InTouch initiate | `src/pages/api/payments/intouch/initiate.ts` | Fee now computed by `calculateConvenienceFee` (FEE_CONFIG: 5%, min 100, max 3,500) instead of flat `* 0.05`; `orderAmountCents` already = `Sale.totalAmountCents` (verified). Comments relabeled to PD-01 terminology. |
| Staff receipt | `src/pages/api/sales/index.ts` | EBM receipt no longer renders a convenience-fee line (fee was never actually charged on manual settlement — PD-01). |

---

## 4. Intentionally Unchanged

| Path | Why |
|---|---|
| `src/pages/api/dev/bootstrap-tap-leave.ts` | Dev-only bootstrap fixture, not a production writer. |
| `PaymentCompletionService` | Already canonical (G2-B); engine feeds it, doesn't replace it. |
| `KitchenDispatchService`, `TicketEventService` | Downstream boundary — unchanged by design. |
| `currency-exchange.service` / BNR | Canonical FX already; order pricing has no FX dependency (conversion happens at the InTouch rail only). |
| Customer WhatsApp | Explicitly out of scope — will be a new adapter later. |
| Modifiers / discounts | Not implemented in the domain today; not invented in G2-C. |
| `tax.service.ts` country defaults | Pre-existing config-seeding defaults — the engine reads the resolved `Business` record, not the seeds. |

---

## 5. Final Sale Financial Semantics

```
itemsCents              Σ (menuItem.priceCents × qty)         — raw menu sum
subtotalCents           INCLUSIVE: itemsCents − taxCents
                        EXCLUSIVE: itemsCents − discountCents
discountCents           0 (no discount surface exists yet)
taxCents                per business.taxMode / business.taxRate
orderFeeCents           0 (no order-priced fee exists yet)
─────────────────────────────────────────────────────────────
Sale.totalAmountCents = subtotalCents − discountCents + taxCents + orderFeeCents
depositCents / remainingCents   per requireDeposit & depositPercent
```

`Sale.totalAmountCents` **never** contains:
- the Digital Payment Convenience Fee (rail-only)
- InTouch/provider processing cost (settlement data only)

---

## 6. Digital Payment Convenience Fee (PD-01)

| Scenario | Fee |
|---|---|
| Cash | None — `feeApplied=false` for `CASH` in `FEE_CONFIG.applyTo` |
| Staff/manual confirmation (any declared method) | None — no fee is computed or stored on the Sale or its receipt |
| Actual InTouch initiation (QR→InTouch, WhatsApp→InTouch, staff→InTouch) | `calculateConvenienceFee` → 5% with min RWF 100 / max RWF 3,500, applied once to the customer charge |
| Failed / non-settled | `PaymentTransaction.status=FAILED` → no revenue; fee only exists inside a never-completed transaction |

Rail chain (verified by tests):

```
Sale.totalAmountCents (= orderAmountCents)
  + Digital Payment Convenience Fee  → paymentAmountCents / amountCents
  − provider processing cost         → netToBusinessCents (estimate today)
```

`gatewayFeeEstimatedCents` remains an internal estimate field pending
provider reconciliation data — it is never added to the order or charge.

---

## 7. Tax & Currency Behavior

- `Business.taxMode` (`INCLUSIVE` default), `Business.taxRate` (18 default),
  `Business.currency` (RWF default) are the **only** tax/currency sources.
- QR no longer accepts caller-supplied `taxMode`/`taxRate` — the
  parameters remain for signature compatibility but are ignored;
  tests verify `business.findUnique` is always consulted.
- Engine module contains zero `RWF`/`VAT`/`18` literals — enforced by
  dedicated tests.
- Rwanda defaults remain **data** in the Business record, not constants.

---

## 8. InTouch Interaction

- `orderAmountCents` = `Sale.totalAmountCents` (basket economics) — invariant 7.
- Customer charge = `orderAmount + fee` (5% w/ caps) → `paymentAmountCents`/`amountCents`.
- Provider RWF constraint stays at the rail only: `paymentCurrency=RWF`,
  FX via canonical `convertMinorUnits` when `orderCurrency≠RWF`.
- No code change needed for webhook/completion — `PaymentCompletionService`
  compares `orderAmountCents` to `Sale.totalAmountCents` for full coverage.
- Behavioral change vs. before: fee follows the capped FEE_CONFIG policy
  (published ToS) rather than flat uncapped 5% — e.g. a 118 RWF order
  charges 218 (min fee 100) not 124. Test expectations updated honestly.

---

## 9. PaymentCompletionService Interaction

- Unchanged and still the single completion boundary.
- Staff CASH → `onPaymentSuccess(saleId, userId, 'cash-sale', …)` — unchanged.
- Digital → Sale stays `PENDING` until webhook/manual completion — unchanged.
- Full-coverage rule: completion requires
  `orderAmountCents ?? amountCents ≥ sale.totalAmountCents` — engine totals
  satisfy this exactly for full payments; deposits correctly underpay.

---

## 10. Kitchen / TicketEvent / Intelligence Continuity

- Kitchen dispatch timing preserved per channel (staff→on payment,
  QR→on confirm, WhatsApp→pre-payment). Verified: `ops-hardening`
  (add-items dispatch), `whatsapp-order` (dispatch after creation),
  `kitchen-sales.smoke` (update-status events), `intelligence-spine`.
- TicketEvent ledger untouched; `ORDER_CREATED`-adjacent behavior flows
  through existing services.
- Intelligence reads the same `Sale`/`PaymentTransaction` rows — engine
  output is schema-identical to the old writers.

---

## 11. Tests Added / Changed

### Added (36 tests)

| File | Tests | Covers |
|---|---|---|
| `tests/order-engine/order-engine-canonical.test.ts` | 22 | Decomposition invariants, business-config authority, tenant rejection, no-RWF/VAT/18 literals, cross-channel identical totals, `extraData`, precomputed normalization |
| `tests/order-engine/channel-equivalence.test.ts` | 6 | Real `SalesService` vs `createDraftOrder` vs `WhatsAppOrderService.createOrder` → identical totals; no-fee staff digital; CASH→completion; config-driven equivalence |
| `tests/order-engine/workflow-simulation.test.ts` | 8 | Order→Sale→payment-boundary chain per channel, add-on linkage, pre-order scheduling, tenant isolation, PENDING hygiene |

### Updated (semantic changes only)

- `tests/edge-cases/order-edge-cases.test.ts` — added `Business` config fixture (engine reads tax/currency from business record).
- `tests/edge-cases/payment-edge-cases.test.ts` — same fixture addition.
- `tests/reliability/ops-hardening.test.ts` — `menuItem.findMany` + `business.findUnique` fixtures for engine resolution.
- `tests/unit/whatsapp-order.test.ts` — same fixtures.
- `tests/security/whatsapp-twilio-webhook.test.ts` — same fixtures.
- `tests/unit/currency/payment-currency-consistency.test.ts`,
  `tests/unit/calculations/payment-vat.test.ts`,
  `tests/reliability/j2-intouch-remediation.test.ts` — expected charges updated for the capped FEE_CONFIG fee (min RWF 100), with comments documenting the policy.

No test was weakened; two semantics changed deliberately and are
documented: (a) tax now comes from the Business record not caller
params, (b) the InTouch fee respects published min/max caps.

---

## 12. Full Test Result

```
Test Suites: 130 passed, 130 total
Tests:       2983 passed, 2983 total
```

## 13. Build Result

```
✓ Compiled successfully
✓ Generating static pages (404/404)
```

(`prisma generate` step of `npm run build` is blocked on this machine by
a running dev server holding `node_modules/.prisma` — `next build` run
directly compiles and generates all 404 pages successfully.)

## 14. Workflow Simulation

`tests/order-engine/workflow-simulation.test.ts` drives real service
paths (SalesService, qr-order.service, WhatsAppOrderService,
order-engine) with mocked persistence — all green. Combined with the
existing suites (`payment-completion-canonical`, `ops-hardening`,
`whatsapp-order`, `kitchen-sales.smoke`, `intelligence-spine`,
`payment-lifecycle` integration), the full chain
Order→Sale→Payment→Kitchen→Events→Intelligence is verified per channel.

## 15. Remaining Blockers / Known Gaps

1. **Fee caps vs. owner wording** — owner clarification says "5%"; the
   published ToS/`FEE_CONFIG` applies min RWF 100 / max RWF 3,500.
   Implementation follows the published policy. If the owner intends a
   flat uncapped 5%, that is a one-line FEE_CONFIG change — flag for
   confirmation.
2. **`gatewayFeeEstimatedCents`** remains an estimate (3% of charge)
   until InTouch settlement/reconciliation data is wired (G2-D+).
3. **Discounts/modifiers** — `Promotion`/`PromotionRedemption` exist in
   schema but are never applied to orders (pre-existing gap,
   documented in the audit; not invented here).
4. **WhatsApp dispatch-before-payment** preserved intentionally;
   lifecycle symmetry is a separate design decision.
5. **Pre-order/add-items availability semantics** — engine allows
   `requireAvailableItems: true` default; pre-order previously also
   required availability implicitly — behavior preserved.

## 16. Exact Commits

| Commit | Description |
|---|---|
| `9176d3a` | docs(finance): record PD-01 digital payment convenience fee clarification |
| `b23ad64` | feat(order): add canonical order engine and migrate sale writers |
| *(this)* | test(order): workflow simulation + fixture updates + implementation report |

## 17. Push/Deploy Status

**Nothing pushed. Nothing deployed.** All work is local commits on `main`.

## 18. Production DB Status

**No production DB accessed.** All verification is mocked-prisma jest
tests and compile/build. No migrations run, no schema changed
(`prisma/schema.prisma` untouched by this work — user's own
`experienceEnabled`/`experienceConfig` changes left unstaged).

---

## FINAL VERDICT

**G2-C READY FOR G2-D: YES**

All canonical financial/order invariants hold:
one basket + one business configuration = one canonical Sale economics
across Staff, QR, WhatsApp, add-items, and pre-order paths.
`Sale.totalAmountCents` = basket economics only; the Digital Payment
Convenience Fee exists exclusively on the actual InTouch rail.
