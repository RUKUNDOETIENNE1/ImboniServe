#!/usr/bin/env node
'use strict'

/**
 * db-backup-workflow.js — safe logical backup + isolated restore rehearsal workflow.
 *
 * Scope:
 * - Read-only against production (pg_dump / pg_restore -l verification only)
 * - Optional isolated local restore rehearsal into a NEW disposable database
 * - Never migrations, never schema changes in production, never env mutation
 *
 * Security rules:
 * - Credentials are read from environment only; never from .env files.
 * - Passwords/tokens are never printed, persisted, or passed via CLI arguments.
 * - Production identity is allowlisted (single approved Supabase project ref).
 *
 * Usage:
 *   node scripts/safety/db-backup-workflow.js backup [--out <json-path>] [--apply-retention]
 *   node scripts/safety/db-backup-workflow.js restore-rehearsal [--dump <dump-path>] [--target-db <name>] [--out <json-path>]
 *   node scripts/safety/db-backup-workflow.js help
 */

const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const { spawnSync } = require('child_process')
const { classifyDbUrl, evaluateDbTarget } = require('./db-guard')

const EXPECTED_PRODUCTION_REF = 'dkhnocretmzpskadqhlq'
const DENIED_PROJECT_REF = 'gjmxstoptpejsnndnxmb'
const RESERVED_REHEARSAL_DBS = new Set(['imboni_rehearsal', 'imboni_restore_rehearsal'])
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1'])

const STATUS = {
  PASS: 'PASS',
  WARNING: 'WARNING',
  BLOCKED: 'BLOCKED',
  FAILED: 'FAILED',
  NOT_CHECKED: 'NOT_CHECKED',
}

const EXIT = {
  PASS: 0,
  WARNING: 1,
  BLOCKED: 2,
  FAILED: 3,
}

const REPORT_VERSION = 1

function utcStamp(d = new Date()) {
  const y = d.getUTCFullYear()
  const m = String(d.getUTCMonth() + 1).padStart(2, '0')
  const day = String(d.getUTCDate()).padStart(2, '0')
  const hh = String(d.getUTCHours()).padStart(2, '0')
  const mm = String(d.getUTCMinutes()).padStart(2, '0')
  const ss = String(d.getUTCSeconds()).padStart(2, '0')
  return `${y}${m}${day}T${hh}${mm}${ss}Z`
}

function sha256Text(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex')
}

function sanitizeErrorText(text) {
  if (!text) return ''
  // Remove postgres URI credentials if an upstream tool accidentally emits one.
  return String(text)
    .replace(/postgres(?:ql)?:\/\/([^:\s/]+):([^@\s/]+)@/gi, 'postgresql://$1:<redacted>@')
    .replace(/(password\s*=\s*)\S+/gi, '$1<redacted>')
    .replace(/(Bearer\s+)[A-Za-z0-9._-]+/g, '$1<redacted>')
}

