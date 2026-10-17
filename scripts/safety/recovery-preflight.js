'use strict'

/**
 * recovery-preflight.js — read-only Supabase production backup/PITR preflight.
 *
 * Purpose: verify the intended production project identity and retrieve
 * authoritative managed-backup / PITR metadata via the Supabase Management
 * API, producing PASS / WARNING / BLOCKED / NOT_CHECKED evidence for
 * operator review. It makes READ-ONLY requests only — it cannot and does
 * not restore, migrate, modify, or reconfigure anything.
 *
 * API contract verified 2026-10-10 against the official Management API
 * reference (v1-list-all-backups, v1-get-project):
 *   GET /v1/projects/{ref}                  → project identity
 *   GET /v1/projects/{ref}/database/backups → backups + pitr_enabled +
 *                                             physical_backup_data window
 *   OAuth scope database:read; fine-grained permission backups_read.
 *
 * Secret rules (same as db-guard): the access token is read ONLY from
 * process.env.SUPABASE_ACCESS_TOKEN. It is never printed, persisted, or
 * included in reports/errors. Database credentials from .env files are
 * never read as a fallback — this tool does not touch any database.
 *
 * Usage:
 *   node scripts/safety/recovery-preflight.js [--project-ref <ref>] [--out <path>] [--quiet]
 *
 * Exit codes: 0=PASS, 1=WARNING, 2=BLOCKED, 3=NOT_CHECKED, 4=EXECUTION_ERROR
 */

const fs = require('fs')
const path = require('path')

// ── Approved identity (single source of truth — not overridable by env) ──────
const EXPECTED_PRODUCTION_REF = 'dkhnocretmzpskadqhlq'

// Known-wrong projects that must never pass a production check.
const DENIED_PROJECT_REFS = new Map([
  ['gjmxstoptpejsnndnxmb', 'imboni-serve-dev (Nova org) — unintended development project'],
])

// Known foreign organisation slugs/ids (Nova incident evidence).
const DENIED_ORG_SLUGS = new Set(['juyaqqpltqzilszpowrl'])

const API_BASE = 'https://api.supabase.com'
const REQUEST_TIMEOUT_MS = 15000
const MAX_RETRIES = 2 // additional attempts, for transient failures only
const BACKUP_STALE_AFTER_HOURS = 48 // PE-001 expects daily backups; >48h is overdue

const EXIT_CODES = { PASS: 0, WARNING: 1, BLOCKED: 2, NOT_CHECKED: 3, EXECUTION_ERROR: 4 }
const SEVERITY = { NOT_CHECKED: 1, PASS: 0, WARNING: 2, BLOCKED: 3 }
const KNOWN_BACKUP_STATUSES = new Set(['COMPLETED', 'FAILED', 'PENDING', 'REMOVED', 'ARCHIVED', 'CANCELLED'])

// ── HTTP layer (injectable for tests; fetch-based, read-only GETs) ───────────

function classifyHttpError(status) {
  if (status === 401) return 'UNAUTHORIZED'
  if (status === 403) return 'FORBIDDEN'
  if (status === 404) return 'NOT_FOUND'
  if (status === 429) return 'RATE_LIMITED'
  if (status === 400) return 'BAD_REQUEST'
  if (status >= 500) return 'SERVER_ERROR'
  return `HTTP_${status}`
}

async function defaultHttpGet(url, { token, timeoutMs = REQUEST_TIMEOUT_MS } = {}) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      signal: controller.signal,
    })
    const text = await res.text()
    let json = null
    try { json = text ? JSON.parse(text) : null } catch { /* malformed body */ }
    return { status: res.status, json, malformed: json === null && res.status === 200 }
  } catch (e) {
    if (e && e.name === 'AbortError') return { status: 0, error: 'TIMEOUT' }
    return { status: 0, error: 'NETWORK_ERROR' }
  } finally {
    clearTimeout(timer)
  }
}

function isTransient(r) {
  return r.status === 429 || r.status >= 500 || r.status === 0
}

