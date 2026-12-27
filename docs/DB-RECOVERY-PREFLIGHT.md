# DB Recovery Preflight (`db:recovery-preflight`)

Read-only Supabase production backup/PITR preflight. Verifies production
project **identity** and retrieves managed-backup / PITR metadata through the
official Supabase Management API, then emits a severity-classified report.

Companion to `DATABASE-SAFETY.md` — it guards *recovery readiness* the way
`db-guard` guards *connection targets*.

## Run

```bash
# Requires a Supabase Management API access token in the environment
# (create at https://supabase.com/dashboard/account/tokens — never paste it here)
SUPABASE_ACCESS_TOKEN=<token> npm run db:recovery-preflight

# Options
node scripts/safety/recovery-preflight.js --project-ref <ref> --out <path> --quiet
```

Without a token the check runs in degraded mode: local identity and file-based
evidence still evaluate, all API checks report `NOT_CHECKED`, overall is never
`PASS`, and **no network calls are made**.

## Statuses and exit codes

| Status | Meaning | Exit code |
|---|---|---|
| `PASS` | evidence satisfies the check | 0 |
| `WARNING` | incomplete info or noncritical condition needing attention | 1 |
| `BLOCKED` | critical requirement unverifiable, or dangerous identity mismatch | 2 |
| `NOT_CHECKED` | check not performed / evidence unavailable | 3 |
| — | execution failure | 4 |

Overall = worst observed status. `NOT_CHECKED` outranks `PASS` — an
unverifiable requirement is never silently green.

## What it checks

1. `identity.project_ref` — requested ref equals the approved production ref
   `dkhnocretmzpskadqhlq`; the Nova dev project `gjmxstoptpejsnndnxmb` and any
   other ref are `BLOCKED` before any API call.
2. `api.token` — `SUPABASE_ACCESS_TOKEN` present (env only; **never** read
   from `.env*` files or CLI args).
3. `api.project_identity` — `GET /v1/projects/{ref}` returns the same ref and
   not a denied org slug; mismatch or missing ref → `BLOCKED`.
4. `backups.list` / `backups.freshness` — `GET /v1/projects/{ref}/database/backups`;
   empty list or unrecognised statuses → `WARNING`; latest `COMPLETED` backup
   older than 48h → `WARNING` (PE-001 daily-backup expectation).
5. `pitr.status` — `pitr_enabled` field; `false` → `WARNING`, absent → `NOT_CHECKED`.
6. `recovery.window` — `physical_backup_data` earliest/latest points; absent → `NOT_CHECKED`.
7. `rehearsal.last_result` — Phase A.2 report verdict from disk.
8. `migration.ledger` — Phase A known concern (`_prisma_migrations` absent in prod) → `WARNING` until baselined.

## API contract (verified 2026-10-10, official Management API reference)

- `GET /v1/projects/{ref}` → `{ ref, name, organization_slug, region, status, database.version }`
- `GET /v1/projects/{ref}/database/backups` → `{ region, walg_enabled,
  pitr_enabled, backups[{id,is_physical_backup,status,inserted_at}],
  physical_backup_data{earliest,latest_physical_backup_date_unix} }`
- Permissions: OAuth scope `database:read`; fine-grained token permission `backups_read`.
- Response codes: 200/401/403/429/500. Transient failures (429, 5xx, timeout)
  get ≤2 bounded retries; auth failures and bad refs are never retried.

## What it can and cannot prove

- It **cannot** prove a backup is restorable — only an executed isolated
  restore rehearsal does (see Phase A.2). A listed backup ≠ a working restore.
- It **cannot** prove the current recovery point is fresh beyond API-reported
  timestamps; fields the API omits are reported `NOT_CHECKED`, never fabricated.
- It never touches a database, never performs restores/migrations, and stores
  only sanitized metadata — no credentials, connection strings, or raw API
  bodies appear in output or in `.tmp/recovery-preflight-*.json` reports.

## Secret hygiene

- `SUPABASE_ACCESS_TOKEN` is the only credential input, env-only.
- Never commit tokens or report files containing sensitive output; reports
  hold whitelisted metadata only.
- Do not paste the token into chat, files, or command-line arguments.
