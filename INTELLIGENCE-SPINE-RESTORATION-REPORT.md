# Intelligence Spine Restoration Report

Scope: restore the existing intelligence architecture so it consumes the same operational
truth that already powers ImboniServe. Baseline: `UNIFIED-OPERATING-SYSTEM-VERIFICATION-REPORT.md`.
See `INTELLIGENCE-SPINE-ARCHITECTURE.md` for the target architecture this implements.

No schema migrations were required. No production data, flags, or infrastructure were touched.
No payment providers were activated. Replay, Guardian, CRM, Loyalty, BNR/FX and DIE were
preserved and are untouched in behavior.

---

## 1. Executive Summary

The intelligence layer was disconnected at one point: every HIE consumer read the
`ReplayEvent` table, which has no writers and 0 rows. This mission re-pointed the existing
consumers at the real durable ledger (`TicketEvent`) plus completed `Sale` rows through a
single read adapter, made report output durable in the existing `IntelligenceReport` table,
made IKB durable on the existing `KnowledgeEntry` table, and mounted one tenant-facing
consumer (Daily Briefing) on top.

The chain `TicketEvent + Sale → operational source → HIE → IntelligenceReport →
KnowledgeEntry → Daily Briefing → tenant UI` is implemented and covered by tests.
No second event ledger was created; `ReplayEvent` is no longer referenced by any consumer.

---

## 2. What Was Already Working (preserved)

- Operational spine: QR order → dispatch → kitchen → serve → payment completion → sale →
  CRM/loyalty → Close Day, all on shared tenant-scoped data.
- `TicketEvent` durable ledger with writers, sequence numbers, idempotency.
- Service Replay UI and Guardian/Promise Engine on `TicketEvent`.
- HIE six-stage pipeline (normalization → analysis → scoring → explanation →
  recommendation → publishing), evidence registries, replay links.
- `IntelligenceReport` and `KnowledgeEntry` Prisma models.
- Feature-flag and plan-entitlement infrastructure.

## 3. What Was Disconnected

- `ReplayEvent` table: no writers, 0 production rows — yet it was the input source for
  HIE, AI Copilot, Daily Briefings and the Kitchen/Menu/Multi-location services.
- `IntelligenceReport`: 0 production rows; HIE output was never persisted.
- IKB: in-memory `Map` rebuilt per call; `KnowledgeEntry` had no readers/writers.
- Payment Analytics filtered `paymentStatus = 'PAID'`, which only tap-and-leave writes;
  normal completed sales (`COMPLETED`) were invisible.
- HIE-family test suites imported `vitest` (not installed) and sat outside the Jest roots —
  all 14 failed to load, so the intelligence layer had no CI coverage.
- HeartPulse documentation described it as an event backbone/store while it is a
  Pusher broadcast layer only.

## 4. Changes Made

### Revenue truth (Phase 1)
- New `src/lib/revenue/completed-revenue.ts`: `COMPLETED_PAYMENT_STATUSES = ['COMPLETED','PAID']`,
  `completedRevenueWhere()` (Prisma fragment) and `isCompletedRevenueSale()` (in-memory).
- Applied to: `ReportService`, `/api/analytics/payments`, `/api/analytics/menu-performance`,
  `/api/analytics/peak-hours`, `/api/dashboard/sales-chart`, `/api/dashboard/stats`.
- Metric-specific semantics (e.g. outstanding/unpaid views) were intentionally left alone.

### Read adapter (Phases 2–3)
- New `src/lib/intelligence/operational-source.ts`: tenant-scoped, read-only adapter that
  loads `TicketEvent` (types Replay can faithfully represent — exported as
  `REPLAYABLE_TICKET_EVENT_TYPES` from `src/lib/service-replay/transformer.ts`), derives
  per-item prep duration from the same logic Replay uses, and appends payment context
  events from completed `Sale` rows. Output: ordered `OperationalEvent[]` for HIE.
- New `src/lib/intelligence/operations-domain.ts`: registers the existing generic
  detectors (`DelayDetector`, `FailureRateDetector`, `HighCompletionRateDetector`,
  `TopPerformerDetector`, `DemandPatternDetector`, `ProblemBasedRecommendationGenerator`)
  against the operational vocabulary. Explicit thresholds in `OPERATIONS_THRESHOLDS`.
- `engine-v2` gained an optional `EngineConfig.registerDomain` hook — the generic engine
  previously analysed but detected nothing because no detectors were ever registered.
- `integration-helper.getOperationalEvents()` now delegates to the adapter. No consumer
  references `ReplayEvent` storage anymore.

