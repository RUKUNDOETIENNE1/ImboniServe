/**
 * DBE F4-A — stale-lock recovery race: tests against the REAL IdempotencyService.
 *
 * Only `@/lib/prisma` is replaced. The in-memory `idempotencyKey` table below
 * evaluates the exact `where` clauses the service sends (and THROWS on any
 * condition it does not understand, so the service cannot silently send a
 * weaker predicate). It is a model of predicate semantics, NOT PostgreSQL:
 * the "stamp commits while the delete waits" race is modelled by running a
 * hook immediately before the delete predicate is evaluated, which is what
 * READ COMMITTED re-evaluation after a row-lock wait amounts to. Real
 * two-connection behaviour is verified separately (see test plan).
 */

type MockRow = {
  id: string; key: string; businessId: string; endpoint: string
  requestBody: any; responseBody: any; statusCode: number | null
  saleId: string | null; createdAt: Date; expiresAt: Date
}

const mockRows = new Map<string, MockRow>()
const mockHooks: { beforeDelete?: () => void | Promise<void> } = {}
const mockCounters = { creates: 0 }
const MOCK_KNOWN_WHERE = ['id', 'key', 'businessId', 'endpoint', 'saleId', 'responseBody', 'createdAt']

function mockMatches(row: MockRow, where: any): boolean {
  const { Prisma } = require('@prisma/client')
  for (const k of Object.keys(where)) {
    if (!MOCK_KNOWN_WHERE.includes(k)) throw new Error(`fake store: unsupported where condition "${k}"`)
  }
  if (where.id !== undefined && row.id !== where.id) return false
  if (where.key !== undefined && row.key !== where.key) return false
  if (where.businessId !== undefined && row.businessId !== where.businessId) return false
  if (where.endpoint !== undefined && row.endpoint !== where.endpoint) return false
  if ('saleId' in where) {
    if (where.saleId === null && row.saleId !== null) return false
    if (typeof where.saleId === 'string' && row.saleId !== where.saleId) return false
  }
  if (where.responseBody !== undefined) {
    if (where.responseBody?.equals !== Prisma.DbNull) throw new Error('fake store: unsupported responseBody filter')
    if (row.responseBody != null) return false
  }
  if (where.createdAt !== undefined) {
    if (!where.createdAt.lt) throw new Error('fake store: unsupported createdAt filter')
    if (!(row.createdAt.getTime() < new Date(where.createdAt.lt).getTime())) return false
  }
  return true
}

const mockPrisma: any = {
  idempotencyKey: {
    findUnique: jest.fn(async ({ where }: any) => {
      const r = mockRows.get(where.key)
      return r ? { ...r } : null
    }),
    create: jest.fn(async ({ data }: any) => {
      if (mockRows.has(data.key)) throw Object.assign(new Error('Unique constraint failed'), { code: 'P2002' })
      mockCounters.creates++
      const row: MockRow = {
        id: `idk-${mockCounters.creates}`, statusCode: null, responseBody: null, saleId: null,
        createdAt: new Date(), requestBody: null, ...data,
      }
      mockRows.set(row.key, row)
      return { ...row }
    }),
    update: jest.fn(async ({ where, data }: any) => {
      const r = mockRows.get(where.key)
      if (!r) throw Object.assign(new Error('Record not found'), { code: 'P2025' })
      Object.assign(r, data)
      return { ...r }
    }),
    updateMany: jest.fn(async ({ where, data }: any) => {
      let count = 0
      for (const r of mockRows.values()) if (mockMatches(r, where)) { Object.assign(r, data); count++ }
      return { count }
    }),
    deleteMany: jest.fn(async ({ where }: any) => {
      if (mockHooks.beforeDelete) { const h = mockHooks.beforeDelete; mockHooks.beforeDelete = undefined; await h() }
      let count = 0
      for (const [k, r] of [...mockRows.entries()]) if (mockMatches(r, where)) { mockRows.delete(k); count++ }
      return { count }
    }),
  },
  orderToken: { updateMany: jest.fn(), findUnique: jest.fn() },
  sale: { findFirst: jest.fn(), update: jest.fn() },
  business: { findUnique: jest.fn() },
  customer: { findUnique: jest.fn() },
  seatSession: { findUnique: jest.fn(), update: jest.fn() },
  paymentTransaction: { create: jest.fn(), update: jest.fn() },
  $transaction: jest.fn(async (cb: any) => cb(mockPrisma)),
}

