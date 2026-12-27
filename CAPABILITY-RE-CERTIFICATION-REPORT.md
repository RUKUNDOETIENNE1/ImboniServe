# CAPABILITY RE-CERTIFICATION REPORT

Mission: full re-certification of the repaired system after commit `7cd6c98`
(Capability Blocker Resolution). No new features. All verification executed
against the disposable PostgreSQL rehearsal DB at `127.0.0.1:5544`
(`imboni_rehearsal`). No production contact, no deploy, no push.

Baseline: `CAPABILITY-VERIFICATION-REPORT.md` (commit `325c0ce`), whose final
verdict was `NOT READY — BLOCKERS REMAIN` on two items: fabricated
Kitchen/Menu builders and the `ITEM_CREATED` schema gap.

One small corrective change was made during this re-certification and committed
separately as `c2e649d`: the kitchen overview prep average previously fell back
to `0` when `serviceSummary.averagePrepTimeSeconds` was absent even though real
per-dish prep measurements existed in evidence events. It now falls back to the
event-derived mean — a truthfulness fix, not a new capability.

## Environment / state audit

- `git show 7cd6c98 --stat`: all 12 expected files present (kitchen + menu
  report-builders, types, dashboard-builders, sections, export, sale-item-status,
  truthfulness test, blocker script, report). Working tree clean of unrelated
  modifications except pre-existing `dist/` build artifacts (not committed).
- Rehearsal DB live on `:5544`; fixtures: `INTELLIGENCE REHEARSAL — DISPOSABLE`
  (real staged service day) and `INTELLIGENCE REHEARSAL — EMPTY` (control).

## Evidence matrix

### Unified operational + intelligence spine

| Capability | Trigger | Real pathway exercised | Actual result | Status |
|---|---|---|---|---|
| Order creation | `SalesService.createSale` | Real service call on disposable DB | Sale row persisted, server-priced | PASS — REAL EXECUTION |
| Kitchen dispatch | `KitchenDispatchService.dispatchToKitchen` | Real service call | Station routing, `ORDER_CREATED`, `ITEM_ROUTED`, PromiseEngine SLA, HeartPulse signal | PASS — REAL EXECUTION |
| Item lifecycle | `SaleItemStatusService.transition` | Real transitions PREPARING→READY→DELIVERED | `ITEM_PREPARING`/`ITEM_READY`/`ITEM_DELIVERED` ledger rows | PASS — REAL EXECUTION |
| Payment completion | `PaymentCompletionService.onPaymentSuccess` | Real service call | Atomic: Sale COMPLETED + PaymentTransaction SUCCESS + FinancialLedger PAYMENT_SUCCESS + `ORDER_COMPLETED` | PASS — REAL EXECUTION |
| Cancellation | `cancelSale` | Real service call | Sale CANCELLED + `ORDER_CANCELED` event | PASS — REAL EXECUTION |
| TicketEvent ledger | All of the above | DB read after real pathway | `ORDER_CREATED:11, ITEM_ROUTED:11, ITEM_PREPARING:11, ITEM_READY:9, ITEM_DELIVERED:9, ORDER_COMPLETED:9, ORDER_CANCELED:4, PROMISE_CREATED:3` | PASS — REAL EXECUTION |
| operational-source → HIE | `getOrGenerateReport` | Real events loaded for staged business | 14 orders, 9 completed, 4 cancelled, 69.23% — exact ledger math | PASS — REAL EXECUTION |
| IntelligenceReport persistence | Two consecutive `getOrGenerateReport` calls | DB row count before/after | 5 → 5 → 5 rows; no duplicates | PASS — REAL EXECUTION (idempotent) |
| KnowledgeEntry / IKB | Report generation | DB count | 5 durable tenant-scoped rows; stable across regeneration | PASS — REAL EXECUTION |
| HeartPulse | Dispatch/promise events | Observed publish during real pathway | Realtime signal only; not a durable source (architecture preserved) | PASS — REAL EXECUTION |

### Kitchen Intelligence (repaired)

| Check | Result |
|---|---|
| Real pathway | `KitchenIntelligenceService.generateReport` → success on staged business |
| Station names | `Kitchen` — the only real staged station |
| Dish names | `Rehearsal Burger` — the only real staged item |
| Scores / confidence | operationalScore 92, confidence 0.592 — from real report |
| Orders / prep | ordersProcessed 14, station prep 610s (measured), overview prepAvg falls back to event mean when summary omits it |
| Demo leakage | `DEMO-VALUE LEAK: NONE`, `UNKNOWN DISH LEAK: NONE` (string-scan of full report payload) |
| Empty business | `success: false` — "No intelligence report available" |
| Cross-tenant | `getReportById(A.reportId, B.businessId)` → `NULL` (×3 reports) |
| Tenant-visible | Export route unchanged (honest 501); components dormant; report payload is fully derived |
| Status | **PASS — REAL EXECUTION** |

### Menu Intelligence (repaired)

| Check | Result |
|---|---|
| Real pathway | `MenuIntelligenceService.generateReport` → success on staged business |
| Popular items | `["Rehearsal Burger"]` |
| Most-ordered count | `Rehearsal Burger: 11` — matches `ITEM_ROUTED` ledger count (11) |
| Cancelled dishes | `[]` — honest empty (staged data has order-level cancellations, no item-level) |
| Confidence / evidence | 0.592 / 76 evidence events |
| Old fabricated dishes | Grilled Ribeye, House Burger, Pasta Carbonara, Fish of the Day, Lamb Chops, French Fries, House Salad — **none present** (string-scan of full payload) |
| Unsupported claims | modification analysis, cancellation reasons, historical trends — honest empty states |
| Empty business | `success: false` — "No intelligence report available" |
| Status | **PASS — REAL EXECUTION** |