### Durable intelligence (Phases 4–5)
- `integration-helper.getOrGenerateReport()`: cache lookup → HIE → persist → ingest.
  Returns `null` on empty input — no fabricated insight.
- `cacheReport()` / `getCachedReport()`: idempotent persistence on `IntelligenceReport`,
  one row per (businessId, type, period) — regeneration updates in place. Reports for
  still-open periods are reused only within a 15-minute TTL.
- `src/lib/intelligence/knowledge/prisma-store.ts`: durable `IKnowledgeStore` on
  `KnowledgeEntry`, with `knowledgeNaturalId()` for deterministic dedup. The existing
  in-memory `KnowledgeStore` remains the default for unit tests; consumers opt into
  durability via `createPersistentKnowledgeBase()`.

### Tenant pilot (Phase 7)
- `src/lib/daily-briefings/pilot-view.ts`: view model over the shared spine only.
- `GET /api/intelligence/daily-briefing?period=today|yesterday`: session-scoped
  `businessId`, role-gated (OWNER/ADMIN/MANAGER/SUPERVISOR), honest `NO_DATA` state.
- `src/pages/dashboard/daily-briefing.tsx`: tenant page; nav entry under OPERATIONS for
  OWNER/ADMIN/MANAGER/SUPERVISOR.
- `DailyBriefingService` switched to the persistent KB and `getBriefingById` now requires
  `businessId` (was previously fetchable by bare id across tenants).

### Test infrastructure (Phase 6 / §16)
- `jest.config.ts`: added `<rootDir>/src/lib` to roots and `__tests__` to testMatch;
  mapped `vitest` → `tests/utils/vitest-shim.ts` and `@tests/*` → `tests/*`.
- `tests/utils/vitest-shim.ts`: minimal vitest API on top of Jest.
- `tests/utils/empty-prisma.ts`: guard so HIE-family suites can never touch a real DB;
  imported by the patched suites.
- New `tests/intelligence/intelligence-spine.test.ts` (17 tests) and
  `tests/unit/revenue/completed-revenue.test.ts`.
- Fixture corrections: the two service-intelligence e2e demos simulated "complete order
  lifecycles" but never emitted `order_completed`; added. Both domain highlight detectors
  now stamp `timestamp` from their evidence so replay links resolve.

### Documentation
- `INTELLIGENCE-SPINE-ARCHITECTURE.md`: the canonical spine, diagram, and guardrails
  against a second event ledger.
- HeartPulse header comments corrected: realtime pulse, not durable storage.

## 5. Final Architecture

```
Operational truth          TicketEvent (durable ledger) + Sale / SaleItem / Customer
Realtime pulse             HeartPulse (Pusher) — unchanged, broadcast only
Read adapter               operational-source.ts  (tenant-scoped, read-only)
Intelligence               HIE engine-v2 + operations-domain detectors
Persisted output           IntelligenceReport (idempotent per business/type/period)
Persistent knowledge       IKB → KnowledgeEntry via PrismaKnowledgeStore
Tenant surface             Daily Briefing (first pilot consumer)
```

## 6. Revenue / Payment Truth

One definition: a sale is completed revenue iff `paymentStatus IN ('COMPLETED','PAID')`.
`COMPLETED` is written by `PaymentCompletionService` (normal path, also sets `isPaid` and
`status`); `PAID` is written by tap-and-leave finalization. PENDING/INITIATED/FAILED/
EXPIRED/CANCELLED/REFUNDED are never revenue; refunds stay tracked separately. Payment
completion behavior itself was not changed.

## 7. TicketEvent → HIE Adapter

`operational-source.ts` requires an explicit `businessId`, filters `TicketEvent` to
Replay-mappable types in timestamp/sequence order, computes prep seconds from
PREPARING→READY transitions, and appends one payment-context event per completed Sale
(amount, method, timestamp). Mapping is deterministic and documented in the file header.

## 8. HIE Verification

`tests/intelligence/intelligence-spine.test.ts` proves: TicketEvent+Sale mapping,
prep-time derivation, payment amount propagation, tenant isolation, `businessId`
required, time-window filtering, report generation, delay detection → recommendation,
and honest no-data behavior.

## 9. IntelligenceReport Persistence

One row per (businessId, report type, reporting period); regeneration updates in place.
Open periods re-verify after 15 min; closed periods are served from the store.
Verified by spine tests (idempotent persist, retrieve across calls).

## 10. IKB Persistence

