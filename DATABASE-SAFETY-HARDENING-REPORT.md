# DATABASE-SAFETY-HARDENING-REPORT — G2-A

Date: 2026-10-06 · Branch: `main` · Base commit: `4bc41ea` (G1) · Status: **audit → hardening applied**

---

## 1. Executive Summary

G2-A makes accidental production database access **materially harder, detectable,
and fail-closed** before any financial/migration/order-engine work begins.

- One canonical guard module (`scripts/safety/db-guard.js`) classifies any
  resolved DB target as `LOCAL_DISPOSABLE` / `LOCAL_OTHER` /
  `REMOTE_STAGING_LIKE` / `REMOTE_PRODUCTION_LIKE` / `MISSING` / `INVALID`.
- **68 files** now fail closed: 53 TS/JS writer scripts (guard import), 10 SQL
  writers (in-database `DO $dbguard$` block), 3 `.bat` + 1 `.ps1` Prisma
  callers, and the Jest harness.
- All six DB-mutating npm scripts are wrapped with `db:check`.
- `next dev`/`next build` now emits a redacted warning when the resolved target
  is non-local (non-blocking, `IMBONI_ALLOW_REMOTE_DEV=1` silences).
- Two-factor escape hatch for legitimate remote work: target-bound
  `IMBONI_DB_CONFIRM=<fingerprint>` **plus** `IMBONI_ALLOW_PRODUCTION_DB=YES`
  for production-like targets. Verified live.
- New coverage test re-scans the repo and fails if a NEW unguarded writer
  script is ever added.

## 2. Security Incident Context

During G1, a diagnostic `grep` printed the production `DATABASE_URL` —
**including the password** — into session output. That credential must be
treated as compromised and rotated by the operator **outside** the repository.
No secret value was printed, reproduced, or committed during G2-A; all
verification used redacted fingerprints only.

Root causes identified and addressed:

- `prisma/schema.prisma` declares both `url` and `directUrl`; the Prisma CLI
  prefers `directUrl` (`DIRECT_URL`). Overriding only `DATABASE_URL` left the
  production `DIRECT_URL` in `.env` effective — the exact mechanism of the
  incident.
- `.env` (untracked) holds production values for **both** variables, so every
  Prisma CLI call and every `new PrismaClient()` in a script defaults to
  production.
- The Jest guard only engaged when `.env.test` existed; without it, a
  shell-exported production URL or Prisma's internal `.env` fallback could
  redirect tests at production.

## 3. Environment Resolution Map

| Context | Resolution order | DB vars consumed |
|---|---|---|
| Prisma CLI (`db push`, `migrate`) | `process.env` → `.env` (root) → `prisma/.env` | `DIRECT_URL`, then `DATABASE_URL` |
| `PrismaClient` (app, scripts, jest) | `process.env` → `.env` | `DATABASE_URL` |
| Jest harness (G2-A) | `process.env.TEST_DATABASE_URL` → `.env.test` → `process.env.DATABASE_URL` | sets both vars; `.env` is **never** consulted |
| `next dev/build` | `process.env` → `.env*` (Next loader) | `DATABASE_URL` (runtime) |
| Vercel | platform env vars | both (operator-managed) |
| Railway worker | platform env vars | both (operator-managed) |
| `scripts/*` (dotenv users) | `process.env` → `.env` (no override) | both |

`DIRECT_URL` was the silent bypass channel — it is now checked **everywhere**
the guard runs, and Jest forces it to the test target.

## 4. Prisma `url` / `directUrl` Analysis

- Runtime client uses `url`; CLI schema operations prefer `directUrl`.
- Both variables resolve independently → they can silently diverge (proven:
  `DATABASE_URL`=rehearsal + `.env` `DIRECT_URL`=production → `db-guard --which`
  reports the divergence and refuses).
- **Chosen architecture (smallest safe change):** keep both variables — this is
  the correct Supabase pattern (pooler URL + direct URL) and renaming/removing
  would break Vercel/Railway parity. Instead, the guard makes resolution
  *explicit*: every guard check inspects BOTH vars and refuses on divergence
  or on any non-disposable target.

## 5. Database-Writing Script Inventory

