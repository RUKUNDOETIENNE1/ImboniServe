import type { NextApiRequest, NextApiResponse } from 'next'
import { getServerSession } from 'next-auth/next'
import { authOptions } from '@/pages/api/auth/[...nextauth]'
import { verifyPlatformAdmin, type PlatformPrincipal } from '@/lib/auth/platform-identity'
import { SecurityEventService } from '@/lib/services/security-event.service'

type ApiHandler = (req: NextApiRequest, res: NextApiResponse) => Promise<any> | any

/**
 * Canonical authorization wrapper for PLATFORM-WIDE API routes.
 *
 * - 401 when unauthenticated (no session / no user id).
 * - 403 for every authenticated principal that is not an active account with
 *   `User.isPlatformAdmin === true` in the database — tenant OWNER, MANAGER,
 *   ordinary staff and tenant `ADMIN` alike. Request-supplied values
 *   (query/body businessId, role arrays, headers) are never consulted.
 * - 500 (handler NOT invoked) if the identity check itself fails.
 *
 * On success the verified principal is attached as `req.platformAdmin`.
 */
export function requirePlatformAdmin(handler: ApiHandler): ApiHandler {
  return async (req: NextApiRequest, res: NextApiResponse) => {
    let session: any
    try {
      session = await getServerSession(req, res, authOptions)
    } catch (error) {
      console.error('[requirePlatformAdmin] session resolution failed:', error)
      return res.status(500).json({ error: 'Authorization check failed' })
    }

    const userId = session?.user?.id
    if (!session?.user || typeof userId !== 'string' || !userId) {
      return res.status(401).json({ error: 'Unauthorized' })
    }

    let principal: PlatformPrincipal | null
    try {
      principal = await verifyPlatformAdmin(userId)
    } catch (error) {
      console.error('[requirePlatformAdmin] identity verification failed:', error)
      return res.status(500).json({ error: 'Authorization check failed' })
    }

    if (!principal) {
      try {
        await SecurityEventService.log({
          userId,
          eventType: 'PERMISSION_DENIED',
          metadata: {
            reason: 'platform_admin_required',
            sessionRoles: Array.isArray(session.user.roles) ? session.user.roles.slice(0, 8) : [],
            url: req.url,
            method: req.method,
          },
        })
      } catch {}
      return res.status(403).json({ error: 'Forbidden' })
    }

    ;(req as any).platformAdmin = principal
    ;(req as any).session = session
    return handler(req, res)
  }
}
