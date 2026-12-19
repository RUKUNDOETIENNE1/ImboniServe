# TENANT-ADMIN CROSS-BUSINESS ACCESS — REMEDIATION REPORT (R1 + R2)

**Workstream:** Security / tenant isolation — remediation implementation
**Authorization:** Founder-approved local code implementation of R1 + R2. Production changes NOT authorized.
**Companion documents:** `TENANT-ADMIN-CROSS-BUSINESS-ACCESS-INVESTIGATION.md` (findings), `PLATFORM-ADMIN-ENDPOINT-INVENTORY.md` (route classification)
**Worktree:** `D:\Dev\ImboniResto__sec-r1r2` · branch `security/r1-r2-platform-admin-boundary` · base `origin/main` @ `dc3d4f4`
**Date:** 2026-12-08 · **Classification: PASS (local implementation; production audit/deploy pending founder authorization)**

---

## 1. Executive summary

The investigation confirmed a vulnerable code path on the deployed lineage:
tenant staff-management APIs accepted the platform `ADMIN` role unvalidated,
and ~90 platform-wide endpoints authorized on the bare `roles.includes('ADMIN')`
string with no platform-vs-tenant distinction.

This change set implements both required remediations **locally, on the
vulnerable `origin/main` lineage**, in an isolated worktree:

- **R1 — escalation path closed.** `POST /api/staff`, `PUT /api/staff/[id]`
  and `POST /api/staff/roles` now validate every role assignment against the
  canonical tenant allow-list (`TENANT_ASSIGNABLE_ROLES`), reject platform and
  unknown roles, block self-role changes, verify custom-role scope, and protect
  platform-administrator accounts from tenant management. Ports the proven M1
  design from commit `39517e3` without merging unrelated D-lineage work.
- **R2 — explicit platform boundary.** New `User.isPlatformAdmin` column
  (migration artifact prepared, **not applied**), a DB-verified
  `verifyPlatformAdmin` / `requirePlatformAdmin` canonical mechanism, session
  normalization that strips `ADMIN` from non-platform accounts, and conversion
  of **all 88 platform-wide endpoints** to the canonical wrapper. The
  subscription/plan `isAdmin` bypasses were removed.

**Verification:** 21/21 security suites, **619/619 tests pass**; typecheck
shows **zero new errors** (93 pre-existing baseline errors, unchanged);
negative-control run against unmodified `origin/main` code reproduced the
exploit (tenant OWNER → HTTP 200 on admin routes).

**Not done (by design):** nothing staged, committed, pushed, deployed, or
applied to any database. Production account census, platform-admin
provisioning, migration execution and deployment await explicit founder
authorization (see §11–§12).

## 2. R1 implementation details

Reference: commit `39517e3` ("Closes the M1 ADMIN-escalation vulnerability")
was inspected; its role-policy design was ported. D-lineage code was **not**
merged — only the relevant logic, adapted to this lineage's files.

### Canonical role policy — `src/lib/permissions/staff.ts` (+192 lines)

| Export | Purpose |
|---|---|
| `TENANT_ASSIGNABLE_ROLES` | `['OWNER','MANAGER','CASHIER','FRONT_DESK','WAITER','KITCHEN_MANAGER']` — derived from the permission matrix's `BaseRole` set and the staff UI options. `ADMIN` and every other `UserRole` value deliberately absent. |
| `isTenantAssignableRole(role)` | strict membership test; rejects non-strings, `ADMIN`, unknown values. |
| `tenantBaseRoles(roles)` | reduces a session/DB role array to the tenant set (drops `ADMIN` etc.) before permission computation. |
| `validateCustomRolePermissions(input, holderPerms)` | strict shape + grant-subset rule: a creator may only grant permissions they effectively hold; unknown groups/keys/non-booleans rejected; output sanitized to canonical `true` grants. |
| `sanitizePermissionMatrix(input)` | discards anything unrecognized; explicit `false` dropped (custom roles may only add grants). |
| `getValidatedAssignableRole(customRoleId, businessId, actorPerms)` | custom role must be active **and belong to the actor's server-derived businessId**, and its stored permissions must be within the actor's own effective set. |
| `isActiveCustomRoleOfBusiness`, `getUserEffectivePermissions` (sanitized) | supporting lookups; effective permissions computed from trusted server-side context only. |

