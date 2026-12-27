/**
 * recovery-preflight unit tests — mocked Supabase Management API.
 *
 * No real credentials, network, or database access: the HTTP layer is
 * injected. Proves identity enforcement, evidence classification, exit-code
 * mapping, and that failures can never produce a false PASS.
 */
import path from 'path'

// eslint-disable-next-line @typescript-eslint/no-var-requires
const pf = require('../../scripts/safety/recovery-preflight.js')

const PROD = 'dkhnocretmzpskadqhlq'
const DEV = 'gjmxstoptpejsnndnxmb'
const TOKEN = 'test-token-DO-NOT-LOG-xyz'
const NOW = new Date('2026-10-10T12:00:00Z')

const healthyProject = {
  ref: PROD,
  name: 'ImboniServe',
  organization_slug: 'imboniresto',
  region: 'eu-west-1',
  status: 'ACTIVE_HEALTHY',
  database: { version: '17.6' },
}

const healthyBackups = {
  region: 'eu-west-1',
  walg_enabled: true,
  pitr_enabled: true,
  backups: [
    { id: 1, is_physical_backup: false, status: 'COMPLETED', inserted_at: '2026-10-10T06:00:00Z' },
    { id: 2, is_physical_backup: false, status: 'COMPLETED', inserted_at: '2026-10-09T06:00:00Z' },
    { id: 3, is_physical_backup: false, status: 'FAILED', inserted_at: '2026-10-08T06:00:00Z' },
  ],
  physical_backup_data: {
    earliest_physical_backup_date_unix: 1759700000,
    latest_physical_backup_date_unix: 1760120000,
  },
}

type MockResp = { status: number; json?: unknown; malformed?: boolean; error?: string }

function mockHttp(map: Record<string, MockResp | MockResp[]>) {
  const calls: string[] = []
  const counters: Record<string, number> = {}
  const httpGet = async (url: string) => {
    calls.push(url)
    const key = url.replace('https://api.supabase.com', '')
    const v = map[key]
    const entry = Array.isArray(v) ? v[Math.min(counters[key] ?? 0, v.length - 1)] : v
    counters[key] = (counters[key] ?? 0) + 1
    if (!entry) return { status: 404, json: { message: 'not found' } }
    return entry
  }
  return { httpGet, calls, counters }
}

const env = (token?: string) => ({ SUPABASE_ACCESS_TOKEN: token })
const run = (opts: Record<string, unknown>) =>
  pf.runPreflight({ env: env(TOKEN), now: NOW, root: process.cwd(), ...opts })

const check = (report: any, id: string) => report.checks.find((c: any) => c.id === id)

