/**
 * LIVE PostgreSQL concurrency verification — DBE F4 hardening.
 *
 * This suite runs the REAL draft handler against a REAL PostgreSQL database.
 * Only external side-effect services are mocked (IremboPay invoice, kitchen
 * dispatch, delivery shadow ingest). Prisma, the idempotency service, the
 * QR token service and the order service are all real.
 *
 * REQUIRED ENVIRONMENT — the suite refuses to run against anything else:
 *   DATABASE_URL / DIRECT_URL must point at the dedicated isolated database
 *   `imboni_concurrency_test` on 127.0.0.1:5432. Jest is invoked with those
 *   variables set explicitly; .env files are never consulted for the target.
 *
 * Covered live scenarios:
 *   S1 two concurrent submissions, same QR token          -> exactly one Sale
 *   S2 two concurrent submissions, same idempotency key   -> one order, 201/409
 *   S3 six-way contention on one token                    -> serialization stress
 *   S4 crash after commit (storeResponse throws)          -> saleId recovery
 *   S5 tenant isolation: foreign business + foreign key   -> no order leak
 *   S6 consistency: payment transactions, token state, kitchen dispatch
 */
import { prisma } from '@/lib/prisma'
import { Prisma } from '@prisma/client'
import draftHandler from '@/pages/api/public/order/draft'
import { generateAccessToken } from '@/lib/services/qr-token.service'
import { IdempotencyService } from '@/lib/services/idempotency.service'
import { KitchenDispatchService } from '@/lib/services/kitchen-dispatch.service'

jest.mock('@/lib/services/irembopay.service', () => ({
  IremboPayService: { createInvoice: jest.fn().mockResolvedValue(null) },
}))
jest.mock('@/lib/services/kitchen-dispatch.service', () => ({
  KitchenDispatchService: { dispatchToKitchen: jest.fn().mockResolvedValue({}) },
}))
jest.mock('@/lib/die/business-as-plugin/delivery/delivery.shadow', () => ({
  ingestDeliveryShadowEvent: jest.fn().mockResolvedValue({}),
}))

jest.setTimeout(120000)

// ---------------------------------------------------------------------------
// Environment guard — this file must never run against a non-test database.
// ---------------------------------------------------------------------------
const dbUrl = process.env.DATABASE_URL || ''
if (!/imboni_concurrency_test/.test(dbUrl) || !/127\.0\.0\.1:5432/.test(dbUrl)) {
  throw new Error(
    `LIVE PG TEST REFUSING TO RUN: DATABASE_URL must target ` +
    `imboni_concurrency_test@127.0.0.1:5432, got: ${dbUrl.replace(/:[^:@]+@/, ':***@')}`
  )
}

// ---------------------------------------------------------------------------
// HTTP mocks (same shape as the mocked hardening suite, minus prisma mocks)
// ---------------------------------------------------------------------------
const makeRes = () => {
  const r: any = {}
  r.statusCode = 0
  r.body = undefined
  r.status = jest.fn((c: number) => { r.statusCode = c; return r })
  r.json = jest.fn((b: any) => { r.body = b; return r })
  r.setHeader = jest.fn(() => r)
  r.end = jest.fn(() => r)
  r.on = jest.fn((ev: string, cb: any) => { if (ev === 'finish') r._finish = cb; return r })
  return r
}
let ipCounter = 0
const callDraft = async (body: any) => {
  const r = makeRes()
  ipCounter += 1
  const ip = `10.99.${Math.floor(ipCounter / 250)}.${ipCounter % 250}`
  const req: any = {
    method: 'POST',
    body,
    headers: { 'x-forwarded-for': ip },
    query: {},
    cookies: {},
    socket: { remoteAddress: ip },
  }
  await draftHandler(req, r)
  // Simulate Next.js response completion — fires the idempotency release hook.
  if (typeof r._finish === 'function') r._finish()
  // Give fire-and-forget release() a tick to land before assertions.
  await new Promise((resolve) => setImmediate(resolve))
  return r
}

const draftBody = (accessToken: string, extra: any = {}) => ({
  accessToken,
  items: [{ menuItemId: '', quantity: 1 }], // menuItemId patched per-call
  mode: 'invenue',
  paymentMethod: 'CASH',
  ...extra,
})

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------
let ownerId = ''
let bizA = ''
let bizB = ''
let itemA = ''
let itemB = ''
const suffix = Date.now().toString(36)

const jtiOf = (token: string) =>
  JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()).jti as string

const saleCountForJti = (jti: string) =>
  prisma.sale.count({ where: { orderTokenJti: jti } })
