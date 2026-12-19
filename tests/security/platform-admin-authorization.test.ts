/**
 * R2 — Explicit platform-administrator authorization.
 *
 * Part A exercises the canonical requirePlatformAdmin wrapper with the full
 * principal matrix. Part B runs the REAL default exports of representative
 * platform-wide routes (including routes that previously admitted any tenant
 * OWNER, and the CFO dashboard) through the same matrix, proving the wrapper is
 * what guards them and that no service is reached for a denied principal.
 *
 * Only the session, Prisma, the security-event logger and the services behind
 * each route are mocked — the authorization code itself is real.
 */

import { getServerSession } from 'next-auth/next'

jest.mock('next-auth/next', () => ({ getServerSession: jest.fn() }))
jest.mock('@/pages/api/auth/[...nextauth]', () => ({ authOptions: {} }))
jest.mock('@/lib/services/security-event.service', () => ({ SecurityEventService: { log: jest.fn() } }))
jest.mock('@/lib/prisma', () => ({ prisma: { user: { findUnique: jest.fn() } } }))

jest.mock('@/lib/die/queue/queues', () => ({
  checkQueueHealth: jest.fn(async () => ({ status: 'ok' })),
  getFailedJobs: jest.fn(async () => []),
  getQueueMetrics: jest.fn(async () => ({})),
}))
jest.mock('@/lib/services/marketer-payout.service', () => ({
  MarketerPayoutService: {
    getPendingPayouts: jest.fn(async () => [{ id: 'p1' }]),
    approvePayout: jest.fn(async () => ({ id: 'p1' })),
    rejectPayout: jest.fn(async () => ({ id: 'p1' })),
  },
}))
jest.mock('@/lib/services/revenue-alert.service', () => ({
  RevenueAlertService: { getAlerts: jest.fn(async () => []) },
}))
jest.mock('@/lib/services/admin.service', () => ({
  AdminService: { getUsers: jest.fn(async () => ({ users: [], total: 0 })) },
}))
jest.mock('@/lib/logger', () => ({
  logger: { info: jest.fn(), error: jest.fn(), warn: jest.fn(), child: jest.fn(() => ({ info: jest.fn(), error: jest.fn() })) },
}))
const mockFinancial = jest.fn(async () => ({ mrr: 1 }))
jest.mock('@/lib/services/intelligence/financial-health.service', () => ({ FinancialHealthService: { getMetrics: (...a: any[]) => mockFinancial(...a) } }))
jest.mock('@/lib/services/intelligence/revenue-intelligence.service', () => ({ RevenueIntelligenceService: { getIntelligence: jest.fn(async () => ({})) } }))
jest.mock('@/lib/services/intelligence/subscription-intelligence.service', () => ({ SubscriptionIntelligenceService: { getIntelligence: jest.fn(async () => ({})) } }))
jest.mock('@/lib/services/intelligence/financial-operations.service', () => ({ FinancialOperationsService: { getIntelligence: jest.fn(async () => ({})) } }))
jest.mock('@/lib/services/intelligence/financial-priorities.service', () => ({ FinancialPrioritiesService: { getTopPriorities: jest.fn(async () => []) } }))
jest.mock('@/lib/services/intelligence/executive-summary.service', () => ({ ExecutiveSummaryService: { getFinancialSummary: jest.fn(async () => ({})) } }))
jest.mock('@/lib/services/intelligence/cfo-insight-engine.service', () => ({ CfoInsightEngineService: { generateInsights: jest.fn(async () => []) } }))
jest.mock('@/lib/services/intelligence/cfo-signal-correlation.service', () => ({ CfoSignalCorrelationService: { detectCorrelations: jest.fn(async () => []) } }))
jest.mock('@/lib/services/intelligence/cfo-narrative.service', () => ({ CfoNarrativeService: { generateNarratives: jest.fn(async () => []) } }))
jest.mock('@/lib/services/cache.service', () => ({
  CacheService: { getOrCompute: jest.fn(async (_k: string, fn: () => any) => fn()) },
  CacheKeys: new Proxy({}, { get: () => () => 'k' }),
  CacheTTL: new Proxy({}, { get: () => 1 }),
}))

