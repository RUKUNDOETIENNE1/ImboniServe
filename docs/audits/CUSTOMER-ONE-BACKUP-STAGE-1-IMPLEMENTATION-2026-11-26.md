# CUSTOMER ONE — BACKUP STAGE 1: TOOLING PORT — IMPLEMENTATION REPORT

**Date:** 2026-11-26 · **Authorization:** Founder-approved Stage 1 only · **Branch:** `integration/canonical-baseline-2026-11-17`

## Baseline

- Starting HEAD: `9f980f2` — verified before work
- Working tree: 9 uncommitted audit-report files (all `docs/audits/*.md`), none overlapping ported paths — cherry-pick proceeded safely, no stash/reset/clean used
- Source commit verified before applying: `379f797` contains exactly the reviewed scope — 7 new files + `package.json` (+4 script lines), 2094 insertions, no unexpected files

## Commits created

| Commit | Content |
|---|---|
| `0c5027c` | Cherry-pick of `379f797` — backup tooling (verbatim, new hash) |
| `43ce647` | `.gitignore` — added `db-backups/` |

## Files ported

- `scripts/safety/db-backup-workflow.js` (856 ln) — backup + restore-rehearsal modes
- `scripts/safety/recovery-preflight.js` (413 ln)
- `scripts/safety/prisma-guarded.js` (42 ln)
- `tests/safety/db-backup-workflow.test.ts`
- `tests/safety/recovery-preflight.test.ts`
- `docs/DB-DAILY-LOGICAL-BACKUP-WORKFLOW.md`
- `docs/DB-RECOVERY-PREFLIGHT.md`
- `package.json` — `db:cli`, `db:recovery-preflight`, `db:backup:run`, `db:backup:restore-rehearsal`

**Dependency check:** `db-backup-workflow.js`/`prisma-guarded.js` require only `./db-guard` — already on canonical. `recovery-preflight.js` self-contained. No new npm deps.

## `.gitignore` change

Added `db-backups/` (line 73) with comment. Verified via `git check-ignore -v`: `db-backups/logical/test.dump` and `db-backups/reports/x.json` both ignored. Existing rules untouched; no local backup files deleted.

## Test results (actual)

Command: `npx jest tests/safety --runInBand --silent`

**Result: 54 passed / 3 failed / 57 total** — identical to the preservation-time gate documented in `379f797`.

- `db-backup-workflow.test.ts` — **PASS** (12/12: fail-closed credentials, ref validation, overwrite refusal, pg_dump failure + credential redaction, archive-verify failure, checksum+report, disk-space block, retention min-keep, restore-rehearsal name/fingerprint blocks, URI sanitization)
- `db-guard.test.ts` — **PASS**
- `db-script-coverage.test.ts` — **PASS** (ported scripts satisfy guard coverage)
- `recovery-preflight.test.ts` — 3 failures, **pre-existing documented limitation**: the 3 cases expect evidence files (`PHASE-A.2-ISOLATED-RESTORE-REHEARSAL-REPORT.md`, `PHASE-A-PRODUCTION-RECOVERY-AND-MIGRATION-READINESS.md`) that exist only in commit `9488d0d` — **not an ancestor of canonical**. Checks correctly return `NOT_CHECKED` (honest: evidence absent on this branch). Not a port defect; resolving requires separately authorizing port of those evidence docs.

Other checks: `git diff --check` clean; ported files are `.js`/`.ts` tests executed via jest (ts-jest/babel) — no tsc regression surface beyond existing baseline.

## Final state

- HEAD: `43ce647`
- Tree: 9 untracked audit reports preserved untouched; no other modifications
- **No unauthorized actions:** no credentials created/accessed, no R2, no backup/restore executed, no scheduler registered, no env/DB/pooler/Supabase changes, no deploy/push/merge. Stage 1 scope only.

## Deviations / blockers

- 3 `recovery-preflight` NOT_CHECKED cases — documented above; needs founder decision on whether to port Phase-A evidence docs (out of Stage 1 scope).
- `db-backups/` now ignored — future dumps/reports under that path cannot be committed (intended).

**STOPPED — awaiting founder review before Stage 2.**
