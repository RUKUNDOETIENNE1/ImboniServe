/**
 * QR Order Service
 * Handles QR and remote order creation with server-side pricing and fee calculation
 */

import { prisma } from '@/lib/prisma';
import { OrderSource } from '@prisma/client';
import type { Prisma } from '@prisma/client';
import { priceBasket, createOrder as engineCreateOrder } from '@/lib/order-engine';
import type { OrderEconomics } from '@/lib/order-engine';

export interface OrderItem {
  menuItemId: string;
  quantity: number;
  notes?: string;
  instructionTags?: string[];
}

export interface OrderPricing {
  subtotalCents: number;
  platformFeeCents: number;
  vatCents: number;
  totalCents: number;
  depositCents: number;
  remainingCents: number;
  taxMode: 'INCLUSIVE' | 'EXCLUSIVE';
  taxRate: number;
}

export interface CreateOrderInput {
  branchId: string;
  tableId?: string;
  tableSessionId?: string;
  participantId?: string;
  items: OrderItem[];
  orderSource: OrderSource;
  scheduledAt?: Date;
  customerPhone?: string;
  customerName?: string;
  paymentMethod: 'CASH' | 'MTN_MOBILE_MONEY' | 'AIRTEL_MONEY' | 'BANK_TRANSFER' | 'WEB' | 'DIGITAL' | 'OTHER';
  orderTokenJti?: string;
}

/**
 * Calculate order pricing (no customer-facing platform fee)
 * Business commission (5%) is deducted at payout/settlement level
 * Supports INCLUSIVE and EXCLUSIVE tax modes
 */
export async function calculateOrderPricing(
  branchId: string,
  items: OrderItem[],
  paymentMethod: 'CASH' | 'MTN_MOBILE_MONEY' | 'AIRTEL_MONEY' | 'BANK_TRANSFER' | 'WEB' | 'DIGITAL' | 'OTHER',
  isRemote: boolean,
  requireDeposit: boolean,
  depositPercent: number = 50,
  taxMode?: 'INCLUSIVE' | 'EXCLUSIVE',
  taxRate?: number
): Promise<OrderPricing> {
  // Canonical Order Engine (G2-C): tax mode/rate and currency come from the
  // authoritative Business record, not caller-supplied parameters.
  const economics = await priceBasket({
    businessId: branchId,
    items,
    requireAvailableItems: true,
    requireDeposit: isRemote && requireDeposit,
    depositPercent,
  });

  return {
    subtotalCents: economics.subtotalCents,
    platformFeeCents: economics.orderFeeCents,
    vatCents: economics.taxCents,
    totalCents: economics.totalCents,
    depositCents: economics.depositCents,
    remainingCents: economics.remainingCents,
    taxMode: economics.taxMode,
    taxRate: economics.taxRate
  };
}

/**
 * Check slot capacity for scheduled orders
 */
export async function checkSlotCapacity(
  branchId: string,
  scheduledAt: Date,
  slotDurationMinutes: number,
  maxOrdersPerSlot: number,
  db: Prisma.TransactionClient | typeof prisma = prisma
): Promise<{ available: boolean; currentCount: number }> {
  const now = new Date();
  const holdCutoff = new Date(now.getTime() - 15 * 60 * 1000);
  const slotStart = new Date(scheduledAt);
  slotStart.setMinutes(Math.floor(slotStart.getMinutes() / slotDurationMinutes) * slotDurationMinutes);
  
  const slotEnd = new Date(slotStart);
  slotEnd.setMinutes(slotEnd.getMinutes() + slotDurationMinutes);
  
  const currentCount = await db.sale.count({
    where: {
      businessId: branchId,
      orderSource: 'QR_REMOTE',
      scheduledAt: {
        gte: slotStart,
        lt: slotEnd
      },
      OR: [
        { paymentStatus: { in: ['PAID', 'COMPLETED'] } },
        { AND: [{ paymentStatus: 'PENDING' }, { createdAt: { gte: holdCutoff } }] }
      ]
    }
  });
  
  return {
    available: currentCount < maxOrdersPerSlot,
    currentCount
  };
}

/**
 * Create draft order
 */
export async function createDraftOrder(
  input: CreateOrderInput,
  pricing: OrderPricing,
  db: Prisma.TransactionClient | typeof prisma = prisma
): Promise<{ saleId: string; orderNumber: string }> {
  // Get or create customer if phone provided (channel-specific upsert stays
  // with the QR adapter; the engine persists the resolved customerId).
  let customerId: string | undefined;
  if (input.customerPhone) {
    const customer = await db.customer.upsert({
      where: {
        businessId_phone: {
          businessId: input.branchId,
          phone: input.customerPhone
        }
      },
      create: {
        businessId: input.branchId,
        phone: input.customerPhone,
        name: input.customerName || 'QR Customer'
      },
      update: {
        name: input.customerName || undefined
      }
    });
    customerId = customer.id;
  }

  // Canonical Order Engine (G2-C): Sale + SaleItems created with basket
  // economics — pricing computed by the caller's priceBasket() is reused.
  const precomputed: OrderEconomics = {
    itemsCents: pricing.taxMode === 'INCLUSIVE' ? pricing.totalCents : pricing.subtotalCents,
    discountCents: 0,
    orderFeeCents: pricing.platformFeeCents,
    subtotalCents: pricing.subtotalCents,
    taxCents: pricing.vatCents,
    totalCents: pricing.totalCents,
    depositCents: pricing.depositCents,
    remainingCents: pricing.remainingCents,
    taxMode: pricing.taxMode,
    taxRate: pricing.taxRate,
    currency: '',
  };

  const { sale } = await engineCreateOrder(
    {
      businessId: input.branchId,
      items: input.items,
      orderSource: input.orderSource,
      paymentMethod: input.paymentMethod === 'DIGITAL' ? 'WEB' : 'CASH',
      status: 'ACTIVE',
      customerId,
      customerPhone: input.customerPhone,
      customerName: input.customerName,
      tableId: input.tableId,
      tableSessionId: input.tableSessionId,
      participantId: input.participantId,
      scheduledAt: input.scheduledAt,
      orderTokenJti: input.orderTokenJti,
      requireAvailableItems: true,
      precomputed,
    },
    db
  );

  return {
    saleId: sale.id,
    orderNumber: sale.orderNumber
  };
}

/**
 * Get next available time slots
 */
export async function getAvailableSlots(
  branchId: string,
  startTime: Date,
  slotCount: number = 6
): Promise<Array<{ time: Date; available: boolean; currentCount: number }>> {
  const business = await prisma.business.findUnique({
    where: { id: branchId },
    select: {
      slotDurationMinutes: true,
      maxRemoteOrdersPerSlot: true
    }
  });
  
  if (!business) {
    throw new Error('Business not found');
  }
  
  const slots = [];
  let currentTime = new Date(startTime);
  
  for (let i = 0; i < slotCount; i++) {
    const capacity = await checkSlotCapacity(
      branchId,
      currentTime,
      business.slotDurationMinutes,
      business.maxRemoteOrdersPerSlot
    );
    
    slots.push({
      time: new Date(currentTime),
      available: capacity.available,
      currentCount: capacity.currentCount
    });
    
    currentTime = new Date(currentTime.getTime() + business.slotDurationMinutes * 60000);
  }
  
  return slots;
}
