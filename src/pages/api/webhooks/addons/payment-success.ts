import type { NextApiRequest, NextApiResponse } from 'next';
import { prisma } from '@/lib/prisma';
import { upgradeToPro } from '@/lib/services/site-builder-subscription.service';
import { upgradeDiscoveryTier } from '@/lib/services/discovery-subscription.service';
import { purchaseExtraCredits } from '@/lib/services/ai-credit.service';
import { fulfillPurchase } from '@/lib/services/credits/credit-purchase.service';
import { logger } from '@/lib/logger';
import { ensurePaymentLedgerEvent } from '@/lib/services/payment-ledger-events.service';
import { verifyCronAuth } from '@/lib/middleware/cronAuth';
import { claimAddonFulfillment, markAddonActivated, releaseAddonClaim } from '@/lib/services/addon-fulfillment-claim.service';

const log = logger.child({ service: 'addon-webhook' });

/**
 * Internal webhook for add-on payment success.
 * Called after the real provider webhook confirms payment.
 *
 * Security (P0 fix):
 * - Requires Bearer CRON_SECRET (same internal auth as cron endpoints).
 * - Only activates entitlements when the PaymentTransaction is ALREADY
 *   marked SUCCESS by the canonical provider webhook — this endpoint can
 *   never promote a PENDING transaction to SUCCESS.
 * - Idempotent: already-activated transactions return 200 without re-fulfilling.
 */
export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  if (!verifyCronAuth(req)) {
    log.warn('Unauthorized addon payment-success attempt', {
      ip: req.headers['x-forwarded-for'] || req.socket.remoteAddress,
    });
    return res.status(401).json({ error: 'Unauthorized' });
  }

  try {
    const { transactionId, status } = req.body;

    if (status !== 'COMPLETED' && status !== 'SUCCESS') {
      return res.status(200).json({ message: 'Payment not completed yet' });
    }

    // Get transaction details
    const transaction = await prisma.paymentTransaction.findUnique({
      where: { id: transactionId },
      include: {
        business: {
          select: { id: true, name: true }
        }
      }
    });

    if (!transaction) {
      log.error('Transaction not found', { transactionId });
      return res.status(404).json({ error: 'Transaction not found' });
    }

    // Defense-in-depth: entitlement activation requires the canonical
    // provider webhook to have already verified this payment.
    if (transaction.status !== 'SUCCESS') {
      log.warn('Addon activation refused — transaction not verified SUCCESS', {
        transactionId,
        status: transaction.status,
      });
      return res.status(200).json({ message: 'Payment not confirmed by provider webhook' });
    }

    const metadata = transaction.rawRequest as any;

    // Idempotency: never re-fulfill an already-activated add-on
    if (metadata?.activated === true) {
      return res.status(200).json({ success: true, message: 'Add-on already activated' });
    }
    
    if (metadata?.type !== 'addon') {
      return res.status(200).json({ message: 'Not an addon transaction' });
    }

    const businessId = transaction.businessId;

    // Stage 10c / R10-14: atomic fulfilment claim. The read above can be
    // stale — two concurrent success callbacks both saw "not activated" and
    // both fulfilled. Exactly one caller wins this conditional claim; the
    // others never reach the fulfilment switch.
    const claimToken = await claimAddonFulfillment(transaction.id);
    if (!claimToken) {
      const fresh = await prisma.paymentTransaction.findUnique({
        where: { id: transaction.id },
        select: { status: true, rawRequest: true },
      });
      if ((fresh?.rawRequest as any)?.activated === true) {
        return res.status(200).json({ success: true, message: 'Add-on already activated' });
      }
      if (fresh?.status !== 'SUCCESS') {
        return res.status(200).json({ message: 'Payment not confirmed by provider webhook' });
      }
      // A concurrent handler holds a live claim and has not finished yet —
      // not done, so tell the caller to retry rather than acknowledging.
      return res.status(409).json({
        error: 'Add-on fulfilment already in progress',
        code: 'FULFILLMENT_IN_PROGRESS',
      });
    }

    try {
      // Activate add-on based on type
      switch (metadata.addon) {
        case 'site_builder_pro':
          await upgradeToPro(businessId);
          log.info('Site Builder Pro activated', { businessId, transactionId });
          break;

        case 'discovery':
          const tier = metadata.tier; // FEATURED or PREMIUM
          await upgradeDiscoveryTier(businessId, tier);
          log.info('Discovery tier upgraded', { businessId, tier, transactionId });
          break;

        case 'ai_credits':
          // Use the new AI Credits Platform fulfillment
          if (metadata.packageCode) {
            await fulfillPurchase(businessId, metadata.packageCode, transaction.id);
            log.info('AI credits purchased via platform', { businessId, packageCode: metadata.packageCode, transactionId });
          } else {
            // Fallback for legacy purchases without packageCode
            const credits = metadata.credits;
            await purchaseExtraCredits(businessId, credits);
            log.info('AI credits purchased (legacy)', { businessId, credits, transactionId });
          }
          break;

        default:
          log.warn('Unknown addon type', { addon: metadata.addon, transactionId });
      }
    } catch (fulfilError) {
      // A failed attempt must not permanently block fulfilment: release OUR
      // claim so a retry can proceed, then surface the genuine error (500).
      await releaseAddonClaim(transaction.id, claimToken).catch((releaseErr: any) =>
        log.error('Failed to release addon fulfilment claim', { transactionId, error: releaseErr?.message })
      );
      throw fulfilError;
    }

    // Mark activated (clears the claim). Conditional on our claim token and
    // never touches `status` — the transaction's authoritative state (e.g. a
    // concurrent REFUNDED) is not overwritten by this handler.
    const marked = await markAddonActivated(transaction.id, claimToken);
    if (!marked) {
      log.error('Addon fulfilment claim lost before activation marker was written', { transactionId });
    }
    await ensurePaymentLedgerEvent(transactionId, 'SUCCESS', {
      source: 'webhooks/addons/payment-success',
      addon: metadata.addon,
    });

    return res.status(200).json({
      success: true,
      message: 'Add-on activated successfully'
    });

  } catch (error: any) {
    log.error('Add-on activation failed', { error: error.message });
    return res.status(500).json({ error: 'Failed to activate add-on' });
  }
}
