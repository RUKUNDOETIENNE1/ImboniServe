/**
 * R1 hardening — self-promotion, mass assignment, alternate payload shapes and
 * remediation of legacy tenant accounts that hold the ADMIN role value.
 *
 * Exercises the real default exports of src/pages/api/staff/index.ts and
 * src/pages/api/staff/[id].ts behind the real requirePermission +
 * requiresFeature middleware. Only session, Prisma, bcrypt, the Redis rate
 * limiter and the security-event logger are mocked.
 */

import { getServerSession } from 'next-auth/next'

jest.mock('next-auth/next', () => ({ getServerSession: jest.fn() }))
jest.mock('@/pages/api/auth/[...nextauth]', () => ({ authOptions: {} }))
jest.mock('@/lib/middleware/rateLimit.redis', () => ({ withRateLimit: () => (handler: any) => handler }))
jest.mock('@/lib/services/security-event.service', () => ({ SecurityEventService: { log: jest.fn() } }))
jest.mock('bcryptjs', () => {
  const hash = jest.fn(async () => 'hashed-password')
  return { __esModule: true, default: { hash }, hash }
})
jest.mock('@/lib/prisma', () => ({
  prisma: {
    user: { findFirst: jest.fn(), findUnique: jest.fn(), create: jest.fn(), update: jest.fn() },
    staffRole: { findFirst: jest.fn(), findUnique: jest.fn() },
    userStaffRole: { findMany: jest.fn(), create: jest.fn(), deleteMany: jest.fn() },
    business: { findUnique: jest.fn() },
  },
}))

const { prisma } = require('@/lib/prisma')
const createHandler = require('@/pages/api/staff/index').default
const updateHandler = require('@/pages/api/staff/[id]').default
const mockedSession = getServerSession as jest.Mock

const BIZ = 'biz-A'
const OTHER_BIZ = 'biz-B'

type Target = { id: string; businessId: string; roles: string[]; isActive: boolean; isPlatformAdmin: boolean }
let target: Target
let otherBusinessUser: Target

const sessionFor = (roles: string[], id = 'actor-1', businessId: string | null = BIZ) => ({
  user: { id, email: `${id}@example.rw`, businessId, roles },
})

async function call(handler: any, opts: { method: string; body?: any; query?: any; session?: any }) {
  mockedSession.mockResolvedValue('session' in opts ? opts.session : sessionFor(['OWNER']))
  const req: any = {
    method: opts.method,
    body: opts.body ?? {},
    query: opts.query ?? {},
    headers: {},
    socket: { remoteAddress: '127.0.0.1' },
    url: '/api/staff',
  }
  const out = { status: 0, body: undefined as any }
  const res: any = {
    status: jest.fn((c: number) => ((out.status = c), res)),
    json: jest.fn((b: any) => ((out.body = b), res)),
    setHeader: jest.fn(),
  }
  await handler(req, res)
  return out
}
const put = (body: any, session?: any, id = target.id) =>
  call(updateHandler, { method: 'PUT', query: { id }, body, ...(session ? { session } : {}) })
const post = (body: any, session?: any) =>
  call(createHandler, { method: 'POST', body, ...(session ? { session } : {}) })

const validCreate = (over: any = {}) => ({
  name: 'Jane Staff',
  email: 'jane@example.rw',
  phone: '0788000001',
  password: 'S3cure-pass',
  role: 'CASHIER',
  ...over,
})

