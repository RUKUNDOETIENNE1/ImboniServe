/**
 * Canonical Order Engine (G2-C)
 *
 * Single place where basket economics are calculated and Sale rows are
 * created for ordering channels (QR, Staff POS, WhatsApp Staff, add-ons,
 * pre-orders). Policy authority: FINANCIAL-POLICY-DECISIONS-LOCKED.md.
 *
 *   subtotal (menu price sum, server-resolved)
 *   − discountCents            (always 0 — no discount application exists)
 *   + taxCents                 (business taxMode/taxRate)
 *   + orderFeeCents            (always 0 — no order-priced fees exist)
 *   = Sale.totalAmountCents    (basket economics ONLY)
 *
 * Explicitly outside this engine (PD-01/PD-02):
 *   - Digital Payment Convenience Fee (payment-rail only)
 *   - payment-provider processing cost
 *   - FX conversion (belongs at the payment rail)
 *   - PaymentTransaction creation, payment completion, kitchen dispatch,
 *     TicketEvent emission
 *
 * Channel is data (orderSource + metadata), never a pricing branch.
 */

import { prisma } from '@/lib/prisma'
import type { Prisma, OrderSource, PaymentMethod } from '@prisma/client'

export type TaxMode = 'INCLUSIVE' | 'EXCLUSIVE'

export interface BasketItem {
  menuItemId: string
  quantity: number
  notes?: string
  instructionTags?: string[]
}

/** Canonical decomposition of basket economics. All amounts in minor units. */
export interface OrderEconomics {
  /** Sum of menu item prices × quantities, before any adjustment. */
  itemsCents: number
  /** Discounts applied to the basket. Always 0 — nothing applies discounts. */
  discountCents: number
  /** Order-priced fees. Always 0 — none exist in the domain today. */
  orderFeeCents: number
  /** Ex-tax base: under INCLUSIVE the menu sum minus embedded tax. */
  subtotalCents: number
  /** Tax portion of the basket. */
  taxCents: number
  /** Canonical customer-facing basket total → Sale.totalAmountCents. */
  totalCents: number
  /** Partial payment intent for deposit-mode orders. */
  depositCents: number
  remainingCents: number
  taxMode: TaxMode
  taxRate: number
  /** Business-configured currency the order is denominated in. */
  currency: string
}

export interface CreateOrderInput {
  businessId: string
  items: BasketItem[]
  /** Channel identifier — stored as data, never drives pricing. */
  orderSource: OrderSource
  /** Acting user; falls back to the business owner. */
  userId?: string
  paymentMethod?: PaymentMethod
  paymentReference?: string
  notes?: string
  /** Operational/order status; schema default is 'ACTIVE'. */
  status?: string
  customerId?: string
  customerPhone?: string
  customerName?: string
  tableId?: string
  tableSessionId?: string
  participantId?: string
  scheduledAt?: Date
  orderTokenJti?: string
  orderNumber?: string
  /** Deposit policy, resolved by the channel (e.g. remote-order deposit). */
  requireDeposit?: boolean
  depositPercent?: number
  /** When true, unavailable menu items are rejected (QR public ordering). */
  requireAvailableItems?: boolean
  /** Channel-specific Sale fields (isAddon/parentOrderId/addedAt/seatId…). */
  extraData?: Partial<Prisma.SaleUncheckedCreateInput>
  /** Caller-supplied economics from a prior priceBasket() in the same flow. */
  precomputed?: OrderEconomics
  /** Extra Prisma includes on the returned Sale. */
  include?: Prisma.SaleInclude
}

export interface CreatedOrder {
  /** Created Sale; includes items (+menuItem) unless `input.include` overrides. */
  sale: Prisma.SaleGetPayload<{ include: { items: { include: { menuItem: true } } } }>
  economics: OrderEconomics
}

export class OrderValidationError extends Error {}

interface ResolvedPricingContext {
  menuItems: Map<string, { id: string; priceCents: number }>
  business: {
    ownerId: string
    taxMode: string
    taxRate: number
    currency: string
  }
}

