# STAGE 5 — CONTROLLED COMMERCIAL ENTITLEMENT INTEGRATION

**Date:** 2026-11-17
**Branch:** `integration/canonical-baseline-2026-11-17` @ `D:\Dev\ImboniResto__canonical`
**Source:** `preserve/sre-wip-2026-11-17` (`4b554b0`, base `dc3d4f4`)
**Scope:** Coordinated port of `withFeatureCheck`/`commercial-policy` fail-closed rework + `EntitlementGrant` model/migrations.

## Commits

| SHA | Content |
|---|---|
| `d5068c2` | Main port — 16 files (enforcement, schema, migrations, admin routes, tests) |
| `d67aadf` | Independent-review dispositions — grant-aware sales-pipeline trial display, honest cron docstring |
| (this) | Stage 5 report |

Final canonical HEAD after this report: see `git log`.

## 1. Source-to-canonical mapping

| Source file (sre-wip) | Canonical destination | Adaptation |
|---|---|---|
| `src/lib/commercial/commercial-policy.ts` | same path | Ported wholesale; verified against canonical callers |
| `src/lib/middleware/withFeatureCheck.ts` | same path | Ported wholesale |
| `src/lib/services/entitlement-grant.service.ts` | same path (new) | Ported wholesale |
| `prisma/schema.prisma` (EntitlementGrant/GrantType hunks) | same | Surgical — canonical schema has models absent from `dc3d4f4`; only entitlement hunks applied |
| `prisma/migrations/20261027120000_entitlement_grants` | same (new) | Additive; idempotent guards |
| `prisma/migrations/20261027140000_entitlement_grant_revoke_reason` | same (new) | Additive nullable column |
| `src/pages/api/admin/entitlement-grants/index.ts`, `[id]/revoke.ts` | same (new) | Ported wholesale |
| `src/pages/api/admin/operations-intelligence/index.ts` | same | extendTrial → grant service |
| `src/pages/api/dashboard/trial-status.ts` | same | Grant-aware effective trial end |
| `src/pages/api/admin/sales-pipeline/[id].ts` | same | Removed direct `trialEndDate`/`trialStartDate` writes (PUT); grant-aware `daysLeft` + `effectiveTrialEnd` added (review fix) |
| `src/pages/api/cron/subscription-expiry.ts` | same (new) | Docstring corrected post-review |
| `src/pages/api/orders/[id]/add-items.ts` | same | **Surgical** — context fields only (5-sub `take`, `endDate` desc, `startDate`+grants include, `'NONE'` fallback, `selectCurrentSubscription`); canonical gate placement kept for **both** staff+customer paths; canonical order-engine and payment logic untouched; sre's customer-path exemption, analytics and rate-limit changes excluded |
| `src/lib/services/security-event.service.ts` | same | +3 `ENTITLEMENT_GRANT_*` event types |
| `tests/security/entitlement-enforcement.test.ts`, `entitlement-grant-admin.test.ts` | same (new) | Ported wholesale |
| `src/pages/admin/sales-pipeline/[id].tsx` | same | **Review-driven** — dead trial-date inputs replaced with read-only grant-aware display |

**Excluded (verified absent from diff):** `subscription.engine.ts` grace-period changes, `intouch` provider/service, `vercel.json` cron schedule, MFA variants, `pre-login.ts`, `DB_GUARD_DEV_HOSTS`, locales/signup/DashboardLayout, F2, Demand Radar, DBE seeds.

## 2. Dependency & compatibility assessment

- **Enforcement funnel:** all ~75 `requiresFeature`/`requiresActiveSubscription`/`requiresResourceLimit`/`getCommercialContext` call sites route through `withFeatureCheck.ts` — single point of enforcement, verified by grep; no direct `createCommercialContext`/`CommercialContext` constructions elsewhere.
- **Subscription writers:** canonical produces window-compatible rows (`activateSubscription`, `extendSubscriptionInTransaction`, MTN MoMo/iRemit webhooks all set ACTIVE + future `endDate`). No canonical writer emits `TRIAL`/`PAST_DUE`/`PENDING` statuses. `cancelSubscription`/`suspendSubscription` have zero callers.
- **Schema:** `EntitlementGrant` FKs — `businessId→Restaurant` CASCADE, `planId→Plan` RESTRICT, `grantedByUserId→User` RESTRICT, `revokedByUserId→User` SET NULL (Prisma optional/required asymmetry, intended).
- **Stale-base assumption checked:** source assumed `isAdmin` session flag bypassed checks; canonical `User.roles` array + platform-ADMIN model verified compatible.

