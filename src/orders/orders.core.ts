import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types, isValidObjectId } from 'mongoose';
import type { AuthUser } from '../common/auth.guard.js';
import { MODULES, Role } from '../common/constants.js';
import { Client, Contact, Item } from '../crm/crm.schemas.js';
import { Tenant, User } from '../schemas/index.js';
import { SettingsService } from '../settings/settings.js';
import { BusinessSettings, Location } from '../settings/settings.schemas.js';
import {
  ACTIVE_STATUSES,
  BAD_REASONS,
  type DeliveryStatus,
  Harvest,
  MANUAL_STATUSES,
  Order,
  OrderLine,
  type OrderStatus,
  Parcel,
  ParcelLine,
  TrackingEvent,
} from './orders.schemas.js';

export type Oid = Types.ObjectId;
export type Lean<T> = T & { _id: Oid };

/* ---------- calendar dates ----------
 * Order, due, shipped and delivered dates are calendar days. They are stored
 * as UTC midnight and sent to the browser as "YYYY-MM-DD". "Today" is the
 * farm's day, not the server's. */
export const FARM_TZ = process.env.FARM_TZ ?? 'Asia/Kolkata';
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
export const DAY_MS = 86_400_000;
export const parseYmd = (s: string) => new Date(`${s}T00:00:00.000Z`);
export const ymd = (d: Date) => d.toISOString().slice(0, 10);
export const ymdOrNull = (d: Date | null | undefined) => (d ? ymd(d) : null);
export const addDays = (d: Date, n: number) => new Date(d.getTime() + n * DAY_MS);
export const dayDiff = (a: Date, b: Date) => Math.round((a.getTime() - b.getTime()) / DAY_MS);
/** "4 Nov" */
export const shortDate = (d: Date) => `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`;
/** The farm's calendar day for a moment in time, as UTC midnight. */
export function dayOf(at: Date): Date {
  return parseYmd(new Intl.DateTimeFormat('en-CA', { timeZone: FARM_TZ }).format(at));
}
export const today = () => dayOf(new Date());
/** Monday of the week that holds `d`. */
export const weekStart = (d: Date) => addDays(d, -((d.getUTCDay() + 6) % 7));

export const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
export const displayRef = (o: { ref: string; number: number }) => o.ref || `#${o.number}`;
export const itemLabel = (name: string, variant: string) => (variant ? `${name} (${variant})` : name);
const key = (a: unknown, b: unknown) => `${String(a)}|${String(b)}`;

/** The five markers plus what they are measured against. All in pieces. */
export interface Markers {
  ordered: number;
  printed: number;
  sent: number;
  delivered: number;
  billed: number;
  paid: number;
}
export interface LineNumbers extends Markers {
  /** Harvest records against the line, good or bad. */
  harvests: number;
}
export const ZERO: Markers = { ordered: 0, printed: 0, sent: 0, delivered: 0, billed: 0, paid: 0 };
export function addMarkers(a: Markers, b: Markers): Markers {
  return {
    ordered: a.ordered + b.ordered,
    printed: a.printed + b.printed,
    sent: a.sent + b.sent,
    delivered: a.delivered + b.delivered,
    billed: a.billed + b.billed,
    paid: a.paid + b.paid,
  };
}

/* ---------- Billing hook ----------
 * Billed and Paid are "pieces in parcels whose bill exists / is paid". Orders
 * does not own bills. Until the Billing sprint registers its own resolver with
 * `OrdersCore.setParcelBilling`, a parcel counts as billed when Billing has
 * set its `billId`, and nothing counts as paid. */
export interface ParcelBilling {
  billed: boolean;
  paid: boolean;
}
export type ParcelBillingResolver = (
  tenantId: Oid,
  parcels: { _id: Oid; billId: Oid | null }[],
) => Promise<Map<string, ParcelBilling>>;

const defaultParcelBilling: ParcelBillingResolver = async (_tenantId, parcels) =>
  new Map(parcels.map((p) => [String(p._id), { billed: !!p.billId, paid: false }]));

/* ---------- Delivered hook ----------
 * Called right after a parcel becomes delivered (a status change, or a local
 * parcel that counts as delivered when logged). Billing registers itself here
 * with `OrdersCore.setOnDelivered` to make the bill at once. */
