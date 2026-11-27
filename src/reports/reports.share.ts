import { Injectable, NotFoundException } from '@nestjs/common';
import { Types, isValidObjectId } from 'mongoose';
import { formatInr, fromPaise, toPaise } from '../billing/billing.calc.js';
import { BillingService, payState } from '../billing/billing.service.js';
import type { AuthUser } from '../common/auth.guard.js';
import { Role } from '../common/constants.js';
import { OrdersCore, dayOf, displayRef, itemLabel, ymd } from '../orders/orders.core.js';
import { OrdersController } from '../orders/orders.js';
import { monthLabel, resolveMonth, sum } from './reports.calc.js';
import { type PrintItemsStatus, type PrintMonthly, type PrintOrderStatus, itemsStatusHtml, monthlyHtml, orderStatusHtml } from './reports.print.js';

type Oid = Types.ObjectId;
const id = (v: unknown) => String(v);

/** How an order's status reads to the client. */
const ORDER_STATUS: Record<string, string> = {
  open: 'Confirmed',
  in_production: 'In production',
  part_sent: 'Part sent',
  sent: 'Sent',
  closed: 'Delivered',
  short_closed: 'Closed',
};
const PAID: Record<string, string> = { paid: 'Paid', part_paid: 'Part paid', unpaid: 'Unpaid' };
const MODE: Record<string, string> = { upi: 'UPI', bank: 'Bank transfer', cash: 'Cash' };
/** Roles that may open Billing's statement (spec "Who can do what", Billing row). */
const BILLING_VIEW = [Role.TenantAdmin, Role.Manager, Role.Accountant];

export interface ShareMessage {
  text: string;
  contactName: string;
  /** True only when the client has a contact with a phone number and WhatsApp opt-in. */
  whatsappOptIn: boolean;
  /** wa.me link with the text filled in; null without an opted-in contact. A person always taps Send. */
  waLink: string | null;
}

/**
 * The documents a farm shares with a client: order status per item, item
 * status across orders and a monthly summary. Each is built as a small,
 * explicit client-safe view (only the fields listed here), so nothing
 * internal can ride along: no costs, margins, price-list history, internal
 * notes, printer names, locations, capacity, other clients, failures or idle
 * time. Bill and statement documents stay in Billing; the screen links to them.
 */
@Injectable()
export class ReportsShareService {
  constructor(
    private readonly core: OrdersCore,
    private readonly billing: BillingService,
    /** Reused for its "Share status" text and the client's items-and-status view, so they have one definition. */
    private readonly ordersApi: OrdersController,
  ) {}

  private today() {
    return ymd(dayOf(new Date()));
  }
  private async modules(tenantId: Oid) {
    return new Set((await this.core.tenants.findById(tenantId).select('modules').lean())?.modules ?? []);
  }
  /** The name on the letterhead: the legal name from Settings, else the farm's name. */
  private async business(tenantId: Oid) {
    const [s, farm] = await Promise.all([this.core.settingsModel.findOne({ tenantId }).select('legalName').lean(), this.core.farmName(tenantId)]);
    return s?.legalName || farm;
  }
  private async client(tenantId: Oid, clientId: string) {
    const client = isValidObjectId(clientId) ? await this.core.clients.findOne({ _id: clientId, tenantId }).lean() : null;
    if (!client) throw new NotFoundException('Client not found');
    return client;
  }
  /** The link is offered only for a contact who opted in to WhatsApp. */
  private message(text: string, contact: { name?: string; contactName?: string; phone: string; whatsappOptIn: boolean }): ShareMessage {
    const ok = !!contact.phone && contact.whatsappOptIn;
    return {
      text,
      contactName: contact.contactName ?? contact.name ?? '',
      whatsappOptIn: ok,
      waLink: ok ? `https://wa.me/${contact.phone}?text=${encodeURIComponent(text)}` : null,
    };
  }

  /* ---------- picker ---------- */

  /** Clients to pick from, and which documents this farm and role can make. */
  async options(me: AuthUser) {
    const t = me.tenantId!;
    const [on, clients] = await Promise.all([this.modules(t), this.core.clients.find({ tenantId: t, active: true }).sort({ name: 1 }).select('name').lean()]);
    return {
      clients: clients.map((c) => ({ id: id(c._id), name: c.name })),
      documents: {
        order: on.has('orders'),
        items: on.has('orders'),
        monthly: on.has('orders'),
        /** Billing's own statement and bill PDFs: linked, not rebuilt here. */
        statement: on.has('billing') && BILLING_VIEW.includes(me.role),
        bills: on.has('billing') && BILLING_VIEW.includes(me.role),
      },
      thisMonth: this.today().slice(0, 7),
    };
  }

