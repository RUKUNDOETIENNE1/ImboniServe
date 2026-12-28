import type { NextApiRequest, NextApiResponse } from 'next'
import { prisma } from '@/lib/prisma'

import { requirePermission } from '@/lib/middleware/permission.middleware'
import { resolveBusinessContext } from '@/lib/api/business-context'
import { requiresFeature } from '@/lib/middleware/withFeatureCheck'
import { getBusinessDayBoundary } from '@/lib/utils/timezone'
import { withSubscriptionCheck } from '@/lib/middleware/withSubscriptionCheck'

async function baseHandler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'Method not allowed' })
  }

  try {
    const { branchId } = req.query as { branchId?: string }
    const ctx = await resolveBusinessContext(req, res)
    if (!ctx) return
    const { businessId: userBusinessId, roles: userRoles } = ctx

    const now = new Date()

    const where: any = {
      status: { not: 'CANCELLED' },
      // Phase 3R — P2-1: hide abandoned QR drafts. A QR-sourced order only
      // becomes actionable once the customer confirms it (customerConfirmedAt)
      // or the canonical dispatcher has actually dispatched it (e.g. paid
      // WEB orders and add-on items that bypass the confirm step).
      NOT: {
        orderSource: { in: ['QR_IN_VENUE', 'QR_REMOTE'] },
        customerConfirmedAt: null,
        kitchenDispatchStatus: 'pending',
      },
    }

    const isAdmin = userRoles.includes('ADMIN')

    if (branchId) {
      if (!isAdmin && userBusinessId && branchId !== userBusinessId) {
        return res.status(403).json({ error: 'Forbidden' })
      }
      where.businessId = branchId
    } else if (userBusinessId) {
      where.businessId = userBusinessId
    }

    // Fetch business timezone for timezone-aware day boundary
    const business = where.businessId ? await prisma.business.findUnique({
      where: { id: where.businessId },
      select: { timezone: true },
    }) : null
    const { start } = getBusinessDayBoundary(now, business?.timezone)
    where.createdAt = { gte: start }

    const orders = await prisma.sale.findMany({
      where,
      include: {
        items: { include: { menuItem: true } },
        business: { select: { id: true, name: true } },
        table: { select: { id: true, number: true } },
        tableSession: {
          select: {
            id: true,
            participants: {
              select: { id: true, name: true },
            },
          },
        },
        participant: {
          select: { id: true, name: true },
        },
      },
      orderBy: [
        { createdAt: 'asc' },
      ],
    })

    // Group by kitchen status
    const grouped = {
      pending: orders.filter(o => o.kitchenStatus === 'pending'),
      accepted: orders.filter(o => o.kitchenStatus === 'accepted'),
      preparing: orders.filter(o => o.kitchenStatus === 'preparing'),
      almost_ready: orders.filter(o => o.kitchenStatus === 'almost_ready'),
      ready: orders.filter(o => o.kitchenStatus === 'ready'),
      served: orders.filter(o => o.kitchenStatus === 'served'),
    }

    return res.status(200).json({ orders, grouped })
  } catch (error) {
    console.error('Kitchen orders error:', error)
    return res.status(500).json({ error: 'Internal server error' })
  }
}

// Apply commercial enforcement: Kitchen Tickets require Starter plan or higher
const handler = requiresFeature('hasKitchenTickets')(baseHandler)

export default withSubscriptionCheck(requirePermission('orders.read')(handler))
