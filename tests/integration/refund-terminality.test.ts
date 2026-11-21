/**
 * Stage 9 — Refund terminality (R8.1 Option A) + payment status writer
 * alignment (R8.2). Real rehearsal DB; provider/session/middleware
 * boundaries mocked at module seams.
 */

jest.mock('@/lib/middleware/permission.middleware', () => ({
  requirePermission: () => (h: any) => h,
}))
jest.mock('@/lib/middleware/withRateLimit', () => ({
  withRateLimit: (h: any) => h,
}))
jest.mock('@/lib/middleware/error-handler.middleware', () => ({
  withErrorHandler: (h: any) => h,
}))
jest.mock('@/lib/middleware/withFeatureCheck', () => ({
  requiresFeature: () => (h: any) => h,
}))
jest.mock('@/lib/api/business-context', () => ({
  resolveBusinessContext: jest.fn(),
}))
jest.mock('@/pages/api/auth/[...nextauth]', () => ({ authOptions: {} }))
jest.mock('next-auth/next', () => ({
  ...jest.requireActual('next-auth/next'),
  getServerSession: jest.fn(),
}))
jest.mock('next-auth', () => ({
  ...jest.requireActual('next-auth'),
  getServerSession: jest.fn(),
}))
jest.mock('@/lib/api/public-order-auth', () => ({
  requireOrderAccess: jest.fn(),
}))
jest.mock('@/lib/middleware/csrf', () => ({
  withCsrf: (h: any) => h,
}))
jest.mock('@/lib/die/business-as-plugin/delivery/delivery.shadow', () => ({
  ingestDeliveryShadowEvent: jest.fn().mockResolvedValue({}),
}))
jest.mock('@/lib/services/kitchen-dispatch.service', () => ({
  KitchenDispatchService: { dispatchToKitchen: jest.fn().mockResolvedValue({}) },
}))
jest.mock('@/lib/services/momo.service', () => ({
  MoMoService: {
    initiateMTNPayment: jest.fn(),
    initiateAirtelPayment: jest.fn(),
  },
}))

import { prisma } from '@/lib/prisma'
import { SalesService } from '@/lib/services/sales.service'
import { InTouchService } from '@/lib/services/intouch.service'
import { IremboPayService } from '@/lib/services/irembopay.service'
import { MoMoService } from '@/lib/services/momo.service'
import { PaymentProviderFactory } from '@/lib/payments/providers'
import { TransactionStatus } from '@/lib/payments/types'
import { InTouchProvider } from '@/lib/payments/providers/intouch.provider'
import { AlertDeliveryService } from '@/lib/services/alert-delivery.service'
import { resolveBusinessContext } from '@/lib/api/business-context'
import { getServerSession as getSessionNext } from 'next-auth/next'
import { getServerSession as getSessionNextAuth } from 'next-auth'

import intouchInitiateHandler from '@/pages/api/payments/intouch/initiate'
import momoInitiateHandler from '@/pages/api/payments/momo/initiate'
import iremboInitiateMomoHandler from '@/pages/api/payments/irembo/initiate-momo'
import verifyPaymentHandler from '@/pages/api/subscriptions/verify-payment'
import intouchWebhookHandler from '@/pages/api/webhooks/intouch'
import salesIdHandler from '@/pages/api/sales/[id]'
import confirmOrderHandler from '@/pages/api/public/order/confirm'
import { requireOrderAccess } from '@/lib/api/public-order-auth'

let suffix: string
let ownerId: string
const businessIds: string[] = []
const userIds: string[] = []
const saleIds: string[] = []
const txnIds: string[] = []

const makeRes = () => {
  const state: { status?: number; json?: any } = {}
  const res: any = {
    status(code: number) { state.status = code; return this },
    json(payload: any) { state.json = payload; return this },
  }
  return { res, state }
}
async function callRoute(handler: any, body: any, headers: any = {}, method = 'POST', query: any = {}) {
  const { res, state } = makeRes()
  await handler({ method, body, headers, query } as any, res)
  return state
}

let bizSeq = 0
async function makeBusiness() {
  const b = await prisma.business.create({
    data: { name: `R9 Biz ${suffix}-${bizSeq++}`, phone: `+25078${Math.floor(Math.random() * 10000000)}`, ownerId, currency: 'RWF' },
  })
  businessIds.push(b.id)
  return b
}

