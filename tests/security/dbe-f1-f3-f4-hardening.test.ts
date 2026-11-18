/**
 * DBE SECURITY HARDENING — F1 / F3 / F4 regression tests
 *
 * F1: public/order/draft must never return raw driver/Prisma error messages
 *     (they can embed customer PII and schema internals) to anonymous callers.
 * F3: seats/lock must require a legitimate venue capability — an unused QR
 *     order token bound to the seat's business, or a staff session — instead
 *     of accepting any caller-supplied seatId+tempId (seat-squatting DoS).
 * F4: QR token consumption must be atomic with order creation (inside the
 *     serializable transaction), and a replayed/duplicate submit must resolve
 *     to the already-created order instead of minting a second sale.
 */

// ─── Shared mocks ────────────────────────────────────────────────────────────
const mockPrisma: any = {
  orderToken: { updateMany: jest.fn(), findUnique: jest.fn(), update: jest.fn() },
  sale: { findUnique: jest.fn(), findFirst: jest.fn(), update: jest.fn(), count: jest.fn() },
  saleItem: { updateMany: jest.fn() },
  seat: { findUnique: jest.fn() },
  seatSession: { findFirst: jest.fn(), updateMany: jest.fn(), create: jest.fn(), update: jest.fn() },
  business: { findUnique: jest.fn() },
  customer: { findUnique: jest.fn(), upsert: jest.fn(), create: jest.fn(), update: jest.fn() },
  verificationToken: { findFirst: jest.fn(), deleteMany: jest.fn(), create: jest.fn(), update: jest.fn() },
  paymentTransaction: { create: jest.fn(), update: jest.fn() },
  idempotencyKey: { update: jest.fn(), updateMany: jest.fn() },
  waiterCall: { findMany: jest.fn() },
  menuItem: { findFirst: jest.fn() },
  $transaction: jest.fn(async (cb: any) => cb(mockPrisma)),
}

jest.mock('@/lib/prisma', () => ({ prisma: mockPrisma }))
jest.mock('@/lib/middleware/withRateLimit', () => ({ withRateLimit: (h: any) => h }))
jest.mock('@/lib/middleware/csrf', () => ({ withCsrf: (h: any) => h }))
jest.mock('next-auth/next', () => ({
  __esModule: true,
  default: jest.fn(() => () => {}),
  getServerSession: jest.fn(),
}))
jest.mock('@/lib/logger', () => ({ logger: { warn: jest.fn(), error: jest.fn(), info: jest.fn(), child: () => ({ warn: jest.fn(), error: jest.fn(), info: jest.fn() }) } }))
jest.mock('@/lib/die/business-as-plugin/delivery/delivery.shadow', () => ({ ingestDeliveryShadowEvent: jest.fn().mockResolvedValue({}) }))
jest.mock('@/lib/services/kitchen-dispatch.service', () => ({ KitchenDispatchService: { dispatchToKitchen: jest.fn().mockResolvedValue({}) } }))
jest.mock('@/lib/services/idempotency.service', () => ({
  IdempotencyService: {
    checkAndLock: jest.fn().mockResolvedValue({ isNew: true, rowId: 'idk-1' }),
    storeResponse: jest.fn(),
    release: jest.fn().mockResolvedValue(1),
    find: jest.fn(),
    payloadsMatch: jest.fn(() => true),
  },
}))
jest.mock('@/lib/services/irembopay.service', () => ({ IremboPayService: { createInvoice: jest.fn() } }))
jest.mock('@/lib/utils/phone', () => ({ normalizePhone: (p: string) => p }))
jest.mock('@/lib/services/qr-token.service', () => ({
  validateAccessToken: jest.fn(),
  validateQRSignature: jest.fn(),
  generateAccessToken: jest.fn(),
  verifyOrderSessionToken: jest.fn(),
  verifyQRSessionForBusiness: jest.fn(),
  markTokenUsed: jest.fn(),
}))
jest.mock('@/lib/api/public-order-auth', () => ({
  requireOrderAccess: jest.fn(),
  extractOrderAccessToken: jest.fn(),
}))
jest.mock('@/lib/api/table-session-auth', () => ({ getStaffBusinessId: jest.fn() }))
jest.mock('@/lib/services/qr-order.service', () => ({
  calculateOrderPricing: jest.fn(),
  createDraftOrder: jest.fn(),
  checkSlotCapacity: jest.fn(),
  getAvailableSlots: jest.fn(),
}))
jest.mock('jsonwebtoken', () => ({ __esModule: true, default: { decode: jest.fn(() => ({ jti: 'jti-dup' })) }, decode: jest.fn(() => ({ jti: 'jti-dup' })) }))

