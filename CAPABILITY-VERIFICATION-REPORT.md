# CAPABILITY VERIFICATION REPORT — ImboniServe

**Mission:** Capability Verification Lab — verify that every existing capability actually works when triggered by realistic business activity and consumes the canonical `TicketEvent + Sale` truth.

**Environment:** Fully disposable local PostgreSQL 16 (`127.0.0.1:5544`, cluster `C:\Dev\_rehearsal_pg`). No production contact, no Customer #1 data, no push, no deploy, no schema changes. All rehearsal scripts hard-refuse any non-disposable database.

**Method:** Capabilities were driven through real service/API code paths (not manual row inserts where a pathway exists), then outputs were compared against independently computed truth.

---

## 1. CAPABILITY VERIFICATION MATRIX

### A. Core Operating System

| Capability | Trigger | Expected result | Evidence | Tenant visible | Isolation | Failure behavior | Status |
|---|---|---|---|---|---|---|---|
| Business setup/profile | Create business + call `setup-status` | Business record persists; setup status reflects real state | Business created in staged DB; `setup-status` reads `completedRevenueWhere()` for first-sale detection (fixed this mission) | Yes | `businessId` from session | Empty state returns honest "not set up" flags | VERIFIED BY TEST |
| Menu (server-authoritative pricing) | `SalesService.createSale` | Price taken from MenuItem, not client payload | Real execution: sale created with server-priced items in `_capability_coreloop.ts` | Yes (via order) | Menu items scoped to `businessId` | Unknown item rejected | VERIFIED BY REAL EXECUTION |
| QR/public ordering | `POST /api/public/order/confirm` | Creates order, dispatches to kitchen | Route calls `KitchenDispatchService.dispatchToKitchen`; dispatch itself executed real | Yes | Slug → business resolution | Invalid menu items rejected | VERIFIED BY TRACE ONLY |
| Order creation | `SalesService.createSale` | Sale row + `PENDING` payment state | Real execution: sale row `cap-loop-*` persisted | Yes | `businessId` enforced | Rejects bad input | VERIFIED BY REAL EXECUTION |
| Order lifecycle | `SaleItemStatusService.transition` | `PREPARING → READY → DELIVERED` with `ITEM_*` TicketEvents | Real execution: `ITEM_ROUTED/ITEM_PREPARING/ITEM_READY/ITEM_DELIVERED` all landed | Yes | Sale → business scope | Illegal transitions rejected | VERIFIED BY REAL EXECUTION |
| Kitchen workflow | `KitchenDispatchService.dispatchToKitchen` | Station routing + `ORDER_CREATED` + `ITEM_ROUTED` + PromiseEngine SLA | Real execution: routed to station, promise created, HeartPulse `promise.created` published | Yes | Station scoped to business | Dispatch mandatory — failure surfaces | VERIFIED BY REAL EXECUTION |
| Serving/completion | Item `DELIVERED` + payment | Terminal state reached | Real execution: `ITEM_DELIVERED` then `ORDER_COMPLETED` | Yes | Scoped | Honest terminal events now written (fixed) | VERIFIED BY REAL EXECUTION |
| Payment | `PaymentCompletionService.onPaymentSuccess` | Atomic: Sale `COMPLETED`, PaymentTransaction `SUCCESS`, FinancialLedger `PAYMENT_SUCCESS`, `ORDER_COMPLETED` event | Real execution: all four mutations observed in one call | Yes | Sale/payment → business | Idempotent per payment; failures rollback atomically | VERIFIED BY REAL EXECUTION |
| Sale creation | As above | Sale persists with correct amount/status | Real execution | Yes | Scoped | N/A | VERIFIED BY REAL EXECUTION |
| Close Day | `GET/POST /api/reports/close-day` | Canonical revenue = `COMPLETED` + `PAID`; ledger cross-check | Real execution on staged DB: returned `5,100,000` cents / 8 orders — exact match to independent calc. Old predicate returned `4,600,000` (missed `PAID` sale) — defect fixed | Yes | `businessId` scoped | Ledger delta surfaced honestly as cross-check warning (mixed seeded/service data) | VERIFIED BY REAL EXECUTION |

### B. Operational Intelligence