export type DeliveredHook = (tenantId: Oid, parcelId: Oid) => unknown;

/* ---------- Planned hook ----------
 * The status engine works from records Orders owns, so it cannot see the
 * weekly plan. The plan registers a provider with
 * `OrdersCore.setPlannedProvider` that says whether an order is on a published
 * plan; such an order shows as "in production" even before its first harvest.
 * Default: never planned. */
export type PlannedProvider = (tenantId: Oid, orderId: Oid) => boolean | Promise<boolean>;

export type Risk = 'urgent' | 'attention' | null;

/** urgent: past due and not every piece is in a parcel; attention: due soon and not fully printed. */
export function riskOf(
  o: { status: string; dueDate: Date },
  m: Markers,
  now: Date,
  dueSoonDays: number,
): Risk {
  if (!ACTIVE_STATUSES.includes(o.status as OrderStatus)) return null;
  const days = dayDiff(o.dueDate, now);
  if (days < 0 && o.status !== 'sent') return 'urgent';
  if (days >= 0 && days <= dueSoonDays && m.printed < m.ordered) return 'attention';
  return null;
}

export interface HarvestInput {
  tenantId: Oid;
  orderLineId: string | Oid;
  good: number;
  bad?: number;
  badReason?: string;
  /** Empty = the farm's default location. */
  locationId?: string | Oid | null;
  harvestedBy?: string | Oid | null;
  harvestedAt?: Date;
  printerId?: string | Oid | null;
  printJobId?: string | Oid | null;
}

export interface StockRow {
  locationId: string;
  line: Lean<OrderLine>;
  order: Lean<Order>;
  qty: number;
}

/**
 * Everything Orders and Stock & delivery work out from records: the five
 * markers, printed stock, the order status engine, and the one place a
 * harvest is written. Other modules (Printing, Billing, the dashboard) inject
 * this instead of re-deriving the numbers.
 */
@Injectable()
export class OrdersCore {
  private readonly log = new Logger('Orders');
  private parcelBilling: ParcelBillingResolver = defaultParcelBilling;
  private deliveredHook: DeliveredHook | null = null;
  private plannedProvider: PlannedProvider = () => false;

  constructor(
    @InjectModel(Tenant.name) readonly tenants: Model<Tenant>,
    @InjectModel(User.name) readonly users: Model<User>,
    @InjectModel(Client.name) readonly clients: Model<Client>,
    @InjectModel(Contact.name) readonly contacts: Model<Contact>,
    @InjectModel(Item.name) readonly items: Model<Item>,
    @InjectModel(Location.name) readonly locationModel: Model<Location>,
    @InjectModel(BusinessSettings.name) readonly settingsModel: Model<BusinessSettings>,
    @InjectModel(Order.name) readonly orders: Model<Order>,
    @InjectModel(OrderLine.name) readonly lines: Model<OrderLine>,
    @InjectModel(Harvest.name) readonly harvests: Model<Harvest>,
    @InjectModel(Parcel.name) readonly parcels: Model<Parcel>,
    @InjectModel(ParcelLine.name) readonly parcelLines: Model<ParcelLine>,
    @InjectModel(TrackingEvent.name) readonly events: Model<TrackingEvent>,
    private readonly settingsService: SettingsService,
  ) {}

  /** Billing calls this once (e.g. in onModuleInit) to supply real billed / paid status per parcel. */
  setParcelBilling(resolver: ParcelBillingResolver) {
    this.parcelBilling = resolver;
  }

  /** Billing calls this once to be told the moment a parcel is delivered. null removes the hook. */
  setOnDelivered(hook: DeliveredHook | null) {
    this.deliveredHook = hook;
  }

  /** Runs the delivered hook. A failure in it (billing) never breaks parcel logging. */
  async parcelDelivered(tenantId: Oid, parcelId: Oid) {
    if (!this.deliveredHook) return;
    try {
      await this.deliveredHook(tenantId, parcelId);
    } catch (e) {
      this.log.error(`Delivered hook failed for parcel ${String(parcelId)}: ${(e as Error).message}`);
    }
  }

  /** The weekly plan calls this once to say which orders are on a published plan. null restores the default (none). */
  setPlannedProvider(provider: PlannedProvider | null) {
    this.plannedProvider = provider ?? (() => false);
  }

