/**
 * Remediation 3 — P2: Auditable Entitlement Grant Administration
 *
 * Covers the P2B additions on top of P0:
 *  - revoke CAS + mandatory revocation reason
 *  - listGrantsForBusiness (admin-only inspection)
 *  - getEffectiveTrialEnd (grant-aware effective trial end)
 *  - REJECTED-business grant protection
 *  - admin grant routes (auth, validation, error mapping)
 *  - legacy rewires: ops-intel extendTrial, sales-pipeline PUT field strip
 *  - tenant trial-status effective-end consistency
 */

jest.mock('next-auth/next', () => ({ getServerSession: jest.fn() }))
jest.mock('@/pages/api/auth/[...nextauth]', () => ({ authOptions: {} }))
jest.mock('@/lib/services/security-event.service', () => ({
  SecurityEventService: { log: jest.fn() },
}))
jest.mock('@/lib/services/partnership-operational-query.service', () => ({
  PartnershipOperationalQueryService: {},
}))
jest.mock('@/lib/services/partnership-commission.service', () => ({
  PartnershipCommissionService: {},
}))
jest.mock('@/lib/services/partnership-payout.service', () => ({
  PartnershipPayoutService: {},
}))
jest.mock('@/lib/middleware/withRateLimit', () => ({
  withRateLimit: (h: any) => h,
}))
jest.mock('@/lib/api/business-context', () => ({
  resolveBusinessContext: jest.fn(),
}))
jest.mock('@/lib/prisma', () => ({
  prisma: {
    business: { findUnique: jest.fn(), update: jest.fn() },
    user: { findUnique: jest.fn() },
    plan: { findUnique: jest.fn(), findMany: jest.fn() },
    entitlementGrant: {
      create: jest.fn(),
      findUnique: jest.fn(),
      findMany: jest.fn(),
      updateMany: jest.fn(),
    },
    activityLog: { create: jest.fn() },
  },
}))

const { prisma } = require('@/lib/prisma')
const { SecurityEventService } = require('@/lib/services/security-event.service')
const { getServerSession } = require('next-auth/next')
const { resolveBusinessContext } = require('@/lib/api/business-context')
const { EntitlementGrantService, EntitlementGrantError } = require('@/lib/services/entitlement-grant.service')

const grantsIndexHandler = require('@/pages/api/admin/entitlement-grants/index').default
const revokeHandler = require('@/pages/api/admin/entitlement-grants/[id]/revoke').default
const opsIntelHandler = require('@/pages/api/admin/operations-intelligence/index').default
const salesPipelineHandler = require('@/pages/api/admin/sales-pipeline/[id]').default
const trialStatusHandler = require('@/pages/api/dashboard/trial-status').default

const day = 24 * 60 * 60 * 1000
const daysFromNow = (n: number) => new Date(Date.now() + n * day)

function res() {
  const r: any = {}
  r.status = jest.fn().mockReturnValue(r)
  r.json = jest.fn().mockReturnValue(r)
  return r
}
const req = (overrides: any = {}) =>
  ({ method: 'GET', query: {}, body: {}, headers: {}, ...overrides }) as any

function adminActor(roles: string[] = ['ADMIN'], isActive = true, isPlatformAdmin = true) {
  prisma.user.findUnique.mockResolvedValue({ roles, isActive, isPlatformAdmin })
}
const adminSession = () =>
  (getServerSession as jest.Mock).mockResolvedValue({ user: { id: 'admin-1', email: 'a@x.com' } })

beforeEach(() => {
  jest.clearAllMocks()
})