## 3. Implementation summary

**Fail-closed:** missing subscription → `'NONE'` (was implicit `'ACTIVE'`); `isAdmin→ENTERPRISE` bypass removed; subscription requires both `startDate`+`endDate` bounds; `GRACE_PERIOD` denied; `CANCELLED`-in-window entitled; effective plan = max of valid subscription + grant candidates.

**EntitlementGrant:** `TRIAL`/`COMPLIMENTARY` grants with mandatory reason, window validation, business-not-REJECTED check, DB-verified platform-ADMIN actor, revoke-not-delete CAS (`updateMany where revokedAt:null`), security events.

**Admin surface:** GET history+plans / POST create / POST revoke; `extendTrial` now creates a grant; `trial-status` grant-aware; sales-pipeline no longer writes trial dates directly.

## 4. Test results

**Disposable rehearsal:** fresh temp PG 16.15 cluster `127.0.0.1:5544`, datadir `/tmp/pg-rehearsal-5544` verified disposable/loopback-only; `imboni_rehearsal` DB; `migrate deploy` — 44 migrations clean incl. both new ones.

| Suite set | Result |
|---|---|
| 14 suites, combined run | **422/422 PASS** — commission-accrual, refund-clawback, subscription-activation/renewal, payment-lifecycle, order-engine-canonical, dbe-f1-f3-f4-hardening, dbe-f4a-stale-lock-recovery, dbe-seat-selection-token-gate, close-day-tenant-scope, custom-role-permissions, staff-role-escalation, entitlement-enforcement, entitlement-grant-admin |
| Post-review-fix re-run | entitlement-enforcement + entitlement-grant-admin: **94/94 PASS** |
| `tsc --noEmit` | Zero errors in touched files (pre-existing errors confined to `scripts/_*.ts` ad-hoc files, unchanged) |
| `prisma validate` + `generate` | Clean |

**Cleanup:** instance stopped (`pg_ctl stop -m fast`), datadir deleted, port 5544 verified closed.

## 5. Independent review — APPROVE-WITH-NOTES (no Critical/High)

Non-implementer subagent review of `d5068c2`. Verdicts: fail-open paths PASS (all `plan!.code` paths guarded; COMMERCIAL_INCLUDE failures → 500), tenant isolation PASS (session businessId + DB-verified ADMIN), lifecycle PASS (CAS revoke, complete validation), billing compat PASS (one Medium), migrations PASS.

| # | Sev | Finding | Disposition |
|---|---|---|---|
| 1+2 | Med | sales-pipeline UI sent trial-date writes the API now drops; `daysLeft` grant-unaware | **FIXED** in `d67aadf` — inputs removed, read-only grant-aware display, API returns `effectiveTrialEnd` |
| 3 | Med | `subscription-expiry.ts` docstring falsely claimed engine CAS; engine is non-transactional findMany→update — concurrent invokers could double-audit or clobber a renewal | Docstring corrected in `d67aadf`. **Engine hardening (`updateMany` status-guard) deferred — pre-existing canonical risk, now has 2 invokers; Stage 6 candidate** |
| 4 | Med | Public order intake/payment ungated while ~90 staff routes fail closed — churned business: customers can order+pay but staff/kitchen get 402 | Product decision — documented, not changed (gating public intake would break Customer One scope) |
| 5 | Med | `'NONE'` blast radius: non-hospitality businesses never receive trials → locked post-approval until grant/sub; REJECTED businesses keep pre-existing trial/sub channels | Intended fail-closed; **ops runbook needed** for non-hospitality onboarding + support comms |
| 6 | Low-Med | `revokedReason` written via `as any` — stale generated client → revoke 500s | `prisma generate` run; build regenerates client; cast retained from source |
| 7 | Low | `checkResourceLimit` fail-open when entitlement field undefined (`apiCalls`/`employees`/`marketplaceListings` not in `PlanEntitlements`) | Latent — only `branches` used today, `maxBranches` exists; pre-existing pattern |
| 8-16 | Low/Info | `take:5` grant crowding, dead `withSubscriptionCheck` (fail-open, zero callers), trial-payload `inTrial` cosmetic, `planCode` undefined edge, duplicated `selectCurrentSubscription`, no `vercel.json` cron entry, FINANCE/CFO role-list quirk, invite-credit stale-status | Documented; dead code + cosmetics; cron scheduling is ops-managed — **verify ops schedules `subscription-expiry`** |