  /** True while the order has work on a published weekly plan (false when no plan module registered). */
  async isPlanned(tenantId: Oid, orderId: Oid) {
    return !!(await this.plannedProvider(tenantId, orderId));
  }

  /** True while the parcel has a bill that counts (Billing says so; a cancelled bill does not). */
  async parcelBilled(tenantId: Oid, parcel: { _id: Oid; billId: Oid | null }) {
    return (await this.parcelBilling(tenantId, [parcel])).get(String(parcel._id))?.billed ?? false;
  }

  /** 403 unless the module is switched on for the farm and (optionally) the role may edit. */
  async gate(me: AuthUser, moduleKey: string, roles?: Role[]) {
    const ok = await this.tenants.exists({ _id: me.tenantId, modules: moduleKey });
    if (!ok) {
      const name = MODULES.find((m) => m.key === moduleKey)?.name ?? moduleKey;
      throw new ForbiddenException(`${name} is not switched on for this farm`);
    }
    if (roles && !roles.includes(me.role)) throw new ForbiddenException('You do not have access to this');
  }

  /* ---------- settings and locations ---------- */

  async settings(tenantId: Oid) {
    const s = await this.settingsModel.findOne({ tenantId }).select('dueDateDefaultDays dueSoonDays').lean();
    // Same defaults as the BusinessSettings schema, for a farm that has not saved settings yet.
    return { dueDateDefaultDays: s?.dueDateDefaultDays ?? 7, dueSoonDays: s?.dueSoonDays ?? 2 };
  }

  /** Active locations, default first. A farm with none gets its default one here. */
  async locations(tenantId: Oid): Promise<Lean<Location>[]> {
    // SettingsService owns the lazy "Main" (race-safe); here only the active ones, default first, then oldest first.
    const list = (await this.settingsService.locationsFor(tenantId)).filter((l) => l.active);
    return list.sort(
      (a, b) => Number(b.isDefault) - Number(a.isDefault) || new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime(),
    );
  }

  /** The given location, or the farm's default when none is given. */
  async location(tenantId: Oid, id?: string | Oid | null): Promise<Lean<Location>> {
    const all = await this.locations(tenantId);
    if (!id) {
      if (!all.length) throw new BadRequestException('Add a location under Settings first');
      return all[0];
    }
    const found = all.find((l) => String(l._id) === String(id));
    if (!found) throw new NotFoundException('Location not found');
    return found;
  }

  /** id -> name maps for everything a view needs to label. */
  async names(tenantId: Oid) {
    const [clients, items, locations] = await Promise.all([
      this.clients.find({ tenantId }).select('name').lean(),
      this.items.find({ tenantId }).select('name').lean(),
      this.locationModel.find({ tenantId }).select('name').lean(),
    ]);
    const map = (list: { _id: unknown; name: string }[]) => new Map(list.map((x) => [String(x._id), x.name]));
    return { client: map(clients), item: map(items), location: map(locations) };
  }

  async find<T>(model: Model<T>, tenantId: Oid | null, id: string, what: string) {
    const doc = isValidObjectId(id) ? await model.findOne({ _id: id, tenantId } as never) : null;
    if (!doc) throw new NotFoundException(`${what} not found`);
    return doc;
  }

  /* ---------- the five markers ---------- */

  /** Ordered, printed, sent, delivered, billed and paid for each line, worked out from records. */
  async lineNumbers(tenantId: Oid, lines: Lean<OrderLine>[]): Promise<Map<string, LineNumbers>> {
    const out = new Map<string, LineNumbers>(
      lines.map((l) => [String(l._id), { ...ZERO, ordered: l.qty * l.packOf, harvests: 0 }]),
    );
    if (!lines.length) return out;
    const lineIds = lines.map((l) => l._id);
    const [harvests, pLines] = await Promise.all([
      this.harvests.find({ tenantId, orderLineId: { $in: lineIds } }).select('orderLineId good').lean(),
      this.parcelLines.find({ tenantId, orderLineId: { $in: lineIds } }).select('orderLineId parcelId qty').lean(),
    ]);
    for (const h of harvests) {
      const n = out.get(String(h.orderLineId))!;
      n.printed += h.good;
      n.harvests += 1;
    }
    if (pLines.length) {
      const parcels = await this.parcels
        .find({ tenantId, _id: { $in: [...new Set(pLines.map((p) => String(p.parcelId)))] } })
        .select('deliveryStatus billId')
        .lean();
      const billing = await this.parcelBilling(tenantId, parcels);
      const byId = new Map(parcels.map((p) => [String(p._id), p]));
      for (const pl of pLines) {
        const parcel = byId.get(String(pl.parcelId));
        if (!parcel) continue;
        const n = out.get(String(pl.orderLineId))!;
        const b = billing.get(String(parcel._id));
        n.sent += pl.qty;
        if (parcel.deliveryStatus === 'delivered') n.delivered += pl.qty;
        if (b?.billed) n.billed += pl.qty;
        if (b?.paid) n.paid += pl.qty;
      }
    }
    return out;
  }