### Endpoint enforcement

- **`POST /api/staff`** (`src/pages/api/staff/index.ts`): after business-context
  resolution, `role` must pass `isTenantAssignableRole` → else `400
  INVALID_ROLE` + `PERMISSION_DENIED` security event. Optional `customRoleId`
  must pass `getValidatedAssignableRole` → else `400 INVALID_CUSTOM_ROLE`.
  User creation payload is built from explicit fields (no mass assignment).
- **`PUT /api/staff/[id]`** (`src/pages/api/staff/[id].ts`): target must belong
  to the actor's `businessId` (404 otherwise — no cross-business oracle).
  `PLATFORM_ACCOUNT_PROTECTED`: PUT/DELETE on a user with
  `isPlatformAdmin === true` is refused (403) unless the actor is themselves a
  verified platform admin — tenant admins cannot manage platform accounts.
  Role updates: already-held roles re-sent by the form are tolerated; any
  *new* role must be tenant-assignable → else `400`. **Self-promotion guard:**
  changing own `role` or `customRoleId` → `403 SELF_ROLE_CHANGE_FORBIDDEN`.
  Custom-role changes validated as above. A legacy tenant account holding the
  `ADMIN` role value with `isPlatformAdmin === false` is *not* platform-protected
  and may be remediated (role stripped) through the normal flow.
- **`POST /api/staff/roles`** (`src/pages/api/staff/roles/index.ts`): base role
  restricted to the same tenant list; `permissions` payload must pass
  `validateCustomRolePermissions` against the creator's effective permissions;
  only the sanitized matrix is persisted.

Both POST and PUT share the same canonical policy — no competing validators.
Invalid attempts fail before any write (no partial modification).

## 3. R2 identity model and authorization design

### Chosen mechanism: explicit `User.isPlatformAdmin` boolean

Evaluated alternatives: (a) dedicated `PLATFORM_ADMIN` role — rejected because
`User.roles` is a `String[]` of tenant enum values, a new role string would
still be just another role claim and would require touching every role
comparison; (b) `businessId IS NULL` heuristic — explicitly rejected by the
task (null businessId is not proof of platform authority and could be
spoofed by data anomalies); (c) **`isPlatformAdmin` DB attribute — chosen.**

Properties:

- Impossible to assign through tenant staff APIs (not a role; no API writes it).
- Checked server-side on **every** request via `verifyPlatformAdmin` →
  `prisma.user.findUnique` — JWT/session claims are never trusted for the
  decision, so revocation (flag cleared / `isActive=false`) is effective on the
  next request.
- Independent of `roles[]` and `businessId`.
- Fails closed: missing user, `isActive !== true`, `isPlatformAdmin !== true`,
  or any non-boolean-`true` value → deny. DB errors propagate → caller returns
  500 without invoking the handler.
- `isPlatformAdminRecord(user)` gives the same decision for call sites already
  holding the DB record in-request (used by the 11 admin routes that re-load
  the user and by the founder-partners mixed routes).

### Session normalization (`[...nextauth].ts`)

The session callback now computes `isPlatformAdmin` via `verifyPlatformAdmin`
**only for tokens whose role array claims `ADMIN`** (avoids a DB hit for
ordinary users). Non-platform accounts have `ADMIN` filtered out of
`session.user.roles`; `session.user.isPlatformAdmin` reflects the verified
result. Consequence: every remaining `session.user.roles.includes('ADMIN')`
read in the codebase now means "DB-verified platform admin" — this single
invariant retroactively secures all session-based role checks, including the
editorial CMS gates and tenant-scoped routes.

`requireRole` (`auth.middleware.ts`) was fixed analogously: when `ADMIN` is in
`allowedRoles` or the (optionally DB-refreshed) role array, the match only
counts after `verifyPlatformAdmin`; otherwise `ADMIN` is filtered from the
effective set.

