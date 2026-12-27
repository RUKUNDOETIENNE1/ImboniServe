/**
 * WORKFLOW D — PAYMENTS
 *  D1: payment failure path via PaymentCompletionService.onPaymentFailure
 *  D2: subscription payment via the REAL /api/payments/irembo/webhook handler
 *      (HMAC-signed request body; only the external provider call
 *      IremboPayService.getInvoiceStatus is boundary-stubbed — the provider
 *      cannot be reached from a simulation, and this is the documented seam).
 *  D3: duplicate/replayed webhook idempotency + bad signature rejection
 */
import crypto from 'crypto'
import { prisma, mkReq, mkRes, section, check, ok, fail, show, RUN } from './_lib'
import { SalesService } from '../../src/lib/services/sales.service'
import { PaymentCompletionService } from '../../src/lib/services/payment-completion.service'
import { IremboPayService } from '../../src/lib/services/irembopay.service'
import webhookHandler from '../../src/pages/api/payments/irembo/webhook'

const SECRET = process.env.IREMBOPAY_SECRET_KEY!

function sign(rawBody: string) {
  const t = Date.now().toString()
  const s = crypto.createHmac('sha256', SECRET).update(`${t}#${rawBody}`).digest('hex')
  return `t=${t},s=${s}`
}

function mkWebhookReq(payload: any, signature?: string) {
  const rawBody = Buffer.from(JSON.stringify(payload), 'utf8')
  const req = mkReq({
    method: 'POST',
    headers: { 'irembopay-signature': signature ?? sign(rawBody.toString('utf8')) },
    rawBody,
  })
  return req
}

// Boundary stub: the provider's server-to-server invoice lookup cannot be
// reached from a simulation. Everything after this seam executes for real.
let stubbedInvoiceStatus: 'PAID' | 'EXPIRED' | 'FAILED' = 'PAID'
;(IremboPayService as any).getInvoiceStatus = async (invoiceNumber: string) => ({
  paymentStatus: stubbedInvoiceStatus,
  invoiceNumber,
  updatedAt: new Date().toISOString(),
})

async function makeTxnForSale(businessId: string, saleId: string, amountCents: number, tag: string, subscriptionId?: string) {
  const { vatAmountCents, exVatAmountCents } = IremboPayService.calculateVATAmounts(amountCents, 18)
  return prisma.paymentTransaction.create({
    data: {
      businessId,
      invoiceNumber: `INV-SIM-${tag}-${RUN}`,
      transactionId: `TXN-${tag}-${RUN}`,
      referenceId: saleId,
      subscriptionId,
      gateway: 'IREMBO_PAY',
      paymentMethod: 'MTN_MOBILE_MONEY',
      paymentProvider: 'MTN',
      amountCents,
      currency: 'RWF',
      orderAmountCents: amountCents,
      orderCurrency: 'RWF',
      paymentAmountCents: amountCents,
      paymentCurrency: 'RWF',
      settlementAmountCents: amountCents,
      settlementCurrency: 'RWF',
      vatAmountCents,
      exVatAmountCents,
      gatewayFeeEstimatedCents: Math.round(amountCents * 0.03),
      netToBusinessCents: amountCents,
      status: 'PENDING',
    },
  })
}

