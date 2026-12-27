# CONTROLLED INTELLIGENCE REHEARSAL REPORT

Date: 2026-10-05
Follows: `INTELLIGENCE-SPINE-HARDENING-REPORT.md` (commits `d3b0bb9`, `4ec1b2f`)
Result: **READY FOR CAPABILITY VERIFICATION** (two defects found and fixed during the rehearsal)

---

## 1. Environment used

**Not production.** The configured `.env` Supabase project holds real tenant data
(`indabocafe1`, `Nyama Cafe Kigali`, `Test Restaurant`) — the mission rules prohibit
seeding disposable data with production credentials, so it was **not touched**.

Safe environment created instead:

- `initdb` + `pg_ctl` on the already-installed local PostgreSQL 16
- Disposable instance on `127.0.0.1:5433`, trust auth, data dir `C:\Dev\_rehearsal_pg`
- `npx prisma db push` created a fresh schema (`imboni_rehearsal`) — no migration applied
  anywhere, production schema untouched
- Rehearsal scripts hard-refuse to run unless `DATABASE_URL` points at the disposable DB

`prisma/seed.ts` was evaluated and rejected: it `deleteMany`s every table — unsafe even
against a dev database.

## 2. Disposable business used

| Entity | Value |
|---|---|
| Business | `INTELLIGENCE REHEARSAL — DISPOSABLE` (`cmuv337pw00044vb54cv85ztb`) |
| Empty control business | `INTELLIGENCE REHEARSAL — EMPTY` (`cmuv337qo00074vb5uub5dy9b`) |
| Users | owner / waiter / chef, created fresh, all scoped to the disposable business |
| Station / Table / MenuItem | Kitchen (KITCHEN), table 1, "Rehearsal Burger" |

Rows were created with the same field shape `TicketEventService.recordEvent` writes
(idempotencyKey + sequenceNumber); `createdAt` was set explicitly because the service
does not accept historical timestamps. No intelligence output was manufactured — only
operational truth (TicketEvent + Sale rows) was staged.

## 3. Service-day data generated

8 orders inside today's Africa/Kigali business day (`2026-10-04T22:00Z` → `2026-10-05T21:59:59Z`):

| Order | Lifecycle | Prep | Payment |
|---|---|---|---|
| 1–4 | CREATED→ROUTED→PREPARING→READY→DELIVERED→COMPLETED | ~6 min | COMPLETED (cash) |
| 5 | full lifecycle | **32 min** (delay) | COMPLETED |
| 6 | CREATED→PREPARING→**ORDER_CANCELED** | — | CANCELLED |
| 7 | CREATED→PREPARING (still open) | — | PENDING |
| 8 | full lifecycle | ~5 min | **PAID** (MoMo) — exercises the second canonical status |

**43 TicketEvent rows, 8 Sale rows.**

## 4. TicketEvent evidence

DB count after seed: `ticketEvents = 43` for the staging business; lifecycle states
(`newState` = ACTIVE/PREPARING/READY/DELIVERED/COMPLETED/CANCELED) match what the
detectors consume.

## 5. Sale/payment evidence

`operational-source` produced exactly **6 payment_completed events** of 500,000 cents:
orders 1–5 (COMPLETED) + order 8 (PAID). Order 6 (CANCELLED) and order 7 (PENDING)
were correctly excluded — canonical completed-revenue semantics confirmed on real rows.

## 6. Operational-source evidence

`loadOperationalEvents` returned **49 events**, deterministically ordered, types:

```
order_created 8 · item_routed 8 · item_preparing 8 · item_ready 6 ·
item_delivered 6 · order_completed 6 · order_canceled 1 · payment_completed 6
```

`prepTimeSeconds: 360` correctly derived on `item_ready` (ledger-derived, not invented).
No event belonging to another business appeared.

## 7. HIE detector evidence

