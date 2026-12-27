/**
 * G2-A — db-guard unit tests.
 *
 * Proves the fail-closed classification/evaluation logic that protects the
 * platform from accidental production database access. These tests never
 * connect to a database; they exercise pure functions only.
 */
import fs from 'fs'
import os from 'os'
import path from 'path'

// eslint-disable-next-line @typescript-eslint/no-var-requires
const g = require('../../scripts/safety/db-guard.js')

const LOCAL_OK = 'postgresql://u:p@127.0.0.1:5544/imboni_rehearsal'
const LOCAL_OK2 = 'postgresql://u:p@localhost:5432/imboni_test'
const LOCAL_OTHER = 'postgresql://u:p@127.0.0.1:5432/postgres'
const REMOTE_PROD = 'postgresql://u:SECRET-PASSWORD@aws-0-eu-west-1.pooler.supabase.com:5432/postgres'
const REMOTE_STG = 'postgresql://u:p@db-staging.internal.example.com:5432/app_staging'

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'dbg-'))

describe('classifyDbUrl', () => {
  it('accepts loopback + disposable db names', () => {
    for (const u of [
      LOCAL_OK,
      LOCAL_OK2,
      'postgresql://u:p@[::1]:5432/my_e2e_db',
      'postgresql://u:p@127.0.0.1:5432/scratch_pad',
      'postgresql://u:p@localhost:5432/sandbox_1',
    ]) {
      expect(g.classifyDbUrl(u).kind).toBe('LOCAL_DISPOSABLE')
    }
  })

  it('rejects loopback hosts with unrecognised db names', () => {
    expect(g.classifyDbUrl(LOCAL_OTHER).kind).toBe('LOCAL_OTHER')
    expect(g.classifyDbUrl('postgresql://u:p@localhost/imboni').kind).toBe('LOCAL_OTHER')
  })

  it('classifies remote hosts as production-like or staging-like', () => {
    expect(g.classifyDbUrl(REMOTE_PROD).kind).toBe('REMOTE_PRODUCTION_LIKE')
    expect(g.classifyDbUrl(REMOTE_STG).kind).toBe('REMOTE_STAGING_LIKE')
  })

  it('rejects invalid/non-postgres URLs', () => {
    expect(g.classifyDbUrl('not a url').kind).toBe('INVALID')
    expect(g.classifyDbUrl('mysql://u:p@h/db').kind).toBe('INVALID')
    expect(g.classifyDbUrl('').kind).toBe('MISSING')
  })

  it('never exposes secrets in classification output', () => {
    const c = g.classifyDbUrl(REMOTE_PROD)
    expect(JSON.stringify(c)).not.toContain('SECRET-PASSWORD')
    expect(JSON.stringify(c)).not.toContain('supabase.com')
  })
})

