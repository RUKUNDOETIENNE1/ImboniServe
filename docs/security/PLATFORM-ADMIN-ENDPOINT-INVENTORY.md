# PLATFORM-ADMIN ENDPOINT INVENTORY

**Workstream:** Security remediation R1+R2 — tenant ADMIN escalation / platform-admin boundary
**Lineage:** `origin/main` @ `dc3d4f4` (deployed-candidate line)
**Worktree:** `D:\Dev\ImboniResto__sec-r1r2`, branch `security/r1-r2-platform-admin-boundary`
**Status:** LOCAL ONLY — uncommitted, not deployed, no migration applied
**Date:** 2026-12-08

---

## 1. Purpose

Complete classification of every API route that can reach platform-wide (cross-tenant)
data or perform platform-wide actions, and the authorization now enforced on each.

Classification legend:

- **PLATFORM-WIDE** — aggregates or mutates data across all tenants; requires the
  explicit platform-administrator designation (`User.isPlatformAdmin === true` AND
  `User.isActive === true`, verified against the database on every request).
- **MIXED** — serves both platform administrators and a second, narrower principal
  (e.g. the partner themself); both paths verified server-side.
- **TENANT-SCOPED** — operates inside one business context derived from the
  authenticated session; business id is never taken from the request.
- **OTHER** — documented reason it sits outside the two categories.

## 2. Canonical mechanism

| Piece | Location | Behaviour |
|---|---|---|
| `verifyPlatformAdmin(userId)` | `src/lib/auth/platform-identity.ts` | DB read of `User.isPlatformAdmin` + `isActive`; strict `=== true`; fails closed; errors propagate (caller denies). |
| `isPlatformAdminRecord(user)` | same | Same decision for call sites that already hold the DB user record in-request. Never reads JWT/session claims. |
| `requirePlatformAdmin(handler)` | `src/lib/middleware/platform-admin.middleware.ts` | 401 unauthenticated · 403 any non-platform principal (tenant OWNER/MANAGER/ADMIN/staff) · 500 if the identity check itself fails · logs `PERMISSION_DENIED` security event on denial · attaches `req.platformAdmin` on success. |
| Session normalization | `src/pages/api/auth/[...nextauth].ts` session callback | `ADMIN` survives in `session.user.roles` **only** when `verifyPlatformAdmin` confirms the flag; otherwise it is stripped. `session.user.isPlatformAdmin` is set from the same DB-verified result. |
| `requireRole` fix | `src/lib/middleware/auth.middleware.ts` | `ADMIN` inside `allowedRoles` now only matches after `verifyPlatformAdmin`; DB-refreshed role arrays are filtered the same way. |

`User.isPlatformAdmin` is **not tenant-assignable**: the staff-management APIs
(`POST /api/staff`, `PUT /api/staff/[id]`, `POST /api/staff/roles`) validate every
role value against `TENANT_ASSIGNABLE_ROLES` and reject `ADMIN` and all unknown
values; no API route writes the flag (enforced by `platform-route-coverage.test.ts`).

## 3. PLATFORM-WIDE routes — converted to `requirePlatformAdmin` (88)

All routes below previously authorized on the tenant-assignable `ADMIN` role
string (via `requireRole(['ADMIN'])`, `requireAuth(requireRole(['ADMIN']))`,
`requireRole(['ADMIN'], true)`, `requiresFeature(...)` wrappers, or inline
`session.user.roles.includes('ADMIN')` checks). Every one now exports
`requirePlatformAdmin(...)`. Inner session-role checks that remain are redundant
post-wrapper gates: they read the *normalized* session (where `ADMIN` already
implies a DB-verified platform admin) and can only fail closed.