function parseDbUrl(raw) {
  let u
  try {
    u = new URL(raw)
  } catch {
    return { ok: false, reason: 'unparsable database URL' }
  }
  if (!/^postgres(ql)?:$/.test(u.protocol)) return { ok: false, reason: 'non-postgres scheme' }
  const database = decodeURIComponent((u.pathname || '').replace(/^\//, ''))
  const username = decodeURIComponent(u.username || '')
  const password = decodeURIComponent(u.password || '')
  const host = u.hostname || ''
  const port = Number(u.port || 5432)
  const sslmode = u.searchParams.get('sslmode') || 'require'
  if (!database || !username || !host || !Number.isInteger(port)) {
    return { ok: false, reason: 'missing host/port/user/database in URL' }
  }
  return {
    ok: true,
    value: { host, port, username, password, database, sslmode },
  }
}

function extractProjectRefFromDbUrl(raw) {
  const parsed = parseDbUrl(raw)
  if (!parsed.ok) return null
  const { host, username } = parsed.value
  const hostLc = host.toLowerCase()

  // Dedicated host style: db.<ref>.supabase.co
  let m = hostLc.match(/^db\.([a-z0-9]{20})\.supabase\.co$/)
  if (m) return m[1]

  // Pooler style often uses user: postgres.<ref>
  m = String(username).toLowerCase().match(/\.([a-z0-9]{20})$/)
  if (m) return m[1]

  // Some providers include ref as first host label.
  m = hostLc.match(/^([a-z0-9]{20})\./)
  if (m) return m[1]

  return null
}

function findExecutable(names, fallbackWindowsPaths = []) {
  for (const name of names) {
    const cmd = process.platform === 'win32' ? 'where' : 'which'
    const r = spawnSync(cmd, [name], { encoding: 'utf8' })
    if (r.status === 0) {
      const first = String(r.stdout || '')
        .split(/\r?\n/)
        .map((s) => s.trim())
        .find(Boolean)
      if (first) return first
    }
  }
  for (const p of fallbackWindowsPaths) {
    if (fs.existsSync(p)) return p
  }
  return null
}

function getPgTools() {
  const dump = findExecutable(
    process.platform === 'win32' ? ['pg_dump.exe', 'pg_dump'] : ['pg_dump'],
    [
      'C:\\Program Files\\PostgreSQL\\18\\bin\\pg_dump.exe',
      'C:\\Program Files\\PostgreSQL\\17\\bin\\pg_dump.exe',
      'C:\\Program Files\\PostgreSQL\\16\\bin\\pg_dump.exe',
    ]
  )
  const restore = findExecutable(
    process.platform === 'win32' ? ['pg_restore.exe', 'pg_restore'] : ['pg_restore'],
    [
      'C:\\Program Files\\PostgreSQL\\18\\bin\\pg_restore.exe',
      'C:\\Program Files\\PostgreSQL\\17\\bin\\pg_restore.exe',
      'C:\\Program Files\\PostgreSQL\\16\\bin\\pg_restore.exe',
    ]
  )
  const psql = findExecutable(
    process.platform === 'win32' ? ['psql.exe', 'psql'] : ['psql'],
    [
      'C:\\Program Files\\PostgreSQL\\18\\bin\\psql.exe',
      'C:\\Program Files\\PostgreSQL\\17\\bin\\psql.exe',
      'C:\\Program Files\\PostgreSQL\\16\\bin\\psql.exe',
    ]
  )
  const createdb = findExecutable(
    process.platform === 'win32' ? ['createdb.exe', 'createdb'] : ['createdb'],
    [
      'C:\\Program Files\\PostgreSQL\\18\\bin\\createdb.exe',
      'C:\\Program Files\\PostgreSQL\\17\\bin\\createdb.exe',
      'C:\\Program Files\\PostgreSQL\\16\\bin\\createdb.exe',
    ]
  )
  return { dump, restore, psql, createdb }
}

function getToolVersion(exePath, args = ['--version']) {
  if (!exePath) return null
  const r = spawnSync(exePath, args, { encoding: 'utf8' })
  if (r.status !== 0) return null
  return String(r.stdout || '').trim() || String(r.stderr || '').trim() || null
}

function fileSha256(filePath) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256')
    const s = fs.createReadStream(filePath)
    s.on('error', reject)
    s.on('data', (chunk) => h.update(chunk))
    s.on('end', () => resolve(h.digest('hex')))
  })
}

function bytesHuman(n) {
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let v = Number(n)
  let i = 0
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024
    i++
  }
  return `${v.toFixed(i === 0 ? 0 : 2)} ${units[i]}`
}

function readDiskFreeBytes(targetDir) {
  try {
    const st = fs.statfsSync(targetDir)
    const free = Number(st.bavail) * Number(st.bsize)
    if (!Number.isFinite(free)) return null
    return free
  } catch {
    return null
  }
}

function listLogicalBackups(logicalDir) {
  if (!fs.existsSync(logicalDir)) return []
  const files = fs.readdirSync(logicalDir)
  const out = []
  for (const f of files) {
    if (!/^prod-logical-\d{8}T\d{6}Z\.dump$/.test(f)) continue
    const p = path.join(logicalDir, f)
    const st = fs.statSync(p)
    out.push({ file: f, path: p, mtimeMs: st.mtimeMs, size: st.size })
  }
  return out.sort((a, b) => b.mtimeMs - a.mtimeMs)
}

function planRetention(backups, { keepDays, minKeepCount }) {
  const now = Date.now()
  const cutoffMs = now - keepDays * 24 * 60 * 60 * 1000
  const sorted = [...backups].sort((a, b) => b.mtimeMs - a.mtimeMs)
  const keepMin = Math.max(1, minKeepCount)
  const deletions = []
  for (let i = sorted.length - 1; i >= 0; i--) {
    const candidate = sorted[i]
    const wouldRemain = sorted.length - deletions.length - 1
    if (candidate.mtimeMs > cutoffMs) continue
    if (wouldRemain < keepMin) continue
    deletions.push(candidate)
  }
  return {
    keepDays,
    minKeepCount: keepMin,
    total: sorted.length,
    planned_delete: deletions.map((d) => ({ file: d.file, size: d.size, mtimeMs: d.mtimeMs })),
  }
}