### `withSubscriptionCheck` / commercial policy

- `withSubscriptionCheck`: default `exemptRoles` changed `['ADMIN'] → []`;
  exemption now requires `session.user.isPlatformAdmin === true` (DB-verified
  at session time) or an explicitly configured tenant role. Tenant `ADMIN` no
  longer bypasses subscription enforcement.
- `commercial-policy.ts`: `getEffectivePlanCode` no longer returns
  `ENTERPRISE` for `isAdmin`; `isSubscriptionActive` no longer returns `true`
  for `isAdmin`. `context.isAdmin` is retained for telemetry only. Entitlements
  always derive from the business's own trial/subscription — a platform admin
  identity cannot convert a tenant subscription into Enterprise, and a tenant
  ADMIN cannot obtain Enterprise entitlements.

## 4. Complete platform-admin endpoint inventory

Full per-route table (88 PLATFORM-WIDE + 8 MIXED + 10 editorial + tenant-scoped
audit notes): **`docs/security/PLATFORM-ADMIN-ENDPOINT-INVENTORY.md`**.

Summary:

| Classification | Count | Mechanism |
|---|---|---|
| PLATFORM-WIDE → `requirePlatformAdmin` | 88 | DB-verified `isPlatformAdmin` + `isActive`, per request |
| PLATFORM-WIDE via session normalization (editorial CMS) | 10 | `hasEditorialAccess`/`isAdmin` read normalized session roles; `editorialRoles` remains a separate editorial-staff grant |
| MIXED (platform admin + partner-self) | 8 | `isPlatformAdminRecord` for admin paths; `partner.userId === session user` for self paths |
| TENANT-SCOPED (audited, unchanged) | ~15 groups | session `businessId` / `resolveBusinessContext`; request-supplied ids never consulted |

## 5. CFO/CEO authorization results

`/api/dashboard/cfo` and `/api/dashboard/ceo` previously reduced their gate to
`roles.includes('ADMIN')` (the `CFO`/`CEO`/`EXECUTIVE` strings are not
`UserRole` enum members) and were wrapped in `requiresFeature('hasBasicReports')`
— which additionally *blocked legitimate platform admins* (seed platform users
have `businessId: null`, failing feature resolution) while *admitting* tenant
ADMINs. Both defects are corrected:

| Principal | Before | After |
|---|---|---|
| Unauthenticated | 401 | 401 |
| Tenant OWNER / MANAGER / staff | 403 | 403 |
| Tenant ADMIN (incl. `businessId` manipulation) | **200 path** | 403 |
| Platform admin (`isPlatformAdmin`, active) | 400/403 (feature gate) or 200 | authorized (handler runs) |
| Platform admin, `isActive=false` | n/a | 403 |

Verified by `phase-a-lock.test.ts` (updated) and the platform-admin matrix
suite. These remain platform-wide aggregates — not converted to tenant
reports (product decision already made).

## 6. Subscription and entitlement bypass results

| Path | Before | After |
|---|---|---|
| `getEffectivePlanCode(isAdmin)` | `ENTERPRISE` | derives from trial/subscription only |
| `isSubscriptionActive(isAdmin)` | `true` | derives from trial/subscription only |
| `withSubscriptionCheck` exemptRoles | `['ADMIN']` default | `[]` default; exemption requires `session.user.isPlatformAdmin === true` |
| `requireRole(['ADMIN'], verifyInDb)` | DB roles could satisfy ADMIN | `ADMIN` counts only after `verifyPlatformAdmin` |

Tenant OWNER/MANAGER/staff entitlements are unchanged (all existing
subscription/entitlement tests remain green).

## 7. Schema and migration changes

- `prisma/schema.prisma`: `User.isPlatformAdmin Boolean @default(false)` added.
- `prisma/migrations/20261208120000_user_is_platform_admin/migration.sql`:
  `ALTER TABLE "User" ADD COLUMN "isPlatformAdmin" BOOLEAN NOT NULL DEFAULT false;`
  — additive, constant-default (metadata-only on PostgreSQL 11+), **secure
  default false for all existing and new rows**. **NOT applied to any database.**