## 6. Migration safety & customer compatibility

- Both migrations additive/idempotent (`IF NOT EXISTS`, `duplicate_object` guards); no historical migration touched; no `db push` used.
- **Existing customers:** active in-window subscriptions → unchanged access. Subscriptions outside window (stale ACTIVE rows) → now denied until expiry cron transitions them (previously granted — this is the intended fail-closed correction). No-subscription businesses with live `trialEndDate` → still entitled via base trial field. Businesses with neither → denied (was silently ACTIVE — the vulnerability being closed). No automatic grants created; no customer silently migrated.
- **Backfill:** none required — grants are opt-in via admin API.

## 7. Exclusions & preservation confirmation

- No excluded candidate integrated (verified via `git show d5068c2 --stat` = 16 files, all mapped above).
- Preserve branches intact: `main-wip f1fe512`, `sre-wip 4b554b0`, `dbe-isolated 669bf59`.
- Workspaces: `C:\Dev\ImboniResto` at `124c6a1` with its 150 pre-existing uncommitted entries (untouched); preserve worktrees clean; canonical clean post-commit.
- No production/Redis/infra access; no pushes; no merges to main/origin.

## 8. Updated risk register

| ID | Sev | Status |
|---|---|---|
| F3.2 QR token multi-seat lock | MEDIUM | Open — unchanged |
| F4.3 global idempotency-key squatting | LOW | Open — unchanged |
| F1.3 error-substring classification | LOW | Open — unchanged |
| F4.4 legacy unscoped `storeResponse` | LOW | Open — unchanged |
| **NEW R5.1** | MEDIUM | `processExpiredSubscriptions` non-transactional updates — concurrent invokers (now 2 endpoints) can double-audit or clobber a renewal → paid sub stuck GRACE_PERIOD/denied. Pre-existing; **Stage 6 hardening candidate** |
| **NEW R5.2** | MEDIUM | `'NONE'` fail-closed blast radius — non-hospitality businesses + REJECTED-with-legacy-trial need ops grant/subscription runbook before launch |
| **NEW R5.3** | MEDIUM | Public order intake/payment ungated vs gated staff ops — churned-tenant orders queue unfulfillable; product decision required |
| **NEW R5.4** | LOW | `checkResourceLimit` fail-open on undefined entitlement fields (latent; only `branches` in use) |
| **NEW R5.5** | LOW | Dead `withSubscriptionCheck`/`checkSubscriptionStatus` fail-open + non-grant-aware — delete or align before any future wiring |
| **NEW R5.6** | LOW | Inconsistent trial readers remain grant-unaware (`sales-pipeline/index.ts`, `alerts.ts`, `portal`, `executive/*`, `lib/cron.ts`, `businesses.tsx`) — display-only drift |
| **NEW R5.7** | INFO | `cron/subscription-expiry` not in `vercel.json` — scheduling ops-managed; verify external schedule exists |

## 9. Stage 6 recommendation

1. **Subscription-engine CAS hardening** (R5.1) — `updateMany` status-guarded transitions; prerequisite for trusting the new cron endpoint.
2. **Ops/commercial runbook** (R5.2/R5.3) — grant issuance procedure for non-hospitality tenants; decision on public-intake gating.
3. **Trial-reader consistency sweep** (R5.6) — grant-aware `getEffectiveTrialEnd` in remaining dashboards.
4. Deferred/founder-gated unchanged: MFA 5-vs-8/15, `pendingToken` (recommend reject), `DB_GUARD_DEV_HOSTS`, F2 (blocked pending live-Redis + Vercel proxy evidence), Demand Radar.
5. Then remaining main-wip candidates: locales `bp`, signup plan-allowlist — each as separate reviewed stages.

**Stopping — awaiting separate founder authorization.**
