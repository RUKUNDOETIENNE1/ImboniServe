/**
 * @jest-environment jsdom
 *
 * F3-B — seat selection must never submit a lock before the guest QR access
 * token has been acquired. Before the token arrives the modal shows a
 * pending state; after a token failure it shows a retryable error; once the
 * token is present, seat clicks POST /api/seats/lock with the bearer token.
 */
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import '@testing-library/jest-dom'
import SeatSelectionModal from '@/components/SeatSelectionModal'

const SEATS = {
  seats: [
    { id: 'seat-1', seatNumber: 1, seatLabel: 'Seat 1', position: {}, isAvailable: true, state: 'available' },
    { id: 'seat-2', seatNumber: 2, seatLabel: 'Seat 2', position: {}, isAvailable: true, state: 'available' },
  ],
}

const baseProps = {
  tableId: 'tbl-1',
  tempId: 'tmp-1',
  onSeatSelected: jest.fn(),
  onSkip: jest.fn(),
  onClose: jest.fn(),
}

function mockFetch() {
  ;(global as any).fetch = jest.fn(async (url: any) => {
    const u = String(url)
    if (u.includes('/api/seats/available')) {
      return { ok: true, json: async () => SEATS } as any
    }
    if (u.includes('/api/seats/lock')) {
      return { ok: true, json: async () => ({ sessionToken: 'sess-1', seatLabel: 'Seat 1' }) } as any
    }
    return { ok: false, json: async () => ({}) } as any
  })
}

beforeEach(() => {
  jest.clearAllMocks()
  mockFetch()
})

describe('SeatSelectionModal — token gate (F3-B)', () => {
  it('shows a pending state and never renders selectable seats before the token arrives', async () => {
    render(<SeatSelectionModal {...baseProps} accessToken={null} tokenPending={true} />)
    // Seats are still fetched (public availability endpoint)…
    await waitFor(() => expect(global.fetch).toHaveBeenCalledWith(expect.stringContaining('/api/seats/available')))
    // …but no seat buttons are rendered while the session token is pending.
    expect(screen.queryByText('1')).not.toBeInTheDocument()
    expect(screen.queryByText('Seat 1')).not.toBeInTheDocument()
    // And no lock request can be submitted.
    expect(global.fetch).not.toHaveBeenCalledWith(expect.stringContaining('/api/seats/lock'), expect.anything())
  })

  it('shows a retryable error when token acquisition has failed', async () => {
    const onRetryToken = jest.fn()
    render(<SeatSelectionModal {...baseProps} accessToken={null} tokenPending={false} onRetryToken={onRetryToken} />)
    expect(await screen.findByText('Failed to obtain access token')).toBeInTheDocument()
    fireEvent.click(screen.getByText('Try again'))
    expect(onRetryToken).toHaveBeenCalledTimes(1)
  })

  it('locks a seat with the bearer token once accessToken is present', async () => {
    const onSeatSelected = jest.fn()
    render(<SeatSelectionModal {...baseProps} accessToken="guest-jwt" onSeatSelected={onSeatSelected} />)
    const seatBtn = await screen.findByText('Seat 1')
    fireEvent.click(seatBtn.closest('button')!)
    await waitFor(() => expect(global.fetch).toHaveBeenCalledWith(
      '/api/seats/lock',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({ Authorization: 'Bearer guest-jwt' }),
      })
    ))
    await waitFor(() => expect(onSeatSelected).toHaveBeenCalledWith('seat-1', 'sess-1', 'Seat 1'))
  })

  it('does not call the lock endpoint when accessToken is absent even if seats were previously rendered', async () => {
    const { rerender } = render(<SeatSelectionModal {...baseProps} accessToken="guest-jwt" />)
    await screen.findByText('Seat 1')
    // Token disappears (e.g. expired state reset) — clicks must not submit.
    rerender(<SeatSelectionModal {...baseProps} accessToken={null} tokenPending={false} />)
    expect(screen.queryByText('Seat 1')).not.toBeInTheDocument()
    expect(global.fetch).not.toHaveBeenCalledWith(expect.stringContaining('/api/seats/lock'), expect.anything())
  })
})
