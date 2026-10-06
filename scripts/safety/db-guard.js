'use strict'

/**
 * db-guard.js — fail-closed database target guard (single source of truth).
 *
 * Why this exists: the repo's `.env` previously contained PRODUCTION database
 * credentials, the Prisma datasource reads BOTH `url` (DATABASE_URL) and
 * `directUrl` (DIRECT_URL), and dozens of scripts could silently write to
 * whatever database those variables happened to point at. A `prisma db push`
 * already connected to production during an audit because DIRECT_URL was not
 * overridden. This module makes destructive/dev tooling fail closed unless the
 * resolved target is clearly disposable.
 *
 * Classification model:
 *   LOCAL_DISPOSABLE       loopback host AND a database name matching a
 *                          disposable/test pattern (e.g. imboni_rehearsal)
 *   LOCAL_OTHER            loopback host, unrecognised database name
 *                          (someone's real local database — not disposable)
 *   REMOTE_STAGING_LIKE    remote host with staging/dev markers
 *   REMOTE_PRODUCTION_LIKE any other remote host
 *   MISSING / INVALID      no URL resolvable / unparsable
 *
 * Only LOCAL_DISPOSABLE is trusted unconditionally. Anything else requires the
 * explicit confirmation flow (IMBONI_DB_CONFIRM fingerprint, plus
 * IMBONI_ALLOW_PRODUCTION_DB=YES for production-like targets).
 *
 * Security rules for this file:
 *   - NEVER print passwords, full connection strings, or remote hostnames.
 *   - Remote hosts/databases are only ever identified by a truncated SHA-256
 *     fingerprint, which is also what IMBONI_DB_CONFIRM expects.
 *
 * Usage:
 *   Library:  require('./db-guard').requireSafeDb()
 *   CLI:      node scripts/safety/db-guard.js --require-safe
 *             node scripts/safety/db-guard.js --require-confirmed
 *             node scripts/safety/db-guard.js --which
 */

const fs = require('fs')
const path = require('path')
const crypto = require('crypto')

const DATASOURCE_VARS = ['DATABASE_URL', 'DIRECT_URL']

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]', '0.0.0.0'])

// Database names that are always safe to mutate destructively.
const SAFE_DB_NAME =
  /rehearsal|_test$|^test_|_test_|_dev$|^dev_|_dev_|_e2e$|^e2e_|_e2e_|scratch|disposable|sandbox/i

// Markers that make a REMOTE target look like staging rather than production.
const STAGING_MARKER = /staging|(^|[^a-z])stg([^a-z]|$)|\.dev\.|-dev\.|dev-db|test-db/i

function sha(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex')
}

/**
 * Minimal .env parser — same semantics as dotenv (no expansion, first '=' split,
 * quotes stripped). Exists so the guard resolves the same values the target
 * script/Prisma CLI will see, regardless of when dotenv actually runs.
 */
function parseEnvFile(file) {
  try {
    const text = fs.readFileSync(file, 'utf8')
    const out = {}
    for (const line of text.split(/\r?\n/)) {
      const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/)
      if (!m) continue
      let v = m[2].trim()
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
        v = v.slice(1, -1)
      }
      out[m[1]] = v
    }
    return out
  } catch {
    return {}
  }
}

/**
 * Resolve the datasource variables the way Prisma CLI sees them:
 * process.env wins; otherwise the value comes from .env (cwd, then prisma/.env).
 * NEVER returns or prints secret material to callers' output — callers must
 * only use the redacted descriptor fields.
 */
function resolveDbTargets(opts = {}) {
  const cwd = opts.cwd || process.cwd()
  const env = opts.env || process.env
  const fileEnv = {
    ...parseEnvFile(path.join(cwd, '.env')),
    ...parseEnvFile(path.join(cwd, 'prisma', '.env')),
  }
  return DATASOURCE_VARS.map((name) => {
    if (env[name]) return { name, value: env[name], source: 'process.env' }
    if (fileEnv[name]) return { name, value: fileEnv[name], source: '.env' }
    return { name, value: null, source: 'missing' }
  })
}