| Detector | Fired | Evidence |
|---|---|---|
| DelayDetector (PREPARING→READY > 15 min) | YES — `prep_delay`, severity high, "1 orders experienced delays", 7 evidence refs | order 5's 32-min prep |
| FailureRateDetector (cancel/created > 5%) | YES — `order_cancellation_rate`, "High failure rate detected: 12.5%" | 1/8 = 12.5% — exact math |
| HighCompletionRateDetector (≥98%) | correctly did NOT fire | 6/7 terminal = 85.7% < 98% — honest |
| TopPerformerDetector | YES — highlight with real timestamp | waiter attribution |
| DemandPatternDetector | ran | 8 order_created |
| Recommendation generator + delay rule | YES — "Optimize workflow to reduce delays" (high) | bound to prep_delay |

## 8. IntelligenceReport evidence

Persisted row: `ir_a1e5d801119b0ec9771ff033f560f1` (deterministic id), type
`daily_briefing`, `evidenceCount: 49`, `businessId` = disposable business only.

Stored `data.serviceSummary`:

```json
{ "totalOrders": 8, "totalEvents": 49, "completedOrders": 6,
  "cancelledOrders": 1, "completionRate": 85.71428571428571,
  "staffCount": 1, "stationCount": 1, "issueCount": 2, "highlightCount": 1 }
```

Stored `data.overallScore.dimensions` (after fix — see §14):

```json
[{ "id":"prep_time","score":100,"value":610 },
 { "id":"service_time","score":100,"value":850 },
 { "id":"completion_rate","score":90,"value":85.71 }]
→ overall 97
```

Math verified against staged data: prep_time avg = (4×360 + 1920 + 300)/6 = 610s → 100
(≤720s benchmark); service_time avg 850s → 100 (≤1800s); completion 85.7% → score 90
(vs 95% benchmark); weighted (25+25+18)/0.70 ≈ **97**. Evidence entries inside the
report carry the real TicketEvent ids and timestamps.

## 9. KnowledgeEntry persistence evidence

3 rows (`ik_…` deterministic ids), all `category: observation`, businessId-scoped to the
disposable business (prep_delay, cancellation-rate, top_performer observations).
**Fresh `createPersistentKnowledgeBase()` instance read all 3** — proves durability
beyond the generating call, i.e. serverless-safe.

## 10. Daily Briefing evidence

`getDailyBriefingView({ businessId, period: 'today' })` — the exact function the API
calls after session auth — returned `status: OK`:

- `source: { operationalEvents: 49, origin: 'TicketEvent+Sale' }` — honest provenance label
- summary mirrors persisted report (8 orders / 49 events / 2 issues / 1 highlight)
- `knowledge.totalRecords: 3` with real recent titles
- `confidence: 0.643` — real, computed (see §14 fix)
- `averageJourneyMinutes: null`, `peakHour: null` — **honest nulls, not fabricated**
- problem/highlight evidence items carry real event ids + timestamps

The API's auth/role layer (`resolveBusinessContext`, OWNER/MANAGER/ADMIN/SUPERVISOR)
was verified in the hardening mission; this run verified the data path beneath it.

## 11. Idempotency evidence

| Run | Reports | Knowledge |
|---|---|---|
| First generation | 1 row | 3 rows |
| Same period re-run (cache hit) | still 1, same row | still 3 |
| `forceRegenerate` on open period | still 1 row (updated in place) | still 3 |

In-memory `metadata.id` (`intel_…_timestamp`) differs per regeneration, but the
**persisted row id `ir_…` is deterministic** — that's the correct semantic (ephemeral
analysis artifact vs durable row). Concurrent-run safety verified in the spine test
(`Promise.all` → 1 row).

## 12. Tenant-isolation evidence

- Empty business: `loadOperationalEvents` → 0 events; report count 0; knowledge count 0;
  `getDailyBriefingView` → `NO_DATA`.
- Empty business's IKB query returns `total: 0` — cannot see the disposable business's
  knowledge. All reads scoped by `businessId`.

## 13. No-data / failure behavior