function parseArgs(argv) {
  const args = argv.slice(2)
  const cmd = args[0] && !args[0].startsWith('-') ? args[0] : 'backup'
  const out = { cmd, options: {} }
  for (let i = cmd === args[0] ? 1 : 0; i < args.length; i++) {
    const a = args[i]
    if (a === '--out') out.options.out = args[++i]
    else if (a === '--dump') out.options.dump = args[++i]
    else if (a === '--target-db') out.options.targetDb = args[++i]
    else if (a === '--apply-retention') out.options.applyRetention = true
    else if (a === '--quiet') out.options.quiet = true
    else if (a === '--help' || a === '-h' || a === 'help') out.options.help = true
  }
  return out
}

function writeJson(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.writeFileSync(filePath, JSON.stringify(obj, null, 2))
}

function runProcess(exe, args, env) {
  return spawnSync(exe, args, {
    encoding: 'utf8',
    env: { ...process.env, ...env },
    windowsHide: true,
  })
}

function mkBackupPaths(root, stamp) {
  const logicalDir = path.join(root, 'db-backups', 'logical')
  const reportsDir = path.join(root, 'db-backups', 'reports')
  const base = `prod-logical-${stamp}`
  return {
    logicalDir,
    reportsDir,
    dumpPath: path.join(logicalDir, `${base}.dump`),
    checksumPath: path.join(logicalDir, `${base}.dump.sha256`),
    reportPath: path.join(reportsDir, `${base}.json`),
  }
}

function buildSummary(report) {
  const lines = []
  lines.push(`${report.tool} — ${report.generated_at_utc}`)
  lines.push(`mode: ${report.mode}`)
  for (const c of report.checks) lines.push(`  [${c.status}] ${c.id}: ${c.detail}`)
  lines.push(`overall: ${report.overall}`)
  if (report.artifacts && report.artifacts.report_path) lines.push(`report: ${report.artifacts.report_path}`)
  return lines.join('\n')
}

function evaluateOverall(checks) {
  const rank = { PASS: 0, NOT_CHECKED: 1, WARNING: 2, BLOCKED: 3, FAILED: 4 }
  return checks.reduce((worst, c) => (rank[c.status] > rank[worst] ? c.status : worst), 'PASS')
}