/**
 * Pure basket arithmetic — no I/O. Given resolved menu prices and business
 * tax configuration, produce the canonical decomposition.
 */
export function computeOrderEconomics(params: {
  items: Array<{ menuItemId: string; quantity: number }>
  menuPriceById: Map<string, number> | Record<string, number>
  taxMode: TaxMode
  taxRate: number
  currency: string
  requireDeposit?: boolean
  depositPercent?: number
}): OrderEconomics {
  if (params.items.length === 0) {
    throw new OrderValidationError('Order must have at least one item')
  }
  for (const item of params.items) {
    if (!Number.isInteger(item.quantity) || item.quantity <= 0) {
      throw new OrderValidationError('Item quantity must be a positive integer')
    }
  }

  const priceOf = (id: string): number => {
    const p = params.menuPriceById instanceof Map
      ? params.menuPriceById.get(id)
      : params.menuPriceById[id]
    if (p == null) {
      throw new OrderValidationError(`Menu item ${id} not priced`)
    }
    return p
  }

  const itemsCents = params.items.reduce(
    (sum, item) => sum + priceOf(item.menuItemId) * item.quantity, 0
  )

  const discountCents = 0
  const orderFeeCents = 0
  const { taxMode, taxRate } = params

  let subtotalCents: number
  let taxCents: number
  let totalCents: number

  if (taxMode === 'INCLUSIVE') {
    // Menu prices already embed tax: total = menu sum, tax carved out.
    totalCents = itemsCents - discountCents + orderFeeCents
    taxCents = taxRate > 0 ? Math.round(totalCents * (taxRate / (100 + taxRate))) : 0
    subtotalCents = totalCents - taxCents
  } else {
    // EXCLUSIVE: tax added on top of the menu sum.
    subtotalCents = itemsCents - discountCents
    taxCents = taxRate > 0 ? Math.round(subtotalCents * (taxRate / 100)) : 0
    totalCents = subtotalCents + taxCents + orderFeeCents
  }

  const depositCents = params.requireDeposit && params.depositPercent
    ? Math.round(totalCents * (params.depositPercent / 100))
    : 0

  return {
    itemsCents,
    discountCents,
    orderFeeCents,
    subtotalCents,
    taxCents,
    totalCents,
    depositCents,
    remainingCents: totalCents - depositCents,
    taxMode,
    taxRate,
    currency: params.currency,
  }
}

function validateBasket(items: BasketItem[] | Array<{ menuItemId: string; quantity: number }>) {
  if (items.length === 0) {
    throw new OrderValidationError('Order must have at least one item')
  }
  for (const item of items) {
    if (!Number.isInteger(item.quantity) || item.quantity <= 0) {
      throw new OrderValidationError('Item quantity must be a positive integer')
    }
  }
}

async function resolvePricingContext(
  input: Pick<CreateOrderInput, 'businessId' | 'items' | 'requireAvailableItems'>,
  db: Prisma.TransactionClient | typeof prisma
): Promise<ResolvedPricingContext> {
  const menuItemIds = [...new Set(input.items.map(i => i.menuItemId))]
  const [business, menuItems] = await Promise.all([
    db.business.findUnique({
      where: { id: input.businessId },
      select: { ownerId: true, taxMode: true, taxRate: true, currency: true },
    }),
    db.menuItem.findMany({
      where: {
        id: { in: menuItemIds },
        businessId: input.businessId,
        ...(input.requireAvailableItems ? { isAvailable: true } : {}),
      },
      select: { id: true, priceCents: true },
    }),
  ])

  if (!business) {
    throw new OrderValidationError('Business not found')
  }
  if (menuItems.length !== menuItemIds.length) {
    throw new OrderValidationError('Some menu items not found or unavailable')
  }

  return {
    menuItems: new Map(menuItems.map(mi => [mi.id, mi])),
    business: {
      ownerId: business.ownerId,
      taxMode: business.taxMode,
      taxRate: business.taxRate,
      currency: business.currency,
    },
  }
}

/**
 * Price a basket against live business configuration — no persistence.
 */