beforeEach(() => {
  jest.clearAllMocks()
  target = { id: 'staff-1', businessId: BIZ, roles: ['WAITER'], isActive: true, isPlatformAdmin: false }
  otherBusinessUser = { id: 'staff-b', businessId: OTHER_BIZ, roles: ['WAITER'], isActive: true, isPlatformAdmin: false }

  prisma.business.findUnique.mockResolvedValue({
    id: BIZ,
    plan: { code: 'PROFESSIONAL' },
    trialEndDate: null,
    subscriptions: [{ status: 'ACTIVE', startDate: new Date('2026-01-01'), endDate: new Date('2099-01-01') }],
  })
  prisma.user.findUnique.mockResolvedValue({ id: 'actor-1', email: 'a@example.rw', isActive: true, isPlatformAdmin: false })
  prisma.userStaffRole.findMany.mockResolvedValue([])
  prisma.userStaffRole.create.mockResolvedValue({})
  prisma.userStaffRole.deleteMany.mockResolvedValue({ count: 0 })
  prisma.staffRole.findFirst.mockResolvedValue(null)
  prisma.user.findFirst.mockImplementation(async (args: any) => {
    if (args?.where?.OR) return null
    const w = args?.where ?? {}
    return [target, otherBusinessUser].find((u) => u.id === w.id && u.businessId === w.businessId) ?? null
  })
  prisma.user.create.mockImplementation(async ({ data }: any) => ({ id: 'new-1', ...data }))
  prisma.user.update.mockImplementation(async ({ where, data }: any) => ({
    id: where.id,
    name: 'n',
    email: 'e@example.rw',
    phone: 'p',
    roles: data.roles ?? target.roles,
    isActive: data.isActive ?? true,
    primaryBranchId: null,
  }))
})

const noWrites = () => {
  expect(prisma.user.create).not.toHaveBeenCalled()
  expect(prisma.user.update).not.toHaveBeenCalled()
  expect(prisma.userStaffRole.create).not.toHaveBeenCalled()
  expect(prisma.userStaffRole.deleteMany).not.toHaveBeenCalled()
}

describe('Self-promotion is impossible through staff management', () => {
  beforeEach(() => {
    target = { id: 'actor-1', businessId: BIZ, roles: ['MANAGER'], isActive: true, isPlatformAdmin: false }
  })

  it('a MANAGER cannot promote themselves to OWNER', async () => {
    const r = await put({ role: 'OWNER' }, sessionFor(['MANAGER']), 'actor-1')
    expect(r.status).toBe(403)
    noWrites()
  })

  it('a MANAGER cannot promote themselves to ADMIN', async () => {
    const r = await put({ role: 'ADMIN' }, sessionFor(['MANAGER']), 'actor-1')
    expect(r.status).toBe(400)
    noWrites()
  })

  it('an OWNER cannot give themselves ADMIN', async () => {
    target.roles = ['OWNER']
    const r = await put({ role: 'ADMIN' }, sessionFor(['OWNER']), 'actor-1')
    expect(r.status).toBe(400)
    noWrites()
  })

  it('a MANAGER cannot change their own role to any different role (even a permitted one)', async () => {
    const r = await put({ role: 'CASHIER' }, sessionFor(['MANAGER']), 'actor-1')
    expect(r.status).toBe(403)
    expect(r.body.code).toBe('SELF_ROLE_CHANGE_FORBIDDEN')
    noWrites()
  })

  it('a MANAGER cannot attach a custom role to themselves', async () => {
    prisma.staffRole.findFirst.mockResolvedValue({ id: 'role-own', permissions: { settings: { manage: true } } })
    const r = await put({ customRoleId: 'role-own' }, sessionFor(['MANAGER']), 'actor-1')
    expect(r.status).toBe(403)
    expect(r.body.code).toBe('SELF_ROLE_CHANGE_FORBIDDEN')
    noWrites()
  })

  it('self-edits that do not change roles still work (name / phone / re-submitting the held role)', async () => {
    const r1 = await put({ name: 'New Name' }, sessionFor(['MANAGER']), 'actor-1')
    expect(r1.status).toBe(200)
    const r2 = await put({ name: 'New Name', role: 'MANAGER' }, sessionFor(['MANAGER']), 'actor-1')
    expect(r2.status).toBe(200)
  })
})

describe('Cross-business user modification is impossible', () => {
  it('OWNER of business A cannot read-modify a user of business B (404, no write)', async () => {
    const r = await put({ role: 'CASHIER' }, sessionFor(['OWNER']), 'staff-b')
    expect(r.status).toBe(404)
    noWrites()
  })

  it('OWNER of business A cannot deactivate a user of business B', async () => {
    const r = await call(updateHandler, { method: 'DELETE', query: { id: 'staff-b' } })
    expect(r.status).toBe(404)
    noWrites()
  })

  it('the target lookup is always scoped by the SESSION business, never a body/query value', async () => {
    await call(updateHandler, {
      method: 'PUT',
      query: { id: 'staff-b', businessId: OTHER_BIZ },
      body: { businessId: OTHER_BIZ, role: 'CASHIER' },
    })
    const lookup = prisma.user.findFirst.mock.calls[0][0]
    expect(lookup.where).toEqual({ id: 'staff-b', businessId: BIZ })
    noWrites()
  })
})