async function makeSale(businessId: string, overrides: Record<string, any> = {}) {
  const s = await prisma.sale.create({
    data: {
      orderNumber: `R9-ORD-${suffix}-${saleIds.length}`,
      userId: ownerId,
      businessId,
      totalAmountCents: 100000,
      paymentMethod: 'MTN_MOBILE_MONEY',
      paymentStatus: 'PENDING',
      isPaid: false,
      status: 'ACTIVE',
      ...overrides,
    },
  })
  saleIds.push(s.id)
  return s
}

async function makeTxn(businessId: string, overrides: Record<string, any> = {}) {
  const t = await prisma.paymentTransaction.create({
    data: {
      businessId,
      invoiceNumber: `R9-INV-${suffix}-${txnIds.length}`,
      transactionId: `R9_TXN_${suffix}_${txnIds.length}`,
      gateway: 'INTOUCH',
      paymentMethod: 'MTN_MOBILE_MONEY',
      amountCents: 100000,
      currency: 'RWF',
      vatAmountCents: 0,
      exVatAmountCents: 100000,
      gatewayFeeEstimatedCents: 0,
      netToBusinessCents: 100000,
      status: 'PENDING',
      ...overrides,
    },
  })
  txnIds.push(t.id)
  return t
}

beforeAll(async () => {
  suffix = `${Date.now()}`
  const owner = await prisma.user.create({
    data: {
      name: 'R9 Owner',
      email: `r9-${suffix}@example.com`,
      phone: `+25078${Math.floor(Math.random() * 10000000)}`,
      password: 'test',
    },
  })
  ownerId = owner.id
  userIds.push(ownerId)
  process.env.INTOUCH_WEBHOOK_USERNAME = 'test-user'
  process.env.INTOUCH_WEBHOOK_PASSWORD = 'test-pass'
})

afterAll(async () => {
  jest.restoreAllMocks()
  delete process.env.INTOUCH_WEBHOOK_USERNAME
  delete process.env.INTOUCH_WEBHOOK_PASSWORD
  for (const sid of saleIds) {
    await prisma.paymentTransaction.updateMany({ where: { businessId: { in: businessIds } }, data: {} }).catch(() => {})
    await prisma.sale.delete({ where: { id: sid } }).catch(() => {})
  }
  for (const bid of businessIds) {
    await prisma.billingEvent.deleteMany({ where: { businessId: bid } }).catch(() => {})
    await prisma.activityLog.deleteMany({ where: { businessId: bid } }).catch(() => {})
    await prisma.paymentTransaction.deleteMany({ where: { businessId: bid } }).catch(() => {})
    await prisma.business.delete({ where: { id: bid } }).catch(() => {})
  }
  for (const uid of userIds) await prisma.user.delete({ where: { id: uid } }).catch(() => {})
  await prisma.auditLog.deleteMany({ where: { actorId: ownerId } }).catch(() => {})
  await prisma.$disconnect()
})