- Empty business → `NO_DATA`, zero reports, zero knowledge. **No fabrication.**
- Open order (7) correctly excluded from completion math (not terminal) and from revenue.
- Uncomputable dimensions (`kitchen_utilization`, `payment_time`) are **absent** from
  the score — not reported as fake zeros.
- Journey vocabulary (`order_confirmed`, `kitchen_started`, `payment_started`,
  `session_closed`) isn't emitted by the operational stream → journey metrics surface
  as honest `null`/0 rather than invented values.

## 14. Defects discovered during rehearsal — FIXED

Two real defects were found **because** the rehearsal ran real data:

1. **`overallScore` permanently 0.** `DomainEngines` never exposed the ScoringEngine to
   `registerDomain`, so no dimension calculators were ever registered — every report for
   every consumer scored 0. Fixed: `DomainEngines.scoring` added, `buildPipeline` passes
   the engine, `registerOperationsDomain` registers `AverageTimeCalculator`s
   (`PREPARING→READY`, `ACTIVE→COMPLETED`) and a `CustomCalculator` for `completion_rate`
   matching `ServiceSummary` terminal-only semantics. Uncomputable dimensions stay
   unregistered — excluded from the weighted score instead of reporting fake values.
   New spine test asserts real dimension ids and `overall > 0`.

2. **`confidence` permanently 0.** `buildContext` hardcoded
   `dataQuality: {0,0,0}` while `calculateDataQuality()` computed real values that were
   discarded — and scoring multiplies confidence by it. Fixed: the real computed
   `dataQuality` is now attached to `normalizedContext`. Confidence now shows 0.64
   (honest — order-level events legitimately lack stationId, so completeness < 1).

Both fixes are wiring only — no detector business logic changed, no new detectors,
no schema changes. Guarded by new/updated spine tests (21/21 pass).

### Semantic notes (not defects)

- `staffCount: 1` — `staffId` means the order's responsible FoH staff (table-assigned
  waiter); the chef's actions are captured via `actorId`. Order-level staff attribution
  by design; TopPerformer therefore attributes to the waiter — consistent.
- Forced regeneration re-issues the in-memory report id but updates the same durable
  `ir_` row — correct.

## 15. Any discrepancies

| Discrepancy | Disposition |
|---|---|
| `averageServiceTimeSeconds: 0` / `averageJourneyMinutes: null` | Honest absence — CustomerJourneyAnalyzer vocabulary doesn't exist in TicketEvent stream. DEFERRED: mapping journey stages to the real vocabulary is a later consumer-quality task, not a spine defect. |
| Kitchen/utilization & payment-time dimensions absent from score | By design after fix — uncomputable inputs stay out of the weighted mean. |
| `staffCount` excludes kitchen actors | Semantic choice (see §14); `actorId` still carries per-event actor. |

## 16. Readiness

| Criterion | Verdict |
|---|---|
| A. Code path verified | YES — 21/21 spine tests, 59/59 focused suite |
| B. Real staged data verified | YES — 43 TicketEvents + 8 Sales on disposable Postgres |
| C. Persisted intelligence verified | YES — `ir_` row + 3 `ik_` rows, fresh-instance retrieval |
| D. Tenant-visible intelligence verified | YES — briefing view OK, real evidence/confidence/knowledge, honest nulls |
| E. Re-run/idempotency verified | YES — 1 report row, knowledge constant across cache-hit and forced regen |
| F. Failure/NO_DATA verified | YES — empty business: 0 events, NO_DATA, 0 rows written |

**Verdict: READY FOR CAPABILITY VERIFICATION.**

The spine now derives truthful, tenant-scoped, persisted, idempotent intelligence from
the same TicketEvent/Sale operational truth — proven end-to-end against a real database.

## Cleanup / artifacts

- Rehearsal Postgres still running on `127.0.0.1:5433` for inspection; safe to delete
  `C:\Dev\_rehearsal_pg` and stop with `pg_ctl -D C:\Dev\_rehearsal_pg\data stop`.
- Scripts kept under `scripts/_rehearsal_*.ts` (all hard-guarded to the disposable DB).
- Nothing pushed, deployed, or written to production.
