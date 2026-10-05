# FULL WORKFLOW SIMULATION — PLATFORM-WIDE INTEGRATION VERIFICATION

**Mission type:** Simulation / verification only. No feature expansion, no redesign.
**Question answered:** *Can the existing ImboniServe capabilities operate together as one coherent hospitality operating system, rather than merely passing individual tests?*
**Method:** Real service/API pathways, real Prisma client, disposable PostgreSQL 16 (`127.0.0.1:5544/imboni_rehearsal`), real persisted records, real transitions, real events, real idempotency, real tenant scoping, real failure paths. No production database, no production credentials, no manual row fabrication to claim success.

---

## 1. Executive summary

The platform's **operational core is one connected spine**, not a collection of parts. The following chains were executed end-to-end against disposable infrastructure and verified at the database/event level:

- **Business → menu → staff order → server-authoritative pricing → kitchen dispatch → station routing → item lifecycle → payment completion → events → revenue truth → intelligence** — VERIFIED
- **QR token → draft order → confirm → same kitchen/event spine** — VERIFIED
- **WhatsApp staff ORDER → sale → kitchen dispatch → events** — VERIFIED (with documented divergences)
- **Payment transaction → HMAC-signed IremboPay webhook → transaction success → subscription activation → billing event → partner commission → idempotent replay** — VERIFIED
- **Founder partner application → approval → referral code → signup attribution → subscription → recurring commission → ledger → partner isolation** — VERIFIED (after one real defect fix)
- **Operational events → operational-source → HIE → persisted IntelligenceReport → IKB/KnowledgeEntry → Daily Briefing → Copilot** — VERIFIED, tenant-isolated
- **Multi-tenant isolation in both directions** across sales, menu, events, intelligence, IKB, reservations, branches — VERIFIED
- **Multi-location substrate** (branches, outlets, portfolio intelligence) — VERIFIED at single-location level

**One real defect was found and fixed during simulation** (signup form referral codes were silently dropped by Zod). **Two platform-level defects were found and left for remediation** (partner commission model mismatch; Smart Dining Slip generation failure during payment completion). One architectural divergence was documented (WhatsApp ordering bypasses the pricing engine and creates no PaymentTransaction).

**Verdict: `READY WITH DOCUMENTED REMEDIATION`**

---

## 2. Git/environment state

| Item | State |
|---|---|
| Branch | `main` |
| Baseline commit | `5b6c5e1` (clean test baseline: 125 suites / 2,926 tests) — present |
| Pre-simulation HEAD | `5b6c5e1` |
| Simulation commit | `b18dfe2` — signup `referralCode` schema fix + `scripts/sim/*` evidence |
| Working tree | Pre-existing dirty state preserved (≈288 changes incl. prior reports + `dist/` build output). No unrelated work staged, reset, or rewritten. |
| Disposable DB | `postgresql://postgres:postgres@127.0.0.1:5544/imboni_rehearsal` — PostgreSQL 16, live throughout |
| Production DB | Not touched. Every script guards `DATABASE_URL` against non-disposable hosts and refuses to run. |
| Secrets | None exposed. Payment secrets referenced only via env names, never values. |

---

## 3. Capability inventory (from implementation, not assumption)

Inventoried: 155 files under `src/lib/services`, ~106 API route groups under `src/pages/api`, 6 App-Router API groups under `src/app/api`, the `src/lib/intelligence` spine, `src/lib/kitchen-intelligence`, `src/lib/menu-intelligence`, `src/lib/multi-location-intelligence`, `src/lib/service-intelligence`, `src/lib/daily-briefings`, `src/lib/ai-copilot`, `src/lib/service-replay`, `src/lib/heart-pulse`, `src/lib/promise-engine`, `src/lib/revenue`, partner services (`founder-partner-*`, `founder-code`, `founder-commission`, `attribution-*`), `whatsapp*` services/webhooks, `reservation`, `loyalty`, `customer`, `digital-tipping`, `inventory`, `recipe`, `marketplace`, `site-builder`, `notification` services, plus route groups for reservations, pre-order, tips, feedback, tax, reports/close-day, split-payment, waiter, seats, supplier, purchase-orders, grn, loyalty, crm, site-builder, discovery/feed, campaigns, promotions, ab-testing, cms, plugins, hotel, sync, offline.

