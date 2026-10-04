import type { NextApiRequest, NextApiResponse } from 'next'
import { resolveBusinessContext } from '@/lib/api/business-context'
import { prisma } from '@/lib/prisma'
import { getDailyBriefingView, type BriefingPeriod } from '@/lib/daily-briefings/pilot-view'

const ALLOWED_ROLES = new Set(['OWNER', 'MANAGER', 'ADMIN', 'SUPERVISOR'])
const PERIODS = new Set<BriefingPeriod>(['today', 'yesterday'])

/**
 * GET /api/intelligence/daily-briefing?period=today|yesterday[&refresh=1]
 * Tenant-scoped: businessId always comes from the authenticated session.
 */
export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' })

  const ctx = await resolveBusinessContext(req, res)
  if (!ctx) return

  if (!ctx.roles.some((r) => ALLOWED_ROLES.has(r))) {
    return res.status(403).json({ error: 'Access denied. Manager role required.' })
  }

  const period = String(req.query.period || 'today') as BriefingPeriod
  if (!PERIODS.has(period)) return res.status(400).json({ error: 'period must be today or yesterday' })

  try {
    const business = await prisma.business.findUnique({
      where: { id: ctx.businessId },
      select: { timezone: true },
    })
    const view = await getDailyBriefingView({
      businessId: ctx.businessId,
      period,
      timezone: business?.timezone || undefined,
      forceRegenerate: req.query.refresh === '1',
    })
    return res.status(200).json(view)
  } catch (error) {
    console.error('Daily briefing error:', error)
    return res.status(500).json({ error: 'Failed to load daily briefing' })
  }
}
