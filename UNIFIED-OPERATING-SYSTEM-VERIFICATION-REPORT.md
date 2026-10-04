# UNIFIED OPERATING SYSTEM + TENANT INTELLIGENCE VERIFICATION — IMBONISERVE

**Mode:** audit-only. No source edits, no commits/pushes/deploys, no schema or production-data writes. Production DB access was read-only counts. One throwaway read-only script was left untracked: `scripts/_uos_readonly_counts.ts` (plus earlier `_c1_*` scripts).
**Baseline:** branch `main`, HEAD `201b1b1`. The user's own edits to `DashboardLayout.tsx` (CRM/Staff Performance/Smart Dining Slips nav) are the same entries committed in `201b1b1`.

---

## 1. Executive Summary

ImboniServe is **a strong, genuinely integrated operational system with a disconnected intelligence layer on top.**

- The *operating spine* (QR order → dispatch → kitchen → serve → payment completion → sale → customer/loyalty → close-day) is **one connected, tenant-scoped chain** built on shared tables and services (`Sale`, `TicketEvent`, `PaymentCompletionService`, `KitchenDispatchService`).
- The *documented intelligence spine* (Heart Pulse → HIE → IKB → Copilot/Briefings/Kitchen/Menu intelligence) **is not connected to live business activity**. Its input table (`ReplayEvent`) has **no writers anywhere in the codebase and 0 rows in production**; its output stores are an in-process `Map` (IKB) and tables with **0 rows** (`IntelligenceReport`, `KnowledgeEntry`). Its UI components are **not mounted on any tenant page**; several of its API routes are 501 stubs; its tests are written for `vitest` (not installed) and excluded from the project's jest config.
- What tenants actually see as "intelligence" comes from **several parallel raw-SQL/Prisma pipelines** (Reports, Close Day, Menu Performance, Peak Hours, CRM RFM, Staff Performance, Service Replay on `TicketEvent`, Guardian/Promise engine) — each computing from `Sale` independently, with **inconsistent revenue definitions**.

Also found: **no paid sale has ever completed in production** (Sale: 7 rows, 0 `COMPLETED`/`isPaid`), so the entire payment-completion → revenue → loyalty → CRM chain is code-verified and unit-tested but **unverified in production**.

## 2. Final Verdict — "Is ImboniServe actually a unified operating system?"

**Operationally: yes. Intelligently: not yet.** It is a unified *operations* platform and a *federation* of separate analytics/intelligence verticals, not (yet) a single shared intelligence spine. The "BUSINESS ACTIVITY → HEARTPULSE → HIE → IKB → TENANT VALUE" chain breaks at its **first** link (Heart Pulse does not persist or feed anything).

## 3. Architecture Map (actual, as traced)

```
BUSINESS ACTIVITY (QR / waiter / kitchen / payment)
   │
   ├─► Sale, SaleItem, PaymentTransaction, Customer  ◄── canonical truth (Prisma, tenant-scoped by businessId)
   │        │
   │        ├─► TicketEvent (append-only ledger; 34 rows prod, 0 for C#1)   ◄── written by KitchenDispatch,
   │        │        │                                                          SaleItemStatus, kitchen/update-status,
   │        │        │                                                          PromiseEngine, Guardian
   │        │        ├─► Service Replay API+UI  (REAL, tenant UI, roles, nav)
   │        │        └─► Guardian / Promise Engine (ServicePromise 6 rows; GuardianCase 0; mode OFF)
   │        │
   │        ├─► Reports / Close Day / Menu Perf / Peak Hours / Payments / CRM / Staff Perf   (parallel raw queries)
   │        ├─► PaymentCompletionService ─► GuestRecognition ─► CustomerService + LoyaltyService (PointsLedger)
   │        └─► DIE (separate vertical: ScannedDocument → OCR → anomalies → reconciliation)
   │
   ├─► Pusher (ephemeral realtime)  = what "Heart Pulse" actually is  → KDS/Waiter/Customer UIs only
   │
   ╳  ReplayEvent table (0 writers, 0 rows) ─► getOperationalEvents ─► HIE pipeline ─► IntelligenceReport(0) / IKB(in-memory Map)
                                                      └─► Copilot, Daily Briefings, Kitchen/Menu/Multi-location Intelligence
                                                            (services + app-router APIs + unmounted components; no tenant page)
```