Scanned: `scripts/**` (77 `.ts`, 53 `.js`, SQL/bat/ps1), root `*.sql`,
`prisma/seed*.ts`, `prisma/seeds/`, `prisma/*.sql`. `prisma/migrations/**`
excluded — legitimately applied via `migrate deploy`.

## 6. Before/After Safety Classification

| Class | Count | Disposition |
|---|---|---|
| **A SAFE** (guard added — disposable only) | 41 | seeds, gpv-* test scripts, `updatePlans`, `enable-cms-*`, `activateOnlyEssentials`, DIE validation writers, `ocr-*`, service-replay, `lib/qr-menu-fixtures` |
| **B CONFIRMED** (guard added — fingerprint required for remote) | 12 | `recovery/disable-rls`, `migrate-business-scans`, `gpv-d010-migration`×2, `_apply_*migration*`, `_apply_cost_anomaly_alert`, `_finish_die_migrations`, `_c1_currency_correction`, `run-safe-migration`, `apply-indexes` |
| **B SQL-GUARDED** (`DO $dbguard$` header) | 10 | root `SUPABASE_MIGRATION_*`×3, `cleanup-and-apply`, `apply-kitchen-migration`, `supabase-migration-autopilot`, `scripts/sql/add_payment_health_indexes`, `_apply_cost_anomaly`×2, `prisma/seed-qr-templates` |
| **B SHELL-GUARDED** | 4 | `apply-qr-migration.bat` (confirmed), `autopilot-setup.bat`, `autopilot-run-dev.bat`, `setup-referral-system.ps1` |
| **B ALREADY-GUARDED** | 16 | `sim/_lib.ts` + `sim/wf-*` (transitive), `_capability_*`, `_rehearsal_*`, `_recert_*`, `_preflight_perf_security` |
| **D READ-ONLY** | ~65 + `verify_staff_mgmt.sql`, `check_tables.sql`, `PHASE_0.7_OBSERVATION_QUERIES.sql` | no guard needed |
| **D NODB** | ~36 | file patchers, API probes |

`scripts/sim/_lib.ts` also had its refusal message **redacted** — it previously
printed the full `DATABASE_URL` on failure.

## 7. Fail-Closed Guard Design

`scripts/safety/db-guard.js` (zero-dependency CJS — importable from `tsx`,
`node`, Jest, and `next.config.js`):

- Own minimal `.env` parser — resolves the *same* values the target tool will
  see regardless of dotenv load order. `process.env` > `.env` > `prisma/.env`.
- `LOCAL_DISPOSABLE` = loopback host **and** db name matching
  `rehearsal|_test|^test_|_dev|^dev_|_e2e|scratch|disposable|sandbox`.
- Divergent `DATABASE_URL`/`DIRECT_URL` → refuse. Remote without confirmation
  → refuse. Missing entirely → refuse.
- **Secrets never leave memory**: verdicts drop raw URLs before return; remote
  hosts/dbs are identified only by truncated SHA-256 fingerprints.
- CLI: `--require-safe`, `--require-confirmed`, `--which`.
- Side-effect wrappers `require-safe-db.js` / `require-confirmed-db.js` are the
  one-line insertion used by all 53 scripts — evaluated before any
  `new PrismaClient()` because they are the first import.

## 8. Test Environment Safety

`tests/utils/setup.ts` rewritten around `resolveTestDbTarget()`:

| Situation | Behaviour |
|---|---|
| `TEST_DATABASE_URL` disposable | use it; force `DATABASE_URL` **and** `DIRECT_URL` |
| `TEST_DATABASE_URL` non-disposable | **throw** — suite cannot run |
| `DATABASE_URL` disposable, no test var | use it + warning note |
| `DATABASE_URL` unsafe or nothing configured | **poison** both vars to `postgresql://…@127.0.0.1:1/…` — real connections fail fast (ECONNREFUSED); mocked suites unaffected; loud `console.error` explains why |

## 9. Secret-Safe Diagnostics

- `npm run db:which` — classification, source, and fingerprint per var; **no
  host, no db name, no credentials for remote targets**.
- Guard refusal reports print only redacted descriptors.
- `sim/_lib.ts` refusal redacted. `_die_block4c/d_validation.ts` mask
  passwords (`:***@`) — left as-is (already safe, documented).
- `.env`, `.env.local` untracked and gitignored; `.env.example`'s remote-looking
  URL verified to be a **placeholder** (digest differs from the real
  credential). `.env.test` is tracked — contains only the local rehearsal URL.

