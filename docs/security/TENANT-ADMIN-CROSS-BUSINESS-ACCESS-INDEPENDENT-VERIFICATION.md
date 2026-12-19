# TENANT-ADMIN CROSS-BUSINESS ACCESS — INDEPENDENT VERIFICATION (R1 + R2)

**Type:** Independent, read-only verification of the completed R1 + R2 remediation.
**Verifier:** Devin (independent pass — inspected the actual diff, not only the remediation report).
**Date:** 2026-12-08
**Restrictions honored:** no code/migration modified, nothing staged/committed/pushed/deployed, no DB access, no production contact, C worktree untouched, homepage P1 not resumed.

---

## 1. Exact branch, base SHA, working-tree status

| Item | Value |
|---|---|
| Worktree | `D:\Dev\ImboniResto__sec-r1r2` (isolated; C `D:\Dev\ImboniResto` untouched) |
| Branch | `security/r1-r2-platform-admin-boundary` |
| Base | `origin/main` @ `dc3d4f4` |
| HEAD | `dc3d4f4` (unchanged — nothing committed) |
| Working tree | **112 entries**: 101 modified files, 11 untracked |
| Diffstat | `101 files changed, 714 insertions(+), 177 deletions(-)` |
| Staged | **0 files** — `git status --porcelain` shows no staged entries |

Untracked entries (all intentional deliverables): `src/lib/auth/platform-identity.ts`, `src/lib/middleware/platform-admin.middleware.ts`, `prisma/migrations/20261208120000_user_is_platform_admin/`, and the new security test files + docs.

**Verdict on state:** the remediation exists only as uncommitted working-tree changes on a branch based on the vulnerable `origin/main` lineage. This matches the stop conditions.

---

## 2. Files and authorization paths inspected

### Core enforcement chain (read in full)

| File | Role | Verified |
|---|---|---|
| `src/lib/auth/platform-identity.ts` | `verifyPlatformAdmin(userId)` — DB lookup, requires `isActive && isPlatformAdmin === true`, strict boolean check, fail-closed on error/missing row; `isPlatformAdminRecord(user)` for already-loaded records | ✅ |
| `src/lib/middleware/platform-admin.middleware.ts` | `requirePlatformAdmin(handler)` — 401 unauthenticated / 403 non-platform (logs `PERMISSION_DENIED`) / 500 on identity-check failure; attaches `req.platformAdmin` | ✅ |
| `src/pages/api/auth/[...nextauth].ts` (~L237–268) | Session callback strips `ADMIN` from `session.user.roles` unless `verifyPlatformAdmin(t.sub)` passes; sets `session.user.isPlatformAdmin` | ✅ |
| `src/types/next-auth.d.ts` + `AppSession` type | `isPlatformAdmin` type augmentation | ✅ |
| `src/lib/middleware/auth.middleware.ts` `requireRole` (~L85–97) | `ADMIN` counts only when `verifyPlatformAdmin` passes — fixes the DB-refreshed-roles path | ✅ |
| `src/lib/permissions/staff.ts` (+192 lines) | `TENANT_ASSIGNABLE_ROLES` (ADMIN excluded), `isTenantAssignableRole`, `getValidatedAssignableRole`, `tenantBaseRoles`, `validateCustomRolePermissions`, `sanitizePermissionMatrix` | ✅ |
| `src/lib/commercial/commercial-policy.ts` | `isAdmin` ENTERPRISE bypass removed — telemetry-only now (17 diff lines) | ✅ |
| `src/lib/middleware/withSubscriptionCheck.ts` | `exemptRoles` default `[]`; exempts only `session.user.isPlatformAdmin === true` | ✅ |
| `prisma/schema.prisma` L64 | `isPlatformAdmin Boolean @default(false)` on `User` | ✅ |
| `prisma/migrations/20261208120000_user_is_platform_admin/migration.sql` | See §7 | ✅ |

### Staff write paths (all role-mutating endpoints traced)

