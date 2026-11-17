# CANONICAL BASELINE — STAGE 1 REPORT (2026-11-17)

## Branch

- **Name:** `integration/canonical-baseline-2026-11-17`
- **Worktree:** `D:\Dev\ImboniResto__canonical`
- **Base:** `124c6a1` (main working line HEAD, `fix/railway-dockerfile-next-env`)
- **Commits:**
  - `29c1b18` — merge `dc3d4f4` (production lineage: `origin/main`, incl. `c4e9e4d` DBE experience phases 1–6)
  - `86cbb93` — canonical DBE experience-fields migration

## Source-to-canonical reconciliation

| Source | Disposition |
|---|---|
| `124c6a1` main line (36 commits: order engine, commission, refunds, billing, G1 scope) | **Fully preserved** — canonical parent; verified files present post-merge |
| `dc3d4f4` production line (2 unique commits: DBE experience + merge) | **Merged** — now ancestor of canonical; all experience files landed |
| Main working tree (150 uncommitted) | **Not merged** — preserved at `preserve/main-wip-2026-11-17` (`f1fe512`) for staged integration |
| Security worktree (131 uncommitted) | **Not merged** — preserved at `preserve/sre-wip-2026-11-17` (`4b554b0`) |
| Isolated workspace (F1–F4, F2, DBE ordering) | **Not merged** — preserved at `preserve/dbe-isolated-2026-11-17` (`669bf59`) |

## Merge conflicts — resolved

- **`package-lock.json` (only conflict, 16 hunks):** all hunks were transitive-dep version pins where `dc3d4f4`'s lock is newer (e.g. `@mediapipe/tasks-vision` 0.10.8→0.10.17, `@react-spring/*` 9.6.1→9.7.5). Verified merged `package.json` dependency/devDependency/optionalDependencies/peerDependencies sections are **byte-identical** to `dc3d4f4`'s → resolved `--theirs` (dc3d4f4 lock = production-proven pins, includes three.js entries).
- Everything else auto-merged: `prisma/schema.prisma`, `DashboardLayout.tsx`, `en/fr/rw` locales, `index.tsx`, `content/events.ts`.

## DBE schema/migration reconciliation

- `dc3d4f4` schema carries `BusinessProfile.experienceEnabled`/`experienceConfig` with **no migration** (production received them via db push drift — confirmed by preserved migration comments).
- Canonical adds `prisma/migrations/20261008120000_dbe_experience_fields/migration.sql` — SQL **identical** to both preserved variants (main-wip `20261008120000`, iso `20261101130000`; only comments differed). Same migration name → later integration of either preserved variant deduplicates cleanly. Additive, `IF NOT EXISTS`, no data rewrite.
- Remaining migration tails stay disjoint and additive: g2d1–3 (commission/refund, main-only, retained) vs entitlement-grants + 5 DBE/F4 migrations (iso-only, deferred to their stages).

## Preservation verification (order engine / commission / refund / billing)

Post-merge presence confirmed in canonical tree: `src/lib/order-engine/index.ts`, `src/lib/services/commission.service.ts`, `src/lib/services/refund.service.ts`, `src/lib/payments/subscription.engine.ts`, migrations `20261007000000_g2d1`, `20261007120000_g2d2`, `20261007130000_g2d3`, plus all DBE experience files (`BusinessExperience.tsx`, `experience.tsx`, `api/business/experience.ts`, etc.). `git status` clean after commits.

## Schema validation

`prisma validate` requires `DIRECT_URL`/`DATABASE_URL` env (P1012 without them — identical failure on `124c6a1` and `dc3d4f4` schemas → environmental, not merge damage). With dummy URLs: **canonical schema validates clean** (same result class as both parents).

## F1/F3/F4 readiness (plan only — NOT ported)

Source: `preserve/dbe-isolated-2026-11-17` (`669bf59`), diffable via `git diff dc3d4f4..preserve/dbe-isolated-2026-11-17`.

| Item | Files (iso paths) | Tests | Readiness |
|---|---|---|---|
| F1 error disclosure | `src/pages/api/public/order/draft.ts` (+ `TOKEN_ERROR_MESSAGES` set) | `tests/security/dbe-f1-f3-f4-hardening.test.ts` | Candidate — port with F3/F4 bundle |
| F3 seat-lock authz | `src/pages/api/seats/lock.ts`, `src/lib/services/qr-token.service.ts` claims binding, seat-modal token gate | hardening suite + `dbe-seat-selection-token-gate.test.tsx` | Candidate — same bundle |
| F4 idempotency/concurrency | `src/lib/services/idempotency.service.ts`, `draft.ts` atomic consume + stale-lock recovery, migration `20261115120000_dbe_idempotency_sale_id` | hardening suite + `dbe-f4a-stale-lock-recovery.test.ts` + `dbe-live-pg-concurrency.test.ts` (6/6 on dedicated PG) | Candidate — requires its migration on canonical |

Port order recommendation: single reviewed commit-set (F1+F3+F4 together — they share `draft.ts`/token-claims surface), then rerun all four suites + live-PG concurrency on scratch DB.

## F2 — BLOCKED (do not integrate)

`client-ip.ts` + `rateLimit.redis.ts` rewrite + `rateLimit.ts` exist only in iso. Blockers:
1. **Live Redis never verified** — no instance available locally; need two-independent-client sliding-window test.
2. **Proxy assumption unverified for Vercel** — implementation was designed around Railway proxy behavior (`100.64.0.0/10` peer trust); production is evidenced as Vercel. `remoteAddress`/header normalization on Vercel functions must be verified before deploy.
3. **Pre-existing committed limiter** — main HEAD already ships an older `rateLimit.redis.ts` (initial commit `d6e6ab2`); replacement must be a deliberate reviewed swap, not a silent overwrite.

Required evidence: live Redis test + Vercel trusted-proxy verification + confirmation of which Redis/Upstash instance production uses.

## MFA rate-limit change — EXPLICIT REVIEW ITEM

Main working tree modifies `src/pages/api/auth/verify-mfa-otp.ts`: rate limit **5/10min → 8/15min** (loosening). Canonical branch keeps the **committed HEAD behavior (5/10min)** — the working-tree variant is preserved unmodified in `preserve/main-wip-2026-11-17`. **Founder decision required:** approve loosening, revert, or adjust. Not silently accepted.

## Unresolved decisions for founder

1. Whether/when to port main-wip's 146 files + sre-wip's 190 files (staged, per-file review).
2. Canonical migration naming going forward (iso's Nov-dated duplicates remain idempotent-but-redundant if ever ported).
3. `private_uploads`/`.env.local`/dumps remain encrypted-archive-only.
4. Production deployment state still unverified (no infra access performed).

## Verification evidence

- Merge: 1 conflict (lockfile) resolved + documented; 0 conflict markers remain; `git status` clean.
- `prisma validate`: clean with env stubs; P1012 without env is pre-existing on all schemas.
- Branch/commit graph verified: `124c6a1` + `dc3d4f4` both ancestors of `86cbb93`.
- No pushes, no remote changes, no DB/Redis/infra access, no changes to preservation artifacts or original workspaces.

## Recommended next stage (requires separate authorization)

**Stage 2:** port the F1+F3+F4 security bundle from `preserve/dbe-isolated-2026-11-17` onto this canonical branch as one reviewed commit-set + its `saleId` migration; rerun the four security suites and live-PG concurrency on a scratch database. F2 and the SRE/main-wip bodies remain gated behind their own reviews.
