import type { NextApiRequest, NextApiResponse } from 'next'
import { prisma } from '@/lib/prisma'
import { InTouchService } from '@/lib/services/intouch.service'
import { IremboPayService } from '@/lib/services/irembopay.service'
import { withRateLimit } from '@/lib/middleware/withRateLimit'
import { withErrorHandler } from '@/lib/middleware/error-handler.middleware'
import { requirePermission } from '@/lib/middleware/permission.middleware'
import { resolveBusinessContext } from '@/lib/api/business-context'
import { successResponse, errorResponse } from '@/lib/api/response-helpers'
import { ensurePaymentLedgerEvent } from '@/lib/services/payment-ledger-events.service'
import { casTransactionStatus, initiationClosed } from '@/lib/services/payment-status-cas.service'
import { convertMinorUnits, getDefaultPaymentRateMaxAgeHours, getRateTypeForOperation } from '@/lib/services/currency-exchange.service'
import { calculateConvenienceFee } from '@/lib/pricing/fee-calculator'
import { FEE_CONFIG } from '@/lib/pricing/fee-config'

/**
 * POST /api/payments/intouch/initiate
 * Initiate Mobile Money payment via InTouch
 */
async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'POST') {
    return res.status(405).json(errorResponse('Method not allowed'))
  }

  const ctx = await resolveBusinessContext(req, res)
  if (!ctx) return

  const { amount, phone, orderId, description } = req.body

  // Validate inputs
  if (!amount || !phone) {
    return res.status(400).json(errorResponse('Amount and phone number are required'))
  }

  if (typeof amount !== 'number' || amount <= 0) {
    return res.status(400).json(errorResponse('Invalid amount'))
  }

  try {
    // Fetch business currency for the transaction record
    // Note: InTouch may only support RWF — this is a provider constraint.
    // We still read from business.currency for the transaction record.
    const business = await prisma.business.findUnique({
      where: { id: ctx.businessId },
      select: { currency: true, taxRate: true }
    })

    // J2 P1-1: When an orderId is supplied it must resolve to a Sale owned by
    // this business — never trust an arbitrary client-provided sale reference.
    // The order amount is then derived from the Sale itself, not from the
    // client-supplied `amount`, so the PaymentTransaction ↔ Sale financial
    // relationship the webhook later validates is deterministic.
    let saleOrderAmountCents: number | null = null
    if (orderId) {
      const sale = await prisma.sale.findFirst({
        where: { id: orderId, businessId: ctx.businessId },
        select: { id: true, totalAmountCents: true, paymentStatus: true },
      })
      if (!sale) {
        return res.status(404).json(errorResponse('Order not found for this business'))
      }
      // R8.1 / Option A: a fully refunded order is permanently closed. A new
      // purchase requires a new order — never reopen or re-pay this one.
      // Rejected before any PaymentTransaction or provider call is created.
      if (sale.paymentStatus === 'REFUNDED') {
        return res.status(409).json(errorResponse(
          'This order has been refunded and is permanently closed. Please create a new order to make another purchase.',
          { code: 'ORDER_REFUNDED_CLOSED' }
        ))
      }
      // R9: an already-paid order cannot be meaningfully re-paid — the
      // completion path would no-op while the customer is charged again.
      if (sale.paymentStatus === 'COMPLETED' || sale.paymentStatus === 'PAID') {
        return res.status(409).json(errorResponse(
          'This order is already paid. Please create a new order for another purchase.',
          { code: 'ORDER_ALREADY_PAID' }
        ))
      }
      saleOrderAmountCents = sale.totalAmountCents
    }

    // Order amount in major units: derived from the Sale when linked,
    // otherwise the standalone amount supplied by the caller.
    const baseAmount = saleOrderAmountCents !== null ? saleOrderAmountCents / 100 : amount

    // Generate unique transaction ID
    const requestTransactionId = InTouchService.generateRequestTransactionId()

    // Digital Payment Convenience Fee (PD-01): applied at this rail only —
    // never embedded in Sale.totalAmountCents. FEE_CONFIG carries the
    // published policy (5%, min/max caps); do not hardcode the percent.
    const railPaymentMethod = phone.startsWith('078') || phone.startsWith('079')
      ? 'MTN_MOBILE_MONEY'
      : 'AIRTEL_MONEY'
    const feeCalc = calculateConvenienceFee(baseAmount, railPaymentMethod, true, 0)
    const paymentFee = feeCalc.feeApplied ? feeCalc.convenienceFee : 0
    const totalAmount = baseAmount + paymentFee

    const orderCurrency = (business?.currency || 'RWF').toUpperCase()
    const paymentCurrency = 'RWF'
    // orderAmountCents is the pre-fee order total — the value the webhook
    // compares against Sale.totalAmountCents during completion.
    const orderAmountCents = Math.round(baseAmount * 100)
    // What the customer is actually charged — the fee-inclusive gross.
    let paymentAmountCents = totalAmount * 100
    let exchangeRateSnapshotId: string | null = null
    let exchangeRateValue: string | null = null
    let exchangeRateType: 'AVERAGE' | 'BUYING' | 'SELLING' | null = null
    let exchangeRateSource: string | null = null
    let exchangeRateBaseCurrency: string | null = null
    let exchangeRateQuoteCurrency: string | null = null
    let exchangeRateEffectiveDate: Date | null = null
    let exchangeRateRecordId: string | null = null

    if (orderCurrency !== paymentCurrency) {
      // Convert the fee-inclusive gross — that is what the customer is charged.
      const converted = await convertMinorUnits(totalAmount * 100, orderCurrency, paymentCurrency, {
        rateType: getRateTypeForOperation('payment'),
        maxAgeHours: getDefaultPaymentRateMaxAgeHours(),
        allowStale: false,
      })
      paymentAmountCents = converted.toAmountMinor
      exchangeRateSnapshotId = converted.rateSnapshot.rateId !== 'IDENTITY' ? converted.rateSnapshot.rateId : null
      exchangeRateValue = converted.rateSnapshot.rate.toString()
      exchangeRateType = converted.rateSnapshot.rateType
      exchangeRateSource = converted.rateSnapshot.source
      exchangeRateBaseCurrency = converted.rateSnapshot.fromCurrency
      exchangeRateQuoteCurrency = converted.rateSnapshot.toCurrency
      exchangeRateEffectiveDate = converted.rateSnapshot.effectiveDate
      exchangeRateRecordId = converted.rateSnapshot.sourceRecordId || null
    }

    // Internal cost breakdown (not shown to customer).
    // gatewayFeeEstimatedCents is an internal ESTIMATE of the provider's
    // processing cost — the authoritative provider fee comes from InTouch
    // settlement/reconciliation data (PD-01). It is never part of the order.
    const gatewayFeeCents = Math.round(paymentAmountCents * 0.03)
    const platformMarginCents = Math.max(0, paymentFee * 100 - gatewayFeeCents)

    // VAT: extract from the VAT-inclusive payment gross using the business's
    // configured tax rate (RW default 18%). taxRate 0 = business not configured /
    // legitimately non-VAT — the configured architecture is preserved.
    const { vatAmountCents, exVatAmountCents } = IremboPayService.calculateVATAmounts(
      paymentAmountCents,
      business?.taxRate ?? 0
    )

    // Generate invoice number
    const invoiceNumber = `INV-${Date.now()}-${Math.random().toString(36).substring(7).toUpperCase()}`

    // Create payment record
    const payment = await prisma.paymentTransaction.create({
      data: {
        invoiceNumber,
        transactionId: requestTransactionId,
        referenceId: orderId,
        amountCents: paymentAmountCents,
        currency: paymentCurrency,
        orderAmountCents,
        orderCurrency,
        paymentAmountCents,
        paymentCurrency,
        settlementAmountCents: paymentAmountCents,
        settlementCurrency: paymentCurrency,
        exchangeRateSnapshotId: exchangeRateSnapshotId || undefined,
        exchangeRateValue: exchangeRateValue || undefined,
        exchangeRateType: exchangeRateType || undefined,
        exchangeRateSource: exchangeRateSource || undefined,
        exchangeRateBaseCurrency: exchangeRateBaseCurrency || undefined,
        exchangeRateQuoteCurrency: exchangeRateQuoteCurrency || undefined,
        exchangeRateEffectiveDate: exchangeRateEffectiveDate || undefined,
        exchangeRateRecordId: exchangeRateRecordId || undefined,
        vatAmountCents,
        exVatAmountCents,
        gatewayFeeEstimatedCents: gatewayFeeCents, // 3% InTouch fee (internal)
        platformFeeCents: platformMarginCents, // Net platform margin after gateway cost
        netToBusinessCents: Math.round(baseAmount * 100),
        payerPhone: phone,
        status: 'PENDING',
        gateway: 'INTOUCH',
        paymentMethod: railPaymentMethod,
        paymentProvider: phone.startsWith('078') || phone.startsWith('079') ? 'MTN' : 'AIRTEL',
        businessId: ctx.businessId,
        rawRequest: {
          originalAmount: baseAmount,
          originalCurrency: orderCurrency,
          paymentAmountCents,
          paymentCurrency,
          exchangeRateType,
          exchangeRateSource,
          exchangeRateDate: exchangeRateEffectiveDate?.toISOString() || null,
          paymentFee, // Digital Payment Convenience Fee (customer-facing)
          gatewayFeeCents, // provider cost estimate (internal)
          platformMarginCents, // fee minus estimated provider cost (internal)
          phone,
          orderId,
          description,
        },
      },
    })

    // Prepare callback URL
    const callbackUrl = `${process.env.NEXTAUTH_URL}/api/webhooks/intouch`

    // Request payment from InTouch
    const paymentAmountInRwfUnits = Math.round(paymentAmountCents / 100)
    const response = await InTouchService.requestPayment({
      amount: paymentAmountInRwfUnits,
      mobilePhoneNo: phone,
      requestTransactionId,
      callbackUrl,
    })

    // Stage 10c / R10-04: persist the initiation response only while the
    // transaction is still PENDING. A webhook that committed while the
    // provider call was in flight (SUCCESS/FAILED/PROCESSING/REFUNDED) is
    // authoritative and must never be overwritten by this stale response.
    const initiated = await casTransactionStatus(payment.id, ['PENDING'], {
      rawCallback: response as any,
      status: InTouchService.isSuccess(response.responsecode)
        ? 'SUCCESS'
        : InTouchService.isPending(response.responsecode)
        ? 'PENDING'
        : 'FAILED',
      paidAt: InTouchService.isSuccess(response.responsecode) ? new Date() : null,
    })
    if (initiated.applied) {
      await ensurePaymentLedgerEvent(payment.id, undefined, {
        source: 'payments/intouch/initiate',
        responsecode: response.responsecode,
        requestTransactionId,
      })
    } else {
      console.warn('[InTouch Initiate] Initiation response discarded — transaction already advanced:', {
        paymentId: payment.id,
        currentStatus: initiated.current,
      })
      if (initiationClosed(initiated)) {
        return res.status(409).json(
          errorResponse('Payment transaction reached a terminal state', {
            code: 'PAYMENT_TERMINAL',
            paymentId: payment.id,
          })
        )
      }
    }

    // Check if payment failed immediately (only meaningful when our write applied)
    if (initiated.applied && !InTouchService.isSuccess(response.responsecode) && !InTouchService.isPending(response.responsecode)) {
      return res.status(400).json(
        errorResponse(InTouchService.getErrorMessage(response.responsecode), {
          code: response.responsecode,
          paymentId: payment.id,
        })
      )
    }

    // Report the authoritative state: if the write lost, a SUCCESS webhook
    // may already have confirmed payment; otherwise it is still in flight.
    const reportedPending = initiated.applied
      ? InTouchService.isPending(response.responsecode)
      : initiated.current !== 'SUCCESS'

    return res.status(200).json(
      successResponse({
        paymentId: payment.id,
        requestTransactionId,
        transactionId: response.transactionid,
        status: reportedPending ? 'pending' : 'success',
        message: reportedPending
          ? 'Payment request sent. Please approve via *182# on your phone.'
          : 'Payment successful',
        amount: paymentAmountInRwfUnits,
        amountCurrency: paymentCurrency,
        orderAmount: totalAmount,
        orderCurrency,
        paymentFee, // Digital Payment Convenience Fee (customer-facing)
        feePercentage: FEE_CONFIG.digitalPayment.percent,
      })
    )
  } catch (error: any) {
    console.error('[InTouch Initiate] Error:', error)
    return res.status(500).json(errorResponse(error.message || 'Failed to initiate payment'))
  }
}

export default withRateLimit(withErrorHandler(requirePermission('payments.create')(handler)), {
  maxRequests: 10,
  windowMs: 60 * 1000, // 1 minute
})