| Endpoint | Previous authorization | Data scope | Required authorization | Classification | Test result |
|---|---|---|---|---|---|
| `/api/admin/affiliates/[id]/suspend` | inline session + roles.includes('ADMIN') check | Platform-wide (cross-tenant) | requirePlatformAdmin (DB-verified isPlatformAdmin) | PLATFORM-WIDE | platform-route-coverage + platform-admin-authorization suites |
| `/api/admin/affiliates/approve` | inline session + roles.includes('ADMIN') check | Platform-wide (cross-tenant) | requirePlatformAdmin (DB-verified isPlatformAdmin) | PLATFORM-WIDE | platform-route-coverage + platform-admin-authorization suites |
| `/api/admin/affiliates/index` | inline session + roles.includes('ADMIN') check | Platform-wide (cross-tenant) | requirePlatformAdmin (DB-verified isPlatformAdmin) | PLATFORM-WIDE | platform-route-coverage + platform-admin-authorization suites |
| `/api/admin/affiliates/payout/[id]` | inline session + roles.includes('ADMIN') check | Platform-wide (cross-tenant) | requirePlatformAdmin (DB-verified isPlatformAdmin) | PLATFORM-WIDE | platform-route-coverage + platform-admin-authorization suites |
| `/api/admin/ai-monitoring` | withErrorHandler + inline session/ADMIN check | Platform-wide (cross-tenant) | requirePlatformAdmin (DB-verified isPlatformAdmin) | PLATFORM-WIDE | platform-route-coverage + platform-admin-authorization suites |
| `/api/admin/analytics/funnel` | inline session + roles.includes('ADMIN') check | Platform-wide (cross-tenant) | requirePlatformAdmin (DB-verified isPlatformAdmin) | PLATFORM-WIDE | platform-route-coverage + platform-admin-authorization suites |
| `/api/admin/analytics/leaderboard` | inline session + roles.includes('ADMIN') check | Platform-wide (cross-tenant) | requirePlatformAdmin (DB-verified isPlatformAdmin) | PLATFORM-WIDE | platform-route-coverage + platform-admin-authorization suites |
| `/api/admin/analytics/revenue-source` | inline session + roles.includes('ADMIN') check | Platform-wide (cross-tenant) | requirePlatformAdmin (DB-verified isPlatformAdmin) | PLATFORM-WIDE | platform-route-coverage + platform-admin-authorization suites |
| `/api/admin/analytics/time-series` | inline session + roles.includes('ADMIN') check | Platform-wide (cross-tenant) | requirePlatformAdmin (DB-verified isPlatformAdmin) | PLATFORM-WIDE | platform-route-coverage + platform-admin-authorization suites |
| `/api/admin/audit-logs/index` | requireAuth + requireRole([ADMIN]) | Platform-wide (cross-tenant) | requirePlatformAdmin (DB-verified isPlatformAdmin) | PLATFORM-WIDE | platform-route-coverage + platform-admin-authorization suites |
| `/api/admin/business-approvals/[id]/approve` | inline session + roles.includes('ADMIN') check | Platform-wide (cross-tenant) | requirePlatformAdmin (DB-verified isPlatformAdmin) | PLATFORM-WIDE | platform-route-coverage + platform-admin-authorization suites |
| `/api/admin/business-approvals/[id]/reject` | inline session + roles.includes('ADMIN') check | Platform-wide (cross-tenant) | requirePlatformAdmin (DB-verified isPlatformAdmin) | PLATFORM-WIDE | platform-route-coverage + platform-admin-authorization suites |
| `/api/admin/business-approvals/index` | inline session + roles.includes('ADMIN') check | Platform-wide (cross-tenant) | requirePlatformAdmin (DB-verified isPlatformAdmin) | PLATFORM-WIDE | platform-route-coverage + platform-admin-authorization suites |
| `/api/admin/contacts/index` | requireRole(['ADMIN']) | Platform-wide (cross-tenant) | requirePlatformAdmin (DB-verified isPlatformAdmin) | PLATFORM-WIDE | platform-route-coverage + platform-admin-authorization suites |
| `/api/admin/contacts/stats` | requireRole(['ADMIN']) | Platform-wide (cross-tenant) | requirePlatformAdmin (DB-verified isPlatformAdmin) | PLATFORM-WIDE | platform-route-coverage + platform-admin-authorization suites |
| `/api/admin/disposable-email-domains/[id]` | requireAuth + requireRole([ADMIN]) | Platform-wide (cross-tenant) | requirePlatformAdmin (DB-verified isPlatformAdmin) | PLATFORM-WIDE | platform-route-coverage + platform-admin-authorization suites |
| `/api/admin/disposable-email-domains/index` | requireAuth + requireRole([ADMIN]) | Platform-wide (cross-tenant) | requirePlatformAdmin (DB-verified isPlatformAdmin) | PLATFORM-WIDE | platform-route-coverage + platform-admin-authorization suites |
| `/api/admin/disposable-email-domains/seed` | requireAuth + requireRole([ADMIN]) | Platform-wide (cross-tenant) | requirePlatformAdmin (DB-verified isPlatformAdmin) | PLATFORM-WIDE | platform-route-coverage + platform-admin-authorization suites |
| `/api/admin/executive/ceo` | inline session + roles.includes('ADMIN') check | Platform-wide (cross-tenant) | requirePlatformAdmin (DB-verified isPlatformAdmin) | PLATFORM-WIDE | platform-route-coverage + platform-admin-authorization suites |
| `/api/admin/executive/cfo` | inline session + roles.includes('ADMIN') check | Platform-wide (cross-tenant) | requirePlatformAdmin (DB-verified isPlatformAdmin) | PLATFORM-WIDE | platform-route-coverage + platform-admin-authorization suites |
| `/api/admin/executive/cmo` | inline session + roles.includes('ADMIN') check | Platform-wide (cross-tenant) | requirePlatformAdmin (DB-verified isPlatformAdmin) | PLATFORM-WIDE | platform-route-coverage + platform-admin-authorization suites |
| `/api/admin/executive/coo` | inline session + roles.includes('ADMIN') check | Platform-wide (cross-tenant) | requirePlatformAdmin (DB-verified isPlatformAdmin) | PLATFORM-WIDE | platform-route-coverage + platform-admin-authorization suites |
| `/api/admin/executive/customer-success-director` | inline session + roles.includes('ADMIN') check | Platform-wide (cross-tenant) | requirePlatformAdmin (DB-verified isPlatformAdmin) | PLATFORM-WIDE | platform-route-coverage + platform-admin-authorization suites |
| `/api/admin/executive/executive-intelligence` | inline session + roles.includes('ADMIN') check | Platform-wide (cross-tenant) | requirePlatformAdmin (DB-verified isPlatformAdmin) | PLATFORM-WIDE | platform-route-coverage + platform-admin-authorization suites |
| `/api/admin/executive/partnership-director` | inline session + roles.includes('ADMIN') check | Platform-wide (cross-tenant) | requirePlatformAdmin (DB-verified isPlatformAdmin) | PLATFORM-WIDE | platform-route-coverage + platform-admin-authorization suites |
| `/api/admin/export/events` | inline session + roles.includes('ADMIN') check | Platform-wide (cross-tenant) | requirePlatformAdmin (DB-verified isPlatformAdmin) | PLATFORM-WIDE | platform-route-coverage + platform-admin-authorization suites |
| `/api/admin/export/marketers` | inline session + roles.includes('ADMIN') check | Platform-wide (cross-tenant) | requirePlatformAdmin (DB-verified isPlatformAdmin) | PLATFORM-WIDE | platform-route-coverage + platform-admin-authorization suites |
| `/api/admin/feature-flags` | withErrorHandler + inline session/ADMIN check | Platform-wide (cross-tenant) | requirePlatformAdmin (DB-verified isPlatformAdmin) | PLATFORM-WIDE | platform-route-coverage + platform-admin-authorization suites |
| `/api/admin/fee-config` | inline session + roles.includes('ADMIN') check | Platform-wide (cross-tenant) | requirePlatformAdmin (DB-verified isPlatformAdmin) | PLATFORM-WIDE | platform-route-coverage + platform-admin-authorization suites |
| `/api/admin/finance/ledger/validate` | inline session + roles.includes('ADMIN') check | Platform-wide (cross-tenant) | requirePlatformAdmin (DB-verified isPlatformAdmin) | PLATFORM-WIDE | platform-route-coverage + platform-admin-authorization suites |
| `/api/admin/finance/revenue` | inline session + roles.includes('ADMIN') check | Platform-wide (cross-tenant) | requirePlatformAdmin (DB-verified isPlatformAdmin) | PLATFORM-WIDE | platform-route-coverage + platform-admin-authorization suites |
| `/api/admin/finance/vendor-balances` | inline session + roles.includes('ADMIN') check | Platform-wide (cross-tenant) | requirePlatformAdmin (DB-verified isPlatformAdmin) | PLATFORM-WIDE | platform-route-coverage + platform-admin-authorization suites |
| `/api/admin/founder-codes/[id]` | inline session + roles.includes('ADMIN') check | Platform-wide (cross-tenant) | requirePlatformAdmin (DB-verified isPlatformAdmin) | PLATFORM-WIDE | platform-route-coverage + platform-admin-authorization suites |
| `/api/admin/founder-codes/index` | inline session + roles.includes('ADMIN') check | Platform-wide (cross-tenant) | requirePlatformAdmin (DB-verified isPlatformAdmin) | PLATFORM-WIDE | platform-route-coverage + platform-admin-authorization suites |
| `/api/admin/founder-partners/[id]/approve` | withRateLimit + inline session/ADMIN check | Platform-wide (cross-tenant) | requirePlatformAdmin (DB-verified isPlatformAdmin) | PLATFORM-WIDE | platform-route-coverage + platform-admin-authorization suites |
| `/api/admin/founder-partners/[id]/reactivate` | inline session + roles.includes('ADMIN') check | Platform-wide (cross-tenant) | requirePlatformAdmin (DB-verified isPlatformAdmin) | PLATFORM-WIDE | platform-route-coverage + platform-admin-authorization suites |
| `/api/admin/founder-partners/[id]/suspend` | inline session + roles.includes('ADMIN') check | Platform-wide (cross-tenant) | requirePlatformAdmin (DB-verified isPlatformAdmin) | PLATFORM-WIDE | platform-route-coverage + platform-admin-authorization suites |
| `/api/admin/founder-partners/payouts/[id]` | inline session + roles.includes('ADMIN') check | Platform-wide (cross-tenant) | requirePlatformAdmin (DB-verified isPlatformAdmin) | PLATFORM-WIDE | platform-route-coverage + platform-admin-authorization suites |
| `/api/admin/founder-partners/payouts/index` | inline session + roles.includes('ADMIN') check | Platform-wide (cross-tenant) | requirePlatformAdmin (DB-verified isPlatformAdmin) | PLATFORM-WIDE | platform-route-coverage + platform-admin-authorization suites |
| `/api/admin/growth-workspace/[partnershipId]` | withRateLimit + inline session/ADMIN check | Platform-wide (cross-tenant) | requirePlatformAdmin (DB-verified isPlatformAdmin) | PLATFORM-WIDE | platform-route-coverage + platform-admin-authorization suites |
| `/api/admin/growth/demo-requests` | inline session + roles.includes('ADMIN') check | Platform-wide (cross-tenant) | requirePlatformAdmin (DB-verified isPlatformAdmin) | PLATFORM-WIDE | platform-route-coverage + platform-admin-authorization suites |
| `/api/admin/growth/newsletter` | inline session + roles.includes('ADMIN') check | Platform-wide (cross-tenant) | requirePlatformAdmin (DB-verified isPlatformAdmin) | PLATFORM-WIDE | platform-route-coverage + platform-admin-authorization suites |
| `/api/admin/growth/stats` | inline session + roles.includes('ADMIN') check | Platform-wide (cross-tenant) | requirePlatformAdmin (DB-verified isPlatformAdmin) | PLATFORM-WIDE | platform-route-coverage + platform-admin-authorization suites |
| `/api/admin/marketers/[id]/suspend` | inline session + roles.includes('ADMIN') check | Platform-wide (cross-tenant) | requirePlatformAdmin (DB-verified isPlatformAdmin) | PLATFORM-WIDE | platform-route-coverage + platform-admin-authorization suites |
| `/api/admin/marketers/index` | inline session + roles.includes('ADMIN') check | Platform-wide (cross-tenant) | requirePlatformAdmin (DB-verified isPlatformAdmin) | PLATFORM-WIDE | platform-route-coverage + platform-admin-authorization suites |
| `/api/admin/marketplace-metrics` | requireRole(['ADMIN']) | Platform-wide (cross-tenant) | requirePlatformAdmin (DB-verified isPlatformAdmin) | PLATFORM-WIDE | platform-route-coverage + platform-admin-authorization suites |
| `/api/admin/marketplace/orders` | inline session + roles.includes('ADMIN') check | Platform-wide (cross-tenant) | requirePlatformAdmin (DB-verified isPlatformAdmin) | PLATFORM-WIDE | platform-route-coverage + platform-admin-authorization suites |
| `/api/admin/marketplace/products` | inline session + roles.includes('ADMIN') check | Platform-wide (cross-tenant) | requirePlatformAdmin (DB-verified isPlatformAdmin) | PLATFORM-WIDE | platform-route-coverage + platform-admin-authorization suites |
| `/api/admin/operations-intelligence/index` | withRateLimit + inline session/ADMIN check | Platform-wide (cross-tenant) | requirePlatformAdmin (DB-verified isPlatformAdmin) | PLATFORM-WIDE | platform-route-coverage + platform-admin-authorization suites |
| `/api/admin/overview` | requireRole(['ADMIN']) | Platform-wide (cross-tenant) | requirePlatformAdmin (DB-verified isPlatformAdmin) | PLATFORM-WIDE | platform-route-coverage + platform-admin-authorization suites |
| `/api/admin/partnership-activation/[partnershipId]` | withRateLimit + inline session/ADMIN check | Platform-wide (cross-tenant) | requirePlatformAdmin (DB-verified isPlatformAdmin) | PLATFORM-WIDE | platform-route-coverage + platform-admin-authorization suites |
| `/api/admin/partnership-applications/[id]` | withRateLimit + inline session/ADMIN check | Platform-wide (cross-tenant) | requirePlatformAdmin (DB-verified isPlatformAdmin) | PLATFORM-WIDE | platform-route-coverage + platform-admin-authorization suites |
| `/api/admin/partnership-applications/index` | withRateLimit + inline session/ADMIN check | Platform-wide (cross-tenant) | requirePlatformAdmin (DB-verified isPlatformAdmin) | PLATFORM-WIDE | platform-route-coverage + platform-admin-authorization suites |
| `/api/admin/payments/health` | requireRole([ADMIN], dbVerify) | Platform-wide (cross-tenant) | requirePlatformAdmin (DB-verified isPlatformAdmin) | PLATFORM-WIDE | platform-route-coverage + platform-admin-authorization suites |
| `/api/admin/payments/ops/alerts` | inline session + roles.includes('ADMIN') check | Platform-wide (cross-tenant) | requirePlatformAdmin (DB-verified isPlatformAdmin) | PLATFORM-WIDE | platform-route-coverage + platform-admin-authorization suites |
| `/api/admin/payments/ops/alerts/dispatch` | inline session + roles.includes('ADMIN') check | Platform-wide (cross-tenant) | requirePlatformAdmin (DB-verified isPlatformAdmin) | PLATFORM-WIDE | platform-route-coverage + platform-admin-authorization suites |
| `/api/admin/payments/ops/events` | inline session + roles.includes('ADMIN') check | Platform-wide (cross-tenant) | requirePlatformAdmin (DB-verified isPlatformAdmin) | PLATFORM-WIDE | platform-route-coverage + platform-admin-authorization suites |
| `/api/admin/payments/ops/metrics` | inline session + roles.includes('ADMIN') check | Platform-wide (cross-tenant) | requirePlatformAdmin (DB-verified isPlatformAdmin) | PLATFORM-WIDE | platform-route-coverage + platform-admin-authorization suites |
| `/api/admin/payments/ops/webhook/[id]` | inline session + roles.includes('ADMIN') check | Platform-wide (cross-tenant) | requirePlatformAdmin (DB-verified isPlatformAdmin) | PLATFORM-WIDE | platform-route-coverage + platform-admin-authorization suites |
| `/api/admin/payments/ops/webhooks` | inline session + roles.includes('ADMIN') check | Platform-wide (cross-tenant) | requirePlatformAdmin (DB-verified isPlatformAdmin) | PLATFORM-WIDE | platform-route-coverage + platform-admin-authorization suites |
| `/api/admin/payout/[id]/approve` | inline session + roles.includes('ADMIN') check | Platform-wide (cross-tenant) | requirePlatformAdmin (DB-verified isPlatformAdmin) | PLATFORM-WIDE | platform-route-coverage + platform-admin-authorization suites |
| `/api/admin/payout/[id]/reject` | inline session + roles.includes('ADMIN') check | Platform-wide (cross-tenant) | requirePlatformAdmin (DB-verified isPlatformAdmin) | PLATFORM-WIDE | platform-route-coverage + platform-admin-authorization suites |
| `/api/admin/payout/queue` | inline session + roles.includes('ADMIN') check | Platform-wide (cross-tenant) | requirePlatformAdmin (DB-verified isPlatformAdmin) | PLATFORM-WIDE | platform-route-coverage + platform-admin-authorization suites |
| `/api/admin/platform-fees` | inline session + roles.includes('ADMIN') check | Platform-wide (cross-tenant) | requirePlatformAdmin (DB-verified isPlatformAdmin) | PLATFORM-WIDE | platform-route-coverage + platform-admin-authorization suites |
| `/api/admin/queue/dlq` | inline session + roles.includes('ADMIN') check | Platform-wide (cross-tenant) | requirePlatformAdmin (DB-verified isPlatformAdmin) | PLATFORM-WIDE | platform-route-coverage + platform-admin-authorization suites |
| `/api/admin/queue/health` | inline session + roles.includes('ADMIN') check | Platform-wide (cross-tenant) | requirePlatformAdmin (DB-verified isPlatformAdmin) | PLATFORM-WIDE | platform-route-coverage + platform-admin-authorization suites |
| `/api/admin/queue/metrics` | inline session + roles.includes('ADMIN') check | Platform-wide (cross-tenant) | requirePlatformAdmin (DB-verified isPlatformAdmin) | PLATFORM-WIDE | platform-route-coverage + platform-admin-authorization suites |
| `/api/admin/reconciliation` | inline session + roles.includes('ADMIN') check | Platform-wide (cross-tenant) | requirePlatformAdmin (DB-verified isPlatformAdmin) | PLATFORM-WIDE | platform-route-coverage + platform-admin-authorization suites |
| `/api/admin/restaurants` | requireRole(['ADMIN']) | Platform-wide (cross-tenant) | requirePlatformAdmin (DB-verified isPlatformAdmin) | PLATFORM-WIDE | platform-route-coverage + platform-admin-authorization suites |
| `/api/admin/revenue-operations/index` | withRateLimit + inline session/ADMIN check | Platform-wide (cross-tenant) | requirePlatformAdmin (DB-verified isPlatformAdmin) | PLATFORM-WIDE | platform-route-coverage + platform-admin-authorization suites |
| `/api/admin/revenue/alerts` | inline session + roles.includes('ADMIN') check | Platform-wide (cross-tenant) | requirePlatformAdmin (DB-verified isPlatformAdmin) | PLATFORM-WIDE | platform-route-coverage + platform-admin-authorization suites |
| `/api/admin/revenue/events` | inline session + roles.includes('ADMIN') check | Platform-wide (cross-tenant) | requirePlatformAdmin (DB-verified isPlatformAdmin) | PLATFORM-WIDE | platform-route-coverage + platform-admin-authorization suites |
| `/api/admin/sales-pipeline/[id]` | withErrorHandler + inline session/ADMIN check | Platform-wide (cross-tenant) | requirePlatformAdmin (DB-verified isPlatformAdmin) | PLATFORM-WIDE | platform-route-coverage + platform-admin-authorization suites |
| `/api/admin/sales-pipeline/[id]/activity` | withErrorHandler + inline session/ADMIN check | Platform-wide (cross-tenant) | requirePlatformAdmin (DB-verified isPlatformAdmin) | PLATFORM-WIDE | platform-route-coverage + platform-admin-authorization suites |
| `/api/admin/sales-pipeline/alerts` | withErrorHandler + inline session/ADMIN check | Platform-wide (cross-tenant) | requirePlatformAdmin (DB-verified isPlatformAdmin) | PLATFORM-WIDE | platform-route-coverage + platform-admin-authorization suites |
| `/api/admin/sales-pipeline/index` | withErrorHandler + inline session/ADMIN check | Platform-wide (cross-tenant) | requirePlatformAdmin (DB-verified isPlatformAdmin) | PLATFORM-WIDE | platform-route-coverage + platform-admin-authorization suites |
| `/api/admin/subscriptions` | inline session + roles.includes('ADMIN') check | Platform-wide (cross-tenant) | requirePlatformAdmin (DB-verified isPlatformAdmin) | PLATFORM-WIDE | platform-route-coverage + platform-admin-authorization suites |
| `/api/admin/trial-eligibility/aggregates` | requireAuth + requireRole([ADMIN]) | Platform-wide (cross-tenant) | requirePlatformAdmin (DB-verified isPlatformAdmin) | PLATFORM-WIDE | platform-route-coverage + platform-admin-authorization suites |
| `/api/admin/trial-eligibility/index` | requireAuth + requireRole([ADMIN]) | Platform-wide (cross-tenant) | requirePlatformAdmin (DB-verified isPlatformAdmin) | PLATFORM-WIDE | platform-route-coverage + platform-admin-authorization suites |
| `/api/admin/users` | requireRole(['ADMIN']) | Platform-wide (cross-tenant) | requirePlatformAdmin (DB-verified isPlatformAdmin) | PLATFORM-WIDE | platform-route-coverage + platform-admin-authorization suites |
| `/api/credits/admin/adjust` | withErrorHandler + inline session/ADMIN check | Platform-wide (cross-tenant) | requirePlatformAdmin (DB-verified isPlatformAdmin) | PLATFORM-WIDE | platform-route-coverage + platform-admin-authorization suites |
| `/api/credits/admin/analytics` | withErrorHandler + inline session/ADMIN check | Platform-wide (cross-tenant) | requirePlatformAdmin (DB-verified isPlatformAdmin) | PLATFORM-WIDE | platform-route-coverage + platform-admin-authorization suites |
| `/api/credits/admin/feature-costs` | withErrorHandler + inline session/ADMIN check | Platform-wide (cross-tenant) | requirePlatformAdmin (DB-verified isPlatformAdmin) | PLATFORM-WIDE | platform-route-coverage + platform-admin-authorization suites |
| `/api/credits/admin/ledger` | withErrorHandler + inline session/ADMIN check | Platform-wide (cross-tenant) | requirePlatformAdmin (DB-verified isPlatformAdmin) | PLATFORM-WIDE | platform-route-coverage + platform-admin-authorization suites |
| `/api/credits/admin/policies` | withErrorHandler + inline session/ADMIN check | Platform-wide (cross-tenant) | requirePlatformAdmin (DB-verified isPlatformAdmin) | PLATFORM-WIDE | platform-route-coverage + platform-admin-authorization suites |
| `/api/credits/admin/wallets` | withErrorHandler + inline session/ADMIN check | Platform-wide (cross-tenant) | requirePlatformAdmin (DB-verified isPlatformAdmin) | PLATFORM-WIDE | platform-route-coverage + platform-admin-authorization suites |
| `/api/dashboard/ceo` | requiresFeature('hasBasicReports') + inline role gate | Platform-wide (cross-tenant) | requirePlatformAdmin (DB-verified isPlatformAdmin) | PLATFORM-WIDE | platform-route-coverage + platform-admin-authorization suites |
| `/api/dashboard/cfo` | requiresFeature('hasBasicReports') + inline role gate | Platform-wide (cross-tenant) | requirePlatformAdmin (DB-verified isPlatformAdmin) | PLATFORM-WIDE | platform-route-coverage + platform-admin-authorization suites |