async function requestJson(httpGet, url, token) {
  let last = null
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    last = await httpGet(url, { token })
    if (!isTransient(last) || attempt === MAX_RETRIES) break
    await new Promise((r) => setTimeout(r, 500 * (attempt + 1)))
  }
  if (last.status === 0) return { ok: false, errorClass: last.error || 'NETWORK_ERROR' }
  if (last.status !== 200) return { ok: false, errorClass: classifyHttpError(last.status), status: last.status }
  if (last.malformed || !last.json || typeof last.json !== 'object') {
    return { ok: false, errorClass: 'MALFORMED_RESPONSE' }
  }
  return { ok: true, json: last.json }
}

// ── Evidence readers (repo documents — no DB contact) ────────────────────────

function readEvidenceFile(root, name) {
  try {
    const p = path.join(root, name)
    if (!fs.existsSync(p)) return null
    const stat = fs.statSync(p)
    return { path: name, mtime_utc: stat.mtime.toISOString(), text: fs.readFileSync(p, 'utf8') }
  } catch {
    return null
  }
}

// ── Core preflight ───────────────────────────────────────────────────────────

async function runPreflight(opts = {}) {
  const env = opts.env || process.env
  const root = opts.root || process.cwd()
  const httpGet = opts.httpGet || defaultHttpGet
  const now = opts.now || new Date()
  const requestedRef = opts.projectRef || EXPECTED_PRODUCTION_REF

  const checks = []
  const notVerified = []
  const evidence = { api: {}, files: [] }
  const check = (id, status, detail, extra) => {
    checks.push({ id, status, detail, ...(extra || {}) })
  }

  // 1 — requested project identity vs approved allowlist (fails closed).
  let identityBlocked = false
  if (DENIED_PROJECT_REFS.has(requestedRef)) {
    identityBlocked = true
    check('identity.project_ref', 'BLOCKED',
      `requested ref ${requestedRef} is a denied project: ${DENIED_PROJECT_REFS.get(requestedRef)}`)
  } else if (requestedRef !== EXPECTED_PRODUCTION_REF) {
    identityBlocked = true
    check('identity.project_ref', 'BLOCKED',
      `requested ref ${requestedRef} does not match approved production ref ${EXPECTED_PRODUCTION_REF}`)
  } else {
    check('identity.project_ref', 'PASS', `requested ref matches approved production ref ${requestedRef}`)
  }

  // 2 — management API token presence (env only; no file fallback).
  const token = env.SUPABASE_ACCESS_TOKEN
  const hasToken = typeof token === 'string' && token.trim().length > 0
  check('api.token', hasToken ? 'PASS' : 'NOT_CHECKED',
    hasToken ? 'SUPABASE_ACCESS_TOKEN present in environment' : 'SUPABASE_ACCESS_TOKEN not set — API checks skipped')
  if (!hasToken) {
    notVerified.push('management API access (no token)', 'backup inventory', 'PITR status', 'recovery window')
  }

  let tokenRejected = false
  const apiGet = (p) => requestJson(httpGet, `${API_BASE}${p}`, token)

  // 3 — returned project identity matches requested ref (when API reachable).
  if (hasToken && !identityBlocked) {
    const r = await apiGet(`/v1/projects/${requestedRef}`)
    if (!r.ok) {
      const authFailure = r.errorClass === 'UNAUTHORIZED' || r.errorClass === 'FORBIDDEN'
      if (authFailure) tokenRejected = true
      check('api.project_identity', 'NOT_CHECKED',
        `project endpoint unreachable for verification (error: ${r.errorClass})`)
      notVerified.push('returned project identity')
      if (authFailure) {
        // Re-classify the token check: a configured credential that is
        // rejected is a WARNING — attention needed, not "unchecked".
        const t = checks.find((c) => c.id === 'api.token')
        if (t) { t.status = 'WARNING'; t.detail = `SUPABASE_ACCESS_TOKEN rejected by API (${r.errorClass})` }
      }
    } else {
      const p = r.json
      evidence.api.project = {
        ref: typeof p.ref === 'string' ? p.ref : null,
        name: typeof p.name === 'string' ? p.name : null,
        organization_slug: typeof p.organization_slug === 'string' ? p.organization_slug : null,
        region: typeof p.region === 'string' ? p.region : null,
        status: typeof p.status === 'string' ? p.status : null,
        postgres_version: p.database && typeof p.database.version === 'string' ? p.database.version : null,
      }
      if (p.ref !== requestedRef) {
        check('api.project_identity', 'BLOCKED',
          `API returned ref '${p.ref ?? 'missing'}' for requested ref '${requestedRef}' — identity mismatch, fail closed`)
      } else if (DENIED_ORG_SLUGS.has(p.organization_slug)) {
        check('api.project_identity', 'BLOCKED',
          `project resolves to denied organization slug '${p.organization_slug}' (Nova incident org)`)
      } else {
        check('api.project_identity', 'PASS',
          `API confirms ref ${p.ref} (name: ${p.name ?? 'n/a'}, region: ${p.region ?? 'n/a'}, status: ${p.status ?? 'n/a'})`)
      }
    }
  } else if (!identityBlocked) {
    check('api.project_identity', 'NOT_CHECKED', 'skipped — no API token')
  }

  // 4 — backup inventory + 5 freshness + 6 PITR + 7 recovery window.
  let backupsData = null
  if (hasToken && !tokenRejected && !identityBlocked) {
    const r = await apiGet(`/v1/projects/${requestedRef}/database/backups`)
    if (!r.ok) {
      if (r.errorClass === 'UNAUTHORIZED' || r.errorClass === 'FORBIDDEN') {
        const t = checks.find((c) => c.id === 'api.token')
        if (t) { t.status = 'WARNING'; t.detail = `SUPABASE_ACCESS_TOKEN lacks backups_read permission (${r.errorClass})` }
      }
      check('backups.list', 'NOT_CHECKED', `backup endpoint failed (error: ${r.errorClass})`)
      check('backups.freshness', 'NOT_CHECKED', 'depends on backups.list')
      check('pitr.status', 'NOT_CHECKED', 'depends on backup endpoint response')
      check('recovery.window', 'NOT_CHECKED', 'depends on backup endpoint response')
      notVerified.push('backup inventory', 'backup freshness', 'PITR status', 'recovery window')
    } else {
      backupsData = r.json
      const list = Array.isArray(backupsData.backups) ? backupsData.backups : null
      if (list === null) {
        check('backups.list', 'NOT_CHECKED', 'response missing expected "backups" array (unexpected schema)')
        notVerified.push('backup inventory')
      } else {
        const unknown = list.filter((b) => !KNOWN_BACKUP_STATUSES.has(b.status)).map((b) => String(b.status))
        const completed = list.filter((b) => b.status === 'COMPLETED')
        const times = list
          .map((b) => Date.parse(b.inserted_at))
          .filter((t) => Number.isFinite(t))
          .sort((a, b) => b - a)
        const latestIso = times.length ? new Date(times[0]).toISOString() : null
        const completedTimes = completed.map((b) => Date.parse(b.inserted_at)).filter(Number.isFinite).sort((a, b) => b - a)
        const latestCompletedIso = completedTimes.length ? new Date(completedTimes[0]).toISOString() : null
        const ageHours = completedTimes.length ? (now.getTime() - completedTimes[0]) / 3600000 : null
        evidence.api.backups = {
          region: typeof backupsData.region === 'string' ? backupsData.region : null,
          total: list.length,
          completed: completed.length,
          statuses: list.reduce((m, b) => ((m[b.status] = (m[b.status] || 0) + 1), m), {}),
          latest_inserted_at: latestIso,
          latest_completed_at: latestCompletedIso,
          latest_completed_age_hours: ageHours === null ? null : Math.round(ageHours * 10) / 10,
          unknown_statuses: [...new Set(unknown)],
        }
        if (list.length === 0) {
          check('backups.list', 'WARNING', 'API returned an empty backup list — no managed backups visible')
        } else if (unknown.length) {
          check('backups.list', 'WARNING',
            `${list.length} backups listed but ${unknown.length} have unrecognised status values`,
            { unknown_statuses: [...new Set(unknown)] })
        } else {
          check('backups.list', 'PASS', `${list.length} backups listed (${completed.length} COMPLETED, latest ${latestIso ?? 'n/a'})`)
        }

        // Freshness — PE-001 policy expectation is daily backups; >48h is overdue.
        if (ageHours === null) {
          check('backups.freshness', 'WARNING', 'no COMPLETED backup with a valid inserted_at timestamp')
        } else if (ageHours > BACKUP_STALE_AFTER_HOURS) {
          check('backups.freshness', 'WARNING',
            `latest COMPLETED backup is ${Math.round(ageHours)}h old (${latestCompletedIso}) — exceeds daily-backup expectation`,
            { latest_completed_at: latestCompletedIso })
        } else {
          check('backups.freshness', 'PASS',
            `latest COMPLETED backup ${latestCompletedIso} (${Math.round(ageHours)}h old, within daily cadence)`,
            { latest_completed_at: latestCompletedIso })
        }
      }

      // PITR entitlement flag — only meaningful when explicitly present.
      if (typeof backupsData.pitr_enabled === 'boolean') {
        check('pitr.status', backupsData.pitr_enabled ? 'PASS' : 'WARNING',
          backupsData.pitr_enabled ? 'PITR enabled per API' : 'API reports pitr_enabled=false — point-in-time recovery is OFF',
          { pitr_enabled: backupsData.pitr_enabled })
      } else {
        check('pitr.status', 'NOT_CHECKED', 'response does not expose pitr_enabled — verify in dashboard')
        notVerified.push('PITR entitlement (field absent)')
      }
      evidence.api.pitr_enabled = typeof backupsData.pitr_enabled === 'boolean' ? backupsData.pitr_enabled : null
      evidence.api.walg_enabled = typeof backupsData.walg_enabled === 'boolean' ? backupsData.walg_enabled : null

      // Physical backup recovery window.
      const pb = backupsData.physical_backup_data
      const earliest = pb && Number.isFinite(pb.earliest_physical_backup_date_unix)
      const latest = pb && Number.isFinite(pb.latest_physical_backup_date_unix)
      if (earliest || latest) {
        evidence.api.recovery_window = {
          earliest_unix: earliest ? pb.earliest_physical_backup_date_unix : null,
          latest_unix: latest ? pb.latest_physical_backup_date_unix : null,
          earliest_iso: earliest ? new Date(pb.earliest_physical_backup_date_unix * 1000).toISOString() : null,
          latest_iso: latest ? new Date(pb.latest_physical_backup_date_unix * 1000).toISOString() : null,
        }
        check('recovery.window', 'PASS',
          `physical backup window ${evidence.api.recovery_window.earliest_iso ?? '?'} → ${evidence.api.recovery_window.latest_iso ?? '?'}`)
      } else {
        check('recovery.window', 'NOT_CHECKED', 'physical_backup_data absent — recovery window unverifiable via API')
        notVerified.push('physical recovery window (field absent)')
      }
    }
  } else if (!identityBlocked) {
    check('backups.list', 'NOT_CHECKED', hasToken ? 'skipped — token rejected' : 'skipped — no API token')
    check('backups.freshness', 'NOT_CHECKED', 'depends on backups.list')
    check('pitr.status', 'NOT_CHECKED', 'depends on backup endpoint response')
    check('recovery.window', 'NOT_CHECKED', 'depends on backup endpoint response')
  }

  // 8 — documented restore rehearsal evidence (file-based, no DB).
  const rehearsal = readEvidenceFile(root, 'PHASE-A.2-ISOLATED-RESTORE-REHEARSAL-REPORT.md')
  if (!rehearsal) {
    check('rehearsal.last_result', 'NOT_CHECKED', 'Phase A.2 rehearsal report not found')
    notVerified.push('restore rehearsal evidence')
  } else {
    evidence.files.push('PHASE-A.2-ISOLATED-RESTORE-REHEARSAL-REPORT.md')
    const m = rehearsal.text.match(/RESTORE REHEARSAL (PASSED WITH DOCUMENTED LIMITATIONS|PASSED|FAILED)/)
    const d = (rehearsal.text.match(/Date:[^\d]*(\d{4}-\d{2}-\d{2})/) || [])[1]
    if (m && m[1] !== 'FAILED') {
      check('rehearsal.last_result', 'PASS',
        `isolated restore rehearsal: ${m[0]} (report dated ${d ?? 'unknown'}) — proves the Oct-07 dump restorable, not current backups`,
        { verdict: m[0], report_date: d || null })
    } else {
      check('rehearsal.last_result', 'NOT_CHECKED', 'rehearsal report present but no passing verdict found')
    }
  }

  // 9 — production migration-ledger provenance (known concern from Phase A).
  const phaseA = readEvidenceFile(root, 'PHASE-A-PRODUCTION-RECOVERY-AND-MIGRATION-READINESS.md')
  if (!phaseA) {
    check('migration.ledger', 'NOT_CHECKED', 'Phase A readiness report not found')
  } else {
    evidence.files.push('PHASE-A-PRODUCTION-RECOVERY-AND-MIGRATION-READINESS.md')
    const absent = /_prisma_migrations[\s\S]{0,120}Absent|Absent[\s\S]{0,120}_prisma_migrations/i.test(phaseA.text)
    check('migration.ledger', absent ? 'WARNING' : 'NOT_CHECKED',
      absent
        ? 'known concern: production _prisma_migrations ledger absent (Phase A) — unresolved until baselined'
        : 'Phase A report found; ledger status not determinable from text — manual confirmation needed')
  }

  // Overall: worst severity; NOT_CHECKED outranks PASS (honest incompleteness).
  const overall = checks.reduce((worst, c) => (SEVERITY[c.status] > SEVERITY[worst] ? c.status : worst), 'PASS')

  return {
    tool: 'db:recovery-preflight',
    version: 1,
    generated_at_utc: now.toISOString(),
    expected_project_ref: EXPECTED_PRODUCTION_REF,
    requested_project_ref: requestedRef,
    overall,
    checks,
    evidence,
    not_verified: notVerified,
    caveats: [
      'A successful API response does not prove a backup is restorable — only an executed isolated restore rehearsal does.',
      'Backup listing ≠ current recoverability; managed-backup entitlement vs the local Oct-07 dump are separate evidence paths.',
      'This check performs read-only Management API calls and reads repo evidence files; it never touches any database.',
    ],
  }
}