import draftHandler from '@/pages/api/public/order/draft'
import lockHandler from '@/pages/api/seats/lock'
import { validateAccessToken } from '@/lib/services/qr-token.service'
import { extractOrderAccessToken } from '@/lib/api/public-order-auth'
import { getStaffBusinessId } from '@/lib/api/table-session-auth'
import { calculateOrderPricing, createDraftOrder } from '@/lib/services/qr-order.service'
import { IdempotencyService } from '@/lib/services/idempotency.service'

const res = () => {
  const r: any = {}
  r.status = jest.fn((c: number) => { r.statusCode = c; return r })
  r.json = jest.fn((b: any) => { r.body = b; return r })
  r.setHeader = jest.fn(() => r)
  r.end = jest.fn(() => r)
  r.on = jest.fn((ev: string, cb: any) => { if (ev === 'finish') r._finish = cb; return r })
  return r
}
const req = (body: any, headers: any = {}) => ({ method: 'POST', body, headers, query: {}, cookies: {}, socket: {} }) as any

const CUID = 'clxxxxxxxxxxxxxxxxxxxxxxxx'
const VALID_DRAFT = {
  accessToken: 'tok-1234567890',
  items: [{ menuItemId: CUID, quantity: 1 }],
  mode: 'invenue',
  paymentMethod: 'CASH',
}

const BUSINESS = {
  id: 'biz-1', name: 'Test Biz', enableQRInVenue: true, enableQRRemote: false,
  requireDepositRemote: false, defaultDepositPercent: 0, maxRemoteOrdersPerSlot: 10,
  slotDurationMinutes: 15, taxMode: 'NONE', taxRate: 0, currency: 'RWF', timezone: 'Africa/Kigali',
  businessProfile: { experienceConfig: null },
}
const CLAIMS = { jti: 'jti-1', branchId: 'biz-1', source: 'QR_IN_VENUE', tableId: undefined, iat: 0, exp: 0 }
const PRICING = { subtotalCents: 1000, vatCents: 0, totalCents: 1000, depositCents: 0, remainingCents: 1000, platformFeeCents: 0, taxMode: 'NONE', taxRate: 0 }

beforeEach(() => {
  jest.clearAllMocks()
  mockPrisma.$transaction.mockImplementation(async (cb: any) => cb(mockPrisma))
  ;(validateAccessToken as jest.Mock).mockResolvedValue(CLAIMS)
  mockPrisma.business.findUnique.mockResolvedValue(BUSINESS)
  ;(calculateOrderPricing as jest.Mock).mockResolvedValue(PRICING)
  ;(createDraftOrder as jest.Mock).mockResolvedValue({ saleId: 'sale-1', orderNumber: 'ORD-1' })
  mockPrisma.orderToken.updateMany.mockResolvedValue({ count: 1 })
  mockPrisma.paymentTransaction.create.mockResolvedValue({ id: 'pt-1' })
  mockPrisma.sale.update.mockResolvedValue({})
  mockPrisma.idempotencyKey.update.mockResolvedValue({})
  mockPrisma.idempotencyKey.updateMany.mockResolvedValue({ count: 1 })
  mockPrisma.orderToken.findUnique.mockResolvedValue({ branchId: 'biz-1' })
})

