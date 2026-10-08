# G2-D.6 — Dashboard / Read-Model Alignment Audit

Audit-only. No source, schema, or migration changes were made.
Basis: canonical financial model through G2-D.5 (commit `68c52ee`).

---

## 1. Executive verdict

The tenant-facing operational dashboards are **mostly honest**: the
canonical `completedRevenueWhere()` predicate is correctly adopted across
the day-to-day surfaces (stats, charts, live metrics, reports, analytics,
staff performance, CRM).

The serious defects cluster in three places:

1. **Parked payment providers are still customer-visible and reachable** —
   IremboPay renders as a live payment option on order confirmation and its
   API endpoints (including a parallel commission pipeline) are deployed;
   a direct MTN-MoMo rail bypasses the InTouch provider abstraction.
2. **The CFO/intelligence MRR stack reads a ledger event type that no
   writer emits** — `SUBSCRIPTION_CHARGE` is read by at least five services
   and produced by none, so platform MRR/subscription revenue is a silent
   zero.
3. **Billing read views are gated behind `requiresActiveSubscription` and
   the subscription-status filter misses `PAST_DUE`** — an EXPIRED or
   CANCELLED business cannot load its own billing page, and failed payment
   attempts are invisible in payment history.

Several admin aggregation views carry secondary defects (no refund
netting, stock-vs-flow mislabeled "revenue", a cross-tenant close-day
collision, EXCLUSIVE-mode VAT double-count).

**Verdict: READY FOR D.6 IMPLEMENTATION** — remediation is bounded and
does not require new features or schema changes.

## 2. Scope audited

- Tenant dashboards: `api/dashboard/{stats,sales-chart,live-metrics,recent-transactions,cfo,ceo,trial-status}`
- Reports: `api/reports/{close-day,daily,weekly,monthly,export}` + `ReportService`
- Billing views: `api/billing/{subscription,payments,events,invoice/[id]}` + `pages/billing/index.tsx`
- Partner views: `api/founder-partners/*`, `api/marketer/*`, `api/affiliate/*` + backing services
- Admin views: `api/admin/{overview,finance/revenue,revenue-operations,subscriptions,payout/queue,reconciliation}` + `AdminService`
- Sales/transactions lists: `api/sales/*`, `api/transactions/index.ts`
- Intelligence: `financial-health`, `revenue-intelligence`, `subscription-intelligence`, `financial-operations`, `executive-summary`, `cfo-*` services, `operational-source`, daily briefings
- Provider surface: `api/payments/{intouch,irembo,momo,mtn-momo,pesapal.ts.disabled}`, payment UI components
- Ledger writers vs readers across all `BillingEventType`s
- Parked capabilities: IremboPay, PesaPal, MTN-MoMo-direct, Marketplace/procurement, Site Builder

## 3. Read-model inventory

### Already correct — do NOT touch

| Surface | Evidence |
|---|---|
| `dashboard/stats.ts` | `completedRevenueWhere()`, tenant `businessId` via `resolveBusinessContext`, business-tz day boundary |
| `dashboard/sales-chart.ts` | Same canonical pattern, 24h buckets |
| `dashboard/live-metrics.ts` | Canonical revenue predicate; tenant scoped |
| `reports/daily|weekly|monthly` → `ReportService` | `completedRevenueWhere()` at lines 30/103 |
| `reports/close-day.ts` (core revenue) | Canonical predicate + ledger cross-check concept |
| `admin/revenue-operations/index.ts` | **Gold standard** — `PAYMENT_SUCCESS`+`SUBSCRIPTION_RENEWED` minus `PAYMENT_REFUNDED` (D.3 reversal-aware, lines 54–167) |
| `founder-commission.service.getCommissionStats` | Reversal-aware: total, pending, validated, paid, `CommissionReversal` aggregates, net = total − reversed (lines 225–266) |
| `billing/events.ts` | `BillingEvent` feed incl. `SUBSCRIPTION_RENEWED`, tenant scoped |
| `sales.service`, `analytics.service`, `profit.service`, `business-payout.service`, `staff/performance`, `crm/customers`, `analytics/{menu-performance,peak-hours,payments}` | All use `completedRevenueWhere()` |
| `operational-source.ts` | TicketEvent + completed Sales → HIE (canonical chain) |
| `daily-briefings/service.ts` | Reads `IntelligenceReport`, tenant-scoped (`businessId` in every query) |
| `marketer/dashboard|commissions`, `founder-partners/dashboard|commissions`, `affiliate/dashboard` | Self-scoped by marketer/partner/affiliate id resolved from session |
| `CommissionAccrualService.accrueForPayment` | SUCCESS + INTOUCH + subscriptionId required; ex-VAT base |

