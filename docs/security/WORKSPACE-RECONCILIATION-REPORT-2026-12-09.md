# IMBONISERVE RELEASE ↔ R1+R2 SECURITY WORKSTREAM — WORKSPACE RECONCILIATION REPORT

**Date:** 2026-12-09 · **Type:** Read-only reconciliation. No commits, staging, pushes, merges, deploys, migrations, or DB modifications performed.
**Scope:** All worktrees relevant to the pending release and the R1+R2 security remediation.

---

## 1. Worktree inventory

Actual security worktree path is **`D:\Dev\ImboniResto__sec-r1r2`** (the brief's `ImboniServe__sec-r1r2` does not exist — confirmed via `git worktree list`).

| Worktree | Branch | HEAD | vs `origin/main` (`dc3d4f4`) | Uncommitted |
|---|---|---|---|---|
| `C:\Dev\ImboniResto` (primary dev / release candidate) | `fix/railway-dockerfile-next-env` | `124c6a1` | **DIVERGED** — 36 ahead / 2 behind merge-base `201b1b1` | 155 (16 M + 139 ??, 0 staged) |
| `D:\Dev\ImboniResto__sec-r1r2` (R1+R2 security) | `security/r1-r2-platform-admin-boundary` | `dc3d4f4` | **== origin/main exactly** | 111 (101 M + 10 ??, 0 staged) |
| `D:\Dev\ImboniResto__security-role-escalation` | `security/tenant-role-escalation` | `dc3d4f4` | == origin/main | **131** (mixed workstream — see §6) |
| `D:\Dev\ImboniResto__canonical` | `integration/canonical-baseline-2026-11-17` | `36ff61f` | separate baseline | 71 (20 M + 51 ??, 0 staged) |
| 14 other worktrees | various feature/audit/preserve branches | — | parked | not inventoried (out of release scope) |

`git worktree list` confirms all paths above are registered worktrees of the same repository.

## 2. C worktree — release candidate state

- **Branch/HEAD:** `fix/railway-dockerfile-next-env` @ `124c6a1`
- **Staged:** 0 · **Modified:** 16 · **Untracked:** 139 · **Diffstat (unstaged):** 15 files, +473/−49

### Modified files (complete list)

```
.gitignore                                    package.json
prisma/schema.prisma                          scripts/safety/db-guard.js
src/components/DashboardLayout.tsx            src/locales/{en,fr,rw}.json
src/pages/api/auth/pre-login.ts               src/pages/api/auth/verify-mfa-otp.ts
src/pages/api/public/content/events.ts        src/pages/api/reports/close-day.ts
src/pages/api/station/update-item-status.ts   src/pages/signup.tsx
tests/tsconfig.json                           tsconfig.json
```

`package.json` diff = npm scripts only (`db:cli`, `db:recovery-preflight`, `db:backup:*`) — no dependency changes. `tsconfig.json` and `public/content/events.ts` already match `dc3d4f4` (0 diff vs main).

### Untracked highlights (139 total)

- **~100 audit/report `.md` files** at repo root + `docs/` (PHASE-*, DEPLOY-*, INTOUCH-*, FULL-AUDIT-*, etc.)
- **Digital Business Experience (DBE) code:** `src/components/experience/`, `src/config/businessExperience.ts`, `src/lib/services/experience.service.ts`, `src/pages/api/business/experience.ts`, `src/pages/api/experience/`, `src/pages/experience*`, `src/pages/dashboard/experience*`, `tests/experience/`
- **DB safety tooling:** `scripts/safety/{db-backup-workflow,prisma-guarded,recovery-preflight}.js` + `tests/safety/` + `docs/DB-*.md`
- **Migration:** `prisma/migrations/20261008120000_dbe_experience_fields/` (untracked; byte-identical to committed `86cbb93` on canonical lineage)
- **Assets:** `public/imgs/*` (homepage P0 images — frozen workstream), `db-backups/`, e2e/visual tests, `scripts/_*.ts` one-off probes, `.tmp-*` files

## 3. Schema & migration state — CRITICAL FINDINGS

### Migration directories by location

| Migration | C worktree | origin/main `dc3d4f4` | sec-r1r2 | sre worktree | Applied in prod? |
|---|---|---|---|---|---|
| `20261007000000_g2d1_marketer_commission_terms` | committed @124c6a1 | **ABSENT** | absent | — | ✅ yes (census) |
| `20261007120000_g2d2_commission_payment_linkage` | committed @124c6a1 | **ABSENT** | absent | — | ✅ yes |
| `20261007130000_g2d3_refund_clawback` | committed @124c6a1 | **ABSENT** | absent | — | ✅ yes |
| `20261008120000_dbe_experience_fields` | **untracked** | **ABSENT** | absent | — | ✅ yes |
| `20261027120000_entitlement_grants` | — | absent | absent | untracked | ❌ no |
| `20261027140000_entitlement_grant_revoke_reason` | — | absent | absent | untracked | ❌ no |
| `20261208120000_user_is_platform_admin` | — | absent | **untracked (R2)** | — | ❌ no (column confirmed absent in prod census) |

Prod `_prisma_migrations` tail (read-only census, 2026-12-09): latest applied = `20261008120000_dbe_experience_fields`; all four 2026100* migrations applied.

### ⚠️ Reconciliation blockers identified

1. **origin/main is missing 4 migration directories that ARE applied in production.** `prisma migrate deploy`/`migrate status` run from `dc3d4f4` will hit applied-but-missing migration drift. The files exist only on C's branch (3 committed) + C's untracked dir + canonical commits (`86cbb93`, `2729db3`). **These must be committed to the release line before any migration operation.**
2. **C's uncommitted `schema.prisma` hunk re-adds `experienceEnabled`/`experienceConfig` — fields already present in `dc3d4f4`** (merged via PR #2 DBE release). Naive integration → duplicate-field Prisma error. C's hunk should be dropped or reconciled to main's version.
3. **sec-r1r2's `isPlatformAdmin` migration has a hard dependency:** requires its `schema.prisma` field + `platform-identity.ts`/`platform-admin.middleware.ts` code deployed together (per remediation report §11 — code and migration ship as one unit).
4. **sre worktree carries 2 untracked entitlement-grant migrations NOT applied anywhere** — unrelated to release unless that workstream is also shipping.

## 4. C ↔ sec-r1r2 file overlap

Direct comparison of uncommitted file sets: **exactly 1 shared file — `prisma/schema.prisma`**.

- C's hunk: `BusinessProfile.experienceEnabled/experienceConfig` (DBE)
- sec-r1r2's hunk: `User.isPlatformAdmin` (R2)
- Different models, different regions → **git merge will very likely auto-resolve**, but both sides must be present in whichever lineage ships.

No other overlap: C touches no `src/pages/api/admin/**`, no staff endpoints, no auth middleware, no commercial-policy — the security surface is untouched by C's uncommitted work.

## 5. sec-r1r2 (R1+R2) state summary

- **Branch/HEAD:** `security/r1-r2-platform-admin-boundary` @ `dc3d4f4` (= origin/main, clean base)
- **Staged:** 0 · **Modified:** 101 · **Untracked:** 10 (all deliverables: `src/lib/auth/`, `platform-admin.middleware.ts`, migration dir, `docs/security/` ×4, 6 test files)
- **Schema/migration files:** `prisma/schema.prisma` (+`User.isPlatformAdmin Boolean @default(false)`); `prisma/migrations/20261208120000_user_is_platform_admin/migration.sql` (additive, `DEFAULT false`, **not applied**)
- **Modified-file groups:** `prisma/schema.prisma`; `src/lib/{commercial/commercial-policy,middleware/{auth.middleware,withSubscriptionCheck},permissions/staff}.ts`; `src/pages/api/auth/[...nextauth].ts`; `src/types/next-auth.d.ts`; **88 platform-wide routes** → `requirePlatformAdmin` (80 `admin/*` non-content, 6 `credits/admin/*`, `dashboard/cfo|ceo`); `founder-partners/{index,[id]}.ts` → `isPlatformAdminRecord`; `staff/{index,[id],roles/index}.ts` → R1 guards; `tests/security/phase-a-lock.test.ts` updated
- **Tests:** `npx jest tests/security` → **21/21 suites, 619/619 PASS** (2026-12-08/09)
- **Build:** `next build` **PASS** (exit 0; required dummy `DATABASE_URL`/`NEXTAUTH_SECRET` — no `.env.local` in worktree; type validation skipped per project `next.config`, standalone `tsc` delta vs baseline = nil)
- **Census:** production account census executed 2026-12-09 — 0 ADMIN accounts, 0 unassociated accounts, 1 total user; report at `docs/security/PRODUCTION-PLATFORM-ADMIN-ACCOUNT-CENSUS-2026-12-09.md`
- **Deliverables:** remediation report, endpoint inventory, independent verification (**PASS**), census — all in `docs/security/`

## 6. `security-role-escalation` worktree — overlap warning

`D:\Dev\ImboniResto__security-role-escalation` (branch `security/tenant-role-escalation` @ `dc3d4f4`, **131 uncommitted entries**) is a **mixed workstream**, not a clean R1 branch:

- **Contains R1-only security work:** `staff.ts`, `staff/index.ts` are **byte-identical** to sec-r1r2's; `staff/[id].ts`, `staff/roles/index.ts`, `commercial-policy.ts`, `withFeatureCheck.ts`, 5 admin routes, 2 security test files overlap — but **no `isPlatformAdmin` anywhere** (R2 absent).
- **Contains unrelated work:** DBE experience (`src/lib/experience/`, `src/pages/api/business/experience/`, `src/components/experience/`), entitlement-grant service + 2 migrations, finance/commercial docs.
- **Reconciliation risk:** two worktrees hold divergent versions of `schema.prisma` (45 diff-lines) and `commercial-policy.ts` (143 diff-lines). sec-r1r2 is the verified superset — **recommend treating sre's security files as superseded duplicates** and quarantining its unrelated work before any integration. Do NOT merge sre wholesale (exactly what the original brief prohibited).

## 7. canonical worktree

`D:\Dev\ImboniResto__canonical` @ `36ff61f` (`integration/canonical-baseline-2026-11-17`): 71 uncommitted (20 M + 51 ??, +798/−393) — pricing alignment, localization, Customer-One partner docs, homepage-redesign P0 docs. No security-file overlap detected with sec-r1r2. Baseline predates `dc3d4f4`.

## 8. Database actions performed (all read-only)

| Action | Target | Result |
|---|---|---|
| Census SELECTs (forensic §10 + 3 supplementary) | prod `dkhnocretmzpskadqhlq` | 2026-12-09, `READ ONLY` tx verified per query |
| `_prisma_migrations` tail read | prod | confirmed 4×2026100* applied, `isPlatformAdmin` absent |

**No writes, no migrations executed, no schema changes, no role changes — anywhere.**

## 9. Outstanding tasks / blockers

| # | Item | Owner gate |
|---|---|---|
| 1 | Commit the 4 prod-applied migration dirs to the release line (3 on C's branch + 1 untracked) | founder |
| 2. | Reconcile C's duplicate `experienceEnabled` schema hunk vs main | founder |
| 3 | Decide release lineage: integrate sec-r1r2's 101 files + C's 155 + canonical's 71 — ordering vs the 36/2 commit divergence | founder |
| 4 | Quarantine/dedupe sre worktree's duplicate R1 files + unrelated work | founder |
| 5 | Apply `20261208120000_user_is_platform_admin` + deploy R1+R2 (closes open exploitation window) | founder |
| 6 | Provision first platform admin(s) post-deploy (census: zero incumbents) | founder |
| 7 | C worktree tests/build not re-run this session — last known green baseline 79/79 (homepage scope) | — |

## 10. Recommended integration order (for reconciliation, not executed)

1. Land the 4 prod-applied migration dirs on the release branch first (unblocks `migrate status` sanity).
2. Merge/rebase C's branch onto `dc3d4f4` (resolve the 2-commit gap; drop duplicate schema hunk).
3. Apply sec-r1r2 as a unit (schema + migration + code + tests) — independent of C's feature work; only shared file is `schema.prisma` (auto-mergeable).
4. Defer sre worktree entirely until its unrelated work is separated.
5. Then: migration → deploy → provision → verify (per remediation report §11/R5).

**Stopped — awaiting founder reconciliation decisions. No further action taken.**