| Endpoint | Writes | Guard verified |
|---|---|---|
| `POST /api/staff` (`staff/index.ts`) | creates user + `roles:[role]` | OWNER-only caller gate; `getValidatedAssignableRole` against allow-list; payload built from explicit field list (no mass-assignment of `isPlatformAdmin`/`roles`/`businessId`) |
| `PUT /api/staff/[id]` (`staff/[id].ts`) | updates role/status | target lookup scoped to session `businessId` (foreign → 404); `SELF_ROLE_CHANGE_FORBIDDEN`; `PLATFORM_ACCOUNT_PROTECTED`; legacy tenant-ADMIN (`flag=false`) remains remediable/demotable; re-submitting unchanged `ADMIN` cannot re-grant |
| `DELETE /api/staff/[id]` | deactivates | same scoping + protected-account guard |
| `POST /api/staff/roles` (`staff/roles/index.ts`) | custom-role grant matrix | grant-subset validation — cannot grant permissions the caller lacks; cannot mint ADMIN-equivalent |

**Independent check for other write paths:** `AdminService.updateUserRoles` exists in `src/lib/services/admin.service.ts` but has **zero callers** outside its own definition (grep across `src/`) — dead code, not reachable via any route. No other endpoint writes `user.roles` outside the staff surface (verified by the static guard test at `platform-route-coverage.test.ts` L110–120, which asserts no `prisma` write anywhere under `src/` sets `isPlatformAdmin` and that staff endpoints build write payloads from explicit field lists).

### Platform-admin route surface

- `grep -rln "requirePlatformAdmin" src/pages/api/` → **88 files**
- Of those, under `src/pages/api/admin/` → **80** (all non-`admin/content/` routes)
- Remaining 8: `dashboard/cfo.ts`, `dashboard/ceo.ts`, `credits/admin/{adjust,analytics,feature-costs,ledger,policies,wallets}.ts`
- `admin/content/*` (10 routes) intentionally **not** wrapped — editorial role system (see §5)
- `founder-partners/*` use inline `isPlatformAdminRecord(user)` on DB-loaded records — equivalent mechanism
- Spot-verified exports: `export default requirePlatformAdmin(handler)` / `requirePlatformAdmin(baseHandler)` on `admin/affiliates/index.ts`, `dashboard/cfo.ts`, and the credits/admin set

---

## 3. Endpoint inventory reconciliation

Claimed: 88 converted platform-wide endpoints.

Independent enumeration result:

| Category | Count | Mechanism | Classification |
|---|---|---|---|
| `src/pages/api/admin/**` (non-content) | 80 | `requirePlatformAdmin` wrapper | PLATFORM-WIDE ✅ |
| `src/pages/api/credits/admin/*` | 6 | `requirePlatformAdmin` wrapper | PLATFORM-WIDE ✅ |
| `src/pages/api/dashboard/{cfo,ceo}.ts` | 2 | `requirePlatformAdmin` wrapper | PLATFORM-WIDE ✅ |
| `src/pages/api/admin/content/*` | 10 | editorial `hasEditorialAccess`/`isAdmin` (session-normalized) | TENANT/editorial — see §5 |
| `src/pages/api/founder-partners/*` | ~8 | `isPlatformAdminRecord` inline + partner self-service branch | MIXED — platform actions flag-gated, partner actions self-scoped |
| `src/pages/api/die/**` (~60 routes) | ~60 | `resolveBusinessContext` / `requirePermission` / `requireTableSessionAccess` | TENANT-ADMIN — business scope from server-side context |
| `reports/*`, `usage/stats`, `sync*`, `portal/*`, `affiliate/*`, `service-replay/*`, `service-risks/*` | ~20 | `resolveBusinessContext` or session-scoped queries | TENANT-ADMIN |
| No-auth-keyword remainder (~50) | ~50 | health, metrics, qr/templates, public/content, referrals/leaderboard, mtn-momo callback, plugins | OTHER — legitimately public by design |

**Reconciliation: the claimed 88 is exact** — 80 + 6 + 2 = 88 files using `requirePlatformAdmin`, matching the remediation report and the static coverage guard (which independently globs `src/pages/api` and asserts ≥80 admin routes all wrapped).