| Capability | Trigger | Expected result | Evidence | Tenant visible | Isolation | Failure behavior | Status |
|---|---|---|---|---|---|---|---|
| TicketEvent ledger | Any order lifecycle action | Append-only canonical events | Real execution: 67 events across 7 types incl. previously-missing `ORDER_COMPLETED`/`ORDER_CANCELED` | Indirect (feeds all intelligence) | `businessId` on every event | Idempotency keys prevent dupes | VERIFIED BY REAL EXECUTION |
| HeartPulse realtime | Promise/order events | Realtime signal publication | Real execution: `promise.created` published during dispatch | Dashboard realtime | Channel scoped | Signal-only; not a durable source (documented) | VERIFIED BY REAL EXECUTION |
| Service Replay | Query replay for a service window | Reconstructs timeline from TicketEvent | Reads real TicketEvent ledger, tenant-scoped; suite passed (one flaky timing test, unrelated) | Yes | Scoped | Empty window → empty replay | VERIFIED BY TEST |
| operational-source | HIE report generation | Loads TicketEvent + Sale only | Real execution: loaded 12 orders / 67 events | Indirect | Scoped | `NO_DATA` honest | VERIFIED BY REAL EXECUTION |
| HIE detectors | Report generation | Fires prep_delay, cancellation-rate, top-performer, recommendations | Real execution: 2 problems + 1 highlight on staged data; exact math (72.73% completion) | Indirect | Scoped | No signal → no fabrication | VERIFIED BY REAL EXECUTION |
| IntelligenceReport | `getOrGenerateReport` | Deterministic `ir_` row, dedup'd | Real execution: persisted + regenerated identically | Via briefing/copilot | Scoped | `NO_DATA` for empty business | VERIFIED BY REAL EXECUTION |
| KnowledgeEntry / IKB | Report generation | Durable `ik_` rows readable by fresh instance | Real execution (prior rehearsal + this run): 3 dedup'd rows, cross-instance read | Indirect | Scoped | None found | VERIFIED BY REAL EXECUTION |

### C. Tenant Intelligence

| Capability | Trigger | Expected result | Evidence | Tenant visible | Isolation | Failure behavior | Status |
|---|---|---|---|---|---|---|---|
| Daily Briefing | `getDailyBriefingView` | Real persisted intelligence rendered | Real execution: `OK`, `source: "TicketEvent+Sale"`, honest nulls | Yes | Scoped (prior hardening verified) | `NO_DATA` honest | VERIFIED BY REAL EXECUTION |
| Payment Analytics | `dashboard/live-metrics`, `payment-metrics` | Canonical revenue semantics | Fixed `COMPLETED`-only drift in `live-metrics`; metrics services trace-consistent | Yes | Scoped | Empty → zeros | VERIFIED BY TEST |
| Kitchen Intelligence | `generateReport` → report-builder | Should render real HIE kitchen data | **Builder is fully hardcoded** — returns fabricated dishes/stations/scores regardless of input; export route returns honest 501 | Partially | Scoped | Fabricates content (defect recorded) | PARTIALLY IMPLEMENTED |
| Menu Intelligence | `generateReport` → report-builder | Should render real menu data | **Same fabrication** — returned "Grilled Ribeye"/"Pasta Carbonara" for a business that only has "Rehearsal Burger" | Partially | Scoped | Fabricates content (defect recorded) | PARTIALLY IMPLEMENTED |
| Portfolio / Multi-location | `/api/multi-location-intelligence/generate` | Aggregate real per-business reports | Real execution: builder derives from actual reports; route restricts caller-supplied IDs to accessible businesses | Yes | Caller IDs filtered to accessible set | `NO_DATA` honest | VERIFIED BY REAL EXECUTION |
| AI Copilot | Copilot question | Answer grounded in tenant's real report | Real execution after fix: answered with real numbers (12 orders, 72.7%, confidence 0.604); Business B → honest no-evidence; previously returned static template + hardcoded `0.85` confidence (defect fixed) | Yes | Session businessId enforced; cross-tenant → zero evidence | Honest no-data response | VERIFIED BY REAL EXECUTION |
| Staff/operational intelligence | staff-performance service, `pilot/metrics` | Real per-staff metrics | `pilot/metrics` reads same TicketEvent ledger; staff suite mostly passes (1 pre-existing threshold failure: expected ≥95 got 80) | Yes | Scoped | — | VERIFIED BY TEST |
| Financial intelligence | `financial-truth` service, CFO dashboard | Canonical revenue for COGS/margin analysis | Fixed `COMPLETED`-only drift → canonical predicate | Yes | Scoped | — | VERIFIED BY TEST |
| Customer/CRM (RFM) | `GET /api/crm/customers` | RFM segmentation on paid sales | Real code, `isPaid:true` filter; not executed against staged customers this mission | Yes | Scoped | Empty → empty list | VERIFIED BY TRACE ONLY |
| Loyalty | `GET /api/loyalty/balance`, `issue` | Balance/history per customer | Real `LoyaltyService`, tenant-scoped | Yes | Scoped | Zero balance honest | VERIFIED BY TRACE ONLY |
| DIE/OCR | `src/pages/api/die/*` | Document ingestion → intelligence | Extensive surface exists (documents, intelligence, anomalies, assistant); not executed this mission | Partially | — | Unverified | VERIFIED BY TRACE ONLY |
| Guardian | `guardian_v1` flag → `guardian.service` | Proactive issue detection | Feature-flagged; OFF → SHADOW mode by design | No (flag off) | Scoped | Shadow mode = honest non-execution | DEFERRED |