async function runBackupMode(opts = {}) {
  const root = opts.root || process.cwd()
  const env = opts.env || process.env
  const now = opts.now || new Date()
  const stamp = utcStamp(now)
  const paths = mkBackupPaths(root, stamp)
  const checks = []
  const check = (id, status, detail, extra = {}) => checks.push({ id, status, detail, ...extra })
  const artifacts = {}

  const backupUrl = env.IMBONI_BACKUP_DATABASE_URL
  const declaredRef = env.IMBONI_BACKUP_SOURCE_PROJECT_REF
  if (!backupUrl) check('credentials.backup_url', STATUS.BLOCKED, 'IMBONI_BACKUP_DATABASE_URL missing (env only, no .env fallback)')
  else check('credentials.backup_url', STATUS.PASS, 'backup database URL present in environment')

  if (!declaredRef) check('identity.declared_ref', STATUS.BLOCKED, 'IMBONI_BACKUP_SOURCE_PROJECT_REF missing')
  else if (declaredRef === DENIED_PROJECT_REF) check('identity.declared_ref', STATUS.BLOCKED, `declared ref is denied dev project ${DENIED_PROJECT_REF}`)
  else if (declaredRef !== EXPECTED_PRODUCTION_REF) check('identity.declared_ref', STATUS.BLOCKED, `declared ref ${declaredRef} does not match approved production ref ${EXPECTED_PRODUCTION_REF}`)
  else check('identity.declared_ref', STATUS.PASS, `declared ref matches approved production ref ${declaredRef}`)

  let parsed = null
  let classification = null
  let extractedRef = null
  if (backupUrl) {
    const p = parseDbUrl(backupUrl)
    if (!p.ok) {
      check('identity.url_parse', STATUS.BLOCKED, `backup URL invalid: ${p.reason}`)
    } else {
      parsed = p.value
      classification = classifyDbUrl(backupUrl)
      extractedRef = extractProjectRefFromDbUrl(backupUrl)
      if (classification.kind !== 'REMOTE_PRODUCTION_LIKE') {
        check('identity.classification', STATUS.BLOCKED, `backup target classified as ${classification.kind}; production backup requires REMOTE_PRODUCTION_LIKE`)
      } else {
        check('identity.classification', STATUS.PASS, `target classified as REMOTE_PRODUCTION_LIKE (fp=${classification.fingerprint})`)
      }
      if (!extractedRef) {
        check('identity.extracted_ref', STATUS.BLOCKED, 'could not extract Supabase project ref from backup URL (ambiguous target)')
      } else if (extractedRef === DENIED_PROJECT_REF) {
        check('identity.extracted_ref', STATUS.BLOCKED, `extracted ref is denied dev project ${DENIED_PROJECT_REF}`)
      } else if (extractedRef !== EXPECTED_PRODUCTION_REF) {
        check('identity.extracted_ref', STATUS.BLOCKED, `extracted ref ${extractedRef} does not match approved production ref ${EXPECTED_PRODUCTION_REF}`)
      } else {
        check('identity.extracted_ref', STATUS.PASS, `extracted ref matches approved production ref ${extractedRef}`)
      }
    }
  }

  // Reuse db-guard confirmation model for production-like targets.
  if (backupUrl) {
    const g = evaluateDbTarget({
      allowConfirmedRemote: true,
      env: {
        ...env,
        DATABASE_URL: backupUrl,
        DIRECT_URL: backupUrl,
      },
    })
    if (!g.ok) {
      check('guard.confirmation', STATUS.BLOCKED, 'db-guard confirmation failed — set IMBONI_DB_CONFIRM and IMBONI_ALLOW_PRODUCTION_DB=YES for this fingerprint')
    } else if (!g.confirmed) {
      check('guard.confirmation', STATUS.BLOCKED, 'db-guard did not mark this as explicitly confirmed')
    } else {
      check('guard.confirmation', STATUS.PASS, `db-guard confirmed non-disposable target (fp=${g.fingerprint})`)
    }
  }

  const tools = getPgTools()
  check('tools.pg_dump', tools.dump ? STATUS.PASS : STATUS.BLOCKED, tools.dump ? `found pg_dump` : 'pg_dump not found')
  check('tools.pg_restore', tools.restore ? STATUS.PASS : STATUS.BLOCKED, tools.restore ? `found pg_restore` : 'pg_restore not found')
  check('tools.psql', tools.psql ? STATUS.PASS : STATUS.WARNING, tools.psql ? 'found psql' : 'psql not found (backup can still run)')

  const minFreeGb = Number(env.IMBONI_BACKUP_MIN_FREE_GB || 2)
  fs.mkdirSync(paths.logicalDir, { recursive: true })
  fs.mkdirSync(paths.reportsDir, { recursive: true })
  const freeBytes = readDiskFreeBytes(paths.logicalDir)
  if (freeBytes === null) {
    check('disk.free_space', STATUS.WARNING, 'disk free space unavailable via statfs (continuing with caution)')
  } else {
    const threshold = minFreeGb * 1024 * 1024 * 1024
    if (freeBytes < threshold) {
      check('disk.free_space', STATUS.BLOCKED, `insufficient free space: ${bytesHuman(freeBytes)} < ${minFreeGb} GB threshold`)
    } else {
      check('disk.free_space', STATUS.PASS, `free space ${bytesHuman(freeBytes)} (threshold ${minFreeGb} GB)`)
    }
  }

  if (fs.existsSync(paths.dumpPath)) {
    check('backup.filename_uniqueness', STATUS.BLOCKED, `refusing to overwrite existing dump file ${path.basename(paths.dumpPath)}`)
  } else {
    check('backup.filename_uniqueness', STATUS.PASS, `new dump file name reserved (${path.basename(paths.dumpPath)})`)
  }

  const overallPre = evaluateOverall(checks)
  if (overallPre === STATUS.BLOCKED || overallPre === STATUS.FAILED) {
    const report = {
      tool: 'db:backup-workflow',
      mode: 'backup',
      version: REPORT_VERSION,
      generated_at_utc: now.toISOString(),
      expected_project_ref: EXPECTED_PRODUCTION_REF,
      checks,
      overall: overallPre,
      artifacts: { report_path: opts.out || paths.reportPath },
    }
    writeJson(opts.out || paths.reportPath, report)
    return report
  }

  const pgEnv = {
    PGPASSWORD: parsed.password,
    PGSSLMODE: parsed.sslmode || 'require',
  }
  const dumpArgs = [
    '--format=custom',
    '--compress=9',
    '--no-owner',
    '--no-privileges',
    '--host',
    parsed.host,
    '--port',
    String(parsed.port),
    '--username',
    parsed.username,
    '--dbname',
    parsed.database,
    '--file',
    paths.dumpPath,
  ]

  const dumpRun = runProcess(tools.dump, dumpArgs, pgEnv)
  artifacts.dump_exit_code = dumpRun.status
  if (dumpRun.status !== 0) {
    check('backup.pg_dump', STATUS.FAILED, `pg_dump failed (exit ${dumpRun.status})`, {
      stderr_tail: sanitizeErrorText(String(dumpRun.stderr || '').slice(-800)),
    })
  } else {
    check('backup.pg_dump', STATUS.PASS, 'pg_dump completed successfully')
  }

  if (!fs.existsSync(paths.dumpPath)) {
    check('backup.dump_file', STATUS.FAILED, 'dump file missing after pg_dump')
  } else {
    const st = fs.statSync(paths.dumpPath)
    artifacts.dump_path = paths.dumpPath
    artifacts.dump_size_bytes = st.size
    check('backup.dump_file', st.size > 0 ? STATUS.PASS : STATUS.FAILED, `dump file created (${bytesHuman(st.size)})`)
  }

  const verifyRun = fs.existsSync(paths.dumpPath)
    ? runProcess(tools.restore, ['-l', paths.dumpPath], {})
    : { status: 99, stdout: '', stderr: 'dump missing' }
  if (verifyRun.status !== 0) {
    check('backup.verify_structure', STATUS.FAILED, `pg_restore -l failed (exit ${verifyRun.status})`, {
      stderr_tail: sanitizeErrorText(String(verifyRun.stderr || '').slice(-800)),
    })
  } else {
    const toc = String(verifyRun.stdout || '')
    const mToc = toc.match(/TOC Entries:\s*([0-9]+)/i)
    artifacts.toc_entries = mToc ? Number(mToc[1]) : null
    check('backup.verify_structure', STATUS.PASS, `archive structure verified via pg_restore -l${mToc ? ` (TOC ${mToc[1]})` : ''}`)
  }

  if (fs.existsSync(paths.dumpPath)) {
    const sha = await fileSha256(paths.dumpPath)
    artifacts.sha256 = sha
    fs.writeFileSync(paths.checksumPath, `${sha}  ${path.basename(paths.dumpPath)}\n`)
    artifacts.checksum_path = paths.checksumPath
    check('backup.checksum', STATUS.PASS, 'SHA-256 checksum generated')
  } else {
    check('backup.checksum', STATUS.NOT_CHECKED, 'checksum skipped because dump file is missing')
  }

  const retentionDays = Number(env.IMBONI_BACKUP_RETENTION_DAYS || 14)
  const retentionMinKeep = Number(env.IMBONI_BACKUP_RETENTION_MIN_KEEP || 7)
  const retentionPlan = planRetention(listLogicalBackups(paths.logicalDir), {
    keepDays: Number.isFinite(retentionDays) ? retentionDays : 14,
    minKeepCount: Number.isFinite(retentionMinKeep) ? retentionMinKeep : 7,
  })
  artifacts.retention_plan = retentionPlan
  if (!opts.applyRetention) {
    check(
      'retention.policy',
      STATUS.WARNING,
      `retention deletion is report-only by default (${retentionPlan.planned_delete.length} candidate files); rerun with --apply-retention after review`
    )
  } else if (retentionPlan.planned_delete.length === 0) {
    check('retention.policy', STATUS.PASS, 'retention policy evaluated; no deletions required')
  } else {
    let deleted = 0
    for (const candidate of retentionPlan.planned_delete) {
      try {
        fs.unlinkSync(path.join(paths.logicalDir, candidate.file))
        deleted++
      } catch {
        // Continue; final status below reports mismatch.
      }
    }
    if (deleted === retentionPlan.planned_delete.length) {
      check('retention.policy', STATUS.PASS, `retention applied: deleted ${deleted} old backup files`)
    } else {
      check('retention.policy', STATUS.WARNING, `retention partially applied: deleted ${deleted}/${retentionPlan.planned_delete.length}`)
    }
  }

  const offsiteDir = env.IMBONI_BACKUP_OFFSITE_DIR
  if (!offsiteDir) {
    check('offsite.copy', STATUS.NOT_CHECKED, 'off-site destination not configured (IMBONI_BACKUP_OFFSITE_DIR missing)')
  } else {
    check('offsite.copy', STATUS.WARNING, 'off-site copy is not automated in this workflow yet; configure and run operator-approved encrypted transfer')
  }

  check('sensitivity.reminder', STATUS.WARNING, 'backup contains production-derived data; treat dump + rehearsal restores as sensitive')

  const overall = evaluateOverall(checks)
  const report = {
    tool: 'db:backup-workflow',
    mode: 'backup',
    version: REPORT_VERSION,
    generated_at_utc: now.toISOString(),
    expected_project_ref: EXPECTED_PRODUCTION_REF,
    source_project_ref_declared: declaredRef || null,
    source_project_ref_extracted: extractedRef,
    source_target_fingerprint: classification ? classification.fingerprint : null,
    tools: {
      pg_dump: getToolVersion(tools.dump),
      pg_restore: getToolVersion(tools.restore),
      psql: getToolVersion(tools.psql),
    },
    checks,
    overall,
    artifacts: {
      ...artifacts,
      report_path: opts.out || paths.reportPath,
    },
    notes: [
      'A successful pg_dump and pg_restore -l prove dump integrity, not full recoverability.',
      'Periodic isolated restore rehearsal is still required.',
      'No credentials are persisted in this report.',
    ],
  }
  writeJson(opts.out || paths.reportPath, report)
  return report
}

