/**
 * @jest-environment jsdom
 *
 * N-03B: /pricing performs genuine BNR-backed display conversion via the
 * canonical /api/currency/public-rates endpoint. Covers conversion math,
 * consistent formatting across monthly/annual/savings lines, currency
 * switching, preference behaviour, and every failure path falling back to
 * truthful RWF (the N-03A protection).
 */
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import '@testing-library/jest-dom'

jest.mock('next/router', () => ({
  useRouter: () => ({
    push: jest.fn(),
    locale: 'en',
    locales: ['en', 'fr', 'rw'],
    defaultLocale: 'en',
  }),
}))

jest.mock('@/components/PublicLayout', () => ({
  __esModule: true,
  default: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}))

jest.mock('@/lib/i18n', () => ({
  useTranslation: () => ({
    t: (key: string, fallback?: unknown) => (typeof fallback === 'string' ? fallback : key),
    locale: 'en',
  }),
}))

// Controllable display-currency preference (LocaleContext contract).
let mockCurrency = 'RWF'
const mockSetCurrency = jest.fn((c: string) => {
  mockCurrency = c
})
jest.mock('@/contexts/LocaleContext', () => ({
  useCurrency: () => ({ currency: mockCurrency, setCurrency: mockSetCurrency }),
}))

import Pricing from '@/pages/pricing'

// 1 RWF = 0.001 USD → Starter monthly 15,000 RWF = 15.00 USD;
// annual monthly 12,000 → 12.00; annual total 144,000 → 144.00;
// savings (15,000−12,000)×12 = 36,000 → 36.00.
const RATES_PAYLOAD = {
  base: 'RWF',
  rateType: 'AVERAGE',
  asOf: '2026-12-30T00:00:00.000Z',
  currencies: [
    { code: 'RWF', name: 'Rwandan Franc', symbol: 'RWF', decimalDigits: 0, rate: 1, rateType: 'AVERAGE', effectiveDate: '2026-12-30T00:00:00.000Z', source: 'IDENTITY', fetchedAt: '2026-12-30T00:00:00.000Z' },
    { code: 'USD', name: 'US Dollar', symbol: '$', decimalDigits: 2, rate: 0.001, rateType: 'AVERAGE', effectiveDate: '2026-12-30T00:00:00.000Z', source: 'BNR', fetchedAt: '2026-12-30T00:00:00.000Z' },
    { code: 'EUR', name: 'Euro', symbol: '€', decimalDigits: 2, rate: 0.0009, rateType: 'AVERAGE', effectiveDate: '2026-12-30T00:00:00.000Z', source: 'BNR', fetchedAt: '2026-12-30T00:00:00.000Z' },
  ],
}

function mockRatesFetch(payload: unknown = RATES_PAYLOAD) {
  global.fetch = jest.fn().mockResolvedValue({
    ok: true,
    json: async () => payload,
  }) as any
}

async function waitForRates() {
  // The selector gains foreign options only after rates resolve.
  await waitFor(() => {
    expect(global.fetch).toHaveBeenCalledWith('/api/currency/public-rates?base=RWF')
  })
}

