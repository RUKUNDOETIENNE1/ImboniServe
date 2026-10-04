# INTELLIGENCE SPINE HARDENING & TRACE VERIFICATION REPORT

Baseline commit: `d3b0bb9 feat(intelligence): restore shared intelligence spine`
Mission type: audit-first hardening. No new consumers, no schema changes, no deployment.

---

## 1. Executive Summary

The restored spine was traced boundary-by-boundary from durable operational truth to the tenant UI.
The architecture claim holds: **TicketEvent + Sale are the only sources; HeartPulse is realtime-only;
ReplayEvent is not read by any production intelligence path.**

Nine defects were found and fixed; all are correctness/type-level, none required schema or
operational changes. The most significant:

- `calculateCompletionRate()` in the publishing stage hardcoded `canceled = 0`, so
  `serviceSummary.completionRate` was **always 100%** whenever any orders existed — a fabricated
  metric flowing into Daily Briefing and comparisons. Now counts real `order_completed` /
  `order_canceled` terminal events.
- `ServiceSummary` had no `completedOrders`/`cancelledOrders` fields while the briefing builder
  referenced them (broken + would have rendered `undefined`).
- `briefing-builder.ts` fabricated several tenant-facing values on the legacy generate route:
  hardcoded `restaurantName: 'Imboni Restaurant'`, `improvement: 10`, `avgPaymentTime: 120`,
  `peakHour: '12:30'`, `'Workload evenly distributed'`, `'No recovery needed'`,
  `'Similar to previous periods'`. All replaced with real report fields or honest
  insufficient-data statements.
- The multi-location generate route accepted caller-supplied `restaurantIds` as businessIds with
  no ownership check — a real cross-tenant read path. Now filtered to session-owned businesses.
