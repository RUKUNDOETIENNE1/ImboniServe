/**
 * Remediation 1B — Custom-role permission escalation (C2) and effective
 * permission isolation (C3).
 *
 * Exercises the real default exports of:
 *   - src/pages/api/staff/roles/index.ts  (GET list, POST create)
 *   - src/pages/api/staff/index.ts        (POST create)
 *   - src/pages/api/staff/[id].ts         (PUT update)
 * and the real getUserEffectivePermissions evaluator through the real
 * requirePermission middleware and requiresFeature gate. Only the session,
 * Prisma, bcrypt, the Redis rate limiter and the security-event logger are
 * mocked.
 *
 * Proves:
 *   1. Custom-role creation validates a strict canonical permission shape and
 *      the grant-subset rule (creator may grant only what they effectively
 *      hold). MANAGER cannot mint refunds, settings.manage, inventory.manage
 *      or the menu/die/customers groups; OWNER can (full tenant ceiling).
 *   2. Only the normalized matrix is stored; rejected attempts write nothing
 *      and are logged.
 *   3. Assignment re-validates the role's stored content against the
 *      assigner's own permissions — pre-fix crafted roles cannot be assigned
 *      by someone lacking those permissions (D4).
 *   4. Effective-permission evaluation excludes foreign-business, inactive,
 *      platform-level (businessId null) and missing/deleted roles, and
 *      sanitizes stored content to the canonical set.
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
    user: { findFirst: jest.fn(), create: jest.fn(), update: jest.fn() },
    staffRole: { findFirst: jest.fn(), findUnique: jest.fn(), findMany: jest.fn(), create: jest.fn() },
    userStaffRole: { findMany: jest.fn(), create: jest.fn(), deleteMany: jest.fn() },
    business: { findUnique: jest.fn() },
  },
}))

const { prisma } = require('@/lib/prisma')
const { SecurityEventService } = require('@/lib/services/security-event.service')
const rolesHandler = require('@/pages/api/staff/roles/index').default
const createHandler = require('@/pages/api/staff/index').default
const updateHandler = require('@/pages/api/staff/[id]').default
const { getUserEffectivePermissions, hasPermission } = require('@/lib/permissions/staff')

const mockedSession = getServerSession as jest.Mock

const BIZ = 'biz-1'
const OTHER_BIZ = 'biz-2'

type RoleRow = {
  id: string
  key: string
  businessId: string | null
  isActive: boolean
  permissions: any
}
const ROLE_TABLE: RoleRow[] = [
  // NOTE: grants use `inventory.read` — absent from WAITER/CASHIER base
  // matrices — so a contribution is distinguishable from base permissions.
  { id: 'role-ok', key: 'ok', businessId: BIZ, isActive: true, permissions: { inventory: { read: true } } },
  // A "pre-fix crafted" role: canonical-looking shape, but holds permissions
  // a MANAGER must never be able to grant or assign.
  { id: 'role-elevated', key: 'elevated', businessId: BIZ, isActive: true, permissions: { payments: { refund: true }, settings: { manage: true } } },
  // A role whose stored matrix contains non-canonical junk plus one valid grant.
  { id: 'role-junk', key: 'junk', businessId: BIZ, isActive: true, permissions: { admin: { manage: true }, inventory: { read: true } } },
  { id: 'role-foreign', key: 'foreign', businessId: OTHER_BIZ, isActive: true, permissions: { orders: { read: true } } },
  { id: 'role-platform', key: 'platform', businessId: null, isActive: true, permissions: { orders: { read: true } } },
  { id: 'role-inactive', key: 'inactive', businessId: BIZ, isActive: false, permissions: { orders: { read: true } } },
]

type Assignment = { userId: string; staffRoleId: string; businessId: string }
let ASSIGNMENT_TABLE: Assignment[] = []

type Target = { id: string; businessId: string; roles: string[]; isActive: boolean }
let target: Target

function sessionFor(roles: string[], businessId: string | null = BIZ, userId = 'actor-1') {
  return { user: { id: userId, email: 'actor@example.rw', businessId, roles } }
}

async function call(
  handler: any,
  opts: { method: string; body?: any; query?: any; session?: any; url?: string }
): Promise<{ status: number; body: any }> {
  mockedSession.mockResolvedValue('session' in opts ? opts.session : sessionFor(['OWNER']))
  const req: any = {
    method: opts.method,
    body: opts.body ?? {},
    query: opts.query ?? {},
    headers: {},
    socket: { remoteAddress: '127.0.0.1' },
    url: opts.url ?? '/api/staff',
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

const validRoleCreate = (over: any = {}) => ({
  name: 'Front Supervisor',
  baseRole: 'WAITER',
  permissions: { orders: { read: true } },
  ...over,
})

const validStaffCreate = (over: any = {}) => ({
  name: 'Jane Staff',
  email: 'jane@example.rw',
  phone: '0788000001',
  password: 'S3cure-pass',
  role: 'CASHIER',
  ...over,
})

function expectNoRoleWrites() {
  expect(prisma.staffRole.create).not.toHaveBeenCalled()
}
function expectNoStaffWrites() {
  expect(prisma.user.create).not.toHaveBeenCalled()
  expect(prisma.user.update).not.toHaveBeenCalled()
  expect(prisma.userStaffRole.create).not.toHaveBeenCalled()
  expect(prisma.userStaffRole.deleteMany).not.toHaveBeenCalled()
}

beforeEach(() => {
  jest.clearAllMocks()
  ASSIGNMENT_TABLE = []
  target = { id: 'staff-1', businessId: BIZ, roles: ['WAITER'], isActive: true }

  prisma.business.findUnique.mockResolvedValue({
    id: BIZ,
    plan: { code: 'PROFESSIONAL' },
    trialEndDate: null,
    subscriptions: [{ status: 'ACTIVE', startDate: new Date('2026-01-01'), endDate: new Date('2099-01-01') }],
  })
  prisma.userStaffRole.create.mockResolvedValue({})
  prisma.userStaffRole.deleteMany.mockResolvedValue({ count: 0 })
  prisma.staffRole.findMany.mockImplementation(async (args: any) => {
    const w = args?.where ?? {}
    return ROLE_TABLE.filter(
      r =>
        (w.businessId === undefined || r.businessId === w.businessId) &&
        (w.isActive === undefined || r.isActive === w.isActive)
    )
  })
  prisma.staffRole.create.mockImplementation(async ({ data }: any) => ({ id: 'role-new', ...data }))

  // Faithful effective-permission lookup: honours userId, businessId AND the
  // role-side relation filter the fixed evaluator supplies.
  prisma.userStaffRole.findMany.mockImplementation(async (args: any) => {
    const w = args?.where ?? {}
    return ASSIGNMENT_TABLE.filter(a => a.userId === w.userId && a.businessId === w.businessId)
      .map(a => ({ ...a, role: ROLE_TABLE.find(r => r.id === a.staffRoleId) ?? null }))
      .filter(a => {
        const rf = w.role?.is
        if (!rf) return true
        return (
          a.role !== null &&
          (rf.businessId === undefined || a.role.businessId === rf.businessId) &&
          (rf.isActive === undefined || a.role.isActive === rf.isActive)
        )
      })
  })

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

  prisma.staffRole.findFirst.mockImplementation(async (args: any) => {
    const w = args?.where ?? {}
    const found = ROLE_TABLE.find(
      r =>
        r.id === w.id &&
        (w.businessId === undefined || r.businessId === w.businessId) &&
        (w.isActive === undefined || r.isActive === w.isActive)
    )
    if (!found) return null
    // honour the caller's select
    if (args?.select?.permissions) return { id: found.id, permissions: found.permissions }
    return { id: found.id }
  })
  prisma.staffRole.findUnique.mockImplementation(async (args: any) => {
    const w = args?.where ?? {}
    if (w.businessId_key) {
      return (
        ROLE_TABLE.find(
          r => r.businessId === w.businessId_key.businessId && r.key === w.businessId_key.key
        ) ?? null
      )
    }
    if (w.id) return ROLE_TABLE.find(r => r.id === w.id) ?? null
    return null
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/staff/roles — custom-role creation (C2)
// ─────────────────────────────────────────────────────────────────────────────

describe('POST /api/staff/roles — creation', () => {
  it('OWNER creates a valid custom role; only the normalized matrix is stored', async () => {
    const r = await call(rolesHandler, {
      method: 'POST',
      body: validRoleCreate({ permissions: { orders: { read: true, create: false } } }),
      url: '/api/staff/roles',
    })
    expect(r.status).toBe(201)
    expect(prisma.staffRole.create).toHaveBeenCalledTimes(1)
    const data = prisma.staffRole.create.mock.calls[0][0].data
    expect(data.permissions).toEqual({ orders: { read: true } }) // false normalized out
    expect(data.businessId).toBe(BIZ)
    expect(data.isSystem).toBe(false)
  })

  it('OWNER may grant the full canonical ceiling incl. menu/die/customers', async () => {
    const r = await call(rolesHandler, {
      method: 'POST',
      body: validRoleCreate({
        permissions: {
          menu: { read: true, write: true },
          die: { view: true, manage: true },
          customers: { view: true },
          payments: { refund: true },
          settings: { manage: true },
        },
      }),
      url: '/api/staff/roles',
    })
    expect(r.status).toBe(201)
    expect(prisma.staffRole.create).toHaveBeenCalledTimes(1)
  })

  it('MANAGER creates a valid role within their own permission set', async () => {
    const r = await call(rolesHandler, {
      method: 'POST',
      body: validRoleCreate({ permissions: { orders: { update: true }, staff: { manage: true } } }),
      session: sessionFor(['MANAGER']),
      url: '/api/staff/roles',
    })
    expect(r.status).toBe(201)
    expect(prisma.staffRole.create).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['payments.refund', { payments: { refund: true } }],
    ['orders.refund', { orders: { refund: true } }],
    ['settings.manage', { settings: { manage: true } }],
    ['die.manage', { die: { manage: true } }],
    ['inventory.manage', { inventory: { manage: true } }],
    ['menu.write', { menu: { write: true } }],
    ['customers.view', { customers: { view: true } }],
  ])('MANAGER cannot grant %s which they do not hold', async (_label, permissions) => {
    const r = await call(rolesHandler, {
      method: 'POST',
      body: validRoleCreate({ permissions }),
      session: sessionFor(['MANAGER']),
      url: '/api/staff/roles',
    })
    expect(r.status).toBe(400)
    expect(r.body.code).toBe('INVALID_ROLE_PERMISSIONS')
    expectNoRoleWrites()
  })

  it('MANAGER may grant staff.manage because they hold it (D2)', async () => {
    const r = await call(rolesHandler, {
      method: 'POST',
      body: validRoleCreate({ permissions: { staff: { manage: true } } }),
      session: sessionFor(['MANAGER']),
      url: '/api/staff/roles',
    })
    expect(r.status).toBe(201)
  })

  it.each([
    ['unknown group', { admin: { manage: true } }],
    ['unknown key', { orders: { teleport: true } }],
    ['string payload', 'anything'],
    ['array payload', [{ orders: { read: true } }]],
    ['non-object group', { orders: 'yes' }],
    ['non-boolean value', { orders: { read: 'yes' } }],
    ['numeric value', { orders: { read: 1 } }],
  ])('MANAGER submitting malformed permissions (%s) is rejected', async (_label, permissions) => {
    const r = await call(rolesHandler, {
      method: 'POST',
      body: validRoleCreate({ permissions }),
      session: sessionFor(['MANAGER']),
      url: '/api/staff/roles',
    })
    expect(r.status).toBe(400)
    expectNoRoleWrites()
  })

  it('rejected escalation attempts are logged as security events', async () => {
    await call(rolesHandler, {
      method: 'POST',
      body: validRoleCreate({ permissions: { payments: { refund: true } } }),
      session: sessionFor(['MANAGER']),
      url: '/api/staff/roles',
    })
    expect(SecurityEventService.log).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: 'PERMISSION_DENIED',
        metadata: expect.objectContaining({ reason: 'custom_role_permissions' }),
      })
    )
  })

  it('client-supplied businessId cannot place the role under another business', async () => {
    const r = await call(rolesHandler, {
      method: 'POST',
      body: validRoleCreate({ businessId: OTHER_BIZ }),
      url: '/api/staff/roles',
    })
    expect(r.status).toBe(201)
    expect(prisma.staffRole.create.mock.calls[0][0].data.businessId).toBe(BIZ)
  })

  it('WAITER without staff.manage is rejected at the permission gate', async () => {
    const r = await call(rolesHandler, {
      method: 'POST',
      body: validRoleCreate(),
      session: sessionFor(['WAITER']),
      url: '/api/staff/roles',
    })
    expect(r.status).toBe(403)
    expectNoRoleWrites()
  })

  it('ADMIN-only caller is rejected at the permission gate', async () => {
    const r = await call(rolesHandler, {
      method: 'POST',
      body: validRoleCreate(),
      session: sessionFor(['ADMIN']),
      url: '/api/staff/roles',
    })
    expect(r.status).toBe(403)
    expectNoRoleWrites()
  })

  it('PUT on the roles endpoint returns 405 — no update path exists to bypass validation', async () => {
    const r = await call(rolesHandler, {
      method: 'PUT',
      body: validRoleCreate({ permissions: { payments: { refund: true } } }),
      url: '/api/staff/roles',
    })
    expect(r.status).toBe(405)
    expectNoRoleWrites()
  })

  it('GET still lists system roles and own-business custom roles', async () => {
    const r = await call(rolesHandler, { method: 'GET', url: '/api/staff/roles' })
    expect(r.status).toBe(200)
    expect(Array.isArray(r.body.system)).toBe(true)
    expect(r.body.system.length).toBe(5)
    // own-business active roles only — foreign/platform/inactive never listed
    expect(r.body.custom.map((x: any) => x.id)).toEqual(
      expect.arrayContaining(['role-ok', 'role-elevated', 'role-junk'])
    )
    expect(r.body.custom.map((x: any) => x.id)).not.toEqual(
      expect.arrayContaining(['role-foreign', 'role-platform', 'role-inactive'])
    )
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// Assignment — PUT /api/staff/[id] and POST /api/staff with customRoleId (D4)
// ─────────────────────────────────────────────────────────────────────────────

describe('Custom-role assignment — content re-validation', () => {
  it('OWNER assigns a same-business active role with held permissions', async () => {
    const r = await call(updateHandler, {
      method: 'PUT',
      query: { id: 'staff-1' },
      body: { customRoleId: 'role-ok' },
    })
    expect(r.status).toBe(200)
    expect(prisma.userStaffRole.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ staffRoleId: 'role-ok', businessId: BIZ }),
      })
    )
  })

  it('MANAGER assigns a same-business role whose perms they hold', async () => {
    const r = await call(updateHandler, {
      method: 'PUT',
      query: { id: 'staff-1' },
      body: { customRoleId: 'role-ok' },
      session: sessionFor(['MANAGER']),
    })
    expect(r.status).toBe(200)
  })

  it('MANAGER cannot assign a pre-existing crafted role with perms they lack', async () => {
    const r = await call(updateHandler, {
      method: 'PUT',
      query: { id: 'staff-1' },
      body: { customRoleId: 'role-elevated' },
      session: sessionFor(['MANAGER']),
    })
    expect(r.status).toBe(400)
    expect(r.body.code).toBe('INVALID_CUSTOM_ROLE')
    expectNoStaffWrites()
  })

  it('MANAGER cannot self-assign the crafted elevated role', async () => {
    target = { id: 'actor-1', businessId: BIZ, roles: ['MANAGER'], isActive: true }
    const r = await call(updateHandler, {
      method: 'PUT',
      query: { id: 'actor-1' },
      body: { customRoleId: 'role-elevated' },
      session: sessionFor(['MANAGER'], BIZ, 'actor-1'),
    })
    // Self role/custom-role changes are refused outright (R1 self-promotion guard), before the
    // custom-role scope check is even reached; either way nothing is written.
    expect(r.status).toBe(403)
    expect(r.body.code).toBe('SELF_ROLE_CHANGE_FORBIDDEN')
    expectNoStaffWrites()
  })

  it('OWNER may assign the elevated role (they hold every canonical perm)', async () => {
    const r = await call(updateHandler, {
      method: 'PUT',
      query: { id: 'staff-1' },
      body: { customRoleId: 'role-elevated' },
    })
    expect(r.status).toBe(200)
    expect(prisma.userStaffRole.create).toHaveBeenCalledTimes(1)
  })

  it('a role with non-canonical stored content is assignable but the junk grants nothing', async () => {
    const r = await call(updateHandler, {
      method: 'PUT',
      query: { id: 'staff-1' },
      body: { customRoleId: 'role-junk' },
      session: sessionFor(['MANAGER']),
    })
    // The role's only canonical grant (orders.read) is within MANAGER's set.
    expect(r.status).toBe(200)
    ASSIGNMENT_TABLE = [{ userId: 'staff-1', staffRoleId: 'role-junk', businessId: BIZ }]
    const perms = await getUserEffectivePermissions('staff-1', BIZ, ['WAITER'])
    expect(hasPermission(perms, 'inventory.read')).toBe(true)
    expect(hasPermission(perms, 'admin.manage')).toBe(false) // junk dropped
  })

  it.each([
    ['foreign-business', 'role-foreign'],
    ['platform-level (businessId null)', 'role-platform'],
    ['inactive', 'role-inactive'],
    ['nonexistent', 'role-missing'],
  ])('OWNER cannot assign a %s role', async (_label, roleId) => {
    const r = await call(updateHandler, {
      method: 'PUT',
      query: { id: 'staff-1' },
      body: { customRoleId: roleId },
    })
    expect(r.status).toBe(400)
    expectNoStaffWrites()
  })

  it('staff create route: OWNER creates with a valid custom role', async () => {
    const r = await call(createHandler, {
      method: 'POST',
      body: validStaffCreate({ customRoleId: 'role-ok' }),
    })
    expect(r.status).toBe(201)
    expect(prisma.userStaffRole.create).toHaveBeenCalledTimes(1)
  })

  it('staff create route: MANAGER cannot create staff carrying the crafted role', async () => {
    const r = await call(createHandler, {
      method: 'POST',
      body: validStaffCreate({ customRoleId: 'role-elevated' }),
      session: sessionFor(['MANAGER']),
    })
    expect(r.status).toBe(400)
    expectNoStaffWrites()
  })

  it('staff create route: OWNER cannot attach a foreign-business role', async () => {
    const r = await call(createHandler, {
      method: 'POST',
      body: validStaffCreate({ customRoleId: 'role-foreign' }),
    })
    expect(r.status).toBe(400)
    expectNoStaffWrites()
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// getUserEffectivePermissions — C3 read-path isolation
// ─────────────────────────────────────────────────────────────────────────────

describe('getUserEffectivePermissions — role isolation', () => {
  const USER = 'staff-1'

  it('same-business active role contributes its canonical permissions', async () => {
    ASSIGNMENT_TABLE = [{ userId: USER, staffRoleId: 'role-ok', businessId: BIZ }]
    const perms = await getUserEffectivePermissions(USER, BIZ, ['WAITER'])
    expect(hasPermission(perms, 'inventory.read')).toBe(true) // WAITER lacks it — proof of contribution
    expect(hasPermission(perms, 'payments.refund')).toBe(false)
  })

  it('foreign-business role contributes nothing', async () => {
    ASSIGNMENT_TABLE = [{ userId: USER, staffRoleId: 'role-foreign', businessId: BIZ }]
    const perms = await getUserEffectivePermissions(USER, BIZ, ['CASHIER'])
    expect(hasPermission(perms, 'inventory.read')).toBe(false) // CASHIER lacks it — would be true if conferred
    expect(hasPermission(perms, 'payments.create')).toBe(true) // base perms intact
  })

  it('inactive role contributes nothing', async () => {
    ASSIGNMENT_TABLE = [{ userId: USER, staffRoleId: 'role-inactive', businessId: BIZ }]
    const perms = await getUserEffectivePermissions(USER, BIZ, ['CASHIER'])
    expect(hasPermission(perms, 'inventory.read')).toBe(false)
  })

  it('platform-level role (businessId null) contributes nothing', async () => {
    ASSIGNMENT_TABLE = [{ userId: USER, staffRoleId: 'role-platform', businessId: BIZ }]
    const perms = await getUserEffectivePermissions(USER, BIZ, ['CASHIER'])
    expect(hasPermission(perms, 'inventory.read')).toBe(false)
  })

  it('missing/deleted role reference contributes nothing and does not throw', async () => {
    ASSIGNMENT_TABLE = [{ userId: USER, staffRoleId: 'role-gone', businessId: BIZ }]
    const perms = await getUserEffectivePermissions(USER, BIZ, ['CASHIER'])
    expect(hasPermission(perms, 'payments.create')).toBe(true) // base path unaffected
    expect(hasPermission(perms, 'inventory.read')).toBe(false)
  })

  it('stored non-canonical content is stripped at read time', async () => {
    ASSIGNMENT_TABLE = [{ userId: USER, staffRoleId: 'role-junk', businessId: BIZ }]
    const perms = await getUserEffectivePermissions(USER, BIZ, ['CASHIER'])
    expect(hasPermission(perms, 'inventory.read')).toBe(true) // canonical part kept
    expect(hasPermission(perms, 'admin.manage')).toBe(false) // junk never conferred
  })

  it('assignments belonging to another business are not read', async () => {
    ASSIGNMENT_TABLE = [{ userId: USER, staffRoleId: 'role-ok', businessId: OTHER_BIZ }]
    const perms = await getUserEffectivePermissions(USER, BIZ, ['CASHIER'])
    expect(hasPermission(perms, 'inventory.read')).toBe(false)
  })

  it('role deactivation takes effect on the very next evaluation (no caching)', async () => {
    ASSIGNMENT_TABLE = [{ userId: USER, staffRoleId: 'role-ok', businessId: BIZ }]
    const before = await getUserEffectivePermissions(USER, BIZ, ['CASHIER'])
    expect(hasPermission(before, 'inventory.read')).toBe(true)
    const row = ROLE_TABLE.find(r => r.id === 'role-ok')!
    row.isActive = false
    try {
      const after = await getUserEffectivePermissions(USER, BIZ, ['CASHIER'])
      expect(hasPermission(after, 'inventory.read')).toBe(false)
    } finally {
      row.isActive = true
    }
  })
})