**CFO/CEO confirmed:** both handlers' inner `roles.includes(...)` gates removed; `requiresFeature('hasBasicReports')` entitlement wrapper replaced by `requirePlatformAdmin`. `CFO`/`CEO`/`EXECUTIVE` are not `UserRole` enum members — they were dead checks; authorization now reduces solely to the DB-verified flag.

---

## 4. R1 verification — staff escalation paths

| Requirement | Result |
|---|---|
| Canonical tenant-assignable allow-list | ✅ `TENANT_ASSIGNABLE_ROLES` = OWNER/MANAGER/CASHIER/FRONT_DESK/WAITER/KITCHEN_MANAGER — `ADMIN` excluded |
| Server-side validation (not UI-only) | ✅ `getValidatedAssignableRole` enforced in POST + PUT + roles endpoints |
| Reject platform-only role | ✅ `ADMIN` → 400 on create/update |
| Reject unknown/malformed values | ✅ tested via `it.each` payload-shape cases (400) |
| Alternate payload shapes can't bypass | ✅ explicit field-list payload construction; mass-assignment test asserts `isPlatformAdmin`/`roles`/`businessId` in body are never persisted |
| Target business association | ✅ lookup scoped to session `businessId`; foreign target → 404 (no write, no existence leak) |
| Self-promotion / self-role-change | ✅ `SELF_ROLE_CHANGE_FORBIDDEN` (403) for role changes; non-role self-edits still 200 |
| Protected platform accounts | ✅ `PLATFORM_ACCOUNT_PROTECTED` — tenant admins cannot manage flag-bearing accounts |
| POST and PUT same policy | ✅ both route through `getValidatedAssignableRole` |
| Fail-safe (no partial writes) | ✅ validation precedes any write; tests assert no `prisma.user.update/create` on rejection |
| Legacy tenant-ADMIN remediation | ✅ flag=false ADMIN can be demoted/deactivated but not re-granted |

**Attack-chain closure proven by tests, not just helper units:** `staff-self-promotion-and-payload-shapes.test.ts` (27 tests) and `staff-role-escalation.test.ts` exercise real handler invocations asserting HTTP status codes and persisted payloads.

---

## 5. Remaining `ADMIN` / `isAdmin` checks — full classification

Search of `src/` for `roles.includes('ADMIN')`, `isAdmin`, `isPlatformAdmin` — every occurrence classified:

### A. Session-layer checks — SAFE (normalized upstream)

