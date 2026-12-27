/**
 * Remediation 3 — Fail-closed subscription and entitlement enforcement
 *
 * Exercises the REAL entitlement evaluator (getEffectivePlanCode /
 * checkFeatureAccess / isSubscriptionActive), the REAL requiresFeature and
 * requiresActiveSubscription middleware, and the REAL EntitlementGrantService.
 * Only session, Prisma, authOptions, and the security-event sink are mocked.
 *
 * Approved product decisions under test:
 *   E1  missing subscription records never grant paid access ('NONE', not 'ACTIVE')
 *   E2  GRACE_PERIOD fails closed pending an owner-approved duration;
 *       PAST_DUE is not ACTIVE; expired grace/subscriptions deny
 *   E3  no JWT-only ENTERPRISE bypass — admin identity confers no entitlement
 *   E4  explicit auditable TRIAL / COMPLIMENTARY grants created and revoked
 *       only by a DB-verified platform ADMIN
 *   E5  no automatic grants for existing businesses
 */

import { getServerSession } from 'next-auth/next'

jest.mock('next-auth/next', () => ({ getServerSession: jest.fn() }))
jest.mock('@/pages/api/auth/[...nextauth]', () => ({ authOptions: {} }))
jest.mock('@/lib/services/security-event.service', () => ({
  SecurityEventService: { log: jest.fn() },
}))
jest.mock('@/lib/prisma', () => ({
  prisma: {
    business: { findUnique: jest.fn() },
    user: { findUnique: jest.fn() },
    plan: { findUnique: jest.fn() },
    entitlementGrant: {
      create: jest.fn(),
      findUnique: jest.fn(),
      findMany: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn(),
    },
  },
}))

const { prisma } = require('@/lib/prisma')
const { SecurityEventService } = require('@/lib/services/security-event.service')

const {
  getEffectivePlanCode,
  checkFeatureAccess,
  isSubscriptionActive,
  createCommercialContext,
} = require('@/lib/commercial/commercial-policy')
const { requiresFeature, requiresActiveSubscription } = require('@/lib/middleware/withFeatureCheck')
const { EntitlementGrantService, EntitlementGrantError } = require('@/lib/services/entitlement-grant.service')

const mockedSession = getServerSession as jest.Mock
const day = 24 * 60 * 60 * 1000
const daysFromNow = (n: number) => new Date(Date.now() + n * day)

function ctx(overrides: Record<string, any> = {}) {
  return createCommercialContext({
    planCode: 'STARTER',
    subscriptionStatus: 'NONE',
    trialEndDate: null,
    subscriptionStartDate: null,
    subscriptionEndDate: null,
    entitlementGrants: [],
    isAdmin: false,
    ...overrides,
  })
}

function sub(status: string, startDaysAgo = 30, endDaysFromNow = 30) {
  return {
    status,
    startDate: daysFromNow(-startDaysAgo),
    endDate: daysFromNow(endDaysFromNow),
  }
}

function grantInfo(planCode: string, startDaysAgo = 1, endDaysFromNow = 30, type = 'COMPLIMENTARY') {
  return {
    type,
    planCode,
    startDate: daysFromNow(-startDaysAgo),
    endDate: daysFromNow(endDaysFromNow),
  }
}

function makeRes() {
  const res: any = {}
  res.status = jest.fn().mockReturnValue(res)
  res.json = jest.fn().mockReturnValue(res)
  return res
}

function makeBusiness(overrides: Record<string, any> = {}) {
  return {
    id: 'biz-1',
    trialEndDate: null,
    plan: { code: 'STARTER' },
    subscriptions: [],
    entitlementGrants: [],
    ...overrides,
  }
}

beforeEach(() => {
  jest.clearAllMocks()
})

