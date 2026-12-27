import type { NextApiRequest, NextApiResponse } from 'next'
import { getServerSession } from 'next-auth/next'
import { authOptions } from '@/pages/api/auth/[...nextauth]'
import { EntitlementGrantService } from '@/lib/services/entitlement-grant.service'
import { successResponse, errorResponse } from '@/lib/api/response-helpers'
import { withErrorHandler } from '@/lib/middleware/error-handler.middleware'
import { requirePlatformAdmin } from '@/lib/middleware/platform-admin.middleware'
import { sendGrantError } from '../index'

/**
 * POST /api/admin/entitlement-grants/[id]/revoke  { reason }
 *
 * Revokes an entitlement grant. The grant row is preserved (history) —
 * only its revokedAt/revokedBy/revokedReason provenance is set. Actor
 * verification happens inside the service against the database.
 */
async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'POST') {
    return res.status(405).json(errorResponse('Method not allowed'))
  }

  const session = await getServerSession(req, res, authOptions)
  const actorUserId = (session?.user as any)?.id
  if (!session?.user || !actorUserId) {
    return res.status(401).json(errorResponse('Unauthorized'))
  }

  const { id } = req.query
  if (!id || typeof id !== 'string') {
    return res.status(400).json(errorResponse('Grant ID is required'))
  }

  const { reason } = req.body || {}
  try {
    const grant = await EntitlementGrantService.revokeGrant({
      grantId: id,
      reason,
      actorUserId
    })
    return res.status(200).json(successResponse(grant))
  } catch (err) {
    return sendGrantError(res, err)
  }
}

export default requirePlatformAdmin(withErrorHandler(handler))