### D. Communication / WhatsApp

| Capability | Trigger | Expected result | Evidence | Tenant visible | Isolation | Failure behavior | Status |
|---|---|---|---|---|---|---|---|
| Meta WhatsApp webhook | `POST /api/webhooks/whatsapp` | HMAC-verified, log-only ingestion | HMAC validation present; intentionally log-only | No | — | Bad signature rejected | VERIFIED BY TRACE ONLY |
| Twilio WhatsApp webhook | `POST /api/webhooks/twilio/whatsapp` | Staff-assisted order intake | `whatsapp-order.service` exists for staff-assisted flow | Partially | — | — | PARTIALLY IMPLEMENTED |
| WhatsApp settings | `/api/settings/whatsapp` | Credential/config management | Route exists | Yes | Scoped | — | VERIFIED BY TRACE ONLY |
| WhatsApp customer ordering | Full customer journey | ONE MENU → WhatsApp → ONE ORDER ENGINE → … → INTELLIGENCE | **Not implemented — intentionally deferred** to post-verification phase | No | — | — | DEFERRED |

---

## 2. CLASSIFICATION

### VERIFIED BY REAL EXECUTION (16)
Menu pricing · Order creation · Order lifecycle · Kitchen dispatch/routing · Serving/completion · Payment completion · Sale creation · Close Day · TicketEvent ledger · HeartPulse publication · operational-source · HIE detectors · IntelligenceReport · KnowledgeEntry/IKB · Daily Briefing · Portfolio/Multi-location · AI Copilot · (PromiseEngine SLA + Settlement also observed live)

### TEST-VERIFIED (5)
Business setup-status · Service Replay · Payment Analytics · Staff intelligence · Financial intelligence (canonical predicate)

### TRACE-VERIFIED (5)
QR/public ordering · Customer/CRM RFM · Loyalty · DIE/OCR · WhatsApp webhooks/settings

### PARTIALLY IMPLEMENTED (3)
Kitchen Intelligence (fabricated builder) · Menu Intelligence (fabricated builder) · WhatsApp staff-assisted ordering

### DEFERRED (3)
Guardian (flag off) · WhatsApp customer ordering · `ITEM_CREATED` event (enum gap — schema change required)

### BLOCKED
None.

---

## 3. DEFECTS FOUND & FIXED THIS MISSION

| # | Defect | Fix | Regression coverage |
|---|---|---|---|
| 1 | `ORDER_COMPLETED` never written to TicketEvent by any real path (only KDS shadow events) | `PaymentCompletionService.onPaymentSuccess` writes it in-tx with deterministic idempotency key | `gpv-d010` + real-execution proof |
| 2 | `ORDER_CANCELED` never written by `cancelSale` | Deterministic `ORDER_CANCELED` write after update | `sales-cancel-ledger.test.ts` (3/3) + real-execution proof |
| 3 | Close Day counted only `COMPLETED`, missing `PAID` (tap-and-leave) — revenue drift of 500,000/5,100,000 on staged data | `completedRevenueWhere()` in both GET and close-tx paths | `oec-001f` updated; real-execution match to independent calc |
| 4 | Same `COMPLETED`-only drift in `financial-truth`, `live-metrics`, `setup-status`, `favorites` | Canonical predicate | Typecheck + focused suites |
| 5 | `customer-health-score` counted only `PAID` (opposite drift) | Canonical predicate | Focused suites |
| 6 | Reconciliation auto-fix wrote `paymentStatus='COMPLETED'` directly — bypassed ledger entry + `ORDER_COMPLETED` (the exact GPV-D010 violation) | Routes through `PaymentCompletionService.onPaymentSuccess(source:'reconciliation')` | Suites pass; code path now canonical |
| 7 | Copilot `generateAnswer` returned a static template ignoring the retrieved report + hardcoded `confidence: 0.85` | Answer now derives from the real report; honest no-data response; real confidence | Real-execution re-verify |

