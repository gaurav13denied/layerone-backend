import { Injectable } from '@nestjs/common';
import { Types } from 'mongoose';
import { type Markers, OrdersCore, type Risk, ZERO, displayRef, riskOf, today, ymd } from './orders.core.js';
import { ACTIVE_STATUSES } from './orders.schemas.js';

export interface OrdersSummary {
  /** Orders still in play: open, in production, part sent or sent. */
  openOrders: number;
  /** Open orders that are overdue, or due soon and not fully printed. */
  atRisk: number;
  /** Printed pieces not yet in a parcel, across locations. */
  piecesReady: number;
  /** Parcels logged and not yet delivered or returned. */
  parcelsInTransit: number;
  /** The open orders due soonest. */
  orders: {
    id: string;
    client: string;
    ref: string;
    type: string;
    /** "YYYY-MM-DD" */
    dueAt: string;
    status: string;
    risk: Risk;
    ordered: number;
    printed: number;
    sent: number;
    delivered: number;
    billed: number;
    paid: number;
  }[];
}

/**
 * The Orders part of the Home dashboard, worked out from records.
 * Plain function so anything holding an OrdersCore can call it.
 */
export async function ordersSummary(
  core: OrdersCore,
  tenantId: Types.ObjectId | string,
  top = 6,
): Promise<OrdersSummary> {
  const tid = new Types.ObjectId(String(tenantId));
  const [orders, settings, stock, parcelsInTransit] = await Promise.all([
    core.orders.find({ tenantId: tid, status: { $in: ACTIVE_STATUSES } }).sort({ dueDate: 1, number: 1 }).lean(),
    core.settings(tid),
    core.stock(tid),
    core.parcels.countDocuments({ tenantId: tid, deliveryStatus: { $nin: ['delivered', 'returned'] } }),
  ]);
  const [{ totals }, names] = await Promise.all([
    core.orderNumbers(tid, orders.map((o) => o._id)),
    core.names(tid),
  ]);
  const now = today();
  const rows = orders.map((o) => {
    const m: Markers = totals.get(String(o._id)) ?? ZERO;
    return {
      id: String(o._id),
      client: names.client.get(String(o.clientId)) ?? '',
      ref: displayRef(o),
      type: o.type,
      dueAt: ymd(o.dueDate),
      status: o.status,
      risk: riskOf(o, m, now, settings.dueSoonDays),
      ordered: m.ordered,
      printed: m.printed,
      sent: m.sent,
      delivered: m.delivered,
      billed: m.billed,
      paid: m.paid,
    };
  });
  return {
    openOrders: rows.length,
    atRisk: rows.filter((r) => r.risk).length,
    piecesReady: stock.reduce((sum, r) => sum + r.qty, 0),
    parcelsInTransit,
    orders: rows.slice(0, top),
  };
}

/** Injectable form for the dashboard: `constructor(private readonly orders: OrdersSummaryService)`. */
@Injectable()
export class OrdersSummaryService {
  constructor(private readonly core: OrdersCore) {}

  forTenant(tenantId: Types.ObjectId | string, top?: number) {
    return ordersSummary(this.core, tenantId, top);
  }
}