// ─── F1: error sanitization ──────────────────────────────────────────────────
describe('F1 — draft error responses are generic', () => {
  it('does not leak raw error messages containing driver details/PII', async () => {
    ;(createDraftOrder as jest.Mock).mockRejectedValue(
      new Error('Menu item cm123 not found for customer +250788123456 at confidential-address')
    )
    const r = res()
    await draftHandler(req(VALID_DRAFT), r)
    expect(r.statusCode).toBe(400)
    expect(r.body.error).toBe('Some requested items are no longer available')
    expect(JSON.stringify(r.body)).not.toContain('+250788123456')
    expect(JSON.stringify(r.body)).not.toContain('cm123')
    expect(JSON.stringify(r.body)).not.toContain('confidential-address')
  })

  it('returns a generic 401 for token failures without the raw message', async () => {
    ;(validateAccessToken as jest.Mock).mockRejectedValue(new Error('Token expired'))
    const r = res()
    await draftHandler(req(VALID_DRAFT), r)
    expect(r.statusCode).toBe(401)
    expect(r.body).toEqual({ error: 'Invalid or expired order token' })
  })

  it('returns generic 401 for cross-business (branch mismatch) tokens', async () => {
    ;(validateAccessToken as jest.Mock).mockRejectedValue(new Error('Branch mismatch'))
    const r = res()
    await draftHandler(req(VALID_DRAFT), r)
    expect(r.statusCode).toBe(401)
    expect(r.body.error).toBe('Invalid or expired order token')
  })

  it('returns 400 for schema validation failures instead of 500', async () => {
    const r = res()
    await draftHandler(req({ ...VALID_DRAFT, items: [] }), r)
    expect(r.statusCode).toBe(400)
    expect(r.body.error).toBe('Invalid request')
  })

  it('returns generic 401 for invalid JWT signatures (lowercase token message)', async () => {
    ;(validateAccessToken as jest.Mock).mockRejectedValue(new Error('Invalid token signature'))
    const r = res()
    await draftHandler(req(VALID_DRAFT), r)
    expect(r.statusCode).toBe(401)
    expect(r.body.error).toBe('Invalid or expired order token')
    expect(JSON.stringify(r.body)).not.toContain('signature')
  })

  it('does not misclassify Prisma/schema errors mentioning token fields as 401', async () => {
    ;(createDraftOrder as jest.Mock).mockRejectedValue(
      new Error('Invalid `prisma.seatSession.findUnique()` invocation: sessionToken column does not exist')
    )
    const r = res()
    await draftHandler(req(VALID_DRAFT), r)
    expect(r.statusCode).toBe(500)
    expect(r.body.error).toBe('Internal server error')
    expect(JSON.stringify(r.body)).not.toContain('sessionToken')
  })
})

