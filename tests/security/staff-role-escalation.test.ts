/**
 * Remediation 1 — Tenant role escalation prevention (staff APIs)
 *
 * Exercises the real default exports of:
 *   - src/pages/api/staff/index.ts   (POST create)
 *   - src/pages/api/staff/[id].ts    (PUT update, DELETE deactivate)
 * through the real requirePermission middleware, the real requiresFeature
 * gate and the real permission matrix. Only the session, Prisma, bcrypt, the
 * Redis rate limiter and the security-event logger are mocked.
 *
 * Proves:
 *   1. Tenant staff APIs accept only an explicit tenant-role allow-list; ADMIN
 *      and every other platform/unknown/malformed value is rejected before any
 *      database write (create AND update).
 *   2. customRoleId must resolve to an active custom role owned by the
 *      caller's business; the business is derived from the session, never the
 *      request. Validation precedes every write (no partial effects).
 *   3. Partial updates keep working; every role-related change is validated.
 *   4. A tenant user cannot modify a platform ADMIN account through the staff
 *      update/deactivate branches.
 *   5. Legitimate tenant staff workflows are unchanged.
 */

import { getServerSession } from 'next-auth/next'

jest.mock('next-auth/next', () => ({ getServerSession: jest.fn() }))
jest.mock('@/pages/api/auth/[...nextauth]', () => ({ authOptions: {} }))
jest.mock('@/lib/middleware/rateLimit.redis', () => ({
  withRateLimit: () => (handler: any) => handler,
}))
jest.mock('@/lib/services/security-event.service', () => ({
  SecurityEventService: { log: jest.fn() },
}))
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
const { SecurityEventService } = require('@/lib/services/security-event.service')
const createHandler = require('@/pages/api/staff/index').default
const updateHandler = require('@/pages/api/staff/[id]').default

const mockedSession = getServerSession as jest.Mock

const BIZ = 'biz-1'
const OTHER_BIZ = 'biz-2'

type Role = { id: string; businessId: string | null; isActive: boolean }
const ROLE_TABLE: Role[] = [
  { id: 'role-own', businessId: BIZ, isActive: true },
  { id: 'role-other', businessId: OTHER_BIZ, isActive: true },
  { id: 'role-global', businessId: null, isActive: true },
  { id: 'role-inactive', businessId: BIZ, isActive: false },
]

type Target = { id: string; businessId: string; roles: string[]; isActive: boolean; isPlatformAdmin?: boolean }
let target: Target

function sessionFor(roles: string[], businessId: string | null = BIZ) {
  return { user: { id: 'actor-1', email: 'actor@example.rw', businessId, roles } }
}

async function call(
  handler: any,
  opts: { method: string; body?: any; query?: any; session?: any }
): Promise<{ status: number; body: any }> {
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
    status: jest.fn((code: number) => {
      out.status = code
      return res
    }),
    json: jest.fn((b: any) => {
      out.body = b
      return res
    }),
    setHeader: jest.fn(),
  }
  await handler(req, res)
  return out
}

const validCreate = (over: any = {}) => ({
  name: 'Jane Staff',
  email: 'jane@example.rw',
  phone: '0788000001',
  password: 'S3cure-pass',
  role: 'CASHIER',
  ...over,
})

function expectNoStaffWrites() {
  expect(prisma.user.create).not.toHaveBeenCalled()
  expect(prisma.user.update).not.toHaveBeenCalled()
  expect(prisma.userStaffRole.create).not.toHaveBeenCalled()
  expect(prisma.userStaffRole.deleteMany).not.toHaveBeenCalled()
}