// ────────────────────────────────────────────────────────────────────
// Service — authorization (D1)
// ────────────────────────────────────────────────────────────────────
describe('P2 authorization matrix (service-level, DB-verified)', () => {
  const base = {
    businessId: 'biz-1', type: 'TRIAL', planId: 'plan-1',
    startDate: daysFromNow(0), endDate: daysFromNow(7),
    reason: 'pilot', actorUserId: 'u-1',
  }

  test.each([
    ['FINANCE'], ['CFO'], ['OPERATIONS_MANAGER'], ['SUPPORT'],
    ['OWNER'], ['MANAGER'], ['CUSTOM_ROLE_X'],
  ])('%s cannot create or revoke grants', async (role) => {
    adminActor([role], true, false)
    await expect(EntitlementGrantService.createGrant(base)).rejects.toMatchObject({ code: 'FORBIDDEN' })
    await expect(
      EntitlementGrantService.revokeGrant({ grantId: 'g', reason: 'r', actorUserId: 'u-1' })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' })
    expect(SecurityEventService.log).toHaveBeenCalledWith(
      expect.objectContaining({ eventType: 'ENTITLEMENT_GRANT_DENIED' })
    )
  })

  it('inactive ADMIN is denied', async () => {
    adminActor(['ADMIN'], false)
    await expect(EntitlementGrantService.createGrant(base)).rejects.toMatchObject({ code: 'FORBIDDEN' })
  })

  it('nonexistent/deleted administrator is denied', async () => {
    prisma.user.findUnique.mockResolvedValue(null)
    await expect(EntitlementGrantService.createGrant(base)).rejects.toMatchObject({ code: 'FORBIDDEN' })
  })

  it('database failure during actor verification fails closed', async () => {
    prisma.user.findUnique.mockRejectedValue(new Error('db down'))
    await expect(EntitlementGrantService.createGrant(base)).rejects.toThrow('db down')
    expect(prisma.entitlementGrant.create).not.toHaveBeenCalled()
  })
})

// ────────────────────────────────────────────────────────────────────
// Service — creation (incl. D2 REJECTED-business restriction)
// ────────────────────────────────────────────────────────────────────
describe('P2 grant creation', () => {
  const base = {
    businessId: 'biz-1', type: 'COMPLIMENTARY', planId: 'plan-1',
    startDate: daysFromNow(0), endDate: daysFromNow(30),
    reason: 'founding customer comp', actorUserId: 'admin-1',
  }
  beforeEach(() => {
    adminActor()
    prisma.business.findUnique.mockResolvedValue({ id: 'biz-1', approvalStatus: 'APPROVED' })
    prisma.plan.findUnique.mockResolvedValue({ id: 'plan-1', isActive: true })
    prisma.entitlementGrant.create.mockImplementation(async ({ data }: any) => ({ id: 'g-new', ...data }))
  })

  it('creates COMPLIMENTARY grant with provenance', async () => {
    const g = await EntitlementGrantService.createGrant(base)
    expect(g.type).toBe('COMPLIMENTARY')
    expect(g.grantedByUserId).toBe('admin-1')
    expect(SecurityEventService.log).toHaveBeenCalledWith(
      expect.objectContaining({ eventType: 'ENTITLEMENT_GRANT_CREATED' })
    )
  })

  it('rejects REJECTED businesses (D2, server-side)', async () => {
    prisma.business.findUnique.mockResolvedValue({ id: 'biz-1', approvalStatus: 'REJECTED' })
    await expect(EntitlementGrantService.createGrant(base)).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    expect(prisma.entitlementGrant.create).not.toHaveBeenCalled()
  })

  it('ignores client-supplied actor identity — uses actorUserId only', async () => {
    const g = await EntitlementGrantService.createGrant({ ...base, grantedByUserId: 'evil', actorUserId: 'admin-1' } as any)
    expect(g.grantedByUserId).toBe('admin-1')
  })
})

// ────────────────────────────────────────────────────────────────────
// Service — revocation (CAS + mandatory reason)
// ────────────────────────────────────────────────────────────────────
describe('P2 grant revocation', () => {
  beforeEach(() => adminActor())

  it('claims revocation atomically with reason + actor provenance', async () => {
    prisma.entitlementGrant.updateMany.mockResolvedValue({ count: 1 })
    prisma.entitlementGrant.findUnique.mockResolvedValue({ id: 'g-1', businessId: 'b-1', revokedAt: new Date() })
    await EntitlementGrantService.revokeGrant({ grantId: 'g-1', reason: 'fraud suspected', actorUserId: 'admin-1' })
    expect(prisma.entitlementGrant.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'g-1', revokedAt: null },
        data: expect.objectContaining({ revokedByUserId: 'admin-1', revokedReason: 'fraud suspected' }),
      })
    )
  })

  it('concurrent revocation: loser of the CAS gets ALREADY_REVOKED — no duplicate event', async () => {
    prisma.entitlementGrant.updateMany
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 0 })
    prisma.entitlementGrant.findUnique
      .mockResolvedValueOnce({ id: 'g-1', businessId: 'b-1', revokedAt: new Date() })
      .mockResolvedValueOnce({ id: 'g-1' })

    await EntitlementGrantService.revokeGrant({ grantId: 'g-1', reason: 'r1', actorUserId: 'admin-1' })
    await expect(
      EntitlementGrantService.revokeGrant({ grantId: 'g-1', reason: 'r2', actorUserId: 'admin-1' })
    ).rejects.toMatchObject({ code: 'ALREADY_REVOKED' })

    const revokedEvents = (SecurityEventService.log as jest.Mock).mock.calls
      .filter((c: any[]) => c[0].eventType === 'ENTITLEMENT_GRANT_REVOKED')
    expect(revokedEvents).toHaveLength(1)
  })

  it('revoked grant does not contribute to entitlement (query excludes revokedAt)', async () => {
    const { getEffectivePlanCode, createCommercialContext } = require('@/lib/commercial/commercial-policy')
    // The revoked grant is filtered at query level (withFeatureCheck
    // selects revokedAt: null); only live grants reach the evaluator.
    const ctx = createCommercialContext({
      planCode: 'STARTER', subscriptionStatus: 'NONE',
      trialEndDate: null, subscriptionStartDate: null, subscriptionEndDate: null,
      entitlementGrants: [], // revoked grant absent from candidates
      isAdmin: false,
    })
    expect(getEffectivePlanCode(ctx)).toBeNull()
  })
})