// ─── F4: atomic token consumption + duplicate resolution ─────────────────────
describe('F4 — token consumption is atomic with order creation', () => {
  it('consumes the token inside the transaction before creating the sale', async () => {
    const r = res()
    await draftHandler(req(VALID_DRAFT), r)
    expect(r.statusCode).toBe(201)
    expect(mockPrisma.orderToken.updateMany).toHaveBeenCalledWith({
      where: { jti: 'jti-1', used: false },
      data: expect.objectContaining({ used: true }),
    })
    // Token consumption is invoked before the sale is created.
    expect(mockPrisma.orderToken.updateMany.mock.invocationCallOrder[0])
      .toBeLessThan((createDraftOrder as jest.Mock).mock.invocationCallOrder[0])
    // No post-commit markTokenUsed — consumption is transactional now.
    const { markTokenUsed } = jest.requireMock('@/lib/services/qr-token.service')
    expect(markTokenUsed).not.toHaveBeenCalled()
  })

  it('returns 409 DUPLICATE_ORDER with the existing order when the token was already consumed', async () => {
    mockPrisma.orderToken.updateMany.mockResolvedValue({ count: 0 })
    mockPrisma.sale.findFirst.mockResolvedValue({ id: 'sale-existing', orderNumber: 'ORD-EXISTING' })
    const r = res()
    await draftHandler(req(VALID_DRAFT), r)
    expect(r.statusCode).toBe(409)
    expect(r.body.code).toBe('DUPLICATE_ORDER')
    expect(r.body.orderId).toBe('sale-existing')
    expect(r.body.orderNumber).toBe('ORD-EXISTING')
    // The sale must not have been created on the replayed request.
    expect(createDraftOrder).not.toHaveBeenCalled()
  })

  it('resolves duplicates even when validateAccessToken rejects a replayed token', async () => {
    ;(validateAccessToken as jest.Mock).mockRejectedValue(new Error('Token already used'))
    mockPrisma.sale.findFirst.mockResolvedValue({ id: 'sale-existing', orderNumber: 'ORD-EXISTING' })
    const r = res()
    await draftHandler(req(VALID_DRAFT), r)
    expect(r.statusCode).toBe(409)
    expect(r.body.code).toBe('DUPLICATE_ORDER')
  })

  it('returns generic 401 when a consumed token has no bound order', async () => {
    ;(validateAccessToken as jest.Mock).mockRejectedValue(new Error('Token already used'))
    mockPrisma.sale.findFirst.mockResolvedValue(null)
    const r = res()
    await draftHandler(req(VALID_DRAFT), r)
    expect(r.statusCode).toBe(401)
    expect(r.body.error).toBe('Invalid or expired order token')
  })

  it('resolves DUPLICATE_ORDER when the serialization retry loses the token race', async () => {
    // First attempt fails with a serialization error; the retry finds the
    // token already consumed by a concurrent request. Must NOT be mislabeled
    // "slot filled" — it must resolve to the existing order.
    mockPrisma.$transaction
      .mockImplementationOnce(async () => { throw new Error('could not serialize access due to concurrent update') })
      .mockImplementation(async (cb: any) => cb(mockPrisma))
    mockPrisma.orderToken.updateMany.mockResolvedValue({ count: 0 })
    mockPrisma.sale.findFirst.mockResolvedValue({ id: 'sale-existing', orderNumber: 'ORD-EXISTING' })
    const r = res()
    await draftHandler(req(VALID_DRAFT), r)
    expect(r.statusCode).toBe(409)
    expect(r.body.code).toBe('DUPLICATE_ORDER')
    expect(r.body.orderId).toBe('sale-existing')
    expect(createDraftOrder).not.toHaveBeenCalled()
  })

  it('releases the idempotency lock when the request fails', async () => {
    ;(createDraftOrder as jest.Mock).mockRejectedValue(new Error('Menu item not found'))
    const r = res()
    await draftHandler(req({ ...VALID_DRAFT, idempotencyKey: 'biz-1:/api/public/order/draft:payload-hash' }), r)
    expect(r.statusCode).toBe(400)
    expect(typeof r._finish).toBe('function')
    r._finish()
    expect(IdempotencyService.release).toHaveBeenCalledWith('biz-1:/api/public/order/draft:payload-hash', 'biz-1', '/api/public/order/draft', { rowId: 'idk-1' })
  })

  it('does not release the idempotency lock on success', async () => {
    const r = res()
    await draftHandler(req({ ...VALID_DRAFT, idempotencyKey: 'biz-1:/api/public/order/draft:payload-hash' }), r)
    expect(r.statusCode).toBe(201)
    r._finish()
    expect(IdempotencyService.release).not.toHaveBeenCalled()
    expect(IdempotencyService.storeResponse).toHaveBeenCalledWith('biz-1:/api/public/order/draft:payload-hash', 201, expect.anything(), { businessId: 'biz-1', endpoint: '/api/public/order/draft' })
  })

  it('returns DUPLICATE_ORDER for a fresh in-flight lock (live concurrent request)', async () => {
    // A lock created moments ago may belong to a request still running — it
    // must NOT be released or bypassed.
    ;(IdempotencyService.checkAndLock as jest.Mock).mockResolvedValueOnce({
      isNew: false, inFlight: true, saleId: null, createdAt: new Date(),
      existingResponse: { statusCode: 409, body: { error: 'Request is being processed' } },
    })
    const r = res()
    await draftHandler(req({ ...VALID_DRAFT, idempotencyKey: 'k-live' }), r)
    expect(r.statusCode).toBe(409)
    expect(r.body.error).toBe('Request is being processed')
    expect(IdempotencyService.release).not.toHaveBeenCalled()
    expect(createDraftOrder).not.toHaveBeenCalled()
  })

  it('recovers a committed order via saleId when the response was never stored (post-commit crash)', async () => {
    // Simulates: order committed (transaction stamped saleId on the key row),
    // process died before storeResponse. Retry — even with a fresh guest
    // token/jti — must resolve the existing order, business-scoped.
    ;(IdempotencyService.checkAndLock as jest.Mock).mockResolvedValueOnce({
      isNew: false, inFlight: true, saleId: 'sale-crash', createdAt: new Date(),
      existingResponse: { statusCode: 409, body: { error: 'Request is being processed' } },
    })
    mockPrisma.sale.findFirst.mockResolvedValue({ id: 'sale-crash', orderNumber: 'ORD-CRASH' })
    const r = res()
    await draftHandler(req({ ...VALID_DRAFT, idempotencyKey: 'k-stale' }), r)
    expect(r.statusCode).toBe(409)
    expect(r.body.code).toBe('DUPLICATE_ORDER')
    expect(r.body.orderId).toBe('sale-crash')
    expect(r.body.orderNumber).toBe('ORD-CRASH')
    // Recovery lookup is bound to the idempotency row's saleId AND business.
    expect(mockPrisma.sale.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'sale-crash', businessId: 'biz-1' },
    }))
    expect(createDraftOrder).not.toHaveBeenCalled()
  })

  it('does not return a saleId-bound order belonging to another business', async () => {
    ;(IdempotencyService.checkAndLock as jest.Mock).mockResolvedValueOnce({
      isNew: false, inFlight: true, saleId: 'sale-foreign', createdAt: new Date(),
      existingResponse: { statusCode: 409, body: { error: 'Request is being processed' } },
    })
    // Business-scoped lookup finds nothing for biz-1 → falls through.
    mockPrisma.sale.findFirst.mockResolvedValue(null)
    const r = res()
    await draftHandler(req({ ...VALID_DRAFT, idempotencyKey: 'k-foreign' }), r)
    // Fresh lock → still 409, never the foreign order.
    expect(r.statusCode).toBe(409)
    expect(r.body.code).not.toBe('DUPLICATE_ORDER')
    expect(createDraftOrder).not.toHaveBeenCalled()
  })

  it('releases a stale in-flight lock and proceeds when no order was committed', async () => {
    // Crash/rollback BEFORE commit: token still unused, no saleId stamped.
    // After the staleness window the legitimate retry must not be blocked.
    const stale = new Date(Date.now() - 3 * 60 * 1000)
    ;(IdempotencyService.checkAndLock as jest.Mock)
      .mockResolvedValueOnce({
        isNew: false, inFlight: true, saleId: null, createdAt: stale,
        existingResponse: { statusCode: 409, body: { error: 'Request is being processed' } },
      })
      .mockResolvedValueOnce({ isNew: true, rowId: 'idk-2' })
    const r = res()
    await draftHandler(req({ ...VALID_DRAFT, idempotencyKey: 'k-stale2' }), r)
    expect(r.statusCode).toBe(201)
    expect(IdempotencyService.release).toHaveBeenCalledWith('k-stale2', 'biz-1', '/api/public/order/draft', { olderThan: expect.any(Date) })
    // Exactly one re-acquisition after a successful (count 1) stale release.
    expect(IdempotencyService.checkAndLock).toHaveBeenCalledTimes(2)
    expect(mockPrisma.orderToken.updateMany).toHaveBeenCalled()
    expect(createDraftOrder).toHaveBeenCalled()
  })

  it('returns the stored response when stale-lock re-acquisition finds a completed request', async () => {
    const stale = new Date(Date.now() - 3 * 60 * 1000)
    ;(IdempotencyService.checkAndLock as jest.Mock)
      .mockResolvedValueOnce({
        isNew: false, inFlight: true, saleId: null, createdAt: stale,
        existingResponse: { statusCode: 409, body: { error: 'Request is being processed' } },
      })
      .mockResolvedValueOnce({
        isNew: false,
        existingResponse: { statusCode: 201, body: { orderId: 'sale-done', orderNumber: 'ORD-DONE' } },
      })
    const r = res()
    await draftHandler(req({ ...VALID_DRAFT, idempotencyKey: 'k-race' }), r)
    expect(r.statusCode).toBe(201)
    expect(r.body.orderId).toBe('sale-done')
    expect(createDraftOrder).not.toHaveBeenCalled()
  })

  it('stamps saleId on THIS request\'s idempotency row inside the order transaction', async () => {
    const r = res()
    await draftHandler(req({ ...VALID_DRAFT, idempotencyKey: 'k-stamp' }), r)
    expect(r.statusCode).toBe(201)
    expect(mockPrisma.idempotencyKey.updateMany).toHaveBeenCalledWith({
      where: { id: 'idk-1', key: 'k-stamp', businessId: 'biz-1', endpoint: '/api/public/order/draft', saleId: null },
      data: { saleId: 'sale-1' },
    })
  })

  it('rolls back when the idempotency row was already stamped by a racing request', async () => {
    // A stale-lock racer recreated the row and committed first — this request
    // must not stamp a second sale onto it.
    mockPrisma.idempotencyKey.updateMany.mockResolvedValue({ count: 0 })
    const r = res()
    await draftHandler(req({ ...VALID_DRAFT, idempotencyKey: 'k-conflict' }), r)
    expect(r.statusCode).toBe(409)
    expect(r.body).toEqual({ error: 'Request is being processed', code: 'IDEMPOTENCY_CONFLICT' })
    // Rollback happened before any payment/seat work for this request.
    expect(mockPrisma.paymentTransaction.create).not.toHaveBeenCalled()
  })

  it('zero-row stale release: re-reads the row and recovers the stamped order without re-locking', async () => {
    // Stale lock read (saleId still null) but a concurrent transaction stamped
    // and committed before our conditional delete ran -> delete affects 0 rows.
    const stale = new Date(Date.now() - 3 * 60 * 1000)
    ;(IdempotencyService.checkAndLock as jest.Mock).mockResolvedValueOnce({
      isNew: false, inFlight: true, saleId: null, createdAt: stale,
      existingResponse: { statusCode: 409, body: { error: 'Request is being processed' } },
    })
    ;(IdempotencyService.release as jest.Mock).mockResolvedValueOnce(0)
    ;(IdempotencyService.find as jest.Mock).mockResolvedValueOnce({ saleId: 'sale-winner', responseBody: null, statusCode: null })
    mockPrisma.sale.findFirst.mockResolvedValue({ id: 'sale-winner', orderNumber: 'ORD-WINNER' })
    const r = res()
    await draftHandler(req({ ...VALID_DRAFT, idempotencyKey: 'k-zero' }), r)
    expect(r.statusCode).toBe(409)
    expect(r.body).toEqual({ error: 'This order was already submitted', code: 'DUPLICATE_ORDER', orderId: 'sale-winner', orderNumber: 'ORD-WINNER' })
    expect(mockPrisma.sale.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'sale-winner', businessId: 'biz-1' } }))
    // No replacement lock, no second order.
    expect(IdempotencyService.checkAndLock).toHaveBeenCalledTimes(1)
    expect(createDraftOrder).not.toHaveBeenCalled()
    expect(mockPrisma.orderToken.updateMany).not.toHaveBeenCalled()
  })

  it('zero-row stale release with a stored response: replays it, still no re-lock', async () => {
    const stale = new Date(Date.now() - 3 * 60 * 1000)
    ;(IdempotencyService.checkAndLock as jest.Mock).mockResolvedValueOnce({
      isNew: false, inFlight: true, saleId: null, createdAt: stale,
      existingResponse: { statusCode: 409, body: { error: 'Request is being processed' } },
    })
    ;(IdempotencyService.release as jest.Mock).mockResolvedValueOnce(0)
    ;(IdempotencyService.find as jest.Mock).mockResolvedValueOnce({ saleId: null, statusCode: 201, responseBody: { orderId: 'sale-done' } })
    const r = res()
    await draftHandler(req({ ...VALID_DRAFT, idempotencyKey: 'k-zero2' }), r)
    expect(r.statusCode).toBe(201)
    expect(r.body).toEqual({ orderId: 'sale-done' })
    expect(IdempotencyService.checkAndLock).toHaveBeenCalledTimes(1)
    expect(createDraftOrder).not.toHaveBeenCalled()
  })

  it('zero-row stale release where the row vanished: fails closed with 409, no re-lock', async () => {
    const stale = new Date(Date.now() - 3 * 60 * 1000)
    ;(IdempotencyService.checkAndLock as jest.Mock).mockResolvedValueOnce({
      isNew: false, inFlight: true, saleId: null, createdAt: stale,
      existingResponse: { statusCode: 409, body: { error: 'Request is being processed' } },
    })
    ;(IdempotencyService.release as jest.Mock).mockResolvedValueOnce(0)
    ;(IdempotencyService.find as jest.Mock).mockResolvedValueOnce(null)
    const r = res()
    await draftHandler(req({ ...VALID_DRAFT, idempotencyKey: 'k-zero3' }), r)
    expect(r.statusCode).toBe(409)
    expect(r.body.error).toBe('Request is being processed')
    expect(IdempotencyService.checkAndLock).toHaveBeenCalledTimes(1)
    expect(createDraftOrder).not.toHaveBeenCalled()
  })

  it('a non-stale in-flight lock is never passed to release()', async () => {
    ;(IdempotencyService.checkAndLock as jest.Mock).mockResolvedValueOnce({
      isNew: false, inFlight: true, saleId: null, createdAt: new Date(Date.now() - 30 * 1000),
      existingResponse: { statusCode: 409, body: { error: 'Request is being processed' } },
    })
    const r = res()
    await draftHandler(req({ ...VALID_DRAFT, idempotencyKey: 'k-fresh' }), r)
    expect(r.statusCode).toBe(409)
    expect(IdempotencyService.release).not.toHaveBeenCalled()
  })

  it('stale re-lock finding a racer-stamped in-flight row recovers via DUPLICATE_ORDER', async () => {
    // After a successful stale release, the re-acquired "row" may belong to a
    // racer that already stamped its sale — recover it, don't 409 blindly.
    const stale = new Date(Date.now() - 3 * 60 * 1000)
    ;(IdempotencyService.checkAndLock as jest.Mock)
      .mockResolvedValueOnce({
        isNew: false, inFlight: true, saleId: null, createdAt: stale,
        existingResponse: { statusCode: 409, body: { error: 'Request is being processed' } },
      })
      .mockResolvedValueOnce({
        isNew: false, inFlight: true, saleId: 'sale-racer', rowId: 'idk-9',
        existingResponse: { statusCode: 409, body: { error: 'Concurrent request detected' } },
      })
    mockPrisma.sale.findFirst.mockResolvedValue({ id: 'sale-racer', orderNumber: 'ORD-RACER' })
    const r = res()
    await draftHandler(req({ ...VALID_DRAFT, idempotencyKey: 'k-racer-stamp' }), r)
    expect(r.statusCode).toBe(409)
    expect(r.body).toEqual({ error: 'This order was already submitted', code: 'DUPLICATE_ORDER', orderId: 'sale-racer', orderNumber: 'ORD-RACER' })
    expect(mockPrisma.sale.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'sale-racer', businessId: 'biz-1' } }))
    expect(createDraftOrder).not.toHaveBeenCalled()
  })

  it('stale re-lock finding a racer-stamped row with no local sale fails closed', async () => {
    const stale = new Date(Date.now() - 3 * 60 * 1000)
    ;(IdempotencyService.checkAndLock as jest.Mock)
      .mockResolvedValueOnce({
        isNew: false, inFlight: true, saleId: null, createdAt: stale,
        existingResponse: { statusCode: 409, body: { error: 'Request is being processed' } },
      })
      .mockResolvedValueOnce({
        isNew: false, inFlight: true, saleId: 'sale-elsewhere',
        existingResponse: { statusCode: 409, body: { error: 'Concurrent request detected' } },
      })
    mockPrisma.sale.findFirst.mockResolvedValue(null)
    const r = res()
    await draftHandler(req({ ...VALID_DRAFT, idempotencyKey: 'k-racer-miss' }), r)
    expect(r.statusCode).toBe(409)
    expect(r.body.code).not.toBe('DUPLICATE_ORDER')
    expect(createDraftOrder).not.toHaveBeenCalled()
  })

  it('zero-row release re-read with a mismatched payload conflicts instead of replaying or recovering', async () => {
    const stale = new Date(Date.now() - 3 * 60 * 1000)
    ;(IdempotencyService.checkAndLock as jest.Mock).mockResolvedValueOnce({
      isNew: false, inFlight: true, saleId: null, createdAt: stale,
      existingResponse: { statusCode: 409, body: { error: 'Request is being processed' } },
    })
    ;(IdempotencyService.release as jest.Mock).mockResolvedValueOnce(0)
    ;(IdempotencyService.find as jest.Mock).mockResolvedValueOnce({
      saleId: 'sale-other', statusCode: null, responseBody: null, requestBody: { items: [{ menuItemId: 'different', quantity: 9 }] },
    })
    ;(IdempotencyService.payloadsMatch as jest.Mock).mockReturnValueOnce(false)
    const r = res()
    await draftHandler(req({ ...VALID_DRAFT, idempotencyKey: 'k-payload-mismatch' }), r)
    expect(r.statusCode).toBe(409)
    expect(r.body.error).toBe('Idempotency key was already used with a different request')
    expect(mockPrisma.sale.findFirst).not.toHaveBeenCalled()
    expect(createDraftOrder).not.toHaveBeenCalled()
  })

  it('zero-row release re-read with a mismatched payload does not replay a stored response', async () => {
    const stale = new Date(Date.now() - 3 * 60 * 1000)
    ;(IdempotencyService.checkAndLock as jest.Mock).mockResolvedValueOnce({
      isNew: false, inFlight: true, saleId: null, createdAt: stale,
      existingResponse: { statusCode: 409, body: { error: 'Request is being processed' } },
    })
    ;(IdempotencyService.release as jest.Mock).mockResolvedValueOnce(0)
    ;(IdempotencyService.find as jest.Mock).mockResolvedValueOnce({
      saleId: null, statusCode: 201, responseBody: { orderId: 'sale-foreign-payload' }, requestBody: { different: true },
    })
    ;(IdempotencyService.payloadsMatch as jest.Mock).mockReturnValueOnce(false)
    const r = res()
    await draftHandler(req({ ...VALID_DRAFT, idempotencyKey: 'k-payload-mismatch2' }), r)
    expect(r.statusCode).toBe(409)
    expect(r.body.error).toBe('Idempotency key was already used with a different request')
    expect(r.body.orderId).toBeUndefined()
  })
})