`PrismaKnowledgeStore` writes/reads `KnowledgeEntry`, tenant-scoped, with natural-key
dedup so re-ingestion cannot explode the table. Reports are ingested after every
generation; `queryHistoricalKnowledge` / timeline / has-happened-before helpers now run
against the durable store.

## 11. Daily Briefing Tenant UI

`/dashboard/daily-briefing` + `/api/intelligence/daily-briefing`. Shows period summary
(orders, events, staff, stations, journey time, peak hour), score, highlights, problems,
recommendations with evidence, and recent knowledge — or an explicit "no operational data
yet" state. `?refresh=1` forces regeneration.

## 12. Tenant Isolation

- Adapter requires `businessId`; spine test proves cross-tenant data cannot leak.
- Briefing API takes `businessId` from the session (`resolveBusinessContext`), never from
  query params.
- `IntelligenceReport` reads/writes are always filtered by `businessId`; `getBriefingById`
  now scopes by business (this was a real cross-tenant read bug — fixed).
- `KnowledgeEntry` queries always include `businessId`.

## 13. Tests

- `tests/intelligence/intelligence-spine.test.ts`: 17/17 pass.
- `tests/unit/revenue/completed-revenue.test.ts`: covers COMPLETED, PAID, unpaid/draft,
  failed, cancelled, refunded and partial semantics.
- HIE-family suites now run under `npm test` (jest): service-intelligence v2 16/16,
  daily-briefings, kitchen/menu/multi-location, ai-copilot suites all pass.
- Full suite: 104 suites pass. The 18 failing suites were re-run against a clean worktree
  of HEAD (`201b1b1`) and **fail identically there** — all pre-existing (guardian
  scheduler cron, a11y, payment VAT, FX stale fixture, operating centers, etc.).
  Zero regressions from this mission.

## 14. Build Verification

`npm run build` passes: 392/392 pages generated, including the new
`/dashboard/daily-briefing` page and `/api/intelligence/daily-briefing` route.

## 15. Remaining Gaps

- Other consumers (AI Copilot, Kitchen/Menu Intelligence) share the spine through the
  same helpers but have no tenant UI mounted — by design.
- Daily Briefing generates on-demand; there is no scheduled generation yet.
- Guardian remains flag-gated (`guardian_v1` absent in prod) — untouched intentionally.
- `IntelligenceReport`/`KnowledgeEntry` rows only appear once real operational data
  exists; nothing was seeded.
- Typecheck has many pre-existing errors outside this scope (build config skips it).

## 16. Deferred Consumers

Kitchen Intelligence UI, Menu Intelligence UI, AI Copilot UI, multi-location/portfolio
views, cross-business benchmarking, and scheduled briefing generation are all deferred —
each is now a consumer of the finished spine rather than new infrastructure.

## 17. Risks

- HIE runs on-demand per request; for long periods with many events this is CPU-bound in
  the web process. The 15-min open-period cache mitigates; scheduled generation is the
  planned fix.
- `registerDomain` is opt-in; a future consumer that forgets it will get analysis but no
  problems/highlights. `createOperationsEngine()` is the documented entry point.
- Legacy report routes may still define revenue differently for metric-specific reasons —
  canonical predicate adopted where the meaning is "completed revenue".

## 18. Recommended Next Mission

1. Mount Kitchen Intelligence on the spine (its service already consumes it).
2. Scheduled Daily Briefing generation (cron) + notification.
3. Decide Guardian's relationship to the shared spine before enabling `guardian_v1`.
4. Sweep remaining report surfaces onto `completedRevenueWhere()` where semantics match.

---

## Status Summary

### COMPLETED
- Canonical completed-revenue predicate + Payment Analytics fix (and 5 other surfaces).
- TicketEvent+Sale read adapter; all HIE consumers off the empty `ReplayEvent` table.
- `IntelligenceReport` persistence (idempotent, tenant-scoped, TTL-aware).
- Durable IKB on `KnowledgeEntry` (opt-in; in-memory retained for tests).
- Daily Briefing tenant pilot (API + page + nav), honest NO_DATA.
- `getBriefingById` cross-tenant read fix.
- HIE-family tests under Jest; spine integration tests; revenue tests.
- HeartPulse documentation corrected; architecture document written.
- Build green (392 pages); no test regressions vs. HEAD baseline.

### PARTIALLY COMPLETED
- Consumers wired through shared helpers but without UI (kitchen/menu/copilot).
- Full suite green except 18 suites that already fail at HEAD (pre-existing).

### DEFERRED
- Other intelligence UIs, scheduled generation, Guardian enablement, benchmarking.

### BLOCKED
- None. No schema change was needed; all required models already existed.
