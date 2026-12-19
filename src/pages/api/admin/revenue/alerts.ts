import { requirePlatformAdmin } from '@/lib/middleware/platform-admin.middleware'
import type { NextApiRequest, NextApiResponse } from 'next';
import { getServerSession } from 'next-auth/next';
import type { Session } from 'next-auth';
import { authOptions } from '@/pages/api/auth/[...nextauth]';
import { RevenueAlertService } from '@/lib/services/revenue-alert.service';
import { logger } from '@/lib/logger';

type AppSession = Session & { user?: Session['user'] & { roles?: string[]; role?: string; businessId?: string | null; id?: string } };

async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  try {
    // Check if user is authenticated and has admin role
    const session = await getServerSession(req, res, authOptions) as AppSession;
    if (!session) {
      return res.status(401).json({ error: 'Unauthorized' });
    }

    const userRoles = session.user?.roles || [];
    if (!userRoles.includes('ADMIN')) {
      return res.status(403).json({ error: 'Forbidden - Admin only' });
    }

    // Get query parameters
    const { severity, acknowledged, limit = '50', offset = '0' } = req.query;

    // Get alerts
    const alerts = await RevenueAlertService.getAlerts({
      severity: severity as any,
      acknowledged: acknowledged === 'true' ? true : acknowledged === 'false' ? false : undefined,
      limit: parseInt(limit as string),
      offset: parseInt(offset as string)
    });

    logger.info('Admin revenue alerts accessed', {
      accessedBy: session.user?.id
    });

    return res.status(200).json({
      success: true,
      alerts
    });
  } catch (error: any) {
    logger.error('Admin revenue alerts fetch failed', { error });
    return res.status(500).json({ error: 'Internal server error' });
  }
}

export default requirePlatformAdmin(handler)