// ============================================================
// A. Central evaluator — status and date enforcement (E1/E2/E3/E4)
// ============================================================
describe('getEffectivePlanCode — subscription statuses', () => {
  it('missing subscription record → no entitlement (not implicit ACTIVE)', () => {
    const c = ctx()
    expect(c.subscriptionStatus).toBe('NONE')
    expect(getEffectivePlanCode(c)).toBeNull()
  })

  it('signup-selected STARTER plan with no subscription → denied', () => {
    expect(getEffectivePlanCode(ctx({ planCode: 'STARTER' }))).toBeNull()
    const check = checkFeatureAccess(ctx({ planCode: 'STARTER' }), 'hasOrders')
    expect(check.allowed).toBe(false)
  })

  it('signup-selected ENTERPRISE plan with no subscription → denied', () => {
    const c = ctx({ planCode: 'ENTERPRISE' })
    expect(getEffectivePlanCode(c)).toBeNull()
    expect(checkFeatureAccess(c, 'hasStaffManagement').allowed).toBe(false)
  })

  it('ACTIVE within [startDate, endDate) → plan entitlements', () => {
    const c = ctx({
      planCode: 'PROFESSIONAL',
      subscriptionStatus: 'ACTIVE',
      subscriptionStartDate: daysFromNow(-30),
      subscriptionEndDate: daysFromNow(30),
    })
    expect(getEffectivePlanCode(c)).toBe('PROFESSIONAL')
    expect(checkFeatureAccess(c, 'hasStaffManagement').allowed).toBe(true)
  })

  it('ACTIVE with expired endDate → denied', () => {
    const c = ctx({
      subscriptionStatus: 'ACTIVE',
      subscriptionStartDate: daysFromNow(-60),
      subscriptionEndDate: daysFromNow(-1),
    })
    expect(getEffectivePlanCode(c)).toBeNull()
  })

  it('ACTIVE with future startDate → denied until window opens', () => {
    const c = ctx({
      subscriptionStatus: 'ACTIVE',
      subscriptionStartDate: daysFromNow(5),
      subscriptionEndDate: daysFromNow(35),
    })
    expect(getEffectivePlanCode(c)).toBeNull()
  })

  it('ACTIVE with missing endDate → denied (invalid dates fail closed)', () => {
    const c = ctx({
      subscriptionStatus: 'ACTIVE',
      subscriptionStartDate: daysFromNow(-30),
      subscriptionEndDate: null,
    })
    expect(getEffectivePlanCode(c)).toBeNull()
  })

  it('TRIAL subscription within window → its plan entitlements', () => {
    const c = ctx({
      planCode: 'PROFESSIONAL',
      subscriptionStatus: 'TRIAL',
      subscriptionStartDate: daysFromNow(-7),
      subscriptionEndDate: daysFromNow(7),
    })
    expect(getEffectivePlanCode(c)).toBe('PROFESSIONAL')
  })

  it('TRIAL subscription after expiration → denied', () => {
    const c = ctx({
      planCode: 'PROFESSIONAL',
      subscriptionStatus: 'TRIAL',
      subscriptionStartDate: daysFromNow(-21),
      subscriptionEndDate: daysFromNow(-1),
    })
    expect(getEffectivePlanCode(c)).toBeNull()
  })

  it('CANCELLED within paid-through window → plan entitlements', () => {
    const c = ctx({
      planCode: 'STARTER',
      subscriptionStatus: 'CANCELLED',
      subscriptionStartDate: daysFromNow(-20),
      subscriptionEndDate: daysFromNow(10),
    })
    expect(getEffectivePlanCode(c)).toBe('STARTER')
  })

  it('CANCELLED past paid-through endDate → denied', () => {
    const c = ctx({
      subscriptionStatus: 'CANCELLED',
      subscriptionStartDate: daysFromNow(-60),
      subscriptionEndDate: daysFromNow(-1),
    })
    expect(getEffectivePlanCode(c)).toBeNull()
  })

  it('GRACE_PERIOD → denied (duration pending owner approval — fails closed)', () => {
    const c = ctx({
      subscriptionStatus: 'GRACE_PERIOD',
      subscriptionStartDate: daysFromNow(-60),
      subscriptionEndDate: daysFromNow(-1),
    })
    expect(getEffectivePlanCode(c)).toBeNull()
  })

  it('PAST_DUE → denied (not ACTIVE)', () => {
    const c = ctx({
      subscriptionStatus: 'PAST_DUE',
      subscriptionStartDate: daysFromNow(-30),
      subscriptionEndDate: daysFromNow(30),
    })
    expect(getEffectivePlanCode(c)).toBeNull()
  })

  it('EXPIRED → denied', () => {
    const c = ctx({ subscriptionStatus: 'EXPIRED', subscriptionEndDate: daysFromNow(-10) })
    expect(getEffectivePlanCode(c)).toBeNull()
  })

  it('SUSPENDED → denied', () => {
    const c = ctx({ subscriptionStatus: 'SUSPENDED', subscriptionEndDate: daysFromNow(30) })
    expect(getEffectivePlanCode(c)).toBeNull()
  })

  it('unknown status (e.g. FAILED) → denied', () => {
    const c = ctx({ subscriptionStatus: 'FAILED' as any, subscriptionEndDate: daysFromNow(30) })
    expect(getEffectivePlanCode(c)).toBeNull()
  })

  it('ACTIVE with missing startDate → denied (required field null fails closed)', () => {
    const c = ctx({
      subscriptionStatus: 'ACTIVE',
      subscriptionStartDate: null,
      subscriptionEndDate: daysFromNow(30),
    })
    expect(getEffectivePlanCode(c)).toBeNull()
  })

  it('contradictory dates (expired end + future start) → denied', () => {
    const c = ctx({
      subscriptionStatus: 'ACTIVE',
      subscriptionStartDate: daysFromNow(5),
      subscriptionEndDate: daysFromNow(-1),
    })
    expect(getEffectivePlanCode(c)).toBeNull()
  })
})