## 4. Financial reconciliation matrix

| View | Canonical? | Refunds? | Leak? | Verdict |
|---|---|---|---|---|
| dashboard/stats | ✓ | excluded via predicate | none | **PASS** |
| dashboard/live-metrics | ✓ | ✓ | customersToday counts pending sales (not revenue) | **PASS / P2** |
| sales-chart | ✓ | ✓ | none | **PASS** |
| recent-transactions | n/a list | — | `PAID`→"pending", `REFUNDED`→"pending" (line 43) | **REMEDIATION P2** |
| close-day revenue | ✓ | ✓ via predicate | — | **PASS** (see defects §4.A) |
| close-day VAT | ✗ EXCLUSIVE mode | — | tax-on-tax | **REMEDIATION P1** |
| close-day ledger cross-check | ✗ compares Sale total to `PAYMENT_SUCCESS` ledger | — | fee + subscription money inflates ledger side → false alerts | **REMEDIATION P1** |
| close-day isClosed check | ✗ no `businessId` | — | cross-tenant false "already closed" | **REMEDIATION P0-adjacent/P1** |
| admin/finance/revenue.ts | ✗ | **no `PAYMENT_REFUNDED` netting** | refunded money counted; SALES domain omitted from `totalRevenue` | **REMEDIATION P1** |
| admin/revenue-operations | ✓ | ✓ netted | none | **PASS** |
| AdminService.getPlatformOverview | ✗ | refunded renewals/sub price counted | `subscriptionRevenue` = Σ face value of ACTIVE subs (stock mislabeled as revenue); `totalRevenue` mixes flow+stock | **REMEDIATION P1** |
| admin/overview.ts (page) | partial | — | `iremboPayments` field absent → renders fake `0` | **REMEDIATION P2** |
| ceo.ts MRR/ARR | ✗ dead stream | — | `SUBSCRIPTION_CHARGE` never emitted → MRR = 0 | **REMEDIATION P0/P1** |
| ceo.ts GMV | ✗ | — | `PAYMENT_SUCCESS` includes rail fee + subscription payments | **REMEDIATION P1** |
| financial-health.service | ✗ dead stream | — | MRR source `SUBSCRIPTION_CHARGE` (line 219) | **REMEDIATION P0/P1** |
| revenue-intelligence.service | ✗ dead stream | — | same (line 95) | **REMEDIATION P0/P1** |
| executive-summary.service | ✗ dead stream + no netting | — | MRR `SUBSCRIPTION_CHARGE` (lines 499–515); 30d revenue raw `PAYMENT_SUCCESS` unnetted | **REMEDIATION P0/P1** |
| cfo-financial-impact.service | ✗ dead stream | — | line 204 | **REMEDIATION P1** |
| reconciliation.service | ✗ | — | `paymentStatus !== 'COMPLETED'` misses `PAID` → false anomalies (line 119) | **REMEDIATION P1** |
| transactions/index | n/a list | — | explicit status filter param only | **PASS** |

### 4.A The `SUBSCRIPTION_CHARGE` dead event stream — root cause

