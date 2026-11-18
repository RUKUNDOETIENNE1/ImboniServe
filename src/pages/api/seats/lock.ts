import type { NextApiRequest, NextApiResponse } from 'next'
import { prisma } from '@/lib/prisma'
import { withRateLimit } from '@/lib/middleware/withRateLimit'
import { validateAccessToken } from '@/lib/services/qr-token.service'
import { extractOrderAccessToken } from '@/lib/api/public-order-auth'
import { getStaffBusinessId } from '@/lib/api/table-session-auth'
import crypto from 'crypto'

/**
 * Lock a seat for a user.
 * Requires proof of legitimate presence at this business's venue — a valid,
 * unconsumed QR order access token bound to the seat's business (the token is
 * issued only after a valid signed QR scan) or a staff session for that
 * business. Rate-limited per IP (in-memory, single-instance): seat squatting /
 * lock spam protection for the supervised single-venue pilot. Not a
 * distributed limiter — see docs/dbe environment checklist for scale
 * requirements.
 */
async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' })
  }

  const { seatId, tempId, tableSessionId } = req.body

  if (typeof seatId !== 'string' || typeof tempId !== 'string' || !seatId || !tempId) {
    return res.status(400).json({ error: 'Seat ID and temp ID required' })
  }

  try {
    // Resolve the seat's owning business — the authorization boundary.
    const seat = await prisma.seat.findUnique({
      where: { id: seatId },
      select: { id: true, isActive: true, table: { select: { businessId: true } } },
    })
    if (!seat || !seat.isActive) {
      return res.status(404).json({ error: 'Seat not found' })
    }
    const businessId = seat.table.businessId

    // Authorization: an unused QR_IN_VENUE order token for THIS business
    // (issued only after a valid signed QR scan at the venue) or a staff
    // session of the same business. QR_REMOTE / guest-minted tokens are
    // deliberately rejected — they do not prove physical presence.
    let authorized = false
    const token = extractOrderAccessToken(req)
    if (token) {
      try {
        const claims = await validateAccessToken(token, businessId)
        authorized = claims?.source === 'QR_IN_VENUE'
      } catch {
        authorized = false
      }
    }
    if (!authorized) {
      const staffBusinessId = await getStaffBusinessId(req, res)
      authorized = staffBusinessId === businessId
    }
    if (!authorized) {
      return res.status(401).json({ error: 'Valid order session or staff session required', code: 'UNAUTHORIZED' })
    }

    // Use transaction with serializable isolation for race condition prevention
    const result = await prisma.$transaction(async (tx) => {
      // 1. Check if seat has active session
      const activeSeatSession = await tx.seatSession.findFirst({
        where: {
          seatId,
          state: { in: ['locked', 'occupied'] },
          lockExpiresAt: { gt: new Date() }
        }
      })

      if (activeSeatSession) {
        // Check if it's the same user (refresh scenario)
        if (activeSeatSession.lockedByTempId === tempId) {
          // Extend lock for same user
          const updated = await tx.seatSession.update({
            where: { id: activeSeatSession.id },
            data: {
              lockExpiresAt: new Date(Date.now() + 10 * 60 * 1000), // +10 minutes
              updatedAt: new Date()
            },
            include: {
              seat: {
                select: {
                  seatNumber: true,
                  seatLabel: true
                }
              }
            }
          })
          return { seatSession: updated, sessionToken: updated.sessionToken, extended: true }
        }

        // Different user - conflict
        throw new Error('SEAT_TAKEN')
      }

      // 2. Clean up expired locks for this seat
      await tx.seatSession.updateMany({
        where: {
          seatId,
          state: 'locked',
          lockExpiresAt: { lt: new Date() }
        },
        data: {
          state: 'released',
          releasedAt: new Date()
        }
      })

      // 3. Create new seat session
      const sessionToken = crypto.randomBytes(32).toString('base64url')
      const lockExpiresAt = new Date(Date.now() + 10 * 60 * 1000) // 10 minutes

      const seatSession = await tx.seatSession.create({
        data: {
          seatId,
          tableSessionId: tableSessionId || null,
          state: 'locked',
          lockedAt: new Date(),
          lockExpiresAt,
          lockedByTempId: tempId,
          sessionToken
        },
        include: {
          seat: {
            select: {
              seatNumber: true,
              seatLabel: true
            }
          }
        }
      })

      return { seatSession, sessionToken, extended: false }
    }, {
      isolationLevel: 'Serializable',
      timeout: 5000
    })

    return res.status(200).json({
      success: true,
      sessionToken: result.sessionToken,
      lockExpiresAt: result.seatSession.lockExpiresAt,
      seatLabel: result.seatSession.seat.seatLabel || `Seat ${result.seatSession.seat.seatNumber}`,
      extended: result.extended
    })
  } catch (error: any) {
    console.error('Failed to lock seat:', error)

    if (error.message === 'SEAT_TAKEN') {
      return res.status(409).json({
        error: 'This seat is already in use. Please choose another.',
        code: 'SEAT_TAKEN'
      })
    }

    if (error.code === 'P2028' || error.code === 'P2034'
        || /could not serialize|deadlock/i.test(String(error?.message || ''))) {
      return res.status(409).json({
        error: 'Seat is currently being selected. Please try again.',
        code: 'TRANSACTION_CONFLICT'
      })
    }

    return res.status(500).json({ error: 'Failed to lock seat' })
  }
}

export default withRateLimit(handler, { windowMs: 60 * 1000, maxRequests: 30 })
