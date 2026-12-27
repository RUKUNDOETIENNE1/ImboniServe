/**
 * R2 — identity normalization, legacy-wrapper hardening, entitlement boundary
 * and cross-tenant isolation.
 *
 * C. The real NextAuth session callback: "ADMIN in a session" means a
 *    DB-verified platform administrator and nothing else.
 * D. The legacy requireRole(['ADMIN']) wrapper (including verifyInDb) can no
 *    longer be satisfied by a tenant account holding the ADMIN role value.
 * E. The ADMIN role value confers no commercial entitlement or subscription
 *    exemption; ordinary tenant entitlements are unchanged.
 * F. Cross-tenant isolation through the REAL session callback + REAL route
 *    chain: business A's tenant ADMIN cannot read business B or platform data;
 *    a verified platform administrator keeps the legitimate cross-business
 *    capability.
 */

import { getServerSession } from 'next-auth/next'

// next-auth's own entry point re-exports from next-auth/next (default = NextAuth handler factory), so the
// mock must keep a callable default for the real nextauth module to load.
jest.mock('next-auth/next', () => ({ __esModule: true, default: jest.fn(() => jest.fn()), getServerSession: jest.fn() }))
jest.mock('@next-auth/prisma-adapter', () => ({ PrismaAdapter: jest.fn(() => ({})) }))
jest.mock('@/lib/services/auth-otp.service', () => ({ AuthOTPService: {} }))
jest.mock('@/lib/services/security-event.service', () => ({ SecurityEventService: { log: jest.fn() } }))
jest.mock('@/lib/utils/auth-debug', () => ({ logAuthDebug: jest.fn(), redactedEmail: (e: string) => e }))
jest.mock('@/lib/services/admin.service', () => ({ AdminService: { getUsers: jest.fn(async () => ({ users: [], total: 0 })) } }))
jest.mock('@/lib/prisma', () => ({
  prisma: {
    user: { findUnique: jest.fn() },
    userStaffRole: { findMany: jest.fn() },
    business: { findUnique: jest.fn() },
    businessInsightReport: { findMany: jest.fn() },
  },
}))

const { prisma } = require('@/lib/prisma')
const { authOptions } = require('@/pages/api/auth/[...nextauth]')
const mockedSession = getServerSession as jest.Mock

const dbUser = (over: any = {}) => ({ id: 'u-1', email: 'u-1@example.rw', isActive: true, isPlatformAdmin: false, ...over })
const baseToken = (over: any = {}) => ({ sub: 'u-1', roles: ['OWNER'], role: 'OWNER', businessId: 'biz-A', editorialRoles: [], ...over })
const runSessionCallback = (token: any) =>
  authOptions.callbacks.session({ session: { user: { name: 'n', email: 'u-1@example.rw' } }, token })

beforeEach(() => {
  jest.clearAllMocks()
  prisma.user.findUnique.mockReset()
  prisma.userStaffRole.findMany.mockResolvedValue([])
})

