import type { NextApiRequest, NextApiResponse } from 'next'
import { prisma } from '@/lib/prisma'
import {
  getHistoricalExchangeRateSnapshot,
  getRateTypeForOperation,
} from '@/lib/services/currency-exchange.service'

/**
 * GET /api/currency/public-rates?base=RWF
 *
 * Public, read-only display-rate feed for unauthenticated marketing surfaces
 * (e.g. /pricing). Returns only display-enabled SupportedCurrency rows with
 * canonical BNR-backed rates resolved through currency-exchange.service —
 * the same stale-rate, provenance and fail-closed rules as every other
 * consumer. No API keys, source record ids or raw provider metadata are
 * exposed, and displayEnabled currencies are never implied to be
 * transaction/payment enabled.
 *
 * Failure policy: currencies without a fresh valid rate are omitted
 * individually; if no rates resolve at all the endpoint returns 503 so the
 * client falls back to truthful base-currency (RWF) presentation.
 */
export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'Method not allowed' })
  }

  const base = (typeof req.query.base === 'string' && req.query.base.trim()
    ? req.query.base
    : 'RWF'
  ).trim().toUpperCase()

  if (!/^[A-Z]{3}$/.test(base)) {
    return res.status(400).json({ error: 'Invalid base currency' })
  }

  const rateType = getRateTypeForOperation('display')
  const now = new Date()

  try {
    const supported = await prisma.supportedCurrency.findMany({
      where: { isActive: true, displayEnabled: true },
      select: {
        code: true,
        name: true,
        symbol: true,
        decimalDigits: true,
      },
      orderBy: { code: 'asc' },
    })

    const baseRow = supported.find((c) => c.code === base)
    const baseDecimalDigits = baseRow?.decimalDigits ?? (base === 'RWF' ? 0 : 2)

    const currencies: Array<Record<string, unknown>> = [
      {
        code: base,
        name: baseRow?.name ?? base,
        symbol: baseRow?.symbol ?? base,
        decimalDigits: baseDecimalDigits,
        rate: 1,
        rateType,
        effectiveDate: now.toISOString(),
        source: 'IDENTITY',
        fetchedAt: now.toISOString(),
      },
    ]

    for (const currency of supported) {
      if (currency.code === base) continue
      try {
        const snapshot = await getHistoricalExchangeRateSnapshot(base, currency.code, {
          rateType,
        })
        currencies.push({
          code: currency.code,
          name: currency.name,
          symbol: currency.symbol,
          decimalDigits: currency.decimalDigits,
          rate: Number(snapshot.rate.toString()),
          rateType: snapshot.rateType,
          effectiveDate: snapshot.effectiveDate.toISOString(),
          source: snapshot.source,
          fetchedAt: snapshot.fetchedAt.toISOString(),
        })
      } catch {
        // Missing, stale or invalid rate for this pair — omit it. The client
        // only offers currencies present in this response, so omission is
        // the fail-closed behaviour (never a fabricated or 1:1 rate).
      }
    }

    if (currencies.length <= 1) {
      return res.status(503).json({
        error: 'exchange_rates_unavailable',
        base,
        rateType,
        message: 'No fresh display exchange rates are currently available',
      })
    }

    res.setHeader('Cache-Control', 'public, s-maxage=300, stale-while-revalidate=600')
    return res.status(200).json({
      base,
      rateType,
      asOf: now.toISOString(),
      currencies,
    })
  } catch (error: any) {
    return res.status(503).json({
      error: 'exchange_rates_unavailable',
      base,
      rateType,
      message: error?.message || 'Exchange rates are currently unavailable',
    })
  }
}