  /** One client's orders (to pick one) and the months that have anything to summarise. */
  async clientOptions(me: AuthUser, clientId: string) {
    const t = me.tenantId!;
    await this.core.gate(me, 'orders');
    const client = await this.client(t, clientId);
    const [orders, contact] = await Promise.all([
      this.core.orders.find({ tenantId: t, clientId: client._id, status: { $nin: ['draft', 'cancelled'] } }).sort({ orderDate: -1, number: -1 }).limit(200).lean(),
      this.core.updatesContact(t, client._id),
    ]);
    return {
      client: { id: id(client._id), name: client.name },
      contactName: contact.name,
      whatsappOptIn: !!contact.phone && contact.whatsappOptIn,
      orders: orders.map((o) => ({ id: id(o._id), ref: displayRef(o), orderDate: ymd(o.orderDate), dueDate: ymd(o.dueDate), status: ORDER_STATUS[o.status] ?? o.status })),
      months: [...new Set(orders.map((o) => ymd(o.orderDate).slice(0, 7)).concat(this.today().slice(0, 7)))].sort().reverse(),
    };
  }

  /* ---------- order status per item ---------- */

  async orderStatus(me: AuthUser, orderId: string) {
    const t = me.tenantId!;
    await this.core.gate(me, 'orders');
    const order = (await this.core.find(this.core.orders, t, orderId, 'Order')).toObject();
    const [{ lines, numbers }, names, share, business] = await Promise.all([
      this.core.orderNumbers(t, [order._id]),
      this.core.names(t),
      this.ordersApi.share(me, orderId),
      this.business(t),
    ]);
    const items = lines.map((l) => {
      const n = numbers.get(id(l._id))!;
      return {
        item: names.item.get(id(l.itemId)) ?? 'Item',
        variant: l.variant,
        ordered: n.ordered,
        ready: Math.max(0, n.printed - n.sent),
        sent: n.sent,
        delivered: n.delivered,
        status: n.delivered >= n.ordered ? 'Delivered' : n.sent >= n.ordered ? 'Sent' : n.printed >= n.ordered ? 'Printed' : n.printed > 0 || n.sent > 0 ? 'Printing' : 'Not started',
      };
    });
    const total = (k: 'ordered' | 'ready' | 'sent' | 'delivered') => sum(items.map((i) => i[k]));
    const view = {
      document: 'order' as const,
      title: `Order status ${displayRef(order)}`,
      client: names.client.get(id(order.clientId)) ?? '',
      ref: displayRef(order),
      poNumber: order.poNumber,
      orderDate: ymd(order.orderDate),
      dueDate: ymd(order.dueDate),
      status: ORDER_STATUS[order.status] ?? order.status,
      items,
      totals: { ordered: total('ordered'), ready: total('ready'), sent: total('sent'), delivered: total('delivered') },
      share: this.message(share.text, share),
    };
    const print: PrintOrderStatus = { business, today: this.today(), ...view };
    return { view, html: () => orderStatusHtml(print) };
  }

  /* ---------- client item status across orders ---------- */

  async itemsStatus(me: AuthUser, clientId: string, scope?: string) {
    const t = me.tenantId!;
    // the orders module owns this view: gate, tenant check, markers and the share text all come from it
    const [s, business] = await Promise.all([this.ordersApi.itemsStatus(me, clientId, scope), this.business(t)]);
    const items = s.items.map((i) => ({
      item: i.item,
      variant: i.variant,
      ordered: i.ordered,
      ready: i.ready,
      sent: i.sent,
      delivered: i.delivered,
      status: i.status,
      orders: i.orders.map((o) => o.ref),
    }));
    const view = {
      document: 'items' as const,
      title: `Item status ${s.client}`,
      client: s.client,
      scope: s.scope as 'open' | 'all',
      items,
      share: this.message(s.share.text, s.share),
    };
    const print: PrintItemsStatus = { business, today: this.today(), client: s.client, scope: view.scope, items };
    return { view, html: () => itemsStatusHtml(print) };
  }

  /* ---------- monthly summary ---------- */