describe('R8.1 — refunded orders are permanently closed (Option A)', () => {
  it('intouch/initiate rejects a REFUNDED order and creates nothing', async () => {
    const biz = await makeBusiness()
    const sale = await makeSale(biz.id, { paymentStatus: 'REFUNDED', isPaid: false })
    ;(resolveBusinessContext as jest.Mock).mockResolvedValue({ businessId: biz.id, roles: ['OWNER'], userId: ownerId })
    jest.spyOn(InTouchService, 'requestPayment').mockResolvedValue({ responsecode: '01', transactionid: 'x' } as any)

    const before = await prisma.paymentTransaction.count({ where: { businessId: biz.id } })
    const state = await callRoute(intouchInitiateHandler, { amount: 1000, phone: '0788123456', orderId: sale.id })
    expect(state.status).toBe(409)
    expect(state.json.error).toMatch(/refunded/i)
    expect(await prisma.paymentTransaction.count({ where: { businessId: biz.id } })).toBe(before)
    expect(InTouchService.requestPayment).not.toHaveBeenCalled()
  })

  it('intouch/initiate allows an eligible PENDING order', async () => {
    const biz = await makeBusiness()
    const sale = await makeSale(biz.id)
    ;(resolveBusinessContext as jest.Mock).mockResolvedValue({ businessId: biz.id, roles: ['OWNER'], userId: ownerId })
    jest.spyOn(InTouchService, 'requestPayment').mockResolvedValue({ responsecode: '01', transactionid: 'ok-1' } as any)

    const state = await callRoute(intouchInitiateHandler, { amount: 1000, phone: '0788123456', orderId: sale.id })
    expect(state.status).toBe(200)
    const tx = await prisma.paymentTransaction.findFirst({ where: { businessId: biz.id, referenceId: sale.id } })
    expect(tx).toBeTruthy()
    txnIds.push(tx!.id)
  })

  it('momo/initiate rejects REFUNDED order and REFUNDED transaction', async () => {
    const biz = await makeBusiness()
    const saleRefunded = await makeSale(biz.id, { paymentStatus: 'REFUNDED' })
    const txnRefunded = await makeTxn(biz.id, { status: 'REFUNDED' })
    const saleWithRefundedTx = await makeSale(biz.id, { paymentTransactionId: txnRefunded.id })
    ;(getSessionNext as jest.Mock).mockResolvedValue({ user: { id: ownerId, businessId: biz.id, role: 'OWNER' } })
    const momoSpy = jest.spyOn(MoMoService, 'initiateMTNPayment')

    const r1 = await callRoute(momoInitiateHandler, { orderId: saleRefunded.id, provider: 'MTN', phoneNumber: '0788123456' })
    expect(r1.status).toBe(409)
    expect(r1.json.error).toMatch(/refunded/i)

    const r2 = await callRoute(momoInitiateHandler, { orderId: saleWithRefundedTx.id, provider: 'MTN', phoneNumber: '0788123456' })
    expect(r2.status).toBe(409)
    expect(momoSpy).not.toHaveBeenCalled()
    void saleWithRefundedTx
  })

  it('momo/initiate completes a legitimate initiation with CAS-guarded writes', async () => {
    const biz = await makeBusiness()
    const txn = await makeTxn(biz.id, { status: 'FAILED' })
    const sale = await makeSale(biz.id, { paymentTransactionId: txn.id, paymentStatus: 'FAILED' })
    ;(getSessionNext as jest.Mock).mockResolvedValue({ user: { id: ownerId, businessId: biz.id, role: 'OWNER' } })
    jest.spyOn(MoMoService, 'initiateMTNPayment').mockResolvedValue({ success: true, transactionId: 'momo-t1', reference: 'momo-ref-1' } as any)

    const state = await callRoute(momoInitiateHandler, { orderId: sale.id, provider: 'MTN', phoneNumber: '0788123456' })
    expect(state.status).toBe(200)
    expect((await prisma.paymentTransaction.findUnique({ where: { id: txn.id } }))!.status).toBe('PROCESSING')
    expect((await prisma.sale.findUnique({ where: { id: sale.id } }))!.paymentStatus).toBe('INITIATED')
  })
})