## 4. Operational Spine

| Step | Exists | Code path | Persisted | Tenant-scoped | Next layer consumes | UI | Verified |
|---|---|---|---|---|---|---|---|
| QR scan / public menu | yes | `/api/public/menu` | n/a | yes (branchId) | order page | `/order` | UAT |
| Draft/confirm | yes | `public/order/draft|confirm` → `qr-order.service` | Sale, SaleItem | yes | dispatch | `/order` | UAT |
| Customer capture | **conditional** | `qr-order.service` upserts `Customer` **only if phone supplied** | Customer | yes | payment completion | — | C#1 has 1 Customer |
| Kitchen dispatch | yes | `KitchenDispatchService.dispatchToKitchen` | TicketEvent (ORDER_CREATED, ITEM_ROUTED), ServicePromise; Pusher | via sale | Replay, Guardian | Kitchen/KDS | UAT |
| Item status / serve | yes | `SaleItemStatusService`, `kitchen/update-status`, `waiter/pickup|deliver-order` | TicketEvent; Pusher + HeartPulse (waiter only) | yes | Replay | Kitchen/Waiter | UAT |
| Payment completion | yes | `PaymentCompletionService.onPaymentSuccess` (sets `status=COMPLETED`, `paymentStatus=COMPLETED`, `isPaid=true`, ledger, kitchen dispatch, `GuestRecognition.onOrderCompleted`) | Sale, PaymentTransaction, PointsLedger | yes | Reports, CRM, loyalty | Sales | **0 completed sales in prod** |
| Sale → Close Day | yes | `reports/close-day` (`paymentStatus: COMPLETED`) | — | yes | owner | `/dashboard/close-day` | code only |
| CRM / Loyalty | yes | below | Customer, PointsLedger | yes | CRM UI | CRM/Loyalty | code only |
| **Heart Pulse** | **no persistence** | `heart-pulse/publisher.ts` → Pusher only | **no** | channel by businessId | none (UI sockets) | — | n/a |
| **HIE → IKB → Reports/Replay/AI** | components exist | needs `ReplayEvent` | **nothing writes it** | — | — | **none** | **BREAKPOINT** |

**First point at which the unified chain stops being real: Heart Pulse (step "HEARTPULSE") — it is a realtime broadcast, not a durable event store, and nothing downstream reads it.** (The real durable ledger is `TicketEvent`; Replay and Guardian use it, HIE does not.)

## 5. Heart Pulse Verification — **C. PARTIALLY CONNECTED** (as realtime bus); **E. DISCONNECTED** (as intelligence source)

- Implementation: `src/lib/heart-pulse/{event-catalog,publisher,index}.ts`. `publishHeartPulseEvent` wraps `pusherTrigger`; **no DB write, no queue**; optional in-call retries (default 0); if `PUSHER_APP_ID` is unset `triggerEvent` silently returns (`pusher-server.ts`).
- Real callers of `publishHeartPulseEvent`: `waiter/pickup-order`, `waiter/deliver-order`, `guardian.service`, `promise-engine.service`, `cron/guardian`, `cron/promise-evaluation` (scheduler ticks). **Order creation/status events do not use Heart Pulse** — `KitchenDispatchService` and `kitchen/update-status` call raw `triggerEvent`. The `EventOwnership` registry claims otherwise (documentation drift).
- Architecture doc (`lib/intelligence/ARCHITECTURE.md`) says Heart Pulse "records all events… provides event replay". Implementation does not. State: none; durability: none; failure: swallowed/logged.
- Tenant visible: only indirectly (live KDS/waiter updates). Whether Pusher is configured in Vercel production is **unverified** (no access to Vercel env).

