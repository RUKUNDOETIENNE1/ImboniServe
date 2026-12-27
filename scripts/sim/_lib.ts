/**
 * Full Workflow Simulation — shared harness.
 *
 * Every script in scripts/sim/ runs REAL service/handler pathways against the
 * disposable PostgreSQL rehearsal DB. Production is refused up-front.
 *
 * Env: DATABASE_URL must point at the disposable DB (the guard below enforces
 * the /imboni_rehearsal database name). .env is loaded for secrets used by the
 * real code (NEXTAUTH_SECRET, IREMBOPAY_*); it does NOT override the env
 * already set on the command line, so DATABASE_URL stays disposable.
 */
import 'dotenv/config'

const DB = process.env.DATABASE_URL || ''
if (!DB.match(/127\.0\.0\.1:\d+\/imboni_rehearsal/)) {
  // Redacted — never print the connection string (may contain a password).
  console.error('REFUSING: DATABASE_URL is not the disposable rehearsal DB (127.0.0.1:*/imboni_rehearsal); value redacted')
  process.exit(1)
}

// eslint-disable-next-line @typescript-eslint/no-var-requires
export const { prisma } = require('../../src/lib/prisma')

// ── Mock req/res for invoking real Next API handlers in-process ──────────────
export function mkReq(opts: {
  method: string
  body?: any
  query?: any
  headers?: Record<string, string>
  cookies?: Record<string, string>
  rawBody?: Buffer
}) {
  if (opts.rawBody) {
    // micro's buffer() requires a real Readable stream
    const { Readable } = require('stream')
    const stream = Readable.from([opts.rawBody])
    stream.method = opts.method
    stream.headers = { host: 'localhost:3000', ...opts.headers }
    stream.body = {}
    stream.query = {}
    stream.cookies = {}
    stream.socket = { remoteAddress: '127.0.0.1' }
    stream.url = '/api/sim'
    return stream
  }
  const req: any = {
    method: opts.method,
    body: opts.body ?? {},
    query: opts.query ?? {},
    headers: { host: 'localhost:3000', ...opts.headers },
    cookies: opts.cookies ?? {},
    socket: { remoteAddress: '127.0.0.1' },
    url: '/api/sim',
  }
  return req
}

export function mkRes() {
  const res: any = {
    statusCode: 200,
    body: undefined as any,
    headers: {} as Record<string, string>,
    status(code: number) { res.statusCode = code; return res },
    json(obj: any) { res.body = obj; return res },
    send(obj: any) { res.body = obj; return res },
    end() { return res },
    setHeader(k: string, v: string) { res.headers[k.toLowerCase()] = v; return res },
  }
  return res
}

// ── Evidence helpers ─────────────────────────────────────────────────────────
export function section(title: string) {
  console.log(`\n${'═'.repeat(68)}\n${title}\n${'═'.repeat(68)}`)
}
export function ok(label: string, detail?: any) {
  console.log(`  ✓ ${label}${detail !== undefined ? ' — ' + JSON.stringify(detail) : ''}`)
}
export function fail(label: string, detail?: any) {
  console.log(`  ✗ ${label}${detail !== undefined ? ' — ' + JSON.stringify(detail) : ''}`)
  process.exitCode = 1
}
export function check(cond: boolean, label: string, detail?: any) {
  cond ? ok(label, detail) : fail(label, detail)
}
export function show(label: string, value: any) {
  console.log(`  · ${label}: ${JSON.stringify(value)}`)
}

// ── Fixture helpers — the two rehearsal businesses ───────────────────────────
export async function rehearsalBusinesses() {
  const bizA = await prisma.business.findFirst({ where: { name: { contains: 'DISPOSABLE' } } })
  const bizB = await prisma.business.findFirst({ where: { name: { contains: 'EMPTY' } } })
  if (!bizA || !bizB) throw new Error('Rehearsal fixtures missing — expected DISPOSABLE and EMPTY businesses')
  return { bizA, bizB }
}

/** A unique suffix so re-runs never collide on unique constraints */
export const RUN = `sim${Date.now().toString(36)}`
export const phone = () => `+2507${Math.floor(10000000 + Math.random() * 89999999)}`