describe('Mass assignment and alternate payload shapes cannot carry platform authority', () => {
  it('PUT never persists isPlatformAdmin / roles / businessId supplied in the body', async () => {
    const r = await put({
      name: 'Renamed',
      role: 'CASHIER',
      isPlatformAdmin: true,
      roles: ['ADMIN'],
      businessId: OTHER_BIZ,
      password: 'x',
    })
    expect(r.status).toBe(200)
    const data = prisma.user.update.mock.calls[0][0].data
    expect(Object.keys(data).sort()).toEqual(['name', 'roles'])
    expect(data.roles).toEqual(['CASHIER'])
    expect(data).not.toHaveProperty('isPlatformAdmin')
    expect(data).not.toHaveProperty('businessId')
  })

  it('POST never persists isPlatformAdmin and writes exactly the validated single role', async () => {
    const r = await post(validCreate({ isPlatformAdmin: true, roles: ['ADMIN', 'OWNER'], businessId: OTHER_BIZ }))
    expect(r.status).toBe(201)
    const data = prisma.user.create.mock.calls[0][0].data
    expect(data.roles).toEqual(['CASHIER'])
    expect(data.businessId).toBe(BIZ)
    expect(data).not.toHaveProperty('isPlatformAdmin')
  })

  it.each([
    ['roles array with ADMIN and no role', { role: undefined, roles: ['ADMIN'] }],
    ['role array containing a valid role and ADMIN', { role: ['CASHIER', 'ADMIN'] }],
    ['case variant', { role: 'admin' }],
    ['whitespace padded', { role: ' ADMIN ' }],
    ['unicode lookalike', { role: 'ADMİN' }],
    ['SUPPLIER', { role: 'SUPPLIER' }],
    ['SUPERVISOR', { role: 'SUPERVISOR' }],
    ['prototype key', { role: '__proto__' }],
  ])('POST rejects %s without writing', async (_l, over) => {
    const r = await post(validCreate(over))
    expect([400]).toContain(r.status)
    noWrites()
  })

  it.each([
    ['role array', { role: ['ADMIN'] }],
    ['case variant', { role: 'admin' }],
    ['whitespace padded', { role: ' ADMIN ' }],
    ['SUPERVISOR', { role: 'SUPERVISOR' }],
  ])('PUT rejects %s without writing', async (_l, body) => {
    const r = await put(body)
    expect(r.status).toBe(400)
    noWrites()
  })
})

describe('Legacy tenant accounts that hold the ADMIN role value (flag false) can be remediated by their tenant', () => {
  beforeEach(() => {
    target.roles = ['ADMIN']
    target.isPlatformAdmin = false
  })

  it('OWNER may demote the legacy tenant ADMIN to a tenant role', async () => {
    const r = await put({ role: 'MANAGER' })
    expect(r.status).toBe(200)
    expect(prisma.user.update.mock.calls[0][0].data.roles).toEqual(['MANAGER'])
  })

  it('OWNER may deactivate the legacy tenant ADMIN', async () => {
    const r = await call(updateHandler, { method: 'DELETE', query: { id: 'staff-1' } })
    expect(r.status).toBe(200)
  })

  it('re-submitting ADMIN unchanged does not rewrite the roles (and cannot be used to re-grant it)', async () => {
    const r = await put({ name: 'Edited', role: 'ADMIN' })
    expect(r.status).toBe(200)
    expect(prisma.user.update.mock.calls[0][0].data).toEqual({ name: 'Edited' })
  })

  it('but ADMIN still cannot be newly granted to anyone', async () => {
    target.roles = ['WAITER']
    const r = await put({ role: 'ADMIN' })
    expect(r.status).toBe(400)
    noWrites()
  })
})