describe('getEffectivePlanCode — admin, trial, and grants', () => {
  it('platform ADMIN JWT with no business entitlement → no ENTERPRISE', () => {
    const c = ctx({ isAdmin: true })
    expect(getEffectivePlanCode(c)).toBeNull()
  })

  it('platform ADMIN on a business with STARTER sub → STARTER, not ENTERPRISE', () => {
    const c = ctx({
      isAdmin: true,
      subscriptionStatus: 'ACTIVE',
      subscriptionStartDate: daysFromNow(-30),
      subscriptionEndDate: daysFromNow(30),
    })
    expect(getEffectivePlanCode(c)).toBe('STARTER')
    expect(checkFeatureAccess(c, 'hasStaffManagement').allowed).toBe(false)
  })

  it('live legacy trial (business.trialEndDate) → PROFESSIONAL', () => {
    const c = ctx({ trialEndDate: daysFromNow(7) })
    expect(getEffectivePlanCode(c)).toBe('PROFESSIONAL')
    expect(isSubscriptionActive(c)).toBe(true)
  })

  it('expired legacy trial → denied', () => {
    const c = ctx({ trialEndDate: daysFromNow(-1) })
    expect(getEffectivePlanCode(c)).toBeNull()
    expect(isSubscriptionActive(c)).toBe(false)
  })

  it('valid COMPLIMENTARY grant → grant-scoped entitlements', () => {
    const c = ctx({ entitlementGrants: [grantInfo('PROFESSIONAL')] })
    expect(getEffectivePlanCode(c)).toBe('PROFESSIONAL')
    expect(checkFeatureAccess(c, 'hasStaffManagement').allowed).toBe(true)
  })

  it('COMPLIMENTARY grant scope is bounded by its authorized plan', () => {
    const c = ctx({ entitlementGrants: [grantInfo('STARTER')] })
    expect(getEffectivePlanCode(c)).toBe('STARTER')
    expect(checkFeatureAccess(c, 'hasOrders').allowed).toBe(true)
    expect(checkFeatureAccess(c, 'hasStaffManagement').allowed).toBe(false)
  })

  it('valid TRIAL grant → its authorized plan scope', () => {
    const c = ctx({ entitlementGrants: [grantInfo('PROFESSIONAL', 1, 30, 'TRIAL')] })
    expect(getEffectivePlanCode(c)).toBe('PROFESSIONAL')
  })

  it('expired grant → denied', () => {
    const c = ctx({ entitlementGrants: [grantInfo('PROFESSIONAL', 30, -1)] })
    expect(getEffectivePlanCode(c)).toBeNull()
  })

  it('future-start grant → denied until window opens', () => {
    const c = ctx({ entitlementGrants: [grantInfo('PROFESSIONAL', -5, 30)] })
    expect(getEffectivePlanCode(c)).toBeNull()
  })

  it('strongest valid candidate wins: grant cannot downgrade ACTIVE subscriber', () => {
    const c = ctx({
      planCode: 'ENTERPRISE',
      subscriptionStatus: 'ACTIVE',
      subscriptionStartDate: daysFromNow(-30),
      subscriptionEndDate: daysFromNow(30),
      entitlementGrants: [grantInfo('STARTER')],
    })
    expect(getEffectivePlanCode(c)).toBe('ENTERPRISE')
  })

  it('strongest valid candidate wins: grant above subscription plan', () => {
    const c = ctx({
      planCode: 'STARTER',
      subscriptionStatus: 'ACTIVE',
      subscriptionStartDate: daysFromNow(-30),
      subscriptionEndDate: daysFromNow(30),
      entitlementGrants: [grantInfo('BUSINESS')],
    })
    expect(getEffectivePlanCode(c)).toBe('BUSINESS')
  })

  it('expired grant + live trial → trial still applies (independent channels)', () => {
    const c = ctx({
      trialEndDate: daysFromNow(3),
      entitlementGrants: [grantInfo('ENTERPRISE', 30, -1)],
    })
    expect(getEffectivePlanCode(c)).toBe('PROFESSIONAL')
  })
})