describe('R8.2 — residual status writer alignment', () => {
  it('initiate-momo rejects a REFUNDED invoice before any provider call', async () => {
    const biz = await makeBusiness()
    const txn = await makeTxn(biz.id, { status: 'REFUNDED', gateway: 'IREMBO_PAY', invoiceNumber: `R9-IRE-${suffix}-1` })
    ;(resolveBusinessContext as jest.Mock).mockResolvedValue({ businessId: biz.id, roles: ['OWNER'], userId: ownerId })
    const pushSpy = jest.spyOn(IremboPayService, 'initiateMomoPush')

    const state = await callRoute(iremboInitiateMomoHandler, { invoiceNumber: txn.invoiceNumber, phoneNumber: '0788123456', provider: 'MTN' })
    expect(state.status).toBe(400)
    expect(state.json.error).toMatch(/refunded/i)
    expect(pushSpy).not.toHaveBeenCalled()
  })

  it('verify-payment never resurrects a REFUNDED subscription transaction', async () => {
    const biz = await makeBusiness()
    const txn = await makeTxn(biz.id, { status: 'REFUNDED', gateway: 'IREMBO_PAY' })
    ;(getSessionNextAuth as jest.Mock).mockResolvedValue({ user: { id: ownerId } })
    jest.spyOn(PaymentProviderFactory, 'getProvider').mockReturnValue({
      verifyPayment: jest.fn().mockResolvedValue({ status: TransactionStatus.SUCCESS, success: true, paidAt: new Date(), metadata: {} }),
    } as any)

    const state = await callRoute(verifyPaymentHandler, { transactionId: txn.id })
    expect((await prisma.paymentTransaction.findUnique({ where: { id: txn.id } }))!.status).toBe('REFUNDED')
    expect(state.status).not.toBe(500)
  })

  it('webhooks/intouch: stale FAILED cannot regress a SUCCESS transaction', async () => {
    const biz = await makeBusiness()
    const txn = await makeTxn(biz.id, { status: 'SUCCESS', paidAt: new Date() })
    const body = { transactionid: 'wh-txn-1', providerReference: txn.transactionId, status: 'FAILED', timestamp: Date.now() }
    jest.spyOn(InTouchProvider.prototype, 'handleWebhook').mockResolvedValue({
      transactionId: 'wh-txn-1',
      providerReference: txn.transactionId,
      status: TransactionStatus.FAILED,
      timestamp: new Date(),
      rawPayload: body,
    } as any)
    jest.spyOn(AlertDeliveryService, 'deliver').mockResolvedValue(undefined as any)

    const auth = Buffer.from('test-user:test-pass').toString('base64')
    const state = await callRoute(intouchWebhookHandler, body, { authorization: `Basic ${auth}` })
    expect(state.status).toBe(200)
    const after = await prisma.paymentTransaction.findUnique({ where: { id: txn.id } })
    expect(after!.status).toBe('SUCCESS') // not regressed to FAILED
    expect(await prisma.billingEvent.count({
      where: { paymentTransactionId: txn.id, eventType: 'PAYMENT_FAILED' as any },
    })).toBe(0)
  })

  it('webhooks/intouch: legit PENDING→SUCCESS transition still works for non-sale tx', async () => {
    const biz = await makeBusiness()
    const txn = await makeTxn(biz.id, { status: 'PENDING' })
    const body = { transactionid: 'wh-txn-2', providerReference: txn.transactionId, status: 'SUCCESS', timestamp: Date.now() }
    jest.spyOn(InTouchProvider.prototype, 'handleWebhook').mockResolvedValue({
      transactionId: 'wh-txn-2',
      providerReference: txn.transactionId,
      status: TransactionStatus.SUCCESS,
      timestamp: new Date(),
      rawPayload: body,
    } as any)
    jest.spyOn(AlertDeliveryService, 'deliver').mockResolvedValue(undefined as any)

    const auth = Buffer.from('test-user:test-pass').toString('base64')
    const state = await callRoute(intouchWebhookHandler, body, { authorization: `Basic ${auth}` })
    expect(state.status).toBe(200)
    expect((await prisma.paymentTransaction.findUnique({ where: { id: txn.id } }))!.status).toBe('SUCCESS')
    expect(await prisma.billingEvent.count({
      where: { paymentTransactionId: txn.id, eventType: 'PAYMENT_SUCCESS' as any },
    })).toBe(1)
  })
})

