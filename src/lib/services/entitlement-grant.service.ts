/**
 * ENTITLEMENT GRANT SERVICE (Remediation 3 / E4)
 *
 * Trusted server-side workflow for creating and revoking explicit
 * entitlement grants (TRIAL and COMPLIMENTARY) — the auditable,
 * administrator-authorized alternative to payment-backed subscriptions.
 *
 * Hard rules:
 * - The granting actor is ALWAYS re-verified against the database
 *   (active platform ADMIN). A caller-supplied roles claim is never
 *   trusted — tenant OWNER/MANAGER and custom-role users cannot grant.
 * - Every grant carries a non-empty reason and optional reference for
 *   provenance.
 * - Grants are revoked, never deleted; revocation preserves history.
 * - Grants are distinct from Subscription records and are never proof
 *   of payment.
 *
 * Administrative API wiring is intentionally out of scope (P2). Callers
 * must invoke these functions from a server-side path that already
 * authenticates the acting platform administrator.
 */

import { prisma } from '@/lib/prisma'
import { verifyPlatformAdmin } from '@/lib/auth/platform-identity'
import { SecurityEventService } from '@/lib/services/security-event.service'

export type GrantType = 'TRIAL' | 'COMPLIMENTARY'

export class EntitlementGrantError extends Error {
  constructor(
    message: string,
    public readonly code:
      | 'FORBIDDEN'
      | 'INVALID_INPUT'
      | 'NOT_FOUND'
      | 'ALREADY_REVOKED'
  ) {
    super(message)
    this.name = 'EntitlementGrantError'
  }
}

async function requireVerifiedAdmin(actorUserId: string): Promise<void> {
  // DB-verified platform-admin boundary (User.isPlatformAdmin), never the
  // tenant role array: a legacy ADMIN role value confers no grant authority.
  const actor = await verifyPlatformAdmin(actorUserId)
  if (!actor) {
    await SecurityEventService.log({
      userId: actorUserId,
      eventType: 'ENTITLEMENT_GRANT_DENIED',
      metadata: { reason: 'actor_not_active_platform_admin' }
    })
    throw new EntitlementGrantError(
      'Only an active platform administrator may manage entitlement grants',
      'FORBIDDEN'
    )
  }
}

