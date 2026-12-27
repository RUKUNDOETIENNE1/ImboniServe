import type { NextApiRequest, NextApiResponse } from 'next';
import { prisma } from '@/lib/prisma';
import { validateAccessToken } from '@/lib/services/qr-token.service';
import jwt from 'jsonwebtoken';
import { calculateOrderPricing, createDraftOrder, checkSlotCapacity } from '@/lib/services/qr-order.service';
import { IremboPayService } from '@/lib/services/irembopay.service';
import type { InvoiceResponse } from '@/lib/services/irembopay.service';
import { withRateLimit } from '@/lib/middleware/withRateLimit';
import { Prisma } from '@prisma/client';
import { formatDateTimeRW } from '@/utils/datetimeRW';
import { z } from 'zod';
import { logger } from '@/lib/logger';
import { IdempotencyService } from '@/lib/services/idempotency.service';
import { normalizePhone } from '@/lib/utils/phone';

// An idempotency lock younger than this may belong to a live request — never
// release it. Older locks are treated as stale (crashed/rolled-back attempt).
const IDEMPOTENCY_STALE_MS = 2 * 60 * 1000;
const DRAFT_ENDPOINT = '/api/public/order/draft';
// Exact messages thrown by validateAccessToken — substring matching on
// 'token' would misclassify Prisma/schema errors (OrderToken, sessionToken)
// as auth failures.
const TOKEN_ERROR_MESSAGES = new Set([
  'invalid token signature',
  'token expired',
  'token not found',
  'token already used',
]);