beforeEach(() => {
  jest.clearAllMocks()
  target = { id: 'staff-1', businessId: BIZ, roles: ['WAITER'], isActive: true }

  prisma.business.findUnique.mockResolvedValue({
    id: BIZ,
    plan: { code: 'PROFESSIONAL' },
    trialEndDate: null,
    subscriptions: [{ status: 'ACTIVE', startDate: new Date('2026-01-01'), endDate: new Date('2099-01-01') }],
  })
  // Actor identity probe (verifyPlatformAdmin): by default the actor is an ordinary tenant user.
  prisma.user.findUnique.mockResolvedValue({ id: 'actor-1', email: 'actor@example.rw', isActive: true, isPlatformAdmin: false })
  prisma.userStaffRole.findMany.mockResolvedValue([])
  prisma.userStaffRole.create.mockResolvedValue({})
  prisma.userStaffRole.deleteMany.mockResolvedValue({ count: 0 })

  prisma.user.findFirst.mockImplementation(async (args: any) => {
    if (args?.where?.OR) return null // email/phone uniqueness probe on create
    const w = args?.where ?? {}
    return w.id === target.id && w.businessId === target.businessId ? target : null
  })
  prisma.user.create.mockImplementation(async ({ data }: any) => ({
    id: 'new-1',
    name: data.name,
    email: data.email,
    phone: data.phone,
    roles: data.roles,
    isActive: true,
    lastLoginAt: null,
    primaryBranchId: data.primaryBranchId ?? null,
  }))
  prisma.user.update.mockImplementation(async ({ where, data }: any) => ({
    id: where.id,
    name: 'n',
    email: 'e@example.rw',
    phone: 'p',
    roles: data.roles ?? target.roles,
    isActive: data.isActive ?? true,
    primaryBranchId: null,
  }))

  // Emulates a real lookup: honours every filter the caller supplies.
  prisma.staffRole.findFirst.mockImplementation(async (args: any) => {
    const w = args?.where ?? {}
    return (
      ROLE_TABLE.find(
        (r) =>
          r.id === w.id &&
          (w.businessId === undefined || r.businessId === w.businessId) &&
          (w.isActive === undefined || r.isActive === w.isActive)
      ) ?? null
    )
  })
  prisma.staffRole.findUnique.mockImplementation(async (args: any) =>
    ROLE_TABLE.find((r) => r.id === args?.where?.id) ?? null
  )
})

// ─────────────────────────────────────────────────────────────────────────────
// CREATE — POST /api/staff
// ─────────────────────────────────────────────────────────────────────────────

describe('POST /api/staff — role allow-list', () => {
  it.each(['MANAGER', 'CASHIER', 'FRONT_DESK', 'WAITER', 'KITCHEN_MANAGER'])(
    'OWNER creates staff with permitted tenant role %s',
    async (role) => {
      const r = await call(createHandler, { method: 'POST', body: validCreate({ role }) })
      expect(r.status).toBe(201)
      expect(prisma.user.create).toHaveBeenCalledTimes(1)
      const data = prisma.user.create.mock.calls[0][0].data
      expect(data.roles).toEqual([role])
      expect(data.businessId).toBe(BIZ)
    }
  )

  it('OWNER may still create another OWNER (existing behaviour preserved)', async () => {
    const r = await call(createHandler, { method: 'POST', body: validCreate({ role: 'OWNER' }) })
    expect(r.status).toBe(201)
    expect(prisma.user.create.mock.calls[0][0].data.roles).toEqual(['OWNER'])
  })

  it('MANAGER creates staff with a permitted tenant role', async () => {
    const r = await call(createHandler, {
      method: 'POST',
      body: validCreate({ role: 'WAITER' }),
      session: sessionFor(['MANAGER']),
    })
    expect(r.status).toBe(201)
    expect(prisma.user.create.mock.calls[0][0].data.roles).toEqual(['WAITER'])
  })

  it('MANAGER still cannot create an OWNER (existing guard preserved)', async () => {
    const r = await call(createHandler, {
      method: 'POST',
      body: validCreate({ role: 'OWNER' }),
      session: sessionFor(['MANAGER']),
    })
    expect(r.status).toBe(403)
    expectNoStaffWrites()
  })

  it('OWNER attempting to create ADMIN is rejected before any write', async () => {
    const r = await call(createHandler, { method: 'POST', body: validCreate({ role: 'ADMIN' }) })
    expect(r.status).toBe(400)
    expectNoStaffWrites()
  })

  it('MANAGER attempting to create ADMIN is rejected before any write', async () => {
    const r = await call(createHandler, {
      method: 'POST',
      body: validCreate({ role: 'ADMIN' }),
      session: sessionFor(['MANAGER']),
    })
    expect(r.status).toBe(400)
    expectNoStaffWrites()
  })

  it.each(['SUPPLIER', 'SUPERVISOR', 'CEO', 'admin', 'Admin', 'ADMIN ', ' ADMIN', 'ADMIN\n', 'owner'])(
    'other non-assignable or unknown role %j is rejected',
    async (role) => {
      const r = await call(createHandler, { method: 'POST', body: validCreate({ role }) })
      expect(r.status).toBe(400)
      expectNoStaffWrites()
    }
  )

  it.each([
    ['empty string', ''],
    ['null', null],
    ['number', 7],
    ['array holding ADMIN', ['ADMIN']],
    ['object', { role: 'ADMIN' }],
    ['boolean', true],
  ])('malformed role (%s) is rejected', async (_label, role) => {
    const r = await call(createHandler, { method: 'POST', body: validCreate({ role }) })
    expect(r.status).toBe(400)
    expectNoStaffWrites()
  })

  it('missing role is still rejected (existing contract)', async () => {
    const body = validCreate()
    delete (body as any).role
    const r = await call(createHandler, { method: 'POST', body })
    expect(r.status).toBe(400)
    expectNoStaffWrites()
  })

  it('records an attempted escalation in the existing security event log', async () => {
    await call(createHandler, { method: 'POST', body: validCreate({ role: 'ADMIN' }) })
    expect(SecurityEventService.log).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'actor-1', eventType: 'PERMISSION_DENIED' })
    )
  })

  it('role is validated even when other fields change (custom role cannot launder ADMIN)', async () => {
    const r = await call(createHandler, {
      method: 'POST',
      body: validCreate({ role: 'ADMIN', customRoleId: 'role-own' }),
    })
    expect(r.status).toBe(400)
    expectNoStaffWrites()
  })

  it('a caller without staff.manage is still denied (existing permission preserved)', async () => {
    const r = await call(createHandler, {
      method: 'POST',
      body: validCreate(),
      session: sessionFor(['CASHIER']),
    })
    expect(r.status).toBe(403)
    expectNoStaffWrites()
  })

  it('unauthenticated request is denied', async () => {
    const r = await call(createHandler, { method: 'POST', body: validCreate(), session: null })
    expect(r.status).toBe(401)
    expectNoStaffWrites()
  })
})