export const EntitlementGrantService = {
  /**
   * Create a TRIAL or COMPLIMENTARY grant for a business.
   * planId defines the authorized entitlement scope — it is looked up
   * server-side, so a client-supplied plan code cannot self-authorize.
   */
  async createGrant(input: {
    businessId: string
    type: GrantType
    planId: string
    startDate: Date
    endDate: Date
    reason: string
    reference?: string
    actorUserId: string
  }) {
    await requireVerifiedAdmin(input.actorUserId)

    if (input.type !== 'TRIAL' && input.type !== 'COMPLIMENTARY') {
      throw new EntitlementGrantError('Invalid grant type', 'INVALID_INPUT')
    }
    if (!input.reason || input.reason.trim().length === 0) {
      throw new EntitlementGrantError('A reason is required for every grant', 'INVALID_INPUT')
    }
    const { startDate, endDate } = input
    if (
      !(startDate instanceof Date) || !(endDate instanceof Date) ||
      isNaN(startDate.getTime()) || isNaN(endDate.getTime()) ||
      endDate.getTime() <= startDate.getTime()
    ) {
      throw new EntitlementGrantError(
        'Grant requires a valid window with endDate after startDate',
        'INVALID_INPUT'
      )
    }

    const business = await prisma.business.findUnique({
      where: { id: input.businessId },
      select: { id: true, approvalStatus: true }
    })
    if (!business) {
      throw new EntitlementGrantError('Business not found', 'NOT_FOUND')
    }
    if (business.approvalStatus === 'REJECTED') {
      throw new EntitlementGrantError(
        'Rejected businesses cannot receive entitlement grants',
        'INVALID_INPUT'
      )
    }
    const plan = await prisma.plan.findUnique({
      where: { id: input.planId },
      select: { id: true, isActive: true }
    })
    if (!plan || !plan.isActive) {
      throw new EntitlementGrantError('Plan not found or inactive', 'NOT_FOUND')
    }

    const grant = await prisma.entitlementGrant.create({
      data: {
        businessId: input.businessId,
        type: input.type,
        planId: input.planId,
        startDate,
        endDate,
        reason: input.reason.trim(),
        reference: input.reference ?? null,
        grantedByUserId: input.actorUserId
      }
    })

    await SecurityEventService.log({
      userId: input.actorUserId,
      eventType: 'ENTITLEMENT_GRANT_CREATED',
      metadata: {
        grantId: grant.id,
        businessId: input.businessId,
        type: input.type,
        planId: input.planId,
        startDate: startDate.toISOString(),
        endDate: endDate.toISOString(),
        reason: input.reason.trim(),
        reference: input.reference ?? null
      }
    })

    return grant
  },

  /**
   * Revoke a grant. History is preserved — the row is updated, not deleted.
   * The revocation is claimed by an atomic compare-and-set: only a row
   * whose revokedAt is still null can be transitioned, so concurrent
   * revocations cannot both succeed and produce duplicate events.
   * A non-empty revocation reason is mandatory (P2 / D3).
   */
  async revokeGrant(input: {
    grantId: string
    reason: string
    actorUserId: string
  }) {
    await requireVerifiedAdmin(input.actorUserId)

    if (!input.reason || input.reason.trim().length === 0) {
      throw new EntitlementGrantError('A reason is required to revoke a grant', 'INVALID_INPUT')
    }

    const result = await prisma.entitlementGrant.updateMany({
      where: { id: input.grantId, revokedAt: null },
      data: {
        revokedAt: new Date(),
        revokedByUserId: input.actorUserId,
        // revokedReason is in the schema + migration; the shared generated
        // client is intentionally not regenerated in this worktree.
        revokedReason: input.reason.trim()
      } as any
    })

    if (result.count !== 1) {
      const grant = await prisma.entitlementGrant.findUnique({
        where: { id: input.grantId },
        select: { id: true }
      })
      if (!grant) {
        throw new EntitlementGrantError('Grant not found', 'NOT_FOUND')
      }
      throw new EntitlementGrantError('Grant already revoked', 'ALREADY_REVOKED')
    }

    const revoked = await prisma.entitlementGrant.findUnique({
      where: { id: input.grantId }
    })

    await SecurityEventService.log({
      userId: input.actorUserId,
      eventType: 'ENTITLEMENT_GRANT_REVOKED',
      metadata: {
        grantId: input.grantId,
        businessId: revoked?.businessId ?? null,
        reason: input.reason.trim()
      }
    })

    return revoked
  },

  /**
   * Inspect the full grant history for a business (P2 requirement B).
   * Returns every grant — active, scheduled, expired and revoked — so the
   * administrative surface can distinguish current entitlement from
   * historical records. Admin-only, like every privileged grant operation.
   */
  async listGrantsForBusiness(input: {
    businessId: string
    actorUserId: string
  }) {
    await requireVerifiedAdmin(input.actorUserId)

    return prisma.entitlementGrant.findMany({
      where: { businessId: input.businessId },
      orderBy: { createdAt: 'desc' },
      include: {
        plan: { select: { code: true, name: true } },
        grantedBy: { select: { id: true, name: true, email: true } },
        revokedBy: { select: { id: true, name: true, email: true } }
      }
    })
  },

  /**
   * Effective trial end for a business: the later of the initial
   * policy-computed trialEndDate (Option A — remains authoritative for
   * initial trials) and the furthest endDate among currently ACTIVE,
   * non-revoked TRIAL grants. Scheduled grants do not count until their
   * startDate arrives; expired and revoked grants never extend the result.
   */
  async getEffectiveTrialEnd(input: {
    businessId: string
    businessTrialEnd: Date | null
  }): Promise<Date | null> {
    const now = new Date()
    const activeExtensions = await prisma.entitlementGrant.findMany({
      where: {
        businessId: input.businessId,
        type: 'TRIAL',
        revokedAt: null,
        startDate: { lte: now },
        endDate: { gt: now }
      },
      select: { endDate: true }
    })

    let effective = input.businessTrialEnd
    for (const grant of activeExtensions) {
      if (!effective || grant.endDate > effective) {
        effective = grant.endDate
      }
    }
    return effective
  }
}
