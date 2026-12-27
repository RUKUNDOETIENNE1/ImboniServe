#!/usr/bin/env node
/**
 * prisma-guarded.js — fail-closed wrapper around the Prisma CLI.
 *
 * Usage:  npm run db:cli -- <prisma args>
 *         e.g. npm run db:cli -- migrate deploy
 *
 * Behaviour:
 *   - Disposable/approved-dev targets pass straight through.
 *   - Staging-like targets require IMBONI_DB_CONFIRM=<fingerprint>.
 *   - Production-like targets additionally require IMBONI_ALLOW_PRODUCTION_DB=YES.
 *
 * Note: `npx prisma` invoked directly cannot be intercepted — the real
 * protection is that production credentials are not present in a normal
 * developer `.env`. This wrapper exists so the one sanctioned production
 * path is explicit, confirmed, and logged.
 */
const { spawnSync } = require('child_process')
const { evaluateDbTarget } = require('./db-guard')

const r = evaluateDbTarget({ allowConfirmedRemote: true })
if (!r.ok) {
  const { printReport } = require('./db-guard')
  if (printReport) printReport(r, 'prisma CLI')
  else {
    console.error('[db-guard] prisma refused — target is not a disposable/approved dev database.')
    r.reasons.forEach((x) => console.error('  reason:', x))
    if (r.fingerprint) {
      console.error(`  To authorise THIS target: set IMBONI_DB_CONFIRM=${r.fingerprint}`)
      if (r.verdicts.some((v) => v.classification.kind === 'REMOTE_PRODUCTION_LIKE')) {
        console.error('    and set IMBONI_ALLOW_PRODUCTION_DB=YES')
      }
    }
  }
  process.exit(2)
}

const res = spawnSync('npx', ['--no-install', 'prisma', ...process.argv.slice(2)], {
  stdio: 'inherit',
  shell: process.platform === 'win32',
})
process.exit(res.status ?? 1)
