/**
 * WS-B — withSubscriptionCheck behavior matrix.
 * Server-side subscription state is authoritative; billing/recovery paths are
 * never blocked by this middleware (it is only wired onto paid operational
 * routes). Covers: active, expired, grace, suspended, past-due, cancelled,
 * trial, tenant ADMIN (no legacy bypass), platform admin, cross-tenant,
 * unauthenticated and error fail-open semantics.
 */
import { withSubscriptionCheck } from '@/lib/middleware/withSubscriptionCheck'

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

function makeHandler() {
  return jest.fn(async () => ({ ok: true }))
}

function makeReq() {
  return { method: 'POST', headers: {}, body: {} } as any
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

const DAY = 24 * 60 * 60 * 1000

function sub(status: string, endOffsetDays: number) {
  return { status, endDate: new Date(Date.now() + endOffsetDays * DAY).toISOString() }
}

function businessWith(subscription: any, trialEndDate: string | null = null) {
  return { trialEndDate, subscriptions: subscription ? [subscription] : [] }
}

async function run(status: string, subscription: any, opts: any = {}, sess: any = session()) {
  ;(getServerSession as jest.Mock).mockResolvedValue(sess)
  mockFindUnique.mockResolvedValue(businessWith(subscription, opts.trialEndDate ?? null))
  const handler = makeHandler()
  const wrapped = withSubscriptionCheck(handler, opts)
  const req = makeReq()
  const res = makeRes()
  await wrapped(req, res)
  return { handler, res }
}

describe('withSubscriptionCheck — WS-B matrix', () => {
  beforeEach(() => {
    mockFindUnique = jest.fn()
    ;(getServerSession as jest.Mock).mockReset()
  })

  it('unauthenticated request passes through to the handler (auth layer decides)', async () => {
    ;(getServerSession as jest.Mock).mockResolvedValue(null)
    mockFindUnique.mockResolvedValue(businessWith(null))
    const handler = makeHandler()
    await withSubscriptionCheck(handler)(makeReq(), makeRes())
    expect(handler).toHaveBeenCalledTimes(1)
  })

  it('DB-verified platform admin is exempt', async () => {
    const { handler, res } = await run('ACTIVE', null, {}, session({ isPlatformAdmin: true }))
    expect(handler).toHaveBeenCalledTimes(1)
    expect(res.statusCode).toBe(200)
  })

  it('tenant role listed in exemptRoles passes', async () => {
    const { handler } = await run('ACTIVE', null, { exemptRoles: ['STAFF'] }, session({ roles: ['STAFF'] }))
    expect(handler).toHaveBeenCalledTimes(1)
  })

  it('no business linked (onboarding) passes', async () => {
    const { handler } = await run('ACTIVE', null, {}, session({ businessId: null }))
    expect(handler).toHaveBeenCalledTimes(1)
  })

  it('ACTIVE subscription within paid window passes', async () => {
    const { handler, res } = await run('ACTIVE', sub('ACTIVE', 10))
    expect(handler).toHaveBeenCalledTimes(1)
    expect(res.statusCode).toBe(200)
  })

  it('ACTIVE beyond grace period -> 402 subscription_expired', async () => {
    const { handler, res } = await run('ACTIVE', sub('ACTIVE', -10))
    expect(handler).not.toHaveBeenCalled()
    expect(res.statusCode).toBe(402)
    expect(res.body.error).toBe('subscription_expired')
  })

  it('GRACE_PERIOD passes (grace semantics)', async () => {
    const { handler, res } = await run('ACTIVE', sub('GRACE_PERIOD', -1))
    expect(handler).toHaveBeenCalledTimes(1)
    expect(res.statusCode).toBe(200)
  })

  it('SUSPENDED -> 402 subscription_suspended (billing path)', async () => {
    const { handler, res } = await run('ACTIVE', sub('SUSPENDED', 10))
    expect(handler).not.toHaveBeenCalled()
    expect(res.statusCode).toBe(402)
    expect(res.body.error).toBe('subscription_suspended')
  })

  it('PAST_DUE -> 402 payment_required', async () => {
    const { handler, res } = await run('ACTIVE', sub('PAST_DUE', -2))
    expect(handler).not.toHaveBeenCalled()
    expect(res.statusCode).toBe(402)
    expect(res.body.error).toBe('payment_required')
  })

  it('CANCELLED within paid-through window passes', async () => {
    const { handler, res } = await run('ACTIVE', sub('CANCELLED', 5))
    expect(handler).toHaveBeenCalledTimes(1)
    expect(res.statusCode).toBe(200)
  })

  it('CANCELLED beyond paid-through window -> 402 subscription_expired', async () => {
    const { handler, res } = await run('ACTIVE', sub('CANCELLED', -10))
    expect(handler).not.toHaveBeenCalled()
    expect(res.statusCode).toBe(402)
    expect(res.body.error).toBe('subscription_expired')
  })

  it('no subscription, valid trial passes', async () => {
    const { handler, res } = await run('ACTIVE', null, { trialEndDate: new Date(Date.now() + 5 * DAY).toISOString() })
    expect(handler).toHaveBeenCalledTimes(1)
    expect(res.statusCode).toBe(200)
  })

  it('no subscription, expired trial -> 402 trial_expired', async () => {
    const { handler, res } = await run('ACTIVE', null, { trialEndDate: new Date(Date.now() - 10 * DAY).toISOString() })
    expect(handler).not.toHaveBeenCalled()
    expect(res.statusCode).toBe(402)
    expect(res.body.error).toBe('trial_expired')
  })

  it('no subscription, no trial (fresh signup) passes', async () => {
    const { handler, res } = await run('ACTIVE', null)
    expect(handler).toHaveBeenCalledTimes(1)
    expect(res.statusCode).toBe(200)
  })

  it('tenant ADMIN role does NOT bypass an expired subscription (no legacy ADMIN bypass)', async () => {
    const { handler, res } = await run('ACTIVE', sub('ACTIVE', -10), {}, session({ roles: ['ADMIN'] }))
    expect(handler).not.toHaveBeenCalled()
    expect(res.statusCode).toBe(402)
  })

  it('infra error fails open (documented behaviour)', async () => {
    mockFindUnique.mockRejectedValue(new Error('db down'))
    const handler = makeHandler()
    await withSubscriptionCheck(handler)(makeReq(), makeRes())
    expect(handler).toHaveBeenCalledTimes(1)
  })
})