describe('R8.2 — sales.service terminal-state protection', () => {
  it('cancelSale refuses a REFUNDED order', async () => {
    const biz = await makeBusiness()
    const sale = await makeSale(biz.id, { paymentStatus: 'REFUNDED' })
    await expect(SalesService.cancelSale(sale.id, { reason: 'test cancel' }, biz.id))
      .rejects.toThrow(/refunded/i)
    expect((await prisma.sale.findUnique({ where: { id: sale.id } }))!.paymentStatus).toBe('REFUNDED')
  })

  it('deleteSale refuses a REFUNDED order', async () => {
    const biz = await makeBusiness()
    const sale = await makeSale(biz.id, { paymentStatus: 'REFUNDED' })
    await expect(SalesService.deleteSale(sale.id, biz.id)).rejects.toThrow(/refunded/i)
    expect(await prisma.sale.findUnique({ where: { id: sale.id } })).toBeTruthy()
  })

  it('updateSale cannot move a REFUNDED order back to FAILED/PENDING', async () => {
    const biz = await makeBusiness()
    const sale = await makeSale(biz.id, { paymentStatus: 'REFUNDED' })
    await expect(SalesService.updateSale(sale.id, { paymentStatus: 'FAILED' } as any, biz.id))
      .rejects.toThrow(/cannot modify/i)
    await expect(SalesService.updateSale(sale.id, { isPaid: true } as any, biz.id))
      .rejects.toThrow(/cannot modify/i)
    expect((await prisma.sale.findUnique({ where: { id: sale.id } }))!.paymentStatus).toBe('REFUNDED')
  })

  it('updateSale cannot regress a COMPLETED order to FAILED', async () => {
    const biz = await makeBusiness()
    const sale = await makeSale(biz.id, { paymentStatus: 'COMPLETED', isPaid: true, status: 'COMPLETED' })
    await expect(SalesService.updateSale(sale.id, { paymentStatus: 'FAILED' } as any, biz.id))
      .rejects.toThrow(/cannot modify/i)
    expect((await prisma.sale.findUnique({ where: { id: sale.id } }))!.paymentStatus).toBe('COMPLETED')
  })

  it('updateSale still allows legitimate completion and non-financial edits', async () => {
    const biz = await makeBusiness()
    const pending = await makeSale(biz.id)
    // Non-financial edit on terminal sale is allowed.
    const completed = await makeSale(biz.id, { paymentStatus: 'COMPLETED', isPaid: true, status: 'COMPLETED' })
    const noted = await SalesService.updateSale(completed.id, { notes: 'still editable' } as any, biz.id)
    expect(noted.notes).toBe('still editable')
    // Legit completion path on a pending sale still works — PCS completes
    // it after updateSale returns, so assert on persisted state.
    await SalesService.updateSale(pending.id, { paymentStatus: 'COMPLETED', isPaid: true } as any, biz.id)
    expect((await prisma.sale.findUnique({ where: { id: pending.id } }))!.paymentStatus).toBe('COMPLETED')
  })

  it('updateSale refuses direct REFUNDED marking on INTOUCH-linked sales (must use refund endpoint)', async () => {
    const biz = await makeBusiness()
    // Non-terminal sale linked to an INTOUCH transaction via referenceId
    // (initiate rail) — terminal guard passes, refund-endpoint rule applies.
    const txn = await makeTxn(biz.id, { gateway: 'INTOUCH', status: 'SUCCESS' })
    const sale = await makeSale(biz.id, { paymentStatus: 'PENDING' })
    await prisma.paymentTransaction.update({ where: { id: txn.id }, data: { referenceId: sale.id } })
    await expect(SalesService.updateSale(sale.id, { paymentStatus: 'REFUNDED' } as any, biz.id))
      .rejects.toThrow(/refund endpoint/i)
    expect((await prisma.sale.findUnique({ where: { id: sale.id } }))!.paymentStatus).toBe('PENDING')
  })

  it('updateSale refuses manual REFUNDED marking — admin path required (Stage 10a/D1)', async () => {
    const biz = await makeBusiness()
    // PENDING sale: passes the terminal guard, then hits the REFUNDED-specific
    // rejection — manual refunds must go through markRefundedManually.
    const sale = await makeSale(biz.id)
    await expect(SalesService.updateSale(sale.id, { paymentStatus: 'REFUNDED' } as any, biz.id))
      .rejects.toThrow(/administrator manual-refund path/i)
    expect((await prisma.sale.findUnique({ where: { id: sale.id } }))!.paymentStatus).toBe('PENDING')
  })

  it('RefundService marks a referenceId-linked sale REFUNDED on full refund (F1)', async () => {
    const { RefundService } = await import('@/lib/services/refund.service')
    const biz = await makeBusiness()
    const sale = await makeSale(biz.id, { paymentStatus: 'COMPLETED', isPaid: true, status: 'COMPLETED' })
    // intouch/initiate convention: sale id in referenceId, no paymentTransactionId FK.
    const txn = await makeTxn(biz.id, {
      gateway: 'INTOUCH', status: 'SUCCESS', referenceId: sale.id,
      amountCents: 100000, refundedAmountCents: 0,
    })
    const result = await RefundService.processRefund({
      paymentTransactionId: txn.id,
      providerConfirmed: true,
      reason: 'test full refund',
    })
    expect(result.kind).toBe('refunded')
    const after = await prisma.sale.findUnique({ where: { id: sale.id } })
    expect(after!.paymentStatus).toBe('REFUNDED')
    expect(after!.isPaid).toBe(false)
    expect((await prisma.paymentTransaction.findUnique({ where: { id: txn.id } }))!.status).toBe('REFUNDED')
  })

  it('intouch/initiate rejects an already-paid order', async () => {
    const biz = await makeBusiness()
    const sale = await makeSale(biz.id, { paymentStatus: 'COMPLETED', isPaid: true })
    ;(resolveBusinessContext as jest.Mock).mockResolvedValue({ businessId: biz.id, roles: ['OWNER'], userId: ownerId })
    const state = await callRoute(intouchInitiateHandler, { amount: 1000, phone: '0788123456', orderId: sale.id })
    expect(state.status).toBe(409)
    expect(state.json.error).toMatch(/already paid/i)
  })
})

