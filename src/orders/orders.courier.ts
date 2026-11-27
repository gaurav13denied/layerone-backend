import { Injectable, NotImplementedException } from '@nestjs/common';
import type { DeliveryStatus } from './orders.schemas.js';

/** One status reported by a courier for an AWB. */
export interface CourierEvent {
  status: DeliveryStatus;
  location: string;
  at: Date;
}

/**
 * Boundary for reading a courier's tracking by AWB (spec: "The app reads
 * Shiprocket by AWB", by webhook or a check every 3 hours).
 */
export interface CourierTrackingAdapter {
  /** True once the farm has connected the courier under Settings → Connections. */
  isConnected(tenantId: unknown): Promise<boolean>;
  /** Every event the courier has for this AWB, oldest first. */
  fetchEvents(tenantId: unknown, awb: string): Promise<CourierEvent[]>;
}

/**
 * NOT IMPLEMENTED. LayerOne has no Shiprocket credentials yet, so nothing here
 * calls Shiprocket and nothing pretends to. Until this is written, a person
 * moves a parcel through its statuses by hand (POST /parcels/:id/status).
 *
 * To build (Sprint 9): store the farm's Shiprocket token encrypted, call
 * `GET /v1/external/courier/track/awb/{awb}`, map Shiprocket's status codes to
 * DeliveryStatus, and feed the result to `OrdersCore.setParcelStatus` with
 * source 'check' (or 'webhook' from a webhook controller).
 */
@Injectable()
export class ShiprocketTrackingAdapter implements CourierTrackingAdapter {
  async isConnected(): Promise<boolean> {
    return false;
  }

  async fetchEvents(): Promise<CourierEvent[]> {
    throw new NotImplementedException(
      'Shiprocket tracking is not connected yet. Update the parcel status by hand.',
    );
  }
}

/** Public tracking page for a Shiprocket AWB (needs no credentials). */
export const trackingLink = (awb: string) => `https://shiprocket.co/tracking/${encodeURIComponent(awb)}`;
