import type { NextApiRequest, NextApiResponse } from 'next'
import { getServerSession } from 'next-auth/next'
import { authOptions } from '@/pages/api/auth/[...nextauth]'
import { EntitlementGrantService, EntitlementGrantError } from '@/lib/services/entitlement-grant.service'
import { prisma } from '@/lib/prisma'
import { successResponse, errorResponse } from '@/lib/api/response-helpers'
import { withErrorHandler } from '@/lib/middleware/error-handler.middleware'
import { requirePlatformAdmin } from '@/lib/middleware/platform-admin.middleware'

/**
 * GET  /api/admin/entitlement-grants?businessId=  — grant history
 * POST /api/admin/entitlement-grants              — create a grant
 *
 * Authorization is enforced inside EntitlementGrantService: the acting
 * user is always the authenticated session user, re-verified against the
 * database as an active platform ADMIN. Client-supplied actor identity
 * or role claims are never trusted.
 */
async function handler(req: NextApiRequest, res: NextApiResponse) {
  const session = await getServerSession(req, res, authOptions)
  const actorUserId = (session?.user as any)?.id
  if (!session?.user || !actorUserId) {
    return res.status(401).json(errorResponse('Unauthorized'))
  }

  if (req.method === 'GET') {
    const { businessId } = req.query
    if (!businessId || typeof businessId !== 'string') {
      return res.status(400).json(errorResponse('businessId is required'))
    }
    try {
      const [grants, plans] = await Promise.all([
        EntitlementGrantService.listGrantsForBusiness({ businessId, actorUserId }),
        prisma.plan.findMany({
          where: { isActive: true },
          select: { id: true, code: true, name: true },
          orderBy: { priceCents: 'asc' }
        })
      ])
      return res.status(200).json(successResponse({ grants, plans }))
    } catch (err) {
      return sendGrantError(res, err)
    }
  }

  if (req.method === 'POST') {
    const { businessId, type, planId, startDate, endDate, reason, reference } = req.body || {}
    if (!businessId || typeof businessId !== 'string') {
      return res.status(400).json(errorResponse('businessId is required'))
    }
    if (!planId || typeof planId !== 'string') {
      return res.status(400).json(errorResponse('planId is required'))
    }
    const start = startDate ? new Date(startDate) : null
    const end = endDate ? new Date(endDate) : null
    try {
      const grant = await EntitlementGrantService.createGrant({
        businessId,
        type,
        planId,
        startDate: start as Date,
        endDate: end as Date,
        reason,
        reference: typeof reference === 'string' ? reference : undefined,
        actorUserId
      })
      return res.status(201).json(successResponse(grant))
    } catch (err) {
      return sendGrantError(res, err)
    }
  }

  return res.status(405).json(errorResponse('Method not allowed'))
}

export function sendGrantError(res: NextApiResponse, err: unknown) {
  if (err instanceof EntitlementGrantError) {
    const status =
      err.code === 'FORBIDDEN' ? 403 :
      err.code === 'NOT_FOUND' ? 404 :
      err.code === 'ALREADY_REVOKED' ? 409 : 400
    return res.status(status).json(errorResponse(err.message))
  }
  throw err
}

export default requirePlatformAdmin(withErrorHandler(handler))
