/**
 * Stage 10c — concurrency & conditional-write hardening
 *   R10-04 initiation-response blind write
 *   R10-06 reconciler / timeout / finalization races
 *   R10-07 sale cancel / delete / update concurrency
 *   R10-14 addon payment-success double fulfilment
 *
 * Real rehearsal PostgreSQL. Provider/session/middleware boundaries are mocked
 * at module seams. Every race is made deterministic with deferred promises:
 *   - gateBefore:      pause a call at a Prisma/provider boundary BEFORE it
 *                      executes, commit the competing change, then release.
 *   - gateAfter:       let a read complete, then hold its (now stale) result.
 *   - rendezvousAfter: N callers all complete their stale read, then all
 *                      proceed to the write together.
 * No sleeps are used as synchronization.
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
jest.mock('@/lib/api/table-session-auth', () => ({
  requireTableSessionAccess: jest.fn(),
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

import { prisma } from '@/lib/prisma'
import { SalesService, SaleConflictError } from '@/lib/services/sales.service'
import { PaymentCompletionService } from '@/lib/services/payment-completion.service'
import { InTouchService } from '@/lib/services/intouch.service'
import { TapLeaveFinalizationService } from '@/lib/services/tap-leave-finalization.service'
import { DiningSessionSlipService } from '@/lib/services/dining-session-slip.service'
import { ReconciliationService } from '@/lib/services/reconciliation.service'
import { casTransactionStatus, initiationClosed } from '@/lib/services/payment-status-cas.service'
import { TransactionStatus } from '@/lib/payments/types'
import { InTouchProvider } from '@/lib/payments/providers/intouch.provider'
import { AlertDeliveryService } from '@/lib/services/alert-delivery.service'
import { resolveBusinessContext } from '@/lib/api/business-context'
import * as siteBuilder from '@/lib/services/site-builder-subscription.service'
import * as aiCredit from '@/lib/services/ai-credit.service'

import intouchInitiateHandler from '@/pages/api/payments/intouch/initiate'
import intouchWebhookHandler from '@/pages/api/webhooks/intouch'
import intouchStatusHandler from '@/pages/api/payments/intouch/status/[id]'
import salesIdHandler from '@/pages/api/sales/[id]'
import salesCancelHandler from '@/pages/api/sales/[id]/cancel'
import addonWebhookHandler from '@/pages/api/webhooks/addons/payment-success'

jest.setTimeout(60000)

let suffix: string
let ownerId: string
const businessIds: string[] = []
const userIds: string[] = []
const saleIds: string[] = []
const txnIds: string[] = []
let seq = 0

// ─── deterministic synchronization primitives ───────────────────────────────
function defer<T = void>() {
  let resolve!: (v: T) => void
  const promise = new Promise<T>((r) => { resolve = r })
  return { promise, resolve }
}

/** Pause the first matching call BEFORE it executes; run it on release(). */
function gateBefore(target: any, method: string, match: (args: any[]) => boolean, impl?: (...a: any[]) => any) {
  const orig = impl ?? target[method].bind(target)
  const reached = defer()
  const released = defer()
  let tripped = false
  const spy = jest.spyOn(target, method).mockImplementation(((...args: any[]) => {
    if (!tripped && match(args)) {
      tripped = true
      reached.resolve()
      return released.promise.then(() => orig(...args))
    }
    return orig(...args)
  }) as any)
  return { reached: reached.promise, release: () => released.resolve(), restore: () => spy.mockRestore() }
}

/** Let the first matching call run, then hold its (soon stale) result. */
function gateAfter(target: any, method: string, match: (args: any[]) => boolean) {
  const orig = target[method].bind(target)
  const reached = defer()
  const released = defer()
  let tripped = false
  const spy = jest.spyOn(target, method).mockImplementation((async (...args: any[]) => {
    const result = await orig(...args)
    if (!tripped && match(args)) {
      tripped = true
      reached.resolve()
      await released.promise
    }
    return result
  }) as any)
  return { reached: reached.promise, release: () => released.resolve(), restore: () => spy.mockRestore() }
}

/** The first `parties` matching calls all finish their read, then all proceed together. */
function rendezvousAfter(target: any, method: string, match: (args: any[]) => boolean, parties: number) {
  const orig = target[method].bind(target)
  let arrived = 0
  const all = defer()
  const spy = jest.spyOn(target, method).mockImplementation((async (...args: any[]) => {
    const result = await orig(...args)
    if (match(args) && arrived < parties) {
      arrived++
      if (arrived === parties) all.resolve()
      await all.promise
    }
    return result
  }) as any)
  return { restore: () => spy.mockRestore() }
}

// ─── fixtures ───────────────────────────────────────────────────────────────
const makeRes = () => {
  const state: { status?: number; json?: any; ended?: boolean } = {}
  const res: any = {
    status(code: number) { state.status = code; return this },
    json(payload: any) { state.json = payload; return this },
    end() { state.ended = true; return this },
    setHeader() { return this },
  }
  return { res, state }
}
async function callRoute(handler: any, body: any, headers: any = {}, method = 'POST', query: any = {}) {
  const { res, state } = makeRes()
  await handler({ method, body, headers, query, socket: { remoteAddress: '127.0.0.1' } } as any, res)
  return state
}

