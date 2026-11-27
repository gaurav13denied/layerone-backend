import type { EventBody } from './calendar.google.plan.js';
import type { OrderEntry } from './calendar.orders.js';

/**
 * Decides what to change in the farm's "Orders received" Google calendar. Pure.
 * One all-day event per order, on the day it was received.
 */

export interface OrderRecord {
  /** The order's key; one event each. */
  slot: string;
  googleId: string;
  day: string;
  /** What was last written to Google; '' means "not confirmed there yet". */
  signature: string;
}

export type AllDayBody = Omit<EventBody, 'start' | 'end'> & { start: { date: string }; end: { date: string } };

export type OrderOp =
  | { type: 'create'; record: OrderRecord; body: AllDayBody }
  | { type: 'update'; record: OrderRecord; body: AllDayBody }
  | { type: 'delete'; record: OrderRecord };

/** The most Google writes for orders in one pass; the rest follow a minute later. */
export const ORDER_WRITES_PER_PASS = 40;

const nextDay = (day: string) => new Date(Date.parse(`${day}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);

export function orderBody(e: OrderEntry): AllDayBody {
  return {
    summary: e.title,
    description: e.details.join('\n'),
    location: '',
    // an all-day event ends on the following day
    start: { date: e.day },
    end: { date: nextDay(e.day) },
    transparency: 'transparent',
    status: 'confirmed',
    // a record of what arrived, not an alarm
    reminders: { useDefault: false, overrides: [] },
  };
}

export const orderSignature = (e: OrderEntry) => JSON.stringify([e.day, e.title, e.details]);

export function planOrders(input: {
  records: OrderRecord[];
  /** What should be on the calendar now; ignored when switched off. */
  entries: OrderEntry[];
  /** The farm's choice. Off removes what the app put there. */
  enabled: boolean;
  /** Orders older than this are history: they stay as they are. */
  from: string;
  newId: () => string;
  limit?: number;
}): OrderOp[] {
  const ops: OrderOp[] = [];
  const limit = input.limit ?? ORDER_WRITES_PER_PASS;
  if (!input.enabled) {
    return input.records.slice(0, limit).map((record) => ({ type: 'delete', record }));
  }
  const old = new Map(input.records.map((r) => [r.slot, r]));
  const writes: OrderOp[] = [];
  for (const e of input.entries) {
    const previous = old.get(e.key);
    old.delete(e.key);
    const signature = orderSignature(e);
    if (previous?.signature === signature) continue;
    const record = { slot: e.key, googleId: previous?.googleId ?? input.newId(), day: e.day, signature };
    writes.push({ type: previous ? 'update' : 'create', record, body: orderBody(e) });
  }
  // on the calendar but no longer in the list, although recent enough that it should be
  for (const record of old.values()) {
    if (record.day >= input.from) ops.push({ type: 'delete', record });
  }
  // newest orders first, so a long catch-up shows this week before last quarter
  writes.sort((a, b) => b.record.day.localeCompare(a.record.day));
  return [...ops, ...writes].slice(0, limit);
}