// ============================================================
// B. Real middleware — end-to-end fail-closed behavior
// ============================================================
describe('requiresFeature middleware (real wrapper + real policy)', () => {
  const handler = jest.fn(async (_req: any, res: any) => res.status(200).json({ ok: true }))
  const gate = requiresFeature('hasStaffManagement')
  const req: any = { url: '/api/staff' }

  beforeEach(() => handler.mockClear())

  it('unauthenticated → 401', async () => {
    mockedSession.mockResolvedValue(null)
    const res = makeRes()
    await gate(handler)(req, res)
    expect(res.status).toHaveBeenCalledWith(401)
    expect(handler).not.toHaveBeenCalled()
  })

  it('session without businessId → 400', async () => {
    mockedSession.mockResolvedValue({ user: { id: 'u1' } })
    const res = makeRes()
    await gate(handler)(req, res)
    expect(res.status).toHaveBeenCalledWith(400)
    expect(handler).not.toHaveBeenCalled()
  })

  it('business not found → 404', async () => {
    mockedSession.mockResolvedValue({ user: { id: 'u1', businessId: 'biz-1', roles: ['OWNER'] } })
    prisma.business.findUnique.mockResolvedValue(null)
    const res = makeRes()
    await gate(handler)(req, res)
    expect(res.status).toHaveBeenCalledWith(404)
  })

  it('business with no plan record → 500 (fails closed, not treated as entitled)', async () => {
    mockedSession.mockResolvedValue({ user: { id: 'u1', businessId: 'biz-1', roles: ['OWNER'] } })
    prisma.business.findUnique.mockResolvedValue(makeBusiness({ plan: null }))
    const res = makeRes()
    await gate(handler)(req, res)
    expect(res.status).toHaveBeenCalledWith(500)
    expect(handler).not.toHaveBeenCalled()
  })

  it('business with NO subscription and NO trial → 402 (the core fix)', async () => {
    mockedSession.mockResolvedValue({ user: { id: 'u1', businessId: 'biz-1', roles: ['OWNER'] } })
    prisma.business.findUnique.mockResolvedValue(makeBusiness())
    const res = makeRes()
    await gate(handler)(req, res)
    expect(res.status).toHaveBeenCalledWith(402)
    expect(handler).not.toHaveBeenCalled()
  })

  it('valid ACTIVE PROFESSIONAL subscription → 200', async () => {
    mockedSession.mockResolvedValue({ user: { id: 'u1', businessId: 'biz-1', roles: ['OWNER'] } })
    prisma.business.findUnique.mockResolvedValue(
      makeBusiness({ plan: { code: 'PROFESSIONAL' }, subscriptions: [sub('ACTIVE')] })
    )
    const res = makeRes()
    await gate(handler)(req, res)
    expect(handler).toHaveBeenCalled()
  })

  it('expired ACTIVE subscription → 402', async () => {
    mockedSession.mockResolvedValue({ user: { id: 'u1', businessId: 'biz-1', roles: ['OWNER'] } })
    prisma.business.findUnique.mockResolvedValue(
      makeBusiness({ plan: { code: 'PROFESSIONAL' }, subscriptions: [sub('ACTIVE', 60, -1)] })
    )
    const res = makeRes()
    await gate(handler)(req, res)
    expect(res.status).toHaveBeenCalledWith(402)
    expect(handler).not.toHaveBeenCalled()
  })

  it('ADMIN session on unentitled business → 402 (no JWT ENTERPRISE bypass)', async () => {
    mockedSession.mockResolvedValue({ user: { id: 'a1', businessId: 'biz-1', roles: ['ADMIN'] } })
    prisma.business.findUnique.mockResolvedValue(makeBusiness())
    const res = makeRes()
    await gate(handler)(req, res)
    expect(res.status).toHaveBeenCalledWith(402)
    expect(handler).not.toHaveBeenCalled()
  })

  it('tenant OWNER / MANAGER sessions get no platform entitlements', async () => {
    for (const roles of [['OWNER'], ['MANAGER'], ['WAITER', 'KITCHEN']]) {
      mockedSession.mockResolvedValue({ user: { id: 'u1', businessId: 'biz-1', roles } })
      prisma.business.findUnique.mockResolvedValue(makeBusiness())
      const res = makeRes()
      await gate(handler)(req, res)
      expect(res.status).toHaveBeenCalledWith(402)
      expect(handler).not.toHaveBeenCalled()
    }
  })

  it('valid PROFESSIONAL grant → 200', async () => {
    mockedSession.mockResolvedValue({ user: { id: 'u1', businessId: 'biz-1', roles: ['OWNER'] } })
    prisma.business.findUnique.mockResolvedValue(
      makeBusiness({
        entitlementGrants: [
          { type: 'COMPLIMENTARY', startDate: daysFromNow(-1), endDate: daysFromNow(30), plan: { code: 'PROFESSIONAL' } },
        ],
      })
    )
    const res = makeRes()
    await gate(handler)(req, res)
    expect(handler).toHaveBeenCalled()
  })

  it('revoked grants are never even loaded (query filter) — expired grant row → 402', async () => {
    mockedSession.mockResolvedValue({ user: { id: 'u1', businessId: 'biz-1', roles: ['OWNER'] } })
    prisma.business.findUnique.mockResolvedValue(
      makeBusiness({
        entitlementGrants: [
          { type: 'COMPLIMENTARY', startDate: daysFromNow(-30), endDate: daysFromNow(-1), plan: { code: 'PROFESSIONAL' } },
        ],
      })
    )
    const res = makeRes()
    await gate(handler)(req, res)
    expect(res.status).toHaveBeenCalledWith(402)
  })

  it('database lookup failure → 500 (fails closed)', async () => {
    mockedSession.mockResolvedValue({ user: { id: 'u1', businessId: 'biz-1', roles: ['OWNER'] } })
    prisma.business.findUnique.mockRejectedValue(new Error('db down'))
    const res = makeRes()
    await gate(handler)(req, res)
    expect(res.status).toHaveBeenCalledWith(500)
    expect(handler).not.toHaveBeenCalled()
  })
})

