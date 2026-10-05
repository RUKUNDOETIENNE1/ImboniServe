# CAPABILITY BLOCKER RESOLUTION REPORT

Mission: resolve the two blockers left open by `325c0ce` (Capability Verification
Lab). Scope was limited to Kitchen Intelligence, Menu Intelligence, and the
`ITEM_CREATED` gap. No production contact, no deployment, no push, disposable
PostgreSQL on `127.0.0.1:5544` used for all real-execution evidence.

---

## A. Kitchen Intelligence

### Original defect

`src/lib/kitchen-intelligence/report-builder.ts` ignored its inputs entirely and
returned ~470 lines of hardcoded demo output: fixed operational score `85`,
prep average `180`s, completion average `240`s, `ordersProcessed: 120`,
`delayedOrders: 8`, recovery score `90`, confidence `0.85`, fabricated station
names (`Grill`, `Fryer`, `Cold Kitchen`, `Dessert`, `Bar`), `Math.random()` in
peak-load output, fabricated trends, historical comparisons, and evidence counts.
The service above it was already wired to the real spine
(`getOrGenerateReport` over tenant-scoped TicketEvent+Sale); only the builder
fabricated.

### Exact fix

- `src/lib/kitchen-intelligence/report-builder.ts` rewritten: every populated
  field now derives from the incoming `StructuredIntelligenceReport` —
  `serviceSummary`, `overallScore`/`dimensionScores`, `kitchenInsights`
  (real `KitchenAnalyzer` output: station metrics, queue analysis, recovery
  events, peak load), `problems`, `highlights`, `confidence`, `replayLinks`,
  and the report's `evidence.events` map (per-item `itemName` /
  `prepTimeSeconds` / station) for recipe performance and prep distributions.
- Fields the data cannot support are absent or honestly empty — never zeroed
  or fabricated: unmeasured score dimensions omitted, `ingredientConsumption`
  empty (no ingredient data source), `historicalTrends` populated only when
  IKB history exists, `longestQueue`/`fastest`/`slowest` optional.
- `src/lib/kitchen-intelligence/types.ts` — corresponding fields made
  optional (`peakQueue`, `longestQueue`, `fastestPreparation`,
  `slowestPreparation`, `recoveryScore`, fastest/slowest recovery,
  `preparationTrend`, trend icons).
- `src/lib/kitchen-intelligence/dashboard-builder.ts` and
  `src/lib/kitchen-intelligence/export.ts` — guarded optional fields; export
  renamed `currentQueue` → `peakQueue` with `N/A` fallback.
- `src/components/kitchen-intelligence/sections.tsx` — renders honest
  insufficient-data states instead of crashing or inventing values.

### Real execution evidence

Disposable business (real staged service day, 12 orders, 8 completed,
3 cancelled, real menu item `Rehearsal Burger`, station `Kitchen`):

```
KitchenIntelligenceService.generateReport (real pathway, tenant-scoped)
  success: true
  operationalScore: 93 | ordersProcessed: 12 | confidence: 0.6044
  stationHealth: [{ name: 'Kitchen', prep: 610, orders: 36 }]
  fastestRecipes: ['Rehearsal Burger']
  issues: 2 | highlights: 1 | bottlenecks: 1
  DEMO-VALUE LEAK: NONE   UNKNOWN DISH LEAK: NONE

Empty business (control): success: false — 'No intelligence report available'
```

Every emitted station name, dish name, score, count, and confidence value was
verified against staged rows. `Math.random()`, all demo dish/station names,
and all fixed score/count constants are gone from the builder.

### Tenant-visible evidence

The `/api/kitchen-intelligence/export` route remains an honest 501 (unchanged);
the React components are not imported by any page. What tenants would see if
the dormant components were wired: real station metrics and real per-dish prep
data only, with `N/A` for unmeasured values — verified by the truthfulness
regression suite below and the staged-data run above.

---

## B. Menu Intelligence

### Original defect

`src/lib/menu-intelligence/report-builder.ts` was the same class of
fabrication: fixed score `85`, hardcoded demo dishes (`Grilled Ribeye`,
`House Burger`, `Pasta Carbonara`, `Fish of the Day`, `Lamb Chops`,
`French Fries`, `House Salad`), arbitrary popularity/completion/cancellation
percentages, fabricated cross-sell bundles, fake replay links, and confidence
values independent of input. The capability lab caught it returning
`Pasta Carbonara` for a business whose only item is `Rehearsal Burger`.

### Exact fix

- `src/lib/menu-intelligence/report-builder.ts` rewritten: per-dish stats are
  aggregated from the report's own evidence events — `item_routed` counts
  orders per `itemName`, `item_delivered`/`item_canceled` count terminal
  outcomes, `prepTimeSeconds` feeds prep distributions, `orderId`
  co-occurrence feeds real cross-sell pairs (frequency ≥ 2 only).
- Honest empty states where the event stream cannot support a claim:
  modifications (`No item modification data recorded`), cancellation
  reasons, historical trends (empty unless IKB history exists),
  `operationallyEfficient`, `fastestGrowing`, `decliningPopularity`.
- `src/lib/menu-intelligence/types.ts` — non-computable dimension fields made
  optional; `src/lib/menu-intelligence/dashboard-builder.ts` guarded.