  /** Lines and marker totals for a set of orders. */
  async orderNumbers(tenantId: Oid, orderIds: Oid[]) {
    const lines = orderIds.length
      ? await this.lines.find({ tenantId, orderId: { $in: orderIds } }).sort({ createdAt: 1, _id: 1 }).lean()
      : [];
    const numbers = await this.lineNumbers(tenantId, lines);
    const linesByOrder = new Map<string, Lean<OrderLine>[]>();
    const totals = new Map<string, Markers & { harvests: number }>();
    for (const l of lines) {
      const id = String(l.orderId);
      const n = numbers.get(String(l._id))!;
      linesByOrder.set(id, [...(linesByOrder.get(id) ?? []), l]);
      const t = totals.get(id) ?? { ...ZERO, harvests: 0 };
      totals.set(id, { ...addMarkers(t, n), harvests: t.harvests + n.harvests });
    }
    return { lines, numbers, linesByOrder, totals };
  }

  /* ---------- status engine ---------- */

  /** Where the records say an order stands (spec: order lifecycle). */
  static statusFrom(lineNumbers: LineNumbers[]): OrderStatus {
    if (!lineNumbers.length) return 'open';
    if (lineNumbers.every((n) => n.delivered >= n.ordered)) return 'closed';
    if (lineNumbers.every((n) => n.sent >= n.ordered)) return 'sent';
    if (lineNumbers.some((n) => n.sent > 0)) return 'part_sent';
    // `recalc` also moves an open order here when it is on a published plan (see PlannedProvider).
    if (lineNumbers.some((n) => n.harvests > 0)) return 'in_production';
    return 'open';
  }

  /** Re-derives the status of these orders. Call after any harvest, parcel or delivery change. */
  async recalc(tenantId: Oid, orderIds: (Oid | string)[]) {
    const ids = [...new Set(orderIds.map(String))].map((id) => new Types.ObjectId(id));
    if (!ids.length) return;
    const orders = await this.orders
      .find({ tenantId, _id: { $in: ids }, status: { $nin: MANUAL_STATUSES } })
      .select('status')
      .lean();
    if (!orders.length) return;
    const { linesByOrder, numbers } = await this.orderNumbers(tenantId, orders.map((o) => o._id));
    await Promise.all(
      orders.map(async (o) => {
        let next = OrdersCore.statusFrom(
          (linesByOrder.get(String(o._id)) ?? []).map((l) => numbers.get(String(l._id))!),
        );
        // Nothing harvested or sent yet, but the order is on a published plan: it is in production.
        if (next === 'open' && (await this.plannedProvider(tenantId, o._id))) next = 'in_production';
        return next === o.status ? null : this.orders.updateOne({ _id: o._id, tenantId }, { $set: { status: next } });
      }),
    );
  }

  /* ---------- printed stock ---------- */