describe('requiresActiveSubscription middleware (real wrapper + real evaluator)', () => {
  const handler = jest.fn(async (_req: any, res: any) => res.status(200).json({ ok: true }))
  const req: any = { url: '/api/billing' }

  beforeEach(() => handler.mockClear())

  it('no subscription → 402 (was previously 200 via implicit ACTIVE)', async () => {
    mockedSession.mockResolvedValue({ user: { id: 'u1', businessId: 'biz-1', roles: ['OWNER'] } })
    prisma.business.findUnique.mockResolvedValue(makeBusiness())
    const res = makeRes()
    await requiresActiveSubscription(handler)(req, res)
    expect(res.status).toHaveBeenCalledWith(402)
    expect(handler).not.toHaveBeenCalled()
  })

  it('valid ACTIVE subscription → 200', async () => {
    mockedSession.mockResolvedValue({ user: { id: 'u1', businessId: 'biz-1', roles: ['OWNER'] } })
    prisma.business.findUnique.mockResolvedValue(
      makeBusiness({ subscriptions: [sub('ACTIVE')] })
    )
    const res = makeRes()
    await requiresActiveSubscription(handler)(req, res)
    expect(handler).toHaveBeenCalled()
  })

  it('live trial → 200', async () => {
    mockedSession.mockResolvedValue({ user: { id: 'u1', businessId: 'biz-1', roles: ['OWNER'] } })
    prisma.business.findUnique.mockResolvedValue(makeBusiness({ trialEndDate: daysFromNow(7) }))
    const res = makeRes()
    await requiresActiveSubscription(handler)(req, res)
    expect(handler).toHaveBeenCalled()
  })

  it('valid grant → 200', async () => {
    mockedSession.mockResolvedValue({ user: { id: 'u1', businessId: 'biz-1', roles: ['OWNER'] } })
    prisma.business.findUnique.mockResolvedValue(
      makeBusiness({
        entitlementGrants: [
          { type: 'TRIAL', startDate: daysFromNow(-1), endDate: daysFromNow(60), plan: { code: 'PROFESSIONAL' } },
        ],
      })
    )
    const res = makeRes()
    await requiresActiveSubscription(handler)(req, res)
    expect(handler).toHaveBeenCalled()
  })

  it('expired subscription → 402', async () => {
    mockedSession.mockResolvedValue({ user: { id: 'u1', businessId: 'biz-1', roles: ['OWNER'] } })
    prisma.business.findUnique.mockResolvedValue(
      makeBusiness({ subscriptions: [sub('ACTIVE', 60, -1)] })
    )
    const res = makeRes()
    await requiresActiveSubscription(handler)(req, res)
    expect(res.status).toHaveBeenCalledWith(402)
  })
})

