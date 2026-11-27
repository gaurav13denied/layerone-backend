import { ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { InjectModel, getModelToken } from '@nestjs/mongoose';
import { Model, Types, isValidObjectId } from 'mongoose';
import { BillingService, payState } from '../billing/billing.service.js';
import type { AuthUser } from '../common/auth.guard.js';
import { Role } from '../common/constants.js';
import { StoredFile } from '../files/files.js';
import { type Oid, OrdersCore, dayDiff, dayOf, displayRef, parseYmd, shortDate, today, ymd } from '../orders/orders.core.js';
import { ACTIVE_STATUSES } from '../orders/orders.schemas.js';
import { Tenant, User } from '../schemas/index.js';
import { WhatsappMessage } from '../whatsapp/whatsapp.schemas.js';
import { ClientNote, FollowUp } from './client-page.schemas.js';
import { Client } from './crm.schemas.js';

/** ownerType of a client's documents in the shared file store. */
export const CLIENT_FILE = 'client';

/* Spec "Who can do what".
 * Orders & CRM: owner and manager edit, everyone else views.
 * Billing & price list: owner and accountant edit, manager views, operator and packer see nothing.
 * WhatsApp drafts: owner and manager only. */
export const CRM_EDIT = [Role.TenantAdmin, Role.Manager];
export const BILLING_VIEW = [Role.TenantAdmin, Role.Manager, Role.Accountant];
export const MESSAGE_VIEW = [Role.TenantAdmin, Role.Manager];

/** What one viewer may see on a client page: the farm's modules and their own role. */
export interface Access {
  edit: boolean;
  orders: boolean;
  parcels: boolean;
  billing: boolean;
  messages: boolean;
}

export const TIMELINE_TYPES = ['order', 'parcel', 'delivery', 'bill', 'payment', 'message', 'note', 'followup', 'document'] as const;
export type TimelineType = (typeof TIMELINE_TYPES)[number];

export interface TimelineEntry {
  /** `${type}:${record id}`, unique in the feed. */
  id: string;
  type: TimelineType;
  at: Date;
  title: string;
  detail: string;
  /** Rupees. Only ever set for viewers with billing access. */
  amount: number | null;
  /** Who did it, when the app knows. */
  by: string;
  /** The screen that holds the record. */
  href: string | null;
}

/** A feed row before its text is written: enough to sort and cut a page. */
interface Pending {
  type: TimelineType;
  id: string;
  at: Date;
  build: () => Omit<TimelineEntry, 'id' | 'type' | 'at'>;
}

/** Newest rows read per kind of record; far above what one client builds up. */
const MAX_PER_SOURCE = 5000;
const PARCEL_STATUS: Record<string, string> = {
  booked: 'Booked',
  picked_up: 'Picked up',
  in_transit: 'In transit',
  out_for_delivery: 'Out for delivery',
  delivered: 'Delivered',
  returned: 'Returned',
};
const MODE_LABEL: Record<string, string> = { upi: 'UPI', bank: 'Bank transfer', cash: 'Cash' };
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const clip = (s: string, n = 180) => {
  const flat = s.replace(/\s+/g, ' ').trim();
  return flat.length > n ? `${flat.slice(0, n - 1)}…` : flat;
};

/**
 * When a record with a calendar day (ordered, shipped, billed, paid on)
 * belongs in the feed: the moment it was entered if that was the same day,
 * otherwise midday of its own day, so a back-dated record sits where it happened.
 */
export function momentOf(day: Date, enteredAt: Date | undefined): Date {
  if (enteredAt && dayOf(enteredAt).getTime() === day.getTime()) return enteredAt;
  return new Date(`${ymd(day)}T06:30:00.000Z`);
}

/**
 * Everything the client page reads from other areas. Orders, Billing and
 * WhatsApp all import CrmModule, so CrmModule cannot import them back: their
 * services and models are looked up when first used.
 */
@Injectable()
export class ClientPageService {
  constructor(
    private readonly ref: ModuleRef,
    @InjectModel(Client.name) private readonly clients: Model<Client>,
    @InjectModel(FollowUp.name) private readonly followUps: Model<FollowUp>,
    @InjectModel(ClientNote.name) private readonly notes: Model<ClientNote>,
    @InjectModel(Tenant.name) private readonly tenants: Model<Tenant>,
    @InjectModel(User.name) private readonly users: Model<User>,
    @InjectModel(StoredFile.name) private readonly files: Model<StoredFile>,
  ) {}

  private get core() {
    return this.ref.get(OrdersCore, { strict: false });
  }
  private get billing() {
    return this.ref.get(BillingService, { strict: false });
  }
  private get messages() {
    return this.ref.get<Model<WhatsappMessage>>(getModelToken(WhatsappMessage.name), { strict: false });
  }

  /** The farm's modules; 403 when CRM is not one of them. */
  private async modules(me: AuthUser) {
    const tenant = await this.tenants.findById(me.tenantId).select('modules').lean();
    const modules = new Set(tenant?.modules ?? []);
    if (!modules.has('crm')) throw new ForbiddenException('Clients & CRM is not switched on for this farm');
    return modules;
  }

  async gate(me: AuthUser) {
    await this.modules(me);
  }

  async access(me: AuthUser): Promise<Access> {
    const m = await this.modules(me);
    return {
      edit: CRM_EDIT.includes(me.role),
      orders: m.has('orders'),
      parcels: m.has('delivery'),
      billing: m.has('billing') && BILLING_VIEW.includes(me.role),
      messages: m.has('whatsapp') && MESSAGE_VIEW.includes(me.role),
    };
  }

  /** This farm's client, or 404. Also applies the CRM module gate. */
  async client(me: AuthUser, id: string) {
    await this.gate(me);
    const client = isValidObjectId(id) ? await this.clients.findOne({ _id: id, tenantId: me.tenantId }).lean() : null;
    if (!client) throw new NotFoundException('Client not found');
    return client;
  }

  /** id -> name for people of this farm. */
  async people(tenantId: Oid, ids: unknown[]): Promise<Map<string, string>> {
    const wanted = [...new Set(ids.filter(Boolean).map(String))];
    if (!wanted.length) return new Map();
    const rows = await this.users.find({ tenantId, _id: { $in: wanted } }).select('name').lean();
    return new Map(rows.map((u) => [String(u._id), u.name]));
  }

  /* ====================================================================== */
  /* At a glance                                                            */
  /* ====================================================================== */

  /** Open orders, pieces left to send, owed and average days to pay: all worked out from records. */
  async overview(me: AuthUser, clientId: Oid) {
    const tenantId = me.tenantId!;
    const can = await this.access(me);
    const [orders, money, followUps] = await Promise.all([
      can.orders ? this.orderGlance(tenantId, clientId) : null,
      can.billing ? this.moneyGlance(tenantId, clientId) : null,
      this.followUps.find({ tenantId, clientId, doneAt: null }).select('dueDate').lean(),
    ]);
    const now = today().getTime();
    return {
      can,
      today: ymd(today()),
      orders,
      billing: money,
      followUps: { open: followUps.length, due: followUps.filter((f) => f.dueDate.getTime() <= now).length },
    };
  }

  private async orderGlance(tenantId: Oid, clientId: Oid) {
    const core = this.core;
    const open = await core.orders.find({ tenantId, clientId, status: { $in: ACTIVE_STATUSES } }).select('_id').lean();
    const { lines, numbers } = await core.orderNumbers(tenantId, open.map((o) => o._id));
    const piecesLeftToSend = lines.reduce((sum, l) => {
      const n = numbers.get(String(l._id))!;
      return sum + Math.max(0, n.ordered - n.sent);
    }, 0);
    return { openOrders: open.length, piecesLeftToSend };
  }

  private async moneyGlance(tenantId: Oid, clientId: Oid) {
    const billing = this.billing;
    // a delivered parcel always has its bill before money is added up
    await billing.ensureBillsForDeliveredParcels(tenantId);
    const bills = await billing.bills
      .find({ tenantId, clientId, status: { $in: ['ready', 'sent'] }, building: { $ne: true } })
      .select('status total date dueOn')
      .lean();
    const settled = await billing.settled(tenantId, bills.map((b) => b._id));
    const now = today();
    let owed = 0;
    let overdue = 0;
    const daysToPay: number[] = [];
    for (const b of bills) {
      const s = payState(b, settled.get(String(b._id)), now);
      // summed in paise so rupee fractions never drift
      owed += Math.round(s.balance * 100);
      if (s.overdue) overdue += Math.round(s.balance * 100);
      if (s.paidOn) daysToPay.push(dayDiff(parseYmd(s.paidOn), b.date));
    }
    return {
      owed: owed / 100,
      overdue: overdue / 100,
      /** Spec: average bill date to paid date. null until a bill has been paid in full. */
      avgDaysToPay: daysToPay.length ? Math.round((daysToPay.reduce((a, b) => a + b, 0) / daysToPay.length) * 10) / 10 : null,
      billsPaid: daysToPay.length,
    };
  }

  /* ====================================================================== */
  /* Activity timeline                                                      */
  /* ====================================================================== */

  /** One feed, newest first, of the records this viewer may see. */
  async timeline(me: AuthUser, clientId: Oid, page: number, limit: number) {
    const tenantId = me.tenantId!;
    const can = await this.access(me);
    const sources = await Promise.all([
      can.orders ? this.orderEvents(tenantId, clientId) : [],
      can.parcels ? this.parcelEvents(tenantId, clientId) : [],
      can.billing ? this.billEvents(tenantId, clientId) : [],
      can.billing ? this.paymentEvents(tenantId, clientId) : [],
      can.messages ? this.messageEvents(tenantId, clientId) : [],
      this.noteEvents(tenantId, clientId),
      this.followUpEvents(tenantId, clientId),
      this.documentEvents(tenantId, clientId),
    ]);
    const all: Pending[] = sources.flat();
    all.sort((a, b) => b.at.getTime() - a.at.getTime() || b.id.localeCompare(a.id) || a.type.localeCompare(b.type));
    const start = (page - 1) * limit;
    const items: TimelineEntry[] = all
      .slice(start, start + limit)
      .map((p) => ({ id: `${p.type}:${p.id}`, type: p.type, at: p.at, ...p.build() }));
    return { items, total: all.length, page, limit, hasMore: start + items.length < all.length };
  }

  private async orderEvents(tenantId: Oid, clientId: Oid): Promise<Pending[]> {
    const core = this.core;
    const orders = await core.orders
      .find({ tenantId, clientId, status: { $ne: 'draft' } })
      .sort({ orderDate: -1, createdAt: -1 })
      .limit(MAX_PER_SOURCE)
      .lean();
    if (!orders.length) return [];
    const [lines, people] = await Promise.all([
      core.lines.find({ tenantId, orderId: { $in: orders.map((o) => o._id) } }).select('orderId qty packOf').lean(),
      this.people(tenantId, orders.map((o) => o.createdBy)),
    ]);
    const size = new Map<string, { lines: number; pieces: number }>();
    for (const l of lines) {
      const s = size.get(String(l.orderId)) ?? { lines: 0, pieces: 0 };
      size.set(String(l.orderId), { lines: s.lines + 1, pieces: s.pieces + l.qty * l.packOf });
    }
    return orders.map((o) => ({
      type: 'order' as const,
      id: String(o._id),
      at: momentOf(o.orderDate, o.createdAt),
      build: () => {
        const s = size.get(String(o._id)) ?? { lines: 0, pieces: 0 };
        const state =
          o.status === 'cancelled' ? `Cancelled: ${o.cancelReason}`
          : o.status === 'short_closed' ? `Short-closed: ${o.shortCloseReason}`
          : `due ${shortDate(o.dueDate)}`;
        return {
          title: `Order ${displayRef(o)} ${o.source === 'whatsapp' ? 'approved from WhatsApp' : 'added'}`,
          detail: `${plural(s.lines, 'line')} · ${plural(s.pieces, 'piece')} · ${state}`,
          amount: null,
          by: o.createdBy ? (people.get(String(o.createdBy)) ?? '') : '',
          href: `/app/orders?order=${String(o._id)}`,
        };
      },
    }));
  }

  private async parcelEvents(tenantId: Oid, clientId: Oid): Promise<Pending[]> {
    const core = this.core;
    const parcels = await core.parcels.find({ tenantId, clientId }).sort({ shippedOn: -1, createdAt: -1 }).limit(MAX_PER_SOURCE).lean();
    if (!parcels.length) return [];
    const [lines, events, people] = await Promise.all([
      core.parcelLines.find({ tenantId, parcelId: { $in: parcels.map((p) => p._id) } }).select('parcelId qty').lean(),
      core.events.find({ tenantId, parcelId: { $in: parcels.map((p) => p._id) }, status: 'delivered' }).select('parcelId at').sort({ at: 1 }).lean(),
      this.people(tenantId, parcels.map((p) => p.createdBy)),
    ]);
    const pieces = new Map<string, number>();
    for (const l of lines) pieces.set(String(l.parcelId), (pieces.get(String(l.parcelId)) ?? 0) + l.qty);
    const deliveredAt = new Map(events.map((e) => [String(e.parcelId), e.at]));
    const out: Pending[] = [];
    for (const p of parcels) {
      const id = String(p._id);
      const count = plural(pieces.get(id) ?? 0, 'piece');
      const href = `/app/delivery?parcel=${id}`;
      const shipped = momentOf(p.shippedOn, p.createdAt);
      out.push({
        type: 'parcel',
        id,
        at: shipped,
        build: () => ({
          title: `Parcel sent · ${count}`,
          detail: [p.courier === 'local' ? 'Local delivery' : p.awb ? `AWB ${p.awb}` : 'Courier', `now ${(PARCEL_STATUS[p.deliveryStatus] ?? p.deliveryStatus).toLowerCase()}`].join(' · '),
          amount: null,
          by: p.createdBy ? (people.get(String(p.createdBy)) ?? '') : '',
          href,
        }),
      });
      // A local parcel that counts as delivered when logged is one event, not two.
      if (p.deliveryStatus !== 'delivered' || !p.deliveredOn) continue;
      if (p.courier === 'local' && p.deliveredOn.getTime() === p.shippedOn.getTime()) continue;
      const at = momentOf(p.deliveredOn, deliveredAt.get(id));
      out.push({
        type: 'delivery',
        id,
        // delivered the day it was shipped, entered later: it still comes after "sent"
        at: at.getTime() > shipped.getTime() ? at : new Date(shipped.getTime() + 1),
        build: () => ({ title: `Parcel delivered · ${count}`, detail: p.awb ? `AWB ${p.awb}` : 'Local delivery', amount: null, by: '', href }),
      });
    }
    return out;
  }

  private async billEvents(tenantId: Oid, clientId: Oid): Promise<Pending[]> {
    const billing = this.billing;
    await billing.ensureBillsForDeliveredParcels(tenantId);
    // a draft is not yet a bill anyone can be asked to pay
    const bills = await billing.bills
      .find({ tenantId, clientId, status: { $ne: 'draft' }, building: { $ne: true } })
      .sort({ date: -1, createdAt: -1 })
      .limit(MAX_PER_SOURCE)
      .lean();
    return bills.map((b) => ({
      type: 'bill' as const,
      id: String(b._id),
      at: momentOf(b.date, b.createdAt),
      build: () => ({
        title: `Bill ${b.number} made`,
        detail:
          b.status === 'cancelled' ? `Cancelled: ${b.cancelReason}`
          : `${b.status === 'sent' ? 'Sent to the client' : 'Ready to send'} · due ${shortDate(b.dueOn)}`,
        amount: b.total,
        by: '',
        href: `/app/billing?bill=${String(b._id)}`,
      }),
    }));
  }

  private async paymentEvents(tenantId: Oid, clientId: Oid): Promise<Pending[]> {
    const pays = await this.billing.payments
      .find({ tenantId, clientId, removedAt: null })
      .sort({ date: -1, createdAt: -1 })
      .limit(MAX_PER_SOURCE)
      .lean();
    const people = await this.people(tenantId, pays.map((p) => p.createdBy));
    return pays.map((p) => ({
      type: 'payment' as const,
      id: String(p._id),
      at: momentOf(p.date, p.createdAt),
      build: () => ({
        title: 'Payment received',
        detail: [MODE_LABEL[p.mode] ?? p.mode, p.reference, p.tdsDeducted > 0 ? `plus TDS ₹${p.tdsDeducted.toLocaleString('en-IN')}` : ''].filter(Boolean).join(' · '),
        amount: p.amount,
        by: p.createdBy ? (people.get(String(p.createdBy)) ?? '') : '',
        href: '/app/billing',
      }),
    }));
  }

  private async messageEvents(tenantId: Oid, clientId: Oid): Promise<Pending[]> {
    const rows = await this.messages.find({ tenantId, clientId }).sort({ receivedAt: -1 }).limit(MAX_PER_SOURCE).lean();
    const people = await this.people(tenantId, rows.map((m) => m.sentBy));
    return rows.map((m) => ({
      type: 'message' as const,
      id: String(m._id),
      at: m.sentAt ?? m.receivedAt,
      build: () => ({
        title:
          m.direction === 'in' ? 'WhatsApp message received'
          : m.status === 'prepared' ? 'WhatsApp message prepared, not marked as sent'
          : m.status === 'failed' ? 'WhatsApp message failed'
          : 'WhatsApp message sent',
        detail: clip(m.body),
        amount: null,
        by: m.sentBy ? (people.get(String(m.sentBy)) ?? '') : '',
        href: null,
      }),
    }));
  }

  private async noteEvents(tenantId: Oid, clientId: Oid): Promise<Pending[]> {
    const rows = await this.notes.find({ tenantId, clientId }).sort({ createdAt: -1 }).limit(MAX_PER_SOURCE).lean();
    const people = await this.people(tenantId, rows.map((n) => n.authorId));
    return rows.map((n) => ({
      type: 'note' as const,
      id: String(n._id),
      at: n.createdAt,
      build: () => ({ title: 'Note added', detail: clip(n.text), amount: null, by: people.get(String(n.authorId)) ?? '', href: null }),
    }));
  }

  private async followUpEvents(tenantId: Oid, clientId: Oid): Promise<Pending[]> {
    const rows = await this.followUps.find({ tenantId, clientId, doneAt: { $ne: null } }).sort({ doneAt: -1 }).limit(MAX_PER_SOURCE).lean();
    const people = await this.people(tenantId, rows.map((f) => f.doneBy));
    return rows.map((f) => ({
      type: 'followup' as const,
      id: String(f._id),
      at: f.doneAt!,
      build: () => ({
        title: `Follow-up done: ${f.title}`,
        detail: `Was due ${shortDate(f.dueDate)}`,
        amount: null,
        by: f.doneBy ? (people.get(String(f.doneBy)) ?? '') : '',
        href: null,
      }),
    }));
  }

  private async documentEvents(tenantId: Oid, clientId: Oid): Promise<Pending[]> {
    const rows = await this.files
      .find({ tenantId, ownerType: CLIENT_FILE, ownerId: new Types.ObjectId(String(clientId)) as never })
      .sort({ createdAt: -1 })
      .limit(MAX_PER_SOURCE)
      .lean();
    const people = await this.people(tenantId, rows.map((f) => f.uploadedBy));
    return rows.map((f) => ({
      type: 'document' as const,
      id: String(f._id),
      at: f.createdAt,
      build: () => ({
        title: 'Document added',
        detail: f.name,
        amount: null,
        by: f.uploadedBy ? (people.get(String(f.uploadedBy)) ?? '') : '',
        href: null,
      }),
    }));
  }
}