function classifyDbUrl(raw) {
  if (!raw) return { kind: 'MISSING' }
  let u
  try {
    u = new URL(raw)
  } catch {
    return { kind: 'INVALID' }
  }
  if (!/^postgres(ql)?:$/.test(u.protocol)) return { kind: 'INVALID', detail: 'non-postgres scheme' }
  const host = u.hostname || ''
  const db = decodeURIComponent(u.pathname || '').replace(/^\//, '')
  const port = u.port || '5432'
  const fingerprint = sha(`${host}:${port}/${db}`).slice(0, 10)
  if (LOOPBACK_HOSTS.has(host.toLowerCase())) {
    return {
      kind: SAFE_DB_NAME.test(db) ? 'LOCAL_DISPOSABLE' : 'LOCAL_OTHER',
      hostKind: 'loopback',
      db, // loopback db names are safe to print
      fingerprint,
    }
  }
  return {
    kind: STAGING_MARKER.test(host) || STAGING_MARKER.test(db)
      ? 'REMOTE_STAGING_LIKE'
      : 'REMOTE_PRODUCTION_LIKE',
    hostKind: 'remote',
    hostHash: sha(host).slice(0, 8), // fingerprint only — never print the host
    dbHash: sha(db).slice(0, 8),
    fingerprint,
  }
}

function describe(v) {
  const c = v.classification
  if (!c || c.kind === 'MISSING') return `${v.name}: missing`
  if (c.kind === 'INVALID') return `${v.name}: INVALID URL (${c.detail || 'unparsable'}) [source: ${v.source}]`
  if (c.hostKind === 'loopback') {
    return `${v.name}: ${c.kind} (loopback, db="${c.db}", fp=${c.fingerprint}) [source: ${v.source}]`
  }
  return `${v.name}: ${c.kind} (remote host sha:${c.hostHash}, db sha:${c.dbHash}, fp=${c.fingerprint}) [source: ${v.source}]`
}

/**
 * Evaluate whether the resolved target is acceptable.
 *   opts.allowConfirmedRemote — allow non-disposable targets when the caller
 *     proves explicit intent via IMBONI_DB_CONFIRM (+ IMBONI_ALLOW_PRODUCTION_DB
 *     for production-like targets).
 * Returns { ok, verdicts, reasons, fingerprint } — no secrets inside.
 */
function evaluateDbTarget(opts = {}) {
  const env = opts.env || process.env
  const resolved = resolveDbTargets(opts)
  // Secrets are classified then DROPPED — verdicts must be safe to log/serialise.
  const verdicts = resolved
    .filter((v) => v.value)
    .map((v) => ({ name: v.name, source: v.source, classification: classifyDbUrl(v.value) }))

  const reasons = []
  if (verdicts.length === 0) {
    reasons.push('no database URL resolvable from process.env or .env')
    return { ok: false, verdicts, reasons, fingerprint: null }
  }

  const fingerprints = new Set(verdicts.map((v) => v.classification.fingerprint))
  const fingerprint = fingerprints.size === 1 ? [...fingerprints][0] : null
  if (fingerprints.size > 1) {
    reasons.push('DATABASE_URL and DIRECT_URL resolve to DIFFERENT databases — divergent targets refused')
  }

  const worst = (k) => verdicts.some((v) => v.classification.kind === k)
  const allDisposable = verdicts.every((v) => v.classification.kind === 'LOCAL_DISPOSABLE')
  if (allDisposable && fingerprints.size === 1) return { ok: true, verdicts, reasons, fingerprint }

  for (const v of verdicts) {
    const k = v.classification.kind
    if (k === 'INVALID') reasons.push(`${v.name} is not a valid postgres URL`)
    if (k === 'LOCAL_OTHER') reasons.push(`${v.name} targets local database "${v.classification.db}" which is not a recognised disposable/test database`)
    if (k === 'REMOTE_STAGING_LIKE') reasons.push(`${v.name} targets a REMOTE staging-like database`)
    if (k === 'REMOTE_PRODUCTION_LIKE') reasons.push(`${v.name} targets a REMOTE production-like database`)
  }

  // Explicit confirmation escape hatch for operational/recovery scripts.
  if (opts.allowConfirmedRemote && fingerprint) {
    const confirmed = env.IMBONI_DB_CONFIRM === fingerprint
    const prodLike = worst('REMOTE_PRODUCTION_LIKE')
    const prodAllowed = env.IMBONI_ALLOW_PRODUCTION_DB === 'YES'
    if (confirmed && (!prodLike || prodAllowed)) {
      return { ok: true, confirmed: true, verdicts, reasons: [], fingerprint }
    }
  }
  return { ok: false, verdicts, reasons, fingerprint }
}

function printReport(evalResult, context) {
  console.error(`\n[db-guard] ${context || 'script'} refused — resolved database target is not disposable.`)
  for (const v of evalResult.verdicts) console.error(`  ${describe(v)}`)
  for (const r of evalResult.reasons) console.error(`  reason: ${r}`)
  console.error('  To inspect the target safely:   npm run db:which')
  if (evalResult.fingerprint) {
    console.error(`  To authorise THIS target explicitly:\n    set IMBONI_DB_CONFIRM=${evalResult.fingerprint}`)
    if (evalResult.verdicts.some((v) => v.classification.kind === 'REMOTE_PRODUCTION_LIKE')) {
      console.error('    set IMBONI_ALLOW_PRODUCTION_DB=YES   (required for production-like targets)')
    }
  }
  console.error('')
}

/** Hard fail-closed guard for development/test/seed scripts. Exits on unsafe. */
function requireSafeDb(context) {
  const r = evaluateDbTarget({ allowConfirmedRemote: false })
  if (!r.ok) {
    printReport(r, context)
    process.exit(2)
  }
  return r
}

/** Guard for recovery/migration scripts: non-local allowed only with explicit confirm env. */
function requireConfirmedDb(context) {
  const r = evaluateDbTarget({ allowConfirmedRemote: true })
  if (!r.ok) {
    printReport(r, context)
    process.exit(2)
  }
  if (r.confirmed) console.warn(`[db-guard] ${context || 'script'}: proceeding against CONFIRMED non-disposable target (fp=${r.fingerprint})`)
  return r
}

/**
 * Non-blocking warning for `next dev`/`next build` startup (called from
 * next.config.js). Detectable without breaking an intentional remote dev
 * workflow — silence with IMBONI_ALLOW_REMOTE_DEV=1.
 */
function warnIfRemoteDbTarget() {
  if (process.env.VERCEL || process.env.NODE_ENV === 'production' || process.env.NODE_ENV === 'test') return
  if (process.env.IMBONI_ALLOW_REMOTE_DEV === '1') return
  const r = evaluateDbTarget({})
  if (r.ok && !r.confirmed) return
  console.warn('\n[db-guard] WARNING: resolved database target is NOT a disposable local database:')
  for (const v of r.verdicts) console.warn(`  ${describe(v)}`)
  console.warn('  Any data written by the dev server goes to that database. Set IMBONI_ALLOW_REMOTE_DEV=1 to silence.\n')
}

/**
 * Jest setup support. Tests must never resolve .env / production by accident.
 * Sources considered: process.env.TEST_DATABASE_URL, .env.test TEST_DATABASE_URL,
 * then process.env.DATABASE_URL. Returns one of:
 *   { mode:'use',    url }    — safe disposable target
 *   { mode:'fail',   reason } — explicit unsafe TEST_DATABASE_URL: throw
 *   { mode:'poison', reason, url } — set a guaranteed-unroutable URL so any real
 *                                   PrismaClient connection fails fast instead
 *                                   of falling through to .env/production
 */
const JEST_POISON_URL = 'postgresql://jest_blocked:jest_blocked@127.0.0.1:1/jest_blocked_no_db'
function resolveTestDbTarget({ env, cwd } = {}) {
  env = env || process.env
  cwd = cwd || process.cwd()
  const fileTest = parseEnvFile(path.join(cwd, '.env.test'))
  const testUrl = env.TEST_DATABASE_URL || fileTest.TEST_DATABASE_URL
  if (testUrl) {
    const c = classifyDbUrl(testUrl)
    if (c.kind === 'LOCAL_DISPOSABLE') return { mode: 'use', url: testUrl, source: 'TEST_DATABASE_URL' }
    return {
      mode: 'fail',
      reason: `TEST_DATABASE_URL resolves to ${c.kind} — tests require a disposable local database`,
    }
  }
  const envUrl = env.DATABASE_URL
  if (envUrl) {
    const c = classifyDbUrl(envUrl)
    if (c.kind === 'LOCAL_DISPOSABLE') {
      return { mode: 'use', url: envUrl, source: 'DATABASE_URL', note: 'TEST_DATABASE_URL/.env.test absent — using DATABASE_URL' }
    }
    return {
      mode: 'poison',
      url: JEST_POISON_URL,
      reason: `DATABASE_URL resolves to ${c.kind}; refusing to let tests touch it — connection to any real DB is blocked`,
    }
  }
  return {
    mode: 'poison',
    url: JEST_POISON_URL,
    reason: 'no TEST_DATABASE_URL/.env.test and no DATABASE_URL — real DB access blocked so tests cannot fall through to .env/production',
  }
}

// ── CLI ─────────────────────────────────────────────────────────────────────
if (require.main === module) {
  const arg = process.argv[2]
  if (arg === '--require-safe') {
    requireSafeDb('cli')
  } else if (arg === '--require-confirmed') {
    requireConfirmedDb('cli')
  } else if (arg === '--which') {
    const r = evaluateDbTarget({})
    for (const v of r.verdicts) console.log(describe(v))
    console.log(`verdict: ${r.ok ? (r.confirmed ? 'CONFIRMED non-disposable target' : 'SAFE (disposable)') : 'NOT SAFE for unguarded/destructive operations'}`)
  } else {
    console.log('Usage: node scripts/safety/db-guard.js --require-safe | --require-confirmed | --which')
    process.exit(arg ? 2 : 0)
  }
}

module.exports = {
  classifyDbUrl,
  resolveDbTargets,
  evaluateDbTarget,
  requireSafeDb,
  requireConfirmedDb,
  warnIfRemoteDbTarget,
  resolveTestDbTarget,
  parseEnvFile,
  JEST_POISON_URL,
  SAFE_DB_NAME,
}