- `prisma generate` was run locally so the client knows the field; no `db push`,
  no `migrate dev/deploy`.

## 8. Regression test inventory and results

New/updated suites under `tests/security/` (all mocked — no real customer data):

| Suite | Tests | Coverage |
|---|---|---|
| `platform-admin-authorization.test.ts` | 118 | full principal matrix vs `requirePlatformAdmin`/`verifyPlatformAdmin`: unauth→401; OWNER/MANAGER/ADMIN/staff→403; active platform admin→authorized; inactive→403; DB error→500 fail-closed; foreign `businessId` in query/body ignored; `PERMISSION_DENIED` event emitted |
| `platform-route-coverage.test.ts` | 96 | static guard: every platform-wide route exports `requirePlatformAdmin`; cfo/ceo carry no role-list/`requiresFeature` gate; no OWNER path in admin routes; the three previously-unauthenticated queue routes wrapped; `isPlatformAdmin` never written by any API file; staff payloads built from explicit field lists; `resolveBusinessContext` never reads request ids |
| `platform-session-and-entitlement-boundary.test.ts` | 25 | session callback strips `ADMIN` for non-platform tokens; keeps it only for DB-verified platform admins; inactive/unknown fail closed; subscription/entitlement checks ignore tenant ADMIN |
| `staff-self-promotion-and-payload-shapes.test.ts` | 27 | self role/custom-role change → 403; legacy tenant-ADMIN remediable; mass-assignment (`roles`, `isPlatformAdmin`, `businessId` in body) ignored; alternate payload shapes cannot bypass |
| `staff-role-escalation.test.ts` (ported) | included in 619 | POST/PUT allow-list, cross-business target → 404, unknown role → 400 |
| `custom-role-permissions.test.ts` (ported) | included in 619 | grant-subset validation, sanitized persistence |
| `phase-a-lock.test.ts` (updated) | 27 | P0-2 dashboards re-asserted under new boundary; stale "ADMIN passes" expectation corrected to "tenant ADMIN → 403"; added explicit platform-admin pass case; Redis/queue import stubbed |

**Results:** `npx jest tests/security` → **21 suites, 619 tests, all pass.**
Unit suites touching authz (`tests/unit/rbac`, `whatsapp-order`) pass.
`tests/integration/payment-lifecycle` requires a live `DATABASE_URL` —
environmental, unchanged by this work.

**Negative control:** the route-coverage harness was executed against
unmodified `origin/main` handler copies — tenant OWNER received **HTTP 200** on
`/api/admin/payout/queue`, `/api/admin/payout/[id]/approve` and unauthenticated/
tenant access on `/api/admin/queue/health`, reproducing the vulnerability and
proving the tests exercise the real path (fixtures removed afterwards).

**Not covered / gaps:** no live-DB integration test of the migration (by
design); editorial CMS routes rely on session normalization rather than the
wrapper (documented); ~40 converted routes retain redundant inner session-role
checks that fail closed (documented in inventory §3); other non-enum legacy
role strings are not stripped from sessions but authorize nothing.

## 9. Build and static-analysis results

- `npx tsc --noEmit`: **93 errors — identical to the `origin/main` baseline.**
  The only error-bearing touched file is `src/pages/api/dashboard/ceo.ts`
  (4 errors at lines 603/614/624), and `git show HEAD:` confirms that code is
  byte-identical to baseline — pre-existing `BranchHealthScore` arithmetic
  type errors, unrelated to the auth change. Zero new type errors.
- `prisma validate`: schema parses (generate succeeded).
- Full production `next build` was **not** run (worktree shares no build
  pipeline; typecheck + tests are the verification gate for this change).
  Flagged as a pre-deploy step in §12.

## 10. Read-only production census SQL

For whoever obtains authorized production DB access (do **not** run against QA
and assume it answers for prod):