jest.mock('@/lib/prisma', () => ({ prisma: mockPrisma }))
jest.mock('@/lib/middleware/withRateLimit', () => ({ withRateLimit: (h: any) => h }))
jest.mock('@/lib/logger', () => ({ logger: { warn: jest.fn(), error: jest.fn(), info: jest.fn() } }))
jest.mock('@/lib/services/irembopay.service', () => ({ IremboPayService: { createInvoice: jest.fn() } }))
jest.mock('@/lib/utils/phone', () => ({ normalizePhone: (p: string) => p }))
jest.mock('@/lib/services/qr-token.service', () => ({ validateAccessToken: jest.fn() }))
jest.mock('@/lib/services/qr-order.service', () => ({
  calculateOrderPricing: jest.fn(),
  createDraftOrder: jest.fn(),
  checkSlotCapacity: jest.fn(),
}))
jest.mock('jsonwebtoken', () => ({ __esModule: true, default: { decode: jest.fn(() => ({ jti: 'jti-x' })) }, decode: jest.fn(() => ({ jti: 'jti-x' })) }))

import { Prisma } from '@prisma/client'
import { IdempotencyService } from '@/lib/services/idempotency.service'
import draftHandler from '@/pages/api/public/order/draft'
import { validateAccessToken } from '@/lib/services/qr-token.service'
import { calculateOrderPricing, createDraftOrder } from '@/lib/services/qr-order.service'

const BIZ = 'biz-1'
const OTHER_BIZ = 'biz-2'
const EP = '/api/public/order/draft'
const KEY = 'idem-key-1'
const STALE_MS = 2 * 60 * 1000
const ago = (ms: number) => new Date(Date.now() - ms)

function seed(over: Partial<MockRow> = {}): MockRow {
  const row: MockRow = {
    id: 'idk-seed', key: KEY, businessId: BIZ, endpoint: EP, requestBody: null,
    responseBody: null, statusCode: null, saleId: null,
    createdAt: ago(STALE_MS + 60_000), expiresAt: new Date(Date.now() + 86_400_000), ...over,
  }
  mockRows.set(row.key, row)
  return row
}

// Spies are restored individually: jest.restoreAllMocks() would also strip the
// implementations of the jest.fn() members of the in-memory table above.
const spies: jest.SpyInstance[] = []
const track = <T extends jest.SpyInstance>(s: T): T => { spies.push(s); return s }

beforeEach(() => {
  mockRows.clear()
  mockHooks.beforeDelete = undefined
  mockCounters.creates = 0
  jest.clearAllMocks()
  mockPrisma.$transaction.mockImplementation(async (cb: any) => cb(mockPrisma))
})

afterEach(() => {
  spies.forEach((s) => s.mockRestore())
  spies.length = 0
})