describe('recovery-preflight', () => {
  it('PASS: correct prod ref + healthy response', async () => {
    const { httpGet } = mockHttp({
      [`/v1/projects/${PROD}`]: { status: 200, json: healthyProject },
      [`/v1/projects/${PROD}/database/backups`]: { status: 200, json: healthyBackups },
    })
    const r = await run({ httpGet })
    expect(r.overall).toBe('WARNING') // migration.ledger is a standing known concern
    expect(check(r, 'identity.project_ref').status).toBe('PASS')
    expect(check(r, 'api.project_identity').status).toBe('PASS')
    expect(check(r, 'backups.list').status).toBe('PASS')
    expect(check(r, 'backups.freshness').status).toBe('PASS')
    expect(check(r, 'pitr.status').status).toBe('PASS')
    expect(check(r, 'recovery.window').status).toBe('PASS')
    expect(pf.EXIT_CODES[r.overall]).toBe(1)
  })

  it('BLOCKED: Nova dev project ref can never pass as production', async () => {
    const { httpGet, calls } = mockHttp({})
    const r = await run({ projectRef: DEV, httpGet })
    expect(r.overall).toBe('BLOCKED')
    expect(check(r, 'identity.project_ref').status).toBe('BLOCKED')
    expect(check(r, 'identity.project_ref').detail).toContain('denied')
    expect(calls.length).toBe(0) // fail closed before any API call
    expect(pf.EXIT_CODES[r.overall]).toBe(2)
  })

  it('BLOCKED: arbitrary non-allowlisted ref', async () => {
    const { httpGet, calls } = mockHttp({})
    const r = await run({ projectRef: 'aaaaaaaaaaaaaaaaaaaa', httpGet })
    expect(r.overall).toBe('BLOCKED')
    expect(calls.length).toBe(0)
  })

  it('BLOCKED: returned project ref mismatch', async () => {
    const { httpGet } = mockHttp({
      [`/v1/projects/${PROD}`]: { status: 200, json: { ...healthyProject, ref: 'otherref000000000000' } },
    })
    const r = await run({ httpGet })
    expect(r.overall).toBe('BLOCKED')
    expect(check(r, 'api.project_identity').status).toBe('BLOCKED')
  })

  it('BLOCKED: project resolves to denied Nova org slug', async () => {
    const { httpGet } = mockHttp({
      [`/v1/projects/${PROD}`]: { status: 200, json: { ...healthyProject, organization_slug: 'juyaqqpltqzilszpowrl' } },
    })
    const r = await run({ httpGet })
    expect(r.overall).toBe('BLOCKED')
    expect(check(r, 'api.project_identity').detail).toContain('denied organization')
  })

  it('missing token → API checks NOT_CHECKED, no requests made', async () => {
    const { httpGet, calls } = mockHttp({})
    const r = await pf.runPreflight({ env: env(undefined), now: NOW, httpGet, root: process.cwd() })
    expect(check(r, 'api.token').status).toBe('NOT_CHECKED')
    expect(check(r, 'backups.list').status).toBe('NOT_CHECKED')
    expect(check(r, 'pitr.status').status).toBe('NOT_CHECKED')
    expect(calls.length).toBe(0)
    expect(r.overall).not.toBe('PASS')
  })

  it('401/403 token rejection → token WARNING, API checks NOT_CHECKED', async () => {
    const { httpGet } = mockHttp({
      [`/v1/projects/${PROD}`]: { status: 403, json: { message: 'forbidden' } },
    })
    const r = await run({ httpGet })
    expect(check(r, 'api.token').status).toBe('WARNING')
    expect(check(r, 'api.project_identity').status).toBe('NOT_CHECKED')
    expect(r.overall).not.toBe('PASS')
    expect(r.overall).not.toBe('BLOCKED')
  })

  it('project not found (404) → identity unverifiable, NOT_CHECKED', async () => {
    const { httpGet } = mockHttp({
      [`/v1/projects/${PROD}`]: { status: 404, json: {} },
    })
    const r = await run({ httpGet })
    expect(check(r, 'api.project_identity').status).toBe('NOT_CHECKED')
    expect(r.overall).not.toBe('PASS')
  })

  it('429 rate limit: retries then reports failure, never PASS', async () => {
    const { httpGet, counters } = mockHttp({
      [`/v1/projects/${PROD}`]: [{ status: 429 }, { status: 429 }, { status: 429 }],
    })
    const r = await run({ httpGet })
    expect(counters[`/v1/projects/${PROD}`]).toBe(3) // 1 + 2 retries
    expect(check(r, 'api.project_identity').status).toBe('NOT_CHECKED')
    expect(r.overall).not.toBe('PASS')
  })

  it('500 then recovery: transient error retried once then succeeds', async () => {
    const { httpGet } = mockHttp({
      [`/v1/projects/${PROD}`]: [{ status: 500 }, { status: 200, json: healthyProject }],
      [`/v1/projects/${PROD}/database/backups`]: { status: 200, json: healthyBackups },
    })
    const r = await run({ httpGet })
    expect(check(r, 'api.project_identity').status).toBe('PASS')
  })

  it('network timeout → NOT_CHECKED, never PASS', async () => {
    const { httpGet } = mockHttp({
      [`/v1/projects/${PROD}`]: { status: 0, error: 'TIMEOUT' },
    })
    const r = await run({ httpGet })
    expect(check(r, 'api.project_identity').status).toBe('NOT_CHECKED')
    expect(r.overall).not.toBe('PASS')
  })

  it('empty backup list → WARNING (incomplete evidence)', async () => {
    const { httpGet } = mockHttp({
      [`/v1/projects/${PROD}`]: { status: 200, json: healthyProject },
      [`/v1/projects/${PROD}/database/backups`]: { status: 200, json: { ...healthyBackups, backups: [] } },
    })
    const r = await run({ httpGet })
    expect(check(r, 'backups.list').status).toBe('WARNING')
    expect(r.overall).toBe('WARNING')
  })

  it('pitr_enabled=false → WARNING', async () => {
    const { httpGet } = mockHttp({
      [`/v1/projects/${PROD}`]: { status: 200, json: healthyProject },
      [`/v1/projects/${PROD}/database/backups`]: { status: 200, json: { ...healthyBackups, pitr_enabled: false } },
    })
    const r = await run({ httpGet })
    expect(check(r, 'pitr.status').status).toBe('WARNING')
    expect(r.overall).toBe('WARNING')
  })

  it('pitr field absent → NOT_CHECKED (never fabricated)', async () => {
    const { httpGet } = mockHttp({
      [`/v1/projects/${PROD}`]: { status: 200, json: healthyProject },
      [`/v1/projects/${PROD}/database/backups`]: {
        status: 200,
        json: { region: 'eu-west-1', backups: healthyBackups.backups },
      },
    })
    const r = await run({ httpGet })
    expect(check(r, 'pitr.status').status).toBe('NOT_CHECKED')
    expect(check(r, 'recovery.window').status).toBe('NOT_CHECKED')
    expect(r.overall).not.toBe('PASS')
  })

  it('malformed success body → NOT_CHECKED', async () => {
    const { httpGet } = mockHttp({
      [`/v1/projects/${PROD}`]: { status: 200, malformed: true },
    })
    const r = await run({ httpGet })
    expect(check(r, 'api.project_identity').status).toBe('NOT_CHECKED')
    expect(r.overall).not.toBe('PASS')
  })

  it('unknown backup status → WARNING', async () => {
    const { httpGet } = mockHttp({
      [`/v1/projects/${PROD}`]: { status: 200, json: healthyProject },
      [`/v1/projects/${PROD}/database/backups`]: {
        status: 200,
        json: { ...healthyBackups, backups: [{ id: 9, is_physical_backup: false, status: 'QUANTUM_ENTANGLED', inserted_at: '2026-10-10T06:00:00Z' }] },
      },
    })
    const r = await run({ httpGet })
    expect(check(r, 'backups.list').status).toBe('WARNING')
    expect(check(r, 'backups.list').unknown_statuses).toContain('QUANTUM_ENTANGLED')
  })

  it('stale latest COMPLETED backup → freshness WARNING', async () => {
    const { httpGet } = mockHttp({
      [`/v1/projects/${PROD}`]: { status: 200, json: healthyProject },
      [`/v1/projects/${PROD}/database/backups`]: {
        status: 200,
        json: { ...healthyBackups, backups: [{ id: 1, status: 'COMPLETED', inserted_at: '2026-10-05T00:00:00Z' }] },
      },
    })
    const r = await run({ httpGet })
    expect(check(r, 'backups.freshness').status).toBe('WARNING')
  })

  it('backup endpoint fails while project identity passes → no false PASS', async () => {
    const { httpGet } = mockHttp({
      [`/v1/projects/${PROD}`]: { status: 200, json: healthyProject },
      [`/v1/projects/${PROD}/database/backups`]: { status: 500 },
    })
    const r = await run({ httpGet })
    expect(check(r, 'api.project_identity').status).toBe('PASS')
    expect(check(r, 'backups.list').status).toBe('NOT_CHECKED')
    expect(r.overall).not.toBe('PASS')
  })

  it('secrets are never present in report output', async () => {
    const { httpGet } = mockHttp({
      [`/v1/projects/${PROD}`]: { status: 200, json: { ...healthyProject, leaked_field: TOKEN } },
      [`/v1/projects/${PROD}/database/backups`]: { status: 200, json: healthyBackups },
    })
    const r = await run({ httpGet })
    const blob = JSON.stringify(r) + '\n' + pf.renderSummary(r)
    expect(blob).not.toContain(TOKEN)
    expect(blob).not.toContain('Authorization')
    expect(blob).not.toContain('Bearer')
  })

  it('exit-code mapping covers all four statuses', () => {
    expect(pf.EXIT_CODES.PASS).toBe(0)
    expect(pf.EXIT_CODES.WARNING).toBe(1)
    expect(pf.EXIT_CODES.BLOCKED).toBe(2)
    expect(pf.EXIT_CODES.NOT_CHECKED).toBe(3)
    expect(pf.EXIT_CODES.EXECUTION_ERROR).toBe(4)
  })

  it('rehearsal evidence read from Phase A.2 report on disk', async () => {
    const { httpGet } = mockHttp({
      [`/v1/projects/${PROD}`]: { status: 200, json: healthyProject },
      [`/v1/projects/${PROD}/database/backups`]: { status: 200, json: healthyBackups },
    })
    const r = await run({ httpGet })
    const rc = check(r, 'rehearsal.last_result')
    expect(rc.status).toBe('PASS')
    expect(rc.detail).toContain('RESTORE REHEARSAL')
  })

  it('migration ledger known concern reported as WARNING from Phase A evidence', async () => {
    const { httpGet } = mockHttp({
      [`/v1/projects/${PROD}`]: { status: 200, json: healthyProject },
      [`/v1/projects/${PROD}/database/backups`]: { status: 200, json: healthyBackups },
    })
    const r = await run({ httpGet })
    expect(check(r, 'migration.ledger').status).toBe('WARNING')
  })

  it('report contains no connection strings or pooler hosts', async () => {
    const { httpGet } = mockHttp({
      [`/v1/projects/${PROD}`]: { status: 200, json: { ...healthyProject, database: { host: 'db.SECRET.supabase.co', version: '17.6' } } },
      [`/v1/projects/${PROD}/database/backups`]: { status: 200, json: healthyBackups },
    })
    const r = await run({ httpGet })
    const blob = JSON.stringify(r)
    expect(blob).not.toContain('supabase.co')
    expect(blob).not.toContain('SECRET')
  })
})
