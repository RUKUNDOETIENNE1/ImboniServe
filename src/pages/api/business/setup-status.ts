import type { NextApiRequest, NextApiResponse } from 'next'
import { prisma } from '@/lib/prisma'
import { completedRevenueWhere } from '@/lib/revenue/completed-revenue'
import { resolveBusinessContext } from '@/lib/api/business-context'
import { requiresActiveSubscription } from '@/lib/middleware/withFeatureCheck'

/**
 * Setup Status API
 * Returns progress for onboarding steps and first value detection for a business.
 * Steps considered:
 * - hasMenu: at least 1 MenuItem
 * - hasTables: at least 1 Table
 * - hasStations: at least 1 active Station (required for item routing)
 * - hasQR: in-venue QR ordering enabled
 * - hasPaymentConfig: business has tax/currency settings configured
 * - hasStaff: more than 1 User assigned to the business
 * - hasFirstSale: at least 1 Sale with paymentStatus COMPLETED
 *
 * Percent complete counts all setup steps equally.
 * First value is reported separately as `firstValueAchieved`.
 */
async function baseHandler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'Method not allowed' })
  }

  const ctx = await resolveBusinessContext(req, res)
  if (!ctx) return

  const { businessId, userId } = ctx

  try {
    const [menuCount, tableCount, userCount, stationCount, firstSale, business] = await Promise.all([
      prisma.menuItem.count({ where: { businessId } }),
      prisma.table.count({ where: { businessId } }),
      prisma.user.count({ where: { businessId } }),
      prisma.station.count({ where: { businessId, isActive: true } }),
      prisma.sale.findFirst({ where: { businessId, ...completedRevenueWhere() }, orderBy: { createdAt: 'asc' }, select: { id: true, createdAt: true } }),
      prisma.business.findUnique({ where: { id: businessId }, select: { taxMode: true, taxRate: true, currency: true, splitPaymentConvenienceFeeEnabled: true, enableQRInVenue: true } }),
    ])

    const hasMenu = menuCount > 0
    const hasTables = tableCount > 0
    // Without at least one active Station, dispatched order items resolve to
    // NO_STATION and never appear on any workspace — a silent go-live failure.
    const hasStations = stationCount > 0
    const hasQR = business?.enableQRInVenue === true
    const hasStaff = userCount > 1 // owner + at least 1 staff
    // Payment config is considered done if the business has any tax settings configured.
    // The default 18% VAT (Rwanda standard) IS a valid configuration — owners who keep
    // the default should not be blocked from completing onboarding.
    const hasPaymentConfig = business?.taxMode != null ||
      (business?.taxRate != null) ||
      (business?.splitPaymentConvenienceFeeEnabled === true)

    const steps = [hasMenu, hasTables, hasStations, hasQR, hasPaymentConfig, hasStaff]
    const completedSteps = steps.filter(Boolean).length
    const percentComplete = Math.round((completedSteps / steps.length) * 100)

    const coreSetupComplete = hasMenu && hasTables && hasStations && hasPaymentConfig
    const firstValueAchieved = Boolean(firstSale)

    // Pick next action
    const nextAction = !hasMenu
      ? { code: 'ADD_MENU', label: 'Add your first menu item', href: '/dashboard/menu-builder' }
      : !hasTables
      ? { code: 'ADD_TABLE', label: 'Add your first table', href: '/dashboard/tables' }
      : !hasStations
      ? { code: 'ADD_STATION', label: 'Create your first fulfillment station', href: '/dashboard/stations' }
      : !hasQR
      ? { code: 'ENABLE_QR', label: 'Enable in-venue QR ordering', href: '/dashboard/qr' }
      : !hasPaymentConfig
      ? { code: 'CONFIGURE_PAYMENTS', label: 'Configure your payment and tax settings', href: '/dashboard/payment-settings' }
      : !hasStaff
      ? { code: 'INVITE_STAFF', label: 'Invite your first staff member', href: '/dashboard/staff' }
      : !firstValueAchieved
      ? { code: 'CREATE_SALE', label: 'Record your first sale', href: '/dashboard/sales' }
      : { code: 'DONE', label: 'Setup complete', href: '/dashboard' }

    return res.status(200).json({
      businessId,
      progress: {
        hasMenu,
        hasTables,
        hasStations,
        hasQR,
        hasPaymentConfig,
        hasStaff,
        completedSteps,
        totalSteps: steps.length,
        percentComplete,
      },
      firstValue: {
        achieved: firstValueAchieved,
        firstSaleAt: firstSale?.createdAt ?? null,
      },
      coreSetupComplete,
      nextAction,
    })
  } catch (error) {
    console.error('Setup status error:', error)
    return res.status(500).json({ error: 'Failed to compute setup status' })
  }
}

// Apply commercial enforcement: Setup status requires active subscription
export default requiresActiveSubscription(baseHandler)