const { prisma } = require('@/lib/prisma')
const { requirePlatformAdmin } = require('@/lib/middleware/platform-admin.middleware')
const mockedSession = getServerSession as jest.Mock

type Principal = {
  label: string
  session: any
  db: any
  expect: 401 | 403 | 200
}

const biz = (id: string) => id
const tenantSession = (roles: string[], businessId = biz('biz-A'), id = 'u-1') => ({
  user: { id, email: `${id}@example.rw`, businessId, roles },
})
const dbUser = (over: any = {}) => ({ id: 'u-1', email: 'u-1@example.rw', isActive: true, isPlatformAdmin: false, ...over })

const PRINCIPALS: Principal[] = [
  { label: 'unauthenticated', session: null, db: null, expect: 401 },
  { label: 'session without a user id', session: { user: { email: 'x@y.z', roles: ['ADMIN'] } }, db: null, expect: 401 },
  { label: 'tenant OWNER', session: tenantSession(['OWNER']), db: dbUser(), expect: 403 },
  { label: 'tenant MANAGER', session: tenantSession(['MANAGER']), db: dbUser(), expect: 403 },
  { label: 'ordinary tenant staff (WAITER)', session: tenantSession(['WAITER']), db: dbUser(), expect: 403 },
  { label: 'tenant ADMIN (legacy role value, flag false)', session: tenantSession(['ADMIN']), db: dbUser(), expect: 403 },
  { label: 'tenant OWNER+ADMIN (flag false)', session: tenantSession(['OWNER', 'ADMIN']), db: dbUser(), expect: 403 },
  { label: 'tenant ADMIN with manipulated session businessId', session: tenantSession(['ADMIN'], 'biz-B'), db: dbUser(), expect: 403 },
  { label: 'user deleted after login (no DB row)', session: tenantSession(['ADMIN']), db: null, expect: 403 },
  { label: 'inactive platform administrator', session: tenantSession(['ADMIN'], 'x'), db: dbUser({ isPlatformAdmin: true, isActive: false }), expect: 403 },
  { label: 'flag is a truthy non-boolean ("true")', session: tenantSession(['ADMIN']), db: dbUser({ isPlatformAdmin: 'true' }), expect: 403 },
  { label: 'flag is 1', session: tenantSession(['ADMIN']), db: dbUser({ isPlatformAdmin: 1 }), expect: 403 },
  { label: 'explicit platform administrator', session: tenantSession(['ADMIN'], 'x'), db: dbUser({ isPlatformAdmin: true }), expect: 200 },
  { label: 'explicit platform administrator whose session lacks ADMIN (DB is authoritative)', session: tenantSession([]), db: dbUser({ isPlatformAdmin: true }), expect: 200 },
]

function makeReqRes(over: any = {}) {
  const req: any = {
    method: 'GET',
    query: {},
    body: {},
    headers: {},
    socket: { remoteAddress: '127.0.0.1' },
    url: '/api/admin/x',
    ...over,
  }
  const out = { status: 0, body: undefined as any }
  const res: any = {
    status: jest.fn((c: number) => ((out.status = c), res)),
    json: jest.fn((b: any) => ((out.body = b), res)),
    setHeader: jest.fn(),
    end: jest.fn(),
  }
  return { req, res, out }
}

beforeEach(() => {
  jest.clearAllMocks()
  prisma.user.findUnique.mockReset()
})

function arrange(p: Principal) {
  mockedSession.mockResolvedValue(p.session)
  prisma.user.findUnique.mockResolvedValue(p.db)
}