// ─── Service level: the actual release() query conditions ────────────────────
describe('IdempotencyService.release — real query conditions', () => {
  it('sends key + business + endpoint + saleId:null + DbNull response + createdAt<olderThan in ONE delete', async () => {
    seed()
    const olderThan = ago(STALE_MS)
    await IdempotencyService.release(KEY, BIZ, EP, { olderThan })
    expect(mockPrisma.idempotencyKey.deleteMany).toHaveBeenCalledTimes(1)
    expect(mockPrisma.idempotencyKey.deleteMany).toHaveBeenCalledWith({
      where: {
        key: KEY, businessId: BIZ, endpoint: EP, saleId: null,
        responseBody: { equals: Prisma.DbNull },
        createdAt: { lt: olderThan },
      },
    })
  })

  it('stale deletion: removes an old, unstamped, unanswered row and reports 1', async () => {
    seed()
    const n = await IdempotencyService.release(KEY, BIZ, EP, { olderThan: ago(STALE_MS) })
    expect(n).toBe(1)
    expect(mockRows.has(KEY)).toBe(false)
  })

  it('refuses to delete a stamped row (with and without olderThan)', async () => {
    seed({ saleId: 'sale-committed' })
    expect(await IdempotencyService.release(KEY, BIZ, EP, { olderThan: ago(STALE_MS) })).toBe(0)
    expect(await IdempotencyService.release(KEY, BIZ, EP)).toBe(0)
    expect(mockRows.get(KEY)?.saleId).toBe('sale-committed')
  })

  it('refuses to delete a non-stale row when olderThan is given', async () => {
    seed({ createdAt: ago(30_000) })
    expect(await IdempotencyService.release(KEY, BIZ, EP, { olderThan: ago(STALE_MS) })).toBe(0)
    expect(mockRows.has(KEY)).toBe(true)
  })

  it('without olderThan (failed-request release) deletes an unstamped, unanswered row of any age', async () => {
    seed({ createdAt: ago(1000) })
    expect(await IdempotencyService.release(KEY, BIZ, EP)).toBe(1)
    expect(mockRows.has(KEY)).toBe(false)
  })

  it('refuses to delete a row that already stored a response', async () => {
    seed({ responseBody: { orderId: 'x' }, statusCode: 201 })
    expect(await IdempotencyService.release(KEY, BIZ, EP, { olderThan: ago(STALE_MS) })).toBe(0)
    expect(mockRows.has(KEY)).toBe(true)
  })

  it('refuses to delete a row belonging to another business or endpoint', async () => {
    seed()
    expect(await IdempotencyService.release(KEY, OTHER_BIZ, EP, { olderThan: ago(STALE_MS) })).toBe(0)
    expect(await IdempotencyService.release(KEY, BIZ, '/api/other', { olderThan: ago(STALE_MS) })).toBe(0)
    expect(mockRows.has(KEY)).toBe(true)
  })

  it('the race: a transaction stamps and commits while the stale delete is waiting -> 0 rows deleted, stamp survives', async () => {
    seed()
    // The stamp transaction commits after the delete started but before its
    // predicate is (re-)evaluated against the committed row.
    mockHooks.beforeDelete = async () => {
      const stamped = await mockPrisma.idempotencyKey.updateMany({
        where: { key: KEY, saleId: null }, data: { saleId: 'sale-O' },
      })
      expect(stamped.count).toBe(1)
    }
    const n = await IdempotencyService.release(KEY, BIZ, EP, { olderThan: ago(STALE_MS) })
    expect(n).toBe(0)
    expect(mockRows.get(KEY)?.saleId).toBe('sale-O')
    const current = await IdempotencyService.find(KEY, BIZ, EP)
    expect(current?.saleId).toBe('sale-O')
  })

  it('find() is scoped to business and endpoint', async () => {
    seed({ saleId: 's1' })
    expect((await IdempotencyService.find(KEY, BIZ, EP))?.saleId).toBe('s1')
    expect(await IdempotencyService.find(KEY, OTHER_BIZ, EP)).toBeNull()
    expect(await IdempotencyService.find(KEY, BIZ, '/api/other')).toBeNull()
    expect(await IdempotencyService.find('missing', BIZ, EP)).toBeNull()
  })

  it('a database error during release is swallowed and reported as 0 rows', async () => {
    seed()
    track(jest.spyOn(console, 'error')).mockImplementation(() => {})
    mockPrisma.idempotencyKey.deleteMany.mockRejectedValueOnce(new Error('connection reset'))
    expect(await IdempotencyService.release(KEY, BIZ, EP, { olderThan: ago(STALE_MS) })).toBe(0)
    expect(mockRows.has(KEY)).toBe(true)
  })

  it('release bound to rowId deletes only that exact row — a same-key re-lock survives', async () => {
    seed({ id: 'idk-target' })
    // A concurrent request's fresh re-lock of the same key has a different id.
    expect(await IdempotencyService.release(KEY, BIZ, EP, { rowId: 'idk-racer' })).toBe(0)
    expect(mockRows.get(KEY)?.id).toBe('idk-target')
    expect(await IdempotencyService.release(KEY, BIZ, EP, { rowId: 'idk-target' })).toBe(1)
    expect(mockRows.has(KEY)).toBe(false)
    expect(mockPrisma.idempotencyKey.deleteMany).toHaveBeenLastCalledWith({
      where: expect.objectContaining({ id: 'idk-target', key: KEY, businessId: BIZ, endpoint: EP }),
    })
  })

  it('storeResponse scoped to business+endpoint cannot write a foreign row', async () => {
    seed()
    await IdempotencyService.storeResponse(KEY, 201, { orderId: 's1' }, { businessId: BIZ, endpoint: EP })
    expect(mockRows.get(KEY)?.statusCode).toBe(201)
    expect(mockRows.get(KEY)?.responseBody).toEqual({ orderId: 's1' })

    seed({ key: 'KEY2', id: 'idk-2' })
    await IdempotencyService.storeResponse('KEY2', 201, { orderId: 'foreign' }, { businessId: OTHER_BIZ, endpoint: EP })
    expect(mockRows.get('KEY2')?.statusCode).toBeNull()
    expect(mockRows.get('KEY2')?.responseBody).toBeNull()
  })

  it('checkAndLock returns the row id for both new and existing locks', async () => {
    const fresh = await IdempotencyService.checkAndLock('k-rowid', BIZ, EP, { a: 1 })
    expect(fresh.isNew).toBe(true)
    expect(fresh.rowId).toBeTruthy()
    const again = await IdempotencyService.checkAndLock('k-rowid', BIZ, EP, { a: 1 })
    expect(again.isNew).toBe(false)
    expect(again.inFlight).toBe(true)
    expect(again.rowId).toBe(fresh.rowId)
  })

  it('payloadsMatch mirrors the canonical comparison used by checkAndLock', () => {
    expect(IdempotencyService.payloadsMatch(null, { a: 1 })).toBe(true)
    expect(IdempotencyService.payloadsMatch({ a: 1 }, undefined)).toBe(true)
    expect(IdempotencyService.payloadsMatch({ a: 1, b: 2 }, { b: 2, a: 1 })).toBe(true)
    expect(IdempotencyService.payloadsMatch({ a: undefined, b: 1 }, { b: 1 })).toBe(true)
    expect(IdempotencyService.payloadsMatch({ a: 1 }, { a: 2 })).toBe(false)
    expect(IdempotencyService.payloadsMatch({ a: 1 }, { a: 1, b: 2 })).toBe(false)
  })
})

