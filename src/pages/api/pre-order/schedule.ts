import type { NextApiRequest, NextApiResponse } from 'next'
import { getServerSession } from 'next-auth/next'
import { authOptions } from '@/pages/api/auth/[...nextauth]'
import { prisma } from '@/lib/prisma'
import { createOrder as engineCreateOrder } from '@/lib/order-engine'
import { successResponse, errorResponse, unauthorizedResponse } from '@/lib/api/response-helpers'
import { withErrorHandler } from '@/lib/middleware/error-handler.middleware'

async function handler(req: NextApiRequest, res: NextApiResponse) {
  const session = await getServerSession(req, res, authOptions)

  if (!session?.user) {
    return res.status(401).json(unauthorizedResponse())
  }

  if (req.method !== 'POST') {
    return res.status(405).json(errorResponse('Method not allowed'))
  }

  const { businessId, items, scheduledAt, customerName, customerPhone, orderType } = req.body

  if (!items || !Array.isArray(items) || items.length === 0 || !scheduledAt) {
    return res.status(400).json(errorResponse('items and scheduledAt are required'))
  }

  // Validate scheduled time is in the future
  const scheduledTime = new Date(scheduledAt)
  if (scheduledTime <= new Date()) {
    return res.status(400).json(errorResponse('Scheduled time must be in the future'))
  }

  // Server-authoritative tenant context: the business is derived from the
  // referenced menu items, never trusted from the request body. Every item
  // must exist and belong to exactly one business.
  const requestedIds = items.map((item: any) => item.menuItemId)
  const menuItems = await prisma.menuItem.findMany({
    where: { id: { in: requestedIds } }
  })

  if (menuItems.length !== new Set(requestedIds).size) {
    return res.status(400).json(errorResponse('One or more menu items were not found'))
  }

  const itemBusinessIds = new Set(menuItems.map(mi => mi.businessId))
  if (itemBusinessIds.size !== 1) {
    return res.status(400).json(errorResponse('All items must belong to a single business'))
  }

  const authoritativeBusinessId = menuItems[0].businessId

  if (businessId && businessId !== authoritativeBusinessId) {
    return res.status(403).json(errorResponse('businessId does not match the items\' business'))
  }

  // Staff sessions may only schedule within their own business; customer
  // accounts (no businessId) may schedule at the items' business.
  const staffBusinessId = (session.user as any).businessId
  if (staffBusinessId && staffBusinessId !== authoritativeBusinessId) {
    return res.status(403).json(errorResponse('Cannot schedule orders for another business'))
  }

  // Canonical Order Engine (G2-C): basket economics + Sale/SaleItem
  // persistence. Scheduling semantics stay with this route.
  const { sale: order } = await engineCreateOrder({
    businessId: authoritativeBusinessId,
    items: items.map((item: any) => ({
      menuItemId: item.menuItemId,
      quantity: item.quantity,
      notes: item.notes,
      instructionTags: Array.isArray(item.instructionTags) ? item.instructionTags : [],
    })),
    orderSource: 'QR_REMOTE',
    userId: (session.user as any).id,
    paymentMethod: 'CASH',
    status: 'PENDING',
    scheduledAt: scheduledTime,
    customerName: customerName || session.user.name,
    customerPhone: customerPhone || (session.user as any).phone,
    orderNumber: `PRE-${Date.now()}-${Math.random().toString(36).substr(2, 6).toUpperCase()}`,
    include: {
      items: {
        include: {
          menuItem: { select: { name: true } }
        }
      }
    },
  })

  return res.status(201).json(successResponse({
    order,
    message: `Pre-order scheduled for ${scheduledTime.toLocaleString()}`,
    estimatedReady: new Date(scheduledTime.getTime() + 30 * 60000).toLocaleString()
  }, 'Pre-order created successfully'))
}

export default withErrorHandler(handler)
