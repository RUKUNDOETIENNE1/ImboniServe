import { NextApiRequest, NextApiResponse } from 'next'
import { prisma } from '@/lib/prisma'
import { requirePermission } from '@/lib/middleware/permission.middleware'
import { resolveBusinessContext } from '@/lib/api/business-context'
import { TableManagementPluginAdapter } from '@/lib/die/business-as-plugin/table-management/table.adapter'
import { shadowBindings } from '@/lib/die/business-as-plugin/shadow/shadow-bindings'
import { routeDomainEvent } from '@/lib/die/business-as-plugin/conversion/event-router'
import { requiresFeature } from '@/lib/middleware/withFeatureCheck'
import { withSubscriptionCheck } from '@/lib/middleware/withSubscriptionCheck'

async function baseHandler(req: NextApiRequest, res: NextApiResponse) {
  const ctx = await resolveBusinessContext(req, res)
  if (!ctx) return

  const { businessId } = ctx
  const tableId = req.query.id as string

  try {
    if (req.method === 'GET') {
      const table = await prisma.table.findFirst({
        where: { id: tableId, businessId },
        select: {
          id: true,
          number: true,
          capacity: true,
          status: true,
          assignedWaiter: {
            select: {
              id: true,
              name: true
            }
          },
          _count: {
            select: {
              seats: true
            }
          }
        }
      })

      if (!table) {
        return res.status(404).json({ error: 'Table not found' })
      }

      return res.status(200).json(table)
    }

    if (req.method === 'PUT' || req.method === 'PATCH') {
      const { number, capacity, status, assignedWaiterId } = req.body

      const table = await prisma.table.findFirst({
        where: { id: tableId, businessId }
      })

      if (!table) {
        return res.status(404).json({ error: 'Table not found' })
      }

      const before = await prisma.table.findFirst({ where: { id: tableId, businessId } })
      const updated = await prisma.table.update({
        where: { id: tableId },
        data: {
          ...(number && { number }),
          ...(capacity && { capacity: parseInt(capacity) }),
          ...(status && { status }),
          ...(assignedWaiterId !== undefined && { assignedWaiterId })
        },
        select: {
          id: true,
          number: true,
          capacity: true,
          status: true,
          assignedWaiter: {
            select: {
              id: true,
              name: true
            }
          }
        }
      })

      // Shadow taps (feature-flagged inside router/bindings)
      try {
        const adapter = new TableManagementPluginAdapter()
        const nowTs = new Date().toISOString()
        if (status && before?.status !== status) {
          await routeDomainEvent(adapter, shadowBindings, {
            domain: 'table-management',
            type: 'TABLE_STATUS_UPDATED',
            timestamp: nowTs,
            businessId,
            severity: 'INFO',
            data: { tableId: tableId, status },
          })
        }
        if (assignedWaiterId !== undefined && before?.assignedWaiterId !== assignedWaiterId) {
          await routeDomainEvent(adapter, shadowBindings, {
            domain: 'table-management',
            type: 'WAITER_ASSIGNED',
            timestamp: nowTs,
            businessId,
            severity: 'INFO',
            data: { tableId: tableId, waiterId: assignedWaiterId },
          })
        }
      } catch {}

      return res.status(200).json({ table: updated })
    }

    if (req.method === 'DELETE') {
      const table = await prisma.table.findFirst({
        where: { id: tableId, businessId }
      })

      if (!table) {
        return res.status(404).json({ error: 'Table not found' })
      }

      await prisma.table.delete({
        where: { id: tableId }
      })

      return res.status(200).json({ message: 'Table deleted' })
    }

    return res.status(405).json({ error: 'Method not allowed', code: 'METHOD_NOT_ALLOWED' })
  } catch (error) {
    console.error('Table update error:', error)
    return res.status(500).json({ error: 'Internal server error' })
  }
}

// Apply commercial enforcement: Tables require Starter plan or higher
const handler = requiresFeature('hasTables')(baseHandler)

export default withSubscriptionCheck(requirePermission('tables.read')(handler))