```sql
-- 1. All accounts holding the ADMIN role value
SELECT id, email, "businessId", "isActive", "createdAt",
       "isPlatformAdmin"   -- absent until migration applied; omit pre-migration
FROM "User"
WHERE 'ADMIN' = ANY("roles");

-- 2. Same, split by tenant association (pre-migration shape)
SELECT
  COUNT(*) FILTER (WHERE "businessId" IS NOT NULL) AS tenant_admins,
  COUNT(*) FILTER (WHERE "businessId" IS NULL)     AS unassociated_admins,
  COUNT(*)                                          AS total_admin_role_users
FROM "User"
WHERE 'ADMIN' = ANY("roles");

-- 3. Accounts that look like platform staff (no business) for provisioning review
SELECT id, email, "roles", "isActive", "createdAt"
FROM "User"
WHERE "businessId" IS NULL
ORDER BY "createdAt";

-- 4. Evidence of prior escalation attempts (security event log, if populated)
SELECT "createdAt", "userId", "eventType", metadata
FROM "SecurityEvent"
WHERE "eventType" IN ('STAFF_CREATE','STAFF_UPDATE','PERMISSION_DENIED')
  AND (metadata->>'attemptedRole' = 'ADMIN'
       OR metadata->>'reason' LIKE '%role%')
ORDER BY "createdAt" DESC
LIMIT 200;

-- 5. Staff-role assignments that produced ADMIN (post-fix audit trail)
SELECT u."businessId", u.email, u."createdAt"
FROM "User" u
WHERE 'ADMIN' = ANY(u."roles") AND u."isActive" = true;
```

Interpretation guide: any row from query 1/2 with `businessId IS NOT NULL` is a
**tenant account holding platform authority under the old model** — the exact
exposed population. Query 4 surfaces attempted escalations if the event log was
enabled. Access history for CFO/CEO/admin handlers is **not** recorded on
success — absence of logs proves nothing (stated in the investigation).

## 11. Remaining production account-provisioning requirements

1. Run census SQL (§10) on production.
2. Decide the legitimate platform-admin set from census results — do **not**
   auto-promote every `ADMIN`.
3. Apply migration `20261208120000_user_is_platform_admin` (additive,
   default false — safe ordering: apply **before or with** the code deploy;
   code tolerates the column absent only until generate/deploy alignment, so
   deploy code and migration together).
4. Provision each legitimate platform admin explicitly:
   `UPDATE "User" SET "isPlatformAdmin" = true WHERE id = '<verified id>';`
   Recommended to also retain `'ADMIN'` in `roles[]` — not required by
   `requirePlatformAdmin` (which reads only the flag), but keeps residual
   inner session/DB role checks and the subscription-check exemption
   consistent (see inventory §3/§7 notes).
5. Remediate legacy tenant `ADMIN` role values (strip `ADMIN` from
   `roles[]` for accounts that are not platform admins) — optional hardening;
   session normalization already neutralizes them.
6. Until provisioning completes, **all** platform-wide endpoints return 403 —
   including for legitimate admins. This is the intended fail-closed window;
   keep it short and communicate it.

## 12. Production deployment and rollback plan

Pre-deploy (founder-authorized steps only):

1. Confirm production SHA from Vercel dashboard (still unknown — fingerprint
   evidence says the deployed build predates `124c6a1`).
2. `next build` in a clean checkout of this branch; resolve any build-only
   issues (typecheck baseline is unchanged).
3. Backup/verify DB restore point before migration.
4. Apply migration, then deploy code (or deploy code that tolerates the column
   first — the code selects the field explicitly, so migration-first is the
   safe order).
5. Post-deploy verification: repeat the §4 principal matrix against staging or
   production with test accounts; confirm 401/403 matrix and one authorized
   platform-admin smoke test per area (admin overview, cfo, credits/admin,
   queue/health).
6. Rollback: revert deploy to previous SHA **and** the column may remain
   (additive, harmless to old code — old code ignores unknown columns). If the
   migration itself must be reversed:
   `ALTER TABLE "User" DROP COLUMN "isPlatformAdmin";` — only after code rollback.

