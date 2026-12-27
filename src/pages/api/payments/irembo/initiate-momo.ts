import { NextApiRequest, NextApiResponse } from 'next'
import { requirePermission } from '@/lib/middleware/permission.middleware'
import { resolveBusinessContext } from '@/lib/api/business-context'
import { IremboPayService } from '@/lib/services/irembopay.service'
import { prisma } from '@/lib/prisma'
import { requiresFeature } from '@/lib/middleware/withFeatureCheck'

async function baseHandler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' })
  }

  const { invoiceNumber, phoneNumber, provider } = req.body

  // Validate inputs
  if (!invoiceNumber || !phoneNumber || !provider) {
    return res.status(400).json({ error: 'Missing required fields: invoiceNumber, phoneNumber, provider' })
  }

  if (!/^07\d{8}$/.test(phoneNumber)) {
    return res.status(400).json({ error: 'Invalid phone number format. Must be 07XXXXXXXX (10 digits starting with 07)' })
  }

  if (!['MTN', 'AIRTEL'].includes(provider)) {
    return res.status(400).json({ error: 'Invalid provider. Must be MTN or AIRTEL' })
  }

  try {
    const ctx = await resolveBusinessContext(req, res)
    if (!ctx) return

    const isAdmin = (ctx.roles || []).includes('ADMIN')

    const transaction = await prisma.paymentTransaction.findUnique({
      where: { invoiceNumber },
    })

    if (!transaction) {
      return res.status(404).json({ error: 'Invoice not found' })
    }

    if (!isAdmin && transaction.businessId !== ctx.businessId) {
      return res.status(403).json({ error: 'Forbidden' })
    }

    if (transaction.currency !== 'RWF') {
      return res.status(400).json({ error: 'MoMo push only supports RWF currency' })
    }

    if (transaction.status === 'SUCCESS') {
      return res.status(400).json({ error: 'Invoice already paid' })
    }

    if (transaction.status === 'CANCELLED') {
      return res.status(400).json({ error: 'Invoice has expired. Please create a new invoice' })
    }

    // R8.2: REFUNDED is terminal — never re-initiate a refunded invoice.
    if (transaction.status === 'REFUNDED') {
      return res.status(400).json({ error: 'This invoice has been refunded and is permanently closed. Please create a new invoice.' })
    }

    // R9: an in-flight MoMo push (referenceId already assigned by a prior
    // initiation) must not be pushed again — the customer could approve
    // both pushes and be charged twice.
    if (transaction.referenceId && (transaction.status === 'PENDING' || transaction.status === 'PROCESSING')) {
      return res.status(409).json({ error: 'A payment is already in progress for this invoice' })
    }

    // Initiate MoMo push
    const result = await IremboPayService.initiateMomoPush({
      invoiceNumber,
      accountIdentifier: phoneNumber,
      paymentProvider: provider as 'MTN' | 'AIRTEL'
    })

    // Update transaction — CAS restricted to retryable statuses AND the
    // referenceId observed above: a concurrent initiation that already
    // recorded its push reference fails this claim instead of double-pushing.
    const txClaim = await prisma.paymentTransaction.updateMany({
      where: {
        id: transaction.id,
        status: { in: ['PENDING', 'FAILED'] },
        referenceId: transaction.referenceId,
      },
      data: {
        paymentMethod: 'MOMO_PUSH',
        paymentProvider: provider as 'MTN' | 'AIRTEL',
        payerPhone: phoneNumber,
        referenceId: result.referenceId,
        status: 'PENDING'
      }
    })
    if (txClaim.count === 0) {
      // Provider push already in flight — make the possible orphan observable.
      console.error('[Irembo MoMo] CAS claim lost after provider push — in-flight payment may be untracked:', {
        invoiceNumber,
        transactionId: transaction.id,
      })
      return res.status(409).json({ error: 'Invoice reached a terminal state — initiation aborted' })
    }

    return res.status(200).json({
      success: true,
      data: {
        referenceId: result.referenceId,
        message: 'MoMo push initiated successfully. Please approve the payment on your phone.'
      }
    })
  } catch (error: any) {
    console.error('MoMo push error:', error)
    
    // Parse IremboPay error messages
    let errorMessage = error.message || 'Failed to initiate MoMo push'
    
    if (errorMessage.includes('INVOICE_EXPIRED')) {
      errorMessage = 'Invoice has expired. Please create a new invoice.'
    } else if (errorMessage.includes('INVOICE_ALREADY_PAID')) {
      errorMessage = 'Invoice has already been paid.'
    } else if (errorMessage.includes('BAD_PHONE_NUMBER')) {
      errorMessage = 'Invalid phone number for the selected provider.'
    } else if (errorMessage.includes('PAYMENT_PROVIDER_ERROR')) {
      errorMessage = 'Phone number does not match the selected provider (MTN/Airtel).'
    }
    
    return res.status(500).json({ 
      error: errorMessage
    })
  }
}

// Apply commercial enforcement: Payments require Starter plan or higher
const handler = requiresFeature('hasPayments')(baseHandler)

export default requirePermission('payments.create')(handler)