async function main() {
  const business = await prisma.business.findFirst({ where: { name: { startsWith: 'SIM BUSINESS' } }, orderBy: { createdAt: 'desc' } })
  if (!business) throw new Error('run wf-abc-operations.ts first')
  const owner = await prisma.user.findUnique({ where: { id: business.ownerId } })
  const menuItem = await prisma.menuItem.findFirst({ where: { businessId: business.id, isAvailable: true } })

  // ──────────────────────────────────────────────────────────────────────────
  section('D1 — PAYMENT FAILURE PATH')
  // ──────────────────────────────────────────────────────────────────────────
  const failSale = await SalesService.createSale(owner!.id, {
    businessId: business.id,
    items: [{ menuItemId: menuItem!.id, quantity: 1, unitPriceCents: menuItem!.priceCents }],
    paymentMethod: 'MTN_MOBILE_MONEY',
  } as any)
  const failTxn = await makeTxnForSale(business.id, failSale.id, failSale.totalAmountCents, 'FAIL')
  await PaymentCompletionService.onPaymentFailure(failTxn.id, failSale.id, 'Customer cancelled MoMo prompt', { source: 'sim' })

  const failSaleRow = await prisma.sale.findUnique({ where: { id: failSale.id } })
  const failTxnRow = await prisma.paymentTransaction.findUnique({ where: { id: failTxn.id } })
  check(failSaleRow?.paymentStatus === 'FAILED' && !failSaleRow?.isPaid && failSaleRow?.status !== 'COMPLETED',
    'failed payment → sale FAILED, not paid, not completed', { paymentStatus: failSaleRow?.paymentStatus, status: failSaleRow?.status })
  check(failTxnRow?.status === 'FAILED', 'transaction FAILED', failTxnRow?.status)
  const failEvents = await prisma.ticketEvent.count({ where: { saleId: failSale.id, eventType: 'ORDER_COMPLETED' } })
  check(failEvents === 0, 'no ORDER_COMPLETED emitted for failed payment')

  // Idempotent failure replay
  await PaymentCompletionService.onPaymentFailure(failTxn.id, failSale.id, 'replay', { source: 'sim-replay' })
  const ledger = await prisma.financialLedgerEntry.count({ where: { businessId: business.id, paymentTransactionId: failTxn.id } })
  show('ledger entries referencing failed sale', ledger)

  // ──────────────────────────────────────────────────────────────────────────
  section('D2 — SUBSCRIPTION PAYMENT VIA REAL WEBHOOK (HMAC-signed)')
  // ──────────────────────────────────────────────────────────────────────────
  const plan = await prisma.plan.findFirst({ where: { code: 'PROFESSIONAL' } })
  const subscription = await prisma.subscription.create({
    data: {
      businessId: business.id,
      planId: plan!.id,
      status: 'PAST_DUE', // pre-payment state — webhook should activate
      amountCents: plan!.priceCents || 3500000,
      currency: 'RWF',
      paymentMethod: 'MTN_MOBILE_MONEY',
      startDate: new Date(),
      endDate: new Date(Date.now() - 86400000), // expired placeholder — webhook should re-arm
      nextBillingDate: new Date(Date.now() + 30 * 86400000),
    },
  })
  const subTxn = await makeTxnForSale(business.id, '', plan!.priceCents || 3500000, 'SUB', subscription.id)
  // Webhook keys on invoiceNumber; subscription resolved via txn.subscriptionId
  const paidPayload = {
    data: {
      invoiceNumber: subTxn.invoiceNumber,
      paymentStatus: 'PAID',
      paidAt: new Date().toISOString(),
      paymentMethod: 'MTN',
      paymentReference: `REF-${RUN}`,
    },
  }

  stubbedInvoiceStatus = 'PAID'
  const wRes = mkRes()
  await webhookHandler(mkWebhookReq(paidPayload) as any, wRes)
  check(wRes.statusCode === 200 && wRes.body?.success === true, 'webhook accepted (valid HMAC)', { status: wRes.statusCode, body: wRes.body })

  const subRow = await prisma.subscription.findUnique({ where: { id: subscription.id } })
  const txnRow = await prisma.paymentTransaction.findUnique({ where: { id: subTxn.id } })
  check(txnRow?.status === 'SUCCESS' && txnRow.webhookVerified === true, 'transaction SUCCESS + webhookVerified', { status: txnRow?.status, verified: txnRow?.webhookVerified })
  check(subRow?.status === 'ACTIVE', 'subscription activated by webhook', { status: subRow?.status, nextBilling: subRow?.nextBillingDate })

  const billingEvents = await prisma.billingEvent.findMany({ where: { businessId: business.id } })
  show('billing events', billingEvents.map((b: any) => b.eventType))

  // ──────────────────────────────────────────────────────────────────────────
  section('D3 — WEBHOOK REPLAY + BAD SIGNATURE + FAILED PAYMENT')
  // ──────────────────────────────────────────────────────────────────────────
  // Replay identical webhook — must be idempotent
  const replayRes = mkRes()
  await webhookHandler(mkWebhookReq(paidPayload) as any, replayRes)
  check(replayRes.statusCode === 200, 'replayed webhook handled', { status: replayRes.statusCode, body: replayRes.body })
  const subAfter = await prisma.subscription.findUnique({ where: { id: subscription.id } })
  check(subAfter?.status === 'ACTIVE', 'subscription stays ACTIVE after replay')
  const dupBilling = await prisma.billingEvent.count({ where: { businessId: business.id, eventType: 'SUBSCRIPTION_RENEWED' } })
  show('SUBSCRIPTION_RENEWED after replay', dupBilling)

  // Bad signature → 401, no state change
  const badRes = mkRes()
  await webhookHandler(mkWebhookReq(paidPayload, 't=1,s=deadbeef'.padEnd(0)) as any, badRes)
  check(badRes.statusCode === 401, 'invalid signature rejected', badRes.statusCode)

  // Unknown invoice → 404
  const unkRes = mkRes()
  await webhookHandler(mkWebhookReq({ data: { invoiceNumber: 'INV-NONEXISTENT', paymentStatus: 'PAID' } }) as any, unkRes)
  check(unkRes.statusCode === 404, 'unknown invoice 404', unkRes.statusCode)

  // Failed payment webhook → txn FAILED + PAYMENT_FAILED billing event
  stubbedInvoiceStatus = 'FAILED'
  const failTxn2 = await makeTxnForSale(business.id, '', 100000, 'WSUBFAIL')
  const failPayload = { data: { invoiceNumber: failTxn2.invoiceNumber, paymentStatus: 'FAILED', paymentReference: `REF-${RUN}-F` } }
  const fwRes = mkRes()
  await webhookHandler(mkWebhookReq(failPayload) as any, fwRes)
  check(fwRes.statusCode === 200, 'failed-payment webhook accepted', fwRes.statusCode)
  const failTxn2Row = await prisma.paymentTransaction.findUnique({ where: { id: failTxn2.id } })
  check(failTxn2Row?.status === 'FAILED', 'webhook-failed txn marked FAILED', failTxn2Row?.status)
  const pfEvent = await prisma.billingEvent.findFirst({ where: { paymentTransactionId: failTxn2.id, eventType: 'PAYMENT_FAILED' } })
  check(!!pfEvent, 'PAYMENT_FAILED billing event logged')

  console.log('\nSIM D COMPLETE')
  await prisma.$disconnect()
  setTimeout(() => process.exit(process.exitCode ?? 0), 1500).unref()
}

main().catch((e) => { console.error(e); process.exit(1) })