## 4. MIXED routes — platform admin OR a narrower verified principal (8)

| Endpoint | Access paths | Notes |
|---|---|---|
| `/api/founder-partners` GET | platform admin only (`isPlatformAdminRecord`) | partner list is platform-wide |
| `/api/founder-partners` POST | session optional; `onboardedBy` set only for platform admin | partner CRM record creation; not a user-role grant |
| `/api/founder-partners/[id]` GET | platform admin OR the partner themself (`partner.userId === session user id`) | self-service read preserved |
| `/api/founder-partners/[id]` PUT | platform admin only | partner record mutation |
| `/api/founder-partners/apply` | authenticated user, own record only (`userId: user.id`) | partner self-onboarding |
| `/api/founder-partners/dashboard` | authenticated partner, own record only | partner self-service |
| `/api/founder-partners/commissions` | authenticated partner, own record only | partner self-service |
| `/api/founder-partners/payout` | authenticated partner, own record only | partner self-service |

## 5. PLATFORM-WIDE via session normalization — editorial CMS (10)

`src/pages/api/admin/content/**` gates on `hasEditorialAccess(session)` /
`isAdmin(session)` / `isEditor|isReviewer|isPublisher(session)`
(`src/lib/content/auth.ts`). These read `session.user.roles` and
`session.user.editorialRoles`:

- `roles.includes('ADMIN')` now only matches DB-verified platform admins
  (session normalization strips `ADMIN` from every other account).
- `editorialRoles` is a separate, explicitly provisioned editorial-staff grant
  loaded onto the session from the user record; it is not tenant-assignable
  through staff APIs.

| Endpoint | Gate | Classification |
|---|---|---|
| `/api/admin/content/articles` GET/POST | `hasEditorialAccess` | PLATFORM-WIDE (editorial staff or platform admin) |
| `/api/admin/content/articles/[id]` GET/PUT/DELETE | `hasEditorialAccess` + `isAdmin` for DELETE | PLATFORM-WIDE |
| `/api/admin/content/articles/[id]/products` | `hasEditorialAccess` | PLATFORM-WIDE |
| `/api/admin/content/articles/[id]/transition` | `hasEditorialRole` | PLATFORM-WIDE |
| `/api/admin/content/media` GET/POST | `hasEditorialAccess` | PLATFORM-WIDE |
| `/api/admin/content/media/[id]` | `hasEditorialAccess` + `isAdmin` | PLATFORM-WIDE |
| `/api/admin/content/media/upload` | `hasEditorialAccess` | PLATFORM-WIDE |
| `/api/admin/content/tags` GET/POST + `/[id]` | `hasEditorialAccess` / `isAdmin` | PLATFORM-WIDE |
| `/api/admin/content/topics` GET/POST + `/[id]` | `hasEditorialAccess` / `isAdmin` | PLATFORM-WIDE |

