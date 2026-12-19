import { prisma } from '@/lib/prisma'

export type PermissionMatrix = {
  dashboard?: { view?: boolean }
  orders?: { read?: boolean; create?: boolean; update?: boolean; refund?: boolean }
  tables?: { read?: boolean; create?: boolean; update?: boolean; manageReservations?: boolean }
  rooms?: { read?: boolean; checkin?: boolean; checkout?: boolean; manage?: boolean }
  payments?: { read?: boolean; create?: boolean; refund?: boolean }
  reports?: { view?: boolean }
  staff?: { view?: boolean; manage?: boolean }
  inventory?: { read?: boolean; update?: boolean; manage?: boolean }
  settings?: { read?: boolean; manage?: boolean }
  menu?: { read?: boolean; write?: boolean }
  die?: { view?: boolean; manage?: boolean }
  customers?: { view?: boolean }
}

/**
 * Canonical permission universe: every group/key enforced by application
 * routes or defined in system role matrices. Custom-role payloads are
 * validated against this exact shape — anything outside it is rejected.
 */
export const PERMISSION_GROUPS = {
  dashboard: ['view'],
  orders: ['read', 'create', 'update', 'refund'],
  tables: ['read', 'create', 'update', 'manageReservations'],
  rooms: ['read', 'checkin', 'checkout', 'manage'],
  payments: ['read', 'create', 'refund'],
  reports: ['view'],
  staff: ['view', 'manage'],
  inventory: ['read', 'update', 'manage'],
  settings: ['read', 'manage'],
  menu: ['read', 'write'],
  die: ['view', 'manage'],
  customers: ['view'],
} as const

export const SystemRoleKeys = {
  OWNER: 'owner',
  MANAGER: 'manager',
  CASHIER: 'cashier_front_desk',
  WAITER: 'waiter_staff',
  KITCHEN: 'kitchen_operations',
} as const

export type SystemRoleKey = typeof SystemRoleKeys[keyof typeof SystemRoleKeys]

type BaseRole = 'OWNER' | 'MANAGER' | 'CASHIER' | 'FRONT_DESK' | 'WAITER' | 'KITCHEN_MANAGER'

export function getSystemRoleDefinition(key: SystemRoleKey): {
  key: SystemRoleKey
  name: string
  description: string
  baseRole: BaseRole
  permissions: PermissionMatrix
} {
  switch (key) {
    case SystemRoleKeys.OWNER:
      return {
        key,
        name: 'Owner',
        description: 'Full control of the business account',
        baseRole: 'OWNER',
        permissions: {
          dashboard: { view: true },
          orders: { read: true, create: true, update: true, refund: true },
          tables: { read: true, create: true, update: true, manageReservations: true },
          rooms: { read: true, checkin: true, checkout: true, manage: true },
          payments: { read: true, create: true, refund: true },
          reports: { view: true },
          staff: { view: true, manage: true },
          inventory: { read: true, update: true, manage: true },
          settings: { read: true, manage: true },
          menu: { read: true, write: true },
          die: { view: true, manage: true },
          customers: { view: true },
        },
      }
    case SystemRoleKeys.MANAGER:
      return {
        key,
        name: 'Manager',
        description: 'Manage daily operations with limited settings',
        baseRole: 'MANAGER',
        permissions: {
          dashboard: { view: true },
          orders: { read: true, create: true, update: true, refund: false },
          tables: { read: true, create: true, update: true, manageReservations: true },
          rooms: { read: true, checkin: true, checkout: true, manage: false },
          payments: { read: true, create: true, refund: false },
          reports: { view: true },
          staff: { view: true, manage: true },
          inventory: { read: true, update: true, manage: false },
          settings: { read: true, manage: false },
        },
      }
    case SystemRoleKeys.CASHIER:
      return {
        key,
        name: 'Cashier / Front Desk',
        description: 'Process payments and handle front desk operations',
        baseRole: 'CASHIER',
        permissions: {
          dashboard: { view: true },
          orders: { read: true, create: false, update: false, refund: false },
          tables: { read: true },
          rooms: { read: true, checkin: true, checkout: true },
          payments: { read: true, create: true, refund: false },
          reports: { view: false },
          staff: { view: false, manage: false },
          inventory: { read: false },
          settings: { read: false, manage: false },
        },
      }
    case SystemRoleKeys.WAITER:
      return {
        key,
        name: 'Waiter / Staff',
        description: 'Serve customers and manage assigned tables',
        baseRole: 'WAITER',
        permissions: {
          dashboard: { view: true },
          orders: { read: true, create: true, update: true, refund: false },
          tables: { read: true, update: true },
          rooms: { read: true },
          payments: { read: false, create: false, refund: false },
          reports: { view: false },
          staff: { view: false, manage: false },
          inventory: { read: false },
          settings: { read: false, manage: false },
        },
      }
    case SystemRoleKeys.KITCHEN:
    default:
      return {
        key: SystemRoleKeys.KITCHEN,
        name: 'Kitchen / Operations',
        description: 'Manage kitchen operations and order statuses',
        baseRole: 'KITCHEN_MANAGER',
        permissions: {
          dashboard: { view: true },
          orders: { read: true, create: false, update: true, refund: false },
          tables: { read: true },
          rooms: { read: false },
          payments: { read: false, create: false, refund: false },
          reports: { view: false },
          staff: { view: false, manage: false },
          inventory: { read: true, update: true, manage: false },
          settings: { read: false, manage: false },
        },
      }
  }
}

