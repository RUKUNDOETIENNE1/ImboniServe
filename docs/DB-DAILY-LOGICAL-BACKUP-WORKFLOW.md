# ImboniServe Daily Logical Backup Workflow (Supabase Free Plan)

This workflow creates **read-only logical dumps** of the approved production
project (`dkhnocretmzpskadqhlq`) and writes audit evidence for each run.

It is intentionally narrow:
- yes: `pg_dump`, structural verification (`pg_restore -l`), checksum, JSON report
- no: migrations, schema changes, production writes, restore-to-production
- no: automatic cloud reconfiguration, no secret rotation, no credential export

## 1) Prerequisites

- PostgreSQL client tools installed on Windows (`pg_dump`, `pg_restore`, `psql`).
- Repo safety controls present:
  - `scripts/safety/db-guard.js`
  - `scripts/safety/recovery-preflight.js`
- A **dedicated backup credential** for the production project, supplied only at runtime:
  - `IMBONI_BACKUP_DATABASE_URL`
  - `IMBONI_BACKUP_SOURCE_PROJECT_REF=dkhnocretmzpskadqhlq`
  - `IMBONI_DB_CONFIRM=<fingerprint from db-guard>`
  - `IMBONI_ALLOW_PRODUCTION_DB=YES`

Do not pass credentials on the command line. Use secure prompt + environment variables.

## 2) Manual backup run (Windows PowerShell)

```powershell
Set-Location C:\Dev\ImboniResto

# 1) Enter the dedicated backup URL securely (not echoed)
$secure = Read-Host "Enter IMBONI_BACKUP_DATABASE_URL" -AsSecureString
$ptr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
try {
  $env:IMBONI_BACKUP_DATABASE_URL = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr)
  $env:IMBONI_BACKUP_SOURCE_PROJECT_REF = "dkhnocretmzpskadqhlq"

  # Required explicit production confirmation
  # Use npm run db:which (with matching URL in DATABASE_URL/DIRECT_URL if needed) to obtain fingerprint.
  $env:IMBONI_DB_CONFIRM = "<target_fingerprint>"
  $env:IMBONI_ALLOW_PRODUCTION_DB = "YES"

  npm run db:backup:run
}
finally {
  Remove-Item Env:IMBONI_BACKUP_DATABASE_URL -ErrorAction SilentlyContinue
  Remove-Item Env:IMBONI_DB_CONFIRM -ErrorAction SilentlyContinue
  Remove-Item Env:IMBONI_ALLOW_PRODUCTION_DB -ErrorAction SilentlyContinue
  Remove-Item Env:IMBONI_BACKUP_SOURCE_PROJECT_REF -ErrorAction SilentlyContinue
  [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr)
  $secure.Dispose()
}
```

## 3) What the command writes

- Dump files: `db-backups/logical/prod-logical-<UTCSTAMP>.dump`
- Checksum files: `db-backups/logical/prod-logical-<UTCSTAMP>.dump.sha256`
- Run report: `db-backups/reports/prod-logical-<UTCSTAMP>.json`

Reports include:
- run timestamp (UTC)
- tool versions
- source project identity checks
- dump verification status
- checksum
- retention plan status
- warnings / blocked conditions

Reports never include full connection strings, passwords, or tokens.

## 3.1 Optional safety tuning

- `IMBONI_BACKUP_MIN_FREE_GB` (default `2`) — block backup if free disk is below this threshold.
- `IMBONI_BACKUP_RETENTION_DAYS` (default `14`) — age threshold for retention candidates.
- `IMBONI_BACKUP_RETENTION_MIN_KEEP` (default `7`) — minimum number of managed backups to keep.

## 4) Retention behavior

- The workflow evaluates retention for files in `db-backups/logical/` matching
  `prod-logical-*.dump`.
- Default policy: `14` days, keep at least `7` files.
- **Deletion is report-only by default**. No file is deleted unless you pass:
  - `--apply-retention`
- Existing historical backup `db-backups/postwipe-snapshot-2026-10-07.dump` is outside this managed pattern.

## 5) Daily scheduling on Windows

Use Task Scheduler to call the same command on a daily cadence.

Recommended pattern:
1. Create a small operator script that sets environment variables from a secure
   local secret mechanism (not command-line arguments), then runs:
   `npm run db:backup:run`
2. Register a daily scheduled task to run that script.
3. Validate with a manual "Run" in Task Scheduler and confirm a new JSON report.

The repository does not auto-register scheduled tasks. Scheduling remains an operator action.

## 6) Restore rehearsal (periodic)

A successful dump command is not full recovery proof. Run periodic isolated restores:

```bash
npm run db:backup:restore-rehearsal
```

Required env for restore rehearsal:
- `IMBONI_RESTORE_DB_CONFIRM=<target_db_fingerprint>`

Optional:
- `IMBONI_REHEARSAL_ADMIN_URL` (defaults to `127.0.0.1:5544/postgres`).

Safety properties:
- restores into a **new** local disposable DB only
- refuses reserved DB names (`imboni_rehearsal`, `imboni_restore_rehearsal`)
- requires target fingerprint confirmation (`IMBONI_RESTORE_DB_CONFIRM`)
- never restores into production
- does not auto-clean the rehearsal database

## 7) Encryption and off-site copy

Current workflow status:
- local backup + verification: implemented
- encrypted off-site transfer: **not automated here**

Why: a safe destination/key-management workflow must be owner-approved and
configured first. Do not upload plaintext dumps to public or unapproved storage.

## 8) Failure handling

If backup fails:
1. Read the terminal summary and JSON report in `db-backups/reports/`.
2. Confirm identity checks (expected ref, extracted ref, db-guard confirmation).
3. Confirm client tools availability (`pg_dump`, `pg_restore`).
4. Confirm free disk threshold and write permissions.
5. Re-run manually only after cause is understood.

If repeated failures occur, escalate before changing credentials or safety guardrails.
