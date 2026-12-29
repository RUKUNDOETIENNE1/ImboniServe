/**
 * WS-B Wave 1 — read-only acceptance probes (Day 6 Task 1).
 *
 * Composes withSubscriptionCheck + requiresFeature the same way the nine
 * protected routes do, and verifies what actually happens for a tenant with
 * no subscription and no trial, plus fail-open and tenant-scoping behavior.
 * This file does NOT modify any source: it only exercises existing code.
 */
import { withSubscriptionCheck } from '@/lib/middleware/withSubscriptionCheck'
import { requiresFeature } from '@/lib/middleware/withFeatureCheck'

jest.mock('next-auth/next', () => ({
  getServerSession: jest.fn(),
}))
jest.mock('@/pages/api/auth/[...nextauth]', () => ({ authOptions: {} }))

const { getServerSession } = require('next-auth/next')

let mockFindUnique: jest.Mock
jest.mock('@/lib/prisma', () => ({
  prisma: {
    business: {
      findUnique: (...args: any[]) => mockFindUnique(...args),
    },
  },
}))

// Helper shapes for the two different prisma.business.findUnique selects:
// withSubscriptionCheck selects trialEndDate + subscriptions(endDate,status);
// requiresFeature includes plan + subscriptions + entitlementGrants.
function sub(status: string, endOffsetDays: number) {
  return {
    status,
    startDate: new Date(Date.now() - 30 * 24 * 3600 * 1000),
    endDate: new Date(Date.now() + endOffsetDays * 24 * 3600 * 1000),
  }
}

function slimBusiness(overrides: any = {}) {
  return {
    trialEndDate: null,
    subscriptions: [],
    ...overrides,
  }
}

function richBusiness(overrides: any = {}) {
  return {
    trialEndDate: null,
    plan: { code: 'STARTER' },
    subscriptions: [],
    entitlementGrants: [],
    ...overrides,
  }
}

function makeHandler() {
  return jest.fn(async () => ({ ok: true }))
}

function makeReq() {
  return { method: 'POST', headers: {}, body: {}, url: '/api/tables' } as any
}

function makeRes() {
  const res: any = { statusCode: 200, body: null }
  res.status = jest.fn((code: number) => {
    res.statusCode = code
    return res
  })
  res.json = jest.fn((payload: any) => {
    res.body = payload
    return res
  })
  return res
}

function session(overrides: any = {}) {
  return {
    user: {
      id: 'u1',
      email: 'owner@test.dev',
      roles: ['OWNER'],
      businessId: 'b1',
      isPlatformAdmin: false,
      ...overrides,
    },
  }
}

// Simulates the exact composition used on the nine routes, e.g.:
// export default withSubscriptionCheck(requiresFeature('hasMenu')(baseHandler))
function runComposed(
  feature: string,
  sess: any,
  slim: any,
  rich: any,
  findUniqueError?: Error
) {
  mockFindUnique.mockImplementation((args: any) => {
    if (findUniqueError) return Promise.reject(findUniqueError)
    const hasInclude = !!(args as any)?.include
    const out = hasInclude ? rich : slim
    return Promise.resolve(out)
  })
  ;(getServerSession as jest.Mock).mockResolvedValue(sess)
  const handler = makeHandler()
  const composed = withSubscriptionCheck(requiresFeature(feature as any)(handler))
  const req = makeReq()
  const res = makeRes()
  return composed(req, res).then(() => ({ handler, res, calls: mockFindUnique.mock.calls }))
}