Residual note: these routes were **not** wrapped in `requirePlatformAdmin`
because legitimate editorial staff may hold `editorialRoles` without being
platform administrators. The tenant-ADMIN path is closed by session
normalization. If the platform later decides all editorial access must require
`isPlatformAdmin`, wrap them then — that is a product decision, not a security
gap.

## 6. TENANT-SCOPED routes audited — correctly unchanged

| Area | Routes | Scope enforcement |
|---|---|---|
| `/api/credits/{balance,history,packages,purchase,usage}` | 5 | business context from session; tenant's own credit wallet |
| `/api/dashboard/{stats,live-metrics,recent-transactions,sales-chart,trial-status}` | 5 | `session.user.businessId`; tenant's own dashboard |
| `/api/cms/posts*` | 2+ | `session.user.businessId` required; all queries scoped to it |
| `/api/marketer/register` | 1 | registers marketer under `session.user.id` |
| `/api/pilot/metrics` | 1 | `ctx.businessId` from `resolveBusinessContext` |
| `/api/realtime/auth` | 1 | channel names prefixed by session `businessId`; residual `roles.includes('ADMIN')` bypass now only matches verified platform admins |
| `/api/payments/irembo/*` | 3 | `resolveBusinessContext`; `ctx.roles` is the normalized session set — the former `isAdmin` cross-tenant invoice bypass is closed |
| kitchen / waiter / station / supplier / sales / support / orders / etc. | many | all derive scope from session `businessId` or `resolveBusinessContext`; `ADMIN` checks now only match platform admins |