describe('C. NextAuth session callback — platform-authority normalization', () => {
  it('strips ADMIN from a tenant account that is not a platform administrator', async () => {
    prisma.user.findUnique.mockResolvedValue(dbUser())
    const s = await runSessionCallback(baseToken({ roles: ['ADMIN'], role: 'ADMIN' }))
    expect(s.user.roles).toEqual([])
    expect(s.user.role).toBeUndefined()
    expect(s.user.isPlatformAdmin).toBe(false)
  })

  it('strips only ADMIN and keeps the genuine tenant roles', async () => {
    prisma.user.findUnique.mockResolvedValue(dbUser())
    const s = await runSessionCallback(baseToken({ roles: ['ADMIN', 'MANAGER'], role: 'ADMIN' }))
    expect(s.user.roles).toEqual(['MANAGER'])
    expect(s.user.role).toBe('MANAGER')
    expect(s.user.isPlatformAdmin).toBe(false)
  })

  it('keeps ADMIN for a DB-verified, active platform administrator', async () => {
    prisma.user.findUnique.mockResolvedValue(dbUser({ isPlatformAdmin: true }))
    const s = await runSessionCallback(baseToken({ roles: ['ADMIN'], role: 'ADMIN', businessId: null }))
    expect(s.user.roles).toEqual(['ADMIN'])
    expect(s.user.role).toBe('ADMIN')
    expect(s.user.isPlatformAdmin).toBe(true)
  })

  it('strips ADMIN when the platform administrator is inactive', async () => {
    prisma.user.findUnique.mockResolvedValue(dbUser({ isPlatformAdmin: true, isActive: false }))
    const s = await runSessionCallback(baseToken({ roles: ['ADMIN'], role: 'ADMIN' }))
    expect(s.user.roles).toEqual([])
    expect(s.user.isPlatformAdmin).toBe(false)
  })

  it('strips ADMIN when the account no longer exists', async () => {
    prisma.user.findUnique.mockResolvedValue(null)
    const s = await runSessionCallback(baseToken({ roles: ['ADMIN'], role: 'ADMIN' }))
    expect(s.user.roles).toEqual([])
  })

  it('fails closed: a database error removes ADMIN rather than trusting the token', async () => {
    prisma.user.findUnique.mockRejectedValue(new Error('db down'))
    const s = await runSessionCallback(baseToken({ roles: ['ADMIN'], role: 'ADMIN' }))
    expect(s.user.roles).toEqual([])
    expect(s.user.isPlatformAdmin).toBe(false)
  })

  it('does not touch the database for tokens that do not claim ADMIN (no per-request cost for tenants)', async () => {
    const s = await runSessionCallback(baseToken({ roles: ['OWNER', 'MANAGER'] }))
    expect(prisma.user.findUnique).not.toHaveBeenCalled()
    expect(s.user.roles).toEqual(['OWNER', 'MANAGER'])
    expect(s.user.role).toBe('OWNER')
    expect(s.user.isPlatformAdmin).toBe(false)
  })

  it('a token cannot gain platform authority by omitting roles', async () => {
    const s = await runSessionCallback(baseToken({ roles: undefined, role: 'ADMIN' }))
    expect(s.user.roles).toEqual([])
    expect(s.user.isPlatformAdmin).toBe(false)
  })
})

describe('D. legacy requireRole wrapper', () => {
  const { requireRole } = require('@/lib/middleware/auth.middleware')
  const res = () => {
    const out: any = { status: 0, body: undefined }
    const r: any = { status: jest.fn((c: number) => ((out.status = c), r)), json: jest.fn((b: any) => ((out.body = b), r)) }
    return { r, out }
  }

  it('requireRole([ADMIN], verifyInDb=true): DB roles holding ADMIN do NOT admit a non-platform account', async () => {
    mockedSession.mockResolvedValue({ user: { id: 'u-1', roles: ['ADMIN'] } })
    prisma.user.findUnique
      .mockResolvedValueOnce({ roles: ['ADMIN'], isActive: true }) // verifyInDb role refresh
      .mockResolvedValueOnce(dbUser()) // platform verification
    const handler = jest.fn()
    const { r, out } = res()
    await requireRole(['ADMIN'], true)(handler)({ method: 'GET' }, r)
    expect(out.status).toBe(403)
    expect(handler).not.toHaveBeenCalled()
  })

  it('requireRole([ADMIN]) admits a verified platform administrator', async () => {
    mockedSession.mockResolvedValue({ user: { id: 'u-1', roles: ['ADMIN'] } })
    prisma.user.findUnique.mockResolvedValue(dbUser({ isPlatformAdmin: true }))
    const handler = jest.fn((_q: any, rr: any) => rr.status(200).json({}))
    const { r, out } = res()
    const req: any = { method: 'GET' }
    await requireRole(['ADMIN'])(handler)(req, r)
    expect(out.status).toBe(200)
    expect(req.userRoles).toContain('ADMIN')
  })

  it('requireRole([OWNER]) is unaffected for tenant owners', async () => {
    mockedSession.mockResolvedValue({ user: { id: 'u-1', roles: ['OWNER'] } })
    const handler = jest.fn((_q: any, rr: any) => rr.status(200).json({}))
    const { r, out } = res()
    await requireRole(['OWNER'])(handler)({ method: 'GET' }, r)
    expect(out.status).toBe(200)
    expect(prisma.user.findUnique).not.toHaveBeenCalled()
  })

  it('a tenant OWNER+ADMIN passes an OWNER gate but never satisfies an ADMIN gate', async () => {
    mockedSession.mockResolvedValue({ user: { id: 'u-1', roles: ['OWNER', 'ADMIN'] } })
    prisma.user.findUnique.mockResolvedValue(dbUser())
    const h1 = jest.fn((_q: any, rr: any) => rr.status(200).json({}))
    const a = res()
    const req: any = {}
    await requireRole(['OWNER'])(h1)(req, a.r)
    expect(a.out.status).toBe(200)
    expect(req.userRoles).toEqual(['OWNER']) // ADMIN is removed from the roles handed downstream
    const h2 = jest.fn()
    const b = res()
    await requireRole(['ADMIN'])(h2)({}, b.r)
    expect(b.out.status).toBe(403)
    expect(h2).not.toHaveBeenCalled()
  })
})