describe('WS-B Wave 1 — no-subscription / fail-open / onboarding probes', () => {
  beforeEach(() => {
    mockFindUnique = jest.fn()
    ;(getServerSession as jest.Mock).mockReset()
  })

  it('no subscription + no trial: subscription layer passes, commercial layer BLOCKS with 402 (no handler execution)', async () => {
    const { handler, res } = await runComposed('hasTables', session(), slimBusiness(), richBusiness())
    expect(res.statusCode).toBe(402)
    expect(res.body.error).toBe('Payment Required')
    expect(handler).not.toHaveBeenCalled()
  })

  it('valid trial (no subscription): commercial layer grants the trial plan; handler executes', async () => {
    const trialEndDate = new Date(Date.now() + 5 * 24 * 3600 * 1000)
    const { handler, res } = await runComposed(
      'hasTables',
      session(),
      slimBusiness({ trialEndDate }),
      richBusiness({ trialEndDate })
    )
    expect(res.statusCode).toBe(200)
    expect(handler).toHaveBeenCalledTimes(1)
  })

  it('expired trial: subscription layer BLOCKS with 402 trial_expired before the commercial layer', async () => {
    const trialEndDate = new Date(Date.now() - 10 * 24 * 3600 * 1000)
    const { handler, res } = await runComposed(
      'hasTables',
      session(),
      slimBusiness({ trialEndDate }),
      richBusiness({ trialEndDate })
    )
    expect(res.statusCode).toBe(402)
    expect(res.body.error).toBe('trial_expired')
    expect(handler).not.toHaveBeenCalled()
  })

  it('expired ACTIVE subscription: subscription layer BLOCKS with 402 subscription_expired', async () => {
    const { handler, res } = await runComposed(
      'hasTables',
      session(),
      slimBusiness({ subscriptions: [sub('ACTIVE', -10)] }),
      richBusiness({ subscriptions: [sub('ACTIVE', -10)] })
    )
    expect(res.statusCode).toBe(402)
    expect(res.body.error).toBe('subscription_expired')
    expect(handler).not.toHaveBeenCalled()
  })

  it('SUSPENDED subscription: subscription layer BLOCKS with 402 subscription_suspended', async () => {
    const { handler, res } = await runComposed(
      'hasTables',
      session(),
      slimBusiness({ subscriptions: [sub('SUSPENDED', 10)] }),
      richBusiness({ subscriptions: [sub('SUSPENDED', 10)] })
    )
    expect(res.statusCode).toBe(402)
    expect(res.body.error).toBe('subscription_suspended')
    expect(handler).not.toHaveBeenCalled()
  })

  it('PAST_DUE subscription: subscription layer BLOCKS with 402 payment_required', async () => {
    const { handler, res } = await runComposed(
      'hasTables',
      session(),
      slimBusiness({ subscriptions: [sub('PAST_DUE', -2)] }),
      richBusiness({ subscriptions: [sub('PAST_DUE', -2)] })
    )
    expect(res.statusCode).toBe(402)
    expect(res.body.error).toBe('payment_required')
    expect(handler).not.toHaveBeenCalled()
  })

  it('CANCELLED paid-through: passes both layers while in window', async () => {
    const { handler, res } = await runComposed(
      'hasTables',
      session(),
      slimBusiness({ subscriptions: [sub('CANCELLED', 5)] }),
      richBusiness({ subscriptions: [sub('CANCELLED', 5)] })
    )
    expect(res.statusCode).toBe(200)
    expect(handler).toHaveBeenCalledTimes(1)
  })

  it('GRACE_PERIOD: subscription layer passes (grace), commercial layer DENIES (policy is grace-fail-closed)', async () => {
    const { handler, res } = await runComposed(
      'hasTables',
      session(),
      slimBusiness({ subscriptions: [sub('GRACE_PERIOD', -1)] }),
      richBusiness({ subscriptions: [sub('GRACE_PERIOD', -1)] })
    )
    // Middleware's grace case passes; the commercial policy does not treat
    // GRACE_PERIOD as entitled, so the operation is still blocked at 402.
    expect(res.statusCode).toBe(402)
    expect(handler).not.toHaveBeenCalled()
  })

  it('infra error during subscription lookup: fail-open to the commercial layer, which FAILS CLOSED with 500 (handler never runs)', async () => {
    const { handler, res } = await runComposed('hasTables', session(), slimBusiness(), richBusiness(), new Error('db down'))
    expect(res.statusCode).toBe(500)
    expect(res.body.error).toBe('Internal Server Error')
    expect(handler).not.toHaveBeenCalled()
  })

  it('unauthenticated: subscription layer passes through; commercial layer returns 401 (auth decides)', async () => {
    const { handler, res } = await runComposed('hasTables', null, slimBusiness(), richBusiness())
    expect(res.statusCode).toBe(401)
    expect(res.body.error).toBe('Unauthorized')
    expect(handler).not.toHaveBeenCalled()
  })

  it('tenant isolation: business lookups are scoped to the session businessId', async () => {
    const { calls } = await runComposed(
      'hasTables',
      session({ businessId: 'tenant-A' }),
      slimBusiness(),
      richBusiness()
    )
    const scoped = calls.filter((c: any[]) => c[0]?.where?.id === 'tenant-A')
    expect(scoped.length).toBe(2)
    expect(calls.filter((c: any[]) => c[0]?.where?.id !== 'tenant-A').length).toBe(0)
  })

  it('insufficient feature entitlement: active subscription on a plan lacking the feature -> 402 with upgradePlan, handler never runs', async () => {
    const { handler, res } = await runComposed(
      'hasReservations', // requires PROFESSIONAL; business plan is STARTER
      session(),
      slimBusiness({ subscriptions: [sub('ACTIVE', 10)] }),
      richBusiness({ plan: { code: 'STARTER' }, subscriptions: [sub('ACTIVE', 10)] })
    )
    expect(res.statusCode).toBe(402)
    expect(res.body.error).toBe('Payment Required')
    expect(res.body.feature).toBe('hasReservations')
    expect(handler).not.toHaveBeenCalled()
  })

  it('no business linked (onboarding): subscription layer passes; commercial layer 400 no-business (handler never runs)', async () => {
    const { handler, res } = await runComposed('hasTables', session({ businessId: null }), slimBusiness(), richBusiness())
    expect(res.statusCode).toBe(400)
    expect(res.body.error).toBe('Bad Request')
    expect(handler).not.toHaveBeenCalled()
  })
})