// ═══════════════════════════════════════════════════════════════════════════
// STAGE 10a — R10-01 manual refund restoration (D1 admin-only) + R10-08 guest
// QR cancellation guard (D2). Real rehearsal DB.
// ═══════════════════════════════════════════════════════════════════════════

const ownerCtx = (bizId: string) => ({ userId: ownerId, businessId: bizId, roles: ['OWNER'], email: 'o@x' })
const staffCtx = (bizId: string, roles: string[] = ['MANAGER']) => ({ userId: ownerId, businessId: bizId, roles, email: 's@x' })
const auditCount = (saleId: string) =>
  prisma.auditLog.count({ where: { entityId: saleId, action: 'SALE_REFUNDED_MANUALLY' } })

describe('Stage 10a / R10-01 — administrator manual refund (D1)', () => {
  it('admin marks a completed CASH sale REFUNDED via the route (atomic + audited)', async () => {
    const biz = await makeBusiness()
    const sale = await makeSale(biz.id, {
      paymentMethod: 'CASH', paymentStatus: 'COMPLETED', isPaid: true, status: 'COMPLETED',
    })
    ;(resolveBusinessContext as jest.Mock).mockResolvedValue(ownerCtx(biz.id))

    const state = await callRoute(salesIdHandler, { paymentStatus: 'REFUNDED' }, {}, 'PUT', { id: sale.id })
    expect(state.status).toBe(200)
    const after = await prisma.sale.findUnique({ where: { id: sale.id } })
    expect(after!.paymentStatus).toBe('REFUNDED')
    expect(after!.isPaid).toBe(false)
    expect(await auditCount(sale.id)).toBe(1)
  })

  it('admin marks a completed manual-payment (BANK_TRANSFER) sale REFUNDED', async () => {
    const biz = await makeBusiness()
    const sale = await makeSale(biz.id, {
      paymentMethod: 'BANK_TRANSFER', paymentStatus: 'COMPLETED', isPaid: true, status: 'COMPLETED',
    })
    ;(resolveBusinessContext as jest.Mock).mockResolvedValue(ownerCtx(biz.id))

    const state = await callRoute(salesIdHandler, { paymentStatus: 'REFUNDED' }, {}, 'PUT', { id: sale.id })
    expect(state.status).toBe(200)
    expect((await prisma.sale.findUnique({ where: { id: sale.id } }))!.paymentStatus).toBe('REFUNDED')
    expect(await auditCount(sale.id)).toBe(1)
  })

  it('ordinary staff (MANAGER) cannot mark a completed sale REFUNDED → 403, no audit', async () => {
    const biz = await makeBusiness()
    const sale = await makeSale(biz.id, { paymentStatus: 'COMPLETED', isPaid: true, status: 'COMPLETED' })
    ;(resolveBusinessContext as jest.Mock).mockResolvedValue(staffCtx(biz.id, ['MANAGER']))

    const state = await callRoute(salesIdHandler, { paymentStatus: 'REFUNDED' }, {}, 'PUT', { id: sale.id })
    expect(state.status).toBe(403)
    expect((await prisma.sale.findUnique({ where: { id: sale.id } }))!.paymentStatus).toBe('COMPLETED')
    expect(await auditCount(sale.id)).toBe(0)
  })

  it('waiter staff cannot mark a completed sale REFUNDED → 403', async () => {
    const biz = await makeBusiness()
    const sale = await makeSale(biz.id, { paymentStatus: 'COMPLETED', isPaid: true, status: 'COMPLETED' })
    ;(resolveBusinessContext as jest.Mock).mockResolvedValue(staffCtx(biz.id, ['WAITER']))

    const state = await callRoute(salesIdHandler, { paymentStatus: 'REFUNDED' }, {}, 'PUT', { id: sale.id })
    expect(state.status).toBe(403)
    expect(await auditCount(sale.id)).toBe(0)
  })

  it('unauthenticated request (no business context) cannot mark REFUNDED → 401', async () => {
    const biz = await makeBusiness()
    const sale = await makeSale(biz.id, { paymentStatus: 'COMPLETED', isPaid: true, status: 'COMPLETED' })
    ;(resolveBusinessContext as jest.Mock).mockImplementation(async (_req: any, res: any) => {
      res.status(401).json({ error: 'Unauthorized' })
      return null
    })

    const { res, state } = makeRes()
    await salesIdHandler({ method: 'PUT', body: { paymentStatus: 'REFUNDED' }, headers: {}, query: { id: sale.id } } as any, res)
    expect(state.status).toBe(401)
    expect((await prisma.sale.findUnique({ where: { id: sale.id } }))!.paymentStatus).toBe('COMPLETED')
    expect(await auditCount(sale.id)).toBe(0)
    ;(resolveBusinessContext as jest.Mock).mockReset()
  })

  it('PENDING sale cannot be falsely marked refunded (service + route)', async () => {
    const biz = await makeBusiness()
    const sale = await makeSale(biz.id) // PENDING, isPaid false
    await expect(SalesService.markRefundedManually(sale.id, biz.id, ownerId))
      .rejects.toThrow(/completed paid orders/i)
    ;(resolveBusinessContext as jest.Mock).mockResolvedValue(ownerCtx(biz.id))
    const state = await callRoute(salesIdHandler, { paymentStatus: 'REFUNDED' }, {}, 'PUT', { id: sale.id })
    expect(state.status).toBe(400)
    expect((await prisma.sale.findUnique({ where: { id: sale.id } }))!.paymentStatus).toBe('PENDING')
    expect(await auditCount(sale.id)).toBe(0)
  })

  it('COMPLETED but isPaid=false sale cannot be refunded', async () => {
    const biz = await makeBusiness()
    const sale = await makeSale(biz.id, { paymentStatus: 'COMPLETED', isPaid: false, status: 'COMPLETED' })
    await expect(SalesService.markRefundedManually(sale.id, biz.id, ownerId))
      .rejects.toThrow(/completed paid orders/i)
    expect(await auditCount(sale.id)).toBe(0)
  })

  it('INTOUCH-linked completed sale still routes to RefundService, not manual path', async () => {
    const biz = await makeBusiness()
    const txn = await makeTxn(biz.id, { gateway: 'INTOUCH', status: 'SUCCESS' })
    const sale = await makeSale(biz.id, { paymentStatus: 'COMPLETED', isPaid: true, status: 'COMPLETED', paymentTransactionId: txn.id })
    await expect(SalesService.markRefundedManually(sale.id, biz.id, ownerId))
      .rejects.toThrow(/refund endpoint/i)
    expect((await prisma.sale.findUnique({ where: { id: sale.id } }))!.paymentStatus).toBe('COMPLETED')
    expect(await auditCount(sale.id)).toBe(0)
  })

  it('a refunded sale cannot be resurrected (terminal guards hold)', async () => {
    const biz = await makeBusiness()
    const sale = await makeSale(biz.id, { paymentMethod: 'CASH', paymentStatus: 'COMPLETED', isPaid: true, status: 'COMPLETED' })
    await SalesService.markRefundedManually(sale.id, biz.id, ownerId)
    expect((await prisma.sale.findUnique({ where: { id: sale.id } }))!.paymentStatus).toBe('REFUNDED')
    // Generic update cannot move it back to any non-terminal payment state.
    await expect(SalesService.updateSale(sale.id, { paymentStatus: 'COMPLETED', isPaid: true } as any, biz.id))
      .rejects.toThrow(/cannot modify/i)
    // Re-marking is idempotent — still REFUNDED, still exactly one audit.
    await SalesService.markRefundedManually(sale.id, biz.id, ownerId)
    expect((await prisma.sale.findUnique({ where: { id: sale.id } }))!.paymentStatus).toBe('REFUNDED')
    expect(await auditCount(sale.id)).toBe(1)
  })

  it('concurrent manual refund requests produce exactly one transition + one audit', async () => {
    const biz = await makeBusiness()
    const sale = await makeSale(biz.id, { paymentMethod: 'CASH', paymentStatus: 'COMPLETED', isPaid: true, status: 'COMPLETED' })
    const [r1, r2] = await Promise.all([
      SalesService.markRefundedManually(sale.id, biz.id, ownerId),
      SalesService.markRefundedManually(sale.id, biz.id, ownerId),
    ])
    expect(r1.paymentStatus).toBe('REFUNDED')
    expect(r2.paymentStatus).toBe('REFUNDED')
    expect((await prisma.sale.findUnique({ where: { id: sale.id } }))!.paymentStatus).toBe('REFUNDED')
    expect(await auditCount(sale.id)).toBe(1)
  })

  it('cross-business refund attempt is rejected (tenant isolation)', async () => {
    const bizA = await makeBusiness()
    const bizB = await makeBusiness()
    const sale = await makeSale(bizA.id, { paymentStatus: 'COMPLETED', isPaid: true, status: 'COMPLETED' })
    await expect(SalesService.markRefundedManually(sale.id, bizB.id, ownerId))
      .rejects.toThrow(/forbidden/i)
    expect((await prisma.sale.findUnique({ where: { id: sale.id } }))!.paymentStatus).toBe('COMPLETED')
    expect(await auditCount(sale.id)).toBe(0)
  })
})

