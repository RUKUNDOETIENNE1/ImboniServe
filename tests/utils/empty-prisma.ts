// Test guard: replaces '@/lib/prisma' with an always-empty fake so intelligence-layer unit tests
// can never reach a real database (Prisma would otherwise auto-load DATABASE_URL from .env).
// Import this FIRST in any test that exercises code which imports '@/lib/prisma' indirectly.
const EMPTY_RESULTS: Record<string, unknown> = {
  findMany: [],
  findFirst: null,
  findUnique: null,
  count: 0,
  aggregate: {},
  groupBy: [],
  create: {},
  update: {},
  upsert: {},
  deleteMany: { count: 0 },
  updateMany: { count: 0 },
}

const mockEmptyModel = new Proxy(
  {},
  { get: (_t, op: string) => async () => (op in EMPTY_RESULTS ? EMPTY_RESULTS[op] : null) }
)

const mockEmptyPrisma: any = new Proxy(
  {},
  {
    get: (_t, name: string) => {
      if (name === '$connect' || name === '$disconnect') return async () => undefined
      return mockEmptyModel
    },
  }
)

jest.mock('@/lib/prisma', () => ({ prisma: mockEmptyPrisma }))