## 6. HIE Verification — **E. DISCONNECTED** (works on synthetic input; no live input)

- Code: `src/lib/intelligence/{engine,engine-v2,pipeline/*,scoring,problems,root-causes,recommendations,…}` — a deterministic 6-stage pipeline.
- Input: `getOperationalEvents()` → `prisma.replayEvent.findMany(...)`. **`ReplayEvent` has zero writers** (`grep` for `replayEvent.create*` = none; no raw SQL; no scripts). Production: **0 rows**.
- Output: `getOrGenerateReport()` caches to `IntelligenceReport` — **0 rows**.
- Consumers: `ai-copilot`, `daily-briefings`, `kitchen-intelligence`, `menu-intelligence`, `multi-location-intelligence`, `service-intelligence/v2`. All go through the same empty table, so every one returns empty/"no data" for every tenant.
- Tests: all HIE-family tests under `src/lib/**/__tests__` import `vitest` (not installed) and sit outside jest `testMatch` (`**/tests/**`). Run with an override: **14/14 suites fail to load (`Cannot find module 'vitest'`)** — HIE correctness is not covered by CI.

## 7. IKB Verification — **E. DISCONNECTED / not durable**

- `knowledge/store.ts` is an in-process `Map` (records, business/category/type/timeline indexes). `createKnowledgeBase()` returns a **new instance with a new empty store on every call** (`integration-helper.ts` calls it per operation). Knowledge ingested in one call is not visible to the next call, let alone across serverless invocations.
- Prisma model `KnowledgeEntry` exists but has **no readers or writers** (0 rows).
- Tenant-scoped by design (`businessId` indexes); temporal context and evidence traceability exist in the types. None of it is persisted or queried by any live path. No tenant UI.

## 8. Reports Verification — canonical data, **inconsistent definitions**

Reports do **not** use HIE/IKB. They read `Sale` directly. "Revenue" is defined at least five ways:

| Surface | Filter |
|---|---|
| Close Day, ReportService (daily/weekly/monthly), Peak Hours | `paymentStatus = COMPLETED` |
| Dashboard stats | `status = COMPLETED` |
| Menu Performance | `status IN (COMPLETED, PAID)` |
| CRM, Staff Performance, AnalyticsService | `isPaid = true` |
| **Payment Analytics** (`/api/analytics/payments`, in nav) | **`paymentStatus = PAID`** |