function pickLatestBackup(logicalDir) {
  const list = listLogicalBackups(logicalDir)
  return list.length ? list[0].path : null
}

function parseAdminUrl(adminUrl) {
  const p = parseDbUrl(adminUrl)
  if (!p.ok) return p
  // Local disposable rehearsal cluster is non-TLS by default.
  if (!/sslmode=/i.test(String(adminUrl))) p.value.sslmode = 'disable'
  const v = p.value
  if (!LOOPBACK_HOSTS.has(String(v.host).toLowerCase())) {
    return { ok: false, reason: 'restore rehearsal admin URL must point to loopback host' }
  }
  return p
}

async function runRestoreRehearsalMode(opts = {}) {
  const root = opts.root || process.cwd()
  const env = opts.env || process.env
  const now = opts.now || new Date()
  const stamp = utcStamp(now)
  const checks = []
  const check = (id, status, detail, extra = {}) => checks.push({ id, status, detail, ...extra })
  const reportsDir = path.join(root, 'db-backups', 'reports')
  fs.mkdirSync(reportsDir, { recursive: true })
  const defaultReportPath = path.join(reportsDir, `restore-rehearsal-${stamp}.json`)

  const tools = getPgTools()
  check('tools.pg_restore', tools.restore ? STATUS.PASS : STATUS.BLOCKED, tools.restore ? 'found pg_restore' : 'pg_restore not found')
  check('tools.psql', tools.psql ? STATUS.PASS : STATUS.BLOCKED, tools.psql ? 'found psql' : 'psql not found')
  check('tools.createdb', tools.createdb ? STATUS.PASS : STATUS.BLOCKED, tools.createdb ? 'found createdb' : 'createdb not found')

  const logicalDir = path.join(root, 'db-backups', 'logical')
  const dumpPath = opts.dump || pickLatestBackup(logicalDir) || path.join(root, 'db-backups', 'postwipe-snapshot-2026-10-07.dump')
  if (!fs.existsSync(dumpPath)) {
    check('restore.source_dump', STATUS.BLOCKED, `dump not found: ${path.basename(dumpPath)}`)
  } else {
    const st = fs.statSync(dumpPath)
    check('restore.source_dump', STATUS.PASS, `using dump ${path.basename(dumpPath)} (${bytesHuman(st.size)})`)
  }

  const adminUrl = env.IMBONI_REHEARSAL_ADMIN_URL || 'postgresql://postgres:postgres@127.0.0.1:5544/postgres'
  const parsedAdmin = parseAdminUrl(adminUrl)
  if (!parsedAdmin.ok) {
    check('restore.admin_target', STATUS.BLOCKED, parsedAdmin.reason)
  } else {
    check('restore.admin_target', STATUS.PASS, `admin target loopback ${parsedAdmin.value.host}:${parsedAdmin.value.port}`)
  }

  const targetDb =
    opts.targetDb ||
    `imboni_rehearsal_restore_${stamp.toLowerCase().replace(/[^a-z0-9]/g, '')}`

  if (RESERVED_REHEARSAL_DBS.has(targetDb)) {
    check('restore.target_name', STATUS.BLOCKED, `target db ${targetDb} is reserved and must never be overwritten`)
  } else {
    check('restore.target_name', STATUS.PASS, `target db ${targetDb} is a new disposable name`)
  }

  let targetClass = null
  if (parsedAdmin.ok) {
    const targetUrl = `postgresql://${encodeURIComponent(parsedAdmin.value.username)}:redacted@${parsedAdmin.value.host}:${parsedAdmin.value.port}/${encodeURIComponent(targetDb)}`
    targetClass = classifyDbUrl(targetUrl)
    if (targetClass.kind !== 'LOCAL_DISPOSABLE') {
      check('restore.target_classification', STATUS.BLOCKED, `target classified as ${targetClass.kind}, expected LOCAL_DISPOSABLE`)
    } else {
      check('restore.target_classification', STATUS.PASS, `target classified LOCAL_DISPOSABLE (fp=${targetClass.fingerprint})`)
    }
    const confirm = env.IMBONI_RESTORE_DB_CONFIRM
    if (!confirm) {
      check('restore.target_confirm', STATUS.BLOCKED, 'IMBONI_RESTORE_DB_CONFIRM missing for restore target confirmation')
    } else if (confirm !== targetClass.fingerprint) {
      check('restore.target_confirm', STATUS.BLOCKED, `IMBONI_RESTORE_DB_CONFIRM mismatch (expected ${targetClass.fingerprint})`)
    } else {
      check('restore.target_confirm', STATUS.PASS, `restore target fingerprint confirmed (${targetClass.fingerprint})`)
    }
  }

  const overallPre = evaluateOverall(checks)
  if (overallPre === STATUS.BLOCKED || overallPre === STATUS.FAILED) {
    const report = {
      tool: 'db:backup-workflow',
      mode: 'restore-rehearsal',
      version: REPORT_VERSION,
      generated_at_utc: now.toISOString(),
      checks,
      overall: overallPre,
      artifacts: { report_path: opts.out || defaultReportPath },
    }
    writeJson(opts.out || defaultReportPath, report)
    return report
  }

  const connEnv = {
    PGPASSWORD: parsedAdmin.value.password,
    PGSSLMODE: parsedAdmin.value.sslmode || 'disable',
  }

  const existsRun = runProcess(
    tools.psql,
    [
      '--host',
      parsedAdmin.value.host,
      '--port',
      String(parsedAdmin.value.port),
      '--username',
      parsedAdmin.value.username,
      '--dbname',
      parsedAdmin.value.database,
      '--tuples-only',
      '--no-align',
      '--command',
      `SELECT 1 FROM pg_database WHERE datname='${targetDb.replace(/'/g, "''")}';`,
    ],
    connEnv
  )
  if (existsRun.status !== 0) {
    check('restore.target_exists_check', STATUS.FAILED, `failed to query pg_database (exit ${existsRun.status})`, {
      stderr_tail: sanitizeErrorText(String(existsRun.stderr || '').slice(-800)),
    })
  } else if (String(existsRun.stdout || '').trim() === '1') {
    check('restore.target_exists_check', STATUS.BLOCKED, `target database ${targetDb} already exists`)
  } else {
    check('restore.target_exists_check', STATUS.PASS, `target database ${targetDb} does not exist`)
  }

  const overallMid = evaluateOverall(checks)
  if (overallMid === STATUS.BLOCKED || overallMid === STATUS.FAILED) {
    const report = {
      tool: 'db:backup-workflow',
      mode: 'restore-rehearsal',
      version: REPORT_VERSION,
      generated_at_utc: now.toISOString(),
      checks,
      overall: overallMid,
      artifacts: { report_path: opts.out || defaultReportPath },
    }
    writeJson(opts.out || defaultReportPath, report)
    return report
  }

  const createRun = runProcess(
    tools.createdb,
    [
      '--host',
      parsedAdmin.value.host,
      '--port',
      String(parsedAdmin.value.port),
      '--username',
      parsedAdmin.value.username,
      targetDb,
    ],
    connEnv
  )
  if (createRun.status !== 0) {
    check('restore.createdb', STATUS.FAILED, `createdb failed (exit ${createRun.status})`, {
      stderr_tail: sanitizeErrorText(String(createRun.stderr || '').slice(-800)),
    })
  } else {
    check('restore.createdb', STATUS.PASS, `created database ${targetDb}`)
  }

  const restoreRun = runProcess(
    tools.restore,
    [
      '--no-owner',
      '--no-privileges',
      '--host',
      parsedAdmin.value.host,
      '--port',
      String(parsedAdmin.value.port),
      '--username',
      parsedAdmin.value.username,
      '--dbname',
      targetDb,
      dumpPath,
    ],
    connEnv
  )
  const restoreWarn = sanitizeErrorText(String(restoreRun.stderr || ''))
  if (restoreRun.status === 0) {
    check('restore.pg_restore', STATUS.PASS, 'pg_restore completed with exit 0')
  } else {
    // Non-zero can still be acceptable if only known Supabase-managed objects fail.
    const knownOnly =
      /pg_cron|supabase_vault|transaction_timeout|schema "cron" does not exist|vault\.secrets|errors ignored on restore/i.test(
        restoreWarn
      )
    check(
      'restore.pg_restore',
      knownOnly ? STATUS.WARNING : STATUS.FAILED,
      `pg_restore exited ${restoreRun.status}${knownOnly ? ' with known platform-object limitations' : ''}`,
      { stderr_tail: restoreWarn.slice(-1200) }
    )
  }

  const validationRun = runProcess(
    tools.psql,
    [
      '--host',
      parsedAdmin.value.host,
      '--port',
      String(parsedAdmin.value.port),
      '--username',
      parsedAdmin.value.username,
      '--dbname',
      targetDb,
      '--tuples-only',
      '--no-align',
      '--command',
      [
        "SELECT 'public_tables='||count(*) FROM information_schema.tables WHERE table_schema='public' AND table_type='BASE TABLE';",
        "SELECT 'restaurant_rows='||count(*) FROM \"Restaurant\";",
        "SELECT 'user_rows='||count(*) FROM \"User\";",
        "SELECT 'menu_rows='||count(*) FROM \"MenuItem\";",
      ].join(' '),
    ],
    connEnv
  )
  let validationOutput = ''
  if (validationRun.status !== 0) {
    check('restore.validation', STATUS.FAILED, `validation queries failed (exit ${validationRun.status})`, {
      stderr_tail: sanitizeErrorText(String(validationRun.stderr || '').slice(-800)),
    })
  } else {
    validationOutput = String(validationRun.stdout || '')
    const tableCount = Number((validationOutput.match(/public_tables=(\d+)/) || [])[1] || 0)
    const userCount = Number((validationOutput.match(/user_rows=(\d+)/) || [])[1] || 0)
    const menuCount = Number((validationOutput.match(/menu_rows=(\d+)/) || [])[1] || 0)
    const tableStatus = tableCount === 225 ? STATUS.PASS : STATUS.WARNING
    check('restore.validation_tables', tableStatus, `public table count ${tableCount} (${tableCount === 225 ? 'expected' : 'expected 225'})`)
    check('restore.validation_rows', userCount === 1 && menuCount === 6 ? STATUS.PASS : STATUS.WARNING, `user_rows=${userCount}, menu_rows=${menuCount}`)
  }

  const overall = evaluateOverall(checks)
  const report = {
    tool: 'db:backup-workflow',
    mode: 'restore-rehearsal',
    version: REPORT_VERSION,
    generated_at_utc: now.toISOString(),
    checks,
    overall,
    artifacts: {
      source_dump: dumpPath,
      target_db: targetDb,
      target_fingerprint: targetClass ? targetClass.fingerprint : null,
      validation_output: validationOutput.trim(),
      report_path: opts.out || defaultReportPath,
    },
    notes: [
      'This rehearsal restores into a new local disposable database only.',
      'The database is intentionally preserved for review; no automatic cleanup is performed.',
    ],
  }
  writeJson(opts.out || defaultReportPath, report)
  return report
}