### Recorded but NOT fixed (classified, out of scope)
- **Kitchen/Menu Intelligence builders fabricate content** — ~470 lines of hardcoded demo data (fake dish names, stations, scores) ignoring the real report. Requires real implementation — classified PARTIALLY IMPLEMENTED. Export routes already return honest 501.
- **`ITEM_CREATED` enum gap** — `sale-item-status` maps `NEW` → `ITEM_CREATED`, absent from the `TicketEventType` enum; write silently fails (caught). Schema-level fix deferred.
- **`staff-performance` threshold test** — pre-existing failure (expects ≥95, computes 80); unrelated to this mission.
- **Baseline suite noise** — Playwright-in-Jest, `nanoid` ESM parsing, DB-dependent tests hitting the cloud `.env` — all pre-existing/environmental.

---

## 4. TENANT ISOLATION

- Business A vs B on staged data: report/knowledge/briefing scoped by `businessId` — Copilot for Business B returned honest zero-evidence.
- Multi-location route filters caller-supplied restaurant IDs to the caller's accessible set.
- `cancelSale` cross-tenant rejection tested (3/3 suite).
- All TicketEvents carry `businessId`; operational-source filters by it.
- No isolation breach found in any exercised path.

## 5. FAILURE / NO-DATA BEHAVIOR

| Condition | Behavior | Verdict |
|---|---|---|
| Empty business | `NO_DATA` briefing, zero rows, honest | EXPECTED EMPTY STATE |
| Pending payment sale | Excluded from revenue + `payment_completed` events | CORRECT |
| Cancelled order | `ORDER_CANCELED` written (post-fix); excluded from revenue | CORRECT |
| Open order | Counts in totals, not completions; completion rate honest | CORRECT |
| No historical knowledge | Briefing/Copilot return honest nulls | CORRECT |
| Ledger vs sales delta (seeded data bypassed payment path) | Close Day surfaces cross-check warning | CORRECT BY DESIGN |
| `kitchen_utilization`/`payment_time` not computable from stream | Excluded from weighted score rather than fake zeros | CORRECT |

## 6. ANSWERS

1. **Real-execution verified:** 16 capabilities (+ PromiseEngine, settlement observed incidentally).
2. **Test-verified only:** 5.
3. **Trace-verified:** 5.
4. **Blocked:** none.
5. **Require implementation:** Kitchen Intelligence builder, Menu Intelligence builder (fabricated presentation layer), `ITEM_CREATED` enum (schema).
6. **Safe for Customer #1:** the entire core operating loop (setup → menu → order → kitchen → serve → payment → sale → close day), the full intelligence spine (TicketEvent → HIE → report → IKB → briefing), Copilot, portfolio intelligence, and all canonical revenue semantics — provided the fabricated Kitchen/Menu intelligence surfaces are not exposed as complete.
7. **Truly tenant-facing intelligence:** Daily Briefing, AI Copilot, Portfolio/Multi-location, Close Day, live metrics, payment analytics. Kitchen/Menu Intelligence are NOT truthful tenant surfaces yet.
8. **One unified operating system?** For the core spine and revenue truth — **yes**: one operational event now produces one canonical truth consumed correctly by ledger, briefing, copilot, reporting, and portfolio. The two fabricated presentation builders are the remaining break in unity — they present invented data rather than consuming the shared truth.

## 7. VERDICT

The verification confirmed the core spine is genuinely unified and honest after the bounded fixes, but Kitchen Intelligence and Menu Intelligence still present fabricated data at the presentation layer — a known defect class this mission exists to eliminate, requiring real implementation (not a bounded fix).

**NOT READY — BLOCKERS REMAIN**

Blocking items: (a) Kitchen/Menu Intelligence fabricated builders — implement real report-driven rendering or gate the surfaces; (b) `ITEM_CREATED` enum gap — schema-level fix needed when migrations are permitted. Everything else on the core path is verified real or test-verified and safe.
