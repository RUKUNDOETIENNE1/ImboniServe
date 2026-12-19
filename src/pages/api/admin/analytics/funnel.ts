import { requirePlatformAdmin } from '@/lib/middleware/platform-admin.middleware'
import type { NextApiRequest, NextApiResponse } from 'next';
import { getServerSession } from 'next-auth/next';
import type { Session } from 'next-auth';
import { authOptions } from '@/pages/api/auth/[...nextauth]';
import { RevenueAnalyticsService } from '@/lib/services/revenue-analytics.service';
import { logger } from '@/lib/logger';

type AppSession = Session & { user?: Session['user'] & { roles?: string[]; role?: string; businessId?: string | null; id?: string } };

async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  try {
    const session = await getServerSession(req, res, authOptions) as AppSession;
    if (!session) {
      return res.status(401).json({ error: 'Unauthorized' });
    }

    const userRole = session.user?.role || (session.user?.roles?.[0]);
    if (userRole !== 'ADMIN') {
      return res.status(403).json({ error: 'Admin access required' });
    }

    const { startDate, endDate, marketerId } = req.query;

    const funnel = await RevenueAnalyticsService.getConversionFunnel({
      startDate: startDate ? new Date(startDate as string) : undefined,
      endDate: endDate ? new Date(endDate as string) : undefined,
      marketerId: marketerId as string | undefined
    });

    return res.status(200).json({ funnel });
  } catch (error: any) {
    logger.error('Failed to get conversion funnel', { error });
    return res.status(500).json({ error: 'Internal server error' });
  }
}

export default requirePlatformAdmin(handler)