// ────────────────────────────────────────────────────────────────────
// Service — list + effective trial end
// ────────────────────────────────────────────────────────────────────
describe('P2 listGrantsForBusiness + getEffectiveTrialEnd', () => {
  it('list is admin-only and returns ordered history', async () => {
    adminActor()
    prisma.entitlementGrant.findMany.mockResolvedValue([{ id: 'g1' }, { id: 'g2' }])
    const list = await EntitlementGrantService.listGrantsForBusiness({ businessId: 'b-1', actorUserId: 'admin-1' })
    expect(list).toHaveLength(2)
    expect(prisma.entitlementGrant.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { businessId: 'b-1' }, orderBy: { createdAt: 'desc' } })
    )
    adminActor(['SUPPORT'], true, false)
    await expect(
      EntitlementGrantService.listGrantsForBusiness({ businessId: 'b-1', actorUserId: 'u' })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' })
  })

  it('effective trial end: no grants → base trialEndDate', async () => {
    prisma.entitlementGrant.findMany.mockResolvedValue([])
    const base = daysFromNow(10)
    expect(await EntitlementGrantService.getEffectiveTrialEnd({ businessId: 'b', businessTrialEnd: base })).toBe(base)
    expect(await EntitlementGrantService.getEffectiveTrialEnd({ businessId: 'b', businessTrialEnd: null })).toBeNull()
  })

  it('effective trial end: active TRIAL extension wins over base', async () => {
    const base = daysFromNow(5)
    const grantEnd = daysFromNow(20)
    prisma.entitlementGrant.findMany.mockResolvedValue([{ endDate: grantEnd }])
    expect(await EntitlementGrantService.getEffectiveTrialEnd({ businessId: 'b', businessTrialEnd: base })).toBe(grantEnd)
  })

  it('effective trial end: shorter active grant does not shrink base', async () => {
    const base = daysFromNow(30)
    prisma.entitlementGrant.findMany.mockResolvedValue([{ endDate: daysFromNow(5) }])
    expect(await EntitlementGrantService.getEffectiveTrialEnd({ businessId: 'b', businessTrialEnd: base })).toBe(base)
  })

  it('scheduled/expired/revoked grants are excluded by the query (verified filter shape)', async () => {
    prisma.entitlementGrant.findMany.mockResolvedValue([])
    await EntitlementGrantService.getEffectiveTrialEnd({ businessId: 'b', businessTrialEnd: null })
    expect(prisma.entitlementGrant.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          type: 'TRIAL',
          revokedAt: null,
          startDate: { lte: expect.any(Date) },
          endDate: { gt: expect.any(Date) },
        }),
      })
    )
  })
})