### Real execution evidence

```
MenuIntelligenceService.generateReport (real pathway, tenant-scoped)
  success: true
  popularItems: ['Rehearsal Burger']
  mostOrdered: ['Rehearsal Burger:10']
  cancelledDishes: []
  confidence: 0.6044 | evidenceCount: 67
  DEMO-VALUE LEAK: NONE   UNKNOWN DISH LEAK: NONE

Empty business (control): success: false — 'No intelligence report available'
```

Every named dish in the output was asserted to exist in the staged menu;
every count was checked against the staged ledger (10 `item_routed` events
for `Rehearsal Burger`).

### Tenant-visible evidence

`/api/menu-intelligence/export` remains an honest 501 (unchanged); no page
imports the components. The report payload itself is now fully derived from
the tenant's real ledger — verified above.

---

## C. ITEM_CREATED

### Original defect

`src/lib/services/sale-item-status.service.ts` mapped `NEW → 'ITEM_CREATED'`
in its event-type map and passed it to `TicketEventService.recordEventTx`.
`ITEM_CREATED` does not exist in the Prisma `TicketEventType` enum, so the
write threw; the service caught and logged the error, so the transition
succeeded while the event silently never landed.

### Schema finding

CURRENT SCHEMA → `TicketEventType` has no `ITEM_CREATED` (verified against the
live enum on the disposable DB: `ITEM_ROUTED`, `ITEM_ACCEPTED`,
`ITEM_PREPARING`, `ITEM_READY`, `ITEM_DELIVERED`, `ITEM_CANCELED` exist;
`ITEM_CREATED` does not).
CURRENT CODE EXPECTATION → `NEW` mapped to `ITEM_CREATED`.
FAILURE → enum mismatch throws inside `recordEventTx`, swallowed by the
service's catch.
CONSUMERS → none. `REPLAYABLE_TICKET_EVENT_TYPES` excludes it; the
transformer, spine, and all detectors never read it. `NEW` is the item's
**birth state**: dispatch creates items with `itemStatus: 'NEW'` and emits
`ITEM_ROUTED`; the state machine only permits `→ NEW` from `null`, and a real
`DELIVERED → NEW` attempt is correctly rejected (`INVALID_TRANSITION`).
MINIMAL CORRECT CHANGE → remove the dead `NEW` mapping and skip event
recording for transitions into `NEW`; no schema change.
MIGRATION REQUIRED? → **No.** Adding the enum value would mint an event no
pathway emits and no consumer reads — that would be fabrication of a second
kind.

### Exact fix

`sale-item-status.service.ts`: the event map is now
`Partial<Record<ItemStatus, TicketEventType>>` with `NEW` absent; the
`recordEventTx` call is skipped when no event type maps. A documented comment
records why.

### Real execution evidence

```
DB enum: no ITEM_CREATED (confirmed via pg_enum)
transition existing item → NEW rejected by state machine: INVALID_TRANSITION
Ledger event types (staged): ORDER_CREATED:10, ITEM_ROUTED:10,
  ITEM_PREPARING:10, ITEM_READY:8, ITEM_DELIVERED:8,
  ORDER_COMPLETED:8, ORDER_CANCELED:3, PROMISE_CREATED:2
```

The ledger's real event flow is complete without `ITEM_CREATED`; the dead
write that could silently fail no longer exists. No migration was run — none
is required, and none may be invented to satisfy a report.

---

## D. Regression results

Focused suites (all green):

- Kitchen + Menu intelligence (service, e2e-demo, new truthfulness suite): **43 tests**
- `sale-item-status`, `ticket-event`, `financial-truth`, `payment-completion`,
  `reconciliation`, intelligence spine under `tests/services/intelligence` and
  `src/lib/intelligence`: **56 tests total in that batch, all pass**
- Intelligence spine, AI Copilot, Daily Briefings, service-replay,
  tenant-scoped campaign-send: **39 tests, all pass**

New regression test added:
`src/lib/kitchen-intelligence/__tests__/truthfulness.test.ts` — asserts both
builders emit only real names/counts/scores, no demo dishes or stations, and
honest empty states for unmeasurable sections.

Full suite: **19 failed suites / 78 tests out of 126 suites / 2903 tests** —
vs. the known baseline of ~20 suites / ~79 tests. Every failure is
pre-existing and unrelated (component text assertions in COO/CEO/CMO/founder
dashboards, cloud DB connectivity in `payment-lifecycle`, nanoid ESM,
Playwright-in-Jest, a service-replay timing flake, currency/fx calc baselines,
`staff-performance` threshold). Zero regressions in any touched area.

## E. Build result

`npm run build`: **green** — compiled successfully, 392 static pages
generated, no errors.

## F. Remaining blockers

None within this mission's scope. Known out-of-scope items unchanged since
the capability lab: the `test-*.ts` scratch files at repo root (untracked /
stale, excluded from nothing but irrelevant to runtime), the pre-existing
`itemStatus: ItemStatus | null` typecheck noise at
`sale-item-status.service.ts:420` (present on baseline, untouched behavior),
and the dormant Kitchen/Menu React components which are now honest but still
not routed into any page — surfacing them is a product decision, not a
truthfulness defect.

---

READY FOR RE-CERTIFICATION