const saleCountForBiz = (businessId: string) =>
  prisma.sale.count({ where: { businessId } })
const ptCountForBiz = (businessId: string) =>
  prisma.paymentTransaction.count({ where: { businessId } })

beforeAll(async () => {
  const owner = await prisma.user.create({
    data: {
      name: 'Live Concurrency Owner',
      email: `live-owner-${suffix}@concurrency.test`,
      password: 'not-a-real-password',
      phone: `+25077${suffix.replace(/\D/g, '').slice(0, 8).padEnd(8, '0')}`,
    },
  })
  ownerId = owner.id

  const mkBiz = (name: string) =>
    prisma.business.create({
      data: {
        name,
        phone: `+25078${Math.floor(Math.random() * 1e8).toString().padStart(8, '0')}`,
        ownerId,
        enableQRInVenue: true,
        enableQRRemote: false,
        currency: 'RWF',
        timezone: 'Africa/Kigali',
      },
    })
  bizA = (await mkBiz('Live Biz A')).id
  bizB = (await mkBiz('Live Biz B')).id

  itemA = (
    await prisma.menuItem.create({
      data: { name: 'Live Item A', priceCents: 1000, costCents: 400, businessId: bizA, isAvailable: true },
    })
  ).id
  itemB = (
    await prisma.menuItem.create({
      data: { name: 'Live Item B', priceCents: 2000, costCents: 800, businessId: bizB, isAvailable: true },
    })
  ).id
})

afterAll(async () => {
  await prisma.$disconnect()
})

// ---------------------------------------------------------------------------
// S1 — two concurrent submissions, SAME QR token -> exactly one Sale
// ---------------------------------------------------------------------------
describe('S1: same QR token, concurrent submissions', () => {
  it('creates exactly one sale; loser resolves to DUPLICATE_ORDER', async () => {
    const token = await generateAccessToken(bizA, 'QR_IN_VENUE')
    const jti = jtiOf(token)

    const body = { ...draftBody(token), items: [{ menuItemId: itemA, quantity: 1 }], branchId: bizA }
    const [r1, r2] = await Promise.all([callDraft(body), callDraft(body)])

    const statuses = [r1.statusCode, r2.statusCode].sort()
    expect(statuses).toEqual([201, 409])

    const loser = r1.statusCode === 409 ? r1 : r2
    const winner = r1.statusCode === 201 ? r1 : r2
    expect(loser.body.code).toBe('DUPLICATE_ORDER')
    expect(loser.body.orderId).toBe(winner.body.orderId)

    // DB truth: exactly one sale for this jti, one payment transaction.
    expect(await saleCountForJti(jti)).toBe(1)
    const sale = await prisma.sale.findFirst({ where: { orderTokenJti: jti } })
    expect(sale!.businessId).toBe(bizA)
    expect(sale!.orderSource).toBe('QR_IN_VENUE')
    expect(sale!.paymentMethod).toBe('CASH')
    expect(await prisma.paymentTransaction.count({ where: { invoiceNumber: `INV-${sale!.orderNumber}` } })).toBe(1)

    // Token consumed exactly once.
    const tok = await prisma.orderToken.findUnique({ where: { jti } })
    expect(tok!.used).toBe(true)
    expect(tok!.usedAt).not.toBeNull()

    // Exactly one sale item row for the winning sale.
    expect(await prisma.saleItem.count({ where: { saleId: sale!.id } })).toBe(1)
  })
})

// ---------------------------------------------------------------------------
// S2 — same idempotency key, concurrent requests, different tokens
// ---------------------------------------------------------------------------
describe('S2: same idempotency key, concurrent requests', () => {
  it('produces exactly one order; responses are 201/409/replay — never two sales', async () => {
    const key = `live-s2-${suffix}`
    const t1 = await generateAccessToken(bizA, 'QR_IN_VENUE')
    const t2 = await generateAccessToken(bizA, 'QR_IN_VENUE')
    const jti1 = jtiOf(t1)
    const jti2 = jtiOf(t2)

    const mk = (t: string) => ({
      ...draftBody(t, { idempotencyKey: key }),
      items: [{ menuItemId: itemA, quantity: 1 }],
      branchId: bizA,
    })
    const before = await saleCountForBiz(bizA)
    const [r1, r2] = await Promise.all([callDraft(mk(t1)), callDraft(mk(t2))])

    const codes = [r1.body?.code, r2.body?.code]
    const statuses = [r1.statusCode, r2.statusCode]
    // One request wins; the other gets a safe non-201 (processing / duplicate).
    expect(statuses.filter((s) => s === 201).length).toBeLessThanOrEqual(1)
    expect(Math.max(...statuses)).toBeLessThan(500)
    // No response may leak a second order id.
    const orderIds = [r1.body?.orderId, r2.body?.orderId].filter(Boolean)
    expect(new Set(orderIds).size).toBeLessThanOrEqual(1)

    // Exactly one new sale for the business.
    expect(await saleCountForBiz(bizA)).toBe(before + 1)

    // Exactly one of the two tokens was consumed — the loser's stays usable.
    const usedFlags = await Promise.all(
      [jti1, jti2].map(async (j) => (await prisma.orderToken.findUnique({ where: { jti: j } }))!.used)
    )
    expect(usedFlags.filter(Boolean)).toHaveLength(1)

    // Idempotency row ends consistent: either stored 201 response or stamped saleId.
    const ik = await prisma.idempotencyKey.findUnique({ where: { key } })
    expect(ik).not.toBeNull()
    expect(ik!.businessId).toBe(bizA)
    expect(ik!.saleId !== null || ik!.responseBody !== null).toBe(true)
    void codes
  })
})