`PaymentCompletionService` sets `COMPLETED` + `isPaid` + `status=COMPLETED` together, so the first four agree for normal sales. **`PAID` is written only by `tap-leave-finalization`.** Therefore **Payment Analytics shows no data for ordinary cash/manual/provider sales** — a concrete tenant-visible defect (Customer #1 will see an empty page after real sales). No single revenue source of truth/helper exists.

## 9. Replay Verification — **A for architecture / B for production (no C#1 events yet)** · TENANT-COMPLETE (events subset)

- Built on **`TicketEvent`** (append-only, `idempotencyKey`, `sequenceNumber`), not `ReplayEvent`. Tenant scope enforced via `sale: { businessId }` in `events.ts`, `search.ts`, `event/[id].ts` (explicit cross-tenant check line 151). Roles OWNER/MANAGER/ADMIN/SUPERVISOR. UI `dashboard/operations/service-replay.tsx` (1172 lines), nav present. `tests/service-replay` passes standalone (one flaky run in a combined invocation; time-preset dependent).
- Production: TicketEvent 34 rows (other businesses), **0 for Customer #1**.
- **Reconstruct what happened?** Yes for the kitchen/service lifecycle (order created, item routed/accepted/preparing/ready/delivered, SLA, promise, guardian, manual overrides, consumption). **No** for payment, sale-creation, customer or discount events — `PAYMENT_*` appear in the TS types but the DB `TicketEventType` enum has no payment members and `PaymentCompletionService` records no ticket events.

## 10. Guardian Verification — **C. PARTIALLY CONNECTED** (effectively OFF in production) · TENANT-PARTIAL

- Consumes the Promise Engine (`ServicePromise`, created at dispatch) + `TicketEvent`; writes `GuardianCase`, `GuardianIntervention`, `TicketEvent(GUARDIAN_*)`, and Heart Pulse tick events. Uses the shared ledger (Replay shows its events) — **not** HIE/IKB.
- Mode gate: `getGuardianMode` → `FeatureFlagService.isEnabled('guardian_v1')`; **flag row does not exist in production** → `OFF`, and `evaluateActiveSignals` `continue`s for every tenant. `GuardianCase`: 0 rows.
- Evaluation is a **once-a-day cron** (`/api/cron/guardian` 01:00; promise-evaluation 00:00). Not real-time as marketed/diagrammed.
- Tenant UI: `/dashboard/operations/guardian` (roles-gated, nav `v1Visible`, so it appears) + API; with mode OFF it has nothing to show. `service-risks` page exists but is not in nav.
- Tenant isolation: `ctx.businessId` passed to service getters (case-by-id check). Good.

## 11. AI / Copilot Verification — **E. DISCONNECTED (backend + unmounted component)** · TENANT-MISSING

- Copilot (`lib/ai-copilot`, `app/api/ai-copilot/conversation`, `components/ai-copilot/conversation-interface.tsx`): context from HIE/IKB/ReplayEvent (empty). Conversation state is an instance `Map`, and the route builds a fresh service per request → no memory across requests. **No page renders the component.** Rule-based (not LLM) per its README.
- "AI Insights" (`/dashboard/ai`), Optimization Hub, Cost Anomalies, Smart Reorder: **separate raw-DB pipelines** (`insight.service` reads Sale/Customer/PaymentTransaction/Subscription and persists `BusinessInsightReport`; `cost-anomaly`, `optimization-memory`, `analytics-insights`). Real data, tenant-scoped, but not shared with HIE/IKB. Nav items sit behind `ai_insights_v1` (**flag absent in DB**) → invisible.
- Daily Briefings / Kitchen / Menu / Multi-location intelligence: services + components, no pages; export routes return **501 "requires database integration"**; `multi-location` generate requires `session.user.organizationId`, **a field that exists nowhere** (400 always) and trusts body `restaurantIds` (latent cross-tenant risk if organizationId is ever populated).

## 12. CRM Verification — **A/B (code) · TENANT-COMPLETE once data exists**

Order → `Customer` upsert (only when guest gives a phone via OTP/phone field) → `Sale.customerId` → `GuestRecognition.onOrderCompleted` updates visit stats → `/api/crm/customers` computes RFM live from paid sales → `/dashboard/crm` (nav now visible, OWNER/ADMIN/MANAGER). Tenant-scoped by session `businessId`. Not connected to HIE/IKB. API does not re-check role (nav does). Production: Customer 2 rows total (C#1: 1), Sales with `customerId`: 2, none paid.

## 13. Loyalty Verification — **B. OPERATIONAL BUT NOT VERIFIED IN PRODUCTION** · TENANT-PARTIAL

*Correction to the earlier capability report:* accrual **is automatic** — `PaymentCompletionService` → `GuestRecognitionService.onOrderCompleted` → `LoyaltyService.earnPoints` (`PointsLedger`), if `sale.customerId` exists. Accrual is not flag-gated; the **UI** is (`loyalty_system` exists, disabled; plan PROFESSIONAL) and the page only offers phone lookup + manual credit/debit. `PointsLedger`: 0 rows. Points maths is RWF-specific (`pointsPerHundredRWF`). No intelligence integration.

## 14. Financial Intelligence Verification — **tenant side: B/C; platform CFO/CEO: separate (G for tenants)**

- Tenant financial views (Close Day, Transactions, Payout Summary, Payment Analytics) read `Sale`/`PaymentTransaction` directly with the inconsistent filters above. FX/BNR are not involved in these reads (RWF tenants) and were not touched.
- `services/intelligence/{cfo-*,financial-*,revenue-intelligence,subscription-intelligence}` are **platform-level** (no `businessId` in 10 of 13 files; APIs require CEO/ADMIN/EXECUTIVE). Not a tenant product.

## 15. DIE Integration Verification — **separate vertical, intentionally** · TENANT-PARTIAL

DIE (upload → OCR → extraction → intelligence → reconciliation → anomalies) is operational and tenant-scoped (`businessId` filters; anomaly acknowledge cross-tenant check). It has its own intelligence/anomaly pipeline and **does not publish to Heart Pulse, `TicketEvent`, HIE or IKB**. Only incidental overlap with operations is via goods-received/cost services. Not wired into the unified spine; not required for Customer #1.

## 16. Tenant Intelligence UI Audit

| Capability | Backend | UI | API | Scoping | Role | Flag | Plan | Real data | Status |
|---|---|---|---|---|---|---|---|---|---|
| Heart Pulse | yes (Pusher) | indirect (KDS/Waiter) | n/a | channel | n/a | — | — | ephemeral | C / TENANT-NOT-APPLICABLE |
| HIE | yes | none | via consumers | yes | — | — | — | **no live input** | E / TENANT-MISSING |
| IKB | in-memory | none | none | yes | — | — | — | **none** | E / TENANT-MISSING |
| Service Replay | yes | `/dashboard/operations/service-replay` | yes | yes | OWNER/MGR/ADMIN/SUP | none | none | yes (when events) | A-B / TENANT-COMPLETE |
| Guardian | yes | `/dashboard/operations/guardian` | yes | yes | OWNER/MGR/ADMIN/SUP | **guardian_v1 missing → OFF** | — | none (OFF) | C / TENANT-PARTIAL |
| Service Risks / Promise | yes | page exists, **not in nav** | yes | yes | — | — | — | 6 promises (non-C#1) | C / TENANT-PARTIAL |
| AI Copilot | yes | component unmounted | app-router API | session | any authed | — | — | none | E / TENANT-MISSING |
| AI Insights / Optimization | yes (raw) | `/dashboard/ai`, `/optimization` | yes | yes | — | **ai_insights_v1 missing** | hasOptimizationHub GROWTH+ | real DB | C / TENANT-PARTIAL |
| Daily Briefings | yes | unmounted | gen route; export 501 | session | MANAGER/OWNER (primary role only) | — | — | none | E / TENANT-MISSING |
| Kitchen Intelligence | yes | unmounted | export 501 | — | — | — | — | none | E / TENANT-MISSING |
| Menu Intelligence | yes | unmounted | export 501 | — | — | — | — | none | E / TENANT-MISSING |
| Menu performance (tenant) | yes (raw) | `/dashboard/analytics/menu-performance` | yes | yes | any | — | hasMenuPerformance | real | A / TENANT-COMPLETE |
| Staff Intelligence | HIE module unused | Staff Performance (raw) | yes | yes | nav-limited | — | — | real | C / TENANT-PARTIAL |
| Inventory Intelligence | alerts/auto-reorder/cost anomalies (raw) | yes | yes | yes | — | — | plan flags | real | B / TENANT-PARTIAL |
| Customer Intelligence | guest recognition + RFM (raw) | CRM | yes | yes | nav-limited | none now | hasBasicCRM (STARTER ✓) | needs customers | B / TENANT-PARTIAL |
| Reports / Close Day | yes | yes | yes | yes | — | — | — | needs paid sales | A-B / TENANT-COMPLETE |
| Financial (tenant) | yes | Transactions/Payout/Payments | yes | yes | — | — | — | needs sales | B / TENANT-PARTIAL (Payment Analytics filter bug) |
| DIE | yes | `/dashboard/die/*` | yes | yes | — | — | — | yes | A / TENANT-COMPLETE |

## 17. Tenant Isolation Audit

- Verified (code): Replay events/search/detail (sale→businessId, explicit mismatch check), Guardian case read/ack (`ctx.businessId`), service-risks, DIE documents/anomaly ack, CRM, staff performance, smart-dining-slips, contacts stats, loyalty issue (customer.businessId mismatch check), service-intelligence export (`cachedReport.businessId !== session.user.businessId`), AI Copilot (tenant bound from session, not body).
- Concerns (none exploitable today): (1) `multi-location-intelligence` trusts body `restaurantIds` and keys off a non-existent `organizationId` — dead now, unsafe if wired; (2) Copilot conversation `Map` keyed by client-supplied `conversationId` with no owner check (per-request instance today, so unreachable); (3) app-router routes check `session.user.role` = **first** role only (`roles[0]`) — a multi-role user whose first role is not OWNER/MANAGER is denied; (4) CRM/staff-performance APIs enforce auth+tenant but not role (nav only).
- Not tested against production data (no authenticated session used).

## 18. One Real Order Trace — summary

QR → draft → confirm (`qr-order.service`, Customer upsert if phone) → `KitchenDispatchService` (TicketEvent ORDER_CREATED/ITEM_ROUTED + ServicePromise + Pusher `order.created`) → station/kitchen updates (TicketEvent, Pusher) → waiter pickup/deliver (TicketEvent + **HeartPulse event**) → payment (`PaymentCompletionService`: Sale COMPLETED/isPaid, ledger, loyalty/CRM stats; **no TicketEvent, no Heart Pulse**) → Close Day/Reports (direct `Sale` query) → Replay (kitchen subset only) → **HIE/IKB/Copilot: nothing**. Verified in UAT up to serve; payment completion + everything after it unverified in production (0 completed sales).

## 19. Shared Intelligence / Parallel Pipelines

**Multiple parallel systems, not one spine.** (a) Reports/analytics services over `Sale`; (b) CRM RFM; (c) `insight.service`/`analytics-insights`/`optimization-memory`/`cost-anomaly`; (d) TicketEvent-based Replay + Promise + Guardian (the only de-facto shared event ledger, used by 3 features); (e) HIE/IKB family on the dead `ReplayEvent`; (f) DIE; (g) platform CFO/CEO; (h) Pusher realtime. They are largely *not* intentional duplicates — (e) was designed to be the shared spine and was never wired; (a)-(d) grew independently, hence the revenue-definition drift.

## 20. Capability Matrix

| Capability | Backend | API | Tenant UI | Real Data | Scoped | Role | Flag | Plan | Shared Intel | Status |
|---|---|---|---|---|---|---|---|---|---|---|
| HeartPulse | Pusher bus | — | indirect | ephemeral | channel | — | — | — | no | C (bus) / E (intel) |
| HIE | yes | via consumers | none | **none** | yes | — | — | — | n/a | E |
| IKB | in-memory | none | none | **none** | yes | — | — | — | n/a | E |
| Reports | yes | yes | yes | needs sales | yes | — | — | — | no (direct) | B |
| Replay | yes | yes | yes | yes | yes | mgr | — | — | uses TicketEvent | A/B |
| Guardian | yes | yes | yes | none (OFF) | yes | mgr | missing→OFF | — | TicketEvent | C |
| AI Copilot | yes | yes | **none** | none | session | any | — | — | HIE (empty) | E |
| AI Insights | yes | yes | hidden | real | yes | — | missing | GROWTH+ | no | C |
| CRM | yes | yes | yes | needs customers | yes | nav | none | STARTER ✓ | no | B |
| Loyalty | yes | yes | flagged off | none yet | yes | — | off | PROF. | no | B |
| Financial Intel (tenant) | yes | yes | yes | needs sales | yes | — | — | — | no | B (+bug) |
| Menu Intel | HIE module / raw perf | exp 501 / yes | none / yes | none / real | yes | — | — | — | partly | E / A |
| Kitchen Intel | HIE module | 501 | none | none | — | — | — | — | — | E |
| Customer Intel | raw | yes | CRM | needs data | yes | — | — | — | no | B |
| Staff Intel | raw | yes | yes | needs data | yes | nav | — | — | no | C |
| Inventory Intel | raw | yes | yes | yes | yes | — | — | plan | no | B |
| DIE intelligence | yes | yes | yes | yes | yes | — | — | — | separate | A |

## 21. Exact Breakpoints

1. **`ReplayEvent` has no writers** → HIE, Copilot, Briefings, Kitchen/Menu/Multi-location intelligence, `IntelligenceReport` all starve. (Prod: 0 rows everywhere.)
2. **Heart Pulse does not persist** and order/payment lifecycle events bypass it.
3. **IKB is a per-instance in-memory Map**; `KnowledgeEntry` unused.
4. **No tenant page mounts any HIE-family component**; four export routes are 501.
5. **`guardian_v1`, `crm_v1`, `cms_v1`, `ai_insights_v1` flags absent** → Guardian OFF, Contacts/CMS/AI Insights invisible.
6. **Payment Analytics filters `PAID`** (written only by tap-and-leave) → empty for normal sales.
7. **Revenue definition drift** across five filters.
8. **Replay omits payment/sale/customer events.**
9. **Guardian/promise evaluation is daily batch**, not real time.
10. **HIE/Copilot test suites unrunnable** (vitest absent; outside jest roots).
11. `organizationId` missing from session/schema → multi-location intelligence unusable.
12. **0 completed sales in production** → payment-completion chain never exercised live.

## 22. Customer #1 Impact

Core workflow is **not affected** by the intelligence gap. **SCAN QR → ORDER → KITCHEN → SERVE → SALE → CLOSE DAY:**
- *Observed and remembered:* Sale/SaleItem/PaymentTransaction; **TicketEvent** timeline (order created, routed, preparing/ready/delivered); ServicePromise per order; Pusher live updates; optional Customer record if a phone is given.
- *Understood / reported:* Close Day, daily/weekly/monthly reports, Menu Performance, Peak Hours, Staff Performance, CRM RFM (if customers), loyalty points (if customer) — computed live from `Sale`.
- *Replayable:* yes, the kitchen/service portion, via Service Replay (OWNER/MANAGER).
- *Not happening:* HIE analysis, IKB memory, Copilot answers, Briefings, Guardian cases (OFF), any cross-signal intelligence.
- **What the owner will actually SEE:** Dashboard, Orders, Sales, Kitchen, Replay (timeline + stats), Close Day, Reports, Menu Performance, Peak Hours, CRM, Staff Performance, Smart Dining Slips, DIE documents. **Payment Analytics will be empty** after real sales. Guardian page will show nothing (OFF). No AI/briefing/insight surfaces.

## 23. Must fix before Customer #1

- None of the intelligence gaps. **One small tenant-visible bug**: Payment Analytics `PAID` filter (it is in the nav the owner will open). Optionally set expectations (or hide) the Guardian page, which will look empty.
- Run the first real paid order end-to-end and read Close Day / CRM / Payment Analytics once to exercise the never-run payment-completion chain.

## 24. Can wait until after Customer #1

Wiring Heart Pulse → durable event ledger; writing `ReplayEvent` (or repointing HIE to `TicketEvent`/`Sale`); persisting IKB; mounting Copilot/Briefings/Kitchen/Menu intelligence pages; implementing exports; seeding flags (`guardian_v1` etc.); unified revenue helper; adding payment events to the ledger; real-time Guardian; fixing session `role`/`organizationId` assumptions; making vitest suites runnable.

## 25. Working and must NOT be disturbed

Order spine and `PaymentCompletionService` atomic transition; `TicketEvent` ledger + Replay; Promise engine; tenant checks (`resolveBusinessContext`, sale→businessId); DIE; BNR/FX; currency separation (Business vs User); public order currency labelling; CRM/Loyalty accrual path.

## 26. Recommended next implementation sequence

1. **Tiny fix:** Payment Analytics → use the canonical completed-payment predicate.
2. **Introduce one `completedRevenue` predicate/helper** and migrate the five report filters (behaviour-preserving).
3. **Decide the intelligence spine:** (preferred) feed HIE from `TicketEvent` + `Sale` through a read adapter (no new table), instead of the empty `ReplayEvent`; persist reports to `IntelligenceReport` and IKB to `KnowledgeEntry`.
4. Mount **one** tenant surface on that spine (Daily Briefing for OWNER) as the pilot; then Copilot.
5. Seed/decide flags (`guardian_v1` SHADOW first, `ai_insights_v1`) with explicit per-business overrides.
6. Add payment/sale events to the ledger so Replay covers money.
7. Make HIE/Copilot tests runnable in CI.

## 27. Evidence Examined

Files: `lib/heart-pulse/*`, `lib/intelligence/{ARCHITECTURE.md,integration-helper.ts,knowledge/*,pipeline/*}`, `lib/{ai-copilot,daily-briefings,kitchen-intelligence,menu-intelligence,multi-location-intelligence,service-intelligence,service-replay,guardian,promise-engine}`, `lib/services/{payment-completion,kitchen-dispatch,ticket-event,qr-order,guest-recognition,loyalty,sales,report,analytics,insight,feature-flag}.service.ts`, `lib/services/intelligence/*`, `lib/pusher-server.ts`, `lib/plan-entitlements.ts`, `components/DashboardLayout.tsx`. Routes: `pages/api/{service-replay/*,guardian/*,reports/*,analytics/*,dashboard/stats,crm/customers,staff/performance,loyalty/*,orders/[id]/confirm-payment,waiter/*,kitchen/update-status,cron/*,die/*,insights/*,ai/*,optimization/*}`, `app/api/*/route.ts` (6 dirs), `vercel.json` crons. Schema: `ReplayEvent`, `IntelligenceReport`, `KnowledgeEntry`, `TicketEvent`/`TicketEventType`, `PaymentStatus`, `Sale`, `GuardianCase`, `ServicePromise`, `FeatureFlag`.
Production (read-only counts): ReplayEvent 0, IntelligenceReport 0, KnowledgeEntry 0, TicketEvent 34 (C#1: 0), ServicePromise 6, GuardianCase 0, Sale 7 (COMPLETED/PAID/isPaid: 0), Sale with customer 2, Customer 2 (C#1: 1), PointsLedger 0, Business 3; flags: 20 rows, none of `guardian_v1/crm_v1/cms_v1/ai_insights_v1`.
Tests run: guardian-001/002, promise-001 (pass); service-replay (pass standalone, one flaky combined run); `src/lib/**/__tests__` HIE-family: 14/14 suites cannot load (`vitest` missing).
**Not verified (requires authenticated production session or Vercel env):** Pusher env presence in production; rendered pages per role; behaviour with real paid orders; Guardian page empty-state UX.

---

## Final Decision Framework

- **A. Customer #1 operational readiness — READY** for the core workflow (with the Payment Analytics caveat and the untested-in-prod payment-completion chain; exercise it once in rehearsal).
- **B. Unified intelligence readiness — NOT CONNECTED END-TO-END.** Unified at the operational data/ledger layer (`Sale` + `TicketEvent`); the Heart Pulse → HIE → IKB spine is disconnected at its first link and its stores are empty/in-memory.
- **C. Tenant intelligence product readiness — PARTIAL.** Tenants can see operations, replay, reports, CRM, staff performance, DIE; they cannot see Copilot, briefings, HIE insights, knowledge, or active Guardian.
