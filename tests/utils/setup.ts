/**
 * Jest Test Setup
 * Global setup for all test suites
 */

// Integration suites import the real Prisma client, which resolves
// DATABASE_URL from the environment/.env at PrismaClient construction.
// That URL points at production Supabase — running the suite against it is
// both flaky (network dependency) and unsafe (creates/deletes rows in prod).
// Load .env.test and, when TEST_DATABASE_URL is defined, force DATABASE_URL
// to the disposable test database BEFORE any test file instantiates
// PrismaClient (setup files run before each test file's modules evaluate).
import path from 'path'
import fs from 'fs'
import dotenv from 'dotenv'

const testEnvPath = path.resolve(__dirname, '..', '..', '.env.test')
if (fs.existsSync(testEnvPath)) {
  dotenv.config({ path: testEnvPath })
}
if (process.env.TEST_DATABASE_URL) {
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL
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