---

## 4. Capability status matrix

| Capability | Status | Basis |
|---|---|---|
| Hospitality business signup/onboarding (real `/api/auth/signup` handler) | **VERIFIED** | Sim A — 201, owner linked, trial set, attribution recorded |
| Trial anti-fraud gating (`ip_range_limit`, disposable-email) | **VERIFIED** | Repeated same-IP signups correctly rejected 403 |
| Menu management (items/categories) | **VERIFIED** | Items created, consumed by pricing + routing |
| Table/seat management | **VERIFIED** | Table T1 + seat; QR/WA ordering consumed it |
| Staff-assisted ordering (`SalesService.createSale`) | **VERIFIED** | Server-authoritative pricing; bogus client prices ignored |
| Server-authoritative pricing + digital fee (5%) + VAT-inclusive math | **VERIFIED** | 1,150,000 + 57,500 fee = 1,207,500 exact |
| Order lifecycle `NEW→PREPARING→READY→DELIVERED` | **VERIFIED** | `SaleItemStatusService.transition` |
| Invalid transitions | **VERIFIED** | `DELIVERED→PREPARING` rejected |
| Kitchen dispatch + station routing (`KitchenDispatchService`) | **VERIFIED** | `dispatched`, `ITEM_ROUTED` per item, idempotent retry |
| Payment completion (`PaymentCompletionService.onPaymentSuccess`) | **VERIFIED** | Sale→COMPLETED/PAID; auto-dispatch for CASH at creation |
| Payment completion idempotency | **VERIFIED** | Replay produced no second `ORDER_COMPLETED` |
| Payment failure (`onPaymentFailure`) | **VERIFIED** | Sale/txn→FAILED; no completion event |
| IremboPay webhook (HMAC, txn success, subscription activation) | **VERIFIED** | Real handler, signed payloads; 200/401/404 correct |
| Webhook replay | **VERIFIED** | 200, no duplicate processing |
| Cancellation (`SalesService.cancelSale`) | **VERIFIED** | `ORDER_CANCELED`; revenue-excluded; paid-order refusal correct ("Process refund first") |
| Revenue truth (`completedRevenueWhere`) | **VERIFIED** | Cancelled/unpaid excluded; close-day uses same predicate |
| QR public ordering (`/api/public/order/draft`+`confirm`) | **VERIFIED** | JWT minted, jti persisted, draft 201, replay→401, confirm→200 same-origin, double-confirm→400 |
| QR→kitchen/event convergence | **VERIFIED** | `ORDER_CREATED`, `ITEM_ROUTED`, `PROMISE_CREATED`, dispatched |
| WhatsApp staff ordering (Twilio path, `ORDER` command) | **VERIFIED** | Sale created (WHATSAPP), dispatched, dedup on messageSid |
| WhatsApp inbound Meta webhook | **PARKED** | Log-only by explicit product decision (Phase-1 report + code comment) |
| Multi-tenant isolation (both directions) | **VERIFIED** | Cross-read/cross-cancel rejected; lists/menus/events/reservations/reports/IKB scoped |
| Branches + outlets | **VERIFIED** | `BranchService`/`OutletService` create/list, tenant-scoped |
| Portfolio intelligence | **PARTIALLY VERIFIED** | Generates from real events for single-location org; multi-location aggregation untested (no second location's data existed) |
| TicketEvent → operational-source → HIE | **VERIFIED** | 71 events loaded; report persisted w/ evidenceCount=71 |
| IntelligenceReport persistence + idempotent cache | **VERIFIED** | Deterministic row id; cached on re-call |
| IKB / KnowledgeEntry | **VERIFIED** | Entries ingested; Business B has zero sim knowledge |
| Kitchen Intelligence | **VERIFIED** | Real sim orders reflected (8 orders) |
| Menu Intelligence | **VERIFIED** | Names real sim items |
| Daily Briefing | **VERIFIED** | `ordersObserved:8, eventsAnalysed:71`; persisted report |
| Copilot | **VERIFIED** | Truthful answer: "8 orders, 4 completed, 1 cancelled (80.0%)" |
| Service Intelligence via replay events | **VERIFIED** | 67 transformed TicketEvents → report |
| HeartPulse | **VERIFIED** | Realtime signal observed during sims; durable truth stays in TicketEvent |
| Founder partner application/approval/onboarding | **VERIFIED** | Real services; duplicate application rejected |
| Founder code issuance + redemption | **VERIFIED** | `SIMX29` issued, redeemed at signup |
| Signup attribution (form + cookie) | **VERIFIED (after fix)** | `FOUNDER_CODE` resolution; deterministic under conflict |
| Subscription attribution + activation via webhook | **VERIFIED** | `PENDING→ACTIVE` |
| Commission creation (15% × ex-VAT) + recurring | **VERIFIED** | Exact math; second payment → second commission; replay-safe |
| Partner dashboard/ledger + partner isolation | **VERIFIED** | Partner B sees zero of Partner A's commissions |
| Partner activity/audit records | **VERIFIED** | Recorded through journey |
| Negotiated commission terms (PartnershipAgreement) | **BROKEN** | Model mismatch — see §16, D2 |
| CRM/customer (`findOrCreateByPhone`) | **VERIFIED** | Dedup on repeat lookup; tenant-bound |
| Reservations (create→code→confirm→scoped list) | **VERIFIED** | Confirmation code, customer auto-link, B-invisible |
| Loyalty (earn→balance→history) | **VERIFIED** | 11,500 pts on 1,150,000c sale |
| Digital tipping (record + platform-fee split) | **VERIFIED** | 50,000→1,250 fee/48,750 net; enablement gate lives at suggestion layer |
| Close-day reporting (`/api/reports/close-day`) | **PARTIALLY VERIFIED** | Canonical revenue predicate verified; route not exercised through session context |
| Pre-order scheduling (`/api/pre-order/schedule`) | **UNVERIFIED** | Route exists w/ server-side tenant derivation; not exercised |
| Feedback (`/api/feedback/*`) | **UNVERIFIED** | Routes exist |
| Site builder (`site-builder.service` + `/api/site-builder`) | **UNVERIFIED** | Service + routes exist |
| Supplier marketplace / purchase-orders / GRN | **UNVERIFIED** | Routes + services exist (`marketplace`, `supplier`, `grn`, `purchase-orders`) |
| Inventory + recipes | **UNVERIFIED** | `inventory.service`, `inventory-ledger`, `recipe.service` exist |
| Notifications (`notification.service` + revenue/partnership variants) | **UNVERIFIED** | Services exist; Pusher absent in sim (no-op seam) |
| Split payment (`/api/split-payment`, WA trigger conditions) | **UNVERIFIED** | Routes + service exist |
| Multi-language (i18n.ts, translate.ts) | **UNVERIFIED** | Infrastructure exists |
| Multi-currency / FX (`src/lib/currency`, exchange-rate snapshots) | **PARTIALLY VERIFIED** | Snapshot fields on PaymentTransaction exist; prior committed BNR audit reports; not re-exercised |
| Tax configuration (`/api/tax/configure`) | **PARTIALLY VERIFIED** | VAT-inclusive math verified in orders; configure endpoint unexercised |
| Smart Dining Slips | **PARTIALLY VERIFIED / DEFECT** | Generation fails during payment completion (logged, non-fatal) — see §16, D3 |
| InTouch payments | **PARTIALLY VERIFIED** | Initiate is session-gated (Jest-covered); provider boundary stubbed per prior sandbox reports |
| In-venue AI/voice | **UNVERIFIED → likely absent** | Only `openai-insight.service.ts`; no voice surface found |
| Hotel module (`/api/hotel`) | **UNVERIFIED** | Route group exists |
| Offline/sync (`sync.ts`, offlineStorage) | **UNVERIFIED** | Exists |
| Cron jobs (`/api/cron/*`) | **PARTIALLY VERIFIED** | Schedule semantics Jest-verified; not run in sim |
| PesaPal provider | **PARKED** | `pesapal.ts.disabled`; provider factory throws not-implemented for unconfigured providers |
| Waiter calls / seats API / staff management / settlements / supplier payouts / admin partner management / custom domains / CMS / plugins / discovery / feed / campaigns / promotions / ab-testing / autopilot / die / guardian / metrics / usage / weather | **UNVERIFIED** | Implemented surfaces not exercised in this simulation |

---

## 5. Test environment and safety controls

- **Disposable PostgreSQL 16** at `127.0.0.1:5544/imboni_rehearsal`; all sim scripts hard-refuse non-disposable `DATABASE_URL` (`scripts/sim/_lib.ts` guard).
- **Pre-existing rehearsal fixtures** preserved: `INTELLIGENCE REHEARSAL — DISPOSABLE` (Business A, 14 sales/67 events), `INTELLIGENCE REHEARSAL — EMPTY` (Business B, isolation control). New `SIM BUSINESS …` tenants created via the **real signup handler**, not direct inserts.
- **Reference plans seeded** via the repo's own seed script (signup requires `Plan`).
- **External boundaries** kept at safe seams only: Pusher absent (no-op), Twilio/WhatsApp sends skipped (service logs warn and continue), IremboPay invoice lookup stubbed inside scripts while the **real webhook handler + real HMAC verification** were exercised.
- **No production anything:** no production DB, no production credentials, no real customers, no partner activation.

---

## 6. Hospitality-business setup simulation (Workflow A)

Executed via `scripts/sim/wf-abc-operations.ts` against the real `/api/auth/signup` handler:

| Check | Result |
|---|---|
| Signup returns 201; owner user created and linked | ✓ |
| Trial/subscription initialized; attribution recorded | ✓ |
| Duplicate signup handling | ✓ — anti-fraud `ip_range_limit` fired correctly (5-trial-per-/24 cap); correct product behavior, fixture adjusted to distinct IPs |
| Menu items created + served to pricing | ✓ |
| Stations configured | ✓ |
| Table `T1` + seat created | ✓ |
| Kitchen/staff roles bound to business | ✓ |

---

## 7. Complete operational workflow results (Workflow B)

`SalesService.createSale` (digital payment method) → dispatch → lifecycle → completion:

| Step | Result |
|---|---|
| Server-authoritative pricing (client-sent bogus `unitPriceCents` ignored) | ✓ 2×450,000 + 250,000 = 1,150,000 |
| Digital service fee applied (5% → 57,500 → total 1,207,500) | ✓ exact math |
| Digital sale begins `PENDING`/unpaid | ✓ |
| `KitchenDispatchService.dispatchToKitchen` → `dispatched`, items routed to stations | ✓ |
| Dispatch retry is idempotent | ✓ |
| `NEW→PREPARING→READY→DELIVERED` transitions | ✓ |
| `DELIVERED→PREPARING` rejected | ✓ |
| `onPaymentSuccess` → sale `COMPLETED`+`PAID` | ✓ |
| Payment replay idempotent — `ORDER_COMPLETED` exactly once | ✓ |
| `CASH` sale path auto-dispatches at creation via `onPaymentSuccess` | ✓ (canonical: CASH completes immediately) |

---

## 8. Payment workflow results (Workflow D)

`scripts/sim/wf-d-payments.ts` — real `PaymentCompletionService` + real `/api/payments/irembo/webhook` handler with real HMAC-signed bodies:

| Check | Result |
|---|---|
| `onPaymentFailure` → sale `FAILED`, txn `FAILED`, no completion event, billing ledger entry | ✓ |
| Valid HMAC webhook → 200, txn `SUCCESS`, `webhookVerified:true` | ✓ |
| Subscription `PENDING→ACTIVE` on success | ✓ |
| Webhook replay → 200, no duplicate processing, no deactivation | ✓ |
| Invalid signature → 401 | ✓ |
| Unknown invoice → 404 | ✓ |
| Failed-payment webhook → txn `FAILED`, `PAYMENT_FAILED` billing event | ✓ |

---

## 9. Cancellation/failure workflow results (Workflow C)

| Check | Result |
|---|---|
| Unpaid digital sale cancellation → `ORDER_CANCELED`, correct terminal semantics | ✓ |
| Cancelled sale excluded from revenue truth | ✓ |
| No phantom `ORDER_COMPLETED` for cancelled sale | ✓ |
| Paid-order cancellation correctly refused ("Cannot cancel paid orders. Process refund first.") | ✓ — product-correct; earlier fixture error |
| Payment failure emits no completion/revenue effects | ✓ |
| Duplicate/invalid/retry behavior across dispatch, payment, webhook, QR confirm, WhatsApp redelivery, partner commission | ✓ all idempotent or correctly rejected |

**Non-blocking defect observed:** `Failed to generate Smart Dining Slip` logged during `onPaymentSuccess`; payment still completed and persisted correctly (§16, D3).

---

## 10. Intelligence propagation results (Workflow E)

`scripts/sim/wf-e-intelligence.ts` over today's *real* simulated activity:

| Stage | Evidence |
|---|---|
| `loadOperationalEvents` | 71 events: `order_created×8, item_routed×14, item_preparing×12, item_ready×10, item_delivered×10, order_completed×4, payment_completed×4, promise_created×8, order_canceled×1` |
| HIE `getOrGenerateReport(forceRegenerate)` | Report generated, `IntelligenceReport` persisted (`ir_18ae43b…`, evidenceCount=71) |
| IKB ingest | `KnowledgeEntry` rows created for sim business |
| Idempotent cache | Second call returns cached report (deterministic row id, upsert) |
| Kitchen Intelligence | 8 orders processed, real sim items |
| Menu Intelligence | Names real sim menu items |
| Daily Briefing (`forceRegenerate`) | `ordersObserved:8, eventsAnalysed:71, issueCount:1`; `daily_briefing` report persisted |
| Service Intelligence via `transformTicketEvents` | 67 replay events → generated report |
| Portfolio Intelligence (single-location) | Report generated |
| Copilot | "Today so far: 8 orders, 4 completed, 1 cancelled (completion rate 80.0%). Issues detected: 1 failures out of 8 attempts." — operationally truthful |
| IKB tenant isolation | Business B: `hasHappenedBefore=false`, 0 entries |

No subsystem was observed reading an obsolete parallel truth: operational-source is the single read adapter (TicketEvent + canonical revenue predicate); HeartPulse remained a realtime signal only.

---

## 11. Tenant-isolation results (Workflow F)

| Direction | Check | Result |
|---|---|---|
| B→A | `getSaleById(A-sale, B)` | ✗ not returned ✓ |
| A→SIM | `getSaleById(SIM-sale, A)` | ✗ not returned ✓ |
| B list | A/SIM sales absent | ✓ |
| B→A | `cancelSale(A-sale, B)` | Rejected: "Forbidden: Sale does not belong to this business" ✓ |
| Events | B owns zero completion events; A's ledger intact after cross-attempt | ✓ |
| Menu | B contains zero A/SIM items | ✓ |
| Intelligence | B kitchen/menu reports honest-empty; `IntelligenceReport` rows A:5 / B:0 | ✓ |
| IKB | B has no knowledge of sim activity | ✓ |
| Reservations | B sees zero sim reservations | ✓ |
| Branches | B sees zero SIM branches | ✓ |

Isolation holds in both directions at every exercised layer.

---

## 12. Multi-location results (Workflow G)

- `BranchService.createBranch` + `getBranches` — VERIFIED, tenant-scoped.
- `OutletService.createOutlet` + `getOutlets` — VERIFIED, tenant-scoped.
- `PortfolioIntelligenceService.generateReport` — VERIFIED for single-location org over real events; **multi-location aggregation is PARTIALLY VERIFIED** (no second populated location existed to aggregate; per-restaurant loop is event-driven and tenant-scoped in code).
- `Branch` model exists as the portfolio substrate.

---

## 13. Partner/marketer network results

`scripts/sim/wf-partner.ts` — real services + real signup + real webhook:

| Step | Result |
|---|---|
| Application submit | ✓ |
| Duplicate application rejected | ✓ |
| Review → approval/onboarding | ✓ (creates `PartnershipAgreement` — see D2) |
| Code issuance (`SIMX29`, format-valid) | ✓ |
| Referred signup via real `/api/auth/signup` | ✓ — **required the referralCode schema fix (D1)** |
| Attribution → `FOUNDER_CODE`; `FounderCodeRedemption` recorded | ✓ |
| Subscription payment via real webhook → business ACTIVE | ✓ |
| First commission = exactly 15% × ex-VAT payment | ✓ exact math |
| Second payment → recurring commission | ✓ |
| Webhook replay → no duplicate commission | ✓ |
| Partner dashboard/ledger shows commission | ✓ |
| Partner B sees zero of Partner A's earnings | ✓ |
| Conflicting cookie+form referral sources → one deterministic attribution record | ✓ |
| Audit/activity records | ✓ |
| Payment-failure path creates no commission | ✓ (commissions only on SUCCESS webhook) |

---

## 14. Existing customer-channel results

| Channel | Convergence finding |
|---|---|
| Staff-assisted (`SalesService.createSale`) | Canonical spine: pricing engine → sale → dispatch → events → payment → intelligence. **Fully converged.** |
| QR public ordering | Same `Sale`/item/dispatch/`TicketEvent` truth post-confirm. **Converged.** |
| WhatsApp staff ordering | Reaches `dispatchToKitchen` → `ITEM_ROUTED` + `ORDER_CREATED` + `PROMISE_CREATED`. **Functionally converged for kitchen/events, divergent upstream:** writes `prisma.sale.create` directly — no pricing-engine fees/VAT, no `PaymentTransaction`, `CASH+PENDING` (where the canonical CASH path auto-completes). See §16, D4. |

The "ONE MENU → MULTIPLE CHANNELS → ONE ORDER ENGINE" claim holds for kitchen/events; it does **not** fully hold for pricing/payment truth on the WhatsApp channel.

---

## 15. Existing WhatsApp baseline

| Surface | State |
|---|---|
| Meta webhook `api/webhooks/whatsapp.ts` | GET verification + POST fail-closed HMAC; inbound **log-only — PARKED by explicit product decision** (customer ordering deferred to a later phase; stated in code comment + Phase-1 report) |
| Twilio webhook `api/webhooks/twilio/whatsapp.ts` | Fail-closed signature verification; staff `ORDER` command path |
| `WhatsAppOrderService.processIncomingMessage` | **VERIFIED**: staff→business binding (tenant source), table lookup, deterministic item resolution (ambiguous→rejected, never guessed), quantity 1–50, messageSid dedup (atomic, race-safe), dispatch to kitchen, honest rejection replies |
| `WhatsAppCloudService` | sendText/sendTemplate/logMessage + signature verify — implemented; send path unexercised (no provider creds in sim) |
| `WhatsAppService` | Partner outbound notifications (payout, commission, weekly summary, welcome, opt-in) — implemented; unexercised |
| `split-payment-whatsapp.service` | Trigger-condition logic implemented; unexercised |

Known baseline for the upcoming WhatsApp phase: **staff ordering works and is dedup-safe; customer ordering is deliberately absent; upstream sale-creation diverges from the canonical engine.**

---

## 16. Defects discovered

| # | Defect | Severity | Evidence |
|---|---|---|---|
| D1 | **Signup form `referralCode` silently dropped** — `signupSchema` did not declare the field; Zod stripped it; `(input as any).referralCode` always `undefined`. Form-based referrals became `DIRECT_ORGANIC`; only cookies attributed. | High (attribution loss — exactly the failure mode the mission asked about) | First sim signup recorded `DIRECT_ORGANIC` while code cookie path worked |
| D2 | **Partner commission model mismatch** — onboarding creates `PartnershipAgreement` (keyed by `partnershipId`); `FounderCommissionService` reads `PartnerAgreement` (keyed by `partnerId`). Negotiated rates never reach the engine; everything falls back to the 15% default. | Medium-High (silent commission misconfiguration) | `founder-partner-onboarding.service.ts` create vs `founder-commission.service.ts` lookup; sim confirmed 15% fallback |
| D3 | **Smart Dining Slip generation fails during payment completion** — error logged in `onPaymentSuccess`; payment completes correctly regardless. | Low-Medium (partial capability; honest logging, no phantom success) | `sim-abc` runs: "Failed to generate Smart Dining Slip" |
| D4 | **WhatsApp ordering bypasses canonical sale creation** — direct `prisma.sale.create`: no pricing-engine fee/VAT, no `PaymentTransaction`, `CASH+PENDING` vs canonical CASH auto-complete. Dispatch/events converge correctly. | Medium (semantic divergence across channels; revenue/payment truth inconsistency) | Sim WA4 audit: total = raw item sum (no fee), 0 PaymentTransaction rows |

---

## 17. Defects fixed during simulation

| # | Fix | Commit |
|---|---|---|
| D1 | Added optional `referralCode` (max 100) to `signupSchema` in `src/lib/validations/user.schema.ts`. Post-fix sim: form referral resolves `FOUNDER_CODE`, redemption recorded, commission chain intact. | `b18dfe2` |

No other code changes made. Simulation scripts committed as evidence.

---

## 18. Capabilities requiring remediation

1. **D2 — Commission terms wiring:** `PartnerAgreement`↔`PartnershipAgreement` reconciliation so negotiated rates reach `FounderCommissionService`. (Separate remediation task; not a sim-safe one-line fix.)
2. **D3 — Smart Dining Slip generation:** diagnose failure under `onPaymentSuccess`; either fix generation or make the slip path's contract explicit.
3. **D4 — WhatsApp sale-creation divergence:** decide whether WhatsApp orders should route through `SalesService.createSale` (pricing engine, PaymentTransaction, payment semantics) or document the channel's deliberate reduced semantics.
4. **Smart Dining Slip + InTouch + close-day session-bound paths:** complete end-to-end verification behind real session context in a follow-up (partially verified now).
5. **UNVERIFIED surfaces** (§4): pre-order, feedback, site-builder, supplier/marketplace/inventory/recipes, notifications, split-payment, settlement/payouts, multi-currency runtime, tax-config endpoint, admin partner management, hotel, sync/offline — each needs its own exercise before being claimed working.

---

## 19. Deliberately parked capabilities

| Capability | Evidence of intent |
|---|---|
| Meta WhatsApp **customer** ordering (inbound→order) | `webhooks/whatsapp.ts` comment: "inbound processing remains log-only by design … this endpoint is a secured boundary, not an order intake"; Phase-1 report §scope: "customer ordering NOT implemented — out of scope" |
| PesaPal provider | `src/lib/pesapal.ts.disabled`, `src/pages/api/payments/pesapal.ts.disabled`; provider factory throws not-implemented for unconfigured types |

No capability was classified PARKED merely for being incomplete — only these carry explicit product decisions.

---

## 20. Obsolete/dead capabilities

| Item | Basis |
|---|---|
| `src/lib/pesapal.ts.disabled`, `src/pages/api/payments/pesapal.ts.disabled` | `.disabled` extension — deliberately inactive files |
| `ITEM_CREATED` event write | Removed in `7cd6c98` (dead write eliminated earlier) |
| Legacy `Restaurant` table name for `Business` model | `@@map("Restaurant")` — naming drift; functional, not dead |

No other dead paths were identified with confidence; the unverified surfaces in §4 are live code pending exercise, not dead code.

---

## 21. Evidence references

- Simulation scripts (committed `b18dfe2`): `scripts/sim/_lib.ts` (DB guard, mkReq stream, assert helpers), `wf-abc-operations.ts`, `wf-d-payments.ts`, `wf-e-intelligence.ts`, `wf-fg-isolation.ts`, `wf-partner.ts`, `wf-channels.ts`, `wf-whatsapp.ts`, `wf-surface.ts`, `_feecheck.ts`
- Run logs (worktree): `sim-fg.log`, `sim-e2.log`, `sim-wa4.log`, `sim-surface.log`, plus earlier `sim-*.log` artifacts
- Key source paths exercised: `src/lib/services/sales.service.ts`, `kitchen-dispatch.service.ts`, `payment-completion.service.ts`, `sale-item-status.service.ts`, `qr-order.service.ts`, `whatsapp-order.service.ts`, `reservation.service.ts`, `customer.service.ts`, `loyalty.service.ts`, `digital-tipping.service.ts`, `founder-*`, `attribution-*`, `branch.service.ts`, `outlet.service.ts`; `src/lib/intelligence/{operational-source,integration-helper,engine-v2}.ts`; `src/lib/daily-briefings/pilot-view.ts`; `src/lib/ai-copilot/service.ts`; `src/pages/api/payments/irembo/webhook.ts`, `auth/signup.ts`, `public/order/{draft,confirm}.ts`, `reports/close-day.ts`, `webhooks/{whatsapp,twilio/whatsapp}.ts`; fix in `src/lib/validations/user.schema.ts`
- Prior committed verification: `5b6c5e1` baseline, `8fe6f7f` re-certification, `7cd6c98` blocker resolution, `c2e649d` kitchen-intelligence prep-average fix
- Git: HEAD `b18dfe2` on `main`; baseline `5b6c5e1` in history

---

## 22. Final readiness assessment

# `READY WITH DOCUMENTED REMEDIATION`

**Why not READY FOR NEXT PHASE outright:**

- Three live defects exist (D2 commission-terms wiring, D3 slip generation, D4 WhatsApp semantic divergence). None crash the operational spine, but each is a real integrity gap: negotiated partner economics silently ignored, a paid-adjacent artifact silently failing, and a second ordering channel producing financially different sale records.
- A large implemented surface remains UNVERIFIED (§4): pre-order, feedback, site-builder, supplier marketplace, inventory/recipes, notifications, settlements/payouts, admin partner management, and more. This simulation proved the spine, not the entire catalogue.

**Why not NOT READY:**

- The core claim is proven: one menu → three channels → one kitchen/event spine → one payment/revenue truth → one intelligence spine → tenant-visible briefing/copilot — with honest failure behavior, real idempotency, and verified two-direction tenant isolation.
- The partner network works end-to-end for the default commercial terms, with deterministic attribution, correct 15%-of-ex-VAT math, recurring commissions, ledger visibility, isolation, and audit records.
- Intelligence reflects the actual simulated day, persists, caches idempotently, and does not leak across tenants.
- The only blocking-class defect found (D1 attribution loss) was fixed and re-verified within scope.

**Recommended sequencing:** remediate D2 → D4 → D3 (economic correctness first), then schedule dedicated verification passes over the UNVERIFIED surface before any capability is marketed as complete.