  /** Printed − pieces in parcels, per order line and location. Key: `${lineId}|${locationId}`. */
  async stockByLine(tenantId: Oid, lineIds: Oid[]): Promise<Map<string, number>> {
    const stock = new Map<string, number>();
    if (!lineIds.length) return stock;
    const [harvests, pLines] = await Promise.all([
      this.harvests.find({ tenantId, orderLineId: { $in: lineIds } }).select('orderLineId locationId good').lean(),
      this.parcelLines.find({ tenantId, orderLineId: { $in: lineIds } }).select('orderLineId parcelId qty').lean(),
    ]);
    for (const h of harvests) {
      const k = key(h.orderLineId, h.locationId);
      stock.set(k, (stock.get(k) ?? 0) + h.good);
    }
    if (pLines.length) {
      const parcels = await this.parcels
        .find({ tenantId, _id: { $in: [...new Set(pLines.map((p) => String(p.parcelId)))] } })
        .select('locationId')
        .lean();
      const where = new Map(parcels.map((p) => [String(p._id), String(p.locationId)]));
      for (const pl of pLines) {
        const loc = where.get(String(pl.parcelId));
        if (!loc) continue;
        const k = key(pl.orderLineId, loc);
        stock.set(k, (stock.get(k) ?? 0) - pl.qty);
      }
    }
    return stock;
  }

  /**
   * Printed stock waiting to ship: one row per order line and location with
   * pieces on hand, oldest order first. Only orders still in play count;
   * cancelled and short-closed orders have released their pieces.
   */
  async stock(tenantId: Oid, filter: { clientId?: Oid; locationId?: Oid | string } = {}): Promise<StockRow[]> {
    const orders = await this.orders
      .find({ tenantId, status: { $in: ACTIVE_STATUSES }, ...(filter.clientId ? { clientId: filter.clientId } : {}) })
      .lean();
    if (!orders.length) return [];
    const lines = await this.lines.find({ tenantId, orderId: { $in: orders.map((o) => o._id) } }).lean();
    const stock = await this.stockByLine(tenantId, lines.map((l) => l._id));
    const orderById = new Map(orders.map((o) => [String(o._id), o]));
    const lineById = new Map(lines.map((l) => [String(l._id), l]));
    const rows: StockRow[] = [];
    for (const [k, qty] of stock) {
      const [lineId, locationId] = k.split('|');
      if (qty <= 0 || (filter.locationId && String(filter.locationId) !== locationId)) continue;
      const line = lineById.get(lineId)!;
      rows.push({ locationId, line, order: orderById.get(String(line.orderId))!, qty });
    }
    return rows.sort(
      (a, b) => a.order.orderDate.getTime() - b.order.orderDate.getTime() || a.order.number - b.order.number,
    );
  }

  /* ---------- harvests ---------- */

  /**
   * The one place a harvest is written. "Record printed pieces" calls it now;
   * the Printing sprint calls it when a person confirms a finished plate.
   * Good pieces go into printed stock at the location against the order line.
   */
  async recordHarvest(input: HarvestInput) {
    const { tenantId } = input;
    const good = input.good;
    const bad = input.bad ?? 0;
    if (!Number.isInteger(good) || !Number.isInteger(bad) || good < 0 || bad < 0) {
      throw new BadRequestException('Good and bad pieces must be whole numbers');
    }
    if (good + bad < 1) throw new BadRequestException('Enter at least one good or bad piece');
    const badReason = (input.badReason ?? '').trim();
    if (bad > 0 && !(BAD_REASONS as readonly string[]).includes(badReason)) {
      throw new BadRequestException(`Bad pieces need a reason: ${BAD_REASONS.join(', ')}`);
    }
    const line = await this.find(this.lines, tenantId, String(input.orderLineId), 'Order line');
    const order = await this.orders.findOne({ _id: line.orderId, tenantId }).select('status').lean();
    if (!order) throw new NotFoundException('Order not found');
    if (!ACTIVE_STATUSES.includes(order.status)) {
      throw new BadRequestException(`This order is ${order.status.replace('_', '-')}; pieces cannot be recorded against it`);
    }
    const harvestedAt = input.harvestedAt ?? new Date();
    if (harvestedAt.getTime() > Date.now() + 5 * 60_000) {
      throw new BadRequestException('Harvest time cannot be in the future');
    }
    const location = await this.location(tenantId, input.locationId);
    const harvest = await this.harvests.create({
      tenantId,
      orderLineId: line._id,
      orderId: line.orderId,
      itemId: line.itemId,
      variant: line.variant,
      locationId: location._id,
      good,
      bad,
      badReason: bad > 0 ? badReason : '',
      harvestedBy: input.harvestedBy ?? null,
      harvestedAt,
      printerId: input.printerId ?? null,
      printJobId: input.printJobId ?? null,
    });
    await this.recalc(tenantId, [line.orderId]);
    return harvest.toObject();
  }