describe('E. entitlement and subscription boundary', () => {
  const policy = require('@/lib/commercial/commercial-policy')
  const ctx = (over: any = {}) =>
    policy.createCommercialContext({
      planCode: 'STARTER',
      subscriptionStatus: 'NONE',
      trialEndDate: null,
      subscriptionStartDate: null,
      subscriptionEndDate: null,
      entitlementGrants: [],
      isAdmin: false,
      ...over,
    })

  it('a tenant flagged isAdmin receives NO effective plan from the ADMIN role value', () => {
    expect(policy.getEffectivePlanCode(ctx({ isAdmin: true }))).toBeNull()
  })

  it('isAdmin is not treated as an active subscription', () => {
    expect(policy.isSubscriptionActive(ctx({ isAdmin: true }))).toBe(false)
  })

  it('isAdmin cannot unlock a feature the tenant plan does not include', () => {
    const r = policy.checkFeatureAccess(ctx({ isAdmin: true, planCode: 'STARTER' }), 'hasStaffManagement')
    expect(r.allowed).toBe(false)
  })

  it('isAdmin does not elevate an ACTIVE STARTER subscription to ENTERPRISE', () => {
    const c = ctx({
      isAdmin: true,
      planCode: 'STARTER',
      subscriptionStatus: 'ACTIVE',
      subscriptionStartDate: new Date(Date.now() - 86_400_000),
      subscriptionEndDate: new Date(Date.now() + 86_400_000),
    })
    expect(policy.getEffectivePlanCode(c)).toBe('STARTER')
  })

  it('ordinary tenant entitlements are unchanged: trial => PROFESSIONAL, ACTIVE => own plan', () => {
    const trial = ctx({ trialEndDate: new Date(Date.now() + 86_400_000) })
    expect(policy.getEffectivePlanCode(trial)).toBe('PROFESSIONAL')
    expect(policy.checkFeatureAccess(trial, 'hasStaffManagement').allowed).toBe(true)
    const active = ctx({ planCode: 'BUSINESS', subscriptionStatus: 'ACTIVE', subscriptionStartDate: new Date(Date.now() - 86_400_000), subscriptionEndDate: new Date(Date.now() + 86_400_000) })
    expect(policy.getEffectivePlanCode(active)).toBe('BUSINESS')
    expect(policy.isSubscriptionActive(active)).toBe(true)
    expect(policy.isSubscriptionActive(ctx())).toBe(false)
  })

  describe('withSubscriptionCheck', () => {
    const { withSubscriptionCheck } = require('@/lib/middleware/withSubscriptionCheck')
    const expiredBusiness = {
      trialEndDate: null,
      subscriptions: [{ endDate: new Date('2020-01-01'), status: 'ACTIVE' }],
    }
    const run = async (user: any) => {
      mockedSession.mockResolvedValue({ user })
      prisma.business.findUnique.mockResolvedValue(expiredBusiness)
      const handler = jest.fn((_q: any, rr: any) => rr.status(200).json({}))
      const out: any = { status: 0 }
      const rr: any = { status: jest.fn((c: number) => ((out.status = c), rr)), json: jest.fn(() => rr) }
      await withSubscriptionCheck(handler)({ method: 'GET' }, rr)
      return { out, handler }
    }

    it('the ADMIN role value no longer bypasses an expired subscription', async () => {
      const { out, handler } = await run({ id: 'u-1', roles: ['ADMIN'], businessId: 'biz-A', isPlatformAdmin: false })
      expect(out.status).toBe(402)
      expect(handler).not.toHaveBeenCalled()
    })

    it('a verified platform administrator session remains exempt (internal tooling)', async () => {
      const { out, handler } = await run({ id: 'u-1', roles: ['ADMIN'], businessId: 'biz-A', isPlatformAdmin: true })
      expect(out.status).toBe(200)
      expect(handler).toHaveBeenCalled()
    })

    it('ordinary owners with an expired subscription are still blocked (unchanged)', async () => {
      const { out } = await run({ id: 'u-2', roles: ['OWNER'], businessId: 'biz-A' })
      expect(out.status).toBe(402)
    })
  })
})