describe('evaluateDbTarget', () => {
  it('accepts a disposable local target', () => {
    const cwd = tmpDir()
    const r = g.evaluateDbTarget({ env: { DATABASE_URL: LOCAL_OK }, cwd })
    expect(r.ok).toBe(true)
  })

  it('refuses a remote production-like target', () => {
    const cwd = tmpDir()
    const r = g.evaluateDbTarget({ env: { DATABASE_URL: REMOTE_PROD }, cwd })
    expect(r.ok).toBe(false)
    expect(JSON.stringify(r)).not.toContain('SECRET-PASSWORD')
  })

  it('refuses when DATABASE_URL and DIRECT_URL diverge', () => {
    const cwd = tmpDir()
    const r = g.evaluateDbTarget({
      env: { DATABASE_URL: LOCAL_OK, DIRECT_URL: 'postgresql://u:p@127.0.0.1:5544/imboni_test' },
      cwd,
    })
    expect(r.ok).toBe(false)
    expect(r.reasons.join(' ')).toMatch(/DIFFERENT databases/)
  })

  it('refuses LOCAL_OTHER without confirmation', () => {
    const cwd = tmpDir()
    const r = g.evaluateDbTarget({ env: { DATABASE_URL: LOCAL_OTHER }, cwd })
    expect(r.ok).toBe(false)
  })

  it('refuses when nothing is resolvable', () => {
    const cwd = tmpDir()
    const r = g.evaluateDbTarget({ env: {}, cwd })
    expect(r.ok).toBe(false)
  })

  it('requires BOTH fingerprint confirm and production flag for production-like targets', () => {
    const cwd = tmpDir()
    const fp = g.classifyDbUrl(REMOTE_PROD).fingerprint
    // fingerprint only — still refused for production-like
    let r = g.evaluateDbTarget({
      env: { DATABASE_URL: REMOTE_PROD, IMBONI_DB_CONFIRM: fp },
      cwd,
      allowConfirmedRemote: true,
    })
    expect(r.ok).toBe(false)
    // fingerprint + explicit production context → allowed
    r = g.evaluateDbTarget({
      env: { DATABASE_URL: REMOTE_PROD, IMBONI_DB_CONFIRM: fp, IMBONI_ALLOW_PRODUCTION_DB: 'YES' },
      cwd,
      allowConfirmedRemote: true,
    })
    expect(r.ok).toBe(true)
    expect(r.confirmed).toBe(true)
  })

  it('staging-like targets need only the fingerprint confirm', () => {
    const cwd = tmpDir()
    const fp = g.classifyDbUrl(REMOTE_STG).fingerprint
    const r = g.evaluateDbTarget({
      env: { DATABASE_URL: REMOTE_STG, IMBONI_DB_CONFIRM: fp },
      cwd,
      allowConfirmedRemote: true,
    })
    expect(r.ok).toBe(true)
    expect(r.confirmed).toBe(true)
  })

  it('a wrong fingerprint does not confirm anything', () => {
    const cwd = tmpDir()
    const r = g.evaluateDbTarget({
      env: { DATABASE_URL: REMOTE_STG, IMBONI_DB_CONFIRM: 'deadbeef00' },
      cwd,
      allowConfirmedRemote: true,
    })
    expect(r.ok).toBe(false)
  })
})

describe('resolveTestDbTarget', () => {
  it('uses a safe TEST_DATABASE_URL', () => {
    const cwd = tmpDir()
    const d = g.resolveTestDbTarget({ env: { TEST_DATABASE_URL: LOCAL_OK }, cwd })
    expect(d.mode).toBe('use')
    expect(d.url).toBe(LOCAL_OK)
  })

  it('hard-fails when TEST_DATABASE_URL points at a non-disposable target', () => {
    const cwd = tmpDir()
    const d = g.resolveTestDbTarget({ env: { TEST_DATABASE_URL: REMOTE_PROD }, cwd })
    expect(d.mode).toBe('fail')
  })

  it('uses a safe DATABASE_URL when no TEST_DATABASE_URL exists (with note)', () => {
    const cwd = tmpDir()
    const d = g.resolveTestDbTarget({ env: { DATABASE_URL: LOCAL_OK }, cwd })
    expect(d.mode).toBe('use')
    expect(d.note).toBeTruthy()
  })

  it('poisons an unsafe DATABASE_URL instead of falling through to .env', () => {
    const cwd = tmpDir()
    const d = g.resolveTestDbTarget({ env: { DATABASE_URL: REMOTE_PROD }, cwd })
    expect(d.mode).toBe('poison')
    expect(d.url).toBe(g.JEST_POISON_URL)
    expect(d.reason).toBeTruthy()
  })

  it('poisons when no test DB is configured at all', () => {
    const cwd = tmpDir()
    const d = g.resolveTestDbTarget({ env: {}, cwd })
    expect(d.mode).toBe('poison')
  })

  it('reads TEST_DATABASE_URL from a .env.test file', () => {
    const cwd = tmpDir()
    fs.writeFileSync(path.join(cwd, '.env.test'), `TEST_DATABASE_URL=${LOCAL_OK}\n`)
    const d = g.resolveTestDbTarget({ env: {}, cwd })
    expect(d.mode).toBe('use')
  })
})
