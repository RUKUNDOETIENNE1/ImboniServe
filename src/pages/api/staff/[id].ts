import { NextApiRequest, NextApiResponse } from 'next'
import { requirePermission } from '@/lib/middleware/permission.middleware'
import { resolveBusinessContext } from '@/lib/api/business-context'
import { prisma } from '@/lib/prisma'
import { SecurityEventService } from '@/lib/services/security-event.service'
import bcrypt from 'bcryptjs'
import { requiresFeature } from '@/lib/middleware/withFeatureCheck'
import { verifyPlatformAdmin } from '@/lib/auth/platform-identity'
import {
  isTenantAssignableRole,
  getValidatedAssignableRole,
  getUserEffectivePermissions,
  tenantBaseRoles,
} from '@/lib/permissions/staff'

async function baseHandler(req: NextApiRequest, res: NextApiResponse) {
  const ctx = await resolveBusinessContext(req, res)
  if (!ctx) return

  const { userId: actorId, businessId, roles: actorRoles } = ctx
  const staffId = req.query.id as string

  try {
    const staffMember = await prisma.user.findFirst({
      where: { id: staffId, businessId },
      select: { id: true, roles: true, isActive: true, isPlatformAdmin: true },
    })
    if (!staffMember) return res.status(404).json({ error: 'Staff member not found' })

    const targetIsOwner = (staffMember.roles as string[]).includes('OWNER')
    const actorIsOwner = actorRoles.includes('OWNER')

    // Platform administrators are designated by User.isPlatformAdmin, never by the tenant role array.
    // They cannot be managed through tenant staff management. A legacy tenant account that merely holds
    // the ADMIN role value (flag false) carries no platform authority and may be remediated here.
    if ((req.method === 'PUT' || req.method === 'DELETE') && staffMember.isPlatformAdmin === true && !(await verifyPlatformAdmin(actorId))) {
      return res.status(403).json({ error: 'Platform administrator accounts cannot be managed here', code: 'PLATFORM_ACCOUNT_PROTECTED' })
    }

    if (req.method === 'PUT') {
      const { name, email, phone, role, isActive, branchId, customRoleId, newPassword } = req.body as { name?: string; email?: string; phone?: string; role?: string; isActive?: boolean; branchId?: string; customRoleId?: string; newPassword?: string }

      if (role === 'OWNER' && !actorIsOwner) {
        return res.status(403).json({ error: 'Only Owner can assign Owner role' })
      }
      if (targetIsOwner && !actorIsOwner) {
        return res.status(403).json({ error: 'Managers cannot modify the Owner' })
      }

      // A role the member already holds is left untouched (the staff form re-sends it on every edit);
      // any other role must be on the tenant allow-list.
      let roleChange: string | undefined
      if (role !== undefined) {
        const alreadyHeld = typeof role === 'string' && (staffMember.roles as string[]).includes(role)
        if (isTenantAssignableRole(role)) {
          roleChange = role
        } else if (!alreadyHeld) {
          await SecurityEventService.log({ userId: actorId, eventType: 'PERMISSION_DENIED', metadata: { reason: 'staff_role_not_assignable', targetUserId: staffId, attemptedRole: String(role).slice(0, 64), url: req.url, method: req.method } })
          return res.status(400).json({ error: 'Invalid role', code: 'INVALID_ROLE' })
        }
      }

      // Self-promotion guard: nobody changes their own role or custom role through this endpoint.
      if (staffId === actorId) {
        const roleChangesSelf = roleChange !== undefined && !(staffMember.roles as string[]).includes(roleChange)
        let customChangesSelf = false
        if (customRoleId !== undefined) {
          const current = await prisma.userStaffRole.findMany({ where: { userId: staffId, businessId }, select: { staffRoleId: true } })
          const currentIds = (current as Array<{ staffRoleId: string }>).map(r => r.staffRoleId)
          customChangesSelf = customRoleId ? !(currentIds.length === 1 && currentIds[0] === customRoleId) : currentIds.length > 0
        }
        if (roleChangesSelf || customChangesSelf) {
          await SecurityEventService.log({ userId: actorId, eventType: 'PERMISSION_DENIED', metadata: { reason: 'staff_self_role_change', attemptedRole: role === undefined ? undefined : String(role).slice(0, 64), url: req.url, method: req.method } })
          return res.status(403).json({ error: 'You cannot change your own role', code: 'SELF_ROLE_CHANGE_FORBIDDEN' })
        }
      }

      // null or '' clears the custom role (existing contract); anything else must be an active role of this business.
      if (customRoleId !== undefined && customRoleId !== null && customRoleId !== '') {
        const actorPerms =
          (req as any).userPermissions ??
          (await getUserEffectivePermissions(actorId, businessId, tenantBaseRoles(actorRoles)))
        const assignable = await getValidatedAssignableRole(customRoleId, businessId, actorPerms)
        if (!assignable.ok) {
          await SecurityEventService.log({
            userId: actorId,
            eventType: 'PERMISSION_DENIED',
            metadata: {
              reason: `custom_role_${assignable.reason}`,
              targetUserId: staffId,
              attemptedRole: String(customRoleId).slice(0, 64),
              url: req.url,
              method: req.method,
            },
          })
          return res.status(400).json({ error: 'Invalid custom role', code: 'INVALID_CUSTOM_ROLE' })
        }
      }

      let passwordData: any = {}
      if (newPassword && newPassword.trim().length > 0) {
        if (targetIsOwner && !actorIsOwner) {
          return res.status(403).json({ error: 'Only Owner can reset Owner password' })
        }
        const hashed = await bcrypt.hash(newPassword.trim(), 10)
        passwordData = { password: hashed }
      }

      const updated = await prisma.user.update({
        where: { id: staffId },
        data: {
          ...(name ? { name } : {}),
          ...(email ? { email: email.toLowerCase() } : {}),
          ...(phone ? { phone } : {}),
          ...(roleChange ? { roles: [roleChange] } : {}),
          ...(typeof isActive === 'boolean' ? { isActive } : {}),
          ...(branchId !== undefined ? { primaryBranchId: branchId || null } : {}),
          ...passwordData,
        },
        select: {
          id: true,
          name: true,
          email: true,
          phone: true,
          roles: true,
          isActive: true,
          primaryBranchId: true,
        },
      })

      if (customRoleId !== undefined) {
        await prisma.userStaffRole.deleteMany({ where: { userId: staffId, businessId } })
        if (customRoleId) {
          try {
            await prisma.userStaffRole.create({ data: { userId: staffId, staffRoleId: customRoleId, businessId } })
          } catch (e) {
            console.error('Custom role assignment failed', e)
          }
        }
      }

      await SecurityEventService.log({ userId: actorId, eventType: 'STAFF_UPDATE' as any, metadata: { targetUserId: staffId, changes: { name, email, phone, role, isActive, branchId, customRoleId, passwordChanged: Boolean(newPassword) } } })
      return res.status(200).json({ staff: updated })
    }

    if (req.method === 'DELETE') {
      if (targetIsOwner && !actorIsOwner) {
        return res.status(403).json({ error: 'Managers cannot deactivate the Owner' })
      }
      await prisma.user.update({ where: { id: staffId }, data: { isActive: false } })
      await SecurityEventService.log({ userId: actorId, eventType: 'STAFF_SUSPEND' as any, metadata: { targetUserId: staffId } })
      return res.status(200).json({ message: 'Staff member deactivated' })
    }

    return res.status(405).json({ error: 'Method not allowed' })
  } catch (error) {
    console.error('Staff update error:', error)
    return res.status(500).json({ error: 'Internal server error' })
  }
}

// Apply commercial enforcement: Staff Management requires Professional plan or higher
const handler = requiresFeature('hasStaffManagement')(baseHandler)

export default requirePermission('staff.manage')(handler)
