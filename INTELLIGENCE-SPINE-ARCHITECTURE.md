# Intelligence Spine Architecture

**Rule of this document:** ImboniServe has ONE event ledger and ONE intelligence spine. Do not add a second event store, a second report store, or a second knowledge store. Extend the pieces below.

```
 BUSINESS ACTIVITY (QR order, kitchen, waiter, payment)
        │
        ▼
 OPERATIONAL TRUTH ── Sale · SaleItem · PaymentTransaction · Customer
        │                       (money, items, customers — tenant-scoped by businessId)
        ├──► TicketEvent  ◄── durable, append-only event LEDGER
        │        │            (idempotency keys, sequence numbers, tenant via Sale.businessId)
        │        ├──► Service Replay   (UI)
        │        ├──► Promise Engine → Guardian
        │        │
        │        ▼
        │   INTELLIGENCE READ ADAPTER   src/lib/intelligence/operational-source.ts
        │   (TicketEvent + completed Sales → OperationalEvent[]; read-only, no copy, no new table)
        │        │
        │        ▼
        │   HIE   src/lib/intelligence  (pipeline: normalise → analyse → score → explain → recommend → publish)
        │        │   operations domain registered in operations-domain.ts
        │        ▼
        │   IntelligenceReport   (one row per business / type / period; regenerated in place)
        │        │
        │        ▼
        │   IKB   KnowledgeEntry (durable, tenant-scoped, deterministic id → re-ingest upserts)
        │        │
        │        ▼
        │   TENANT SURFACES   Daily Briefing (pilot)  → future: Copilot, Kitchen/Menu Intelligence …
        │
        └──► HeartPulse (Pusher)  ◄── REALTIME pulse only: KDS / waiter / customer UIs. Not stored.
```

## 1. Operational truth
`Sale`, `SaleItem`, `PaymentTransaction`, `Customer`. Everything else derives from these.
"Completed revenue" has ONE definition: `src/lib/revenue/completed-revenue.ts` (`paymentStatus ∈ {COMPLETED, PAID}`). Use `completedRevenueWhere()`; never hand-write `status`/`paymentStatus` literals in reports.

## 2. TicketEvent (durable ledger)
Written only through `TicketEventService`. Read by Replay, Guardian/Promise Engine and the intelligence adapter. It does not (yet) contain payment/sale/customer events; those are *derived* from `Sale` by the adapter. If HIE ever genuinely needs a payment event in the ledger, extend `TicketEventType` — do not create another table.

## 3. HeartPulse (realtime pulse)
`src/lib/heart-pulse` publishes to Pusher channels for live UIs. It is fire-and-forget and non-durable. Never read from it for analytics.

## 4. Intelligence read adapter
`loadOperationalEvents({ businessId, timeRange })` (pure mapping: `buildOperationalEvents`).

| Source | → OperationalEvent |
|---|---|
| `TicketEvent.eventType` (Replay-representable types only) | `type = eventType.toLowerCase()` (HIE analysers match substrings: `ready`, `preparing`, `completed`) |
| `TicketEvent.createdAt` | `timestamp` (ISO) |
| `Sale.orderNumber`, `saleId`, table, waiter, customer | `orderId`, `orderNumber`, `tableId/Number`, `staffId/Name`, `customerId` |
| `Station` | `stationId/Name` |
| `previousState/newState` (ItemStatus) | `previousState/newState` (used by delay detection) |
| ITEM_READY − (PREPARING ∥ ACCEPTED ∥ ROUTED) for the same item | `data.prepTimeSeconds` (derived, never stored) |
| completed `Sale` (canonical predicate) | `payment_completed` (+ `data.amountCents`), time = `PaymentTransaction.paidAt` ∥ `Sale.updatedAt` |
| `INGREDIENTS_CONSUMED`, `CONSUMPTION_REVERSED`, `GUARDIAN_*` | excluded (not representable) |

Always tenant-scoped (`sale.businessId`), ordered by `(timestamp, id)`.

## 5. HIE
Generic engine + `operations-domain.ts` which registers the existing generic detectors (prep delay, cancellation rate, completion highlight, top performer, demand pattern, delay recommendation) with explicit thresholds (`OPERATIONS_THRESHOLDS`). Without a registered domain HIE detects no problems/highlights.

## 6. IntelligenceReport
`getOrGenerateReport()` in `integration-helper.ts`: exact (business, type, period) cache; open periods reused for 15 minutes; regeneration updates the same row. Returns `null` for empty input — nothing is fabricated.

## 7. IKB / KnowledgeEntry
`createPersistentKnowledgeBase()` → `PrismaKnowledgeStore` (`knowledge/prisma-store.ts`). Full `KnowledgeRecord` in `content`, source report + evidence in `sources`, deterministic id (`knowledgeNaturalId`) so re-ingesting a period upserts. Reads hydrate the existing in-memory IKB indexes per business, so IKB query semantics are unchanged. `createKnowledgeBase()` with no options stays in-memory for unit tests.

## 8. Tenant surfaces
Daily Briefing: `GET /api/intelligence/daily-briefing` → `getDailyBriefingView()` → `/dashboard/daily-briefing` (OWNER/MANAGER/ADMIN/SUPERVISOR).

## 9. Future consumers (connect, don't rebuild)
AI Copilot, Kitchen Intelligence, Menu Intelligence, Multi-location Intelligence, Guardian (SHADOW mode reading reports). They already call `getOperationalEvents` / `getOrGenerateReport`, so they now receive real data; remaining work is UI mounting and their own gaps (see INTELLIGENCE-SPINE-RESTORATION-REPORT.md).

## Don'ts
- Do not write to `ReplayEvent` or read from it (table is unused; slated for removal in a separate, approved migration).
- Do not query Sale/TicketEvent directly from intelligence code — go through the adapter.
- Do not count revenue with ad-hoc filters.
- Do not persist knowledge/reports anywhere except `KnowledgeEntry` / `IntelligenceReport`.
