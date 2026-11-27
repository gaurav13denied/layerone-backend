import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { Client, Item } from '../crm/crm.schemas.js';
import { displayRef, itemLabel, parseYmd, shortDate, ymd } from '../orders/orders.core.js';
import { Order, OrderLine } from '../orders/orders.schemas.js';
import { Tenant } from '../schemas/index.js';
import { CHANNEL_LABEL, Listing, SalesChannel, ShopOrder } from '../shop/shop.schemas.js';
import { dayKey } from './calendar.time.js';

/**
 * Orders as calendar entries: which orders arrived on which day, however they
 * arrived (WhatsApp, typed in, or an online channel). Read only, and never any
 * price: calendars are shared with people who do not see billing.
 */

export type OrderSource = 'whatsapp' | 'manual' | 'online';

export interface OrderEntry {
  /** 'order:<id>' or 'shop:<id>' */
  key: string;
  kind: 'order' | 'shop';
  /** The day the order was received, "YYYY-MM-DD" in the farm's zone. */
  day: string;
  source: OrderSource;
  /** "WhatsApp", "Added in LayerOne", or the channel, e.g. "Amazon". */
  sourceLabel: string;
  /** Client name, or the channel account for an online order. */
  who: string;
  ref: string;
  pieces: number;
  cancelled: boolean;
  title: string;
  details: string[];
}

const MAX_ITEM_LINES = 20;
const plural = (n: number) => `${n} pc${n === 1 ? '' : 's'}`;

export function entryTitle(e: Pick<OrderEntry, 'who' | 'ref' | 'pieces' | 'sourceLabel' | 'cancelled'>) {
  return `${e.cancelled ? 'Cancelled · ' : ''}${e.who} · ${e.ref} · ${plural(e.pieces)} · ${e.sourceLabel}`;
}

function itemLines(lines: { label: string; qty: number }[]) {
  const shown = lines.slice(0, MAX_ITEM_LINES).map((l) => `${l.label} × ${l.qty}`);
  return lines.length > MAX_ITEM_LINES ? [...shown, `and ${lines.length - MAX_ITEM_LINES} more`] : shown;
}

const dayAfter = (day: string) => ymd(new Date(parseYmd(day).getTime() + 86_400_000));

@Injectable()
export class OrderCalendarService {
  constructor(
    @InjectModel(Tenant.name) private readonly tenants: Model<Tenant>,
    @InjectModel(Order.name) private readonly orders: Model<Order>,
    @InjectModel(OrderLine.name) private readonly lines: Model<OrderLine>,
    @InjectModel(Client.name) private readonly clients: Model<Client>,
    @InjectModel(Item.name) private readonly items: Model<Item>,
    @InjectModel(ShopOrder.name) private readonly shopOrders: Model<ShopOrder>,
    @InjectModel(Listing.name) private readonly listings: Model<Listing>,
    @InjectModel(SalesChannel.name) private readonly channels: Model<SalesChannel>,
  ) {}

  /** Which kinds of order this farm has switched on. */
  async kinds(tenantId: Types.ObjectId): Promise<('order' | 'shop')[]> {
    const t = await this.tenants.findById(tenantId).select('modules').lean();
    const on = new Set(t?.modules ?? []);
    return [...(on.has('orders') ? (['order'] as const) : []), ...(on.has('online_orders') ? (['shop'] as const) : [])];
  }

  /** Orders received from `from` to `to` (both days included; no `to` means everything since `from`). */
  async list(tenantId: Types.ObjectId, from: string, to?: string): Promise<OrderEntry[]> {
    const kinds = await this.kinds(tenantId);
    const [own, online] = await Promise.all([
      kinds.includes('order') ? this.farmOrders(tenantId, from, to) : [],
      kinds.includes('shop') ? this.onlineOrders(tenantId, from, to) : [],
    ]);
    return [...own, ...online].sort((a, b) => a.day.localeCompare(b.day) || a.title.localeCompare(b.title, 'en', { numeric: true }));
  }

