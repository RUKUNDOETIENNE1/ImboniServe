/**
 * R2 — static route-coverage guard.
 *
 * Behavioural tests prove the authorization decision; this guard proves the
 * decision is attached to EVERY platform-wide route and that nothing can quietly
 * reintroduce an ADMIN-role-only gate, an OWNER allowance, an unauthenticated
 * admin route, or a tenant-reachable write to User.isPlatformAdmin.
 *
 * A new route under src/pages/api/admin/ fails this test until it is wrapped
 * with requirePlatformAdmin (or consciously added to EDITORIAL below).
 */

import fs from 'fs'
import path from 'path'

const ROOT = path.join(process.cwd(), 'src', 'pages', 'api')
const norm = (p: string) => p.split(path.sep).join('/')

function walk(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name)
    return e.isDirectory() ? walk(full) : [full]
  })
}
const apiFiles = walk(ROOT).filter((f) => /\.tsx?$/.test(f)).map((f) => norm(path.relative(ROOT, f)))
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8')

// Editorial CMS routes are gated by the editorial helpers (src/lib/content/auth.ts): editorialRoles
// holders, or ADMIN — and ADMIN in a session is DB-verified platform authority (session normalization).
const EDITORIAL = (f: string) => f.startsWith('admin/content/')

const ADMIN_ROUTES = apiFiles.filter((f) => f.startsWith('admin/') && !EDITORIAL(f))
const OTHER_PLATFORM_WIDE = [
  'dashboard/cfo.ts',
  'dashboard/ceo.ts',
  'credits/admin/adjust.ts',
  'credits/admin/analytics.ts',
  'credits/admin/feature-costs.ts',
  'credits/admin/ledger.ts',
  'credits/admin/policies.ts',
  'credits/admin/wallets.ts',
]

describe('R2 route coverage — platform-wide routes require requirePlatformAdmin', () => {
  it('discovers the expected admin API surface (guards against the glob silently matching nothing)', () => {
    expect(ADMIN_ROUTES.length).toBeGreaterThanOrEqual(80)
  })

  it.each(ADMIN_ROUTES)('%s is wrapped by requirePlatformAdmin', (f) => {
    const s = read(f)
    expect(s).toMatch(/import \{ requirePlatformAdmin \} from '@\/lib\/middleware\/platform-admin\.middleware'/)
    expect(s).toMatch(/^export default requirePlatformAdmin\(/m)
    // exactly one default export, and it is the wrapped one
    expect((s.match(/^export default /gm) || []).length).toBe(1)
  })

  it.each(OTHER_PLATFORM_WIDE)('%s is wrapped by requirePlatformAdmin', (f) => {
    expect(apiFiles).toContain(f)
    const s = read(f)
    expect(s).toMatch(/^export default requirePlatformAdmin\(/m)
  })

  it('the CFO and CEO dashboards no longer depend on a generic role list or tenant plan entitlement', () => {
    for (const f of ['dashboard/cfo.ts', 'dashboard/ceo.ts']) {
      const s = read(f)
      expect(s).not.toMatch(/import\s*\{[^}]*requiresFeature[^}]*\}/)
      expect(s).not.toMatch(/requiresFeature\(/)
      expect(s).not.toMatch(/\['(CFO|CEO)'?,?\s*'ADMIN'/)
      expect(s).not.toMatch(/includes\('ADMIN'\)/)
    }
  })

  it('no platform-wide admin route lets a tenant OWNER (or any tenant role) through an inner gate', () => {
    const offenders = ADMIN_ROUTES.filter((f) => /includes\('OWNER'\)|'OWNER'\s*[,\]]/.test(read(f)))
    expect(offenders).toEqual([])
  })

  it('the three admin queue routes (previously unauthenticated) are wrapped', () => {
    for (const f of ['admin/queue/dlq.ts', 'admin/queue/health.ts', 'admin/queue/metrics.ts']) {
      expect(read(f)).toMatch(/^export default requirePlatformAdmin\(/m)
    }
  })
})

describe('R2 — User.isPlatformAdmin can never be written from a tenant-reachable API', () => {
  const MENTIONS = apiFiles.filter((f) => /isPlatformAdmin/.test(read(f)))

  it('only an explicit allow-list of API files mention the flag at all', () => {
    expect(MENTIONS.sort()).toEqual(
      [
        'admin/affiliates/[id]/suspend.ts', // isPlatformAdminRecord(user) — read
        'admin/affiliates/approve.ts', // isPlatformAdminRecord(user) — read
        'admin/affiliates/index.ts', // isPlatformAdminRecord(user) — read
        'admin/affiliates/payout/[id].ts', // isPlatformAdminRecord(user) — read
        'admin/founder-codes/[id].ts', // isPlatformAdminRecord(user) — read
        'admin/founder-codes/index.ts', // isPlatformAdminRecord(user) — read
        'admin/founder-partners/[id]/approve.ts', // isPlatformAdminRecord(user) — read
        'admin/founder-partners/[id]/reactivate.ts', // isPlatformAdminRecord(user) — read
        'admin/founder-partners/[id]/suspend.ts', // isPlatformAdminRecord(user) — read
        'admin/founder-partners/payouts/[id].ts', // isPlatformAdminRecord(user) — read
        'admin/founder-partners/payouts/index.ts', // isPlatformAdminRecord(user) — read
        'auth/[...nextauth].ts', // session normalization (read-only DB check)
        'founder-partners/[id].ts', // isPlatformAdminRecord(user) — read
        'founder-partners/index.ts', // isPlatformAdminRecord(user) — read
        'staff/[id].ts', // select: { isPlatformAdmin: true } + verifyPlatformAdmin — read
      ].sort()
    )
  })

  it('no prisma write anywhere under src/ sets isPlatformAdmin', () => {
    const SRC = path.join(process.cwd(), 'src')
    const files = walk(SRC).filter((f) => /\.tsx?$/.test(f))
    const writers = files.filter((f) => {
      const s = fs.readFileSync(f, 'utf8')
      return /isPlatformAdmin\s*:\s*(?!true\b[^,}]*\}\s*,?\s*\n?\s*\}?\)?)/.test(s) && /data\s*:\s*\{[^}]*isPlatformAdmin/s.test(s)
    })
    expect(writers.map((f) => norm(path.relative(SRC, f)))).toEqual([])
  })

  it('the staff endpoints build their write payloads from an explicit field list', () => {
    for (const f of ['staff/index.ts', 'staff/[id].ts']) {
      const s = read(f)
      expect(s).not.toMatch(/\.\.\.req\.body/)
      expect(s).not.toMatch(/data:\s*req\.body/)
      expect(s).not.toMatch(/data:\s*\{\s*\.\.\.(body|payload|input)/)
    }
  })
})

describe('R2 — tenant routes keep deriving scope from trusted server-side context', () => {
  it('the business-context resolver never reads a business id from the request', () => {
    const s = fs.readFileSync(path.join(process.cwd(), 'src/lib/api/business-context.ts'), 'utf8')
    expect(s).not.toMatch(/req\.(query|body|headers)/)
  })
})
