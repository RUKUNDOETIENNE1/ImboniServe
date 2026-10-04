/**
 * Heart Pulse Core - Realtime Operational Pulse
 * 
 * Standardized REALTIME broadcast (Pusher) of operational events: publishing, correlation
 * tracking and delivery monitoring for live UIs (KDS, waiter, customer order view).
 *
 * Heart Pulse is NOT a durable event store. The durable operational event ledger is the
 * TicketEvent table (Replay, Guardian and the intelligence read adapter all read it).
 * See INTELLIGENCE-SPINE-ARCHITECTURE.md.
 * 
 * @see IAS-001 (Event-Driven by Default, Observability First)
 * @see IEC-001 (Build Core Before Intelligence)
 * @see SADR-002 (Business-First Engineering)
 */

// Event Catalog
export type {
  HeartPulseEvent,
  HeartPulseEventTypeValue,
  OrderCreatedPayload,
  OrderUpdatedPayload,
  ItemsRoutedPayload,
  ItemUpdatedPayload,
  ItemStatusChangedPayload,
  KitchenStatusChangedPayload,
  IngredientsConsumedPayload,
  ConsumptionReversedPayload,
  PaymentConfirmedPayload,
  OrderReadyForPickupPayload,
  OrderPickedUpPayload,
  OrderDeliveredPayload,
} from './event-catalog'

export {
  HeartPulseEventType,
  HeartPulseChannel,
  EventOwnership,
  EventSubscribers,
} from './event-catalog'

// Publisher
export {
  publishHeartPulseEvent,
  publishHeartPulseEventBatch,
  publishLegacyEvent,
  generateCorrelationId,
  extractCorrelationId,
  getPublishStats,
  resetPublishStats,
} from './publisher'

// Re-export legacy Pusher functions for backward compatibility
export { triggerEvent, kitchenChannel, orderChannel } from '@/lib/pusher-server'