  private async farmOrders(tenantId: Types.ObjectId, from: string, to?: string): Promise<OrderEntry[]> {
    const orders = await this.orders
      .find({
        tenantId,
        status: { $ne: 'draft' },
        // order dates are stored as UTC midnight of the calendar day
        orderDate: { $gte: parseYmd(from), ...(to ? { $lte: parseYmd(to) } : {}) },
      })
      .lean();
    if (!orders.length) return [];
    const lines = await this.lines.find({ tenantId, orderId: { $in: orders.map((o) => o._id) } }).sort({ createdAt: 1 }).lean();
    const [clients, items] = await Promise.all([
      this.clients.find({ tenantId, _id: { $in: orders.map((o) => o.clientId) } }).select('name').lean(),
      this.items.find({ tenantId, _id: { $in: lines.map((l) => l.itemId) } }).select('name').lean(),
    ]);
    const clientName = new Map(clients.map((c) => [String(c._id), c.name]));
    const itemName = new Map(items.map((i) => [String(i._id), i.name]));
    const byOrder = new Map<string, { label: string; qty: number }[]>();
    for (const l of lines) {
      const list = byOrder.get(String(l.orderId)) ?? [];
      list.push({ label: itemLabel(itemName.get(String(l.itemId)) ?? 'Item', l.variant), qty: l.qty * (l.packOf || 1) });
      byOrder.set(String(l.orderId), list);
    }
    return orders.map((o) => {
      const mine = byOrder.get(String(o._id)) ?? [];
      const whatsapp = o.source === 'whatsapp';
      const base = {
        who: clientName.get(String(o.clientId)) ?? 'Client',
        ref: displayRef(o),
        pieces: mine.reduce((n, l) => n + l.qty, 0),
        sourceLabel: whatsapp ? 'WhatsApp' : 'Added in LayerOne',
        cancelled: o.status === 'cancelled',
      };
      return {
        ...base,
        key: `order:${String(o._id)}`,
        kind: 'order' as const,
        day: ymd(o.orderDate),
        source: whatsapp ? ('whatsapp' as const) : ('manual' as const),
        title: entryTitle(base),
        details: [`Came from: ${base.sourceLabel}`, ...itemLines(mine), `Due: ${shortDate(o.dueDate)}`],
      };
    });
  }

  private async onlineOrders(tenantId: Types.ObjectId, from: string, to?: string): Promise<OrderEntry[]> {
    // an online order has a real time, so its day is the farm's day at that moment
    const start = new Date(`${from}T00:00:00+05:30`);
    const end = to ? new Date(`${dayAfter(to)}T00:00:00+05:30`) : null;
    const orders = await this.shopOrders.find({ tenantId, orderedAt: { $gte: start, ...(end ? { $lt: end } : {}) } }).lean();
    if (!orders.length) return [];
    const [channels, listings] = await Promise.all([
      this.channels.find({ tenantId, _id: { $in: orders.map((o) => o.channelId) } }).lean(),
      this.listings.find({ tenantId, _id: { $in: orders.flatMap((o) => o.lines.map((l) => l.listingId)) } }).lean(),
    ]);
    const channelById = new Map(channels.map((c) => [String(c._id), c]));
    const listingById = new Map(listings.map((l) => [String(l._id), l]));
    return orders.map((o) => {
      const channel = channelById.get(String(o.channelId));
      const mine = o.lines.map((l) => {
        const listing = listingById.get(String(l.listingId));
        return { label: listing?.title || listing?.sku || 'Listing', qty: l.qty, perUnit: listing?.piecesPerUnit || 1 };
      });
      const base = {
        who: channel?.accountName ?? 'Online',
        ref: o.externalId,
        // a pack of 2 is 2 pieces
        pieces: mine.reduce((n, l) => n + l.qty * l.perUnit, 0),
        sourceLabel: CHANNEL_LABEL[channel?.kind ?? 'other'] ?? 'Online',
        cancelled: o.status === 'cancelled',
      };
      return {
        ...base,
        key: `shop:${String(o._id)}`,
        kind: 'shop' as const,
        day: dayKey(o.orderedAt),
        source: 'online' as const,
        title: entryTitle(base),
        details: [`Came from: ${base.sourceLabel}`, ...itemLines(mine), `Dispatch by: ${shortDate(parseYmd(dayKey(o.dispatchBy)))}`],
      };
    });
  }
}
