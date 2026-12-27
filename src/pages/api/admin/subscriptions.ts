import { requirePlatformAdmin } from '@/lib/middleware/platform-admin.middleware'
import { NextApiRequest, NextApiResponse } from 'next'
import { prisma } from '@/lib/prisma'

async function handler(req: NextApiRequest, res: NextApiResponse) {
  try {
    if (req.method === 'GET') {
      const subscriptions = await prisma.subscription.findMany({
        include: {
          business: {
            select: {
              id: true,
              name: true,
              city: true
            }
          },
          plan: {
            select: {
              id: true,
              name: true,
              code: true
            }
          }
        },
        orderBy: { createdAt: 'desc' }
      })

      return res.status(200).json({ subscriptions })
    }

    return res.status(405).json({ error: 'Method not allowed' })
  } catch (error) {
    console.error('Admin subscriptions error:', error)
    return res.status(500).json({ error: 'Internal server error' })
  }
}

export default requirePlatformAdmin(handler)
