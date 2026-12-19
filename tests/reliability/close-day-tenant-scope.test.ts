/**
 * CLOSE-DAY TENANT SCOPE — regression tests for the cross-tenant isClosed bug.
 *
 * Defect: both the Z-Report GET ("isClosed") and the close-day POST
 * ("alreadyClosed → 409") looked up the CLOSE_DAY AuditLog marker by
 * action + date metadata only — with no business scope. Tenant A closing
 * 2026-10-21 made Tenant B's report read isClosed=true and made Tenant B's
 * POST return 409 "already closed". Multi-tenant correctness failure.
 *
 * Fix: both lookups now filter entityType:'Business' + entityId:businessId
 * (the indexed canonical fields the POST writes).
 *
 * These tests assert the SCOPE is present in the actual query the handler
 * issues, and that a foreign tenant's close marker cannot block ours.
 */

const BIZ_A = 'biz-a-tenant'
const mockBusiness = {
  id: BIZ_A,
  name: 'Tenant A',
  currency: 'RWF',
  taxMode: 'EXCLUSIVE',
  taxRate: 18,
  timezone: 'Africa/Kigali',
}

const mockPrisma = {
  business: { findUnique: jest.fn(() => Promise.resolve(mockBusiness)) },
  sale: {
    findMany: jest.fn(() => Promise.resolve([])),
    count: jest.fn(() => Promise.resolve(0)),
    aggregate: jest.fn(() => Promise.resolve({ _sum: { totalAmountCents: 0 } })),
  },
  reservation: { groupBy: jest.fn(() => Promise.resolve([])) },
  auditLog: {
    findFirst: jest.fn(() => Promise.resolve(null)),
    create: jest.fn(() => Promise.resolve({ id: 'audit-1' })),
  },
  financialLedgerEntry: {
    aggregate: jest.fn(() => Promise.resolve({ _sum: { amountCents: 0 }, _count: { id: 0 } })),
  },
  affiliateCommission: { aggregate: jest.fn(() => Promise.resolve({ _sum: { amountCents: 0 } })) },
  affiliatePayout: { aggregate: jest.fn(() => Promise.resolve({ _sum: { totalAmountCents: 0 } })) },
  $transaction: jest.fn((fn: any) => fn(mockPrisma)),
}

jest.mock('@/lib/prisma', () => ({ prisma: mockPrisma }))

jest.mock('@/lib/api/business-context', () => ({
  resolveBusinessContext: jest.fn(() => Promise.resolve({ businessId: BIZ_A, userId: 'user-1' })),
}))

jest.mock('@/lib/middleware/permission.middleware', () => ({
  requirePermission: () => (fn: any) => fn,
}))

jest.mock('@/lib/utils/timezone', () => ({
  getBusinessDayBoundary: jest.fn(() => ({
    start: new Date('2026-10-20T22:00:00.000Z'),
    end: new Date('2026-10-21T21:59:59.999Z'),
  })),
}))

describe('close-day tenant scoping', () => {
  let handler: any
  let mockRes: any

  beforeEach(() => {
    jest.clearAllMocks()
    jest.isolateModules(() => {
      handler = require('@/pages/api/reports/close-day').default
    })
    mockRes = {
      status: jest.fn(() => mockRes),
      json: jest.fn(() => mockRes),
    }
  })

  it('GET isClosed lookup is scoped to the requesting business', async () => {
    await handler({ method: 'GET', query: { date: '2026-10-21' }, headers: {}, cookies: {} }, mockRes)

    const where = mockPrisma.auditLog.findFirst.mock.calls[0][0].where
    expect(where.action).toBe('CLOSE_DAY')
    expect(where.entityType).toBe('Business')
    expect(where.entityId).toBe(BIZ_A)
    expect(mockRes.status).toHaveBeenCalledWith(200)
  })

  it('GET reports isClosed=false even when another tenant closed the same date', async () => {
    // The mock returns null because the scoped query finds no marker for
    // THIS business — the point is that the query carries the scope so a
    // foreign tenant's marker can never match.
    await handler({ method: 'GET', query: { date: '2026-10-21' }, headers: {}, cookies: {} }, mockRes)

    expect(mockPrisma.auditLog.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ entityId: BIZ_A }),
      }),
    )
    const response = mockRes.json.mock.calls[0][0]
    expect(response.isClosed).toBe(false)
  })

  it('POST already-closed check inside the transaction is tenant-scoped', async () => {
    await handler(
      { method: 'POST', body: { date: '2026-10-21' }, headers: {}, cookies: {} },
      mockRes,
    )

    const where = mockPrisma.auditLog.findFirst.mock.calls[0][0].where
    expect(where.entityType).toBe('Business')
    expect(where.entityId).toBe(BIZ_A)
    // Tenant B's marker (filtered out by scope) must not block us → 200
    expect(mockRes.status).toHaveBeenCalledWith(200)
    expect(mockPrisma.auditLog.create).toHaveBeenCalled()
  })

  it('POST still returns 409 when THIS business already closed the date', async () => {
    mockPrisma.auditLog.findFirst.mockResolvedValueOnce({ id: 'existing-close' })

    await handler(
      { method: 'POST', body: { date: '2026-10-21' }, headers: {}, cookies: {} },
      mockRes,
    )

    expect(mockRes.status).toHaveBeenCalledWith(409)
    expect(mockPrisma.auditLog.create).not.toHaveBeenCalled()
  })

  it('the written close marker still records entityId for future scoped lookups', async () => {
    await handler(
      { method: 'POST', body: { date: '2026-10-21' }, headers: {}, cookies: {} },
      mockRes,
    )

    const createArg = mockPrisma.auditLog.create.mock.calls[0][0]
    expect(createArg.data.entityType).toBe('Business')
    expect(createArg.data.entityId).toBe(BIZ_A)
  })
})