describe('Stage 10a / R10-08 — guest QR cancellation guard (D2)', () => {
  const grantAccess = (saleId: string, bizId: string) => {
    ;(requireOrderAccess as jest.Mock).mockResolvedValue({
      sale: { id: saleId, businessId: bizId, orderTokenJti: 'jti', isAddon: false, parentOrderId: null },
      claims: { jti: 'jti', branchId: bizId },
    })
  }
  const cancelOrder = (saleId: string) =>
    callRoute(confirmOrderHandler, { orderId: saleId, confirmed: false }, {}, 'POST', {})

  it('COMPLETED order (customerConfirmedAt null) → 409, not cancelled', async () => {
    const biz = await makeBusiness()
    const sale = await makeSale(biz.id, { paymentStatus: 'COMPLETED', isPaid: true, status: 'COMPLETED' })
    grantAccess(sale.id, biz.id)
    const state = await cancelOrder(sale.id)
    expect(state.status).toBe(409)
    expect(state.json.code).toBe('ORDER_NOT_CANCELLABLE')
    const after = await prisma.sale.findUnique({ where: { id: sale.id } })
    expect(after!.status).not.toBe('CANCELLED')
    expect(after!.paymentStatus).toBe('COMPLETED')
  })

  it('PAID order → 409, not cancelled', async () => {
    const biz = await makeBusiness()
    const sale = await makeSale(biz.id, { paymentStatus: 'PAID', isPaid: true, status: 'COMPLETED' })
    grantAccess(sale.id, biz.id)
    const state = await cancelOrder(sale.id)
    expect(state.status).toBe(409)
    expect(state.json.code).toBe('ORDER_NOT_CANCELLABLE')
    expect((await prisma.sale.findUnique({ where: { id: sale.id } }))!.status).not.toBe('CANCELLED')
  })

  it('REFUNDED order → 409 permanently closed', async () => {
    const biz = await makeBusiness()
    const sale = await makeSale(biz.id, { paymentStatus: 'REFUNDED', isPaid: false })
    grantAccess(sale.id, biz.id)
    const state = await cancelOrder(sale.id)
    expect(state.status).toBe(409)
    expect((await prisma.sale.findUnique({ where: { id: sale.id } }))!.paymentStatus).toBe('REFUNDED')
  })

  it('eligible PENDING order → existing cancellation preserved (200 CANCELLED)', async () => {
    const biz = await makeBusiness()
    const sale = await makeSale(biz.id) // PENDING, ACTIVE, customerConfirmedAt null
    grantAccess(sale.id, biz.id)
    const state = await cancelOrder(sale.id)
    expect(state.status).toBe(200)
    expect(state.json.message).toMatch(/cancelled/i)
    expect((await prisma.sale.findUnique({ where: { id: sale.id } }))!.status).toBe('CANCELLED')
  })

  it('concurrent payment completion vs guest cancel → terminal payment state preserved', async () => {
    const biz = await makeBusiness()
    const sale = await makeSale(biz.id) // PENDING, customerConfirmedAt null
    grantAccess(sale.id, biz.id)
    // Race a payment completion (paymentStatus→COMPLETED) against the guest cancel.
    await Promise.all([
      prisma.sale.update({ where: { id: sale.id }, data: { paymentStatus: 'COMPLETED', isPaid: true, status: 'COMPLETED' } }),
      cancelOrder(sale.id),
    ])
    const after = await prisma.sale.findUnique({ where: { id: sale.id } })
    // The cancel write can never overwrite a terminal payment state: if the
    // payment committed first the cancel is rejected; either way the payment
    // state remains COMPLETED (cancel only writes status, never paymentStatus).
    expect(after!.paymentStatus).toBe('COMPLETED')
  })

  it('cancel after customer already confirmed → rejected (existing guard intact)', async () => {
    const biz = await makeBusiness()
    const sale = await makeSale(biz.id, { customerConfirmedAt: new Date() })
    grantAccess(sale.id, biz.id)
    const state = await cancelOrder(sale.id)
    expect(state.status).toBe(400)
    expect((await prisma.sale.findUnique({ where: { id: sale.id } }))!.status).not.toBe('CANCELLED')
  })
})
