/**
 * Jest Test Setup
 * Global setup for all test suites
 */

// ── Database target hardening (G2-A) ─────────────────────────────────────────
// Integration suites import the real Prisma client, which resolves
// DATABASE_URL from the environment at PrismaClient construction. Previously
// the guard only worked when .env.test existed — without it, a shell-exported
// production DATABASE_URL (or the .env fallback inside PrismaClient) could make
// tests write to production.
//
// resolveTestDbTarget (scripts/safety/db-guard.js) decides:
//   use    — TEST_DATABASE_URL/.env.test or DATABASE_URL resolves to a
//            recognised disposable local database → force BOTH DATABASE_URL and
//            DIRECT_URL to it (directUrl was the previous bypass channel).
//   fail   — TEST_DATABASE_URL explicitly points at a non-disposable target:
//            throw immediately; the suite cannot run.
//   poison — no disposable target resolvable: point DATABASE_URL/DIRECT_URL at
//            a guaranteed-unroutable loopback address so any real connection
//            fails fast (ECONNREFUSED) instead of silently reaching production.
//            Mocked/unit suites are unaffected — they never open a connection.
//
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { resolveTestDbTarget } = require('../../scripts/safety/db-guard.js')

// Load .env.test for any non-DB vars it may carry (does not override existing env).
// The DB target itself is resolved by db-guard, which reads the file directly.
// eslint-disable-next-line @typescript-eslint/no-var-requires
const path = require('path')
// eslint-disable-next-line @typescript-eslint/no-var-requires
const fs = require('fs')
// eslint-disable-next-line @typescript-eslint/no-var-requires
const dotenv = require('dotenv')
const testEnvPath = path.resolve(process.cwd(), '.env.test')
if (fs.existsSync(testEnvPath)) dotenv.config({ path: testEnvPath })

const decision = resolveTestDbTarget({ cwd: process.cwd() })
if (decision.mode === 'fail') {
  throw new Error(`[db-guard] FATAL: ${decision.reason}`)
}
process.env.DATABASE_URL = decision.url
process.env.DIRECT_URL = decision.url
if (decision.mode === 'poison' || decision.note) {
  // console.error is not suppressed by the log silencer below — intentional.
  console.error(`[db-guard] test setup: ${decision.reason || decision.note}`)
}

/**
 * BigInt JSON serialization patch
 *
 * Mirrors the patch in src/lib/prisma.ts. Tests that mock @/lib/prisma
 * won't load the real module, so the patch must also be applied here
 * to ensure BigInt values can be serialized in test assertions.
 */
;(BigInt.prototype as any).toJSON = function () {
  return this.toString()
}

// Increase timeout for integration tests
jest.setTimeout(30000);

// Suppress console.log during tests (keep errors)
const originalConsoleLog = console.log;
const originalConsoleError = console.error;

beforeAll(() => {
  console.log = jest.fn();
});

afterAll(() => {
  console.log = originalConsoleLog;
  console.error = originalConsoleError;
});