Any `session.user.roles.includes('ADMIN')` is now safe **because the session callback strips `ADMIN` unless `verifyPlatformAdmin(t.sub)` passes`**. These are defense-in-depth leftovers, unreachable for attack:

- ~40 converted admin routes retain redundant inner session-role checks (`affiliates/*`, `founder-codes/*`, `finance/*`, `payments/ops/*`, `sales-pipeline/*`, `subscriptions.ts`, `marketers/*`, `marketplace/*`, `reconciliation.ts`, `feature-flags.ts`, `business-approvals/*`). The `requirePlatformAdmin` wrapper denies non-platform callers **before** the handler runs; DB `roles[]` retaining a legacy `ADMIN` string cannot reopen anything because the wrapper checks the flag, not roles.
- `src/pages/api/payments/irembo/create-invoice.ts` — cross-tenant bypass via `ctx.roles` ADMIN: `ctx` derives from the normalized session, so tenant ADMIN no longer satisfies it. **Closed.**
- `src/pages/api/auth/security-events.ts` — `isAdmin` branch lets a caller query other users' events; post-normalization only platform admins reach it.
- `src/pages/api/public/order/link.ts` L32 — `role === 'ADMIN'` staff-link minting: tenant ADMIN loses this. Intended consequence (staff-link minting is a platform/staff capability); documented.

### B. DB-record checks converted to flag — SAFE

- 11 admin routes that re-checked raw `user.roles.includes('ADMIN')` on DB records were converted to `isPlatformAdminRecord(user)` — no legacy ADMIN-only branch remains.

### C. Editorial CMS — SAFE (tenant-scoped by design)

- `src/pages/api/admin/content/*` (10), `src/lib/content/auth.ts` (`hasEditorialAccess`/`isAdmin` → `roles.includes('ADMIN')`), `src/lib/services/cms.service.ts`, `src/lib/services/editorial.service.ts`.
- **Classification:** TENANT-ADMIN/editorial. These manage CMS content within editorial roles; session normalization means `ADMIN` here = platform admin OR the editorial system's own role semantics. Content management is not platform-wide financial/user data. Not wrapped — correct, since editorial staff legitimately lack `isPlatformAdmin`. No cross-business data exposure: content is global-by-design editorial material, not tenant records.

### D. Tenant-scoped shortcuts — SAFE

- `src/pages/api/marketer/register.ts` — `ADMIN||OWNER` gate is within the caller's own business context.
- `src/pages/api/realtime/auth.ts` — channel authorization for own-business channels.
- `src/pages/api/pilot/metrics.ts` — tenant metrics.
- All `die/**`, `reports/*`, `sync*`, `portal/*`, `affiliate/*`, `service-replay/*`, `service-risks/*` — business scope derived from `resolveBusinessContext`/session `businessId`, never request-supplied.

### E. Telemetry-only — SAFE

- `src/lib/middleware/withFeatureCheck.ts` (~L96, ~517) still computes `isAdmin` from roles, but `commercial-policy.ts` no longer uses it for ENTERPRISE-plan or subscription decisions — telemetry only. Tenant ADMIN cannot obtain ENTERPRISE entitlements or bypass subscription checks.

### F. Dead / provisioning — SAFE, noted

- `AdminService.updateUserRoles` — no callers (dead code).
- `prisma/seed.ts` L184 creates `admin@imboni.resto` with `roles:['ADMIN']` but **does not set `isPlatformAdmin:true`** → post-deploy a fresh seed fails closed (no platform access). Fail-closed is correct; recommend updating the seed to set the flag for the intended system admin, or rely on the documented provisioning step. **Minor observation, not a defect.**

### G. Frontend — out of API scope, noted

- `src/components/DashboardLayout.tsx`, `src/pages/admin/*` reference `ADMIN` for UI gating. Client-side gating is cosmetic; all backing APIs are now flag-gated. A tenant ADMIN may still *see* admin-nav UI but every call returns 403. Acceptable for this task; UX cleanup is a follow-up.

### H. Pre-existing minor exposure — UNRELATED, flagged for follow-up

- `src/pages/api/die/control-plane/overview.ts` + `ecosystem/health.ts` require only an authenticated session + `resolveBusinessContext` (any tenant user), and return **platform plugin-ecosystem aggregates** (plugin counts, health scores, `marketplaceCoverage`, `runtimeWarnings`). Verified the snapshot shape contains **no per-business/customer/financial records** — only plugin-system metadata. Low sensitivity, pre-existing, unrelated to the ADMIN escalation (these routes never used ADMIN checks). **Recommend a follow-up review** deciding whether control-plane telemetry should require platform-admin; not a blocker for R1/R2.

---

## 6. CFO/CEO + subscription/entitlement verification

| Check | Result |
|---|---|
| CFO inner role gate removed | ✅ diff shows `userRoles.some(...)` block deleted; comment documents wrapper enforcement |
| CEO same | ✅ same pattern |
| `requiresFeature` entitlement wrapper replaced | ✅ both now `export default requirePlatformAdmin(...)` |
| `isAdmin` → ENTERPRISE plan bypass | ✅ removed from `commercial-policy.ts` (telemetry-only) |
| `isSubscriptionActive` ADMIN shortcut | ✅ removed |
| `withSubscriptionCheck` ADMIN exemption | ✅ `exemptRoles` default `[]`; exempts only `session.user.isPlatformAdmin === true` |
| Tenant entitlements unchanged | ✅ OWNER/MANAGER/staff plan logic untouched; only the ADMIN-derived override removed |
| Legitimate platform admin access | ✅ explicit via flag; does not convert any tenant subscription to Enterprise |

---

## 7. Migration artifact inspection (not applied)

`prisma/migrations/20261208120000_user_is_platform_admin/migration.sql`:

```sql
ALTER TABLE "User" ADD COLUMN "isPlatformAdmin" BOOLEAN NOT NULL DEFAULT false;
```

| Property | Assessment |
|---|---|
| Default | `false` — **secure**: no existing or new user gains platform authority |
| Auto-promotion of ADMIN accounts | **None** — deliberate; prevents silent privilege grant |
| Grants / role changes | None — additive column only |
| Compatibility | Additive `BOOLEAN NOT NULL DEFAULT false`; metadata-only on PostgreSQL 11+ (constant default, no table rewrite); Prisma schema L64 matches |
| Unintended privilege | None — fail-closed until explicit provisioning |
| Applied? | **No** — file only, per constraints |

Header comment correctly documents the secure-default rationale and points to the remediation report for provisioning.

---

## 8. Test commands and actual results

### Commands run (this verification)

```
cd D:\Dev\ImboniResto__sec-r1r2
npx jest tests/security --silent
→ Test Suites: 21 passed, 21 total
→ Tests:       619 passed, 619 total
→ Time:        9.557 s
```

### Do the tests exercise allowed AND denied? — YES, verified by reading assertions (not just the count)

| Suite | Coverage confirmed |
|---|---|
| `platform-admin-authorization.test.ts` | 14-principal matrix via real handler invocation: unauthenticated→401, session-without-id→401, tenant OWNER/MANAGER/WAITER→403, legacy tenant ADMIN (flag false)→403, OWNER+ADMIN→403, manipulated `businessId`→403, deleted user→403, inactive platform admin→403, truthy non-boolean flag (`"true"`, `1`)→403, explicit platform admin→200, platform admin without session ADMIN (DB authoritative)→200. Plus: revocation immediacy, fail-closed 500 on DB error, `PERMISSION_DENIED` event, session-user-id (never request value) lookup. Applied to CFO/CEO/credits-admin handlers asserting services are never reached on denial. |
| `platform-route-coverage.test.ts` | Static guard: globs `src/pages/api`, asserts ≥80 admin routes discovered (anti-silent-match), each default-exports `requirePlatformAdmin`; asserts CFO/CEO have no inner role gate or `requiresFeature`; asserts no platform route lets tenant OWNER through an inner gate; allow-lists flag references; asserts no prisma write sets `isPlatformAdmin`; asserts staff payloads use explicit field lists; asserts business-context resolver never reads businessId from request. |
| `staff-self-promotion-and-payload-shapes.test.ts` | 27 tests: MANAGER→OWNER 403, MANAGER→ADMIN 400, OWNER→self-ADMIN 400, self-role-change 403 `SELF_ROLE_CHANGE_FORBIDDEN`, cross-business read-modify 404, cross-business deactivate 404, session-scoped target lookup, mass-assignment never persists `isPlatformAdmin`/`roles`/`businessId` (POST 201 writes exactly validated role), malformed payload `it.each`→400, legacy tenant-ADMIN demote 200 / deactivate 200 / re-submit-unchanged cannot re-grant / new ADMIN grant still 400. |
| `staff-role-escalation.test.ts`, `custom-role-permissions.test.ts`, `platform-session-and-entitlement-boundary.test.ts` | Ported/new suites covering role-escalation, custom-role grant-subset, session normalization + entitlement boundary — all passing. |
| `phase-a-lock.test.ts` (modified) | Updated mocks for `requirePlatformAdmin`/platform-identity; exec-dashboard auth tests corrected to the new contract. |

Both allowed (200/201) and denied (400/403/404/500/401) paths are asserted with real HTTP status codes and persistence checks — this is not helper-only testing.

**Known unrelated failure (pre-existing, environmental):** `tests/integration/payment-lifecycle.test.ts` fails on `DATABASE_URL` not set — environment limitation, unrelated to this change.

---

## 9. Build result

```
DATABASE_URL="postgresql://build:build@localhost:5432/buildcheck" \
NEXTAUTH_SECRET="build-validation-secret-..." \
NEXTAUTH_URL="http://localhost:3000" \
npx next build
```

| Step | Result |
|---|---|
| Env validation | ✅ passed (dummy values; no real DB contacted — all API routes are `ƒ` dynamic, no build-time queries) |
| `✓ Compiled successfully` | ✅ |
| Type validation | **Skipped** — project `next.config` sets `typescript.ignoreBuildErrors` (pre-existing config, not introduced by this change) |
| Lint | Skipped (same config) |
| Static generation | ✅ 404/404 pages generated |
| Route emission | ✅ all pages + API routes emitted; Middleware 25.5 kB |
| **Final** | **BUILD PASS** (exit 0) |

**Environmental note:** a bare `npx next build` fails at env validation (`DATABASE_URL`, `NEXTAUTH_SECRET` missing — no `.env.local` exists in this worktree). This is an environment blocker, not a code defect; resolved for validation with dummy values.

**Type-check honesty:** standalone `tsc` reports ~121 errors, of which only ~4 are in touched files (`src/pages/api/dashboard/ceo.ts` L603/614/624 — `BranchHealthScore` arithmetic, byte-identical pre-existing code) and ~93 are in untouched files (FeatureGate `PlanCode`, trial-eligibility, queue-watchdog `getQueue`) — all present on `origin/main` baseline. `next build` skips type validation per project config, so the build pass does not certify type-correctness; the delta vs baseline is nil.

---

## 10. Confirmed defects

**None found that break R1 or R2.**

Minor observations (non-blocking, documented for follow-up):

1. `prisma/seed.ts` creates the system admin with `roles:['ADMIN']` but no `isPlatformAdmin:true` → fails closed post-deploy. Recommend setting the flag in seed or relying on documented provisioning.
2. ~40 converted routes retain redundant inner session-role checks — fail-closed and unreachable for attack; cosmetic cleanup optional.
3. `die/control-plane/*` exposes low-sensitivity plugin-ecosystem aggregates to any authenticated tenant user — pre-existing, unrelated to ADMIN escalation; recommend separate review.
4. Frontend admin-nav UI still keys on `ADMIN` — cosmetic; all backing APIs return 403 for non-platform.
5. `AdminService.updateUserRoles` is dead code — no callers; harmless.

---

## 11. Final verdict

# ✅ PASS (local remediation)

| Criterion | Result |
|---|---|
| Tenant staff endpoints cannot grant platform privileges | ✅ R1 — allow-list + all guards verified |
| Tenant administration functional within boundaries | ✅ tenant-scoped ops preserved; tests assert 200/201 on permitted paths |
| Platform authority requires explicit trusted designation | ✅ `isPlatformAdmin` flag, DB-verified per request, fail-closed |
| All platform-wide endpoints use canonical mechanism | ✅ 88/88 wrapped + 11 internal checks converted + founder-partners inline flag checks |
| CFO/CEO no longer rely on generic ADMIN | ✅ inner gates removed; wrapper only |
| Subscription/plan checks don't mistake tenant ADMIN | ✅ bypasses removed; `exemptRoles=[]` |
| Cross-tenant regression tests pass | ✅ 619/619 security tests; both allowed+denied asserted |
| Documented provisioning path | ✅ remediation report §11 + migration header |
| Local build/tests pass or limitations reported | ✅ build PASS; type-check delta nil vs baseline; env blocker documented |
| No production data/deployed code changed | ✅ confirmed — read-only, nothing applied |

**Caveat carried forward (not a defect of this change):** production exposure remains **unverified** — the deployed SHA is still unknown and no production DB census has been run (forensic SQL is in the remediation report §10). This PASS certifies the *local remediation code*, not the production posture. Deployment, migration execution, platform-admin provisioning, and post-deploy verification all remain **unauthorized and pending**.

---

*Verification performed read-only against the working tree. No files were modified by this verification except this report. Stop condition honored — awaiting explicit founder authorization for any production activity.*