export function listSystemRoles(): Array<{ businessId: string | null; key: SystemRoleKey; name: string; description: string; color?: string; icon?: string; baseRole: BaseRole; isSystem: boolean; isActive: boolean; permissions: PermissionMatrix; createdByUserId: string | null }> {
  const keys: SystemRoleKey[] = [
    SystemRoleKeys.OWNER,
    SystemRoleKeys.MANAGER,
    SystemRoleKeys.CASHIER,
    SystemRoleKeys.WAITER,
    SystemRoleKeys.KITCHEN,
  ]
  return keys.map(k => {
    const def = getSystemRoleDefinition(k)
    return {
      businessId: null,
      key: def.key,
      name: def.name,
      description: def.description,
      color: undefined,
      icon: undefined,
      baseRole: def.baseRole,
      isSystem: true,
      isActive: true,
      permissions: def.permissions,
      createdByUserId: null,
    }
  })
}

export async function getCustomRoles(businessId: string) {
  return prisma.staffRole.findMany({
    where: { businessId, isActive: true },
    orderBy: { createdAt: 'desc' },
  })
}

/**
 * Roles a tenant may assign through the staff-management APIs. Mirrors the
 * roles the permission matrix defines (BaseRole) and the staff UI offers.
 * Platform roles (ADMIN) and any other UserRole value are deliberately absent.
 */
export const TENANT_ASSIGNABLE_ROLES: readonly BaseRole[] = [
  'OWNER',
  'MANAGER',
  'CASHIER',
  'FRONT_DESK',
  'WAITER',
  'KITCHEN_MANAGER',
]

export function isTenantAssignableRole(role: unknown): role is BaseRole {
  return typeof role === 'string' && (TENANT_ASSIGNABLE_ROLES as readonly string[]).includes(role)
}

/**
 * True only when `customRoleId` is a string naming an active custom role whose
 * businessId equals the (server-derived) `businessId`. Roles with no business
 * association never match.
 */