describe('F. cross-tenant isolation through the real session callback and route chain', () => {
  // GET /api/insights/history — a tenant-scoped route whose legacy ADMIN branch let a caller
  // choose any business via ?businessId=.
  const handler = () => require('@/pages/api/insights/history').default
  const reportsFor: Record<string, any[]> = { 'biz-A': [{ id: 'a1', businessId: 'biz-A' }], 'biz-B': [{ id: 'b1', businessId: 'biz-B' }] }

  const callAs = async (token: any, db: any, query: any) => {
    prisma.user.findUnique.mockResolvedValue(db)
    prisma.businessInsightReport.findMany.mockImplementation(async ({ where }: any) => reportsFor[where.businessId] ?? [])
    // The real session callback runs; getServerSession returns its output.
    mockedSession.mockImplementation(async () => runSessionCallback(token))
    const req: any = { method: 'GET', query, body: {}, headers: {}, socket: {}, url: '/api/insights/history' }
    const out: any = { status: 0, body: undefined }
    const res: any = {
      status: jest.fn((c: number) => ((out.status = c), res)),
      json: jest.fn((b: any) => ((out.body = b), res)),
      setHeader: jest.fn(),
      end: jest.fn(),
    }
    await handler()(req, res)
    return out
  }

  it('business A owner reads A (baseline) and cannot read B via businessId', async () => {
    const own = await callAs(baseToken({ roles: ['OWNER'] }), dbUser(), {})
    expect(own.status).toBe(200)
    expect(own.body).toEqual(reportsFor['biz-A'])
    prisma.businessInsightReport.findMany.mockClear()
    const cross = await callAs(baseToken({ roles: ['OWNER'] }), dbUser(), { businessId: 'biz-B' })
    expect(cross.status).toBe(403)
    expect(prisma.businessInsightReport.findMany).not.toHaveBeenCalled()
  })

  it('business A owner who ALSO holds the legacy ADMIN role value (flag false) cannot read B', async () => {
    const cross = await callAs(baseToken({ roles: ['OWNER', 'ADMIN'] }), dbUser({ isPlatformAdmin: false }), { businessId: 'biz-B' })
    expect(cross.status).toBe(403)
    expect(prisma.businessInsightReport.findMany).not.toHaveBeenCalled()
  })

  it('...and a businessId query parameter cannot redirect the data scope even when it names A', async () => {
    const r = await callAs(baseToken({ roles: ['OWNER', 'ADMIN'] }), dbUser({ isPlatformAdmin: false }), { businessId: 'biz-A' })
    expect(r.status).toBe(200)
    const where = prisma.businessInsightReport.findMany.mock.calls[0][0].where
    expect(where.businessId).toBe('biz-A')
  })

  it('a tenant ADMIN cannot reach platform-wide data through the same session chain', async () => {
    const platformRoute = require('@/pages/api/admin/users').default
    const { AdminService } = require('@/lib/services/admin.service')
    prisma.user.findUnique.mockResolvedValue(dbUser({ isPlatformAdmin: false }))
    mockedSession.mockImplementation(async () => runSessionCallback(baseToken({ roles: ['ADMIN'], role: 'ADMIN' })))
    const out: any = { status: 0 }
    const res: any = { status: jest.fn((c: number) => ((out.status = c), res)), json: jest.fn(() => res) }
    await platformRoute({ method: 'GET', query: { businessId: 'biz-B' }, headers: {}, url: '/api/admin/users' }, res)
    expect(out.status).toBe(403)
    expect(AdminService.getUsers).not.toHaveBeenCalled()
  })

  it('a verified platform administrator keeps the legitimate cross-business read', async () => {
    // A platform administrator that also belongs to a business (e.g. the founder account).
    const r = await callAs(
      baseToken({ roles: ['OWNER', 'ADMIN'], role: 'OWNER', businessId: 'biz-A' }),
      dbUser({ isPlatformAdmin: true }),
      { businessId: 'biz-B' }
    )
    expect(r.status).toBe(200)
    expect(r.body).toEqual(reportsFor['biz-B'])
    expect(prisma.businessInsightReport.findMany.mock.calls[0][0].where.businessId).toBe('biz-B')
  })
})