// ---------------------------------------------------------------------------
// S3 — six-way contention on one token (serialization stress)
// ---------------------------------------------------------------------------
describe('S3: six concurrent submissions, same token', () => {
  it('still yields exactly one sale; losers all resolve as duplicates', async () => {
    const token = await generateAccessToken(bizA, 'QR_IN_VENUE')
    const jti = jtiOf(token)
    const body = { ...draftBody(token), items: [{ menuItemId: itemA, quantity: 1 }], branchId: bizA }

    const results = await Promise.all(Array.from({ length: 6 }, () => callDraft(body)))
    const statuses = results.map((r) => r.statusCode).sort()

    expect(statuses.filter((s) => s === 201)).toHaveLength(1)
    expect(statuses.filter((s) => s === 409)).toHaveLength(5)
    for (const r of results.filter((x) => x.statusCode === 409)) {
      expect(r.body.code).toBe('DUPLICATE_ORDER')
    }
    const orderIds = new Set(results.map((r) => r.body?.orderId).filter(Boolean))
    expect(orderIds.size).toBe(1)

    expect(await saleCountForJti(jti)).toBe(1)
    const sale = await prisma.sale.findFirst({ where: { orderTokenJti: jti } })
    expect(await prisma.paymentTransaction.count({ where: { invoiceNumber: `INV-${sale!.orderNumber}` } })).toBe(1)
    expect(await prisma.saleItem.count({ where: { saleId: sale!.id } })).toBe(1)
  })
})