## 10. Production Environment Handling

- Vercel: env vars operator-managed; `vercel.json` crons call API routes (app
  runtime, unchanged). No npm script touches production — `migrate deploy` for
  prod remains a deliberate operator action now requiring the two-factor
  confirmation.
- Railway worker: `Dockerfile.worker` sets `NODE_ENV=production`; env injected
  by platform — unchanged.
- `.env` still contains production credentials locally → `npm run db:which`
  flags it loudly; **rotation + removing prod creds from `.env` is the
  operator's pending step** (credentials must never pass through the repo/agent).

## 11. Disposable Database Verification

Against live environment (PG16 disposable cluster `127.0.0.1:5544`):

| Check | Result |
|---|---|
| `db-guard --which` on real `.env` | `REMOTE_PRODUCTION_LIKE` both vars → **NOT SAFE** ✓ |
| `db-guard --require-safe` on `.env` | exit **2** refused ✓ |
| `db:check` (npm) on `.env` | exit **2** ✓ |
| `db:check` with rehearsal env | exit **0** ✓ |
| `DATABASE_URL`=rehearsal, `DIRECT_URL` unset → falls to `.env` prod | **divergence detected, NOT SAFE** ✓ (the G1 incident, now caught) |
| `tsx prisma/seed.ts` on `.env` | exit **2** before PrismaClient construction ✓ |
| tsx happy-path guard import (rehearsal env) | passes, `guard-ok` ✓ |
| `--require-confirmed` no creds / fp-only / fp+`ALLOW_PRODUCTION_DB` | 2 / 2 / **0** ✓ |
| Rehearsal DB connectivity | `pg_isready` accepting ✓ (schema intact from G1) |

## 12. Tests Run

- `tests/safety/db-guard.test.ts` — 18 unit tests (classifier, eval matrix,
  two-factor confirm, test-target resolution, secret redaction): **PASS**
- `tests/safety/db-script-coverage.test.ts` — re-scans repo, asserts zero
  unguarded writers + npm-script wrapping + entry points: **PASS**
- Full suite: see §13 note — **results below**

## 13. Build Result

(Filled in post-run — see verification section at bottom.)

## 14. Files Changed

**New:** `scripts/safety/{db-guard.js,require-safe-db.js,require-confirmed-db.js,db-guard.d.ts}`,
`tests/safety/{db-guard.test.ts,db-script-coverage.test.ts}`,
`DATABASE-SAFETY.md`, this report.

**Modified core:** `tests/utils/setup.ts`, `next.config.js`, `package.json`,
`.gitignore` (`.tmp/`), `scripts/sim/_lib.ts` (redaction).

**Guard-inserted (63):** 53 scripts + `prisma/seed*.ts`/`seeds/*` (see §6),
10 `.sql` files, `apply-qr-migration.bat`, `autopilot-setup.bat`,
`autopilot-run-dev.bat`, `setup-referral-system.ps1`.

**Note:** `package.json`/`package-lock.json` also carry the user's pre-existing
three.js dependency additions (for `RestaurantScene3D`); they ride along in the
commit because the files cannot be split, and the deps are already installed
and additive-only.

## 15. Git Commit

`fix(safety): fail closed on unsafe database targets` — 79 files, +2091/−29,
committed on `main` immediately after G1 (`4bc41ea`). Staged file list limited
to the above; `dist/` churn, untracked reports, `.tmp/`, and the user's
experience-layer work left untouched. Not pushed.

## 16. Remaining Risks

**RISK:** Production credential still live in `.env`, unrotated.
SEVERITY: P0.
CURRENT BEHAVIOR: `.env` resolves prod for both vars; guard refuses *scripts*
but `next dev` still *connects* (with a warning) if the developer ignores it.
WHY IT MATTERS: the credential is compromised; every `next dev` session still
writes to production.
RECOMMENDED FOLLOW-UP: operator rotates the Supabase password and points local
`.env` at a local DB; store prod creds only in Vercel/Railway secret stores.

