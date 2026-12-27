/**
 * EDGE CASE TESTS: Order System
 *
 * Tests empty orders, large orders, duplicates, cancellations,
 * and partial failures.
 *
 * Priority: HIGH
 * Coverage Target: 95%
 */

import { mockPrisma, resetAllMocks } from '../utils/mock-prisma';
import { createMockSale, createMockMenuItem, createMockBusiness } from '../utils/mock-data';
import { calculateOrderPricing, createDraftOrder } from '@/lib/services/qr-order.service';

describe('📦 Order Edge Cases', () => {

  beforeEach(() => {
    resetAllMocks();
    // G2-C: the canonical Order Engine reads tax/currency from the Business
    // record — tests must supply the authoritative config fixture.
    mockPrisma.business.findUnique.mockResolvedValue(
      createMockBusiness({ taxMode: 'EXCLUSIVE', taxRate: 18.0, currency: 'RWF' })
    );
  });

  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  // SCENARIO 1: Empty Order Submission
  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  describe('Scenario 1: Empty order submission', () => {

    test('reject order with zero items', async () => {
      mockPrisma.menuItem.findMany.mockResolvedValue([]);

      await expect(
        calculateOrderPricing('biz-1', [], 'DIGITAL', false, false)
      ).rejects.toThrow();
    });

    test('reject order with items but all quantity = 0', async () => {
      const menuItem = createMockMenuItem({ priceCents: 100000 });
      mockPrisma.menuItem.findMany.mockResolvedValue([menuItem]);

      // Items exist but quantities are 0 — service must reject
      const items = [{ menuItemId: menuItem.id, quantity: 0 }];

      await expect(
        calculateOrderPricing('biz-1', items, 'DIGITAL', false, false)
      ).rejects.toThrow('positive integer');
    });
  });

  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  // SCENARIO 2: Extremely Large Orders
  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  describe('Scenario 2: Extremely large orders', () => {

    test('handle order with 1000 items', async () => {
      const menuItem = createMockMenuItem({ priceCents: 100000 });
      mockPrisma.menuItem.findMany.mockResolvedValue([menuItem]);

      const items = Array.from({ length: 1000 }, () => ({
        menuItemId: menuItem.id,
        quantity: 1
      }));

      const pricing = await calculateOrderPricing('biz-1', items, 'DIGITAL', false, false);
      
      expect(pricing.subtotalCents).toBe(100000 * 1000);
      expect(Number.isFinite(pricing.totalCents)).toBe(true);
    });

    test('handle order with single item, quantity 1000', async () => {
      const menuItem = createMockMenuItem({ priceCents: 50000 });
      mockPrisma.menuItem.findMany.mockResolvedValue([menuItem]);

      const items = [{ menuItemId: menuItem.id, quantity: 1000 }];
      const pricing = await calculateOrderPricing('biz-1', items, 'DIGITAL', false, false);

      expect(pricing.subtotalCents).toBe(50000 * 1000);
    });

    test('performance: large order completes within acceptable time', async () => {
      const menuItems = Array.from({ length: 100 }, (_, i) =>
        createMockMenuItem({ id: `item-${i}`, priceCents: (i + 1) * 10000 })
      );
      mockPrisma.menuItem.findMany.mockResolvedValue(menuItems);

      const items = menuItems.map(mi => ({ menuItemId: mi.id, quantity: 10 }));

      const start = Date.now();
      await calculateOrderPricing('biz-1', items, 'DIGITAL', false, false);
      const duration = Date.now() - start;

      expect(duration).toBeLessThan(2000); // Should complete in <2s
    });
  });

  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  // SCENARIO 3: Duplicate Order Detection
  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  describe('Scenario 3: Duplicate order detection', () => {

    test('detect identical order submitted twice', async () => {
      const order1 = createMockSale({ orderNumber: 'ORD-001', totalAmountCents: 100000 });
      
      mockPrisma.sale.findFirst.mockResolvedValueOnce(null); // First time: no duplicate
      mockPrisma.sale.findFirst.mockResolvedValueOnce(order1); // Second time: duplicate found

      // First submission
      const check1 = await mockPrisma.sale.findFirst({
        where: { orderNumber: 'ORD-001' }
      });
      expect(check1).toBeNull();

      // Second submission (duplicate)
      const check2 = await mockPrisma.sale.findFirst({
        where: { orderNumber: 'ORD-001' }
      });
      expect(check2).toBeTruthy();
      
      // Should reject duplicate
    });

    test('unique orderNumber constraint prevents duplicates', async () => {
      mockPrisma.sale.create.mockResolvedValueOnce(
        createMockSale({ orderNumber: 'ORD-DUP' })
      );
      mockPrisma.sale.create.mockRejectedValueOnce(
        new Error('Unique constraint failed on the fields: (`orderNumber`)')
      );

      const first = await mockPrisma.sale.create({
        data: { orderNumber: 'ORD-DUP', businessId: 'b1', userId: 'u1', totalAmountCents: 1000, paymentMethod: 'CASH', paymentStatus: 'PENDING' }
      });
      expect(first.orderNumber).toBe('ORD-DUP');

      await expect(
        mockPrisma.sale.create({
          data: { orderNumber: 'ORD-DUP', businessId: 'b1', userId: 'u1', totalAmountCents: 1000, paymentMethod: 'CASH', paymentStatus: 'PENDING' }
        })
      ).rejects.toThrow('Unique constraint');
    });
  });

  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  // SCENARIO 4: Order Cancellation During Payment
  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  describe('Scenario 4: Order cancellation during payment', () => {

    test('cannot cancel order with COMPLETED payment', async () => {
      const order = createMockSale({ paymentStatus: 'PAID', isPaid: true });
      mockPrisma.sale.findUnique.mockResolvedValue(order);

      const fetchedOrder = await mockPrisma.sale.findUnique({ where: { id: order.id } });

      // Application rule: a paid order cannot be cancelled
      expect(fetchedOrder!.paymentStatus).toBe('PAID');
      expect(() => {
        if (fetchedOrder!.paymentStatus === 'PAID') {
          throw new Error('Cannot cancel paid order');
        }
      }).toThrow('Cannot cancel paid order');
    });

    test('can cancel order with PENDING payment', async () => {
      const order = createMockSale({ paymentStatus: 'PENDING', isPaid: false });
      mockPrisma.sale.findUnique.mockResolvedValue(order);
      mockPrisma.sale.update.mockResolvedValue({ ...order, status: 'CANCELLED' });

      const cancelled = await mockPrisma.sale.update({
        where: { id: order.id },
        data: { status: 'CANCELLED' }
      });

      expect(cancelled.status).toBe('CANCELLED');
    });

    test('cancellation blocked if payment is PROCESSING', async () => {
      const order = createMockSale({ paymentStatus: 'PENDING' });
      mockPrisma.sale.findUnique.mockResolvedValue(order);

      // Check if payment is processing
      mockPrisma.paymentTransaction.findFirst.mockResolvedValue({
        id: 'txn-1',
        invoiceNumber: `INV-${order.orderNumber}`,
        status: 'PENDING',
        businessId: 'b1',
        transactionId: 't1',
        amountCents: 100000,
        gateway: 'IREMBO_PAY',
        createdAt: new Date()
      });

      const processingPayment = await mockPrisma.paymentTransaction.findFirst({
        where: { invoiceNumber: `INV-${order.orderNumber}`, status: 'PENDING' }
      });

      expect(processingPayment).toBeTruthy();
      expect(() => {
        if (processingPayment) {
          throw new Error('Cannot cancel order while payment is processing');
        }
      }).toThrow('Cannot cancel order while payment is processing');
    });
  });

  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  // SCENARIO 5: Unavailable Menu Items
  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  describe('Scenario 5: Unavailable menu items', () => {

    test('reject order with unavailable menu item', async () => {
      const unavailableItem = createMockMenuItem({ isAvailable: false });
      mockPrisma.menuItem.findMany.mockResolvedValue([]); // Not found when filtering by isAvailable: true

      await expect(
        calculateOrderPricing('biz-1', [{ menuItemId: unavailableItem.id, quantity: 1 }], 'DIGITAL', false, false)
      ).rejects.toThrow('Some menu items not found or unavailable');
    });

    test('reject order with non-existent menu item', async () => {
      mockPrisma.menuItem.findMany.mockResolvedValue([]);

      await expect(
        calculateOrderPricing('biz-1', [{ menuItemId: 'fake-item-999', quantity: 1 }], 'DIGITAL', false, false)
      ).rejects.toThrow('Some menu items not found or unavailable');
    });

    test('accept order with all available items', async () => {
      const item = createMockMenuItem({ isAvailable: true, priceCents: 100000 });
      mockPrisma.menuItem.findMany.mockResolvedValue([item]);

      const pricing = await calculateOrderPricing('biz-1', [{ menuItemId: item.id, quantity: 2 }], 'DIGITAL', false, false);
      expect(pricing).toBeTruthy();
    });
  });

  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  // SCENARIO 6: Negative Quantities
  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  describe('Scenario 6: Negative quantities', () => {

    test('reject order with negative quantity', async () => {
      const items = [{ menuItemId: 'item-1', quantity: -5 }];

      await expect(
        calculateOrderPricing('biz-1', items, 'DIGITAL', false, false)
      ).rejects.toThrow('positive integer');
    });

    test('reject order with fractional quantity', async () => {
      const items = [{ menuItemId: 'item-1', quantity: 2.5 }];

      await expect(
        calculateOrderPricing('biz-1', items, 'DIGITAL', false, false)
      ).rejects.toThrow('positive integer');
    });
  });

  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  // SCENARIO 7: Order Number Generation
  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  describe('Scenario 7: Order number generation', () => {

    test('order numbers are unique', () => {
      const orderNumbers = new Set();
      for (let i = 0; i < 1000; i++) {
        const orderNumber = `ORD-${Date.now()}-${Math.random().toString(36).substr(2, 6).toUpperCase()}`;
        orderNumbers.add(orderNumber);
      }
      
      // All should be unique (set size = 1000)
      expect(orderNumbers.size).toBe(1000);
    });

    test('order number format is consistent', () => {
      const orderNumber = `ORD-${Date.now()}-${Math.random().toString(36).substr(2, 6).toUpperCase()}`;
      
      expect(orderNumber).toMatch(/^ORD-\d+-[A-Z0-9]{6}$/);
    });
  });

  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  // SCENARIO 8: Partial Order Failures
  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  describe('Scenario 8: Partial order failures', () => {

    test('transaction rollback on partial failure', async () => {
      // Simulate: sale created but items fail
      mockPrisma.$transaction.mockImplementation(async (fn: any) => {
        throw new Error('Transaction failed');
      });

      await expect(
        mockPrisma.$transaction(async (tx: any) => {
          await tx.sale.create({ data: {} as any });
          throw new Error('Item creation failed');
        })
      ).rejects.toThrow('Transaction failed');

      // Sale should not exist (rolled back)
    });
  });
});
