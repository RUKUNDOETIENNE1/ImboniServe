import React from 'react'
import { Check } from 'lucide-react'
import { useRouter } from 'next/router'
import PublicLayout from '@/components/PublicLayout'
import { useTranslation } from '@/lib/i18n'
import { getCurrencyConfig } from '@/lib/utils/currency'
import { PRICING_PLANS, PRICING_CONFIG } from '@/config/pricing'
import CurrencySelector from '@/components/CurrencySelector'
import { useCurrency } from '@/contexts/LocaleContext'

interface DisplayRate {
  rate: number
  decimalDigits: number
}

export default function Pricing() {
  const router = useRouter()
  const { t, locale } = useTranslation()
  const { currency, setCurrency } = useCurrency()
  const [billingPeriod, setBillingPeriod] = React.useState<'monthly' | 'annual'>('annual')
  const [displayRates, setDisplayRates] = React.useState<Record<string, DisplayRate> | null>(null)

  // Fetch canonical BNR-backed display rates once per page load. Until they
  // arrive — or if the request fails — the page renders truthful RWF prices:
  // the N-03A RWF-only behaviour is the failure path, not a separate mode.
  React.useEffect(() => {
    let cancelled = false
    fetch('/api/currency/public-rates?base=RWF')
      .then((res) => {
        if (!res.ok) throw new Error(`public-rates ${res.status}`)
        return res.json()
      })
      .then((data) => {
        if (cancelled) return
        const map: Record<string, DisplayRate> = {}
        for (const c of data?.currencies ?? []) {
          const rate = Number(c?.rate)
          const digits = Number(c?.decimalDigits)
          if (c?.code && Number.isFinite(rate) && rate > 0) {
            map[String(c.code)] = {
              rate,
              decimalDigits: Number.isFinite(digits) ? digits : 2,
            }
          }
        }
        setDisplayRates(map)
      })
      .catch(() => {
        if (!cancelled) setDisplayRates({})
      })
    return () => {
      cancelled = true
    }
  }, [])

  // Only currencies with a valid canonical rate may be displayed. While rates
  // are loading or unavailable this collapses to RWF only.
  const availableCodes = displayRates ? Object.keys(displayRates) : []
  const allowedCodes = availableCodes.length > 0 ? availableCodes : ['RWF']
  const effectiveCurrency = displayRates && displayRates[currency] ? currency : 'RWF'
  const fxRate = effectiveCurrency === 'RWF' ? 1 : displayRates?.[effectiveCurrency]?.rate ?? 1

  const digitsFor = (code: string) =>
    code === 'RWF' ? 0 : displayRates?.[code]?.decimalDigits ?? getCurrencyConfig(code).decimalDigits

  // Display-only conversion: always multiplies the ORIGINAL RWF plan value by
  // the canonical rate — never an already-converted amount.
  const formatDisplayPrice = (amountRWF: number, showSymbol = true): string => {
    const converted = amountRWF * fxRate
    const digits = digitsFor(effectiveCurrency)
    const formatted = new Intl.NumberFormat('en-US', {
      minimumFractionDigits: digits,
      maximumFractionDigits: digits,
    }).format(converted)
    return showSymbol ? `${formatted} ${effectiveCurrency}` : formatted
  }

  // Use unified pricing config
  const plans = PRICING_PLANS.map(p => ({
    ...p,
    monthlyPrice: p.monthlyPriceRWF,
    annualMonthly: p.annualMonthlyRWF,
    annualTotal: p.annualTotalRWF,
    customPrice: p.monthlyPriceRWF === null ? 'Custom' : undefined
  }))

  return (
    <PublicLayout title={t('pricing.title_page', 'Pricing — Imboni Serve')}>
    <div key={locale} className="bg-imboni-light py-12 px-4">
      <div className="max-w-7xl mx-auto">
        <div className="text-center mb-12">
          <h1 className="text-4xl font-bold text-imboni-blue mb-4" suppressHydrationWarning>
            {t('pricing.heading', 'Simple Pricing for Every Hospitality Business')}
          </h1>
          <p className="text-lg text-gray-700 mb-2" suppressHydrationWarning>{t('pricing.tagline', 'Unified. Intelligent. Reliable.')}</p>
          <p className="text-xl text-gray-600 max-w-2xl mx-auto mb-4">
            {t('pricing.subheading', 'Choose the perfect plan for your hospitality business. All plans include WhatsApp integration and mobile money support.')}
            <p className="text-xs text-gray-500 mt-2" suppressHydrationWarning>{t('pricing.vat_note', 'All prices are VAT-inclusive. No hidden fees.')}</p>
          </p>
          {/* Currency Selector — options limited to currencies with valid canonical rates */}
          <div className="flex justify-center mb-6">
            <CurrencySelector value={effectiveCurrency} onChange={setCurrency} allowedCodes={allowedCodes} />
          </div>
          
          {/* Billing Toggle */}
          <div className="inline-flex items-center bg-white rounded-lg p-1 shadow-md">
            <button
              onClick={() => setBillingPeriod('monthly')}
              className={`px-6 py-2 rounded-md font-medium transition ${
                billingPeriod === 'monthly'
                  ? 'bg-imboni-blue text-white'
                  : 'text-gray-600 hover:text-gray-900'
              }`}
            >
              {t('pricing.monthly', 'Monthly')}
            </button>
            <button
              onClick={() => setBillingPeriod('annual')}
              className={`px-6 py-2 rounded-md font-medium transition ${
                billingPeriod === 'annual'
                  ? 'bg-imboni-blue text-white'
                  : 'text-gray-600 hover:text-gray-900'
              }`}
            >
              {t('pricing.annual', 'Annual')}
              <span className="ml-2 text-xs bg-green-100 text-green-700 px-2 py-0.5 rounded-full">
                {t('pricing.save_20', 'Save 20%')}
              </span>
            </button>
          </div>

          {effectiveCurrency !== 'RWF' && (
            <p className="text-xs text-gray-500 mt-3" suppressHydrationWarning>
              {t('pricing.display_currency_note', 'Prices shown in the selected currency are approximate conversions. Billing and payment are always processed in RWF.')}
            </p>
          )}
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 2xl:grid-cols-5 gap-6 mb-12">
          {plans.map((plan) => (
            <div
              key={plan.code}
              className={`relative bg-white rounded-2xl shadow-xl p-8 ${
                plan.popular ? 'ring-2 ring-imboni-orange' : ''
              }`}
            >
              {plan.popular && (
                <div className="absolute -top-4 left-1/2 -translate-x-1/2 z-10">
                  <span className="bg-imboni-orange text-white px-4 py-1 rounded-full text-sm font-medium" suppressHydrationWarning>
                    {t('pricing.most_popular', '⭐ Most Popular')}
                  </span>
                </div>
              )}
              {plan.badge && (
                <div className="absolute -top-4 left-1/2 -translate-x-1/2 z-10">
                  <span className="bg-imboni-blue text-white px-4 py-1 rounded-full text-sm font-medium" suppressHydrationWarning>
                    {t('pricing.multi_branch', '🏢 Multi-Branch')}
                  </span>
                </div>
              )}

              <div className="text-center mb-6">
                <h3 className="text-2xl font-bold text-gray-900 mb-2" suppressHydrationWarning>
                  {t(`pricing.plan_${plan.code.toLowerCase()}_name`, plan.name)}
                </h3>
                <p className="text-gray-600 text-sm mb-4" suppressHydrationWarning>
                  {t(`pricing.plan_${plan.code.toLowerCase()}_desc`, plan.description)}
                </p>
                <div className="mb-4">
                  {(plan as any).customPrice ? (
                    <>
                      <span className="text-4xl font-bold text-gray-900">
                        {t('pricing.custom_pricing', (plan as any).customPrice || 'Custom Pricing')}
                      </span>
                      <div className="text-sm text-gray-600 mt-2" suppressHydrationWarning>
                        {t('pricing.starting_from', 'Starting from')} {formatDisplayPrice(150000)}{t('pricing.per_month', ' / month')}
                      </div>
                    </>
                  ) : billingPeriod === 'monthly' ? (
                    <>
                      <span className="text-4xl font-bold text-gray-900">
                        {formatDisplayPrice(plan.monthlyPrice || 0, false)}
                      </span>
                      <span className="text-gray-600"> {effectiveCurrency}{t('pricing.per_month', ' / month')}</span>
                    </>
                  ) : (
                    <>
                      <div className="mb-1">
                        <span className="text-4xl font-bold text-gray-900">
                          {formatDisplayPrice(plan.annualMonthly || 0, false)}
                        </span>
                        <span className="text-gray-600"> {effectiveCurrency}{t('pricing.per_month', ' / month')}</span>
                      </div>
                      <div className="text-sm text-gray-500" suppressHydrationWarning>
                        {t('pricing.billed_annually', 'Billed annually')}: {formatDisplayPrice(plan.annualTotal || 0)}
                      </div>
                      {plan.monthlyPrice && plan.annualMonthly && (
                        <div className="text-xs text-green-600 font-medium mt-1" suppressHydrationWarning>
                          {t('pricing.save_20', 'Save 20%')} ({formatDisplayPrice((plan.monthlyPrice - plan.annualMonthly) * 12)}{t('pricing.per_year', ' / year')})
                        </div>
                      )}
                    </>
                  )}
                </div>
              </div>

              <ul className="space-y-3 mb-8">
                {plan.features.map((feature, i) => (
                  <li key={i} className="flex items-start">
                    <Check className="w-5 h-5 text-green-500 mr-2 flex-shrink-0 mt-0.5" />
                    <span className="text-gray-700" suppressHydrationWarning>
                      {t(
                        `pricing.feature_${feature
                          .toLowerCase()
                          .replace(/[^a-z0-9]+/g, '_')
                          .replace(/_+/g, '_')
                          .replace(/^_|_$/g, '')}`,
                        feature
                      )}
                    </span>
                  </li>
                ))}
              </ul>

              <button
                onClick={() => router.push(`/signup?plan=${plan.code}`)}
                className={`w-full py-3 px-4 rounded-xl font-medium transition-all ${
                  plan.popular
                    ? 'bg-gradient-to-r from-imboni-orange to-orange-500 text-white hover:shadow-lg hover:shadow-orange-200'
                    : 'bg-slate-100 text-slate-900 hover:bg-slate-200'
                }`}
              >
                {t('pricing.choose', 'Choose')} {t(`pricing.plan_${plan.code.toLowerCase()}_name`, plan.name)}
              </button>
            </div>
          ))}
        </div>

        <div className="text-center">
          <p className="text-gray-600 mb-4">
            {t('pricing.all_plans_include', 'All plans include a')} <strong>{t('pricing.trial_14', `${PRICING_CONFIG.trialDays ?? 14}-day free trial`)}</strong>. {t('pricing.no_card', 'No credit card required.')} 
          </p>
          <p className="text-sm text-gray-500">
            {t('pricing.need_help', 'Need help choosing?')} <a href="https://wa.me/250735214496" className="text-imboni-blue hover:text-imboni-orange">{t('pricing.chat_whatsapp', 'Chat with us on WhatsApp')}</a>
          </p>
        </div>
      </div>
    </div>
    </PublicLayout>
  )
}
