import type { NextApiRequest, NextApiResponse } from 'next'
import { SubscriptionEngine } from '@/lib/payments/subscription.engine'
import { logger } from '@/lib/logger'

const log = logger.child({ service: 'cron-subscription-expiry' })

/**
 * Subscription Expiry Cron Job
 * Transitions expired ACTIVE subscriptions to EXPIRED and emits the
 * existing audit + billing-ledger events per transition.
 *
 * Runs: Daily at 11:00 AM
 * Vercel Cron: 0 11 * * *
 *
 * Concurrency-safe at the engine level (Stage 6 / R5.1): every transition
 * is a compare-and-swap on the read state, so overlapping executions
 * cannot double-transition or double-audit, and a committed renewal is
 * never overwritten by a stale read. Residual: the payment callbacks
 * (mtn-momo/callback.ts, irembo/webhook.ts) still contain unconditional
 * subscription updates tracked as a separate risk — see Stage 6 report.
 * Scheduling must still avoid overlap with subscription-reminders.
 */
export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  const cronSecret = process.env.CRON_SECRET
  const authHeader = req.headers.authorization

  if (!cronSecret || authHeader !== `Bearer ${cronSecret}`) {
    log.warn('Unauthorized cron attempt on subscription expiry')
    return res.status(401).json({ error: 'Unauthorized' })
  }

  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'Method not allowed' })
  }

  try {
    log.info('Running subscription expiry processing')
    const result = await SubscriptionEngine.processExpiredSubscriptions()
    log.info('Subscription expiry complete', result)

    if (!result.success) {
      return res.status(500).json({
        success: false,
        job: 'subscription-expiry',
        result,
      })
    }

    return res.status(200).json({
      success: true,
      job: 'subscription-expiry',
      result,
    })
  } catch (error: any) {
    log.error('Subscription expiry failed', { error: error?.message || String(error) })
    return res.status(500).json({
      success: false,
      error: error?.message || 'Subscription expiry execution failed',
    })
  }
}