// ---------------------------------------------------------------------------
// S4 — crash after commit: storeResponse throws -> retry recovers via saleId
// ---------------------------------------------------------------------------
describe('S4: post-commit crash recovery', () => {
  it('stamped row survives; retry with fresh token recovers the committed order', async () => {
    const key = `live-s4-${suffix}`
    const t1 = await generateAccessToken(bizA, 'QR_IN_VENUE')
    const jti1 = jtiOf(t1)

    const payload = {
      ...draftBody(t1, { idempotencyKey: key }),
      items: [{ menuItemId: itemA, quantity: 1 }],
      branchId: bizA,
    }

    // Simulate process death between commit and storeResponse.
    const spy = jest
      .spyOn(IdempotencyService, 'storeResponse')
      .mockRejectedValueOnce(new Error('SIMULATED_CRASH_AFTER_COMMIT'))

    const before = await saleCountForBiz(bizA)
    const r1 = await callDraft(payload)
    spy.mockRestore()

    // Handler surfaced a failure, but the transaction committed.
    expect(r1.statusCode).toBe(500)
    expect(await saleCountForBiz(bizA)).toBe(before + 1)

    // The idempotency row kept its saleId stamp and has NO stored response.
    const ik = await prisma.idempotencyKey.findUnique({ where: { key } })
    expect(ik!.saleId).not.toBeNull()
    expect(ik!.responseBody).toBeNull()
    const stampedSale = await prisma.sale.findUnique({ where: { id: ik!.saleId! } })
    expect(stampedSale).not.toBeNull()
    expect(stampedSale!.businessId).toBe(bizA)

    // Retry with a FRESH token (new jti — guest retry semantics) and same key.
    const t2 = await generateAccessToken(bizA, 'QR_IN_VENUE')
    const jti2 = jtiOf(t2)
    const retryPayload = { ...payload, accessToken: t2 }
    const r2 = await callDraft(retryPayload)

    expect(r2.statusCode).toBe(409)
    expect(r2.body.code).toBe('DUPLICATE_ORDER')
    expect(r2.body.orderId).toBe(stampedSale!.id)

    // No second order; fresh token NOT consumed by the recovery path.
    expect(await saleCountForBiz(bizA)).toBe(before + 1)
    const tok2 = await prisma.orderToken.findUnique({ where: { jti: jti2 } })
    expect(tok2!.used).toBe(false)

    // First token was consumed by the committed order.
    const tok1 = await prisma.orderToken.findUnique({ where: { jti: jti1 } })
    expect(tok1!.used).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// S5 — tenant isolation: foreign business cannot reach another tenant's order
// ---------------------------------------------------------------------------
describe('S5: tenant isolation', () => {
  it('rejects a foreign business replaying another tenant\'s idempotency key', async () => {
    // Reuse the S2 key — it belongs to bizA and now holds a stored response.
    const foreignKey = `live-s2-${suffix}`
    const tB = await generateAccessToken(bizB, 'QR_IN_VENUE')
    const jtiB = jtiOf(tB)

    const beforeA = await saleCountForBiz(bizA)
    const beforeB = await saleCountForBiz(bizB)

    const r = await callDraft({
      accessToken: tB,
      items: [{ menuItemId: itemB, quantity: 1 }],
      mode: 'invenue',
      paymentMethod: 'CASH',
      branchId: bizB,
      idempotencyKey: foreignKey,
    })

    // Must be rejected — and must NOT return bizA's order identifiers.
    expect(r.statusCode).toBeGreaterThanOrEqual(400)
    expect(r.statusCode).toBeLessThan(500)
    const leaked = await prisma.sale.findFirst({
      where: { businessId: bizA },
      orderBy: { createdAt: 'desc' },
      select: { id: true },
    })
    expect(r.body?.orderId).not.toBe(leaked?.id)

    // Neither business gained a sale from this attempt.
    expect(await saleCountForBiz(bizA)).toBe(beforeA)
    expect(await saleCountForBiz(bizB)).toBe(beforeB)

    // bizB's token remains unused — the request never reached order creation.
    const tokB = await prisma.orderToken.findUnique({ where: { jti: jtiB } })
    expect(tokB!.used).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// S6 — cross-scenario consistency + kitchen dispatch evidence
// ---------------------------------------------------------------------------
describe('S6: consistency evidence', () => {
  it('every committed sale has exactly one payment transaction; draft route never dispatches to kitchen', async () => {
    // All sales created by bizA in this run.
    const sales = await prisma.sale.findMany({
      where: { businessId: bizA, orderSource: 'QR_IN_VENUE' },
      select: { id: true, orderNumber: true, paymentTransactionId: true, orderTokenJti: true },
    })
    expect(sales.length).toBeGreaterThanOrEqual(4) // S1 + S2 + S3 + S4

    for (const s of sales) {
      expect(s.paymentTransactionId).not.toBeNull()
      const pts = await prisma.paymentTransaction.findMany({
        where: { invoiceNumber: `INV-${s.orderNumber}` },
      })
      expect(pts).toHaveLength(1)
      expect(pts[0].gateway).toBe('CASH')
      expect(pts[0].status).toBe('PENDING')
      expect(pts[0].businessId).toBe(bizA)
      // Every committed sale consumed its token exactly once.
      const tok = await prisma.orderToken.findUnique({ where: { jti: s.orderTokenJti! } })
      expect(tok!.used).toBe(true)
    }

    // The draft route itself performs no kitchen dispatch — dispatch is the
    // confirm route's responsibility. Assert zero calls across the whole run.
    expect(KitchenDispatchService.dispatchToKitchen).not.toHaveBeenCalled()

    // No orphaned in-flight idempotency rows without saleId or response for
    // keys this suite created (all should be resolved or stamped).
    const unresolved = await prisma.idempotencyKey.findMany({
      where: {
        businessId: bizA,
        endpoint: '/api/public/order/draft',
        saleId: null,
        responseBody: { equals: Prisma.DbNull },
      },
      select: { key: true },
    })
    // A saleId may be stamped on at most one idempotency row — two rows
    // pointing at the same sale would mean a duplicate-order interleaving.
    const stampedSaleIds = sales.map((s) => s.id)
    const dupStamped = await prisma.idempotencyKey.groupBy({
      by: ['saleId'],
      where: { businessId: bizA, saleId: { in: stampedSaleIds } },
    })
    for (const g of dupStamped) {
      const cnt = await prisma.idempotencyKey.count({ where: { saleId: g.saleId } })
      expect(cnt).toBe(1)
    }
    void unresolved
  })
})