// ─── F3: seat lock requires a legitimate venue capability ─────────────────────
const SEAT = { id: 'seat-1', isActive: true, table: { businessId: 'biz-1' } }
const LOCK_BODY = { seatId: 'seat-1', tempId: 'tmp-1' }
const seatTxResult = {
  seatSession: { lockExpiresAt: new Date(), seat: { seatNumber: 1, seatLabel: 'Seat 1' } },
  sessionToken: 'sess-tok',
  extended: false,
}

describe('F3 — seat lock authorization', () => {
  beforeEach(() => {
    mockPrisma.seat.findUnique.mockResolvedValue(SEAT)
    mockPrisma.seatSession.findFirst.mockResolvedValue(null)
    mockPrisma.seatSession.updateMany.mockResolvedValue({ count: 0 })
    mockPrisma.seatSession.create.mockResolvedValue(seatTxResult.seatSession)
  })

  it('rejects anonymous callers with no capability', async () => {
    ;(extractOrderAccessToken as jest.Mock).mockReturnValue(null)
    ;(getStaffBusinessId as jest.Mock).mockResolvedValue(null)
    const r = res()
    await lockHandler(req(LOCK_BODY), r)
    expect(r.statusCode).toBe(401)
    expect(mockPrisma.seatSession.create).not.toHaveBeenCalled()
  })

  it('rejects a QR token bound to a different business', async () => {
    ;(extractOrderAccessToken as jest.Mock).mockReturnValue('tok')
    ;(validateAccessToken as jest.Mock).mockRejectedValue(new Error('Branch mismatch'))
    ;(getStaffBusinessId as jest.Mock).mockResolvedValue(null)
    const r = res()
    await lockHandler(req(LOCK_BODY), r)
    expect(r.statusCode).toBe(401)
    expect(validateAccessToken).toHaveBeenCalledWith('tok', 'biz-1')
    expect(mockPrisma.seatSession.create).not.toHaveBeenCalled()
  })

  it('rejects QR_REMOTE guest tokens — they do not prove venue presence', async () => {
    ;(extractOrderAccessToken as jest.Mock).mockReturnValue('tok')
    ;(validateAccessToken as jest.Mock).mockResolvedValue({ ...CLAIMS, source: 'QR_REMOTE' })
    ;(getStaffBusinessId as jest.Mock).mockResolvedValue(null)
    const r = res()
    await lockHandler(req(LOCK_BODY, { authorization: 'Bearer tok' }), r)
    expect(r.statusCode).toBe(401)
    expect(mockPrisma.seatSession.create).not.toHaveBeenCalled()
  })

  it('rejects tokens with missing/unknown source claims', async () => {
    ;(extractOrderAccessToken as jest.Mock).mockReturnValue('tok')
    ;(validateAccessToken as jest.Mock).mockResolvedValue({ ...CLAIMS, source: undefined })
    ;(getStaffBusinessId as jest.Mock).mockResolvedValue(null)
    const r = res()
    await lockHandler(req(LOCK_BODY, { authorization: 'Bearer tok' }), r)
    expect(r.statusCode).toBe(401)
    expect(mockPrisma.seatSession.create).not.toHaveBeenCalled()
  })

  it('allows a guest holding a valid unused QR token for the seat business', async () => {
    ;(extractOrderAccessToken as jest.Mock).mockReturnValue('tok')
    ;(validateAccessToken as jest.Mock).mockResolvedValue(CLAIMS)
    const r = res()
    await lockHandler(req(LOCK_BODY, { authorization: 'Bearer tok' }), r)
    expect(r.statusCode).toBe(200)
    expect(typeof r.body.sessionToken).toBe('string')
    expect(r.body.sessionToken.length).toBeGreaterThan(10)
    expect(mockPrisma.seatSession.create).toHaveBeenCalled()
  })

  it('allows staff of the owning business without a guest token', async () => {
    ;(extractOrderAccessToken as jest.Mock).mockReturnValue(null)
    ;(getStaffBusinessId as jest.Mock).mockResolvedValue('biz-1')
    const r = res()
    await lockHandler(req(LOCK_BODY), r)
    expect(r.statusCode).toBe(200)
  })

  it('rejects staff of a different business', async () => {
    ;(extractOrderAccessToken as jest.Mock).mockReturnValue(null)
    ;(getStaffBusinessId as jest.Mock).mockResolvedValue('biz-other')
    const r = res()
    await lockHandler(req(LOCK_BODY), r)
    expect(r.statusCode).toBe(401)
  })

  it('returns 404 for unknown or inactive seats before any auth work', async () => {
    mockPrisma.seat.findUnique.mockResolvedValue(null)
    const r = res()
    await lockHandler(req(LOCK_BODY), r)
    expect(r.statusCode).toBe(404)
    expect(validateAccessToken).not.toHaveBeenCalled()
  })
})