async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  // Hoisted for the catch block: needed to resolve duplicate-order lookups
  // when token consumption fails after the order was already committed.
  let orderAccessToken: string | undefined;
  // Business that validated the token — scopes duplicate-order recovery so a
  // jti can never resolve another tenant's sale.
  let orderBusinessId: string | undefined;
  // True when this request created the IdempotencyKey row — used to release
  // the lock if the request fails so retries are not blocked for 24h.
  let idempotencyLockHeld = false;
  // Primary key of the IdempotencyKey row this request locked. Binds the
  // in-transaction saleId stamp and the failure-path release to the exact
  // row, so a concurrent request's fresh re-lock of the same key is never
  // stamped or deleted by this request.
  let idempotencyRowId: string | null = null;

  try {
    // Validate request body with Zod
    const draftOrderSchema = z.object({
      accessToken: z.string().min(10),
      items: z.array(z.object({
        menuItemId: z.string().cuid(),
        quantity: z.number().int().positive().max(100),
        notes: z.string().max(500).optional(),
        instructionTags: z.array(z.string()).max(10).optional()
      })).min(1).max(50),
      // Canonical order-mode vocabulary is 'invenue' | 'preorder' | 'pickup'
      // (qr-generator.service.ts, /api/public/order/link, token.ts, order page).
      // 'dine-in' is kept as a backward-compatible alias for in-venue orders.
      mode: z.enum(['invenue', 'dine-in', 'preorder', 'pickup']).optional(),
      scheduledAt: z.string().datetime().optional(),
      phone: z.string().optional(),
      customerName: z.string().max(100).optional(),
      postId: z.string().cuid().optional(),
      tableSessionId: z.string().cuid().optional(),
      participantId: z.string().cuid().optional(),
      branchId: z.string().cuid().optional(),
      // 'WEB' removed for launch (G1): it routed to the parked IremboPay
      // provider. Reintroduce with the InTouch checkout wiring in G3.
      paymentMethod: z.enum(['CASH', 'MTN_MOBILE_MONEY', 'AIRTEL_MONEY', 'BANK_TRANSFER', 'OTHER']).optional(),
      sessionToken: z.string().optional(),
      idempotencyKey: z.string().optional()
    });

    const validatedBody = draftOrderSchema.parse(req.body);
    const { accessToken, items, mode, scheduledAt, phone, customerName, postId, tableSessionId, participantId, paymentMethod, sessionToken, idempotencyKey } = validatedBody;
    orderAccessToken = accessToken;

    // Validate access token
    const claims = await validateAccessToken(accessToken, req.body.branchId || '');
    
    // Get business configuration
    const business = await prisma.business.findUnique({
      where: { id: claims.branchId },
      select: {
        id: true,
        name: true,
        enableQRInVenue: true,
        enableQRRemote: true,
        requireDepositRemote: true,
        defaultDepositPercent: true,
        maxRemoteOrdersPerSlot: true,
        slotDurationMinutes: true,
        taxMode: true,
        taxRate: true,
        currency: true
      }
    });

    if (!business) {
      return res.status(404).json({ error: 'Business not found' });
    }
    orderBusinessId = business.id;

    // Idempotency check
    if (idempotencyKey) {
      // Canonical order payload only — volatile fields (accessToken,
      // sessionToken, idempotencyKey) must not take part in the
      // same-request comparison or a legitimate retry would look "different".
      const idempotencyPayload = {
        items, mode, scheduledAt, phone, customerName, paymentMethod,
      }
      const idempotencyCheck = await IdempotencyService.checkAndLock(
        idempotencyKey,
        business.id,
        DRAFT_ENDPOINT,
        idempotencyPayload
      )

      // Resolve a saleId stamped on the idempotency row to the committed
      // order, scoped to this business — never another tenant's sale.
      // Returns the 409 response, or null when no such sale exists here.
      const recoverCommittedOrder = async (saleId: string) => {
        const committed = await prisma.sale.findFirst({
          where: { id: saleId, businessId: business.id },
          select: { id: true, orderNumber: true },
        })
        if (!committed) return null
        return res.status(409).json({
          error: 'This order was already submitted',
          code: 'DUPLICATE_ORDER',
          orderId: committed.id,
          orderNumber: committed.orderNumber,
        })
      }

      if (idempotencyCheck.isNew) {
        idempotencyLockHeld = true
        idempotencyRowId = idempotencyCheck.rowId ?? null
      } else if (idempotencyCheck.inFlight) {
        // Recovery: the in-flight attempt may have committed its Sale — the
        // transaction also stamps saleId onto this row, so the link survives
        // fresh access tokens/jtis (guest retries mint new tokens). Return
        // the committed order instead of a stuck 409.
        if (idempotencyCheck.saleId) {
          const recovered = await recoverCommittedOrder(idempotencyCheck.saleId)
          if (recovered) return recovered
        }
        // No committed sale on the row. Only recover the lock once it is
        // provably stale — a live request legitimately holds it for the
        // duration of pricing + transaction + invoice creation, and releasing
        // an active lock could allow a duplicate order.
        const staleBefore = new Date(Date.now() - IDEMPOTENCY_STALE_MS);
        const lockedAt = idempotencyCheck.createdAt
          ? new Date(idempotencyCheck.createdAt).getTime()
          : Date.now();
        if (lockedAt >= staleBefore.getTime()) {
          return res
            .status(idempotencyCheck.existingResponse?.statusCode ?? 409)
            .json(idempotencyCheck.existingResponse?.body ?? { error: 'Request is being processed' })
        }
        // Conditional delete: key + business + endpoint + saleId null +
        // createdAt < staleBefore, evaluated atomically by the database. If a
        // concurrent transaction stamps (and commits) the row while this
        // delete waits on its row lock, the predicate stops matching and
        // zero rows are deleted.
        const released = await IdempotencyService.release(
          idempotencyKey, business.id, DRAFT_ENDPOINT, { olderThan: staleBefore }
        )
        if (released === 0) {
          // Lost the race (or the row changed). Never create a replacement
          // lock or retry blindly — re-read and recover what actually exists.
          const current = await IdempotencyService.find(idempotencyKey, business.id, DRAFT_ENDPOINT)
          // find() bypasses checkAndLock's canonical payload comparison —
          // verify payload identity before replaying a stored response or
          // recovering an order, exactly as checkAndLock would have.
          if (current && !IdempotencyService.payloadsMatch(current.requestBody, idempotencyPayload)) {
            return res.status(409).json({ error: 'Idempotency key was already used with a different request' })
          }
          if (current?.saleId) {
            const recovered = await recoverCommittedOrder(current.saleId)
            if (recovered) return recovered
          }
          if (current?.responseBody && current.statusCode) {
            return res.status(current.statusCode).json(current.responseBody as any)
          }
          return res.status(409).json({ error: 'Request is being processed' })
        }
        const retryCheck = await IdempotencyService.checkAndLock(
          idempotencyKey,
          business.id,
          DRAFT_ENDPOINT,
          idempotencyPayload
        )
        if (retryCheck.isNew) {
          idempotencyLockHeld = true
          idempotencyRowId = retryCheck.rowId ?? null
        } else if (retryCheck.inFlight && retryCheck.saleId) {
          // A racer stamped and committed on the re-created row — recover
          // its order rather than returning a generic processing response.
          const recovered = await recoverCommittedOrder(retryCheck.saleId)
          if (recovered) return recovered
          return res.status(409).json({ error: 'Request is being processed' })
        } else if (retryCheck.existingResponse) {
          return res
            .status(retryCheck.existingResponse.statusCode)
            .json(retryCheck.existingResponse.body)
        } else {
          return res.status(409).json({ error: 'Request is being processed' })
        }
      } else if (idempotencyCheck.existingResponse) {
        return res
          .status(idempotencyCheck.existingResponse.statusCode)
          .json(idempotencyCheck.existingResponse.body)
      } else {
        // Unknown non-new state — fail closed rather than proceed unlocked.
        return res.status(409).json({ error: 'Request is being processed' })
      }
    }

    // Release the idempotency lock on any non-201 exit. The client derives
    // the key deterministically from the order payload, so a poisoned lock
    // (e.g. after OTP verification or a transient slot/DB failure) would
    // block the customer from resubmitting the same order for 24h.
    if (idempotencyKey && idempotencyLockHeld && idempotencyRowId) {
      let sentStatus = 200;
      const origStatus = res.status.bind(res);
      res.status = ((code: number) => {
        sentStatus = code;
        return origStatus(code);
      }) as typeof res.status;
      res.on('finish', () => {
        if (sentStatus !== 201) {
          // Bound to the exact row this request locked: if a racer stale-
          // released it and re-locked the same key, the new row has a
          // different id and is never touched by this release.
          void IdempotencyService.release(idempotencyKey, business.id, DRAFT_ENDPOINT, { rowId: idempotencyRowId ?? undefined });
        }
      });
    }

    // Validate order source
    const isRemote = mode === 'preorder' || mode === 'pickup';
    if (isRemote && !business.enableQRRemote) {
      return res.status(403).json({ error: 'Remote ordering not enabled' });
    }
    if (!isRemote && !business.enableQRInVenue) {
      return res.status(403).json({ error: 'In-venue QR ordering not enabled' });
    }

    const phoneE164 = phone ? normalizePhone(phone) : undefined;
    if (isRemote) {
      if (!phoneE164) {
        return res.status(400).json({ error: 'Phone is required for remote orders' });
      }
      const customer = await prisma.customer.findUnique({
        where: { businessId_phone: { businessId: business.id, phone: phoneE164 } },
        select: { phoneVerified: true }
      });
      if (!customer || !customer.phoneVerified) {
        return res.status(403).json({ error: 'Phone not verified. Please complete OTP verification.' });
      }
    }

    // Calculate pricing (outside transaction)
    const pricing = await calculateOrderPricing(
      business.id,
      items,
      'DIGITAL', // Always digital for QR orders
      isRemote,
      business.requireDepositRemote,
      business.defaultDepositPercent,
      business.taxMode,
      business.taxRate
    );
    // Transactional slot locking + sale & transaction creation
    const amountToCharge = pricing.depositCents > 0 ? pricing.depositCents : pricing.totalCents;
    let saleId: string, orderNumber: string, paymentTransactionId: string;

    const runOnce = async () => {
      return await prisma.$transaction(async (tx) => {
        // Atomically consume the single-use order token inside the transaction.
        // A concurrent or replayed request loses the race here and the whole
        // order rolls back — the token can never mint two sales.
        const consumed = await tx.orderToken.updateMany({
          where: { jti: claims.jti, used: false },
          data: { used: true, usedAt: new Date() },
        });
        if (consumed.count !== 1) {
          throw new Error('TOKEN_ALREADY_USED');
        }

        // Capacity enforcement within transaction for scheduled remote orders
        if (scheduledAt && isRemote) {
          const scheduledDate = new Date(scheduledAt);
          const capacity = await checkSlotCapacity(
            business.id,
            scheduledDate,
            business.slotDurationMinutes,
            business.maxRemoteOrdersPerSlot,
            tx
          );
          if (!capacity.available) {
            throw new Error('SLOT_FULL');
          }
        }

        const selectedPaymentMethod = paymentMethod || 'CASH';
        
        const created = await createDraftOrder(
          {
            branchId: business.id,
            tableId: claims.tableId,
            tableSessionId: tableSessionId || undefined,
            participantId: participantId || undefined,
            items,
            orderSource: isRemote ? 'QR_REMOTE' : 'QR_IN_VENUE',
            scheduledAt: scheduledAt ? new Date(scheduledAt) : undefined,
            customerPhone: phoneE164,
            customerName,
            paymentMethod: selectedPaymentMethod,
            orderTokenJti: claims.jti
          },
          pricing,
          tx
        );

        // Stamp the committed Sale onto THIS request's idempotency row inside
        // the same transaction — atomic with the order, so a post-commit
        // crash still lets a retry recover it via the in-flight recovery
        // path above. The predicate binds row id + key + business + endpoint
        // + saleId:null: if a stale-lock racer already recreated the row and
        // stamped its own sale, this request must roll back rather than
        // commit a second order for the same key — and it can never stamp a
        // row owned by another tenant or endpoint.
        if (idempotencyKey && idempotencyLockHeld) {
          const stamped = await tx.idempotencyKey.updateMany({
            where: {
              id: idempotencyRowId as string,
              key: idempotencyKey,
              businessId: business.id,
              endpoint: DRAFT_ENDPOINT,
              saleId: null,
            },
            data: { saleId: created.saleId },
          })
          if (stamped.count !== 1) {
            throw new Error('IDEMPOTENCY_KEY_CONFLICT')
          }
        }

        // Handle seat session if provided
        if (sessionToken) {
          const seatSession = await tx.seatSession.findUnique({
            where: { sessionToken }
          });

          if (!seatSession) {
            throw new Error('INVALID_SEAT_SESSION');
          }

          if (seatSession.state !== 'locked') {
            throw new Error('SEAT_NOT_LOCKED');
          }

          if (seatSession.lockExpiresAt < new Date()) {
            throw new Error('SEAT_LOCK_EXPIRED');
          }

          // Transition seat to occupied
          await tx.seatSession.update({
            where: { id: seatSession.id },
            data: {
              state: 'occupied',
              occupiedAt: new Date(),
              participantId: participantId || null,
              tableSessionId: tableSessionId || null
            }
          });

          // Link sale to seat
          await tx.sale.update({
            where: { id: created.saleId },
            data: { seatId: seatSession.seatId }
          });
        }

        const isManualPayment = ['CASH', 'MTN_MOBILE_MONEY', 'AIRTEL_MONEY', 'BANK_TRANSFER', 'OTHER'].includes(selectedPaymentMethod);
        // PaymentGateway enum: MTN/Airtel MoMo methods both map to MOBILE_MONEY
        const gateway = isManualPayment 
          ? (selectedPaymentMethod === 'CASH' ? 'CASH' : selectedPaymentMethod === 'BANK_TRANSFER' ? 'BANK_TRANSFER' : selectedPaymentMethod === 'OTHER' ? 'CASH' : 'MOBILE_MONEY')
          : 'IREMBO_PAY';
        
        const pt = await tx.paymentTransaction.create({
          data: {
            businessId: business.id,
            invoiceNumber: `INV-${created.orderNumber}`,
            transactionId: `TXN-${Date.now()}`,
            gateway: gateway as any,
            paymentMethod: selectedPaymentMethod as any,
            status: 'PENDING',
            amountCents: amountToCharge,
            currency: business.currency,
            vatAmountCents: pricing.vatCents,
            exVatAmountCents: pricing.subtotalCents,
            gatewayFeeEstimatedCents: isManualPayment ? 0 : Math.round(amountToCharge * 0.0342),
            platformFeeCents: 0,
            netToBusinessCents: isManualPayment ? amountToCharge : amountToCharge - Math.round(amountToCharge * 0.0342),
            payerPhone: phoneE164,
            payerName: customerName
          }
        });

        await tx.sale.update({ where: { id: created.saleId }, data: { paymentTransactionId: pt.id } });

        return { saleId: created.saleId, orderNumber: created.orderNumber, paymentTransactionId: pt.id };
      }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    };

    try {
      const result = await runOnce();
      saleId = result.saleId;
      orderNumber = result.orderNumber;
      paymentTransactionId = result.paymentTransactionId;
    } catch (err: any) {
      const msg = String(err?.message || '');
      if (msg.includes('could not serialize') || msg.includes('deadlock') || msg.includes('P2034')) {
        console.warn('[SlotLock] serialization failure; retrying once');
        try {
          const result = await runOnce();
          saleId = result.saleId;
          orderNumber = result.orderNumber;
          paymentTransactionId = result.paymentTransactionId;
        } catch (err2: any) {
          if (String(err2?.message).includes('SLOT_FULL')) {
            return res.status(409).json({ error: 'Time slot full' });
          }
          // Any other retry failure — including TOKEN_ALREADY_USED when a
          // concurrent request won the token race — must reach the outer
          // catch for proper classification and duplicate-order resolution.
          // Never mislabel it as "slot filled".
          throw err2;
        }
      } else if (msg.includes('SLOT_FULL')) {
        return res.status(409).json({ error: 'Time slot full' });
      } else if (msg.includes('INVALID_SEAT_SESSION')) {
        return res.status(400).json({ error: 'Invalid seat session' });
      } else if (msg.includes('SEAT_NOT_LOCKED')) {
        return res.status(400).json({ error: 'Seat is not locked' });
      } else if (msg.includes('SEAT_LOCK_EXPIRED')) {
        return res.status(400).json({ error: 'Your seat reservation has expired. Please select a seat again.', code: 'SEAT_LOCK_EXPIRED' });
      } else {
        throw err;
      }
    }

    // Create IremboPay invoice only for online payment method.
    // PARKED (G1): 'WEB' is no longer an accepted paymentMethod, so this
    // block is unreachable — preserved as the seam where G3 wires InTouch.
    let invoice: InvoiceResponse | null = null;
    const selectedPaymentMethod = paymentMethod || 'CASH';
    const requiresOnlinePayment = selectedPaymentMethod === 'WEB';
    
    if (requiresOnlinePayment) {
      try {
        invoice = await IremboPayService.createInvoice({
          businessId: business.id,
          subscriptionId: 'QR_ORDER',
          amountCents: amountToCharge,
          description: `Order ${orderNumber} - ${business.name}`,
          customer: {
            name: customerName || 'Customer',
            phoneNumber: phoneE164
          },
          language: 'EN'
        });

        // Update payment transaction with payment link
        await prisma.paymentTransaction.update({
          where: { id: paymentTransactionId },
          data: {
            invoiceNumber: invoice.invoiceNumber,
            paymentLinkUrl: invoice.paymentLinkUrl,
            expiryAt: invoice.expiryAt ? new Date(invoice.expiryAt) : null
          }
        });
      } catch (e) {
        console.warn('Irembo invoice creation skipped/fallback (likely missing sandbox credentials):', e);
      }
    }

    // Post attribution — if order came from a feed post CTA
    if (postId && typeof postId === 'string') {
      try {
        await (prisma as any).postAttribution.create({
          data: {
            postId,
            businessId: business.id,
            orderId: saleId,
            channel: 'WEB',
            attributedAt: new Date()
          }
        });
      } catch (attrErr) {
        logger.warn('Failed to record post-order attribution', { error: attrErr, saleId, businessId: business.id });
      }
    }

    // Referral tracking — award welcome bonus and track commission
    if (phoneE164) {
      try {
        const { ReferralTrackingTierService } = await import('@/lib/services/referral-tracking-tier.service')
        
        // Get customer
        const customer = await prisma.customer.findUnique({
          where: { businessId_phone: { businessId: business.id, phone: phoneE164 } }
        })

        if (customer) {
          // Check for referral cookie
          const referralCode = req.cookies['referral_code']
          
          // Check if this is customer's first order
          const previousOrders = await prisma.sale.count({
            where: {
              customerId: customer.id,
              id: { not: saleId }
            }
          })

          const isFirstOrder = previousOrders === 0

          // Award welcome bonus on first order
          if (isFirstOrder && referralCode) {
            const ipAddress = (req.headers['x-forwarded-for'] as string)?.split(',')[0] || req.socket.remoteAddress
            const deviceId = req.cookies['device_id']

            await ReferralTrackingTierService.awardWelcomeBonus({
              customerId: customer.id,
              phone: phoneE164,
              referralCode,
              ipAddress,
              deviceId
            })
          }

        }
      } catch (refErr) {
        logger.warn('Failed to process referral tracking', { error: refErr, saleId, businessId: business.id, phone: phoneE164 })
        // Don't fail the order if referral tracking fails
      }
    }

    // Calculate ETA
    const eta = isRemote && scheduledAt 
      ? formatDateTimeRW(scheduledAt, 'en')
      : '15-20 minutes';

    const response = {
      orderId: saleId,
      orderNumber,
      paymentTransactionId,
      paymentMethod: selectedPaymentMethod,
      paymentLinkUrl: invoice ? invoice.paymentLinkUrl : null,
      // WEB (parked) payment required an IremboPay payment link; unreachable
      // since G1 removed WEB from accepted methods. Manual methods still flag
      // manual staff confirmation so no customer hits a dead-end payment path.
      requiresManualConfirmation:
        ['CASH', 'MTN_MOBILE_MONEY', 'AIRTEL_MONEY', 'BANK_TRANSFER', 'OTHER'].includes(selectedPaymentMethod)
        || (selectedPaymentMethod === 'WEB' && !invoice?.paymentLinkUrl),
      momoInitiationUrl: ['MTN_MOBILE_MONEY', 'AIRTEL_MONEY'].includes(selectedPaymentMethod) ? '/api/payments/momo/initiate' : null,
      summary: {
        subtotalCents: pricing.subtotalCents,
        platformFeeCents: pricing.platformFeeCents,
        vatCents: pricing.vatCents,
        totalCents: pricing.totalCents,
        depositCents: pricing.depositCents,
        remainingCents: pricing.remainingCents,
        taxMode: pricing.taxMode,
        taxRate: pricing.taxRate,
        currency: business.currency,
        items: items.map(item => ({
          menuItemId: item.menuItemId,
          quantity: item.quantity,
          notes: item.notes
        }))
      },
      eta,
      scheduledAt: scheduledAt || null,
      slotAvailable: true
    };
    
    // Store idempotency response — scoped so it can only land on this
    // business's row for this endpoint.
    if (idempotencyKey) {
      await IdempotencyService.storeResponse(idempotencyKey, 201, response, { businessId: business.id, endpoint: DRAFT_ENDPOINT })
    }
    
    return res.status(201).json(response);
  } catch (error: any) {
    console.error('Error creating draft order:', error);

    const msg = String(error?.message || '');

    // Lost the idempotency-stamp race: another request for the same key
    // committed first and this transaction rolled back (token unconsumed).
    // A retry recovers the winner's order via DUPLICATE_ORDER.
    if (msg === 'IDEMPOTENCY_KEY_CONFLICT') {
      return res.status(409).json({ error: 'Request is being processed', code: 'IDEMPOTENCY_CONFLICT' });
    }

    if (error instanceof z.ZodError) {
      return res.status(400).json({ error: 'Invalid request', details: error.issues });
    }

    // Token already consumed: a retry of a committed order. Report it as a
    // duplicate rather than a generic auth failure so the client can resolve
    // the existing order instead of showing an error for a successful submit.
    if (msg === 'TOKEN_ALREADY_USED' || msg.includes('Token already used')) {
      try {
        const jti = (jwt.decode(orderAccessToken || '') as any)?.jti;
        // Scope to the token's owning business. orderBusinessId is unset when
        // validateAccessToken throws early (e.g. 'Token already used' is
        // checked before the branch match), so fall back to the OrderToken
        // record's branchId — jti is globally unique, branchId is authoritative.
        let scopeBusinessId = orderBusinessId;
        if (!scopeBusinessId && jti) {
          const tokenRecord = await prisma.orderToken
            .findUnique({ where: { jti }, select: { branchId: true } })
            .catch(() => null);
          scopeBusinessId = tokenRecord?.branchId;
        }
        const existing = jti
          ? await prisma.sale.findFirst({
              where: {
                orderTokenJti: jti,
                ...(scopeBusinessId ? { businessId: scopeBusinessId } : {}),
              },
              select: { id: true, orderNumber: true },
            })
          : null;
        if (existing) {
          return res.status(409).json({
            error: 'This order was already submitted',
            code: 'DUPLICATE_ORDER',
            orderId: existing.id,
            orderNumber: existing.orderNumber,
          });
        }
      } catch (lookupErr) {
        console.error('Duplicate-order lookup failed:', lookupErr);
      }
      return res.status(401).json({ error: 'Invalid or expired order token' });
    }

    // Generic client-safe errors only — raw driver/Prisma messages can embed
    // query arguments (customer phone, address, internal ids) and must never
    // reach anonymous callers. Full detail stays in server logs above.
    if (msg.includes('Branch mismatch')) {
      return res.status(401).json({ error: 'Invalid or expired order token' });
    }

    // Exact-match allowlist: only messages thrown by validateAccessToken.
    // Substring matching would misclassify Prisma/schema errors that happen
    // to contain 'token' (OrderToken, sessionToken) as auth failures.
    if (TOKEN_ERROR_MESSAGES.has(msg.toLowerCase())) {
      return res.status(401).json({ error: 'Invalid or expired order token' });
    }

    if (msg.includes('not found') || msg.includes('unavailable')) {
      return res.status(400).json({ error: 'Some requested items are no longer available', code: 'ORDER_REJECTED' });
    }

    return res.status(500).json({ error: 'Internal server error' });
  }
}

export default withRateLimit(handler, { windowMs: 60 * 1000, maxRequests: 5 });