async function makeBusiness() {
  const b = await prisma.business.create({
    data: { name: `S10c Biz ${suffix}-${seq++}`, phone: `+25078${Math.floor(Math.random() * 10000000)}`, ownerId, currency: 'RWF' },
  })
  businessIds.push(b.id)
  return b
}
async function makeSale(businessId: string, overrides: Record<string, any> = {}) {
  const s = await prisma.sale.create({
    data: {
      orderNumber: `S10C-ORD-${suffix}-${seq++}`,
      userId: ownerId,
      businessId,
      totalAmountCents: 100000,
      paymentMethod: 'CASH',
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
  const n = seq++
  const t = await prisma.paymentTransaction.create({
    data: {
      businessId,
      invoiceNumber: `S10C-INV-${suffix}-${n}`,
      transactionId: `S10C_TXN_${suffix}_${n}`,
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
async function makeSlipFixture(businessId: string, tip?: { accepted: boolean; amountCents: number }) {
  const table = await prisma.table.create({ data: { number: `T-${suffix}-${seq++}`, businessId } })
  const session = await prisma.tableSession.create({ data: { tableId: table.id, businessId } })
  const slip = await prisma.diningSessionSlip.create({
    data: {
      slipNumber: `S10C-SLIP-${suffix}-${seq++}`,
      sessionId: session.id,
      businessId,
      tableId: table.id,
      metadata: tip ? ({ tipChoice: tip } as any) : undefined,
    },
  })
  const sale = await makeSale(businessId, { tableSessionId: session.id })
  return { table, session, slip, sale }
}

const completePayment = (saleId: string) =>
  PaymentCompletionService.onPaymentSuccess('', saleId, { source: 'stage10c-test' })

const WEBHOOK_AUTH = { authorization: `Basic ${Buffer.from('test-user:test-pass').toString('base64')}` }
async function webhook(txn: any, ws: string, ts: TransactionStatus) {
  const body = { transactionid: `wh-${txn.id}-${ws}-${Math.random()}`, providerReference: txn.transactionId, status: ws, timestamp: Date.now() }
  jest.spyOn(InTouchProvider.prototype, 'handleWebhook').mockResolvedValue({
    transactionId: body.transactionid,
    providerReference: txn.transactionId,
    status: ts,
    timestamp: new Date(),
    rawPayload: body,
  } as any)
  jest.spyOn(AlertDeliveryService, 'deliver').mockResolvedValue(undefined as any)
  return callRoute(intouchWebhookHandler, body, WEBHOOK_AUTH)
}
const txStatus = async (id: string) => (await prisma.paymentTransaction.findUnique({ where: { id } }))!.status
const billing = (txId: string, type: string) =>
  prisma.billingEvent.count({ where: { paymentTransactionId: txId, eventType: type as any } })

beforeAll(async () => {
  suffix = `${Date.now()}`
  const owner = await prisma.user.create({
    data: {
      name: 'S10c Owner',
      email: `s10c-${suffix}@example.com`,
      phone: `+25078${Math.floor(Math.random() * 10000000)}`,
      password: 'test',
    },
  })
  ownerId = owner.id
  userIds.push(ownerId)
  process.env.INTOUCH_WEBHOOK_USERNAME = 'test-user'
  process.env.INTOUCH_WEBHOOK_PASSWORD = 'test-pass'
  process.env.CRON_SECRET = 'stage10c-cron'
})

afterEach(() => {
  jest.restoreAllMocks()
})

afterAll(async () => {
  delete process.env.INTOUCH_WEBHOOK_USERNAME
  delete process.env.INTOUCH_WEBHOOK_PASSWORD
  delete process.env.CRON_SECRET
  const quiet = (p: Promise<any>) => p.catch(() => {})
  for (const bid of businessIds) {
    await quiet(prisma.checkoutEvent.deleteMany({ where: { businessId: bid } }))
    await quiet(prisma.reconciliationLog.deleteMany({ where: { businessId: bid } }))
    await quiet(prisma.ticketEvent.deleteMany({ where: { sale: { businessId: bid } } }))
    await quiet(prisma.sale.deleteMany({ where: { businessId: bid } }))
    await quiet(prisma.diningSessionSlip.deleteMany({ where: { businessId: bid } }))
    await quiet(prisma.tableSession.deleteMany({ where: { businessId: bid } }))
    await quiet(prisma.table.deleteMany({ where: { businessId: bid } }))
    await quiet(prisma.auditLog.deleteMany({ where: { entityId: { in: saleIds } } }))
    await quiet(prisma.billingEvent.deleteMany({ where: { businessId: bid } }))
    await quiet(prisma.financialLedgerEntry.deleteMany({ where: { businessId: bid } }))
    await quiet(prisma.activityLog.deleteMany({ where: { businessId: bid } }))
    await quiet(prisma.paymentTransaction.deleteMany({ where: { businessId: bid } }))
    await quiet(prisma.business.delete({ where: { id: bid } }))
  }
  for (const uid of userIds) await quiet(prisma.user.delete({ where: { id: uid } }))
  await prisma.$disconnect()
})

// ═══════════════════════════════════════════════════════════════════════════
describe('Stage 10c / R10-07 — sale cancel/delete/update concurrency', () => {
  const asOwner = (bizId: string) =>
    (resolveBusinessContext as jest.Mock).mockResolvedValue({ businessId: bizId, roles: ['OWNER'], userId: ownerId })
  const settle = <T,>(p: Promise<T>) =>
    p.then((v) => ({ ok: true as const, v }), (e) => ({ ok: false as const, e }))

  it('cancelSale racing a successful payment completion: payment wins, cancel rejected as conflict', async () => {
    const biz = await makeBusiness()
    const sale = await makeSale(biz.id)
    const gate = gateBefore(prisma.sale, 'updateMany', (a) => a[0]?.data?.status === 'CANCELLED')
    try {
      const outcome = settle(SalesService.cancelSale(sale.id, { reason: 'stage10c race' }, biz.id))
      await gate.reached // cancelSale has read PENDING and is about to write
      await completePayment(sale.id) // payment commits first
      const mid = await prisma.sale.findUnique({ where: { id: sale.id } })
      expect(mid!.paymentStatus).toBe('COMPLETED') // the competing commit really landed
      gate.release()
      const out = await outcome
      expect(out.ok).toBe(false)
      expect((out as any).e).toBeInstanceOf(SaleConflictError)
      expect((out as any).e.message).toMatch(/paid/i)
    } finally { gate.restore() }
    const after = await prisma.sale.findUnique({ where: { id: sale.id } })
    expect(after!.paymentStatus).toBe('COMPLETED')
    expect(after!.isPaid).toBe(true)
    expect(after!.status).not.toBe('CANCELLED')
    await new Promise((r) => setImmediate(r)) // flush fire-and-forget ticket event
    expect(await prisma.ticketEvent.count({ where: { saleId: sale.id, eventType: 'ORDER_CANCELED' as any } })).toBe(0)
  })

  it('deleteSale racing a successful payment completion: row survives, delete rejected as conflict', async () => {
    const biz = await makeBusiness()
    const sale = await makeSale(biz.id)
    const gate = gateBefore(prisma.sale, 'deleteMany', () => true)
    try {
      const outcome = settle(SalesService.deleteSale(sale.id, biz.id))
      await gate.reached
      await completePayment(sale.id)
      gate.release()
      const out = await outcome
      expect(out.ok).toBe(false)
      expect((out as any).e).toBeInstanceOf(SaleConflictError)
      expect((out as any).e.message).toMatch(/paid orders/i)
    } finally { gate.restore() }
    const after = await prisma.sale.findUnique({ where: { id: sale.id } })
    expect(after).not.toBeNull()
    expect(after!.paymentStatus).toBe('COMPLETED')
  })

  it('updateSale racing a successful payment completion: paid sale is not flipped to FAILED', async () => {
    const biz = await makeBusiness()
    const sale = await makeSale(biz.id)
    const gate = gateBefore(prisma.sale, 'updateMany', (a) => a[0]?.data?.paymentStatus === 'FAILED')
    try {
      const outcome = settle(SalesService.updateSale(sale.id, { paymentStatus: 'FAILED' } as any, biz.id))
      await gate.reached
      await completePayment(sale.id)
      gate.release()
      const out = await outcome
      expect(out.ok).toBe(false)
      expect((out as any).e).toBeInstanceOf(SaleConflictError)
    } finally { gate.restore() }
    const after = await prisma.sale.findUnique({ where: { id: sale.id } })
    expect(after!.paymentStatus).toBe('COMPLETED')
    expect(after!.isPaid).toBe(true)
  })

  it('cancelSale racing payment-then-manual-refund: REFUNDED is not resurrected to CANCELLED', async () => {
    const biz = await makeBusiness()
    const sale = await makeSale(biz.id)
    const gate = gateBefore(prisma.sale, 'updateMany', (a) => a[0]?.data?.status === 'CANCELLED')
    try {
      const outcome = settle(SalesService.cancelSale(sale.id, { reason: 'stage10c refunded race' }, biz.id))
      await gate.reached
      await completePayment(sale.id)
      await SalesService.markRefundedManually(sale.id, biz.id, ownerId)
      expect((await prisma.sale.findUnique({ where: { id: sale.id } }))!.paymentStatus).toBe('REFUNDED')
      gate.release()
      const out = await outcome
      expect(out.ok).toBe(false)
      expect((out as any).e).toBeInstanceOf(SaleConflictError)
      expect((out as any).e.message).toMatch(/refunded/i)
    } finally { gate.restore() }
    const after = await prisma.sale.findUnique({ where: { id: sale.id } })
    expect(after!.paymentStatus).toBe('REFUNDED')
    expect(after!.status).not.toBe('CANCELLED')
  })

  it('eligible unpaid sale: cancellation still works', async () => {
    const biz = await makeBusiness()
    const sale = await makeSale(biz.id)
    const cancelled: any = await SalesService.cancelSale(sale.id, { reason: 'customer left' }, biz.id)
    expect(cancelled.status).toBe('CANCELLED')
    expect(cancelled.paymentStatus).toBe('CANCELLED')
    expect(cancelled.notes).toBe('CANCELLED: customer left')
  })

  it('eligible unpaid sale: deletion still works and returns the deleted row', async () => {
    const biz = await makeBusiness()
    const sale = await makeSale(biz.id)
    const deleted: any = await SalesService.deleteSale(sale.id, biz.id)
    expect(deleted.id).toBe(sale.id)
    expect(await prisma.sale.findUnique({ where: { id: sale.id } })).toBeNull()
  })

  it('eligible unpaid sale: valid updates still work', async () => {
    const biz = await makeBusiness()
    const sale = await makeSale(biz.id)
    const updated: any = await SalesService.updateSale(sale.id, { notes: 'table 4', paymentStatus: 'FAILED' } as any, biz.id)
    expect(updated.notes).toBe('table 4')
    expect(updated.paymentStatus).toBe('FAILED')
    expect(Array.isArray(updated.items)).toBe(true)
  })

  it('REFUNDED sale cannot be cancelled, deleted, or have its payment state modified', async () => {
    const biz = await makeBusiness()
    const sale = await makeSale(biz.id, { paymentStatus: 'REFUNDED', isPaid: false })
    await expect(SalesService.cancelSale(sale.id, { reason: 'try cancel' }, biz.id)).rejects.toThrow(/refunded/i)
    await expect(SalesService.deleteSale(sale.id, biz.id)).rejects.toThrow(/refunded/i)
    for (const paymentStatus of ['PENDING', 'COMPLETED', 'FAILED'] as const) {
      await expect(SalesService.updateSale(sale.id, { paymentStatus } as any, biz.id)).rejects.toThrow(/refunded/i)
    }
    await expect(SalesService.updateSale(sale.id, { isPaid: true } as any, biz.id)).rejects.toThrow(/refunded/i)
    const after = await prisma.sale.findUnique({ where: { id: sale.id } })
    expect(after!.paymentStatus).toBe('REFUNDED')
    expect(after!.isPaid).toBe(false)
    expect(after!.status).toBe('ACTIVE')
  })

  it('cross-business cancel/delete/update remain forbidden', async () => {
    const bizA = await makeBusiness()
    const bizB = await makeBusiness()
    const sale = await makeSale(bizA.id)
    await expect(SalesService.cancelSale(sale.id, { reason: 'cross tenant' }, bizB.id)).rejects.toThrow(/Forbidden/)
    await expect(SalesService.deleteSale(sale.id, bizB.id)).rejects.toThrow(/Forbidden/)
    await expect(SalesService.updateSale(sale.id, { notes: 'x' } as any, bizB.id)).rejects.toThrow(/Forbidden/)
    expect((await prisma.sale.findUnique({ where: { id: sale.id } }))!.status).toBe('ACTIVE')
  })

  it('two concurrent cancellations (both pass the stale read): exactly one wins, the other conflicts', async () => {
    const biz = await makeBusiness()
    const sale = await makeSale(biz.id)
    const rv = rendezvousAfter(prisma.sale, 'findUnique', (a) => a[0]?.where?.id === sale.id, 2)
    let results: PromiseSettledResult<any>[]
    try {
      results = await Promise.allSettled([
        SalesService.cancelSale(sale.id, { reason: 'first canceller' }, biz.id),
        SalesService.cancelSale(sale.id, { reason: 'second canceller' }, biz.id),
      ])
    } finally { rv.restore() }
    const fulfilled = results.filter((r) => r.status === 'fulfilled')
    const rejected = results.filter((r) => r.status === 'rejected') as PromiseRejectedResult[]
    expect(fulfilled).toHaveLength(1)
    expect(rejected).toHaveLength(1)
    expect(rejected[0].reason).toBeInstanceOf(SaleConflictError)
    expect(rejected[0].reason.message).toMatch(/already cancelled/i)
    const after = await prisma.sale.findUnique({ where: { id: sale.id } })
    expect(after!.status).toBe('CANCELLED')
    // notes carry exactly the winner's reason — never both
    expect(['CANCELLED: first canceller', 'CANCELLED: second canceller']).toContain(after!.notes)
  })

  it('API: DELETE racing payment completion → 409 SALE_STATE_CONFLICT, row preserved', async () => {
    const biz = await makeBusiness()
    const sale = await makeSale(biz.id)
    asOwner(biz.id)
    const gate = gateBefore(prisma.sale, 'deleteMany', () => true)
    try {
      const { res, state } = makeRes()
      const done = salesIdHandler({ method: 'DELETE', query: { id: sale.id }, body: {}, headers: {} } as any, res)
      await gate.reached
      await completePayment(sale.id)
      gate.release()
      await done
      expect(state.status).toBe(409)
      expect(state.json.code).toBe('SALE_STATE_CONFLICT')
    } finally { gate.restore() }
    expect(await prisma.sale.findUnique({ where: { id: sale.id } })).not.toBeNull()
  })

  it('API: cancel racing payment completion → 409 SALE_STATE_CONFLICT, sale stays paid', async () => {
    const biz = await makeBusiness()
    const sale = await makeSale(biz.id)
    asOwner(biz.id)
    const gate = gateBefore(prisma.sale, 'updateMany', (a) => a[0]?.data?.status === 'CANCELLED')
    try {
      const { res, state } = makeRes()
      const done = salesCancelHandler({ method: 'POST', query: { id: sale.id }, body: { reason: 'api race cancel' }, headers: {} } as any, res)
      await gate.reached
      await completePayment(sale.id)
      gate.release()
      await done
      expect(state.status).toBe(409)
      expect(state.json.code).toBe('SALE_STATE_CONFLICT')
    } finally { gate.restore() }
    const after = await prisma.sale.findUnique({ where: { id: sale.id } })
    expect(after!.paymentStatus).toBe('COMPLETED')
    expect(after!.status).not.toBe('CANCELLED')
  })

  it('API: pre-read rejection of a paid sale keeps the existing 400 contract', async () => {
    const biz = await makeBusiness()
    const sale = await makeSale(biz.id, { paymentStatus: 'COMPLETED', isPaid: true, status: 'COMPLETED' })
    asOwner(biz.id)
    const state = await callRoute(salesCancelHandler, { reason: 'plain paid cancel' }, {}, 'POST', { id: sale.id })
    expect(state.status).toBe(400)
    expect(state.json.error).toMatch(/paid orders/i)
  })
})

// ═══════════════════════════════════════════════════════════════════════════
describe('Stage 10c / R10-04 — initiation response must not overwrite newer state', () => {
  const asOwner = (bizId: string) =>
    (resolveBusinessContext as jest.Mock).mockResolvedValue({ businessId: bizId, roles: ['OWNER'], userId: ownerId })
  const MARK = 'INIT-RESP-MARKER'

  /** requestPayment that blocks until released, so a webhook can land mid-flight. */
  function slowProvider(responsecode: string) {
    const called = defer()
    const release = defer()
    jest.spyOn(InTouchService, 'requestPayment').mockImplementation((async () => {
      called.resolve()
      await release.promise
      return { responsecode, transactionid: MARK }
    }) as any)
    return { called: called.promise, release: () => release.resolve() }
  }
  const initiate = (saleId: string) =>
    callRoute(intouchInitiateHandler, { amount: 1000, phone: '0788123456', orderId: saleId })
  const findTx = (bizId: string, saleId: string) =>
    prisma.paymentTransaction.findFirstOrThrow({ where: { businessId: bizId, referenceId: saleId } })

  it('initiation response resumes after a webhook SUCCESS: SUCCESS preserved, response metadata not applied, no duplicate effects', async () => {
    const biz = await makeBusiness()
    const sale = await makeSale(biz.id, { paymentMethod: 'MTN_MOBILE_MONEY' })
    asOwner(biz.id)
    const provider = slowProvider('1000')
    const done = initiate(sale.id)
    await provider.called
    const tx = await findTx(biz.id, sale.id)
    txnIds.push(tx.id)
    expect(tx.status).toBe('PENDING') // initiation is parked at the provider boundary

    const wh = await webhook(tx, 'SUCCESS', TransactionStatus.SUCCESS)
    expect(wh.status).toBe(200)
    expect(await txStatus(tx.id)).toBe('SUCCESS') // webhook committed first

    provider.release()
    const state = await done
    expect(state.status).toBe(200)
    expect(JSON.stringify(state.json)).toContain('success') // reports the authoritative state

    const after = await prisma.paymentTransaction.findUnique({ where: { id: tx.id } })
    expect(after!.status).toBe('SUCCESS')
    expect(JSON.stringify(after!.rawCallback)).not.toContain(MARK) // webhook payload retained
    expect(await billing(tx.id, 'PAYMENT_SUCCESS')).toBe(1)
    expect(await billing(tx.id, 'PAYMENT_FAILED')).toBe(0)
    expect(await billing(tx.id, 'PAYMENT_PROCESSING')).toBe(0)
  })

  it('late initiation response against a REFUNDED transaction: refund preserved, 409 PAYMENT_TERMINAL', async () => {
    const biz = await makeBusiness()
    const sale = await makeSale(biz.id, { paymentMethod: 'MTN_MOBILE_MONEY' })
    asOwner(biz.id)
    const provider = slowProvider('01')
    const done = initiate(sale.id)
    await provider.called
    const tx = await findTx(biz.id, sale.id)
    txnIds.push(tx.id)
    await prisma.paymentTransaction.update({ where: { id: tx.id }, data: { status: 'REFUNDED' } })

    provider.release()
    const state = await done
    expect(state.status).toBe(409)
    expect(state.json.details.code).toBe('PAYMENT_TERMINAL')
    const after = await prisma.paymentTransaction.findUnique({ where: { id: tx.id } })
    expect(after!.status).toBe('REFUNDED')
    expect(after!.paidAt).toBeNull()
    expect(JSON.stringify(after!.rawCallback ?? null)).not.toContain(MARK)
  })

  it('webhook PROCESSING lands first: pending initiation response does not regress it to PENDING', async () => {
    const biz = await makeBusiness()
    const sale = await makeSale(biz.id, { paymentMethod: 'MTN_MOBILE_MONEY' })
    asOwner(biz.id)
    const provider = slowProvider('1000')
    const done = initiate(sale.id)
    await provider.called
    const tx = await findTx(biz.id, sale.id)
    txnIds.push(tx.id)
    await webhook(tx, 'PROCESSING', TransactionStatus.PROCESSING)
    expect(await txStatus(tx.id)).toBe('PROCESSING')

    provider.release()
    const state = await done
    expect(state.status).toBe(200) // still live: not closed
    expect(JSON.stringify(state.json)).toContain('pending')
    expect(await txStatus(tx.id)).toBe('PROCESSING')
    expect(await billing(tx.id, 'PAYMENT_PROCESSING')).toBe(1) // webhook's only
  })

  it('webhook FAILED lands first: a later "pending" initiation response is rejected as terminal', async () => {
    const biz = await makeBusiness()
    const sale = await makeSale(biz.id, { paymentMethod: 'MTN_MOBILE_MONEY' })
    asOwner(biz.id)
    const provider = slowProvider('1000')
    const done = initiate(sale.id)
    await provider.called
    const tx = await findTx(biz.id, sale.id)
    txnIds.push(tx.id)
    await webhook(tx, 'FAILED', TransactionStatus.FAILED)

    provider.release()
    const state = await done
    expect(state.status).toBe(409)
    expect(await txStatus(tx.id)).toBe('FAILED')
  })

  it('no competing transition: initiation response is persisted normally (pending)', async () => {
    const biz = await makeBusiness()
    const sale = await makeSale(biz.id, { paymentMethod: 'MTN_MOBILE_MONEY' })
    asOwner(biz.id)
    const provider = slowProvider('1000')
    provider.release() // never blocks
    const state = await initiate(sale.id)
    expect(state.status).toBe(200)
    expect(JSON.stringify(state.json)).toContain('pending')
    const tx = await findTx(biz.id, sale.id)
    txnIds.push(tx.id)
    expect(tx.status).toBe('PENDING')
    expect(JSON.stringify(tx.rawCallback)).toContain(MARK) // provider metadata preserved
  })

  it('no competing transition: immediate provider failure is persisted and reported (400)', async () => {
    const biz = await makeBusiness()
    const sale = await makeSale(biz.id, { paymentMethod: 'MTN_MOBILE_MONEY' })
    asOwner(biz.id)
    const provider = slowProvider('2000')
    provider.release()
    const state = await initiate(sale.id)
    expect(state.status).toBe(400)
    const tx = await findTx(biz.id, sale.id)
    txnIds.push(tx.id)
    expect(tx.status).toBe('FAILED')
    expect(JSON.stringify(tx.rawCallback)).toContain(MARK)
  })

  it('no competing transition: immediate provider success is persisted (SUCCESS)', async () => {
    const biz = await makeBusiness()
    const sale = await makeSale(biz.id, { paymentMethod: 'MTN_MOBILE_MONEY' })
    asOwner(biz.id)
    const provider = slowProvider('01')
    provider.release()
    const state = await initiate(sale.id)
    expect(state.status).toBe(200)
    const tx = await findTx(biz.id, sale.id)
    txnIds.push(tx.id)
    expect(tx.status).toBe('SUCCESS')
    expect(tx.paidAt).not.toBeNull()
  })

  it('casTransactionStatus: applies only from an expected source state and reports the authoritative state when it loses', async () => {
    const biz = await makeBusiness()
    const tx = await makeTxn(biz.id, { status: 'SUCCESS', rawCallback: { keep: 'webhook' } as any })
    const lost = await casTransactionStatus(tx.id, ['PENDING'], { status: 'FAILED', rawCallback: { stale: true } as any })
    expect(lost).toEqual({ applied: false, current: 'SUCCESS' })
    expect(initiationClosed(lost)).toBe(false) // SUCCESS is a live outcome, not a closed one
    const after = await prisma.paymentTransaction.findUnique({ where: { id: tx.id } })
    expect(after!.status).toBe('SUCCESS')
    expect(after!.rawCallback).toEqual({ keep: 'webhook' })

    const refunded = await makeTxn(biz.id, { status: 'REFUNDED' })
    const lostRefunded = await casTransactionStatus(refunded.id, ['PENDING'], { status: 'PROCESSING' })
    expect(lostRefunded).toEqual({ applied: false, current: 'REFUNDED' })
    expect(initiationClosed(lostRefunded)).toBe(true)

    const pending = await makeTxn(biz.id, { status: 'PENDING' })
    const won = await casTransactionStatus(pending.id, ['PENDING'], { status: 'PROCESSING' })
    expect(won).toEqual({ applied: true, current: 'PROCESSING' })
  })
})

// ═══════════════════════════════════════════════════════════════════════════
describe('Stage 10c / R10-06 — reconciler, timeout and finalization races', () => {
  /** A PENDING Tap & Leave payment old enough to hit the reconciler timeout branch. */
  async function makeTapTx(bizId: string, slipId: string, sessionId: string, overrides: Record<string, any> = {}) {
    return makeTxn(bizId, {
      status: 'PENDING',
      createdAt: new Date(Date.now() - 30 * 60 * 1000),
      rawRequest: { slipId, sessionId, slipNumber: 'S10C' } as any,
      ...overrides,
    })
  }
  const providerSays = (responsecode: string) =>
    (async () => ({ responsecode, transactionid: 'prov-x' })) as any

  function spyDownstream() {
    return {
      finalize: jest.spyOn(TapLeaveFinalizationService, 'finalize').mockResolvedValue({ alreadyFinalized: false }),
      slipFail: jest.spyOn(DiningSessionSlipService, 'markPaymentFailed').mockResolvedValue({} as any),
    }
  }

  it('timeout handler parked at the provider call; late SUCCESS commits; resumed timeout cannot reverse it', async () => {
    const biz = await makeBusiness()
    const fx = await makeSlipFixture(biz.id)
    const tx = await makeTapTx(biz.id, fx.slip.id, fx.session.id)
    const spies = spyDownstream()
    const gate = gateBefore(InTouchService, 'getPaymentStatus', (a) => a[0] === tx.transactionId, providerSays('1000'))
    jest.spyOn(InTouchService, 'getPaymentStatus') // keep other rows pending
    try {
      const run = TapLeaveFinalizationService.reconcilePendingPayments()
      await gate.reached // reconciler decided "still pending > 20 min → timeout"
      await webhook(tx, 'SUCCESS', TransactionStatus.SUCCESS)
      expect(await txStatus(tx.id)).toBe('SUCCESS')
      gate.release()
      const result = await run
      expect(result.timedOut).toBe(0)
    } finally { gate.restore() }
    expect(await txStatus(tx.id)).toBe('SUCCESS')
    expect(spies.slipFail).not.toHaveBeenCalledWith(fx.slip.id, tx.id, expect.anything())
    expect(await billing(tx.id, 'PAYMENT_FAILED')).toBe(0)
  })

  it('reconciler holds a STALE candidate list; SUCCESS commits; resumed timeout cannot reverse it', async () => {
    const biz = await makeBusiness()
    const fx = await makeSlipFixture(biz.id)
    const tx = await makeTapTx(biz.id, fx.slip.id, fx.session.id)
    const spies = spyDownstream()
    jest.spyOn(InTouchService, 'getPaymentStatus').mockImplementation(providerSays('1000'))
    const gate = gateAfter(prisma.paymentTransaction, 'findMany', (a) => a[0]?.where?.status === 'PENDING')
    try {
      const run = TapLeaveFinalizationService.reconcilePendingPayments()
      await gate.reached // candidate list (incl. our PENDING row) is now stale
      await webhook(tx, 'SUCCESS', TransactionStatus.SUCCESS)
      gate.release()
      const result = await run
      expect(result.timedOut).toBe(0)
      expect(result.failed).toBe(0)
    } finally { gate.restore() }
    expect(await txStatus(tx.id)).toBe('SUCCESS')
    expect(spies.slipFail).not.toHaveBeenCalledWith(fx.slip.id, tx.id, expect.anything())
  })

  it('stale provider FAILED from the reconciler cannot reverse a committed SUCCESS', async () => {
    const biz = await makeBusiness()
    const fx = await makeSlipFixture(biz.id)
    const tx = await makeTapTx(biz.id, fx.slip.id, fx.session.id, { createdAt: new Date() })
    const spies = spyDownstream()
    const gate = gateBefore(InTouchService, 'getPaymentStatus', (a) => a[0] === tx.transactionId, providerSays('2000'))
    try {
      const run = TapLeaveFinalizationService.reconcilePendingPayments()
      await gate.reached
      await webhook(tx, 'SUCCESS', TransactionStatus.SUCCESS)
      gate.release()
      const result = await run
      expect(result.failed).toBe(0)
    } finally { gate.restore() }
    expect(await txStatus(tx.id)).toBe('SUCCESS')
    expect(spies.slipFail).not.toHaveBeenCalledWith(fx.slip.id, tx.id, expect.anything())
  })

  it('timeout commits first, then the late SUCCESS arrives: SUCCESS becomes and stays authoritative', async () => {
    const biz = await makeBusiness()
    const fx = await makeSlipFixture(biz.id)
    const tx = await makeTapTx(biz.id, fx.slip.id, fx.session.id)
    const spies = spyDownstream()
    jest.spyOn(InTouchService, 'getPaymentStatus').mockImplementation(providerSays('1000'))
    const result = await TapLeaveFinalizationService.reconcilePendingPayments()
    expect(result.timedOut).toBeGreaterThanOrEqual(1)
    expect(await txStatus(tx.id)).toBe('FAILED')
    expect(spies.slipFail).toHaveBeenCalledWith(fx.slip.id, tx.id, 'Payment timeout (reconciler)')

    await webhook(tx, 'SUCCESS', TransactionStatus.SUCCESS)
    expect(await txStatus(tx.id)).toBe('SUCCESS')
    expect(spies.finalize).toHaveBeenCalledWith(tx.id, 'webhook')
  })

  it('reconciler leaves a REFUNDED transaction untouched', async () => {
    const biz = await makeBusiness()
    const fx = await makeSlipFixture(biz.id)
    const tx = await makeTapTx(biz.id, fx.slip.id, fx.session.id, { status: 'REFUNDED' })
    const spies = spyDownstream()
    jest.spyOn(InTouchService, 'getPaymentStatus').mockImplementation(providerSays('1000'))
    await TapLeaveFinalizationService.reconcilePendingPayments()
    expect(await txStatus(tx.id)).toBe('REFUNDED')
    expect(spies.slipFail).not.toHaveBeenCalledWith(fx.slip.id, tx.id, expect.anything())
    expect(spies.finalize).not.toHaveBeenCalledWith(tx.id, expect.anything())
  })

  it('nightly CANCELLED expiry racing SUCCESS: SUCCESS preserved, no EXPIRED log written', async () => {
    const biz = await makeBusiness()
    const tx = await makeTxn(biz.id, {
      status: 'PENDING',
      createdAt: new Date(Date.now() - 25 * 60 * 60 * 1000),
      expiryAt: new Date(Date.now() - 60 * 60 * 1000),
      rawRequest: {} as any,
    })
    const gate = gateAfter(prisma.paymentTransaction, 'findMany', (a) => Array.isArray(a[0]?.where?.status?.in))
    try {
      const run = ReconciliationService.runNightlyReconciliation()
      await gate.reached // expiry candidates read (our row is PENDING + expired)
      await webhook(tx, 'SUCCESS', TransactionStatus.SUCCESS)
      expect(await txStatus(tx.id)).toBe('SUCCESS')
      gate.release()
      await run
    } finally { gate.restore() }
    expect(await txStatus(tx.id)).toBe('SUCCESS')
    expect(await prisma.reconciliationLog.count({ where: { transactionId: tx.transactionId, status: 'EXPIRED' as any } })).toBe(0)
  })

  it('nightly expiry still cancels a genuinely expired PENDING transaction (and logs it once)', async () => {
    const biz = await makeBusiness()
    const tx = await makeTxn(biz.id, {
      status: 'PENDING',
      createdAt: new Date(Date.now() - 25 * 60 * 60 * 1000),
      expiryAt: new Date(Date.now() - 60 * 60 * 1000),
    })
    await ReconciliationService.runNightlyReconciliation()
    expect(await txStatus(tx.id)).toBe('CANCELLED')
    expect(await prisma.reconciliationLog.count({ where: { transactionId: tx.transactionId, status: 'EXPIRED' as any } })).toBe(1)
  })

  it('status poller: stale provider FAILED cannot reverse a webhook SUCCESS that committed mid-poll', async () => {
    const biz = await makeBusiness()
    const sale = await makeSale(biz.id, { paymentMethod: 'MTN_MOBILE_MONEY' })
    const tx = await makeTxn(biz.id, { status: 'PENDING', referenceId: sale.id })
    ;(resolveBusinessContext as jest.Mock).mockResolvedValue({ businessId: biz.id, roles: ['OWNER'], userId: ownerId })
    const gate = gateBefore(InTouchService, 'getPaymentStatus', (a) => a[0] === tx.transactionId, providerSays('2000'))
    try {
      const { res, state } = makeRes()
      const done = intouchStatusHandler({ method: 'GET', query: { id: tx.id }, headers: {}, body: {} } as any, res)
      await gate.reached
      await webhook(tx, 'SUCCESS', TransactionStatus.SUCCESS)
      gate.release()
      await done
      expect(state.status).toBe(200)
      expect(JSON.stringify(state.json)).toContain('success') // authoritative, not the stale "failed"
    } finally { gate.restore() }
    expect(await txStatus(tx.id)).toBe('SUCCESS')
    expect(await billing(tx.id, 'PAYMENT_FAILED')).toBe(0)
  })

  // ── finalization ─────────────────────────────────────────────────────────
  const finalizeFixture = async () => {
    const biz = await makeBusiness()
    const fx = await makeSlipFixture(biz.id, { accepted: true, amountCents: 500 })
    const tx = await makeTxn(biz.id, {
      status: 'SUCCESS',
      paidAt: new Date(),
      rawRequest: { slipId: fx.slip.id, sessionId: fx.session.id, slipNumber: 'S10C' } as any,
    })
    return { biz, fx, tx }
  }
  const finalizationCounts = async (bizId: string, saleId: string, txId: string, slipId: string) => ({
    checkoutCompleted: await prisma.checkoutEvent.count({ where: { paymentId: txId, eventType: 'checkout_completed' } }),
    paymentConfirmed: await prisma.checkoutEvent.count({ where: { slipId, eventType: 'payment_confirmed' } }),
    tipChoices: await prisma.tipChoice.count({ where: { saleId } }),
    staffTips: await prisma.staffTip.count({ where: { saleId } }),
  })

  it('two concurrent finalizations (both pass the stale read): one logical checkout event, TipChoice and StaffTip', async () => {
    const { biz, fx, tx } = await finalizeFixture()
    const rv = rendezvousAfter(prisma.paymentTransaction, 'findUnique', (a) => a[0]?.where?.id === tx.id, 2)
    let results: Array<{ alreadyFinalized?: boolean }>
    try {
      results = await Promise.all([
        TapLeaveFinalizationService.finalize(tx.id, 'webhook'),
        TapLeaveFinalizationService.finalize(tx.id, 'cron'),
      ])
    } finally { rv.restore() }
    // exactly one caller performed the finalization
    expect(results.filter((r) => r.alreadyFinalized === false)).toHaveLength(1)
    expect(results.filter((r) => r.alreadyFinalized === true)).toHaveLength(1)
    const counts = await finalizationCounts(biz.id, fx.sale.id, tx.id, fx.slip.id)
    expect(counts).toEqual({ checkoutCompleted: 1, paymentConfirmed: 1, tipChoices: 1, staffTips: 1 })
    const after = await prisma.paymentTransaction.findUnique({ where: { id: tx.id } })
    expect((after!.rawStatus as any).finalizedAt).toBeTruthy()
    expect(after!.status).toBe('SUCCESS')
    expect((await prisma.diningSessionSlip.findUnique({ where: { id: fx.slip.id } }))!.status).toBe('closed')
  })

  it('sequential replays of finalization do not duplicate any effect', async () => {
    const { biz, fx, tx } = await finalizeFixture()
    const first = await TapLeaveFinalizationService.finalize(tx.id, 'webhook')
    expect(first.alreadyFinalized).toBe(false) // legitimate first-time finalization completes
    const second = await TapLeaveFinalizationService.finalize(tx.id, 'poll')
    const third = await TapLeaveFinalizationService.finalize(tx.id, 'sweeper')
    expect(second.alreadyFinalized).toBe(true)
    expect(third.alreadyFinalized).toBe(true)
    expect(await finalizationCounts(biz.id, fx.sale.id, tx.id, fx.slip.id))
      .toEqual({ checkoutCompleted: 1, paymentConfirmed: 1, tipChoices: 1, staffTips: 1 })
  })

  it('REFUNDED transaction is never finalized', async () => {
    const { biz, fx, tx } = await finalizeFixture()
    await prisma.paymentTransaction.update({ where: { id: tx.id }, data: { status: 'REFUNDED' } })
    const out = await TapLeaveFinalizationService.finalize(tx.id, 'webhook')
    expect(out.alreadyFinalized).toBe(true)
    expect(await finalizationCounts(biz.id, fx.sale.id, tx.id, fx.slip.id))
      .toEqual({ checkoutCompleted: 0, paymentConfirmed: 0, tipChoices: 0, staffTips: 0 })
    expect(await txStatus(tx.id)).toBe('REFUNDED')
  })

  it('refund committing between the finalizer’s read and its claim blocks finalization', async () => {
    const { biz, fx, tx } = await finalizeFixture()
    const gate = gateAfter(prisma.paymentTransaction, 'findUnique', (a) => a[0]?.where?.id === tx.id)
    try {
      const run = TapLeaveFinalizationService.finalize(tx.id, 'webhook')
      await gate.reached // finalizer has read SUCCESS
      await prisma.paymentTransaction.update({ where: { id: tx.id }, data: { status: 'REFUNDED' } })
      gate.release()
      const out = await run
      expect(out.alreadyFinalized).toBe(true) // claim requires status still SUCCESS
    } finally { gate.restore() }
    expect(await finalizationCounts(biz.id, fx.sale.id, tx.id, fx.slip.id))
      .toEqual({ checkoutCompleted: 0, paymentConfirmed: 0, tipChoices: 0, staffTips: 0 })
    expect(await txStatus(tx.id)).toBe('REFUNDED')
  })

  it('a failed finalization releases its claim so a retry can complete it (one checkout event)', async () => {
    const { biz, fx, tx } = await finalizeFixture()
    const boom = jest.spyOn(DiningSessionSlipService, 'closeSession').mockRejectedValueOnce(new Error('transient failure'))
    await expect(TapLeaveFinalizationService.finalize(tx.id, 'webhook')).rejects.toThrow('transient failure')
    expect(boom).toHaveBeenCalledTimes(1)
    const mid = await prisma.paymentTransaction.findUnique({ where: { id: tx.id } })
    expect((mid!.rawStatus as any)?.finalizedAt).toBeUndefined() // claim released, not stuck

    const retry = await TapLeaveFinalizationService.finalize(tx.id, 'sweeper')
    expect(retry.alreadyFinalized).toBe(false)
    const counts = await finalizationCounts(biz.id, fx.sale.id, tx.id, fx.slip.id)
    expect(counts.checkoutCompleted).toBe(1)
    expect(counts.tipChoices).toBe(1)
    expect(counts.staffTips).toBe(1)
  })
})

// ═══════════════════════════════════════════════════════════════════════════
describe('Stage 10c / R10-14 — addon payment-success double fulfilment', () => {
  const auth = { authorization: 'Bearer stage10c-cron' }
  const call = (txId: string) =>
    callRoute(addonWebhookHandler, { transactionId: txId, status: 'SUCCESS' }, auth)
  const makeAddonTx = (bizId: string, extra: Record<string, any> = {}) =>
    makeTxn(bizId, {
      status: 'SUCCESS',
      paidAt: new Date(),
      rawRequest: { type: 'addon', addon: 'site_builder_pro', ...extra } as any,
    })
  const raw = async (id: string) => (await prisma.paymentTransaction.findUnique({ where: { id } }))!.rawRequest as any

  it('two concurrent SUCCESS handlers (both pass the stale read): exactly one fulfilment', async () => {
    const biz = await makeBusiness()
    const tx = await makeAddonTx(biz.id)
    const upgrade = jest.spyOn(siteBuilder, 'upgradeToPro').mockResolvedValue(undefined as any)
    const rv = rendezvousAfter(prisma.paymentTransaction, 'findUnique', (a) => a[0]?.where?.id === tx.id && !!a[0]?.include, 2)
    let states: Array<{ status?: number; json?: any }>
    try {
      states = await Promise.all([call(tx.id), call(tx.id)])
    } finally { rv.restore() }
    expect(upgrade).toHaveBeenCalledTimes(1)
    expect(upgrade).toHaveBeenCalledWith(biz.id)
    const messages = states.map((s) => s.json?.message ?? s.json?.error)
    expect(messages.filter((m) => /activated successfully/i.test(m))).toHaveLength(1)
    // the loser is either told it is already activated (200) or to retry (409) — never a second fulfilment
    for (const s of states) expect([200, 409]).toContain(s.status)
    const after = await raw(tx.id)
    expect(after.activated).toBe(true)
    expect(after.fulfillmentClaim).toBeUndefined()
    expect(await txStatus(tx.id)).toBe('SUCCESS')
  })

  it('a handler arriving while fulfilment is in flight is told to retry and does not fulfil', async () => {
    const biz = await makeBusiness()
    const tx = await makeAddonTx(biz.id)
    const entered = defer()
    const proceed = defer()
    const upgrade = jest.spyOn(siteBuilder, 'upgradeToPro').mockImplementation((async () => {
      entered.resolve()
      await proceed.promise
    }) as any)
    const first = call(tx.id)
    await entered.promise // winner is inside the fulfilment switch, claim held
    const second = await call(tx.id)
    expect(second.status).toBe(409)
    expect(second.json.code).toBe('FULFILLMENT_IN_PROGRESS')
    expect(upgrade).toHaveBeenCalledTimes(1)
    proceed.resolve()
    const firstState = await first
    expect(firstState.status).toBe(200)
    expect(upgrade).toHaveBeenCalledTimes(1)
    expect((await raw(tx.id)).activated).toBe(true)
  })

  it('multiple sequential SUCCESS replays fulfil once; transaction stays SUCCESS', async () => {
    const biz = await makeBusiness()
    const tx = await makeAddonTx(biz.id)
    const upgrade = jest.spyOn(siteBuilder, 'upgradeToPro').mockResolvedValue(undefined as any)
    const a = await call(tx.id)
    const b = await call(tx.id)
    const c = await call(tx.id)
    expect(a.json.message).toMatch(/activated successfully/i)
    expect(b.json.message).toMatch(/already activated/i)
    expect(c.json.message).toMatch(/already activated/i)
    expect(upgrade).toHaveBeenCalledTimes(1)
    expect(await txStatus(tx.id)).toBe('SUCCESS')
  })

  it('legacy credit purchases (additive, non-idempotent service) are granted once under concurrency', async () => {
    const biz = await makeBusiness()
    const tx = await makeAddonTx(biz.id, { addon: 'ai_credits', credits: 100 })
    const grant = jest.spyOn(aiCredit, 'purchaseExtraCredits').mockResolvedValue(undefined as any)
    const rv = rendezvousAfter(prisma.paymentTransaction, 'findUnique', (a) => a[0]?.where?.id === tx.id && !!a[0]?.include, 2)
    try {
      await Promise.all([call(tx.id), call(tx.id)])
    } finally { rv.restore() }
    expect(grant).toHaveBeenCalledTimes(1)
    expect(grant).toHaveBeenCalledWith(biz.id, 100)
  })

  it('a refund committing mid-fulfilment is not overwritten back to SUCCESS', async () => {
    const biz = await makeBusiness()
    const tx = await makeAddonTx(biz.id)
    const entered = defer()
    const proceed = defer()
    jest.spyOn(siteBuilder, 'upgradeToPro').mockImplementation((async () => {
      entered.resolve()
      await proceed.promise
    }) as any)
    const run = call(tx.id)
    await entered.promise
    await prisma.paymentTransaction.update({ where: { id: tx.id }, data: { status: 'REFUNDED' } })
    proceed.resolve()
    const state = await run
    expect(state.status).toBe(200)
    expect(await txStatus(tx.id)).toBe('REFUNDED') // the old blind update wrote SUCCESS back
  })

  it('a different legitimate addon purchase is still fulfilled independently', async () => {
    const biz = await makeBusiness()
    const txA = await makeAddonTx(biz.id)
    const txB = await makeAddonTx(biz.id)
    const upgrade = jest.spyOn(siteBuilder, 'upgradeToPro').mockResolvedValue(undefined as any)
    await call(txA.id)
    await call(txB.id)
    expect(upgrade).toHaveBeenCalledTimes(2)
    expect((await raw(txA.id)).activated).toBe(true)
    expect((await raw(txB.id)).activated).toBe(true)
  })

  it('failed fulfilment surfaces as 500, releases the claim, and does not block the retry', async () => {
    const biz = await makeBusiness()
    const tx = await makeAddonTx(biz.id)
    const upgrade = jest.spyOn(siteBuilder, 'upgradeToPro')
      .mockRejectedValueOnce(new Error('downstream outage'))
      .mockResolvedValue(undefined as any)
    const failed = await call(tx.id)
    expect(failed.status).toBe(500) // genuine errors are not swallowed
    const mid = await raw(tx.id)
    expect(mid.activated).toBeUndefined()
    expect(mid.fulfillmentClaim).toBeUndefined()
    expect(mid.fulfillmentClaimedAt).toBeUndefined()

    const retry = await call(tx.id)
    expect(retry.status).toBe(200)
    expect(retry.json.message).toMatch(/activated successfully/i)
    expect(upgrade).toHaveBeenCalledTimes(2) // one failed attempt + one successful fulfilment
    expect((await raw(tx.id)).activated).toBe(true)
  })

  it('a crashed handler’s unreleased claim expires after the lease; a fresh claim still blocks', async () => {
    const biz = await makeBusiness()
    const upgrade = jest.spyOn(siteBuilder, 'upgradeToPro').mockResolvedValue(undefined as any)

    const fresh = await makeAddonTx(biz.id, {
      fulfillmentClaim: 'crashed-token',
      fulfillmentClaimedAt: new Date(Date.now() - 60 * 1000).toISOString(),
    })
    const blocked = await call(fresh.id)
    expect(blocked.status).toBe(409)
    expect(upgrade).not.toHaveBeenCalled()

    const stale = await makeAddonTx(biz.id, {
      fulfillmentClaim: 'crashed-token',
      fulfillmentClaimedAt: new Date(Date.now() - 11 * 60 * 1000).toISOString(),
    })
    const reclaimed = await call(stale.id)
    expect(reclaimed.status).toBe(200)
    expect(upgrade).toHaveBeenCalledTimes(1)
    expect((await raw(stale.id)).activated).toBe(true)
  })

  it('non-addon and non-SUCCESS transactions are never claimed or fulfilled', async () => {
    const biz = await makeBusiness()
    const upgrade = jest.spyOn(siteBuilder, 'upgradeToPro').mockResolvedValue(undefined as any)
    const notAddon = await makeTxn(biz.id, { status: 'SUCCESS', rawRequest: { type: 'other' } as any })
    const pending = await makeAddonTx(biz.id)
    await prisma.paymentTransaction.update({ where: { id: pending.id }, data: { status: 'PENDING' } })
    expect((await call(notAddon.id)).status).toBe(200)
    expect((await call(pending.id)).status).toBe(200)
    expect(upgrade).not.toHaveBeenCalled()
    expect((await raw(notAddon.id)).fulfillmentClaim).toBeUndefined()
    expect((await raw(pending.id)).fulfillmentClaim).toBeUndefined()
  })
})