`BillingEventType.SUBSCRIPTION_CHARGE` exists in the enum and is *read* by
`ceo.ts:176`, `financial-health.service.ts:219`, `revenue-intelligence.service.ts:95`,
`executive-summary.service.ts:501/509/700/708`, `cfo-financial-impact.service.ts:204`,
and `watchdog/revenue-watchdog.service.ts:269/368`. **No writer emits it.**
Emissions verified across all `logBillingEvent` call sites: only
`PAYMENT_INITIATED/PROCESSING/SUCCESS/FAILED/REFUNDED/CANCELLED`,
`SUBSCRIPTION_ACTIVATED/RENEWED/EXPIRED/CANCELLED`, `MARKETPLACE_SALE`,
`REMINDER_SENT` are ever produced.

Subscription money today lands as `PAYMENT_SUCCESS` with
`domain = SUBSCRIPTION` (billing-ledger.service.ts:71) plus
`SUBSCRIPTION_ACTIVATED`/`SUBSCRIPTION_RENEWED` lifecycle events. Every
reader expecting `SUBSCRIPTION_CHARGE` reports zero. D.6 remediation: either
start emitting `SUBSCRIPTION_CHARGE` at renewal/activation, or re-point the
readers at `PAYMENT_SUCCESS`+`domain=SUBSCRIPTION` (preferred — single
source, no dual-write). **Owner decision** — but the read-side re-point is
smaller and avoids retroactive data gaps for already-emitted entries.

## 5. Subscription / billing reconciliation

