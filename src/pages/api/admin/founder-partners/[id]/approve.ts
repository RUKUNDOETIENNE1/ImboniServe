import { requirePlatformAdmin } from '@/lib/middleware/platform-admin.middleware'
import type { NextApiRequest, NextApiResponse } from 'next'
import { getServerSession } from 'next-auth'
import { authOptions } from '../../../auth/[...nextauth]'
import { prisma } from '@/lib/prisma'
import { FounderPartnerService } from '@/lib/services/founder-partner.service'
import { withRateLimit } from '@/lib/middleware/withRateLimit'
import { isPlatformAdminRecord } from '@/lib/auth/platform-identity'

async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'POST') {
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

    const { id } = req.query
    if (!id || typeof id !== 'string') {
      return res.status(400).json({ error: 'Partner ID is required' })
    }

    const { reviewNotes, commissionRatePercent } = req.body

    const partner = await FounderPartnerService.approvePartner({
      partnerId: id,
      reviewedBy: user.id,
      reviewNotes,
      commissionRatePercent,
    })

    return res.status(200).json({ partner })
  } catch (error: any) {
    console.error('Approve partner error:', error)
    return res.status(500).json({ error: error.message || 'Internal server error' })
  }
}

export default requirePlatformAdmin(withRateLimit(handler, {
  windowMs: 60 * 1000,
  maxRequests: 20,
}))
