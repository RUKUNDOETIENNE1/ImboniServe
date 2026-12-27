import type { NextApiRequest, NextApiResponse } from 'next'
import { getServerSession } from 'next-auth/next'
import { authOptions } from '@/pages/api/auth/[...nextauth]'
import { prisma } from '@/lib/prisma'
import { InTouchService } from '@/lib/services/intouch.service'
import { IremboPayService } from '@/lib/services/irembopay.service'
import { successResponse, errorResponse } from '@/lib/api/response-helpers'
import { withErrorHandler } from '@/lib/middleware/error-handler.middleware'
import { ensurePaymentLedgerEvent } from '@/lib/services/payment-ledger-events.service'
import { casTransactionStatus, initiationClosed } from '@/lib/services/payment-status-cas.service'
import { requiresFeature } from '@/lib/middleware/withFeatureCheck'

async function baseHandler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'POST') {
    return res.status(405).json(errorResponse('Method not allowed'))
  }

  const session = await getServerSession(req, res, authOptions)
  if (!session?.user) {
    return res.status(401).json(errorResponse('Unauthorized'))
  }

  const { id } = req.query
  const { phone } = req.body as { phone?: string }

  if (!id || typeof id !== 'string') {
    return res.status(400).json(errorResponse('Reservation ID is required'))
  }
  if (!phone) {
    return res.status(400).json(errorResponse('Phone number is required'))
  }

  try {
    const reservation = await prisma.reservation.findUnique({ where: { id } })
    if (!reservation) {
      return res.status(404).json(errorResponse('Reservation not found'))
    }

    // Tenant isolation: only staff of the reservation's business may initiate
    // a deposit charge against its customer.
    const sessionBusinessId = (session.user as any).businessId
    if (reservation.businessId !== sessionBusinessId) {
      return res.status(403).json(errorResponse('Forbidden'))
    }

    if (!reservation.depositCents || reservation.depositCents <= 0) {
      return res.status(400).json(errorResponse('No deposit configured for this reservation'))
    }

    // Generate unique request transaction ID
    const requestTransactionId = InTouchService.generateRequestTransactionId()

    // Create payment transaction in cents
    const amountCents = reservation.depositCents
    const amountRwf = Math.round(amountCents / 100)

    const business = await prisma.business.findUnique({
      where: { id: reservation.businessId },
      select: { currency: true, taxRate: true }
    })

    // VAT: extract from the VAT-inclusive deposit gross using the business's
    // configured tax rate (0 = not configured / legitimately non-VAT).
    const { vatAmountCents, exVatAmountCents } = IremboPayService.calculateVATAmounts(
      amountCents,
      business?.taxRate ?? 0
    )

    const payment = await prisma.paymentTransaction.create({
      data: {
        invoiceNumber: `RES-DEP-${Date.now()}-${Math.random().toString(36).substring(7).toUpperCase()}`,
        transactionId: requestTransactionId,
        referenceId: reservation.id,
        amountCents,
        currency: business?.currency || 'RWF',
        vatAmountCents,
        exVatAmountCents,
        gatewayFeeEstimatedCents: 0,
        platformFeeCents: 0,
        netToBusinessCents: amountCents,
        payerPhone: phone,
        status: 'PENDING',
        gateway: 'INTOUCH',
        paymentMethod: phone.startsWith('078') || phone.startsWith('079') ? 'MTN_MOBILE_MONEY' : 'AIRTEL_MONEY',
        paymentProvider: phone.startsWith('078') || phone.startsWith('079') ? 'MTN' : 'AIRTEL',
        businessId: reservation.businessId,
        callbackUrl: `${process.env.NEXTAUTH_URL}/api/webhooks/intouch`,
        rawRequest: {
          reservationId: reservation.id,
          type: 'RESERVATION_DEPOSIT',
        },
      },
    })

    const intouchResponse = await InTouchService.requestPayment({
      amount: amountRwf,
      mobilePhoneNo: phone,
      requestTransactionId,
      callbackUrl: `${process.env.NEXTAUTH_URL}/api/webhooks/intouch`,
    })

    // Stage 10c / R10-04: the initiation response may only be persisted
    // while the deposit transaction is still PENDING — a webhook that
    // already confirmed (or refunded) it is authoritative.
    const initiated = await casTransactionStatus(payment.id, ['PENDING'], {
      rawCallback: intouchResponse as any,
      status: InTouchService.isSuccess(intouchResponse.responsecode)
        ? 'SUCCESS'
        : InTouchService.isPending(intouchResponse.responsecode)
        ? 'PENDING'
        : 'FAILED',
      paidAt: InTouchService.isSuccess(intouchResponse.responsecode) ? new Date() : null,
    })
    if (initiated.applied) {
      await ensurePaymentLedgerEvent(payment.id, undefined, {
        source: 'reservations/deposit/initiate',
        reservationId: reservation.id,
        responsecode: intouchResponse.responsecode,
      })
    } else {
      console.warn('[Reservation Deposit] Initiation response discarded — transaction already advanced:', {
        paymentId: payment.id,
        currentStatus: initiated.current,
      })
      if (initiationClosed(initiated)) {
        return res.status(409).json(errorResponse('Payment transaction reached a terminal state', { code: 'PAYMENT_TERMINAL', paymentId: payment.id }))
      }
    }

    return res.status(200).json(successResponse({
      status: (initiated.applied
        ? InTouchService.isPending(intouchResponse.responsecode)
        : initiated.current !== 'SUCCESS') ? 'pending' : 'success',
      paymentId: payment.id,
      reservationId: reservation.id,
      amountCents,
    }))
  } catch (error: any) {
    console.error('[Reservation Deposit] Error:', error)
    return res.status(500).json(errorResponse(error.message || 'Failed to initiate deposit'))
  }
}

// Apply commercial enforcement: Reservations require Professional plan or higher
const handler = requiresFeature('hasReservations')(baseHandler)

export default withErrorHandler(handler)