## 7. OTHER observations

- `/api/metrics` — Prometheus exposition, unauthenticated by design; exposes
  application counters only, no tenant records. Acceptable; noted for completeness.
- `/api/dev/bootstrap-tap-leave` — hard-blocked when `NODE_ENV === 'production'`.
- Session normalization strips only the literal `ADMIN` value. Other
  non-enum role strings that may exist in legacy `User.roles` data
  (e.g. `CEO`, `EXECUTIVE`, `PARTNERSHIP_MANAGER`) still pass through to the
  session, but they authorize nothing: every platform-wide route now requires
  the DB-verified flag, and tenant-scoped routes scope by `businessId`.
- Executive-role inner checks under `/api/admin/executive/*` and
  `/api/admin/partnership-applications/*` accept role strings such as
  `CFO`/`PARTNERSHIP_MANAGER`; post-wrapper these only see verified platform
  admins, and the checks fail closed.

## 8. Test coverage

| Suite | Tests | Proves |
|---|---|---|
| `tests/security/platform-admin-authorization.test.ts` | 118 | principal matrix (unauth/tenant OWNER·MANAGER·ADMIN·staff/platform-admin/inactive/platform-admin+foreign businessId) against `requirePlatformAdmin` + `verifyPlatformAdmin` |
| `tests/security/platform-route-coverage.test.ts` | 96 | every platform-wide route exports `requirePlatformAdmin`; cfo/ceo have no role-list or `requiresFeature` gate; no tenant OWNER path; `isPlatformAdmin` never written by any API; staff payloads built from explicit field lists; business-context resolver ignores request-supplied ids |
| `tests/security/platform-session-and-entitlement-boundary.test.ts` | 25 | session callback strips `ADMIN` for non-platform accounts; entitlement/subscription checks ignore tenant ADMIN |
| `tests/security/staff-self-promotion-and-payload-shapes.test.ts` | 27 | self-role-change rejection, legacy tenant-ADMIN remediation path, mass-assignment and alternate payload shapes |
| `tests/security/staff-role-escalation.test.ts` | (ported) | POST/PUT role allow-list, cross-business modification, unknown roles |
| `tests/security/custom-role-permissions.test.ts` | (ported) | custom-role permission subset validation |
| `tests/security/phase-a-lock.test.ts` | 27 | P0-2 dashboards: OWNER 403, tenant ADMIN 403, platform admin passes gate, unauth 401 |

Full `tests/security` run: **21 suites / 619 tests — all pass.**
Negative control: the same harness against unmodified `origin/main` code
returned HTTP 200 for tenant-OWNER access to payout/admin routes, confirming
the tests exercise the real attack path.
