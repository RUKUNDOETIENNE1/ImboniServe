import { NextApiRequest, NextApiResponse } from 'next'
import { prisma } from '@/lib/prisma'
import { completedRevenueWhere } from '@/lib/revenue/completed-revenue'
import { requirePermission } from '@/lib/middleware/permission.middleware'
import { resolveBusinessContext } from '@/lib/api/business-context'
import { requiresFeature } from '@/lib/middleware/withFeatureCheck'
import { getBusinessDayBoundary } from '@/lib/utils/timezone'

async function baseHandler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'Method not allowed' })
  }

  const ctx = await resolveBusinessContext(req, res)
  if (!ctx) return

  const { businessId } = ctx

  try {
    // Fetch business timezone for timezone-aware day boundary
    const business = await prisma.business.findUnique({
      where: { id: businessId },
      select: { timezone: true },
    })
    const { start: today, end: todayEnd } = getBusinessDayBoundary(new Date(), business?.timezone)
    const tomorrow = new Date(todayEnd.getTime() + 1)

    const yesterday = new Date(today.getTime() - 24 * 60 * 60 * 1000)

    const [todaySales, yesterdaySales, totalStaff, activeStaff, inventoryItems, tables] = await Promise.all([
      prisma.sale.aggregate({
        where: {
          businessId,
          createdAt: { gte: today, lt: tomorrow },
          ...completedRevenueWhere()
        },
        _sum: { totalAmountCents: true },
        _count: true
      }),
      prisma.sale.aggregate({
        where: {
          businessId,
          createdAt: { gte: yesterday, lt: today },
          ...completedRevenueWhere()
        },
        _sum: { totalAmountCents: true }
      }),
      prisma.user.count({
        where: { businessId }
      }),
      prisma.user.count({
        where: { businessId, isActive: true }
      }),
      prisma.inventoryItem.findMany({
        where: {
          businessId,
          isActive: true,
        },
        select: {
          currentStock: true,
          minStockLevel: true,
        }
      }),
      prisma.table.findMany({
        where: { businessId },
        select: {
          id: true,
          number: true,
          capacity: true,
          status: true
        }
      })
    ])

    const todayRevenue = (todaySales._sum.totalAmountCents || 0) / 100
    const yesterdayRevenue = (yesterdaySales._sum.totalAmountCents || 0) / 100
    const lowStockItems = inventoryItems.filter(i => {
      const min = Number(i.minStockLevel || 0)
      const cur = Number(i.currentStock || 0)
      if (min <= 0) return false
      return cur <= min
    }).length
    const revenueChange = yesterdayRevenue > 0 
      ? ((todayRevenue - yesterdayRevenue) / yesterdayRevenue * 100).toFixed(1)
      : '0'

    // Normalize tables safely (status may be null/uppercase, number may be non-numeric)
    const normalizedTables = (tables || []).map(t => ({
      id: (() => {
        const n = Number(t.number)
        if (Number.isFinite(n)) return n
        const digits = String(t.number || '').replace(/\D/g, '')
        return digits ? Number.parseInt(digits) : 0
      })(),
      status: typeof t.status === 'string' ? t.status.toLowerCase() : 'available',
      seats: typeof t.capacity === 'number' ? t.capacity : 0
    }))

    res.status(200).json({
      todaySales: {
        revenue: todayRevenue,
        count: todaySales._count,
        change: `${revenueChange}%`
      },
      staff: {
        total: totalStaff,
        active: activeStaff
      },
      inventory: {
        lowStockCount: lowStockItems
      },
      tables: normalizedTables
    })
  } catch (error) {
    console.error('Dashboard stats error:', error)
    // Return an explicit error to avoid masking failures on the frontend
    res.status(500).json({
      error: 'Failed to load dashboard stats. Please try again.',
    })
  }
}

// Apply commercial enforcement: Dashboard analytics requires analytics feature
export default requiresFeature('hasBasicReports')(baseHandler)