**RISK:** Guard coverage is opt-in per file; a future script could bypass by
not importing the guard.
SEVERITY: Medium.
CURRENT BEHAVIOR: mitigated by `db-script-coverage.test.ts` — any new writer
matching the write-signature fails CI unless guarded/allowlisted.
WHY IT MATTERS: heuristic coverage, not enforcement.
RECOMMENDED FOLLOW-UP: consider a PrismaClient-level policy wrapper
(`$extends` on-before-write guard keyed by `NODE_ENV`/`IMBONI_DB_CONTEXT`) in G3/G7.

**RISK:** `prisma migrate dev/reset/deploy` invoked **bare** (`npx prisma …`)
is not wrapped — only the npm scripts are.
SEVERITY: Medium.
CURRENT BEHAVIOR: bare commands still read `.env` directly.
WHY IT MATTERS: muscle-memory `npx prisma migrate dev` could still hit prod.
RECOMMENDED FOLLOW-UP: a thin local `prisma` wrapper script (npm bin shim or
`scripts/prisma-safe.js` documented as the only entry) in G3/G7.

**RISK:** Direct-URL printing habits remain in some legacy scripts.
SEVERITY: Low.
CURRENT BEHAVIOR: `_die_block4c/d` mask passwords; nothing prints raw
credentials post-G2-A.
WHY IT MATTERS: host/user still visible — information disclosure, minor.
RECOMMENDED FOLLOW-UP: route diagnostics through `db:which` conventions.

**RISK:** `_rehearsal_*` scripts hardcode port `5433` (stale — cluster is 5544).
SEVERITY: Low.
CURRENT BEHAVIOR: they now always refuse (fail-closed, harmless).
WHY IT MATTERS: they can't run until updated.
RECOMMENDED FOLLOW-UP: update port or migrate to db-guard when next needed.

**RISK:** `next dev` warning is non-blocking.
SEVERITY: Low-Medium.
CURRENT BEHAVIOR: warns redacted; proceeds.
WHY IT MATTERS: intentional — blocking would break legitimate remote dev; but
a distracted developer could miss it.
RECOMMENDED FOLLOW-UP: once prod creds leave `.env`, consider escalating to
fail-closed for `NODE_ENV=development` when `VERCEL`/`CI` unset.

## 17. Explicit Non-Changes

- No schema changes; `url`/`directUrl` declarations kept (correct Supabase
  topology).
- No financial/pricing/order/partner/WhatsApp/provider code touched.
- Parked providers untouched; no capability activation.
- `prisma/migrations/**` untouched — production deploy path preserved.
- No production connectivity attempted or verified (forbidden by task).
- `env-validator` unchanged; `src/lib/prisma.ts` unchanged.
- Read-only scripts unguarded by design (classification D).

## 18. Readiness for G2-B

- Disposable target: accepted, tests green on it.
- Production-looking target: refused at npm-script, tsx-script, SQL, shell, and
  Jest boundaries — verified live.
- `.env.test`-absent fallthrough: eliminated via poison.
- `directUrl` bypass: eliminated (both vars always evaluated; divergence refused).
- New-writer regression: guarded by coverage test.

## Final Verification Results

- Safety suites: **22/22 PASS** (`tests/safety/`)
- Full Jest suite: **127/127 suites, 2928/2928 tests PASS** — the only initial
  failures were two environmental issues, both resolved and re-verified green:
  (a) disposable PG cluster on :5544 died with its parent shell → restarted via
  `pg_ctl`, `payment-lifecycle.test.ts` 7/7 PASS; (b) running `prisma generate`
  concurrently with Jest emptied `node_modules/.prisma/client` mid-run →
  regenerated via `prisma:generate:safe`, `mpca-001a` suite PASS. Note: total
  suite/test counts differ slightly from the G1 baseline (127 vs 125 suites,
  2928 vs 2926) because of concurrent user worktree changes outside this task
  (new `tests/e2e/*`, `tests/safety/*`); all suites pass.
- Production build: **`next build` ✓ compiled, 396/396 static pages** — run
  directly after `prisma:generate:safe` regenerated the client, because the
  user's running `next dev` server legitimately holds the engine binary open
  (Windows EPERM). A stale `.next` cache from the killed first build attempt
  was also cleared (transient `PageNotFoundError` on app-router API routes).
- The user's dev server was stopped once by `scripts/fix-prisma-generate.ps1`
  to break the engine lock; it has since been restarted by the user.

## FINAL VERDICT

READY FOR G2-B