  /** Orders placed, pieces delivered, and (with Billing) bills raised and payments received in one month. */
  async monthly(me: AuthUser, clientId: string, month?: string) {
    const t = me.tenantId!;
    await this.core.gate(me, 'orders');
    const client = await this.client(t, clientId);
    const r = resolveMonth(month, this.today());
    const billingOn = (await this.modules(t)).has('billing');
    if (billingOn) await this.billing.ensureBillsForDeliveredParcels(t);
    const [orders, parcels, bills, payments, names, contact, business, farm] = await Promise.all([
      this.core.orders
        .find({ tenantId: t, clientId: client._id, orderDate: { $gte: r.fromDay, $lte: r.toDay }, status: { $nin: ['draft', 'cancelled'] } })
        .sort({ orderDate: 1, number: 1 })
        .lean(),
      this.core.parcels.find({ tenantId: t, clientId: client._id, deliveryStatus: 'delivered', deliveredOn: { $gte: r.fromDay, $lte: r.toDay } }).select('_id').lean(),
      billingOn
        ? this.billing.bills
            .find({ tenantId: t, clientId: client._id, status: { $in: ['ready', 'sent'] }, building: { $ne: true }, date: { $gte: r.fromDay, $lte: r.toDay } })
            .sort({ date: 1, fy: 1, seq: 1 })
            .lean()
        : null,
      billingOn
        ? this.billing.payments.find({ tenantId: t, clientId: client._id, removedAt: null, date: { $gte: r.fromDay, $lte: r.toDay } }).sort({ date: 1, createdAt: 1 }).lean()
        : null,
      this.core.names(t),
      this.core.updatesContact(t, client._id),
      this.business(t),
      this.core.farmName(t),
    ]);
    const [{ totals }, pLines, settled] = await Promise.all([
      this.core.orderNumbers(t, orders.map((o) => o._id)),
      parcels.length ? this.core.parcelLines.find({ tenantId: t, clientId: client._id, parcelId: { $in: parcels.map((p) => p._id) } }).select('itemId variant qty').lean() : [],
      bills ? this.billing.settled(t, bills.map((b) => b._id)) : null,
    ]);
    const byItem = new Map<string, { item: string; variant: string; pieces: number }>();
    for (const l of pLines) {
      const k = `${l.itemId}|${l.variant}`;
      const row = byItem.get(k) ?? { item: names.item.get(id(l.itemId)) ?? 'Item', variant: l.variant, pieces: 0 };
      row.pieces += l.qty;
      byItem.set(k, row);
    }
    const delivered = [...byItem.values()].sort((a, b) => a.item.localeCompare(b.item) || a.variant.localeCompare(b.variant));
    const now = dayOf(new Date());
    const orderRows = orders.map((o) => ({
      ref: displayRef(o),
      orderDate: ymd(o.orderDate),
      dueDate: ymd(o.dueDate),
      pieces: totals.get(id(o._id))?.ordered ?? 0,
      status: ORDER_STATUS[o.status] ?? o.status,
    }));
    const billRows = bills
      ? bills.map((b) => ({ number: b.number, date: ymd(b.date), dueOn: ymd(b.dueOn), total: b.total, status: PAID[payState(b, settled!.get(id(b._id)), now).paidStatus] }))
      : null;
    const payRows = payments ? payments.map((p) => ({ date: ymd(p.date), mode: MODE[p.mode] ?? p.mode, amount: p.amount })) : null;
    const billed = fromPaise(sum((bills ?? []).map((b) => toPaise(b.total))));
    const paid = fromPaise(sum((payments ?? []).map((p) => toPaise(p.amount))));
    const piecesOrdered = sum(orderRows.map((o) => o.pieces));
    const piecesDelivered = sum(delivered.map((d) => d.pieces));
    const label = monthLabel(r.month);
    const text = [
      `Hi ${contact.firstName || client.name}, here is your summary for ${label}:`,
      `• Orders placed: ${orderRows.length} (${piecesOrdered} pieces)`,
      `• Pieces delivered: ${piecesDelivered}`,
      ...delivered.map((d) => `   – ${itemLabel(d.item, d.variant)}: ${d.pieces}`),
      ...(billRows ? [`• Bills raised: ${billRows.length} (${formatInr(billed)})`, `• Payments received: ${formatInr(paid)}`] : []),
      `– ${farm}`,
    ].join('\n');
    const view = {
      document: 'monthly' as const,
      title: `Monthly summary ${label}`,
      client: client.name,
      month: r.month,
      monthLabel: label,
      from: r.from,
      to: r.to,
      ordersPlaced: orderRows.length,
      piecesOrdered,
      piecesDelivered,
      orders: orderRows,
      delivered,
      bills: billRows,
      billed,
      payments: payRows,
      paid,
      share: this.message(text, contact),
    };
    const print: PrintMonthly = { business, today: this.today(), ...view };
    return { view, html: () => monthlyHtml(print) };
  }
}