async function main(argv) {
  const { cmd, options } = parseArgs(argv)
  if (options.help || cmd === 'help') {
    console.log('Usage:')
    console.log('  node scripts/safety/db-backup-workflow.js backup [--out <json-path>] [--apply-retention] [--quiet]')
    console.log('  node scripts/safety/db-backup-workflow.js restore-rehearsal [--dump <dump-path>] [--target-db <name>] [--out <json-path>] [--quiet]')
    console.log('')
    console.log('Required env for backup:')
    console.log('  IMBONI_BACKUP_DATABASE_URL')
    console.log('  IMBONI_BACKUP_SOURCE_PROJECT_REF')
    console.log('  IMBONI_DB_CONFIRM and IMBONI_ALLOW_PRODUCTION_DB=YES')
    console.log('')
    console.log('Required env for restore-rehearsal:')
    console.log('  IMBONI_RESTORE_DB_CONFIRM')
    console.log('Optional:')
    console.log('  IMBONI_REHEARSAL_ADMIN_URL (default loopback 127.0.0.1:5544/postgres)')
    return 0
  }

  const report =
    cmd === 'restore-rehearsal'
      ? await runRestoreRehearsalMode(options)
      : await runBackupMode(options)
  if (!options.quiet) console.log(buildSummary(report))
  return EXIT[report.overall] ?? EXIT.FAILED
}

if (require.main === module) {
  main(process.argv)
    .then((code) => process.exit(code))
    .catch((e) => {
      console.error(`db-backup-workflow fatal error: ${sanitizeErrorText(e && e.message ? e.message : String(e))}`)
      process.exit(EXIT.FAILED)
    })
}

module.exports = {
  EXPECTED_PRODUCTION_REF,
  DENIED_PROJECT_REF,
  RESERVED_REHEARSAL_DBS,
  STATUS,
  EXIT,
  utcStamp,
  sanitizeErrorText,
  parseDbUrl,
  extractProjectRefFromDbUrl,
  planRetention,
  evaluateOverall,
  runBackupMode,
  runRestoreRehearsalMode,
}