| Item | State | Verdict |
|---|---|---|
| `billing/subscription.ts` status filter | `in: [ACTIVE, TRIAL, GRACE_PERIOD]` — **`PAST_DUE` missing**; `EXPIRED`/`CANCELLED`/`SUSPENDED` excluded so those businesses get `subscription: null` (lines 42–44) | **REMEDIATION P1** |
| Billing endpoints gating | `subscription.ts`, `payments.ts`, `events.ts` all wrapped in `requiresActiveSubscription` — an EXPIRED/CANCELLED tenant **cannot load its own billing page or payment history** | **REMEDIATION P1** (D.7-adjacent; the gate belongs to feature enforcement, not to viewing one's own billing state) |
| `billing/payments.ts` | `subscriptionId: { not: null }` shows only payments that *linked* — failed/pending/unlinked attempts invisible (line 41) | **REMEDIATION P1** |
| `billing/events.ts` | All event types returned; `SUBSCRIPTION_RENEWED` present post-D.5 | **PASS** |
| `pages/billing/index.tsx` status badges | Covers ACTIVE/TRIAL/GRACE_PERIOD/EXPIRED/CANCELLED; **`PAST_DUE`, `SUSPENDED`, `REFUNDED` fall to gray default with raw label** (lines 122–134) | **REMEDIATION P2** |
| Renewal visibility | `paymentTransactions` include on the sub query returns linked renewals ✓; page shows renewal date + auto-renew flag; no self-serve renew CTA on this page (initiation lives elsewhere — acceptable for now) | **PASS / note** |
| `admin/subscriptions.ts` | Admin list, all statuses visible, includes business+plan | **PASS** |
| `trial-status.ts` | Reads `trialStart/EndDate` via `TrialPolicyService` | **PASS** |
| `subscription-intelligence.service` | "active" = `ACTIVE+TRIAL` **excludes GRACE_PERIOD** while `executive-summary` counts `ACTIVE+GRACE` — inconsistent definitions; `getSubscriptionDynamics` returns **hardcoded zeros** (expansionMRR/contractionMRR/netChange — lines 115–123) | **REMEDIATION P1** |
| Renewal transactions counted | Renewal payments link `subscriptionId` and emit `SUBSCRIPTION_RENEWED`; `revenue-operations` counts them; `PAYMENT_SUCCESS` readers count them | **PASS** |

## 6. Commission / partner reconciliation

| Item | State | Verdict |
|---|---|---|
| `founder-commission.service` stats | D.3 reversal-aware (net = total − reversed; outstanding offset) | **PASS** |
| `marketer-commission.service` + payout/wallet services | Self-scoped, backed by D.1 terms | **PASS** (deep rate verification not re-done — D.1/D.2 verified upstream) |
| `affiliate/dashboard` | Own-affiliate commissions only | **PASS** |
| `CommissionAccrualService` | ex-VAT base (`exVatAmountCents`), canonical rate chain, `@@unique([paymentTransactionId, commissionType])` idempotency | **PASS** |
| Old `PartnerAgreement` reads | `api/partnerAgreement` grep shows `partnerAgreement` used by `founder-partners/commissions` fixture + `accrueAffiliate` — consistent with canonical model | **PASS** |
| 15% hardcodes | None found in commission views (the 0.15 hits are unrelated scoring weights) | **PASS** |
| **`irembo/webhook.ts` commission pipeline** | Live endpoint with HMAC check BUT implements a **parallel** commission stack: `createFounderCommissions` (line 302→`FounderCommissionService.createCommissionForPayment`), `createMarketerCommissions` (line 322), `createAffiliateCommissions` incl. `WELCOME_RECRUITER` `bonusAmountCents` bonus (line 282–289). For a parked provider this is a second, non-canonical accrual path reachable by any valid Irembo signature | **REMEDIATION P0** |
| `invoiceId` as payment identity | `FounderCommissionService.createCommissionForPayment` still accepts an `invoiceId` param (line 20) — residual identity dualism; canonical linkage is `paymentTransactionId` | **P2 cleanup** |

## 7. Intelligence / report reconciliation

| Surface | Source | Verdict |
|---|---|---|
| Operational intelligence | `operational-source.ts` — TicketEvent + completed Sales → HIE | **PASS** |
| Daily Briefing | `IntelligenceReport` (`type: 'daily_briefing'`), tenant-scoped | **PASS** |
| Service-replay views | `api/service-replay/*` reads `ticketEvent` and transforms → ReplayEvent — an ops/debug view, not an intelligence *source*; no fabricated financials | **PASS** |
| CFO dashboard stack | MRR etc. read dead `SUBSCRIPTION_CHARGE` (§4.A); `subscription-intelligence` returns hardcoded-zero dynamics | **REMEDIATION P1** |
| `admin/overview` `iremboPayments` | Field not produced by `getPlatformOverview` → UI renders `0` | **REMEDIATION P2** (fabricated-zero metric) |
| `reconciliation.service.ts` | `paymentStatus !== 'COMPLETED'` misses `PAID` | **REMEDIATION P1** |

## 8. Tenant-isolation findings

- **`reports/close-day.ts` close-detection missing `businessId`** (lines
  111–116): `auditLog.findFirst({ action:'CLOSE_DAY', metadata.date=X })` —
  business A's close makes business B's same-date close show
  `isClosed: true`. Cross-tenant read collision. **P1** (blocks a real
  business day close; data exposure is limited to a boolean).
- All tenant read models audited (`stats`, `sales-chart`, `live-metrics`,
  `recent-transactions`, `billing/*`, reports) resolve `businessId` from
  `resolveBusinessContext`/session — **PASS**.
- `cfo.ts` correctly denies non-CFO/ADMIN/EXECUTIVE access (platform-wide
  aggregates, comment lines 63–64) — **PASS**.
- `admin/*` views are ADMIN-role gated — **PASS**.
- Partner views resolve partner/marketer/affiliate from the session user's
  own record — **PASS**.
- `momo/initiate.ts` auth: staff-of-business OR order-bound QR token —
  **PASS** on isolation (provider issue is separate, §9).

## 9. Parked-capability exposure findings

| Capability | Exposure | Verdict |
|---|---|---|
| **IremboPay** | `PaymentMethods.tsx` renders "Web Payment (IremboPay)" on **`order/confirmation.tsx`**; `PaymentFlow.tsx` calls `/api/payments/irembo/create-invoice` + `/status`; `PaymentMethodSelector.tsx` advertises it; full API surface live (`create-invoice`, `initiate-momo`, `status`, `webhook` with parallel commission pipeline §6); `admin/index.tsx` shows "IremboPay (Cards): {iremboPayments}" (fake 0); `payments/monitor.tsx` maps `WEB`→"IremboPay" | **REMEDIATION P0** — customer-visible parked provider with a live second accrual path |
| **PesaPal** | `api/payments/pesapal.ts.disabled` (not routed); `PaymentGateway.PESAPAL` enum residue; grep found no live UI references beyond stale admin label handling | **PARKED — OK** |
| **Direct MTN MoMo rail** | `/api/payments/momo/initiate` + `/status/[id]` + `/api/payments/mtn-momo/callback` drive `MoMoService` → **direct `momodeveloper.mtn.com` collections API**, bypassing the InTouch provider abstraction; `MoMoPaymentFlow.tsx` on order confirmation calls it. Fails closed without `MTN_MOMO_*` env, but the surface is deployed and reachable | **REMEDIATION P0/P1** — second payment rail outside the canonical provider; if configured it creates payments with no InTouch webhook → no D.3/D.4/D.5 semantics |
| Supplier Marketplace / procurement | `api/admin/marketplace*` admin views exist; `reorder-autopilot`/procurement services present; `MARKETPLACE` ledger domain counted in admin revenue views. Nav exposure not found in DashboardLayout (commented as parked) | **PARKED — mostly OK**; admin marketplace-metrics views are parked-but-visible (P2 note) |
| **Site Builder** | Removed from nav (DashboardLayout comment "PARKED") but `pages/dashboard/site-builder.tsx` is **session-gated only** — any logged-in user can hit the URL; `/api/site-builder/{access,config,publish,ai/generate}` + `/api/addons/site-builder/purchase` endpoints live | **REMEDIATION P2** — reachable but not surfaced |

## 10. Exact remediation list (P0 → P2)

### P0 — provider/financial-integrity

1. **Disable the parked IremboPay surface end-to-end**: remove/hide the
   IremboPay option in `PaymentMethods.tsx`, `PaymentFlow.tsx`,
   `PaymentMethodSelector.tsx` (order-confirmation path); disable or 404 the
   `/api/payments/irembo/*` routes. The webhook's parallel commission
   pipeline (`createFounderCommissions`, `createMarketerCommissions`,
   `createAffiliateCommissions`, `WELCOME_RECRUITER`) must not be reachable.
   Evidence: `src/components/PaymentMethods.tsx:28,99–120`,
   `src/components/PaymentFlow.tsx:34,71,163`,
   `src/pages/order/confirmation.tsx`, `src/pages/api/payments/irembo/*`.
2. **Decide the direct-MoMo rail**: either route `MoMoService` through the
   InTouch provider abstraction or disable `/api/payments/momo/*`,
   `/api/payments/mtn-momo/*` and the `MoMoPaymentFlow` UI hook.
   Evidence: `src/lib/services/momo.service.ts:39–80`,
   `src/pages/api/payments/momo/initiate.ts`, `src/components/MoMoPaymentFlow.tsx:71`.
3. **Fix the dead `SUBSCRIPTION_CHARGE` stream** (owner decision §4.A):
   re-point MRR/subscription-revenue readers to
   `PAYMENT_SUCCESS`+`domain=SUBSCRIPTION` (+`SUBSCRIPTION_RENEWED`), or
   begin emitting `SUBSCRIPTION_CHARGE`. Readers: `ceo.ts:176`,
   `financial-health:219`, `revenue-intelligence:95`,
   `executive-summary:499–515,698–708`, `cfo-financial-impact:204`,
   `revenue-watchdog:269,368`, `revenue-operations:57,76,125,156`
   (harmless include — keep if stream is revived).

### P1 — billing/financial correctness

4. `close-day.ts` — add `businessId` to the `CLOSE_DAY` audit check (lines
   111–116).
5. `close-day.ts` — EXCLUSIVE-mode VAT: `total*r/(1+r)`, not `total*r`
   (lines 104–108).
6. `close-day.ts` — scope the ledger cross-check to `domain=SALES` and
   reconcile against basket totals, or compare rail amounts consistently
   (lines 131–148).
7. `admin/finance/revenue.ts` — subtract `PAYMENT_REFUNDED`; either include
   `SALES` domain or relabel `totalRevenue` as platform revenue (lines
   33–35).
8. `AdminService.getPlatformOverview` — compute `subscriptionRevenue` from
   subscription-domain `PAYMENT_SUCCESS` net of `PAYMENT_REFUNDED`, not Σ
   ACTIVE face value (lines 39–60).
9. `reconciliation.service.ts` — accept `COMPLETED|PAID` (line 119).
10. `billing/subscription.ts` — add `PAST_DUE` (and decide
    EXPIRED/CANCELLED/SUSPENDED visibility — at minimum return the latest
    subscription regardless of status for the billing page).
11. `billing/payments.ts` — drop the `subscriptionId: { not: null }`
    constraint or add an explicit subscription-payment-type filter that
    still surfaces FAILED/PENDING attempts.
12. `billing/*` — replace `requiresActiveSubscription` with session+
    business-resolution gating so EXPIRED/CANCELLED tenants can view their
    billing state (feature gating belongs to feature enforcement, D.7).
13. `subscription-intelligence.service` — implement (not stub)
    `getSubscriptionDynamics`; align the "active" definition with the
    lifecycle (`ACTIVE+GRACE_PERIOD` — or document TRIAL inclusion).
14. `ceo.ts` GMV — scope to `domain=SALES` to exclude subscription money
    and rail fee distortion.

### P2 — cleanup/observability

15. `recent-transactions.ts` — map `PAID`→completed, `REFUNDED`→refunded.
16. `live-metrics.ts` — use `getBusinessDayBoundary` (parity with
    stats/sales-chart); consider completed-only for `customersToday`.
17. `admin/index.tsx` — remove the `iremboPayments` card or source it
    correctly (currently fake-zero + parked-provider name).
18. `billing/index.tsx` — add `PAST_DUE`/`SUSPENDED`/`REFUNDED` badge colors.
19. Site Builder: gate `dashboard/site-builder.tsx` + `/api/site-builder/*`
    behind the parked flag/feature check.
20. `FounderCommissionService` — drop the residual `invoiceId` param.

## 11. Items intentionally parked (leave dormant)

- PesaPal: `.disabled` API, enum residue only.
- Marketplace/procurement services + admin views (parked capability; admin
  marketplace-metrics views remain reachable for parked ops visibility).
- `WELCOME_RECRUITER` bonus semantics live only inside the Irembo webhook —
  captured under P0-1.

## 12. Cannot be fully verified statically

- `RevenueIntelligenceService` composition/concentration detail — its
  subscription-revenue component reads the dead stream; other composition
  sources not exhaustively traced.
- `admin/payments/{health,ops}` — not audited in depth (ops webhook tools).
- `knowledge/IKB` write-path freshness — briefing reads verified; corpus
  update cadence not audited.
- `cfo-narrative`/`cfo-signal-correlation` output correctness — they sit on
  top of the upstream dead/zero streams; once §4.A is fixed their inputs
  become honest.

## 13. Recommended implementation order

1. **P0-1 + P0-2 first** — parked-provider surface is the only item that
   can move real money or create non-canonical commission rows today.
2. **P0-3** (`SUBSCRIPTION_CHARGE` decision) — unblocks CFO/financial
   intelligence honesty in one bounded change (re-point readers).
3. **P1 billing-view fixes** (items 4–6, 10–12) — close-day correctness +
   tenant self-serve billing visibility (prerequisite for renewal UX).
4. **P1 admin/financial aggregations** (7, 8, 9, 13, 14).
5. **P2 cosmetics** (15–20).

## Final verdict

**READY FOR D.6 IMPLEMENTATION**
