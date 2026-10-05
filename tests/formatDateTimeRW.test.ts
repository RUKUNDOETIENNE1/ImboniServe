import { formatDateTimeRW } from '../src/utils/datetimeRW'

describe('formatDateTimeRW', () => {
  const iso = '2024-03-10T12:34:56.000Z'

  it('formats en locale without seconds', () => {
    const result = formatDateTimeRW(iso, 'en')
    expect(typeof result).toBe('string')
    // en-RW renders like "03/10/2024, 14:34"
    expect(result).toMatch(/\d{2}\/\d{2}\/\d{4},\s?\d{2}:\d{2}$/)
  })

  it('formats en locale with seconds when requested', () => {
    const result = formatDateTimeRW(new Date(iso), 'en', true)
    expect(result).toMatch(/\d{2}\/\d{2}\/\d{4},\s?\d{2}:\d{2}:\d{2}$/)
  })

  it('formats rw locale without seconds', () => {
    const result = formatDateTimeRW(iso, 'rw')
    expect(typeof result).toBe('string')
    // rw-RW ordering varies by ICU version (e.g. "2024-03-10 14:34").
    // The contract that matters: a valid datetime string with no seconds field.
    expect(result).toMatch(/\d{4}/)
    expect(result).toMatch(/\d{2}:\d{2}/)
    expect(result).not.toMatch(/:\d{2}:\d{2}/)
  })
})