- Kitchen/Menu/Multi-location/Copilot queried IKB with domain names (`'kitchen'`, `'menu'`,
  `'portfolio'`...) as `KnowledgeCategory` — categories IKB never stores, so historical context
  silently returned nothing. Category filters removed; also `PipelineContext` annotations that
  didn't match `getOrGenerateReport`'s `IntelligenceContext` signature, and Copilot's
  `query.filters.timeRange` (field doesn't exist) with a `durationMinutes`-less range.
- `DailyBriefingService` instantiated a dead, detector-less `createIntelligenceEngineV2()` —
  removed so no parallel non-registered path remains.

Verification: spine suite **20/20**, focused intelligence suites **9/9 (42 tests)**, full
`npm test` failures identical to baseline (18 suites / 71 tests — all pre-existing),
`npm run build` green with **392/392 pages**. No migration required. Not pushed, not deployed.

---

## 2. Actual Data-Flow Trace

```
Business activity (POS/QR ordering, kitchen, payments)
  │ writes
  ▼
TicketEvent  (durable ledger, append-only, per saleId)          [src/pages/api/...]
Sale         (money truth, paymentStatus)
  │ read-only, businessId-scoped
  ▼
operational-source.ts                                          [src/lib/intelligence/]
  • loadOperationalEvents({ businessId, timeRange }) — businessId REQUIRED
  • TicketEvent: where.sale.businessId + eventType ∈ REPLAYABLE_TICKET_EVENT_TYPES
    order by (createdAt, id), cap 10_000
  • Sale: where.businessId + paymentStatus ∈ {COMPLETED, PAID}
  • output: OperationalEvent[] ordered by (timestamp, id)
  ▼
getOrGenerateReport()                                          [integration-helper.ts]
  1. findFirst IntelligenceReport { businessId, type, reportingPeriod.start/end }
     → cache hit if closed period, or open period < 15 min old
  2. events.length === 0 → return null (no report, no knowledge)
  3. createOperationsEngine() = createIntelligenceEngineV2({ ...SERVICE_SCORING_CONFIG,
     registerDomain: registerOperationsDomain })
  ▼
HIE engine-v2 pipeline: ingest → normalize → analyze → publish [engine-v2.ts]
  • registerDomain registers detectors before analysis
  • report serialized with Map preservation (__type:'Map')
  ▼
IntelligenceReport persistence
  • deterministic id ir_<sha256(businessId|type|start|end)[:30]>
  • prisma.intelligenceReport.upsert on that id → race-safe, one row per logical report
  ▼
IKB ingestion → PrismaKnowledgeStore                            [knowledge/prisma-store.ts]
  • KnowledgeEntry.upsert on deterministic natural-id sha1(businessId|category|type|period|label)
  • defense-in-depth: embedded record.businessId must equal row.businessId
  ▼
Daily Briefing
  • pilot-view.ts: builds view from the SAME getOrGenerateReport path
  • GET /api/intelligence/daily-briefing?period=today|yesterday[&refresh=1]
    tenant from resolveBusinessContext(session) — never from request params
    roles: OWNER | MANAGER | ADMIN | SUPERVISOR
  ▼
/dashboard/daily-briefing — server-side auth+role gate, NO_DATA honesty, replay link
```

Consumers confirmed funneling through `getOrGenerateReport` (domain + persistence):
Daily Briefing (new pilot + legacy service), Kitchen Intelligence, Menu Intelligence,
Portfolio/Multi-location Intelligence, AI Copilot.

---

## 3. Operational Source Verification

File: `src/lib/intelligence/operational-source.ts`

| Check | Result |
|---|---|
| `businessId` mandatory | VERIFIED — throws without it; test asserts |
| Cross-tenant read possible | VERIFIED SAFE — TicketEvent scoped via `sale.businessId`, Sale via direct `businessId` |
| Deterministic ordering | VERIFIED — (createdAt, id) at query; (timestamp, id) on output |
| Sale mapping | VERIFIED — payment events derived only from completed Sales |
| Completed-revenue semantics | VERIFIED — uses `completedRevenueWhere()` = `{COMPLETED, PAID}` |
| Duplicate ledger rows → duplicate inputs | VERIFIED — each ledger row maps once; replayable-type filter excludes unmapped types; no dedup collapse of *distinct* events (correct — identical rows would be identical inputs, which is faithful to the ledger) |
| Timestamps preserved | VERIFIED — `createdAt`/`updatedAt` carried through verbatim |
| Missing optional data | VERIFIED — station/actor/item metadata guarded; `prepTimeSeconds` only from real PREPARING→READY pairs, never invented |
| Read-only | VERIFIED — no writes in the adapter |
| TicketEvent vs Sale contradiction | NOT AN ISSUE (documented) — the two answer different questions: TicketEvent = operational lifecycle, Sale = money. A sale can be COMPLETED-paid with no ORDER_COMPLETED ledger row (e.g. counter sale) and vice versa (order served, payment pending). The adapter reports both facts independently rather than reconciling — intentional; intelligence sees operational truth and revenue truth separately. `INGREDIENTS_CONSUMED`/`CONSUMPTION_REVERSED` exist in the Prisma enum but are excluded via `REPLAYABLE_TICKET_EVENT_TYPES` — verified by test. |

## 4. HIE Registration Verification

`operations-domain.ts` registered via `registerDomain` hook in `buildPipeline()`:

| Detector | Vocabulary | Reachable |
|---|---|---|
| DelayDetector | `PREPARING`→`READY` state pairs, 15 min | VERIFIED — fires in spine test |
| FailureRateDetector | `order_canceled`/`order_created`, ≥5% | VERIFIED |
| HighCompletionRateDetector | `order_completed`/`order_canceled`, 98% | VERIFIED — timestamps stamped for replay links |
| TopPerformerDetector | per-actor events | VERIFIED — timestamps stamped |
| DemandPatternDetector | `order_created` | VERIFIED |
| ProblemBasedRecommendationGenerator + DelayRecommendationRule | detected problems → actions | VERIFIED — prep-delay test asserts a delay recommendation |

Unreachable detectors: none found in the operations registration. Other domain detector classes
exist in the codebase for other contexts but are out of this spine's scope (NOT AN ISSUE).

Determinism: detectors consume the deterministically-ordered event stream; no wall-clock or
random inputs in detection. Timestamps: carried from evidence events (fixed in restoration;
re-verified). Tenant context: `context.businessId` flows through; detectors receive only that
business's events.

## 5. IntelligenceReport Verification

| Check | Result |
|---|---|
| Schema compatibility | VERIFIED — `data: Json`, `reportingPeriod: Json`, no migration needed |
| Tenant scope | VERIFIED — every lookup includes `businessId` |
| Cache lookup | VERIFIED — exact (business, type, period.start, period.end) |
| Open-period TTL | VERIFIED — open periods stale after 15 min regenerate |
| Empty input | VERIFIED — `null`, nothing persisted |
| Map serialization | VERIFIED — `__type:'Map'` round-trips |
| "One row per business/type/period" | VERIFIED — deterministic `ir_<hash>` id + `upsert`; concurrent `Promise.all` test collapses to one row. Application-level; no DB unique constraint exists, but the deterministic id makes the upsert race-safe (last-writer-wins on the same row, not duplicate rows) |
| Migration required | NO — existing schema suffices |

## 6. KnowledgeEntry Verification

`PrismaKnowledgeStore` on the existing `KnowledgeEntry` table:

| Check | Result |
|---|---|
| Durability across requests/processes | VERIFIED — fresh `createPersistentKnowledgeBase()` retrieves records written by a prior call (proven by test) |
| Natural-key dedup | VERIFIED — deterministic sha1 id; regenerating the same period produces zero new rows |
| Tenant isolation | VERIFIED — reads scoped by `businessId`; embedded-record tenant checked against row tenant |
| Serverless safety | VERIFIED — hydration bounded (`take` limits), no process-global state assumed |
| `clear()` | VERIFIED — throws; no destructive bulk delete path |
| Migration required | NO |
| Remaining risk (documented) | DEFERRED — natural-key inputs don't include a consumer tag; two records with identical labels in the same period+tenant+type could collide. Same-report re-ingestion is the dominant case and dedups correctly; cross-consumer label collision is theoretical and would lose at most a duplicate-labeled record. No schema change justified today. `storeMany` is sequential upserts, not transactional — partial ingest possible on crash; acceptable since re-running is idempotent. |

## 7. Daily Briefing Verification

| Check | Result |
|---|---|
| Service consumes shared spine | VERIFIED — `DailyBriefingService.retrieveReport` → `getOrGenerateReport`; pilot-view likewise |
| API auth | VERIFIED — `resolveBusinessContext()` from session |
| Role authorization | VERIFIED — OWNER/MANAGER/ADMIN/SUPERVISOR |
| Tenant scoping | VERIFIED — businessId from session, never request params |
| No-data behavior | VERIFIED — `NO_DATA` status, no fabricated insight |
| Refresh behavior | VERIFIED — `?refresh=1` forces regeneration (open-period semantics) |
| Historical knowledge | VERIFIED — persisted IKB consumed |
| `getBriefingById` | VERIFIED — `findFirst({ id, businessId })` (fixed in restoration; re-verified) |
| Other bare-ID paths | VERIFIED — pilot API exposes no bare report-ID lookup; legacy `getBriefingById`-style queries all require `businessId` |
| UI truthfulness | VERIFIED — page labels source as shared intelligence; replay links point at Service Replay with real timestamps; evidence descriptions shown without inventing per-item links |
| Older daily-briefing routes | VERIFIED — `/app/api/daily-briefings/generate` delegates to `DailyBriefingService` → same spine; the dead detector-less `this.hie` field was removed (FIXED) |

## 8. Tenant-Isolation Verification

Scoped to the restored spine + immediate dependencies:

| Path | Result |
|---|---|
| `operational-source` queries | VERIFIED — businessId mandatory |
| `IntelligenceReport` cache read/write | VERIFIED — businessId always in where |
| `PrismaKnowledgeStore` reads/writes | VERIFIED — businessId + embedded-record check |
| `/api/intelligence/daily-briefing` | VERIFIED — session-derived tenant |
| Legacy `getBriefingById`, report list queries | VERIFIED — businessId required |
| Kitchen/Menu services | VERIFIED — businessId from request (routes bind session upstream) |
| AI Copilot | VERIFIED — `currentRestaurant` is session-bound; message text cannot inject restaurant IDs |
| **Multi-location `/generate`** | **FIXED** — caller-supplied `restaurantIds` are per-business read scopes; now intersected with `prisma.business.findMany({ ownerId: session.user.id })` ∪ `session.user.businessId`; empty intersection → 403 |

Limitation documented: `Business` has no `organizationId` column (the schema's
`ContactOrganization` is a CRM contact grouping, not a business grouping). Owner-scoping is the
fail-closed correct choice given the schema; a future org→business relation can relax it.
Cross-tenant fixture tests (`bizA`/`bizB`/`bizC`) assert isolation in the spine suite.

## 9. Idempotency Verification

| Scenario | Result |
|---|---|
| Run 1 → Run 2 same period | VERIFIED — cache hit, zero new rows |
| Forced regeneration | VERIFIED — same row updated via deterministic-id upsert |
| Concurrent generation | VERIFIED — `Promise.all` produces one row (test) |
| Knowledge re-ingestion | VERIFIED — `knowledge.size` unchanged after repeated runs |
| Two businesses, same period | VERIFIED — separate tenant-scoped reports and knowledge |
| Consumer overlap (briefing + kitchen reading same period) | NOT AN ISSUE — report cache keys include `type`; knowledge natural keys dedup on content identity, not consumer |

## 10. Empty-Data Verification

| Condition | Result |
|---|---|
| No TicketEvents / no Sales / no completed revenue | VERIFIED — `getOrGenerateReport` → `null`; no report, no knowledge |
| Events but no detector fires | VERIFIED — report persists with empty problems/highlights; honest |
| Knowledge absent | VERIFIED — queries return `total: 0` |
| Daily Briefing with no data | VERIFIED — `NO_DATA` state, no fabricated content |
| Legacy builder placeholders | FIXED — fabricated values removed (see §17) |

## 11. Revenue Semantics Verification

`completed-revenue.ts`: `{COMPLETED, PAID}`; excludes PENDING/INITIATED/FAILED/EXPIRED/
CANCELLED/REFUNDED. Surfaces audited: Payment Analytics, Close Day, ReportService, Dashboard
Stats, Menu Performance, Peak Hours, CRM, Staff Performance — each migration matches that
metric's intent (money counted only when actually received). No accidental semantic drift found.
VERIFIED, preserved unchanged.

## 12. HeartPulse / TicketEvent Separation

VERIFIED — HeartPulse is realtime broadcast only (Pusher). No spine code reads HeartPulse as
history. `TicketEvent` is the durable source; `IntelligenceReport`/`KnowledgeEntry` are the
durable intelligence outputs. The architecture guard test enforces this.

## 13. ReplayEvent References

- Production intelligence code reads `prisma.replayEvent`: **none** (guard test asserts).
- `src/lib/service-replay/transformer.ts` legitimately retains `REPLAYABLE_TICKET_EVENT_TYPES`
  as the shared event-vocabulary map — replay presentation, not intelligence input.
- The `ReplayEvent` model/table remains for compatibility. Removing it is a future migration
  decision — DEFERRED, out of this mission's scope.

## 14. Test Infrastructure Verification

- HIE-family suites run under `npm test` via Jest roots + `tests/utils/vitest-shim.ts`.
  VERIFIED — they execute (not merely configured): spine suite 20/20 including new
  cancellation-rate and concurrent-upsert cases.
- `tests/utils/empty-prisma.ts` prevents service tests touching a real DB. VERIFIED.
- Full `npm test`: **18 suites failed / 71 tests failed / 2816 passed** — identical counts to
  the pre-restoration baseline reproduced on a clean worktree; zero regressions from this work.
  Failures classify as: pre-existing product failures (component copy assertions,
  staff-performance scoring expectations, cron schedule expectations) and infrastructure
  (nanoid ESM parse, `vi.mock` outside vitest shim coverage, Playwright tests inside Jest,
  legacy root `test-*.ts` scripts with stale imports — visible under `tsc` only, not Jest).
  None are intelligence-related.

## 15. Build Verification

`npm run build` — **green**. Compiled successfully; **392/392** static pages generated including
`/api/intelligence/daily-briefing` and `/dashboard/daily-briefing`.
Filtered `tsc --noEmit` on all touched files: clean. Remaining `tsc` noise (analysis.ts:123
`problemThresholds` typing, app-route session `role`/`organizationId` fields, root `test-*.ts`
stale imports) is pre-existing on untouched files and was present before this mission.

## 16. Defects Found

| # | Defect | Severity | Status |
|---|---|---|---|
| 1 | `completionRate` always 100% (`canceled = 0` hardcoded) | correctness | FIXED |
| 2 | `ServiceSummary` missing `completedOrders`/`cancelledOrders`; briefing-builder referenced them | correctness/type | FIXED |
| 3 | briefing-builder fabrications: `'Imboni Restaurant'`, `improvement:10`, `avgPaymentTime:120`, `peakHour:'12:30'`, `'Workload evenly distributed'`, `'No recovery needed'`, fake `historicalComparison` strings | correctness (tenant-facing truth) | FIXED |
| 4 | Multi-location `/generate`: caller-chosen `restaurantIds` used as businessId without ownership check | tenant isolation | FIXED |
| 5 | Kitchen/Menu/Portfolio/Copilot passed domain names as `KnowledgeCategory` → historical context silently empty | correctness | FIXED |
| 6 | `PipelineContext` annotations on `IntelligenceContext`-shaped objects (4 services) | type | FIXED |
| 7 | Copilot `query.filters.timeRange` (nonexistent field) + `durationMinutes`-less TimeRange | type/correctness | FIXED |
| 8 | Dead detector-less `this.hie` in `DailyBriefingService` | architecture honesty | FIXED |
| 9 | `explicitTimeRange` rejected zero-length ranges (`end <= start`); degenerate but not inverted | error handling | FIXED (`end < start`) |
| — | `analysis.ts:123` `problemThresholds` type mismatch | type | DEFERRED (pre-existing, untouched) |
| — | App-route session typing (`role` vs `roles`, `businessId`/`organizationId` on session user) | type | DEFERRED (pre-existing; runtime uses claims correctly) |
| — | Root `test-*.ts` scripts with stale imports | test infra | DEFERRED (pre-existing, outside suite) |
| — | KnowledgeEntry natural-key lacks consumer tag | edge | DEFERRED (documented §6) |
| — | `INGREDIENTS_CONSUMED`/`CONSUMPTION_REVERSED` not replayable | — | NOT AN ISSUE (intentional exclusion) |

## 17. Fixes Made

All changes confined to proven defects; no style/renaming/new architecture.

- `pipeline/stages/publishing.ts` — real `completedOrders`/`cancelledOrders` counted from
  normalized events; `calculateCompletionRate(completed, canceled)` = share of terminal orders
  completed (matches `HighCompletionRateDetector` semantics; open orders excluded from both sides).
- `pipeline/types.ts` — `ServiceSummary` gains optional `completedOrders`, `cancelledOrders`
  (plus existing optional `averagePaymentTimeSeconds`, `peakHour` now actually consumed).
- `daily-briefings/briefing-builder.ts` — snapshot uses real fields; fabrications removed or
  replaced with honest insufficient-data values.
- `daily-briefings/dashboard-builder.ts` — `restaurantName` falls back to businessName;
  `improvement` rendered only when present.
- `daily-briefings/types.ts` — `restaurantName?`, `improvement?` (briefing + card) made optional
  to allow honest omission.
- `daily-briefings/service.ts` — dead `this.hie` removed.
- `integration-helper.ts` — `explicitTimeRange()` added; inverted-range check corrected.
- `kitchen-intelligence`, `menu-intelligence`, `multi-location-intelligence`, `ai-copilot`
  services — `IntelligenceContext` typing, explicit-range period handling, valid/no IKB category
  filters, copilot time-range resolver (`period` whitelist → `date` day → today).
- `app/api/multi-location-intelligence/generate/route.ts` — restaurantIds intersected with
  caller-owned businesses; 403 on empty intersection.
- `tests/intelligence/intelligence-spine.test.ts` — +completion-rate regression test;
  +explicitTimeRange and date-control cases (from earlier in the mission).
- kitchen/menu service tests — wording aligned with honest behavior.

## 18. Remaining Risks

- **Report cache key exactness**: cache hits require byte-identical period bounds; callers using
  different labels but same bounds are normalized via ISO strings — verified. Two callers with
  *different* types over the same period create separate rows by design.
- **Knowledge natural-key collision**: same-labeled records in same tenant/period/type merge;
  acceptable today, revisit if distinct consumers need same-labeled distinct records.
- **`storeMany` non-transactional**: crash mid-ingest leaves partial knowledge; re-run heals it
  (idempotent upserts).
- **Org-level multi-tenant reads**: `Business`↔organization relation absent from schema; the
  multi-location route is owner-scoped only. If org-scoped business groups are a real feature,
  schema support is needed — flagged, not implemented.
- **Global IKB statistics/export** hydrate a bounded global set — bounded but cross-tenant in
  memory within a single call; used only by owner-scoped callers today.
- Pre-existing failures (18 suites) and `tsc` noise on untouched files remain as baseline.

## 19. Recommended Next Phase

1. **Controlled rehearsal (not in this mission)**: seed a disposable staging business with a real
   service day, run `/api/intelligence/daily-briefing?period=today`, eyeball the briefing, and
   confirm one `IntelligenceReport` row + dedup'd `KnowledgeEntry` rows.
2. Decide the `ReplayEvent` table's fate as a standalone migration decision.
3. Only then consider the deferred consumers (Kitchen/Menu UIs, Copilot UI, scheduled briefings,
   Guardian) — each now has a truthful spine to consume.
4. If org-scoped multi-location becomes a feature, add a real `Business`↔organization relation
   first; do not widen the route filter without it.

---

### Verdict

The success criterion holds: a real operational event becomes an intelligence input; HIE
interprets it; results persist (`IntelligenceReport`) and survive across requests
(`KnowledgeEntry`); the Daily Briefing consumes persisted intelligence; tenants see only their
own; re-running does not create uncontrolled duplicates — and it all reads the same
TicketEvent/Sale truth that powers ImboniServe. The two fabrications that existed
(completionRate≡100%, briefing placeholders) are removed.