// ─── Handler level: real service, in-memory table ────────────────────────────
const CUID = 'clxxxxxxxxxxxxxxxxxxxxxxxx'
const BODY = {
  accessToken: 'tok-1234567890',
  items: [{ menuItemId: CUID, quantity: 1 }],
  mode: 'invenue',
  paymentMethod: 'CASH',
  idempotencyKey: KEY,
}
const CANONICAL_PAYLOAD = { items: [{ menuItemId: CUID, quantity: 1 }], mode: 'invenue', paymentMethod: 'CASH' }
const BUSINESS = {
  id: BIZ, name: 'Test Biz', enableQRInVenue: true, enableQRRemote: false,
  requireDepositRemote: false, defaultDepositPercent: 0, maxRemoteOrdersPerSlot: 10,
  slotDurationMinutes: 15, taxMode: 'NONE', taxRate: 0, currency: 'RWF', timezone: 'Africa/Kigali',
  businessProfile: { experienceConfig: null },
}
const PRICING = { subtotalCents: 1000, vatCents: 0, totalCents: 1000, depositCents: 0, remainingCents: 1000, platformFeeCents: 0, taxMode: 'NONE', taxRate: 0 }
const claimsFor = (jti: string) => ({ jti, branchId: BIZ, source: 'QR_IN_VENUE', tableId: undefined, iat: 0, exp: 0 })