export async function isActiveCustomRoleOfBusiness(customRoleId: unknown, businessId: string): Promise<boolean> {
  if (typeof customRoleId !== 'string' || !customRoleId || !businessId) return false
  const role = await prisma.staffRole.findFirst({
    where: { id: customRoleId, businessId, isActive: true },
    select: { id: true },
  })
  return Boolean(role)
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

/**
 * Session role strings reduced to the tenant base-role set (platform roles
 * such as ADMIN excluded) — the same filter the permission middleware applies
 * before computing effective permissions.
 */
export function tenantBaseRoles(roles: unknown): BaseRole[] {
  if (!Array.isArray(roles)) return []
  return (roles as unknown[]).filter(
    (r): r is BaseRole => (TENANT_ASSIGNABLE_ROLES as readonly string[]).includes(r as string)
  )
}

/**
 * Strip a stored permission matrix down to canonical `true` grants only.
 * Anything unrecognized — unknown groups, unknown keys, non-boolean values —
 * is discarded rather than interpreted as a grant. Explicit `false` entries
 * are dropped as well: custom roles may only add grants, never remove them
 * (mergePermissions assigns verbatim, so a stored `false` would otherwise
 * override a base role's `true`).
 */
export function sanitizePermissionMatrix(input: unknown): PermissionMatrix {
  const out: PermissionMatrix = {}
  if (!isPlainObject(input)) return out
  for (const [group, keys] of Object.entries(PERMISSION_GROUPS)) {
    const g = (input as Record<string, unknown>)[group]
    if (!isPlainObject(g)) continue
    for (const key of keys) {
      if ((g as Record<string, unknown>)[key] === true) {
        ;(out as any)[group] = { ...(out as any)[group], [key]: true }
      }
    }
  }
  return out
}

export type CustomRolePermissionsResult =
  | { ok: true; permissions: PermissionMatrix }
  | { ok: false; reason: string; offendingPath?: string }

/**
 * Validate a submitted permission matrix: strict canonical shape AND the
 * grant-subset rule — a caller may grant only permissions they effectively
 * hold themselves. Unknown groups/keys, non-boolean values and non-object
 * payloads are rejected; grants are normalized to canonical `true` entries.
 */
export function validateCustomRolePermissions(
  input: unknown,
  holderPerms: PermissionMatrix
): CustomRolePermissionsResult {
  if (!isPlainObject(input)) {
    return { ok: false, reason: 'permissions must be an object' }
  }
  for (const [group, value] of Object.entries(input)) {
    const known = (PERMISSION_GROUPS as Record<string, readonly string[]>)[group]
    if (!known) return { ok: false, reason: `unknown permission group '${group}'`, offendingPath: group }
    if (!isPlainObject(value)) {
      return { ok: false, reason: `permission group '${group}' must be an object`, offendingPath: group }
    }
    for (const [key, granted] of Object.entries(value)) {
      const path = `${group}.${key}`
      if (!known.includes(key)) return { ok: false, reason: `unknown permission '${path}'`, offendingPath: path }
      if (typeof granted !== 'boolean') {
        return { ok: false, reason: `permission '${path}' must be boolean`, offendingPath: path }
      }
      if (granted === true && !hasPermission(holderPerms, path)) {
        return { ok: false, reason: `cannot grant '${path}'`, offendingPath: path }
      }
    }
  }
  return { ok: true, permissions: sanitizePermissionMatrix(input) }
}

export type AssignableRoleResult =
  | { ok: true }
  | { ok: false; reason: 'invalid_reference' | 'not_assignable' | 'permissions_out_of_scope' }

/**
 * Defense-in-depth for role assignment (D4): the referenced role must be an
 * active role of the authenticated business AND its stored permissions —
 * after sanitization — must be within the assigner's own effective set.
 * A role crafted before creation-time validation existed cannot be handed to
 * staff by someone who lacks those permissions themselves.
 */
export async function getValidatedAssignableRole(
  customRoleId: unknown,
  businessId: string,
  actorPerms: PermissionMatrix
): Promise<AssignableRoleResult> {
  if (typeof customRoleId !== 'string' || !customRoleId || !businessId) {
    return { ok: false, reason: 'invalid_reference' }
  }
  const role = await prisma.staffRole.findFirst({
    where: { id: customRoleId, businessId, isActive: true },
    select: { id: true, permissions: true },
  })
  if (!role) return { ok: false, reason: 'not_assignable' }
  const stored = sanitizePermissionMatrix(role.permissions)
  for (const [group, keys] of Object.entries(stored)) {
    for (const key of Object.keys(keys as object)) {
      if (!hasPermission(actorPerms, `${group}.${key}`)) {
        return { ok: false, reason: 'permissions_out_of_scope' }
      }
    }
  }
  return { ok: true }
}

export function mergePermissions(perms: PermissionMatrix[]): PermissionMatrix {
  const result: PermissionMatrix = {}
  for (const p of perms) {
    for (const [group, value] of Object.entries(p)) {
      const g = group as keyof PermissionMatrix
      if (!result[g]) (result as any)[g] = {}
      Object.assign((result as any)[g], value)
    }
  }
  return result
}

export async function getUserEffectivePermissions(userId: string, businessId: string, baseRoles: BaseRole[]): Promise<PermissionMatrix> {
  const systemPerms: PermissionMatrix[] = baseRoles.map(r => {
    switch (r) {
      case 'OWNER': return getSystemRoleDefinition(SystemRoleKeys.OWNER).permissions
      case 'MANAGER': return getSystemRoleDefinition(SystemRoleKeys.MANAGER).permissions
      case 'CASHIER': return getSystemRoleDefinition(SystemRoleKeys.CASHIER).permissions
      case 'FRONT_DESK': return getSystemRoleDefinition(SystemRoleKeys.CASHIER).permissions
      case 'WAITER': return getSystemRoleDefinition(SystemRoleKeys.WAITER).permissions
      case 'KITCHEN_MANAGER': return getSystemRoleDefinition(SystemRoleKeys.KITCHEN).permissions
      default: return {}
    }
  })

  const customAssignments = await prisma.userStaffRole.findMany({
    where: {
      userId,
      businessId,
      // Only roles that are active AND owned by this same business may
      // contribute permissions. The strict role-side equality also excludes
      // platform-level roles (businessId: null) — D5.
      role: { is: { businessId, isActive: true } },
    },
    include: { role: true },
  })
  // Re-check in code as well: the query filter guards against foreign/inactive
  // rows, the null/field guards protect against schema drift (orphaned
  // assignment rows), and sanitization strips any non-canonical content
  // stored before permission validation existed.
  const customPerms: PermissionMatrix[] = customAssignments
    .map((a: { role: { businessId: string | null; isActive: boolean; permissions: unknown } | null }) => a.role)
    .filter(
      (r): r is { businessId: string | null; isActive: boolean; permissions: unknown } =>
        r !== null && r.businessId === businessId && r.isActive === true
    )
    .map(r => sanitizePermissionMatrix(r.permissions))
  return mergePermissions([...systemPerms, ...customPerms])
}

export function hasPermission(perms: PermissionMatrix, path: string): boolean {
  const [group, key] = path.split('.')
  const g: any = (perms as any)[group]
  if (!g) return false
  return Boolean(g[key])
}