### ITEM_CREATED / event flow

| Check | Result |
|---|---|
| Prisma enum | `ITEM_CREATED` absent from `TicketEventType` (verified via `pg_enum` on live DB) |
| Real pathway expectation | `DELIVERED → NEW` correctly rejected: `INVALID_TRANSITION` |
| Birth state | Items created `NEW` at dispatch; `ITEM_ROUTED` is the operational event |
| Silent failure | Removed — dead `NEW → ITEM_CREATED` mapping deleted; `→ NEW` writes no event rather than throwing into a swallowed catch |
| Ledger completeness | Full lifecycle present without `ITEM_CREATED` (see ledger counts above) |
| Migration | None required; none run |
| Status | **PASS — REAL EXECUTION** |

### Financial truth

| Check | Result |
|---|---|
| Canonical revenue predicate | `{COMPLETED, PAID}` → 6,150,000 cents / 9 sales on staged data |
| COMPLETED-only drift check | Would return 5,650,000 / 8 — misses the real `PAID` sale of 500,000; canonical predicate correctly includes it |
| Close Day | Real query returns 6,150,000 / 9 — exact match to independent aggregate |
| Ledger cross-check | PAYMENT_SUCCESS total 3,150,000 vs sale truth 6,150,000 — delta honestly surfaced (seeded sales predate canonical path) |
| Status | **PASS — REAL EXECUTION** |

### AI Copilot

| Check | Result |
|---|---|
| Real pathway | `processMessage` → real answer |
| Grounded answer | "14 orders, 9 completed, 4 cancelled (completion rate 69.2%)… Rehearsal Waiter handled 43 operations" — matches ledger exactly |
| Confidence | 0.592 (real report confidence), not hardcoded |
| Empty business | Honest no-data answer, confidence 0, zero evidence |
| Tenant isolation | B sees 0 evidence; no A data leaks |
| Status | **PASS — REAL EXECUTION** |

### Daily Briefing

| Check | Result |
|---|---|
| Real pathway | `getDailyBriefingView({businessId, period:'today'})` |
| Real values | status OK, source `TicketEvent+Sale`, 76 operational events, score 92, dimensions (prep 100, service 100, completion 73), real problems/highlights with event evidence |
| Honest nulls | `averageJourneyMinutes: null`, `peakHour: null` — no fabricated values |
| Empty business | `status: NO_DATA`, zero events, empty arrays, zero knowledge |
| Status | **PASS — REAL EXECUTION** |

### Tenant isolation (all real execution)

| Check | Result |
|---|---|
| B reads A's IntelligenceReport rows | `getReportById` → `NULL` for 3/3 tried |
| B operational events | 0 events; cross-tenant leak count 0 |
| B kitchen/menu reports | honest failure, no data |
| B briefing | `NO_DATA` |
| B copilot | honest no-data, 0 evidence |
| B knowledge | 0 rows |
| Status | **PASS — REAL EXECUTION** |

### Idempotency

| Check | Result |
|---|---|
| Report regeneration ×2 | IntelligenceReport rows 5→5→5; no duplicates |
| Knowledge persistence | 5 rows stable after second generation |
| Operational transitions | Deterministic idempotency keys (`status-${key}`, `completed-${saleId}`, `cancelled-${saleId}`); ledger counts exact |
| Status | **PASS — REAL EXECUTION (DB evidence)** |

### Empty / failure behavior

| Check | Result |
|---|---|
| Kitchen — empty business | `success: false`, honest error |
| Menu — empty business | `success: false`, honest error |
| Briefing — empty business | `NO_DATA`, empty arrays |
| Copilot — empty business | Honest no-data message, confidence 0 |
| Invalid transition | `DELIVERED → NEW` → `INVALID_TRANSITION` thrown, fails safely |
| Status | **PASS — REAL EXECUTION** |

## Regression results

- Focused touched-area suites (kitchen-intelligence, menu-intelligence,
  sale-item-status, intelligence spine, ai-copilot, daily-briefings):
  **79 tests, all pass** — including the new truthfulness regression suite.
- Full suite: **18 failed suites / 71 failed tests out of 126 / 2903** —
  improved vs. baseline (~20/79 at `325c0ce`). Every failure is a known
  pre-existing baseline issue (component text assertions in COO/CEO/CMO/
  founder dashboards, nanoid ESM, Playwright-in-Jest, currency/fx/VAT/commission
  calculation baselines, staff-performance threshold, service-replay timing
  flake, guardian-scheduler, formatDateTimeRW, seating/order edge cases,
  founder-partner `vi.mock`, vercel-cron). `payment-lifecycle` passed this run
  (earlier failure was transient cloud-DB connectivity).
- **Zero new failures in any touched area.**

## Build result

`npm run build`: **green** — compiled successfully, 392/392 static pages, no
errors. (First attempt hit a transient Windows file-lock on the Prisma engine;
clean retry succeeded.)

## Remaining known limitations (not blockers)

- Kitchen/Menu React components remain dormant (no route imports them) — a
  product-surfacing decision, not a truthfulness defect; the report payloads
  they would render are now fully real.
- `service-intelligence v2` reports `No events found` on the staged period —
  it consumes legacy ReplayEvents rather than the operational-source adapter;
  pre-existing, out of scope.
- Pre-existing typecheck noise (`itemStatus: ItemStatus | null` at
  `sale-item-status.service.ts:420`, stale root-level `test-*.ts` scripts)
  exists on baseline; untouched behavior, not a regression.

---

READY FOR FULL WORKFLOW SIMULATION