const res = () => {
  const r: any = {}
  r.status = jest.fn((c: number) => { r.statusCode = c; return r })
  r.json = jest.fn((b: any) => { r.body = b; return r })
  r.setHeader = jest.fn(() => r)
  r.on = jest.fn((ev: string, cb: any) => { if (ev === 'finish') r._finish = cb; return r })
  return r
}
const req = (body: any) => ({ method: 'POST', body, headers: {}, query: {}, cookies: {}, socket: {} }) as any
const settle = () => new Promise((r) => setImmediate(r))

describe('draft handler + real IdempotencyService — stale-lock recovery', () => {
  beforeEach(() => {
    ;(validateAccessToken as jest.Mock).mockResolvedValue(claimsFor('jti-1'))
    ;(calculateOrderPricing as jest.Mock).mockResolvedValue(PRICING)
    ;(createDraftOrder as jest.Mock).mockResolvedValue({ saleId: 'sale-1', orderNumber: 'ORD-1' })
    mockPrisma.business.findUnique.mockResolvedValue(BUSINESS)
    mockPrisma.orderToken.updateMany.mockResolvedValue({ count: 1 })
    mockPrisma.orderToken.findUnique.mockResolvedValue({ branchId: BIZ })
    mockPrisma.paymentTransaction.create.mockResolvedValue({ id: 'pt-1' })
    mockPrisma.sale.update.mockResolvedValue({})
    mockPrisma.sale.findFirst.mockResolvedValue(null)
  })

  it('the exact race: a stamp commits while stale recovery waits -> DUPLICATE_ORDER, no replacement lock, no second order', async () => {
    seed({ requestBody: CANONICAL_PAYLOAD })
    mockHooks.beforeDelete = async () => {
      await mockPrisma.idempotencyKey.updateMany({ where: { key: KEY, saleId: null }, data: { saleId: 'sale-O' } })
    }
    mockPrisma.sale.findFirst.mockResolvedValue({ id: 'sale-O', orderNumber: 'ORD-O' })
    const creates0 = mockCounters.creates
    const r = res()
    await draftHandler(req(BODY), r)
    expect(r.statusCode).toBe(409)
    expect(r.body).toEqual({ error: 'This order was already submitted', code: 'DUPLICATE_ORDER', orderId: 'sale-O', orderNumber: 'ORD-O' })
    expect(mockPrisma.sale.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'sale-O', businessId: BIZ } }))
    expect(mockCounters.creates).toBe(creates0)
    expect(mockRows.get(KEY)?.saleId).toBe('sale-O')
    expect(createDraftOrder).not.toHaveBeenCalled()
    expect(mockPrisma.orderToken.updateMany).not.toHaveBeenCalled()
  })

  it('genuinely stale, unstamped lock: released once, re-acquired once, order created and stamped', async () => {
    seed({ requestBody: CANONICAL_PAYLOAD })
    const r = res()
    await draftHandler(req(BODY), r)
    expect(r.statusCode).toBe(201)
    expect(mockCounters.creates).toBe(1)
    const row = mockRows.get(KEY)!
    expect(row.saleId).toBe('sale-1')
    expect(row.statusCode).toBe(201)
    expect(createDraftOrder).toHaveBeenCalledTimes(1)
  })

  it('a non-stale lock is never released or bypassed', async () => {
    seed({ requestBody: CANONICAL_PAYLOAD, createdAt: ago(20_000) })
    const r = res()
    await draftHandler(req(BODY), r)
    expect(r.statusCode).toBe(409)
    expect(mockPrisma.idempotencyKey.deleteMany).not.toHaveBeenCalled()
    expect(createDraftOrder).not.toHaveBeenCalled()
  })

  it('post-commit failure preserves the stamped row, and a retry with a FRESH token recovers the order', async () => {
    track(jest.spyOn(console, 'error')).mockImplementation(() => {})
    // Fail AFTER the transaction committed (sale + stamp) but before the 201.
    track(jest.spyOn(IdempotencyService, 'storeResponse')).mockRejectedValueOnce(new Error('process interrupted'))
    const r1 = res()
    await draftHandler(req(BODY), r1)
    expect(r1.statusCode).toBe(500)
    expect(createDraftOrder).toHaveBeenCalledTimes(1)
    expect(mockRows.get(KEY)?.saleId).toBe('sale-1')

    // The non-201 finish hook fires: the stamped row must NOT be deleted.
    r1._finish()
    await settle()
    expect(mockRows.has(KEY)).toBe(true)
    expect(mockRows.get(KEY)?.saleId).toBe('sale-1')

    // Customer retries; guest flow mints a fresh token (new jti).
    ;(validateAccessToken as jest.Mock).mockResolvedValue(claimsFor('jti-2'))
    mockPrisma.sale.findFirst.mockResolvedValue({ id: 'sale-1', orderNumber: 'ORD-1' })
    const r2 = res()
    await draftHandler(req({ ...BODY, accessToken: 'tok-fresh-1234567' }), r2)
    expect(r2.statusCode).toBe(409)
    expect(r2.body).toMatchObject({ code: 'DUPLICATE_ORDER', orderId: 'sale-1', orderNumber: 'ORD-1' })
    expect(createDraftOrder).toHaveBeenCalledTimes(1)
  })

  it('pre-commit failure releases the unstamped lock so the legitimate retry is not blocked', async () => {
    track(jest.spyOn(console, 'error')).mockImplementation(() => {})
    ;(createDraftOrder as jest.Mock).mockRejectedValueOnce(new Error('Some menu items not found or unavailable'))
    const r1 = res()
    await draftHandler(req(BODY), r1)
    expect(r1.statusCode).toBe(400)
    expect(mockRows.has(KEY)).toBe(true)
    r1._finish()
    await settle()
    expect(mockRows.has(KEY)).toBe(false)

    const r2 = res()
    await draftHandler(req(BODY), r2)
    expect(r2.statusCode).toBe(201)
  })

  it('losing the stamp race rolls back with 409 IDEMPOTENCY_CONFLICT and does not delete the winner\'s stamped row', async () => {
    track(jest.spyOn(console, 'error')).mockImplementation(() => {})
    const r1 = res()
    // A racing request stamps the key just before this request's own stamp.
    ;(createDraftOrder as jest.Mock).mockImplementationOnce(async () => {
      mockRows.get(KEY)!.saleId = 'sale-winner'
      return { saleId: 'sale-1', orderNumber: 'ORD-1' }
    })
    await draftHandler(req(BODY), r1)
    expect(r1.statusCode).toBe(409)
    expect(r1.body).toEqual({ error: 'Request is being processed', code: 'IDEMPOTENCY_CONFLICT' })
    r1._finish()
    await settle()
    expect(mockRows.get(KEY)?.saleId).toBe('sale-winner')
  })

  it('the saleId stamp is bound to row id + key + business + endpoint', async () => {
    const r = res()
    await draftHandler(req(BODY), r)
    expect(r.statusCode).toBe(201)
    // The row created by checkAndLock for this request is 'idk-1' (first create).
    expect(mockPrisma.idempotencyKey.updateMany).toHaveBeenCalledWith({
      where: { id: 'idk-1', key: KEY, businessId: BIZ, endpoint: EP, saleId: null },
      data: { saleId: 'sale-1' },
    })
  })

  it('finish-hook release is bound to our row id — a racer\'s fresh re-lock survives', async () => {
    ;(createDraftOrder as jest.Mock).mockRejectedValueOnce(new Error('Menu item not found'))
    const r = res()
    await draftHandler(req(BODY), r)
    expect(r.statusCode).toBe(400)
    const ourRowId = mockRows.get(KEY)!.id
    // A racer stale-released our row and re-locked the same key: the map now
    // holds a DIFFERENT row id for the same key.
    mockRows.delete(KEY)
    mockRows.set(KEY, {
      id: 'idk-racer', key: KEY, businessId: BIZ, endpoint: EP,
      requestBody: CANONICAL_PAYLOAD, responseBody: null, statusCode: null,
      saleId: null, createdAt: new Date(), expiresAt: new Date(Date.now() + 86_400_000),
    })
    r._finish()
    await settle()
    expect(mockPrisma.idempotencyKey.deleteMany).toHaveBeenCalledWith({
      where: expect.objectContaining({ id: ourRowId, key: KEY, businessId: BIZ, endpoint: EP }),
    })
    expect(mockRows.get(KEY)?.id).toBe('idk-racer')
  })

  it('zero-row re-read verifies canonical payload before recovering — mismatch conflicts', async () => {
    seed({ requestBody: CANONICAL_PAYLOAD })
    // Between our checkAndLock and the conditional delete, the row was
    // stamped AND its stored payload diverged from ours (racer re-lock with
    // a different order under the same key string).
    mockHooks.beforeDelete = async () => {
      const row = mockRows.get(KEY)!
      row.saleId = 'sale-X'
      row.requestBody = { items: [{ menuItemId: 'cldifferentitem000000000000', quantity: 5 }], mode: 'invenue', paymentMethod: 'CASH' }
    }
    mockPrisma.sale.findFirst.mockResolvedValue({ id: 'sale-X', orderNumber: 'ORD-X' })
    const r = res()
    await draftHandler(req(BODY), r)
    expect(r.statusCode).toBe(409)
    expect(r.body.error).toBe('Idempotency key was already used with a different request')
    expect(mockPrisma.sale.findFirst).not.toHaveBeenCalled()
    expect(createDraftOrder).not.toHaveBeenCalled()
  })

  it('stale re-lock hitting a racer-stamped in-flight row recovers via DUPLICATE_ORDER', async () => {
    seed({ requestBody: CANONICAL_PAYLOAD })
    // First checkAndLock is real (in-flight stale row). release() deletes it
    // for real. The SECOND checkAndLock is stubbed to model a racer that
    // re-locked the key and already stamped its sale.
    const realCheck = IdempotencyService.checkAndLock
    let calls = 0
    track(jest.spyOn(IdempotencyService, 'checkAndLock').mockImplementation((key: string, businessId: string, endpoint: string, body?: any) => {
      calls++
      if (calls === 1) return realCheck(key, businessId, endpoint, body)
      return Promise.resolve({
        isNew: false, inFlight: true, saleId: 'sale-racer2',
        existingResponse: { statusCode: 409, body: { error: 'Concurrent request detected' } },
      })
    }))
    mockPrisma.sale.findFirst.mockResolvedValue({ id: 'sale-racer2', orderNumber: 'ORD-R2' })
    const r = res()
    await draftHandler(req(BODY), r)
    expect(calls).toBe(2)
    expect(r.statusCode).toBe(409)
    expect(r.body).toEqual({ error: 'This order was already submitted', code: 'DUPLICATE_ORDER', orderId: 'sale-racer2', orderNumber: 'ORD-R2' })
    expect(createDraftOrder).not.toHaveBeenCalled()
    expect(mockPrisma.orderToken.updateMany).not.toHaveBeenCalled()
  })
})