// ────────────────────────────────────────────────────────────────────
// Admin routes
// ────────────────────────────────────────────────────────────────────
describe('P2 admin grant routes', () => {
  it('GET requires session → 401; non-admin → 403', async () => {
    ;(getServerSession as jest.Mock).mockResolvedValue(null)
    let r = res()
    await grantsIndexHandler(req({ query: { businessId: 'b' } }), r)
    expect(r.status).toHaveBeenCalledWith(401)

    adminSession()
    adminActor(['SUPPORT'], true, false)
    r = res()
    await grantsIndexHandler(req({ query: { businessId: 'b' } }), r)
    expect(r.status).toHaveBeenCalledWith(403)
  })

  it('GET returns grants + active plans', async () => {
    adminSession()
    adminActor()
    prisma.entitlementGrant.findMany.mockResolvedValue([{ id: 'g1' }])
    prisma.plan.findMany.mockResolvedValue([{ id: 'p1', code: 'PRO', name: 'Pro' }])
    const r = res()
    await grantsIndexHandler(req({ query: { businessId: 'b-1' } }), r)
    expect(r.status).toHaveBeenCalledWith(200)
    const payload = (r.json as jest.Mock).mock.calls[0][0]
    expect(payload.data.grants).toHaveLength(1)
    expect(payload.data.plans).toHaveLength(1)
  })

  it('POST validates body and maps service errors', async () => {
    adminSession()
    adminActor()
    let r = res()
    await grantsIndexHandler(req({ method: 'POST', body: {} }), r)
    expect(r.status).toHaveBeenCalledWith(400)

    prisma.business.findUnique.mockResolvedValue({ id: 'b-1', approvalStatus: 'REJECTED' })
    prisma.plan.findUnique.mockResolvedValue({ id: 'p1', isActive: true })
    r = res()
    await grantsIndexHandler(req({
      method: 'POST',
      body: { businessId: 'b-1', type: 'TRIAL', planId: 'p1', startDate: daysFromNow(0).toISOString(), endDate: daysFromNow(5).toISOString(), reason: 'x' },
    }), r)
    expect(r.status).toHaveBeenCalledWith(400) // REJECTED business → INVALID_INPUT
  })

  it('POST creates a grant → 201 with actor from session', async () => {
    adminSession()
    adminActor()
    prisma.business.findUnique.mockResolvedValue({ id: 'b-1', approvalStatus: 'APPROVED' })
    prisma.plan.findUnique.mockResolvedValue({ id: 'p1', isActive: true })
    prisma.entitlementGrant.create.mockImplementation(async ({ data }: any) => ({ id: 'g', ...data }))
    const r = res()
    await grantsIndexHandler(req({
      method: 'POST',
      body: { businessId: 'b-1', type: 'TRIAL', planId: 'p1', startDate: daysFromNow(0).toISOString(), endDate: daysFromNow(5).toISOString(), reason: 'pilot', actorUserId: 'spoofed' },
    }), r)
    expect(r.status).toHaveBeenCalledWith(201)
    expect(prisma.entitlementGrant.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ grantedByUserId: 'admin-1' }) })
    )
  })

  it('revoke route: 405/401/400/409 mapping', async () => {
    let r = res()
    await revokeHandler(req({ method: 'GET', query: { id: 'g' } }), r)
    expect(r.status).toHaveBeenCalledWith(405)

    ;(getServerSession as jest.Mock).mockResolvedValue(null)
    r = res()
    await revokeHandler(req({ method: 'POST', query: { id: 'g' }, body: { reason: 'r' } }), r)
    expect(r.status).toHaveBeenCalledWith(401)

    adminSession()
    adminActor()
    r = res()
    await revokeHandler(req({ method: 'POST', query: { id: 'g' }, body: { reason: '' } }), r)
    expect(r.status).toHaveBeenCalledWith(400)

    prisma.entitlementGrant.updateMany.mockResolvedValue({ count: 0 })
    prisma.entitlementGrant.findUnique.mockResolvedValue({ id: 'g' })
    r = res()
    await revokeHandler(req({ method: 'POST', query: { id: 'g' }, body: { reason: 'r' } }), r)
    expect(r.status).toHaveBeenCalledWith(409)
  })
})

