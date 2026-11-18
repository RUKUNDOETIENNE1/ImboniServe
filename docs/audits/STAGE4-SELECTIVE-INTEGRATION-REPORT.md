# STAGE 4 — SELECTIVE SECURITY & TENANT-INTEGRITY INTEGRATION (2026-11-18)

Canonical: `integration/canonical-baseline-2026-11-17` @ worktree `D:\Dev\ImboniResto__canonical`
Base: `ce5d8d7` (Stage 3 report). Two approved candidates only; all exclusions honored.

## Commits

| Commit | Candidate | Source |
|---|---|---|
| `39517e3` | A — staff-role allow-list (M1 fix) | `preserve/sre-wip-2026-11-17` |
| `7018b96` | B — close-day tenant-scope fix | `preserve/main-wip-2026-11-17` |

## Source-to-canonical mapping

**Candidate A** (exact checkouts — canonical files verified byte-identical to preserve parents `dc3d4f4`):
- `src/lib/permissions/staff.ts` (+192): `PERMISSION_GROUPS` canonical permission universe; `TENANT_ASSIGNABLE_ROLES` = OWNER/MANAGER/CASHIER/FRONT_DESK/WAITER/KITCHEN_MANAGER (**ADMIN, SUPPLIER, SUPERVISOR and all other UserRole values excluded**); `isTenantAssignableRole`; `isActiveCustomRoleOfBusiness`; `tenantBaseRoles`; `sanitizePermissionMatrix` (canonical-true grants only); `validateCustomRolePermissions` (strict shape + grant-subset rule); `getValidatedAssignableRole` (D4); `getUserEffectivePermissions` now requires `role.businessId===businessId && isActive` (excludes platform `businessId:null` roles) + sanitizes stored matrices. PermissionMatrix gains menu/die/customers groups.
- `src/pages/api/staff/index.ts` POST: `isTenantAssignableRole` gate → 400 INVALID_ROLE + PERMISSION_DENIED event; customRoleId validated via `getValidatedAssignableRole` against actor's effective perms → INVALID_CUSTOM_ROLE.
- `src/pages/api/staff/[id].ts` PUT/DELETE: PLATFORM_ACCOUNT_PROTECTED (non-ADMIN cannot PUT/DELETE ADMIN members); role allow-list with already-held pass-through; custom-role re-validation.
- `src/pages/api/staff/roles/index.ts` POST: `validateCustomRolePermissions` grant-subset check before persisting sanitized matrix.
- Tests: `tests/security/staff-role-escalation.test.ts` (M1 regression, 662 lines) + `tests/security/custom-role-permissions.test.ts` (599 lines).

**Candidate B** (exact checkout — canonical close-day.ts verified identical to `124c6a1`):
- `src/pages/api/reports/close-day.ts` (+12/-2): `entityType:'Business'` + `entityId:businessId` added to both CLOSE_DAY `auditLog.findFirst` reads (GET pre-check ~L113, in-transaction POST check ~L280). Write side already recorded entityId=businessId — reads now match writes. No calculation changes.
- `tests/reliability/close-day-tenant-scope.test.ts` (140 lines, 5 tests).

## M1 closure evidence

Before: `staff/index.ts`/`staff/[id].ts` checked only `role==='OWNER'` restrictions — any string incl. `'ADMIN'` assignable by tenant OWNER/MANAGER → platform-admin escalation + cross-tenant reads via `isAdmin` branches.
After: every role write path gated by `isTenantAssignableRole` (explicit allow-list, ADMIN absent); custom roles validated against creator's effective permissions AND re-validated at assignment (D4); ADMIN accounts protected from tenant PUT/DELETE; effective-permission evaluation excludes platform/inactive/foreign roles. Proven by `staff-role-escalation.test.ts` (dedicated M1 suite) + `custom-role-permissions.test.ts`.

## Dependencies verified

- `rateLimit.redis.ts` is pre-existing canonical infra (dc3d4f4), NOT F2 — test mocks compatible.
- `getUserEffectivePermissions(userId, businessId, baseRoles)` 3-arg signature already canonical; `req.userPermissions` set by permission.middleware; `StaffRole`/`UserStaffRole` models present in canonical schema.
- `hasPermission`, `SecurityEventService.log` PERMISSION_DENIED, `resolveBusinessContext` ctx.roles — all canonical.
- No schema/migration changes required by either port.