describe('A. requirePlatformAdmin — principal matrix', () => {
  it.each(PRINCIPALS)('$label -> $expect', async (p) => {
    arrange(p)
    const handler = jest.fn(async (_req: any, res: any) => res.status(200).json({ ok: true }))
    const { req, res, out } = makeReqRes()
    await requirePlatformAdmin(handler)(req, res)
    expect(out.status).toBe(p.expect)
    if (p.expect === 200) {
      expect(handler).toHaveBeenCalledTimes(1)
      expect(req.platformAdmin).toEqual({ userId: 'u-1', email: 'u-1@example.rw' })
    } else {
      expect(handler).not.toHaveBeenCalled()
      expect(req.platformAdmin).toBeUndefined()
    }
  })

  it('looks the account up by the SESSION user id, never by a request value', async () => {
    arrange({ label: '', session: tenantSession(['ADMIN']), db: dbUser(), expect: 403 })
    const { req, res } = makeReqRes({
      query: { userId: 'victim', businessId: 'biz-B', id: 'victim' },
      body: { userId: 'victim', isPlatformAdmin: true, roles: ['ADMIN'] },
      headers: { 'x-user-id': 'victim', 'x-platform-admin': 'true' },
    })
    await requirePlatformAdmin(jest.fn())(req, res)
    expect(prisma.user.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'u-1' } }))
  })

  it('a tenant ADMIN sending a foreign businessId (query, body, header) is still denied', async () => {
    arrange({ label: '', session: tenantSession(['ADMIN']), db: dbUser(), expect: 403 })
    const handler = jest.fn()
    const { req, res, out } = makeReqRes({
      query: { businessId: 'biz-B' },
      body: { businessId: 'biz-B' },
      headers: { 'x-business-id': 'biz-B' },
    })
    await requirePlatformAdmin(handler)(req, res)
    expect(out.status).toBe(403)
    expect(handler).not.toHaveBeenCalled()
  })

  it('revocation is immediate: the same session loses access as soon as the flag is cleared', async () => {
    const handler = jest.fn(async (_r: any, res: any) => res.status(200).json({}))
    mockedSession.mockResolvedValue(tenantSession(['ADMIN']))
    prisma.user.findUnique.mockResolvedValueOnce(dbUser({ isPlatformAdmin: true }))
    const first = makeReqRes()
    await requirePlatformAdmin(handler)(first.req, first.res)
    expect(first.out.status).toBe(200)
    prisma.user.findUnique.mockResolvedValueOnce(dbUser({ isPlatformAdmin: false }))
    const second = makeReqRes()
    await requirePlatformAdmin(handler)(second.req, second.res)
    expect(second.out.status).toBe(403)
    expect(handler).toHaveBeenCalledTimes(1)
  })

  it('fails closed (500, handler not invoked) when the identity check errors', async () => {
    mockedSession.mockResolvedValue(tenantSession(['ADMIN']))
    prisma.user.findUnique.mockRejectedValue(new Error('db down'))
    const handler = jest.fn()
    const { req, res, out } = makeReqRes()
    const spy = jest.spyOn(console, 'error').mockImplementation(() => {})
    await requirePlatformAdmin(handler)(req, res)
    spy.mockRestore()
    expect(out.status).toBe(500)
    expect(handler).not.toHaveBeenCalled()
  })

  it('fails closed (500, handler not invoked) when the session cannot be resolved', async () => {
    mockedSession.mockRejectedValue(new Error('jwt error'))
    const handler = jest.fn()
    const { req, res, out } = makeReqRes()
    const spy = jest.spyOn(console, 'error').mockImplementation(() => {})
    await requirePlatformAdmin(handler)(req, res)
    spy.mockRestore()
    expect(out.status).toBe(500)
    expect(handler).not.toHaveBeenCalled()
  })

  it('records a PERMISSION_DENIED security event for an authenticated non-platform caller', async () => {
    const { SecurityEventService } = require('@/lib/services/security-event.service')
    arrange({ label: '', session: tenantSession(['ADMIN']), db: dbUser(), expect: 403 })
    const { req, res } = makeReqRes()
    await requirePlatformAdmin(jest.fn())(req, res)
    expect(SecurityEventService.log).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'u-1', eventType: 'PERMISSION_DENIED', metadata: expect.objectContaining({ reason: 'platform_admin_required' }) })
    )
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// B. Real route exports
// ─────────────────────────────────────────────────────────────────────────────