describe('N-03B — /pricing canonical display conversion', () => {
  beforeEach(() => {
    mockCurrency = 'RWF'
    mockSetCurrency.mockClear()
    window.localStorage.clear()
    mockRatesFetch()
  })

  it('fetches public display rates once on mount', async () => {
    render(<Pricing />)
    await waitForRates()
    expect(global.fetch).toHaveBeenCalledTimes(1)
  })

  it('renders truthful RWF prices by default (identity rate)', async () => {
    const { container } = render(<Pricing />)
    await waitFor(() => expect(container.textContent).toContain('144,000'))

    expect(container.textContent).toContain('12,000')
    expect(container.textContent).toContain('RWF')
    expect(container.textContent).not.toContain('USD / month')
    // No disclaimer while displaying the transaction currency.
    expect(container.textContent).not.toContain('approximate conversions')
  })

  it('converts all price lines consistently when USD is selected', async () => {
    mockCurrency = 'USD'
    const { container } = render(<Pricing />)
    await waitFor(() => expect(container.textContent).toContain('12.00'))

    // Annual view (default): monthly-equivalent, billed total, savings —
    // every figure derived from the ORIGINAL RWF value × canonical rate.
    expect(container.textContent).toContain('12.00')   // 12,000 RWF → USD
    expect(container.textContent).toContain('144.00')  // 144,000 RWF → USD
    expect(container.textContent).toContain('36.00')   // 36,000 RWF savings → USD
    expect(container.textContent).toContain('25.00')   // Pro annual monthly
    expect(container.textContent).toContain('300.00')
    expect(container.textContent).toContain('60.00')
    expect(container.textContent).toContain('720.00')
    expect(container.textContent).toContain('200.00')
    expect(container.textContent).toContain('2,400.00') // 2,400,000 → USD
    expect(container.textContent).toContain('150.00')  // Enterprise starting-from
    // Uniform suffix presentation — no bare foreign numbers, no RWF mixing.
    expect(container.textContent).toContain('USD / month')
    expect(container.textContent).not.toContain('RWF / month')
    // Transaction-currency disclaimer is shown.
    expect(container.textContent).toContain('approximate conversions')
    expect(container.textContent).toContain('processed in RWF')
  })

  it('converts monthly prices when Monthly billing is selected in EUR', async () => {
    mockCurrency = 'EUR'
    const { container } = render(<Pricing />)
    await waitForRates()

    fireEvent.click(screen.getByRole('button', { name: /monthly/i }))
    await waitFor(() => expect(container.textContent).toContain('13.50'))

    // 15,000 RWF × 0.0009 = 13.50 EUR; 75,000 → 67.50; 250,000 → 225.00.
    expect(container.textContent).toContain('13.50')
    expect(container.textContent).toContain('67.50')
    expect(container.textContent).toContain('225.00')
    expect(container.textContent).toContain('EUR / month')
  })

  it('falls back to RWF when the rates request fails, even with USD preferred', async () => {
    mockCurrency = 'USD'
    global.fetch = jest.fn().mockRejectedValue(new Error('down')) as any
    const { container } = render(<Pricing />)

    await waitFor(() => expect(global.fetch).toHaveBeenCalled())
    // Give the rejection a tick to settle into displayRates={}.
    await waitFor(() => expect(container.textContent).toContain('12,000'))

    expect(container.textContent).not.toMatch(/\b(USD|EUR|GBP|KES|TZS|UGX)\b/)
    expect(container.textContent).toContain('RWF')
    expect(container.textContent).not.toContain('approximate conversions')
  })

  it('falls back to RWF when the preferred currency has no valid rate', async () => {
    mockCurrency = 'GBP' // supported selector code but absent from rates payload
    const { container } = render(<Pricing />)
    await waitFor(() => expect(container.textContent).toContain('12,000'))

    expect(container.textContent).not.toMatch(/\b(USD|EUR|GBP|KES|TZS|UGX)\b/)
    expect(container.textContent).toContain('RWF')
  })

  it('offers only currencies present in the rates payload', async () => {
    mockCurrency = 'RWF'
    render(<Pricing />)
    await waitForRates()

    fireEvent.click(await screen.findByLabelText('Select currency'))
    // USD and EUR are rateable; GBP/KES/TZS/UGX are not in the payload.
    expect(screen.getByText('USD')).toBeInTheDocument()
    expect(screen.getByText('EUR')).toBeInTheDocument()
    expect(screen.queryByText('GBP')).not.toBeInTheDocument()
    expect(screen.queryByText('KES')).not.toBeInTheDocument()
  })

  it('routes manual selection through the unified currency preference', async () => {
    mockCurrency = 'RWF'
    render(<Pricing />)
    await waitForRates()

    fireEvent.click(await screen.findByLabelText('Select currency'))
    fireEvent.click(screen.getByText('USD'))
    expect(mockSetCurrency).toHaveBeenCalledWith('USD')
  })

  it('handles an empty/malformed rates payload by staying RWF-only', async () => {
    mockCurrency = 'USD'
    mockRatesFetch({ base: 'RWF', currencies: [] })
    const { container } = render(<Pricing />)
    await waitFor(() => expect(global.fetch).toHaveBeenCalled())
    await waitFor(() => expect(container.textContent).toContain('12,000'))

    expect(container.textContent).not.toMatch(/\b(USD|EUR|GBP|KES|TZS|UGX)\b/)
    expect(container.textContent).toContain('RWF')
  })
})
