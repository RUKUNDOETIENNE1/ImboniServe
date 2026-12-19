# CANONICAL RELEASE INTEGRATION REPORT — 2026-12-09

**Phase 1 deliverable.** Reconciled release candidate prepared on a clean integration worktree. **Nothing committed, staged, pushed, merged, deployed, or migrated.** All three source worktrees preserved byte-for-byte.

---

## 1. Candidate identity

| Item | Value |
|---|---|
| Candidate worktree | `D:\Dev\ImboniResto__release-rc` |
| Candidate branch | `release/canonical-rc-2026-12-09` (new branch ref only — **zero commits**) |
| Base | `origin/main` @ **`dc3d4f4`** |
| Candidate HEAD | `dc3d4f4` (all integration exists as **uncommitted working-tree changes**) |
| Working-tree state | **127 porcelain entries** — 107 modified + 20 untracked (incl. directories) |
| node_modules | Junction → `sec-r1r2/node_modules` (identical dependency set; schema identical to sec's) |

Source worktrees (all verified unchanged after integration):

| Worktree | Branch | HEAD | Uncommitted |
|---|---|---|---|
| `C:\Dev\ImboniResto` | `fix/railway-dockerfile-next-env` | `124c6a1` | 155 (16M + 139??) |
| `D:\Dev\ImboniResto__sec-r1r2` | `security/r1-r2-platform-admin-boundary` | `dc3d4f4` | 111 (101M + 10??) |
| `D:\Dev\ImboniResto__security-role-escalation` | `security/tenant-role-escalation` | `dc3d4f4` | 131 — **quarantined, untouched** |
| `D:\Dev\ImboniResto__canonical` | `integration/canonical-baseline-2026-11-17` | `36ff61f` | 71 — read-only source for migration artifacts |

## 2. Phase 1A — Migration provenance (verified against production)

Production `_prisma_migrations` (read-only, `READ ONLY` tx, 2026-12-09): **41 applied, 0 rolled back, all `finished_at` set.**

| Migration | Prod checksum (sha256 prefix) | Canonical artifact | Match |
|---|---|---|---|
| `20261007000000_g2d1_marketer_commission_terms` | `d8b6abbdb6c6` | canonical worktree file | ✅ byte-exact |
| `20261007120000_g2d2_commission_payment_linkage` | `4ca414d47e0e` | canonical worktree file | ✅ byte-exact |
| `20261007130000_g2d3_refund_clawback` | `5295944d40a8` | canonical worktree file | ✅ byte-exact |
| `20261008120000_dbe_experience_fields` | `6f4781cfa8c9` | canonical `86cbb93` / C untracked (identical) | ✅ byte-exact |

**Checksum reconciliation findings:**

- All **37** migration dirs present on `dc3d4f4` have checksums **byte-identical to prod** (verified programmatically: ok=37, diff=0, missing=4).
- The 4 prod-applied migrations missing from main exist ONLY off-main. **C's worktree holds LF-normalized variants** (sha256 `f70cc5…`/`3daa6d…`/`3453cd…`) that differ from prod bytes — content identical after CR-stripping, but Prisma checksums hash raw bytes → **C's copies would trigger "migration modified after applied" drift**. The release uses the **canonical CRLF artifacts** (committed `561b905` lineage), checksum-verified.
- `dbe_experience_fields` prod record: `applied_steps_count=0` → was **resolved-as-applied** (baselined), consistent with its `ADD COLUMN IF NOT EXISTS` idempotent SQL and the documented "prod received columns via db push" history.
- **Prod migration metadata: complete and trustworthy** — no rolled-back rows, no unfinished rows, checksums verifiable for every applied migration.
- **Schema-drift check:** the only prod-applied schema objects not on main were the 4 migrations' targets; `experienceEnabled`/`experienceConfig` are already in `dc3d4f4`'s schema (PR #2). No unrepresented prod schema changes detected within migration scope. (Full prod introspection beyond `_prisma_migrations` was out of scope.)

**Migration ordering in candidate:** `…20260924100000_guardian_tables` → g2d1 → g2d2 → g2d3 → dbe_experience_fields → **`20261208120000_user_is_platform_admin` (last)**. For prod, only `isPlatformAdmin` is pending — correct.

## 3. Phase 1B — C worktree reconciliation manifest

C's 16 tracked modifications classified against `dc3d4f4` (main-moved analysis: 9 files had main-side changes since C's base `124c6a1`; 5 were same-base; 2 not-on-main):

| File | C's change | Classification | Action in candidate |
|---|---|---|---|
| `prisma/schema.prisma` | +`experienceEnabled`/`experienceConfig` on BusinessProfile | **EXCLUDE — duplicate** (already in `dc3d4f4` via PR #2; C's base predates merge) | not ported; candidate uses sec's schema (= main + `isPlatformAdmin`) |
| `src/pages/signup.tsx` | re-adds obsolete `ESSENTIALS`/`GROWTH` plan codes | **EXCLUDE — known-bad** (P0 NEVER-MERGE flag) | not ported |
| `src/pages/api/auth/pre-login.ts` | `pendingToken` field | **EXCLUDE — redundant + buggy** (main already returns it; C's version emits the key twice) | not ported |
| `src/pages/api/auth/verify-mfa-otp.ts` | rate limit 5/10min → 8/15min | **Founder decision — product policy** | not ported |
| `src/components/DashboardLayout.tsx` | "Digital Experience" nav item | **Already represented** (main has it post-merge) | not ported |
| `src/pages/api/public/content/events.ts` | — | **Already represented** (0 diff vs main) | not ported |
| `tsconfig.json` | — | **Already represented** (0 diff vs main) | not ported |
| `src/pages/api/reports/close-day.ts` | **cross-tenant fix**: CLOSE_DAY audit lookups scoped `entityType:'Business' + entityId:businessId` (3 sites) | **PORT — security-relevant tenant-isolation fix** | 3-way merged onto main's version (main's `paymentStatus` predicate retained — `completedRevenueWhere` is C-branch-committed work, out of scope) |
| `tests/reliability/close-day-tenant-scope.test.ts` | regression test for the above | **PORT with fix** | copied |
| `src/pages/api/station/update-item-status.ts` | pusher `triggerEvent` → heart-pulse publisher (deps exist on main) | **PORT — flagged**: feature refactor, founder sign-off advised | copied (same-base, clean) |
| `tests/tsconfig.json` | `+"ignoreDeprecations":"6.0"` | **PORT — TS compat** | copied |
| `src/locales/{en,fr,rw}.json` | +362/−16 i18n keys (verified localization work) | **PORT — flagged**: product content, founder review advised | 3-way merged clean (0 conflicts, valid JSON) |
| `package.json` | +`db:cli`/`db:recovery-preflight`/`db:backup:*` scripts | **EXCLUDE with tooling** — scripts reference unported safety suite | not ported |
| `.gitignore` | db-backups/supabase temp ignores | **EXCLUDE with tooling** | not ported |
| `scripts/safety/db-guard.js` (modified) | `devHostAllowlist`, `fileEnv` targets | **EXCLUDE — divergent lineage**: C's safety suite ≠ canonical's richer 11-file suite; needs separate tooling reconciliation | not ported |

### C's 139 untracked entries — classification

| Class | Items | Disposition |
|---|---|---|
| **Already represented on main (byte-identical)** | `src/lib/services/experience.service.ts`, `src/pages/api/business/experience.ts`, `src/pages/dashboard/experience.tsx`, `src/pages/experience.tsx`, `src/pages/api/experience/[slug].ts`, `src/pages/dashboard/experience/preview.tsx`, `src/pages/experience/[slug].tsx`, `src/components/experience/RestaurantScene3D.tsx`, `public/imgs/04-inventory-ocr-reference.png` | excluded — main canonical |
| **Differs from main (main canonical wins)** | `src/components/experience/BusinessExperience.tsx`, `src/config/businessExperience.ts`, `public/imgs/01–03*.png` | excluded |
| **Ported (new, self-contained)** | `tests/e2e/{utils.ts,visual-admin,visual-dashboard,visual-portal,visual-public}.spec.ts` (Playwright dep `^1.59.1` present on main) | **ported** |
| **Ported then removed** | `tests/experience/business-experience-config.test.ts` | ported, **removed after validation** — asserts C-variant `resolveExperienceAction` behavior incompatible with main's merged DBE (4 failures) |
| **Migration artifact** | `prisma/migrations/20261008120000_dbe_experience_fields/` | canonical `86cbb93` bytes used (checksum-verified) |
| **Requires founder decision — NOT ported** | `scripts/safety/{db-backup-workflow,prisma-guarded,recovery-preflight}.js` + `tests/safety/*` (divergent C-vs-canonical lineage); `verify-mfa-otp` rate policy; ~100 audit/report `.md` files (evidence — preserved in C); `docs/{audits/customer-one,finance,localization/referrals,business-lifecycle-data-protection}` | remain in C worktree |
| **Unrelated / excluded** | `scripts/_*.ts` ×11 one-off probes, `.tmp-*`, `db-backups/`, `public/imgs/*` homepage assets (P1 frozen), `nul` | remain in C worktree |

**C branch-committed work NOT ported** (per "do not merge the entire C branch"): the 36 commits on `fix/railway-dockerfile-next-env` — incl. the `completedRevenueWhere` canonical-revenue refactor observed in close-day's base — stay on that branch for separate integration review.

## 4. Phase 1C — R1+R2 security integration

sec-r1r2 used as **authoritative source**: all **115 changed paths copied verbatim** (101 modified + 14 untracked incl. `docs/security/`). Verified identical post-copy (0 failures).

- **`schema.prisma` reconciliation:** candidate carries sec's version = `dc3d4f4` + `User.isPlatformAdmin Boolean @default(false)` only. C's duplicate experience-fields hunk excluded (already on main). Single canonical platform-admin discriminator; no competing sources.
- **Migration:** `20261208120000_user_is_platform_admin` preserved — additive, `NOT NULL DEFAULT false`, secure default, **not applied** anywhere.
- **SRE duplicates:** none imported — sec's versions are the verified superset (619/619 tests, independent verification PASS).
- **Security docs:** all 5 `docs/security/` reports included in candidate.

## 5. Phase 1D — SRE quarantine record

`D:\Dev\ImboniResto__security-role-escalation` — **preserved unchanged** (verified: no writes issued to it).

- HEAD `dc3d4f4` @ `security/tenant-role-escalation`; **131 uncommitted** (94 tracked modified, +2958/−715, plus untracked)
- **Duplicate security files (13):** `staff.ts`, `staff/index.ts` byte-identical to sec's; `staff/[id].ts`, `staff/roles/index.ts`, `commercial-policy.ts`, `withFeatureCheck.ts`, `schema.prisma`, 5 admin routes, 2 security test files — all superseded by sec-r1r2 (which adds R2). SRE has **zero `isPlatformAdmin`**.
- **Unique unrelated work recorded for later review:** `src/lib/experience/{client-analytics,design,theme}.ts`, `src/pages/api/business/experience/analytics.ts`, `src/pages/api/admin/entitlement-grants/{index,[id]/revoke}.ts`, `entitlement-grant.service.ts`, `split-payment-access.service.ts`, migrations `20261027120000_entitlement_grants` + `20261027140000_entitlement_grant_revoke_reason` (untracked, unapplied), `vercel.json` changes, billing/business API modifications, ~60 docs files.
- **Disposition:** quarantined — do not merge; its R1 files are duplicates, its other work needs its own workstream.

## 6. Phase 1E — Validation results (candidate worktree)

| Check | Command | Result |
|---|---|---|
| Prisma schema | `npx prisma validate` (dummy env) | ✅ **valid** |
| Prisma client | `npx prisma generate` | ✅ generated (v5.22.0) |
| Security regression | `npx jest tests/security` | ✅ **21/21 suites, 619/619 PASS** |
| App tests | `npx jest --testPathIgnorePatterns tests/integration tests/e2e` | ⚠️ 96/115 suites, **3152/3227 pass**; 19 failing suites — **18 identical to security-only baseline** (pre-existing: vitest-import, playwright-in-jest, perf timing, vercel-cron policy, VAT/seats mocks — unrelated to integration); 1 was the ported DBE test, **removed** (incompatible with main's canonical DBE) |
| TypeScript | `npx tsc --noEmit` | ⚠️ **93 errors — zero in any ported/integrated file**; identical profile to `dc3d4f4` baseline (untouched service-intelligence/watchdog/die/cron files + known `ceo.ts` arithmetic) |
| Production build | `next build` (dummy env) | ✅ **PASS** — compiled, 404/404 pages, full route table, exit 0. Caveat: optional standalone-trace step hit `EPERM symlink` because node_modules is a junction — environmental, not code; re-run with real `npm install` before release |
| Migration ordering | dir listing | ✅ 55 dirs; prod-applied 41 all present; only `isPlatformAdmin` pending; timestamp order correct |
| Schema compatibility | merged schema = main + 1 additive column | ✅ no conflicts; `prisma validate` clean |

## 7. Release-readiness verdict

# ✅ CANDIDATE READY FOR FOUNDER REVIEW — conditional PASS

The candidate at `D:\Dev\ImboniResto__release-rc` is a **complete, validated reconciliation**: production migration history restored byte-exact, verified C changes ported, complete R1+R2 security remediation integrated, SRE quarantined.

**Before commit/release, founder must decide:**

1. **Commit strategy** — candidate is 127 uncommitted entries; needs founder-directed commit splitting (security unit vs C ports vs migrations vs docs).
2. **`station/update-item-status.ts`** heart-pulse refactor — included but flagged (verify intended for this release).
3. **Locales ×3** — included (verified i18n); confirm content sign-off.
4. **Excluded C work** — safety-tooling lineage reconciliation (C vs canonical), `verify-mfa-otp` rate policy, ~100 audit docs, homepage P1 assets — all preserved in C, none lost.
5. **SRE worktree** — quarantine stands; its unique DBE/entitlement/finance work needs a separate workstream decision.
6. **18 pre-existing test-suite failures** — baseline issues on `dc3d4f4`, unrelated to this integration; recommend separate triage (not release-blocking for this candidate but should be tracked).
7. **node_modules junction** — replace with real install before any deploy build.

**Outstanding blockers:** none technical. All restrictions honored — no commits, no pushes, no migrations executed, no production writes, no worktree modifications outside the new candidate.

**Stopped — awaiting founder authorization for commit/release operations.**