// ============================================================
// C. EntitlementGrantService — DB-verified admin + provenance (E4)
// ============================================================
describe('EntitlementGrantService.createGrant', () => {
  const base = {
    businessId: 'biz-1',
    type: 'TRIAL' as const,
    planId: 'plan-pro',
    startDate: daysFromNow(-1),
    endDate: daysFromNow(30),
    reason: 'Pilot program approval #42',
    actorUserId: 'admin-1',
  }

  function allowAdmin() {
    prisma.user.findUnique.mockResolvedValue({ id: 'admin-1', roles: ['ADMIN'], isActive: true, isPlatformAdmin: true })
    prisma.business.findUnique.mockResolvedValue({ id: 'biz-1' })
    prisma.plan.findUnique.mockResolvedValue({ id: 'plan-pro', isActive: true })
    prisma.entitlementGrant.create.mockImplementation(async ({ data }: any) => ({ id: 'g-1', ...data }))
  }

  it('active platform ADMIN creates a grant with full provenance', async () => {
    allowAdmin()
    const g = await EntitlementGrantService.createGrant(base)
    expect(g.id).toBe('g-1')
    expect(prisma.entitlementGrant.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          businessId: 'biz-1',
          type: 'TRIAL',
          grantedByUserId: 'admin-1',
          reason: 'Pilot program approval #42',
        }),
      })
    )
    expect(SecurityEventService.log).toHaveBeenCalledWith(
      expect.objectContaining({ eventType: 'ENTITLEMENT_GRANT_CREATED', userId: 'admin-1' })
    )
  })

  it.each([
    ['tenant OWNER', { roles: ['OWNER'], isActive: true }],
    ['tenant MANAGER', { roles: ['MANAGER'], isActive: true }],
    ['custom-role user', { roles: [], isActive: true }],
    ['deactivated ADMIN', { roles: ['ADMIN'], isActive: false }],
    ['deleted user', null],
  ])('rejects grant creation by %s', async (_label, actor) => {
    prisma.user.findUnique.mockResolvedValue(actor)
    await expect(EntitlementGrantService.createGrant(base)).rejects.toThrow(EntitlementGrantError)
    await expect(EntitlementGrantService.createGrant(base)).rejects.toMatchObject({ code: 'FORBIDDEN' })
    expect(prisma.entitlementGrant.create).not.toHaveBeenCalled()
    expect(SecurityEventService.log).toHaveBeenCalledWith(
      expect.objectContaining({ eventType: 'ENTITLEMENT_GRANT_DENIED' })
    )
  })

  it('rejects grant without a reason (provenance required)', async () => {
    allowAdmin()
    await expect(
      EntitlementGrantService.createGrant({ ...base, reason: '   ' })
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    expect(prisma.entitlementGrant.create).not.toHaveBeenCalled()
  })

  it('rejects grant with endDate before or equal to startDate', async () => {
    allowAdmin()
    await expect(
      EntitlementGrantService.createGrant({ ...base, startDate: daysFromNow(30), endDate: daysFromNow(-1) })
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    expect(prisma.entitlementGrant.create).not.toHaveBeenCalled()
  })

  it('rejects grant for a nonexistent business', async () => {
    allowAdmin()
    prisma.business.findUnique.mockResolvedValue(null)
    await expect(EntitlementGrantService.createGrant(base)).rejects.toMatchObject({ code: 'NOT_FOUND' })
  })

  it('rejects grant for an inactive or missing plan', async () => {
    allowAdmin()
    prisma.plan.findUnique.mockResolvedValue({ id: 'plan-pro', isActive: false })
    await expect(EntitlementGrantService.createGrant(base)).rejects.toMatchObject({ code: 'NOT_FOUND' })
    prisma.plan.findUnique.mockResolvedValue(null)
    await expect(EntitlementGrantService.createGrant(base)).rejects.toMatchObject({ code: 'NOT_FOUND' })
  })

  it('rejects invalid grant type', async () => {
    allowAdmin()
    await expect(
      EntitlementGrantService.createGrant({ ...base, type: 'FREE_FOREVER' as any })
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' })
  })
})

describe('EntitlementGrantService.revokeGrant', () => {
  it('non-admin actor cannot revoke', async () => {
    prisma.user.findUnique.mockResolvedValue({ roles: ['OWNER'], isActive: true })
    await expect(
      EntitlementGrantService.revokeGrant({ grantId: 'g-1', reason: 'test', actorUserId: 'u-owner' })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' })
    expect(prisma.entitlementGrant.updateMany).not.toHaveBeenCalled()
  })

  it('revocation claims via CAS: revokedAt null + actor + reason recorded (history preserved, no delete)', async () => {
    prisma.user.findUnique.mockResolvedValue({ id: 'admin-1', roles: ['ADMIN'], isActive: true, isPlatformAdmin: true })
    prisma.entitlementGrant.updateMany.mockResolvedValue({ count: 1 })
    prisma.entitlementGrant.findUnique.mockResolvedValue({ id: 'g-1', businessId: 'biz-1', revokedAt: new Date(), revokedByUserId: 'admin-1', revokedReason: 'policy violation' })

    const g = await EntitlementGrantService.revokeGrant({ grantId: 'g-1', reason: 'policy violation', actorUserId: 'admin-1' })
    expect(prisma.entitlementGrant.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'g-1', revokedAt: null },
        data: expect.objectContaining({ revokedByUserId: 'admin-1', revokedReason: 'policy violation' }),
      })
    )
    expect(g.revokedAt).toBeInstanceOf(Date)
    expect(SecurityEventService.log).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: 'ENTITLEMENT_GRANT_REVOKED',
        metadata: expect.objectContaining({ grantId: 'g-1', businessId: 'biz-1' }),
      })
    )
  })

  it('rejects revoking a missing or already-revoked grant', async () => {
    prisma.user.findUnique.mockResolvedValue({ id: 'admin-1', roles: ['ADMIN'], isActive: true, isPlatformAdmin: true })
    prisma.entitlementGrant.updateMany.mockResolvedValue({ count: 0 })
    prisma.entitlementGrant.findUnique.mockResolvedValue(null)
    await expect(
      EntitlementGrantService.revokeGrant({ grantId: 'g-x', reason: 'r', actorUserId: 'admin-1' })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })

    prisma.entitlementGrant.findUnique.mockResolvedValue({ id: 'g-1' })
    await expect(
      EntitlementGrantService.revokeGrant({ grantId: 'g-1', reason: 'r', actorUserId: 'admin-1' })
    ).rejects.toMatchObject({ code: 'ALREADY_REVOKED' })
  })

  it('requires a non-empty revocation reason', async () => {
    prisma.user.findUnique.mockResolvedValue({ id: 'admin-1', roles: ['ADMIN'], isActive: true, isPlatformAdmin: true })
    await expect(
      EntitlementGrantService.revokeGrant({ grantId: 'g-1', reason: '  ', actorUserId: 'admin-1' })
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    expect(prisma.entitlementGrant.updateMany).not.toHaveBeenCalled()
  })
})
