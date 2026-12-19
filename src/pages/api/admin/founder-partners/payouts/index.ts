import { requirePlatformAdmin } from '@/lib/middleware/platform-admin.middleware'
import type { NextApiRequest, NextApiResponse } from 'next'
import { getServerSession } from 'next-auth'
import { authOptions } from '../../../auth/[...nextauth]'
import { prisma } from '@/lib/prisma'
import { isPlatformAdminRecord } from '@/lib/auth/platform-identity'

async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'Method not allowed' })
  }

  try {
    const session = await getServerSession(req, res, authOptions)
    if (!session?.user?.email) {
      return res.status(401).json({ error: 'Unauthorized' })
    }
    const user = await prisma.user.findUnique({ where: { email: session.user.email } })
    if (!isPlatformAdminRecord(user)) {
      return res.status(403).json({ error: 'Admin access required' })
    }

    const { status, limit, offset } = req.query
    const payouts = await prisma.founderPartnerPayout.findMany({
      where: {
        ...(status && { status: status as any }),
      },
      include: {
        partner: {
          select: { id: true, name: true, email: true, phone: true },
        },
      },
      orderBy: { createdAt: 'desc' },
      take: limit ? parseInt(limit as string) : 50,
      skip: offset ? parseInt(offset as string) : 0,
    })

    return res.status(200).json({ payouts })
  } catch (error: any) {
    console.error('Admin payouts error:', error)
    return res.status(500).json({ error: error.message || 'Internal server error' })
  }
}

export default requirePlatformAdmin(handler)