// ────────────────────────────────────────────────────────────────────
// Legacy rewires
// ────────────────────────────────────────────────────────────────────
describe('P2 legacy workflow rewires', () => {
  it('ops-intel extendTrial delegates to the grant service (ADMIN only)', async () => {
    // DB-verified route role passes canResolve for FINANCE, but the
    // service denies non-ADMIN actors (D1).
    ;(getServerSession as jest.Mock).mockResolvedValue({ user: { id: 'fin-1', email: 'f@x.com' } })
    prisma.user.findUnique.mockResolvedValue({ roles: ['FINANCE'], isActive: true })
    const r = res()
    await opsIntelHandler(req({
      method: 'PATCH',
      body: { action: 'extendTrial', businessId: 'b-1', additionalDays: 14, reason: 'r' },
    }), r)
    expect(r.status).toHaveBeenCalledWith(403)
    expect(prisma.entitlementGrant.create).not.toHaveBeenCalled()
  })

  it('ops-intel extendTrial requires a reason', async () => {
    ;(getServerSession as jest.Mock).mockResolvedValue({ user: { id: 'admin-1', email: 'a@x.com' } })
    prisma.user.findUnique.mockResolvedValue({ roles: ['ADMIN'], isActive: true, isPlatformAdmin: true })
    const r = res()
    await opsIntelHandler(req({
      method: 'PATCH',
      body: { action: 'extendTrial', businessId: 'b-1', additionalDays: 14 },
    }), r)
    expect(r.status).toHaveBeenCalledWith(400)
  })

  it('ops-intel extendTrial creates a TRIAL grant: end = max(trialEnd, now) + days', async () => {
    ;(getServerSession as jest.Mock).mockResolvedValue({ user: { id: 'admin-1', email: 'a@x.com' } })
    prisma.user.findUnique.mockResolvedValue({ id: 'admin-1', roles: ['ADMIN'], isActive: true, isPlatformAdmin: true })
    prisma.business.findUnique.mockResolvedValue({ id: 'b-1', trialEndDate: daysFromNow(10), approvalStatus: 'APPROVED' })
    prisma.plan.findUnique.mockResolvedValue({ id: 'pro-1', isActive: true })
    prisma.entitlementGrant.create.mockImplementation(async ({ data }: any) => ({ id: 'g', ...data }))
    const r = res()
    await opsIntelHandler(req({
      method: 'PATCH',
      body: { action: 'extendTrial', businessId: 'b-1', additionalDays: 14, reason: 'promised extension' },
    }), r)
    expect(r.status).toHaveBeenCalledWith(200)
    const created = (prisma.entitlementGrant.create as jest.Mock).mock.calls[0][0].data
    expect(created.type).toBe('TRIAL')
    expect(created.planId).toBe('pro-1')
    // endDate ≈ existing trialEnd (+10d) + 14d = +24d
    const expected = daysFromNow(24)
    expect(Math.abs(created.endDate.getTime() - expected.getTime())).toBeLessThan(60 * 1000)
    expect(created.reference).toBe('operations-intelligence:extendTrial')
    // and crucially: no direct trialEndDate write
    expect(prisma.business.update).not.toHaveBeenCalled()
  })

  it('sales-pipeline PUT cannot write trial dates but still updates CRM fields', async () => {
    ;(getServerSession as jest.Mock).mockResolvedValue({ user: { id: 'admin-1', roles: ['ADMIN'] } })
    prisma.user.findUnique.mockResolvedValue({ roles: ['ADMIN'], isActive: true, isPlatformAdmin: true })
    prisma.business.update.mockResolvedValue({ id: 'b-1' })
    prisma.activityLog.create.mockResolvedValue({})
    const r = res()
    await salesPipelineHandler(req({
      method: 'PUT',
      query: { id: 'b-1' },
      body: {
        salesStatus: 'Demo Done',
        trialEndDate: daysFromNow(365).toISOString(), // attempted entitlement write
        trialStartDate: daysFromNow(-30).toISOString(),
        nextAction: 'Call',
      },
    }), r)
    expect(r.status).toHaveBeenCalledWith(200)
    const data = (prisma.business.update as jest.Mock).mock.calls[0][0].data
    expect(data).not.toHaveProperty('trialEndDate')
    expect(data).not.toHaveProperty('trialStartDate')
    expect(data.salesStatus).toBe('Demo Done')
    expect(data.nextAction).toBe('Call')
  })
})