// ── Console rendering + CLI ──────────────────────────────────────────────────

function renderSummary(report) {
  const icon = { PASS: 'PASS', WARNING: 'WARN', BLOCKED: 'BLOCK', NOT_CHECKED: 'NOT_CHECKED' }
  const lines = []
  lines.push(`recovery-preflight — ${report.generated_at_utc}`)
  lines.push(`expected production ref: ${report.expected_project_ref}  requested: ${report.requested_project_ref}`)
  for (const c of report.checks) lines.push(`  [${icon[c.status] || c.status}] ${c.id}: ${c.detail}`)
  if (report.not_verified.length) lines.push(`  not verified: ${report.not_verified.join('; ')}`)
  lines.push(`overall: ${report.overall}`)
  return lines.join('\n')
}

async function main(argv) {
  const args = argv.slice(2)
  let projectRef
  let outPath
  let quiet = false
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--project-ref') projectRef = args[++i]
    else if (args[i] === '--out') outPath = args[++i]
    else if (args[i] === '--quiet') quiet = true
    else if (args[i] === '--help' || args[i] === '-h') {
      console.log('Usage: node scripts/safety/recovery-preflight.js [--project-ref <ref>] [--out <path>] [--quiet]')
      return 0
    }
  }
  const report = await runPreflight({ projectRef })
  if (!quiet) console.log(renderSummary(report))
  if (outPath !== null && outPath !== undefined ? outPath : true) {
    const dest = outPath || path.join(
      process.cwd(), '.tmp', `recovery-preflight-${report.generated_at_utc.replace(/[:.]/g, '-')}.json`)
    fs.mkdirSync(path.dirname(dest), { recursive: true })
    fs.writeFileSync(dest, JSON.stringify(report, null, 2))
    if (!quiet) console.log(`report written: ${dest}`)
  }
  return EXIT_CODES[report.overall] ?? EXIT_CODES.EXECUTION_ERROR
}

if (require.main === module) {
  main(process.argv)
    .then((code) => process.exit(code))
    .catch((e) => {
      console.error(`recovery-preflight execution error: ${e && e.message ? e.message : e}`)
      process.exit(EXIT_CODES.EXECUTION_ERROR)
    })
}

module.exports = {
  runPreflight,
  renderSummary,
  classifyHttpError,
  requestJson,
  defaultHttpGet,
  EXPECTED_PRODUCTION_REF,
  DENIED_PROJECT_REFS,
  DENIED_ORG_SLUGS,
  EXIT_CODES,
  BACKUP_STALE_AFTER_HOURS,
}
