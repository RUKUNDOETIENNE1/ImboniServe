/**
 * db-backup-workflow tests — safety-critical behavior only.
 *
 * All subprocesses are mocked. No real network / production / pg access.
 */
import fs from 'fs'
import os from 'os'
import path from 'path'
import crypto from 'crypto'

type SpawnResult = { status: number; stdout?: string; stderr?: string }

function mkTmpRoot() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'imboni-backup-'))
  fs.mkdirSync(path.join(dir, 'db-backups', 'logical'), { recursive: true })
  fs.mkdirSync(path.join(dir, 'db-backups', 'reports'), { recursive: true })
  // Evidence files required by other tooling are irrelevant here.
  return dir
}

function loadWithSpawn(mockImpl: (cmd: string, args: string[]) => SpawnResult) {
  jest.resetModules()
  jest.doMock('child_process', () => ({
    spawnSync: jest.fn((cmd: string, args: string[]) => mockImpl(String(cmd), (args || []).map(String))),
  }))
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  return require('../../scripts/safety/db-backup-workflow.js')
}

function fpFor(url: string) {
  const u = new URL(url)
  const db = decodeURIComponent((u.pathname || '').replace(/^\//, ''))
  const src = `${u.hostname}:${u.port || '5432'}/${db}`
  return crypto.createHash('sha256').update(src).digest('hex').slice(0, 10)
}

function goodEnv(extra: Record<string, string> = {}) {
  const backupUrl =
    extra.IMBONI_BACKUP_DATABASE_URL ||
    'postgresql://postgres.dkhnocretmzpskadqhlq:secret@aws-1-eu-west-1.pooler.supabase.com:5432/postgres?sslmode=require'
  return {
    IMBONI_BACKUP_DATABASE_URL: backupUrl,
    IMBONI_BACKUP_SOURCE_PROJECT_REF: 'dkhnocretmzpskadqhlq',
    IMBONI_DB_CONFIRM: fpFor(backupUrl),
    IMBONI_ALLOW_PRODUCTION_DB: 'YES',
    IMBONI_BACKUP_MIN_FREE_GB: '0',
    ...extra,
  }
}

function fakePgToolMockFactory(root: string, opts?: { dumpFail?: boolean; verifyFail?: boolean }) {
  const cfg = { dumpFail: false, verifyFail: false, ...(opts || {}) }
  return (cmd: string, args: string[]): SpawnResult => {
    // findExecutable()
    if (/^(where|which)$/.test(cmd)) {
      const needle = (args[0] || '').toLowerCase()
      if (needle.includes('pg_dump')) return { status: 0, stdout: 'C:\\fake\\pg_dump.exe\n' }
      if (needle.includes('pg_restore')) return { status: 0, stdout: 'C:\\fake\\pg_restore.exe\n' }
      if (needle.includes('psql')) return { status: 0, stdout: 'C:\\fake\\psql.exe\n' }
      if (needle.includes('createdb')) return { status: 0, stdout: 'C:\\fake\\createdb.exe\n' }
      return { status: 1, stderr: 'not found' }
    }

    if (cmd.toLowerCase().includes('pg_dump.exe') && args.includes('--version')) {
      return { status: 0, stdout: 'pg_dump (PostgreSQL) 18.4\n' }
    }
    if (cmd.toLowerCase().includes('pg_restore.exe') && args.includes('--version')) {
      return { status: 0, stdout: 'pg_restore (PostgreSQL) 18.4\n' }
    }
    if (cmd.toLowerCase().includes('psql.exe') && args.includes('--version')) {
      return { status: 0, stdout: 'psql (PostgreSQL) 18.4\n' }
    }

    // actual backup run
    if (cmd.toLowerCase().includes('pg_dump.exe') && args.includes('--file')) {
      if (cfg.dumpFail) return { status: 1, stderr: 'pg_dump failed bad auth postgresql://u:p@host/db' }
      const out = args[args.indexOf('--file') + 1]
      fs.mkdirSync(path.dirname(out), { recursive: true })
      fs.writeFileSync(out, 'PGDMP-fake-bytes')
      return { status: 0, stdout: '' }
    }

    // verify structure
    if (cmd.toLowerCase().includes('pg_restore.exe') && args[0] === '-l') {
      if (cfg.verifyFail) return { status: 1, stderr: 'invalid archive' }
      return {
        status: 0,
        stdout: '; Archive created at 2026-10-10 00:00:00\n; TOC Entries: 42\n; Dumped from database version: 17.6\n',
      }
    }

    // restore mode validation defaults
    if (cmd.toLowerCase().includes('psql.exe')) {
      if (args.includes('--command')) {
        const q = args[args.indexOf('--command') + 1]
        if (q.includes('SELECT 1 FROM pg_database')) return { status: 0, stdout: '' } // target absent
        if (q.includes('public_tables=')) return { status: 0, stdout: 'public_tables=225\nrestaurant_rows=1\nuser_rows=1\nmenu_rows=6\n' }
      }
      return { status: 0, stdout: '' }
    }
    if (cmd.toLowerCase().includes('createdb.exe')) return { status: 0, stdout: '' }
    if (cmd.toLowerCase().includes('pg_restore.exe') && args[0] !== '-l') return { status: 0, stdout: '' }

    return { status: 0, stdout: '' }
  }
}

describe('db-backup-workflow (safety)', () => {
  const NOW = new Date('2026-10-11T00:00:00Z')

  it('blocks wrong production project ref (known Nova dev)', async () => {
    const root = mkTmpRoot()
    const m = loadWithSpawn(fakePgToolMockFactory(root))
    const r = await m.runBackupMode({
      root,
      now: NOW,
      env: goodEnv({ IMBONI_BACKUP_SOURCE_PROJECT_REF: 'gjmxstoptpejsnndnxmb' }),
    })
    expect(r.overall).toBe('BLOCKED')
    expect(r.checks.find((c: any) => c.id === 'identity.declared_ref').status).toBe('BLOCKED')
  })

  it('blocks when backup credential is missing', async () => {
    const root = mkTmpRoot()
    const m = loadWithSpawn(fakePgToolMockFactory(root))
    const env = goodEnv()
    delete (env as any).IMBONI_BACKUP_DATABASE_URL
    const r = await m.runBackupMode({ root, now: NOW, env })
    expect(r.overall).toBe('BLOCKED')
    expect(r.checks.find((c: any) => c.id === 'credentials.backup_url').status).toBe('BLOCKED')
  })

  it('blocks ambiguous target when project ref cannot be extracted', async () => {
    const root = mkTmpRoot()
    const m = loadWithSpawn(fakePgToolMockFactory(root))
    const env = goodEnv({
      IMBONI_BACKUP_DATABASE_URL: 'postgresql://user:pass@example.internal:5432/postgres',
    })
    const r = await m.runBackupMode({ root, now: NOW, env })
    expect(r.overall).toBe('BLOCKED')
    expect(r.checks.find((c: any) => c.id === 'identity.extracted_ref').status).toBe('BLOCKED')
  })

  it('refuses silent overwrite when dump file already exists', async () => {
    const root = mkTmpRoot()
    const m = loadWithSpawn(fakePgToolMockFactory(root))
    const stamp = m.utcStamp(NOW)
    const dump = path.join(root, 'db-backups', 'logical', `prod-logical-${stamp}.dump`)
    fs.writeFileSync(dump, 'already-there')
    const r = await m.runBackupMode({ root, now: NOW, env: goodEnv() })
    expect(r.overall).toBe('BLOCKED')
    expect(r.checks.find((c: any) => c.id === 'backup.filename_uniqueness').status).toBe('BLOCKED')
  })

  it('fails when pg_dump fails and redacts credentials in stderr', async () => {
    const root = mkTmpRoot()
    const m = loadWithSpawn(fakePgToolMockFactory(root, { dumpFail: true }))
    const r = await m.runBackupMode({ root, now: NOW, env: goodEnv() })
    expect(r.overall).toBe('FAILED')
    const c = r.checks.find((x: any) => x.id === 'backup.pg_dump')
    expect(c.status).toBe('FAILED')
    expect(JSON.stringify(c)).not.toContain(':secret@')
  })

  it('fails when archive verification fails', async () => {
    const root = mkTmpRoot()
    const m = loadWithSpawn(fakePgToolMockFactory(root, { verifyFail: true }))
    const r = await m.runBackupMode({ root, now: NOW, env: goodEnv() })
    expect(r.overall).toBe('FAILED')
    expect(r.checks.find((c: any) => c.id === 'backup.verify_structure').status).toBe('FAILED')
  })

  it('generates checksum for successful dump and writes report', async () => {
    const root = mkTmpRoot()
    const m = loadWithSpawn(fakePgToolMockFactory(root))
    const r = await m.runBackupMode({ root, now: NOW, env: goodEnv() })
    expect(r.overall).toBe('WARNING') // by design: retention/offsite reminders
    expect(r.checks.find((c: any) => c.id === 'backup.checksum').status).toBe('PASS')
    const dumpPath = r.artifacts.dump_path
    const checksumPath = r.artifacts.checksum_path
    expect(fs.existsSync(dumpPath)).toBe(true)
    expect(fs.existsSync(checksumPath)).toBe(true)
    const fileHash = crypto.createHash('sha256').update(fs.readFileSync(dumpPath)).digest('hex')
    const checksumLine = fs.readFileSync(checksumPath, 'utf8')
    expect(checksumLine).toContain(fileHash)
    expect(fs.existsSync(r.artifacts.report_path)).toBe(true)
  })

  it('blocks on insufficient disk space', async () => {
    const root = mkTmpRoot()
    const m = loadWithSpawn(fakePgToolMockFactory(root))
    const spy = jest.spyOn(fs as any, 'statfsSync').mockReturnValue({
      bavail: 1,
      bsize: 1024,
    })
    try {
      const r = await m.runBackupMode({ root, now: NOW, env: goodEnv({ IMBONI_BACKUP_MIN_FREE_GB: '1' }) })
      expect(r.overall).toBe('BLOCKED')
      expect(r.checks.find((c: any) => c.id === 'disk.free_space').status).toBe('BLOCKED')
    } finally {
      spy.mockRestore()
    }
  })

  it('retention planning never deletes below min keep count', () => {
    const m = loadWithSpawn(fakePgToolMockFactory(mkTmpRoot()))
    const now = Date.now()
    const backups = [
      { file: 'a.dump', mtimeMs: now - 40 * 24 * 3600 * 1000, size: 1 },
      { file: 'b.dump', mtimeMs: now - 35 * 24 * 3600 * 1000, size: 1 },
    ]
    const p = m.planRetention(backups, { keepDays: 7, minKeepCount: 2 })
    expect(p.planned_delete).toHaveLength(0)
  })

  it('restore rehearsal blocks non-disposable target db names', async () => {
    const root = mkTmpRoot()
    const m = loadWithSpawn(fakePgToolMockFactory(root))
    const dump = path.join(root, 'db-backups', 'logical', 'prod-logical-20261011T000000Z.dump')
    fs.writeFileSync(dump, 'fake')
    const r = await m.runRestoreRehearsalMode({
      root,
      now: NOW,
      dump,
      targetDb: 'postgres',
      env: { IMBONI_RESTORE_DB_CONFIRM: 'abc', IMBONI_REHEARSAL_ADMIN_URL: 'postgresql://postgres:postgres@127.0.0.1:5544/postgres' },
    })
    expect(r.overall).toBe('BLOCKED')
    expect(r.checks.find((c: any) => c.id === 'restore.target_classification').status).toBe('BLOCKED')
  })

  it('restore rehearsal blocks fingerprint mismatch', async () => {
    const root = mkTmpRoot()
    const m = loadWithSpawn(fakePgToolMockFactory(root))
    const dump = path.join(root, 'db-backups', 'logical', 'prod-logical-20261011T000000Z.dump')
    fs.writeFileSync(dump, 'fake')
    const r = await m.runRestoreRehearsalMode({
      root,
      now: NOW,
      dump,
      targetDb: 'imboni_rehearsal_restore_probe',
      env: {
        IMBONI_RESTORE_DB_CONFIRM: 'wrongfp0000',
        IMBONI_REHEARSAL_ADMIN_URL: 'postgresql://postgres:postgres@127.0.0.1:5544/postgres',
      },
    })
    expect(r.overall).toBe('BLOCKED')
    expect(r.checks.find((c: any) => c.id === 'restore.target_confirm').status).toBe('BLOCKED')
  })

  it('sanitizeErrorText removes URI credentials', () => {
    const m = loadWithSpawn(fakePgToolMockFactory(mkTmpRoot()))
    const red = m.sanitizeErrorText('boom postgresql://user:secret@db.example.com:5432/postgres')
    expect(red).toContain('postgresql://user:<redacted>@')
    expect(red).not.toContain(':secret@')
  })
})