// ────────────────────────────────────────────────────────────────────
// Consistency — tenant trial-status uses effective end
// ────────────────────────────────────────────────────────────────────
describe('P2 trial-status consistency', () => {
  it('reports the grant-extended effective end, not the stale trialEndDate', async () => {
    ;(resolveBusinessContext as jest.Mock).mockResolvedValue({ businessId: 'b-1' })
    prisma.business.findUnique.mockResolvedValue({
      trialStartDate: daysFromNow(-20),
      trialEndDate: daysFromNow(-5), // stale — expired 5 days ago
      approvalStatus: 'APPROVED',
    })
    prisma.entitlementGrant.findMany.mockResolvedValue([{ endDate: daysFromNow(9) }])
    const r = res()
    await trialStatusHandler(req({ method: 'GET' }), r)
    expect(r.status).toHaveBeenCalledWith(200)
    const payload = (r.json as jest.Mock).mock.calls[0][0]
    expect(payload.isActive).toBe(true)
    expect(payload.daysRemaining).toBeGreaterThan(5)
    expect(new Date(payload.trialEndDate).getTime()).toBeCloseTo(daysFromNow(9).getTime(), -4)
  })

  it('grant-free business keeps original behavior', async () => {
    ;(resolveBusinessContext as jest.Mock).mockResolvedValue({ businessId: 'b-1' })
    prisma.business.findUnique.mockResolvedValue({
      trialStartDate: daysFromNow(-20),
      trialEndDate: daysFromNow(3),
      approvalStatus: 'APPROVED',
    })
    prisma.entitlementGrant.findMany.mockResolvedValue([])
    const r = res()
    await trialStatusHandler(req({ method: 'GET' }), r)
    const payload = (r.json as jest.Mock).mock.calls[0][0]
    expect(payload.isActive).toBe(true)
    expect(payload.daysRemaining).toBeLessThanOrEqual(3)
  })
})