export async function priceBasket(
  input: Pick<
    CreateOrderInput,
    'businessId' | 'items' | 'requireAvailableItems' | 'requireDeposit' | 'depositPercent'
  >,
  db: Prisma.TransactionClient | typeof prisma = prisma
): Promise<OrderEconomics> {
  validateBasket(input.items)
  const ctx = await resolvePricingContext(input, db)
  return computeOrderEconomics({
    items: input.items,
    menuPriceById: new Map([...ctx.menuItems].map(([id, mi]) => [id, mi.priceCents])),
    taxMode: ctx.business.taxMode === 'EXCLUSIVE' ? 'EXCLUSIVE' : 'INCLUSIVE',
    taxRate: ctx.business.taxRate,
    currency: ctx.business.currency,
    requireDeposit: input.requireDeposit,
    depositPercent: input.depositPercent,
  })
}

/**
 * Canonical Sale creation: validates the basket, resolves business financial
 * configuration, computes basket economics, persists Sale + SaleItems.
 * Does not create PaymentTransactions, dispatch to kitchen, or emit events.
 */
export async function createOrder<I extends Prisma.SaleInclude | undefined = undefined>(
  input: Omit<CreateOrderInput, 'include'> & { include?: I },
  db: Prisma.TransactionClient | typeof prisma = prisma
): Promise<{
  sale: I extends Prisma.SaleInclude
    ? Prisma.SaleGetPayload<{ include: I }>
    : CreatedOrder['sale']
  economics: OrderEconomics
}> {
  validateBasket(input.items)
  const ctx = await resolvePricingContext(input, db)

  // Currency is always normalized to the authoritative business record.
  const economics = (input.precomputed
    ? { ...input.precomputed, currency: ctx.business.currency }
    : undefined) ?? computeOrderEconomics({
    items: input.items,
    menuPriceById: new Map([...ctx.menuItems].map(([id, mi]) => [id, mi.priceCents])),
    taxMode: ctx.business.taxMode === 'EXCLUSIVE' ? 'EXCLUSIVE' : 'INCLUSIVE',
    taxRate: ctx.business.taxRate,
    currency: ctx.business.currency,
    requireDeposit: input.requireDeposit,
    depositPercent: input.depositPercent,
  })

  const orderNumber =
    input.orderNumber ??
    `ORD-${Date.now()}-${Math.random().toString(36).substring(2, 8).toUpperCase()}`

  const sale = await db.sale.create({
    data: {
      orderNumber,
      businessId: input.businessId,
      userId: input.userId ?? ctx.business.ownerId,
      customerId: input.customerId,
      customerPhone: input.customerPhone,
      customerName: input.customerName,
      tableId: input.tableId,
      tableSessionId: input.tableSessionId,
      participantId: input.participantId,
      scheduledAt: input.scheduledAt,
      orderTokenJti: input.orderTokenJti,
      // Canonical: basket economics only. The Digital Payment Convenience
      // Fee is never embedded here (PD-01, rail-only).
      totalAmountCents: economics.totalCents,
      depositCents: economics.depositCents,
      paymentMethod: input.paymentMethod ?? 'CASH',
      paymentStatus: 'PENDING',
      status: input.status ?? 'ACTIVE',
      orderSource: input.orderSource,
      paymentReference: input.paymentReference,
      notes: input.notes,
      isPaid: false,
      items: {
        create: input.items.map(item => {
          const unitPrice = ctx.menuItems.get(item.menuItemId)!.priceCents
          return {
            menuItemId: item.menuItemId,
            quantity: item.quantity,
            unitPriceCents: unitPrice,
            totalPriceCents: unitPrice * item.quantity,
            instructions: item.notes
              ? { notes: [item.notes], source: input.orderSource }
              : undefined,
            instructionTags: item.instructionTags || [],
          }
        }),
      },
      ...input.extraData,
    },
    include: input.include ?? { items: { include: { menuItem: true } } },
  }) as unknown as I extends Prisma.SaleInclude
    ? Prisma.SaleGetPayload<{ include: I }>
    : CreatedOrder['sale']

  return { sale, economics }
}