describe('POST /api/staff — custom role ownership', () => {
  it('assigns a valid custom role from the same business', async () => {
    const r = await call(createHandler, {
      method: 'POST',
      body: validCreate({ customRoleId: 'role-own' }),
    })
    expect(r.status).toBe(201)
    expect(prisma.userStaffRole.create).toHaveBeenCalledWith({
      data: { userId: 'new-1', staffRoleId: 'role-own', businessId: BIZ },
    })
  })

  it('rejects a custom role belonging to another business — nothing is created', async () => {
    const r = await call(createHandler, {
      method: 'POST',
      body: validCreate({ customRoleId: 'role-other' }),
    })
    expect(r.status).toBe(400)
    expectNoStaffWrites()
  })

  it('rejects a nonexistent custom role — nothing is created', async () => {
    const r = await call(createHandler, {
      method: 'POST',
      body: validCreate({ customRoleId: 'does-not-exist' }),
    })
    expect(r.status).toBe(400)
    expectNoStaffWrites()
  })

  it('answers identically for foreign and nonexistent roles (no existence oracle)', async () => {
    const foreign = await call(createHandler, { method: 'POST', body: validCreate({ customRoleId: 'role-other' }) })
    const missing = await call(createHandler, { method: 'POST', body: validCreate({ customRoleId: 'nope' }) })
    expect(foreign.status).toBe(missing.status)
    expect(foreign.body).toEqual(missing.body)
  })

  it('rejects a role with no business association (ambiguous ownership fails closed)', async () => {
    const r = await call(createHandler, {
      method: 'POST',
      body: validCreate({ customRoleId: 'role-global' }),
    })
    expect(r.status).toBe(400)
    expectNoStaffWrites()
  })

  it('rejects an inactive custom role', async () => {
    const r = await call(createHandler, {
      method: 'POST',
      body: validCreate({ customRoleId: 'role-inactive' }),
    })
    expect(r.status).toBe(400)
    expectNoStaffWrites()
  })

  it.each([
    ['number', 5],
    ['object', { id: 'role-own' }],
    ['array', ['role-own']],
    ['boolean', true],
  ])('rejects a malformed customRoleId (%s)', async (_label, customRoleId) => {
    const r = await call(createHandler, { method: 'POST', body: validCreate({ customRoleId }) })
    expect(r.status).toBe(400)
    expectNoStaffWrites()
  })

  it.each([
    ['undefined', undefined],
    ['null', null],
    ['empty string', ''],
  ])('treats customRoleId %s as "no custom role" (existing contract)', async (_label, customRoleId) => {
    const r = await call(createHandler, { method: 'POST', body: validCreate({ customRoleId }) })
    expect(r.status).toBe(201)
    expect(prisma.userStaffRole.create).not.toHaveBeenCalled()
  })

  it('ignores a client-supplied businessId: user is created in the session business', async () => {
    const r = await call(createHandler, {
      method: 'POST',
      body: validCreate({ businessId: OTHER_BIZ }),
    })
    expect(r.status).toBe(201)
    expect(prisma.user.create.mock.calls[0][0].data.businessId).toBe(BIZ)
  })

  it('a client-supplied businessId cannot be used to borrow another business\'s role', async () => {
    const r = await call(createHandler, {
      method: 'POST',
      body: validCreate({ businessId: OTHER_BIZ, customRoleId: 'role-other' }),
    })
    expect(r.status).toBe(400)
    expectNoStaffWrites()
    // the ownership lookup was scoped to the SESSION business
    for (const [args] of prisma.staffRole.findFirst.mock.calls) {
      expect(args.where.businessId).toBe(BIZ)
    }
  })

  it('built-in role plus owned custom role is the supported combination', async () => {
    const r = await call(createHandler, {
      method: 'POST',
      body: validCreate({ role: 'WAITER', customRoleId: 'role-own' }),
    })
    expect(r.status).toBe(201)
    expect(prisma.user.create.mock.calls[0][0].data.roles).toEqual(['WAITER'])
    expect(prisma.userStaffRole.create).toHaveBeenCalledTimes(1)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// UPDATE — PUT /api/staff/[id]
// ─────────────────────────────────────────────────────────────────────────────

const put = (body: any, session?: any) =>
  call(updateHandler, {
    method: 'PUT',
    query: { id: 'staff-1' },
    body,
    ...(session !== undefined ? { session } : {}),
  })

describe('PUT /api/staff/[id] — role allow-list', () => {
  it.each(['MANAGER', 'CASHIER', 'FRONT_DESK', 'KITCHEN_MANAGER'])(
    'OWNER updates staff to permitted tenant role %s',
    async (role) => {
      const r = await put({ role })
      expect(r.status).toBe(200)
      expect(prisma.user.update.mock.calls[0][0].data.roles).toEqual([role])
    }
  )

  it('MANAGER updates staff to a permitted tenant role', async () => {
    const r = await put({ role: 'CASHIER' }, sessionFor(['MANAGER']))
    expect(r.status).toBe(200)
    expect(prisma.user.update.mock.calls[0][0].data.roles).toEqual(['CASHIER'])
  })

  it('OWNER updating staff to ADMIN is rejected before any write', async () => {
    const r = await put({ role: 'ADMIN' })
    expect(r.status).toBe(400)
    expectNoStaffWrites()
  })

  it('MANAGER updating staff to ADMIN is rejected before any write', async () => {
    const r = await put({ role: 'ADMIN' }, sessionFor(['MANAGER']))
    expect(r.status).toBe(400)
    expectNoStaffWrites()
  })

  it.each(['SUPPLIER', 'SUPERVISOR', 'CEO', 'admin', 'ADMIN ', 'owner'])(
    'other non-assignable or unknown role %j is rejected',
    async (role) => {
      const r = await put({ role })
      expect(r.status).toBe(400)
      expectNoStaffWrites()
    }
  )

  it.each([
    ['empty string', ''],
    ['null', null],
    ['number', 7],
    ['array holding ADMIN', ['ADMIN']],
    ['object', { role: 'ADMIN' }],
    ['boolean', false],
  ])('malformed role (%s) is rejected rather than silently ignored', async (_label, role) => {
    const r = await put({ role, name: 'Changed' })
    expect(r.status).toBe(400)
    expectNoStaffWrites()
  })

  it('MANAGER still cannot assign OWNER or modify the Owner (existing guards preserved)', async () => {
    const assign = await put({ role: 'OWNER' }, sessionFor(['MANAGER']))
    expect(assign.status).toBe(403)
    target.roles = ['OWNER']
    const modify = await put({ name: 'x' }, sessionFor(['MANAGER']))
    expect(modify.status).toBe(403)
    expectNoStaffWrites()
  })

  it('role plus customRoleId conflict: ADMIN + valid custom role is rejected, nothing written', async () => {
    const r = await put({ role: 'ADMIN', customRoleId: 'role-own' })
    expect(r.status).toBe(400)
    expectNoStaffWrites()
  })

  it('a rejected role change blocks other field changes in the same request', async () => {
    const r = await put({ role: 'ADMIN', name: 'Renamed', isActive: true, phone: '0788999999' })
    expect(r.status).toBe(400)
    expectNoStaffWrites()
  })

  it('unauthenticated request is denied', async () => {
    const r = await put({ role: 'CASHIER' }, null)
    expect(r.status).toBe(401)
    expectNoStaffWrites()
  })
})

describe('PUT /api/staff/[id] — partial updates and unchanged roles', () => {
  it('omitting role leaves roles untouched (name only)', async () => {
    const r = await put({ name: 'New Name' })
    expect(r.status).toBe(200)
    const data = prisma.user.update.mock.calls[0][0].data
    expect(data.name).toBe('New Name')
    expect('roles' in data).toBe(false)
    expect(prisma.userStaffRole.deleteMany).not.toHaveBeenCalled()
    expect(prisma.userStaffRole.create).not.toHaveBeenCalled()
  })

  it('omitting role works for isActive / phone / branch changes', async () => {
    const r = await put({ isActive: false, phone: '0788111222', branchId: 'branch-1' })
    expect(r.status).toBe(200)
    const data = prisma.user.update.mock.calls[0][0].data
    expect(data.isActive).toBe(false)
    expect(data.phone).toBe('0788111222')
    expect('roles' in data).toBe(false)
  })

  it('re-submitting the current allow-listed role is accepted', async () => {
    const r = await put({ role: 'WAITER', name: 'Same Role' })
    expect(r.status).toBe(200)
    expect(prisma.user.update.mock.calls[0][0].data.roles).toEqual(['WAITER'])
  })

  it('the staff edit form re-sends the existing role: a legacy non-allow-listed role is left unchanged, not rewritten', async () => {
    target.roles = ['SUPERVISOR']
    const r = await put({ role: 'SUPERVISOR', name: 'Edited', customRoleId: '' })
    expect(r.status).toBe(200)
    const data = prisma.user.update.mock.calls[0][0].data
    expect(data.name).toBe('Edited')
    expect('roles' in data).toBe(false)
  })

  it('an existing role the user does not hold cannot be introduced by re-submission', async () => {
    target.roles = ['SUPERVISOR']
    const r = await put({ role: 'SUPPLIER' })
    expect(r.status).toBe(400)
    expectNoStaffWrites()
  })

  it('password reset and other existing branches keep working for ordinary staff', async () => {
    const r = await put({ newPassword: 'N3w-secret-pass' })
    expect(r.status).toBe(200)
    expect(prisma.user.update.mock.calls[0][0].data.password).toBe('hashed-password')
  })
})

describe('PUT /api/staff/[id] — custom role ownership', () => {
  it('assigns a valid custom role from the same business (replaces prior assignment)', async () => {
    const r = await put({ customRoleId: 'role-own' })
    expect(r.status).toBe(200)
    expect(prisma.userStaffRole.deleteMany).toHaveBeenCalledWith({
      where: { userId: 'staff-1', businessId: BIZ },
    })
    expect(prisma.userStaffRole.create).toHaveBeenCalledWith({
      data: { userId: 'staff-1', staffRoleId: 'role-own', businessId: BIZ },
    })
  })

  it.each([
    ['another business', 'role-other'],
    ['nonexistent', 'does-not-exist'],
    ['no business association', 'role-global'],
    ['inactive', 'role-inactive'],
  ])('rejects a custom role: %s — no partial effects, even alongside valid changes', async (_label, customRoleId) => {
    const r = await put({ customRoleId, name: 'Valid change', role: 'CASHIER' })
    expect(r.status).toBe(400)
    expectNoStaffWrites()
  })

  it('answers identically for foreign and nonexistent roles (no existence oracle)', async () => {
    const foreign = await put({ customRoleId: 'role-other' })
    const missing = await put({ customRoleId: 'nope' })
    expect(foreign.status).toBe(missing.status)
    expect(foreign.body).toEqual(missing.body)
  })

  it.each([
    ['number', 5],
    ['object', { id: 'role-own' }],
    ['array', ['role-own']],
    ['boolean', true],
  ])('rejects a malformed customRoleId (%s)', async (_label, customRoleId) => {
    const r = await put({ customRoleId })
    expect(r.status).toBe(400)
    expectNoStaffWrites()
  })

  it.each([
    ['null', null],
    ['empty string', ''],
  ])('customRoleId %s clears the custom role (existing contract)', async (_label, customRoleId) => {
    const r = await put({ customRoleId })
    expect(r.status).toBe(200)
    expect(prisma.userStaffRole.deleteMany).toHaveBeenCalledTimes(1)
    expect(prisma.userStaffRole.create).not.toHaveBeenCalled()
  })

  it('omitting customRoleId leaves custom assignments untouched', async () => {
    const r = await put({ name: 'x' })
    expect(r.status).toBe(200)
    expect(prisma.userStaffRole.deleteMany).not.toHaveBeenCalled()
  })

  it('a client-supplied businessId cannot redirect the target lookup or the role ownership check', async () => {
    const r = await put({ businessId: OTHER_BIZ, customRoleId: 'role-other' })
    expect(r.status).toBe(400)
    expectNoStaffWrites()
    for (const [args] of prisma.staffRole.findFirst.mock.calls) {
      expect(args.where.businessId).toBe(BIZ)
    }
    for (const [args] of prisma.user.findFirst.mock.calls) {
      if (args.where.id) expect(args.where.businessId).toBe(BIZ)
    }
  })

  it('a staff member of another business is not reachable (404) even if the body names that business', async () => {
    target = { id: 'staff-1', businessId: OTHER_BIZ, roles: ['WAITER'], isActive: true }
    const r = await put({ businessId: OTHER_BIZ, role: 'CASHIER' })
    expect(r.status).toBe(404)
    expectNoStaffWrites()
  })
})

describe('Platform ADMIN accounts (User.isPlatformAdmin) are not manageable through tenant staff management', () => {
  beforeEach(() => {
    target.roles = ['ADMIN']
    target.isPlatformAdmin = true
  })

  it('MANAGER cannot reset the password of a platform ADMIN in the tenant', async () => {
    const r = await put({ newPassword: 'Takeover-pass-1' }, sessionFor(['MANAGER']))
    expect(r.status).toBe(403)
    expectNoStaffWrites()
  })

  it('OWNER cannot edit, re-role or deactivate a platform ADMIN through the tenant API', async () => {
    for (const body of [{ name: 'x' }, { role: 'CASHIER' }, { isActive: false }, { newPassword: 'Takeover-pass-1' }]) {
      const r = await put(body)
      expect(r.status).toBe(403)
    }
    const del = await call(updateHandler, { method: 'DELETE', query: { id: 'staff-1' } })
    expect(del.status).toBe(403)
    expectNoStaffWrites()
  })

  it('a caller who is themselves a platform ADMIN is not blocked by this guard, but still cannot assign ADMIN', async () => {
    prisma.user.findUnique.mockResolvedValue({ id: 'actor-1', email: 'actor@example.rw', isActive: true, isPlatformAdmin: true })
    const platformAdminOwner = sessionFor(['OWNER', 'ADMIN'])
    const ok = await put({ name: 'Admin renamed' }, platformAdminOwner)
    expect(ok.status).toBe(200)
    prisma.user.update.mockClear()
    target.roles = ['WAITER']
    const escalate = await put({ role: 'ADMIN' }, platformAdminOwner)
    expect(escalate.status).toBe(400)
    expect(prisma.user.update).not.toHaveBeenCalled()
  })
})

describe('DELETE /api/staff/[id] — unchanged for ordinary staff', () => {
  it('OWNER deactivates a WAITER (soft deactivation preserved)', async () => {
    const r = await call(updateHandler, { method: 'DELETE', query: { id: 'staff-1' } })
    expect(r.status).toBe(200)
    expect(prisma.user.update).toHaveBeenCalledWith({
      where: { id: 'staff-1' },
      data: { isActive: false },
    })
  })
})