## Test evidence

| Suite | Result |
|---|---|
| staff-role-escalation | PASS (part of 139) |
| custom-role-permissions | PASS (part of 139) |
| close-day-tenant-scope | PASS 5/5 |
| **Combined regression: 12 suites / 328 tests ALL PASS** | commission-accrual, refund-clawback, subscription-activation/renewal, payment-lifecycle, order-engine-canonical, dbe-f1-f3-f4-hardening, dbe-f4a-stale-lock-recovery, dbe-seat-selection-token-gate, + 3 new suites |

DB-backed suites ran against disposable `imboni_rehearsal` on fresh temp PG 16.15 cluster `127.0.0.1:5544` (datadir `%TEMP%\pg-rehearsal-5544`, trust auth, verified only `postgres` DB pre-existed → cannot reach production/shared). `prisma db push` canonical schema. **Cleanup:** instance terminated before explicit DROP; entire datadir deleted (database removed with it); port verified closed; 5432 service untouched.

TypeScript: `tsc --noEmit` — zero errors in touched files.

## Exclusions confirmed untouched

No `.gitignore`/test-config, `withFeatureCheck`/`commercial-policy`, `EntitlementGrant` schema/migrations, MFA variant, `pre-login` pendingToken, `DB_GUARD_DEV_HOSTS`, locales/signup/DashboardLayout, F2, or Demand Radar integrated. Diff scope = exactly the 8 files listed.

## Independent review — APPROVE-WITH-NOTES (non-implementer subagent)

No Critical/High findings. M1 verified closed on every `User.roles` write path (POST/PUT gates, already-held pass-through cannot write non-assignable values, PLATFORM_ACCOUNT_PROTECTED covers PUT+DELETE incl. password reset; no other tenant-facing role writers exist). Permission validation solid: strict canonical shape, exact-match `hasPermission` (no prefix tricks), grant-subset induction bounded by OWNER ceiling, D4 assignment re-validation closes pre-fix crafted roles. `getUserEffectivePermissions` filter breaks nothing legitimate (system roles are synthesized, never DB rows; SUPERVISOR/SUPPLIER already excluded from BASE_ROLES pre-port). Close-day: both reads scoped, write/read `metadata.date` consistent, businessId session-derived.

Low/Info notes (non-blocking, mostly pre-existing): `primaryBranchId` not business-validated (pre-existing); GET /api/staff lists ADMIN PII to staff.manage holders (pre-existing, read-only); one test mock makes perm-subset check vacuous in staff-role-escalation file (covered faithfully in custom-role-permissions); possible duplicate close if legacy CLOSE_DAY rows lack entityId (verify prod data once); dead export `isActiveCustomRoleOfBusiness`; custom-role `baseRole:'OWNER'` cosmetic; roles endpoint lacks rate limit (pre-existing).

## Risk register update

- F3.2 seat-token reuse, F4.3 key squatting, F1.3 substring misclassification, F4.4 unscoped storeResponse — unchanged, no interaction with either port (staff/close-day paths don't touch idempotency, seat locks, or draft errors).
- New consideration: `TENANT_ASSIGNABLE_ROLES` excludes `SUPERVISOR` (in canonical UserRole enum) — if any legit flow assigned SUPERVISOR via staff API it now 400s; flagged for founder awareness (likely intended — platform-ish role).
- Historical CLOSE_DAY rows: write side always set entityId (verified at base) → scoped reads match; theoretical edge only if pre-entityId-era rows exist in prod (append-only auditLog; worst case duplicate close marker, no data loss).

## Stage 5 recommendation

Await independent review outcome; then candidates: sre-wip `withFeatureCheck`/`commercial-policy` fail-closed rework **with** EntitlementGrant schema+migrations as one coordinated stage; main-wip locales `bp` section + signup plan-allowlist; MFA/pendingToken/db-guard decisions remain founder-gated; F2 still blocked.

**Stopping — awaiting separate founder authorization.**