  /** Removes a harvest, unless its pieces have already left in a parcel. */
  async undoHarvest(tenantId: Oid, id: string) {
    const harvest = await this.find(this.harvests, tenantId, id, 'Harvest');
    const stock = await this.stockByLine(tenantId, [harvest.orderLineId]);
    const onHand = stock.get(key(harvest.orderLineId, harvest.locationId)) ?? 0;
    if (onHand - harvest.good < 0) {
      throw new BadRequestException('These pieces are already in a parcel, so this record cannot be removed');
    }
    await harvest.deleteOne();
    await this.recalc(tenantId, [harvest.orderId]);
  }

  /* ---------- parcels ---------- */

  /** Late: still on the way (or arrived) after the expected date. Worked out, never stored. */
  static late(p: { deliveryStatus: string; expectedBy: Date; deliveredOn: Date | null }, now: Date) {
    if (p.deliveryStatus === 'returned') return false;
    return (p.deliveryStatus === 'delivered' && p.deliveredOn ? p.deliveredOn : now).getTime() > p.expectedBy.getTime();
  }

  /** Moves a parcel to a delivery status, logs the tracking event and re-derives its orders. */
  async setParcelStatus(
    tenantId: Oid,
    parcelId: Oid,
    status: DeliveryStatus,
    opts: { location?: string; at?: Date; source?: 'manual' | 'webhook' | 'check'; by?: string | null } = {},
  ) {
    const parcel = await this.parcels.findOne({ _id: parcelId, tenantId });
    if (!parcel) throw new NotFoundException('Parcel not found');
    const at = opts.at ?? new Date();
    // A billed parcel does not go back to being on its way. It can still come back: a return the
    // courier reports is recorded, the bill stays for a person to cancel, and Home raises 'Returned'.
    if (parcel.billId && parcel.deliveryStatus === 'delivered' && status !== 'delivered' && status !== 'returned') {
      throw new BadRequestException('This parcel has a bill, so it stays delivered. If it came back, mark it returned.');
    }
    if (status === 'delivered') {
      const on = dayOf(at);
      if (on.getTime() < parcel.shippedOn.getTime()) {
        throw new BadRequestException('A parcel cannot be delivered before it was shipped');
      }
      parcel.deliveredOn = on;
    } else {
      parcel.deliveredOn = null;
    }
    parcel.deliveryStatus = status;
    await parcel.save();
    await this.events.create({
      tenantId,
      parcelId: parcel._id,
      status,
      location: opts.location?.trim() ?? '',
      at,
      source: opts.source ?? 'manual',
      by: opts.by ?? null,
    });
    await this.recalcForParcels(tenantId, [parcel._id]);
    if (status === 'delivered') await this.parcelDelivered(tenantId, parcel._id);
    return parcel;
  }

  async recalcForParcels(tenantId: Oid, parcelIds: Oid[]) {
    const lineIds = await this.parcelLines.distinct('orderLineId', {
      tenantId,
      parcelId: { $in: parcelIds },
      orderLineId: { $ne: null },
    });
    if (!lineIds.length) return;
    const orderIds = await this.lines.distinct('orderId', { tenantId, _id: { $in: lineIds } });
    await this.recalc(tenantId, orderIds as Oid[]);
  }

  /* ---------- people ---------- */

  /** The person at the client who gets updates, with a phone in wa.me form. */
  async updatesContact(tenantId: Oid, clientId: Oid) {
    const contacts = await this.contacts.find({ tenantId, clientId, receivesUpdates: true }).sort({ createdAt: 1 }).lean();
    const pick = contacts.find((c) => c.whatsappOptIn && c.phone) ?? contacts.find((c) => c.phone) ?? contacts[0];
    if (!pick) return { name: '', firstName: '', phone: '', whatsappOptIn: false };
    let digits = pick.phone.replace(/\D/g, '');
    // A bare 10-digit Indian mobile number needs the country code for wa.me.
    if (digits.length === 10) digits = `91${digits}`;
    return { name: pick.name, firstName: pick.name.split(/\s+/)[0], phone: digits, whatsappOptIn: pick.whatsappOptIn };
  }

  async farmName(tenantId: Oid) {
    return (await this.tenants.findById(tenantId).select('name').lean())?.name ?? '';
  }
}