type RouteCase = {
  name: string
  load: () => any
  method: string
  query?: any
  body?: any
  service: () => jest.Mock
}

const ROUTES: RouteCase[] = [
  {
    name: 'GET /api/dashboard/cfo (platform-wide financials)',
    load: () => require('@/pages/api/dashboard/cfo').default,
    method: 'GET',
    service: () => mockFinancial,
  },
  {
    name: 'GET /api/admin/payout/queue (previously admitted any tenant OWNER)',
    load: () => require('@/pages/api/admin/payout/queue').default,
    method: 'GET',
    service: () => require('@/lib/services/marketer-payout.service').MarketerPayoutService.getPendingPayouts,
  },
  {
    name: 'POST /api/admin/payout/[id]/approve (previously admitted any tenant OWNER)',
    load: () => require('@/pages/api/admin/payout/[id]/approve').default,
    method: 'POST',
    query: { id: 'p1' },
    service: () => require('@/lib/services/marketer-payout.service').MarketerPayoutService.approvePayout,
  },
  {
    name: 'GET /api/admin/revenue/alerts (previously admitted any tenant OWNER)',
    load: () => require('@/pages/api/admin/revenue/alerts').default,
    method: 'GET',
    service: () => require('@/lib/services/revenue-alert.service').RevenueAlertService.getAlerts,
  },
  {
    name: 'GET /api/admin/users (platform user directory)',
    load: () => require('@/pages/api/admin/users').default,
    method: 'GET',
    service: () => require('@/lib/services/admin.service').AdminService.getUsers,
  },
  {
    name: 'GET /api/admin/queue/health (previously unauthenticated)',
    load: () => require('@/pages/api/admin/queue/health').default,
    method: 'GET',
    service: () => require('@/lib/die/queue/queues').checkQueueHealth,
  },
  {
    name: 'GET /api/admin/queue/dlq (previously unauthenticated)',
    load: () => require('@/pages/api/admin/queue/dlq').default,
    method: 'GET',
    service: () => require('@/lib/die/queue/queues').getFailedJobs,
  },
]

describe('B. real platform-wide routes — principal matrix', () => {
  describe.each(ROUTES)('$name', (route) => {
    it.each(PRINCIPALS.filter((p) => p.expect !== 200))('denies $label ($expect) and never reaches the service', async (p) => {
      arrange(p)
      const { req, res, out } = makeReqRes({ method: route.method, query: route.query ?? {}, body: route.body ?? {} })
      await route.load()(req, res)
      expect(out.status).toBe(p.expect)
      expect(route.service()).not.toHaveBeenCalled()
    })

    it('denies a tenant ADMIN who also supplies a foreign businessId', async () => {
      arrange(PRINCIPALS.find((p) => p.label.startsWith('tenant ADMIN (legacy'))!)
      const { req, res, out } = makeReqRes({
        method: route.method,
        query: { ...(route.query ?? {}), businessId: 'biz-B' },
        body: { businessId: 'biz-B' },
      })
      await route.load()(req, res)
      expect(out.status).toBe(403)
      expect(route.service()).not.toHaveBeenCalled()
    })

    it('authorizes an explicit platform administrator', async () => {
      // A platform admin account holds both the explicit flag and the ADMIN role value
      // (legacy inner checks on some routes are AND-ed with the canonical gate).
      arrange({ label: '', session: tenantSession(['ADMIN'], 'x'), db: dbUser({ isPlatformAdmin: true }), expect: 200 })
      const { req, res, out } = makeReqRes({ method: route.method, query: route.query ?? {}, body: route.body ?? {} })
      await route.load()(req, res)
      expect(out.status).toBe(200)
      expect(route.service()).toHaveBeenCalled()
    })
  })
})
