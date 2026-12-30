/**
 * @jest-environment jsdom
 *
 * N-03A regression guard — failure path, still authoritative after N-03B:
 * when canonical display rates cannot be retrieved, /pricing must render
 * truthful RWF-only prices. A foreign browser locale or stale localStorage
 * preference must never relabel unconverted RWF amounts.
 */
import { render, screen, fireEvent } from '@testing-library/react'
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

jest.mock('@/contexts/LocaleContext', () => ({
  useCurrency: () => ({ currency: 'RWF', setCurrency: jest.fn() }),
}))

import Pricing from '@/pages/pricing'

const FOREIGN_CURRENCY_PATTERN = /\b(USD|EUR|GBP|KES|TZS|UGX)\b/

function setBrowserLanguage(lang: string) {
  Object.defineProperty(window.navigator, 'language', {
    value: lang,
    configurable: true,
  })
}

function seedStaleCurrencyPreferences() {
  window.localStorage.setItem('preferredCurrency', 'USD')
  window.localStorage.setItem('imboni_currency', 'EUR')
}

describe('N-03A/N-03B — /pricing RWF fallback when rates are unavailable', () => {
  beforeEach(() => {
    window.localStorage.clear()
    // Endpoint unreachable / failing — the N-03A protection must hold.
    global.fetch = jest.fn().mockRejectedValue(new Error('network down')) as any
  })

  it('renders all plan prices in RWF for an en-US browser locale', () => {
    setBrowserLanguage('en-US')
    const { container } = render(<Pricing />)

    expect(container.textContent).not.toMatch(FOREIGN_CURRENCY_PATTERN)
    expect(container.textContent).toContain('RWF')
    expect(container.textContent).toContain('12,000')
    expect(container.textContent).toContain('144,000')
    expect(container.textContent).toContain('25,000')
    expect(container.textContent).toContain('300,000')
    expect(container.textContent).toContain('60,000')
    expect(container.textContent).toContain('720,000')
    expect(container.textContent).toContain('200,000')
    expect(container.textContent).toContain('2,400,000')
    expect(container.textContent).toContain('150,000')
  })

  it('ignores stale foreign-currency localStorage preferences', () => {
    setBrowserLanguage('en-US')
    seedStaleCurrencyPreferences()
    const { container } = render(<Pricing />)

    expect(container.textContent).not.toMatch(FOREIGN_CURRENCY_PATTERN)
    expect(container.textContent).toContain('RWF')
  })

  it('renders RWF for a French browser locale (would have auto-selected EUR)', () => {
    setBrowserLanguage('fr-FR')
    const { container } = render(<Pricing />)

    expect(container.textContent).not.toMatch(FOREIGN_CURRENCY_PATTERN)
    expect(container.textContent).toContain('RWF')
  })

  it('renders RWF for a Kinyarwanda browser locale', () => {
    setBrowserLanguage('rw-RW')
    const { container } = render(<Pricing />)

    expect(container.textContent).not.toMatch(FOREIGN_CURRENCY_PATTERN)
    expect(container.textContent).toContain('RWF')
  })

  it('shows monthly RWF prices when Monthly billing is selected', () => {
    setBrowserLanguage('en-US')
    seedStaleCurrencyPreferences()
    const { container } = render(<Pricing />)

    fireEvent.click(screen.getByRole('button', { name: /monthly/i }))

    expect(container.textContent).not.toMatch(FOREIGN_CURRENCY_PATTERN)
    expect(container.textContent).toContain('15,000')
    expect(container.textContent).toContain('31,250')
    expect(container.textContent).toContain('75,000')
    expect(container.textContent).toContain('250,000')
    expect(container.textContent).toContain('RWF')
  })

  it('offers only RWF in the selector while rates are unavailable', async () => {
    setBrowserLanguage('en-US')
    render(<Pricing />)

    // Wait for the failed fetch to settle, then open the selector.
    await screen.findByLabelText('Select currency')
    fireEvent.click(screen.getByLabelText('Select currency'))

    expect(screen.queryByText('USD')).not.toBeInTheDocument()
    expect(screen.queryByText('EUR')).not.toBeInTheDocument()
    expect(screen.getAllByText('RWF').length).toBeGreaterThan(0)
  })
})
