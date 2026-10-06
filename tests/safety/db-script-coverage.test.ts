/**
 * G2-A — db-guard coverage test.
 *
 * Re-scans the repository's database-touching scripts and asserts every
 * destructive-capable file either references the fail-closed db-guard or is
 * explicitly allowlisted with a documented reason. This keeps NEW unsafe
 * scripts from being added silently.
 */
import fs from 'fs'
import path from 'path'

const ROOT = path.resolve(__dirname, '..', '..')

function* walk(dir: string): Generator<string> {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name)
    if (e.isDirectory()) yield* walk(p)
    else yield p
  }
}

const DB_USE = /(new PrismaClient|lib\/prisma|@prisma\/client|require\(['"`][^'"`]*prisma|from ['"`][^'"`]*prisma|DATABASE_URL|DIRECT_URL|\bpg\.|createClient)/i
const WRITE =
  /\.(create|createMany|update|updateMany|upsert|delete|deleteMany|executeRaw|executeRawUnsafe|queryRaw|queryRawUnsafe)\s*[(<]|\$transaction|TRUNCATE|DROP\s+TABLE|ALTER\s+TABLE|\bINSERT\s+INTO\b|\bDELETE\s+FROM\b|\bUPDATE\s+\w+\s+SET\b|CREATE\s+(UNIQUE\s+)?INDEX|db\s+push|migrate\s+(dev|deploy|reset)|client\.query/i
const GUARD = /safety\/require-(safe|confirmed)-db|db-safety-guard|db-guard|\$dbguard\$|imboni_rehearsal/

// Files verified as safe WITHOUT an inline guard, with reasons.
const ALLOWLIST: Record<string, string> = {
  'scripts/sim/': 'transitively guarded — every sim script imports _lib.ts which refuses non-rehearsal DBs',
  'check_tables.sql': 'read-only SELECT catalog queries',
  'PHASE_0.7_OBSERVATION_QUERIES.sql': 'read-only monitoring queries',
  'scripts/sql/verify_staff_mgmt.sql': 'read-only verification DO block',
  'scripts/fix-prisma-generate.ps1': 'only runs prisma generate (client codegen, no DB connection) and node_modules cleanup',
  'scripts/debug-bootstrap.ps1': 'no database access',
  'scripts/e2e-tap-leave.ps1': 'no database access',
  'scripts/fix-ab-testing-export.ps1': 'file patcher, no database access',
  'scripts/fix-next-config.ps1': 'file patcher, no database access',
  'scripts/fix-next-minify.ps1': 'file patcher, no database access',
  'scripts/fix-next-profile.ps1': 'file patcher, no database access',
  'scripts/fix-next-worker.ps1': 'file patcher, no database access',
  'scripts/fix-ux-patch-post.ps1': 'file patcher, no database access',
  'scripts/gpv-api-test.ps1': 'no database access',
  'scripts/improve-ab-testing-ux.ps1': 'file patcher, no database access',
  'scripts/make-ab-modal-currency-agnostic.ps1': 'file patcher, no database access',
  'scripts/patch-next-config.ps1': 'file patcher, no database access',
  'scripts/patch-next-minify.ps1': 'file patcher, no database access',
  'scripts/patch-next-profile.ps1': 'file patcher, no database access',
  'scripts/patch-next-worker.ps1': 'file patcher, no database access',
  'scripts/ux_patch_ab_testing.ps1': 'file patcher, no database access',
  'scripts/autopilot-checklist.bat': 'no database access',
  'scripts/autopilot-smoke-test.bat': 'no database access',
  'scripts/safety/': 'the guard implementation itself',
}

function allowlisted(rel: string): string | null {
  for (const key of Object.keys(ALLOWLIST)) {
    if (key.endsWith('/') ? rel.startsWith(key) : rel === key) return ALLOWLIST[key]
  }
  return null
}

function collectTargets(): string[] {
  const files: string[] = []
  // scripts/**/*.{ts,js,sql,bat,ps1}
  for (const f of walk(path.join(ROOT, 'scripts'))) {
    if (/\.(ts|js|sql|bat|ps1)$/.test(f)) files.push(f)
  }
  // root-level *.sql (prod-intended hand-run migrations)
  for (const f of fs.readdirSync(ROOT)) {
    const p = path.join(ROOT, f)
    if (fs.statSync(p).isFile() && f.endsWith('.sql')) files.push(p)
  }
  // prisma/*.sql + prisma/seed*.ts + prisma/seeds/**
  for (const f of walk(path.join(ROOT, 'prisma'))) {
    const rel = path.relative(ROOT, f).replace(/\\/g, '/')
    if (rel.startsWith('prisma/migrations/')) continue // applied via `prisma migrate deploy` — CI-legit
    if (/\.(sql|ts)$/.test(f)) files.push(f)
  }
  return files
}

describe('db-write script coverage', () => {
  it('every destructive-capable script is guarded or allowlisted', () => {
    const unguarded: string[] = []
    for (const f of collectTargets()) {
      const rel = path.relative(ROOT, f).replace(/\\/g, '/')
      const text = fs.readFileSync(f, 'utf8')
      const isSql = rel.endsWith('.sql')
      const touchesDb = DB_USE.test(text) || isSql
      const writes = WRITE.test(text) || (isSql && WRITE.test(text))
      if (!touchesDb || !writes) continue
      if (GUARD.test(text)) continue
      if (allowlisted(rel)) continue
      unguarded.push(rel)
    }
    expect(unguarded).toEqual([])
  })

  it('the safety entry points exist', () => {
    const missing = [
      'scripts/safety/db-guard.js',
      'scripts/safety/require-safe-db.js',
      'scripts/safety/require-confirmed-db.js',
    ].filter((f) => !fs.existsSync(path.join(ROOT, f)))
    expect(missing).toEqual([])
  })

  it('db-mutating npm scripts route through the guard', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'))
    const unwrapped = ['db:push', 'db:studio', 'seed', 'db:seed', 'seed:qr-templates', 'plans:update'].filter(
      (name) => !(pkg.scripts[name] || '').includes('db:check')
    )
    expect(unwrapped).toEqual([])
    expect(pkg.scripts['db:check']).toContain('--require-safe')
    expect(pkg.scripts['db:which']).toContain('--which')
  })
})