## 13. All modified files

101 modified + 9 new paths (see `git status` §14). Groups:

- **Schema/migration:** `prisma/schema.prisma`, `prisma/migrations/20261208120000_user_is_platform_admin/`
- **New auth core:** `src/lib/auth/platform-identity.ts`, `src/lib/middleware/platform-admin.middleware.ts`
- **Session/types:** `src/pages/api/auth/[...nextauth].ts`, `src/types/next-auth.d.ts`
- **Middleware/policy:** `src/lib/middleware/auth.middleware.ts`, `src/lib/middleware/withSubscriptionCheck.ts`, `src/lib/commercial/commercial-policy.ts`
- **R1 role policy + staff APIs:** `src/lib/permissions/staff.ts`, `src/pages/api/staff/index.ts`, `src/pages/api/staff/[id].ts`, `src/pages/api/staff/roles/index.ts`
- **88 platform-wide routes** → `requirePlatformAdmin` (80 under `api/admin/`, 6 `api/credits/admin/`, `api/dashboard/ceo`, `api/dashboard/cfo`)
- **Mixed founder-partners:** `api/founder-partners/index.ts`, `api/founder-partners/[id].ts` (admin paths → `isPlatformAdminRecord`)
- **11 admin routes** whose inner DB-record check read raw `roles` → now `isPlatformAdminRecord(user)` (affiliates ×4, founder-codes ×2, admin/founder-partners ×5)
- **Tests:** 6 new security suites + `phase-a-lock.test.ts` update + route-coverage allow-list update

## 14. Git status before and after

- **Before:** worktree created clean at `dc3d4f4` (`origin/main` HEAD); 0 modifications.
- **After:** 110 porcelain entries — 101 modified files, 9 untracked
  (migration dir, `src/lib/auth/`, `platform-admin.middleware.ts`, 6 test
  files). **Nothing staged, committed, pushed, merged, or deployed.**
- C (`C:\Dev\ImboniResto`) and D (`D:\Dev\ImboniResto__canonical`) working
  trees untouched. The separate `ImboniResto__security-role-escalation`
  worktree (prior D-lineage WIP) was inspected and left untouched.

## 15. Statement on production changes

**No production database was connected to for writes; no migration was
applied anywhere; no production records, roles, or deployments were changed.
No code was staged, committed, pushed, merged, or deployed.** All work is
local, uncommitted, in `D:\Dev\ImboniResto__sec-r1r2`. The only database ever
contacted during this workstream remains the previously-identified QA Supabase
project (read-only census in the investigation phase); this remediation phase
performed no database access at all.

---

## Acceptance-criteria self-assessment

| # | Criterion | Status |
|---|---|---|
| 1 | Staff endpoints cannot grant platform privileges | ✅ allow-list + self-guard + platform-account protection, tested |
| 2 | Tenant administration functional within boundaries | ✅ tenant roles preserved; custom-role subset rule; tests green |
| 3 | Platform authority requires explicit trusted designation | ✅ `isPlatformAdmin` DB flag, per-request verified |
| 4 | All platform-wide endpoints use canonical mechanism | ✅ 88 wrapped; 10 editorial via normalized session (documented); inventory complete |
| 5 | CFO/CEO no longer rely on generic ADMIN | ✅ `requirePlatformAdmin`; role-list gate removed |
| 6 | Subscription/plan checks don't mistake tenant ADMIN | ✅ bypasses removed; exemption requires verified flag |
| 7 | Cross-tenant regression tests pass | ✅ 619/619 security tests incl. cross-tenant cases |
| 8 | Documented provisioning path | ✅ §11 |
| 9 | Local build/tests pass or limitations reported | ✅ tests green; tsc = baseline; `next build` flagged for pre-deploy |
| 10 | No production data/deployed code changed | ✅ §15 |

**Classification: PASS** — R1+R2 implemented, route coverage complete,
required local tests pass. Production-side items (census, provisioning,
migration execution, deploy, post-deploy verification) are explicitly
authorized-pending and documented in §10–§12.
