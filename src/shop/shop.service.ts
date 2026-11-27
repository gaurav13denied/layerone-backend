import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types, isValidObjectId } from 'mongoose';
import { Item } from '../crm/crm.schemas.js';
import { Tenant, User } from '../schemas/index.js';
import { SettingsService } from '../settings/settings.js';
import {
  CHANNEL_LABEL,
  Listing,
  OPEN_RESTOCK,
  RestockRequest,
  SalesChannel,
  ShelfItem,
  ShelfMove,
  type ShelfMoveType,
  ShopOrder,
  WEBSITE_KINDS,
  groupOf,
} from './shop.schemas.js';

export type Tid = Types.ObjectId | string;
type Id = Types.ObjectId | string;

/** The farm's calendar; dispatch deadlines and "this week" are judged in it. */
export const FARM_TZ = process.env.FARM_TZ ?? 'Asia/Kolkata';
const DAY_MS = 86_400_000;
/** "YYYY-MM-DD" of a moment in the farm's time zone. */
export const farmDay = (at: Date) => new Intl.DateTimeFormat('en-CA', { timeZone: FARM_TZ }).format(at);
/** "YYYY-MM-DD" of the Monday of the farm's week that holds `at`. */
export function farmWeekStart(at: Date): string {
  const d = new Date(`${farmDay(at)}T00:00:00.000Z`);
  return new Date(d.getTime() - ((d.getUTCDay() + 6) % 7) * DAY_MS).toISOString().slice(0, 10);
}

export const itemLabel = (name: string, variant: string) => (variant ? `${name} (${variant})` : name);
const stockKey = (itemId: Id, variant: string, locationId: Id) => `${itemId}|${variant}|${locationId}`;
const pairKey = (itemId: Id, variant: string) => `${itemId}|${variant}`;
/** Pieces to print so the shelf reaches twice its minimum. */
export const restockPieces = (minStock: number, onShelf: number) => Math.max(0, 2 * minStock - onShelf);

export interface ShelfHarvestInput {
  itemId: string;
  variant?: string;
  /** Empty = the farm's default location. */
  locationId?: string;
  /** Good pieces going on the shelf. */
  pieces: number;
  /** e.g. 'printJob' and its id; 'manual' when a person typed it. */
  refType?: string;
  refId?: string;
  note?: string;
  by?: string | null;
  at?: Date;
}

export interface OrderInput {
  channelId: string;
  externalId: string;
  orderedAt?: string;
  dispatchBy: string;
  buyerCity?: string;
  lines: { listingId: string; qty: number; price?: number }[];
}

interface Need { itemId: string; variant: string; pieces: number; label: string }
interface Lean { _id: Types.ObjectId }

@Injectable()
export class ShopService {
  constructor(
    private readonly settings: SettingsService,
    @InjectModel(Tenant.name) private readonly tenants: Model<Tenant>,
    @InjectModel(User.name) private readonly users: Model<User>,
    @InjectModel(Item.name) private readonly items: Model<Item>,
    @InjectModel(SalesChannel.name) readonly channels: Model<SalesChannel>,
    @InjectModel(Listing.name) readonly listings: Model<Listing>,
    @InjectModel(ShelfItem.name) readonly shelfItems: Model<ShelfItem>,
    @InjectModel(ShopOrder.name) readonly orders: Model<ShopOrder>,
    @InjectModel(ShelfMove.name) readonly moves: Model<ShelfMove>,
    @InjectModel(RestockRequest.name) readonly restocks: Model<RestockRequest>,
  ) {}

  oid(id: Tid): Types.ObjectId {
    return typeof id === 'string' ? new Types.ObjectId(id) : id;
  }

  async moduleOn(tenantId: Tid | null): Promise<boolean> {
    return !!tenantId && !!(await this.tenants.exists({ _id: tenantId, modules: 'online_orders' }));
  }

  /* ================= lookups ================= */

  private async own<T>(model: Model<T>, tenantId: Tid, id: string | undefined, what: string) {
    const doc = id && isValidObjectId(id) ? await model.findOne({ _id: id, tenantId: this.oid(tenantId) } as never) : null;
    if (!doc) throw new NotFoundException(`${what} not found`);
    return doc;
  }

  /** The farm's locations, default first ("Main" is created on first use). */
  async locations(tenantId: Tid) {
    // Calls that overlap share one read: SettingsService creates "Main" lazily, and two
    // first reads at the same moment (the page loads /shop and /shop/orders together)
    // could otherwise each create one.
    const key = String(tenantId);
    let reading = this.locationReads.get(key);
    if (!reading) {
      reading = this.settings.locationsFor(this.oid(tenantId)).finally(() => this.locationReads.delete(key));
      this.locationReads.set(key, reading);
    }
    const list = await reading;
    return list.map((l) => ({ id: String(l._id), name: l.name, city: l.city, isDefault: l.isDefault, active: l.active }));
  }
  private readonly locationReads = new Map<string, ReturnType<SettingsService['locationsFor']>>();

  /** A given location of this farm, or its default one. */
  private async location(tenantId: Tid, locationId?: string) {
    const list = await this.locations(tenantId);
    if (locationId) {
      const hit = list.find((l) => l.id === locationId);
      if (!hit) throw new NotFoundException('Location not found');
      if (!hit.active) throw new BadRequestException('That location is not active');
      return hit;
    }
    const def = list.find((l) => l.isDefault && l.active) ?? list.find((l) => l.active);
    if (!def) throw new BadRequestException('Add a location under Settings first');
    return def;
  }

  /** The catalog item and the variant exactly as the catalog spells it. */
  private async itemAndVariant(tenantId: Tid, itemId: string | undefined, variant: string | undefined, mustBeActive = false) {
    if (!itemId) throw new BadRequestException('Pick the catalog item');
    const item = await this.own(this.items, tenantId, itemId, 'Catalog item');
    if (mustBeActive && !item.active) throw new BadRequestException(`${item.name} is archived in the catalog`);
    const wanted = (variant ?? '').trim();
    if (!item.variants.length) {
      if (wanted) throw new BadRequestException(`${item.name} has no variants`);
      return { item, variant: '' };
    }
    const match = item.variants.find((v) => v.toLowerCase() === wanted.toLowerCase());
    if (!match) throw new BadRequestException(`Pick a variant of ${item.name}: ${item.variants.join(', ')}`);
    return { item, variant: match };
  }

  /* ================= shelf stock: computed, never typed ================= */

  /** Pieces on the shelf per item + variant + location = Σ shelf moves. */
  async onShelfMap(tenantId: Tid): Promise<Map<string, number>> {
    const rows = await this.moves.aggregate<{ _id: { i: Types.ObjectId; v: string; l: Types.ObjectId }; qty: number }>([
      { $match: { tenantId: this.oid(tenantId) } },
      { $group: { _id: { i: '$itemId', v: '$variant', l: '$locationId' }, qty: { $sum: '$qty' } } },
    ]);
    return new Map(rows.map((r) => [stockKey(r._id.i, r._id.v, r._id.l), r.qty]));
  }

  async onShelf(tenantId: Tid, itemId: Id, variant: string, locationId: Id): Promise<number> {
    const [row] = await this.moves.aggregate<{ qty: number }>([
      { $match: { tenantId: this.oid(tenantId), itemId: this.oid(itemId), variant, locationId: this.oid(locationId) } },
      { $group: { _id: null, qty: { $sum: '$qty' } } },
    ]);
    return row?.qty ?? 0;
  }

  private async addMove(tenantId: Tid, m: {
    itemId: Id; variant: string; locationId: Id; qty: number; type: ShelfMoveType;
    refType?: string; refId?: string; note?: string; by?: string | null; at?: Date;
  }) {
    return this.moves.create({
      tenantId: this.oid(tenantId),
      itemId: this.oid(m.itemId),
      variant: m.variant,
      locationId: this.oid(m.locationId),
      qty: m.qty,
      type: m.type,
      refType: m.refType ?? '',
      refId: m.refId ?? '',
      note: m.note ?? '',
      at: m.at ?? new Date(),
      by: m.by && isValidObjectId(m.by) ? this.oid(m.by) : null,
    });
  }

  /**
   * Good pieces printed for the shelf (a + harvest move). Called by "Add
   * printed pieces" today and by the printer-harvest sprint later. Closes the
   * open restock request for that item once its pieces have been harvested.
   */
  async addShelfHarvest(tenantId: Tid, input: ShelfHarvestInput) {
    if (!Number.isInteger(input.pieces) || input.pieces < 1) throw new BadRequestException('Pieces must be a whole number above zero');
    const { item, variant } = await this.itemAndVariant(tenantId, input.itemId, input.variant);
    const loc = await this.location(tenantId, input.locationId);
    const move = await this.addMove(tenantId, {
      itemId: item._id, variant, locationId: loc.id, qty: input.pieces, type: 'harvest',
      refType: input.refType ?? 'manual', refId: input.refId, note: input.note, by: input.by, at: input.at,
    });

    const scope = { tenantId: this.oid(tenantId), itemId: item._id, variant, locationId: this.oid(loc.id) };
    const open = await this.restocks.find({ ...scope, status: { $in: OPEN_RESTOCK } });
    for (const req of open) {
      const [sum] = await this.moves.aggregate<{ qty: number }>([
        { $match: { ...scope, type: 'harvest', at: { $gte: req.createdAt } } },
        { $group: { _id: null, qty: { $sum: '$qty' } } },
      ]);
      if ((sum?.qty ?? 0) >= req.pieces) {
        req.status = 'done';
        req.doneAt = new Date();
        await req.save();
      }
    }
    return {
      moveId: String(move._id), itemId: String(item._id), variant, locationId: loc.id,
      onShelf: await this.onShelf(tenantId, item._id, variant, loc.id),
    };
  }

  /** A person counted the shelf: the difference from the computed figure becomes a ± count move. */
  async countAdjust(tenantId: Tid, by: string, input: { itemId: string; variant?: string; locationId?: string; counted: number; note?: string }) {
    const { item, variant } = await this.itemAndVariant(tenantId, input.itemId, input.variant);
    const loc = await this.location(tenantId, input.locationId);
    const before = await this.onShelf(tenantId, item._id, variant, loc.id);
    const diff = input.counted - before;
    if (diff !== 0) {
      await this.addMove(tenantId, { itemId: item._id, variant, locationId: loc.id, qty: diff, type: 'count', refType: 'count', note: input.note, by });
    }
    return { itemId: String(item._id), variant, locationId: loc.id, before, diff, onShelf: before + diff };
  }

  /** The minimum to keep for an item + variant at a location. */
  async setMinimum(tenantId: Tid, by: string, input: { itemId: string; variant?: string; locationId?: string; minStock: number }) {
    const { item, variant } = await this.itemAndVariant(tenantId, input.itemId, input.variant);
    const loc = await this.location(tenantId, input.locationId);
    const scope = { tenantId: this.oid(tenantId), itemId: item._id, variant, locationId: this.oid(loc.id) };
    await this.shelfItems.updateOne(scope, { $set: { minStock: input.minStock }, $setOnInsert: { createdBy: this.oid(by) } }, { upsert: true });
    return { itemId: String(item._id), variant, locationId: loc.id, minStock: input.minStock };
  }

  /* ================= restock requests (read by the weekly plan) ================= */

  private restockView(r: RestockRequest & Lean, names?: { item: Map<string, string>; loc: Map<string, string> }) {
    return {
      id: String(r._id),
      itemId: String(r.itemId),
      itemName: names?.item.get(String(r.itemId)) ?? '',
      variant: r.variant,
      locationId: String(r.locationId),
      locationName: names?.loc.get(String(r.locationId)) ?? '',
      pieces: r.pieces,
      status: r.status,
      createdBy: r.createdBy ? String(r.createdBy) : null,
      createdAt: r.createdAt,
      plannedAt: r.plannedAt,
    };
  }

  /** "Add restock to plan": below minimum and nothing already asked for. */
  async requestRestock(tenantId: Tid, by: string, input: { itemId: string; variant?: string; locationId?: string }) {
    const { item, variant } = await this.itemAndVariant(tenantId, input.itemId, input.variant);
    const loc = await this.location(tenantId, input.locationId);
    const scope = { tenantId: this.oid(tenantId), itemId: item._id, variant, locationId: this.oid(loc.id) };
    const [setting, onShelf, open] = await Promise.all([
      this.shelfItems.findOne(scope).lean(),
      this.onShelf(tenantId, item._id, variant, loc.id),
      this.restocks.findOne({ ...scope, status: { $in: OPEN_RESTOCK } }).lean(),
    ]);
    const min = setting?.minStock ?? 0;
    if (!min) throw new BadRequestException(`Set a minimum for ${itemLabel(item.name, variant)} first`);
    if (open) throw new ConflictException(`A restock of ${open.pieces} pieces is already ${open.status === 'planned' ? "on this week's plan" : 'requested'}`);
    if (onShelf >= min) throw new BadRequestException(`${itemLabel(item.name, variant)} is not below its minimum (${onShelf} on the shelf, minimum ${min})`);
    const doc = await this.restocks.create({ ...scope, pieces: restockPieces(min, onShelf), status: 'requested', createdBy: this.oid(by) });
    return this.restockView(doc.toObject() as RestockRequest & Lean);
  }

  /** Requests the weekly plan has not finished: `requested` (to place) and `planned` (on the plan, not harvested). */
  async openRestockRequests(tenantId: Tid) {
    const t = this.oid(tenantId);
    const [rows, items, locs] = await Promise.all([
      this.restocks.find({ tenantId: t, status: { $in: OPEN_RESTOCK } }).sort({ createdAt: 1 }).lean(),
      this.items.find({ tenantId: t }).select('name').lean(),
      this.locations(t),
    ]);
    const names = { item: new Map(items.map((i) => [String(i._id), i.name])), loc: new Map(locs.map((l) => [l.id, l.name])) };
    return rows.map((r) => this.restockView(r as RestockRequest & Lean, names));
  }

  /** The plan put this request on a printer. Returns null when it is not an open request of this farm. */
  async markRestockPlanned(tenantId: Tid, id: string) {
    if (!isValidObjectId(id)) return null;
    const doc = await this.restocks
      .findOneAndUpdate({ _id: id, tenantId: this.oid(tenantId), status: 'requested' }, { $set: { status: 'planned', plannedAt: new Date() } }, { returnDocument: 'after' })
      .lean();
    return doc ? this.restockView(doc as RestockRequest & Lean) : null;
  }

  /* ================= shelf board ================= */

  async shelfBoard(tenantId: Tid) {
    const t = this.oid(tenantId);
    const [items, settings, stock, listings, channels, open, locations] = await Promise.all([
      this.items.find({ tenantId: t }).select('name variants active').lean(),
      this.shelfItems.find({ tenantId: t }).lean(),
      this.onShelfMap(t),
      this.listings.find({ tenantId: t, active: true }).select('channelId itemId variant').lean(),
      this.channels.find({ tenantId: t }).select('kind accountName active').lean(),
      this.restocks.find({ tenantId: t, status: { $in: OPEN_RESTOCK } }).lean(),
      this.locations(t),
    ]);
    const itemById = new Map(items.map((i) => [String(i._id), i]));
    const channelById = new Map(channels.map((c) => [String(c._id), c]));
    const locById = new Map(locations.map((l) => [l.id, l]));
    const defaultLoc = locations.find((l) => l.isDefault && l.active) ?? locations.find((l) => l.active);
    const minByKey = new Map(settings.map((s) => [stockKey(s.itemId, s.variant, s.locationId), s.minStock]));
    const openByKey = new Map(open.map((r) => [stockKey(r.itemId, r.variant, r.locationId), r]));

    /** item|variant -> the locations it is kept at */
    const pairs = new Map<string, { itemId: string; variant: string; locs: Set<string> }>();
    const touch = (itemId: Id, variant: string, locationId?: Id) => {
      const k = pairKey(itemId, variant);
      const p = pairs.get(k) ?? { itemId: String(itemId), variant, locs: new Set<string>() };
      if (locationId) p.locs.add(String(locationId));
      pairs.set(k, p);
    };
    settings.forEach((s) => touch(s.itemId, s.variant, s.locationId));
    for (const [k, qty] of stock) {
      const [i, v, l] = k.split('|');
      if (qty !== 0) touch(i, v, l); else touch(i, v);
    }
    open.forEach((r) => touch(r.itemId, r.variant, r.locationId));
    listings.forEach((l) => touch(l.itemId, l.variant));

    const rows = [...pairs.values()].flatMap((p) => {
      const item = itemById.get(p.itemId);
      if (!item) return [];
      if (!p.locs.size && defaultLoc) p.locs.add(defaultLoc.id);
      const locs = [...p.locs]
        .filter((id) => locById.has(id))
        .sort((a, b) => locations.findIndex((l) => l.id === a) - locations.findIndex((l) => l.id === b))
        .map((id) => {
          const k = stockKey(p.itemId, p.variant, id);
          const onShelf = stock.get(k) ?? 0;
          const minStock = minByKey.get(k) ?? 0;
          const req = openByKey.get(k);
          return {
            locationId: id,
            locationName: locById.get(id)!.name,
            onShelf,
            minStock,
            low: minStock > 0 && onShelf < minStock,
            /** What "Add restock to plan" would ask for now. */
            restockPieces: minStock > 0 && onShelf < minStock ? restockPieces(minStock, onShelf) : 0,
            restock: req ? { id: String(req._id), pieces: req.pieces, status: req.status } : null,
          };
        });
      const seen = new Set<string>();
      const sellsOn = listings
        .filter((l) => String(l.itemId) === p.itemId && l.variant === p.variant)
        .map((l) => channelById.get(String(l.channelId)))
        .filter((c): c is NonNullable<typeof c> => !!c && c.active && !seen.has(String(c._id)) && !!seen.add(String(c._id)))
        .map((c) => ({ id: String(c._id), kind: c.kind, label: CHANNEL_LABEL[c.kind] ?? c.kind, accountName: c.accountName }));
      return [{
        key: pairKey(p.itemId, p.variant),
        itemId: p.itemId,
        itemName: item.name,
        variant: p.variant,
        label: itemLabel(item.name, p.variant),
        archived: !item.active,
        onShelf: locs.reduce((s, l) => s + l.onShelf, 0),
        minStock: locs.reduce((s, l) => s + l.minStock, 0),
        low: locs.some((l) => l.low),
        /** Below minimum somewhere with no restock asked for: what the "Low shelf stock" alert counts. */
        needsRestock: locs.some((l) => l.low && !l.restock),
        channels: sellsOn,
        locations: locs,
      }];
    });
    return rows.sort((a, b) => Number(b.needsRestock) - Number(a.needsRestock) || Number(b.low) - Number(a.low) || a.label.localeCompare(b.label));
  }

  async shelfMoves(tenantId: Tid, itemId: string, variant: string | undefined) {
    const { item, variant: v } = await this.itemAndVariant(tenantId, itemId, variant);
    const t = this.oid(tenantId);
    const [rows, locs] = await Promise.all([
      this.moves.find({ tenantId: t, itemId: item._id, variant: v }).sort({ at: -1, _id: -1 }).limit(100).lean(),
      this.locations(t),
    ]);
    const users = await this.users.find({ tenantId: t, _id: { $in: rows.map((r) => r.by).filter(Boolean) } }).select('name').lean();
    const userName = new Map(users.map((u) => [String(u._id), u.name]));
    const locName = new Map(locs.map((l) => [l.id, l.name]));
    return rows.map((r) => ({
      id: String(r._id), type: r.type, qty: r.qty, at: r.at, note: r.note, refType: r.refType,
      locationId: String(r.locationId), locationName: locName.get(String(r.locationId)) ?? '',
      byName: r.by ? userName.get(String(r.by)) ?? '' : '',
    }));
  }

  /* ================= channels and listings ================= */

  channelView(c: SalesChannel & Lean, counts?: { listings: number; openOrders: number }) {
    return {
      id: String(c._id),
      kind: c.kind,
      group: groupOf(c.kind),
      label: CHANNEL_LABEL[c.kind] ?? c.kind,
      accountName: c.accountName,
      /** Always `manual` today: no marketplace API is connected. */
      status: c.status,
      apiConnected: c.status === 'connected',
      lastSyncAt: c.lastSyncAt,
      active: c.active,
      listings: counts?.listings ?? 0,
      openOrders: counts?.openOrders ?? 0,
    };
  }

  async channelList(tenantId: Tid) {
    const t = this.oid(tenantId);
    const [rows, listings, open] = await Promise.all([
      this.channels.find({ tenantId: t }).sort({ createdAt: 1 }).lean(),
      this.listings.aggregate<{ _id: Types.ObjectId; n: number }>([{ $match: { tenantId: t, active: true } }, { $group: { _id: '$channelId', n: { $sum: 1 } } }]),
      this.orders.aggregate<{ _id: Types.ObjectId; n: number }>([{ $match: { tenantId: t, status: { $in: ['to_pack', 'packed'] } } }, { $group: { _id: '$channelId', n: { $sum: 1 } } }]),
    ]);
    const count = (list: { _id: Types.ObjectId; n: number }[], id: Types.ObjectId) => list.find((r) => String(r._id) === String(id))?.n ?? 0;
    return rows.map((c) => this.channelView(c as SalesChannel & Lean, { listings: count(listings, c._id), openOrders: count(open, c._id) }));
  }

  async createChannel(tenantId: Tid, by: string, dto: { kind: string; accountName: string }) {
    const t = this.oid(tenantId);
    const accountName = dto.accountName.trim();
    const same = await this.channels.find({ tenantId: t, kind: dto.kind }).select('accountName').lean();
    if (same.some((c) => c.accountName.toLowerCase() === accountName.toLowerCase())) {
      throw new ConflictException(`${CHANNEL_LABEL[dto.kind]} · ${accountName} is already added`);
    }
    // status is never taken from the request: a hand-entered channel is always `manual`
    const doc = await this.channels.create({ tenantId: t, kind: dto.kind, accountName, status: 'manual', createdBy: this.oid(by) });
    return this.channelView(doc.toObject() as SalesChannel & Lean);
  }

  async updateChannel(tenantId: Tid, id: string, dto: { accountName?: string; active?: boolean }) {
    const doc = await this.own(this.channels, tenantId, id, 'Channel');
    if (dto.accountName !== undefined) {
      const accountName = dto.accountName.trim();
      const same = await this.channels.find({ tenantId: doc.tenantId, kind: doc.kind, _id: { $ne: doc._id } }).select('accountName').lean();
      if (same.some((c) => c.accountName.toLowerCase() === accountName.toLowerCase())) {
        throw new ConflictException(`${CHANNEL_LABEL[doc.kind]} · ${accountName} is already added`);
      }
      doc.accountName = accountName;
    }
    if (dto.active !== undefined) doc.active = dto.active;
    await doc.save();
    return this.channelView(doc.toObject() as SalesChannel & Lean);
  }

  async listingList(tenantId: Tid) {
    const t = this.oid(tenantId);
    const [rows, items, channels] = await Promise.all([
      this.listings.find({ tenantId: t }).sort({ createdAt: 1 }).lean(),
      this.items.find({ tenantId: t }).select('name').lean(),
      this.channels.find({ tenantId: t }).lean(),
    ]);
    const itemName = new Map(items.map((i) => [String(i._id), i.name]));
    const channelById = new Map(channels.map((c) => [String(c._id), c]));
    return rows.map((l) => {
      const c = channelById.get(String(l.channelId));
      return {
        id: String(l._id),
        channelId: String(l.channelId),
        channelKind: c?.kind ?? '',
        channelLabel: c ? CHANNEL_LABEL[c.kind] ?? c.kind : '',
        channelName: c?.accountName ?? '',
        sku: l.sku,
        title: l.title,
        itemId: String(l.itemId),
        itemName: itemName.get(String(l.itemId)) ?? '',
        variant: l.variant,
        piecesPerUnit: l.piecesPerUnit,
        price: l.price,
        active: l.active,
      };
    });
  }

  private async listingOut(tenantId: Tid, id: Id) {
    return (await this.listingList(tenantId)).find((l) => l.id === String(id))!;
  }

  private async skuFree(tenantId: Tid, channelId: Id, sku: string, exceptId?: Id) {
    const same = await this.listings.find({ tenantId: this.oid(tenantId), channelId: this.oid(channelId) }).select('sku').lean();
    if (same.some((l) => l.sku.toLowerCase() === sku.toLowerCase() && String(l._id) !== String(exceptId ?? ''))) {
      throw new ConflictException(`SKU ${sku} is already linked on this channel`);
    }
  }

  /** A SKU is linked once, and never saved without a catalog item behind it. */
  async createListing(tenantId: Tid, by: string, dto: {
    channelId: string; sku: string; title?: string; itemId?: string; variant?: string; piecesPerUnit?: number; price?: number;
  }) {
    const channel = await this.own(this.channels, tenantId, dto.channelId, 'Channel');
    if (!dto.itemId) throw new BadRequestException('Link this SKU to a catalog item before saving it');
    const { item, variant } = await this.itemAndVariant(tenantId, dto.itemId, dto.variant, true);
    const sku = dto.sku.trim();
    await this.skuFree(tenantId, channel._id, sku);
    try {
      const doc = await this.listings.create({
        tenantId: this.oid(tenantId), channelId: channel._id, sku, title: dto.title?.trim() || itemLabel(item.name, variant),
        itemId: item._id, variant, piecesPerUnit: dto.piecesPerUnit ?? 1, price: dto.price ?? 0, createdBy: this.oid(by),
      });
      return this.listingOut(tenantId, doc._id);
    } catch (e) {
      if ((e as { code?: number }).code === 11000) throw new ConflictException(`SKU ${sku} is already linked on this channel`);
      throw e;
    }
  }

  async updateListing(tenantId: Tid, id: string, dto: {
    sku?: string; title?: string; itemId?: string; variant?: string; piecesPerUnit?: number; price?: number; active?: boolean;
  }) {
    const doc = await this.own(this.listings, tenantId, id, 'Listing');
    if (dto.itemId !== undefined || dto.variant !== undefined) {
      const { item, variant } = await this.itemAndVariant(tenantId, dto.itemId ?? String(doc.itemId), dto.variant ?? (dto.itemId ? '' : doc.variant));
      doc.itemId = item._id;
      doc.variant = variant;
    }
    if (dto.sku !== undefined) {
      const sku = dto.sku.trim();
      await this.skuFree(tenantId, doc.channelId, sku, doc._id);
      doc.sku = sku;
    }
    if (dto.title !== undefined) doc.title = dto.title.trim();
    if (dto.piecesPerUnit !== undefined) doc.piecesPerUnit = dto.piecesPerUnit;
    if (dto.price !== undefined) doc.price = dto.price;
    if (dto.active !== undefined) doc.active = dto.active;
    await doc.save();
    return this.listingOut(tenantId, doc._id);
  }

  /* ================= orders ================= */

  /** Everything needed to describe orders, read once per request. */
  private async orderContext(tenantId: Tid) {
    const t = this.oid(tenantId);
    const [listings, items, channels, locations, stock, users] = await Promise.all([
      this.listings.find({ tenantId: t }).lean(),
      this.items.find({ tenantId: t }).select('name').lean(),
      this.channels.find({ tenantId: t }).lean(),
      this.locations(t),
      this.onShelfMap(t),
      this.users.find({ tenantId: t }).select('name').lean(),
    ]);
    return {
      listing: new Map(listings.map((l) => [String(l._id), l])),
      itemName: new Map(items.map((i) => [String(i._id), i.name])),
      channel: new Map(channels.map((c) => [String(c._id), c])),
      locations,
      stock,
      userName: new Map(users.map((u) => [String(u._id), u.name])),
      today: farmDay(new Date()),
    };
  }

  /** Pieces an order takes off the shelf: Σ qty × piecesPerUnit per item + variant. */
  private needs(lines: { listingId: Id; qty: number }[], ctx: Awaited<ReturnType<ShopService['orderContext']>>): Need[] {
    const out = new Map<string, Need>();
    for (const line of lines) {
      const l = ctx.listing.get(String(line.listingId));
      if (!l) continue;
      const k = pairKey(l.itemId, l.variant);
      const n = out.get(k) ?? { itemId: String(l.itemId), variant: l.variant, pieces: 0, label: itemLabel(ctx.itemName.get(String(l.itemId)) ?? l.sku, l.variant) };
      n.pieces += line.qty * l.piecesPerUnit;
      out.set(k, n);
    }
    return [...out.values()];
  }

  private shortAt(needs: Need[], locationId: string, stock: Map<string, number>) {
    return needs
      .map((n) => ({ ...n, onShelf: stock.get(stockKey(n.itemId, n.variant, locationId)) ?? 0 }))
      .filter((n) => n.onShelf < n.pieces);
  }

  private orderView(o: ShopOrder & Lean, ctx: Awaited<ReturnType<ShopService['orderContext']>>) {
    const channel = ctx.channel.get(String(o.channelId));
    const lines = o.lines.map((line) => {
      const l = ctx.listing.get(String(line.listingId));
      return {
        listingId: String(line.listingId),
        sku: l?.sku ?? '',
        title: l?.title ?? '',
        itemId: l ? String(l.itemId) : '',
        itemName: l ? ctx.itemName.get(String(l.itemId)) ?? '' : '',
        variant: l?.variant ?? '',
        qty: line.qty,
        price: line.price,
        pieces: line.qty * (l?.piecesPerUnit ?? 1),
      };
    });
    const toPack = o.status === 'to_pack';
    const needs = toPack ? this.needs(o.lines, ctx) : [];
    const active = ctx.locations.filter((l) => l.active);
    const canPackAt = toPack ? active.filter((l) => !this.shortAt(needs, l.id, ctx.stock).length).map((l) => l.id) : [];
    const day = farmDay(o.dispatchBy);
    const loc = o.locationId ? ctx.locations.find((l) => l.id === String(o.locationId)) : null;
    return {
      id: String(o._id),
      channelId: String(o.channelId),
      channelKind: channel?.kind ?? '',
      channelLabel: channel ? CHANNEL_LABEL[channel.kind] ?? channel.kind : '',
      channelName: channel?.accountName ?? '',
      group: groupOf(channel?.kind ?? ''),
      externalId: o.externalId,
      orderedAt: o.orderedAt,
      dispatchBy: o.dispatchBy,
      /** Only while not packed: 'late' (before today) or 'today'. */
      dispatchDue: !toPack ? null : day < ctx.today ? 'late' : day === ctx.today ? 'today' : null,
      buyerCity: o.buyerCity,
      lines,
      /** Σ qty × price, in rupees. */
      value: lines.reduce((s, l) => s + l.qty * l.price, 0),
      pieces: lines.reduce((s, l) => s + l.pieces, 0),
      status: o.status,
      /** To pack, and no location has every piece on its shelf. */
      notOnShelf: toPack && !canPackAt.length,
      canPackAt,
      locationId: o.locationId ? String(o.locationId) : null,
      locationName: loc?.name ?? '',
      packedByName: o.packedBy ? ctx.userName.get(String(o.packedBy)) ?? '' : '',
      packedAt: o.packedAt,
      shippedAt: o.shippedAt,
      deliveredAt: o.deliveredAt,
      cancelledAt: o.cancelledAt,
      cancelReason: o.cancelReason,
      returnedAt: o.returnedAt,
      returnCheck: o.returnCheck,
      needsBill: o.needsBill,
      source: o.source,
    };
  }

  private async orderOut(tenantId: Tid, id: Id, extra: object = {}) {
    const [o, ctx] = await Promise.all([
      this.orders.findOne({ _id: id, tenantId: this.oid(tenantId) }).lean(),
      this.orderContext(tenantId),
    ]);
    return { ...this.orderView(o as ShopOrder & Lean, ctx), ...extra };
  }

  /** Every order still in play, plus the most recent finished ones. */
  async orderList(tenantId: Tid) {
    const t = this.oid(tenantId);
    const OPEN = ['to_pack', 'packed', 'shipped'];
    const [open, pendingReturns, closed, ctx] = await Promise.all([
      this.orders.find({ tenantId: t, status: { $in: OPEN } }).lean(),
      this.orders.find({ tenantId: t, status: 'returned', returnCheck: 'pending' }).lean(),
      this.orders.find({ tenantId: t, $or: [{ status: { $in: ['delivered', 'cancelled'] } }, { status: 'returned', returnCheck: { $ne: 'pending' } }] })
        .sort({ orderedAt: -1 }).limit(200).lean(),
      this.orderContext(t),
    ]);
    const rank: Record<string, number> = { to_pack: 0, packed: 1, shipped: 2, returned: 3 };
    const active = [...open, ...pendingReturns].sort((a, b) =>
      rank[a.status] - rank[b.status]
      || (a.status === 'to_pack' ? a.dispatchBy.getTime() - b.dispatchBy.getTime() : b.orderedAt.getTime() - a.orderedAt.getTime()));
    return [...active, ...closed].map((o) => this.orderView(o as ShopOrder & Lean, ctx));
  }

  private async checkLines(tenantId: Tid, channelId: Id, lines: OrderInput['lines']) {
    if (new Set(lines.map((l) => l.listingId)).size !== lines.length) throw new BadRequestException('The same listing is on two lines: use one line with the full quantity');
    const found = await this.listings.find({ tenantId: this.oid(tenantId), _id: { $in: lines.map((l) => l.listingId) } }).lean();
    return lines.map((line) => {
      const l = found.find((f) => String(f._id) === line.listingId);
      if (!l) throw new NotFoundException('Listing not found');
      if (String(l.channelId) !== String(channelId)) throw new BadRequestException(`Listing ${l.sku} belongs to another channel`);
      return { listingId: l._id, qty: line.qty, price: line.price ?? l.price };
    });
  }

  /**
   * Adds one order. Entering the same external order number on the same
   * channel again returns the first record (`alreadyEntered: true`) and
   * changes nothing, so a double entry never makes a second order.
   */
  async createOrder(tenantId: Tid, by: string | null, dto: OrderInput) {
    const t = this.oid(tenantId);
    const channel = await this.own(this.channels, t, dto.channelId, 'Channel');
    const externalId = dto.externalId.trim();
    if (!externalId) throw new BadRequestException('Enter the marketplace order number');
    const existing = await this.orders.findOne({ tenantId: t, channelId: channel._id, externalId }).select('_id').lean();
    if (existing) return this.orderOut(t, existing._id, { alreadyEntered: true });
    if (!channel.active) throw new BadRequestException('This channel is switched off');
    const lines = await this.checkLines(t, channel._id, dto.lines);
    const orderedAt = dto.orderedAt ? new Date(dto.orderedAt) : new Date();
    try {
      const doc = await this.orders.create({
        tenantId: t, channelId: channel._id, externalId, orderedAt, dispatchBy: new Date(dto.dispatchBy),
        buyerCity: dto.buyerCity?.trim() ?? '', lines, status: 'to_pack',
        needsBill: WEBSITE_KINDS.includes(channel.kind), source: 'manual', createdBy: by ? this.oid(by) : null,
      });
      return this.orderOut(t, doc._id, { alreadyEntered: false });
    } catch (e) {
      if ((e as { code?: number }).code !== 11000) throw e;
      const first = await this.orders.findOne({ tenantId: t, channelId: channel._id, externalId }).select('_id').lean();
      return this.orderOut(t, first!._id, { alreadyEntered: true });
    }
  }

  /** Corrections to an order that is not packed yet. */
  async updateOrder(tenantId: Tid, id: string, dto: { dispatchBy?: string; buyerCity?: string; lines?: OrderInput['lines'] }) {
    const doc = await this.own(this.orders, tenantId, id, 'Order');
    if (doc.status !== 'to_pack') throw new ConflictException('Only an order that is not packed yet can be changed');
    if (dto.dispatchBy !== undefined) doc.dispatchBy = new Date(dto.dispatchBy);
    if (dto.buyerCity !== undefined) doc.buyerCity = dto.buyerCity.trim();
    if (dto.lines) doc.lines = await this.checkLines(tenantId, doc.channelId, dto.lines);
    await doc.save();
    return this.orderOut(tenantId, doc._id);
  }

  private notOnShelf(short: (Need & { onShelf: number })[], locationName: string, multi: boolean) {
    const where = multi ? ` at ${locationName}` : '';
    const text = short.map((s) => `${s.label} needs ${s.pieces}, ${s.onShelf} on the shelf${where}`).join('; ');
    return new ConflictException({
      statusCode: 409,
      code: 'not_on_shelf',
      message: `Not on shelf: ${text}`,
      short: short.map((s) => ({ itemId: s.itemId, variant: s.variant, label: s.label, needed: s.pieces, onShelf: s.onShelf })),
    });
  }

  /** Pack from stock: takes qty × piecesPerUnit off the shelf at one location, or refuses with "Not on shelf". */
  async pack(tenantId: Tid, by: string, id: string, locationId?: string) {
    const t = this.oid(tenantId);
    const order = await this.own(this.orders, t, id, 'Order');
    if (order.status !== 'to_pack') throw new ConflictException('This order is already packed or closed');
    const ctx = await this.orderContext(t);
    const needs = this.needs(order.lines, ctx);
    if (!needs.length) throw new BadRequestException('This order has no lines to pack');
    const active = ctx.locations.filter((l) => l.active);
    const multi = active.length > 1;
    // no location named: the default one if it has everything, else the first that does
    const loc = locationId
      ? await this.location(t, locationId)
      : active.find((l) => !this.shortAt(needs, l.id, ctx.stock).length) ?? (await this.location(t));
    const short = this.shortAt(needs, loc.id, ctx.stock);
    if (short.length) throw this.notOnShelf(short, loc.name, multi);

    // claim the order first, so two taps can never take the pieces twice
    const claimed = await this.orders.findOneAndUpdate(
      { _id: order._id, tenantId: t, status: 'to_pack' },
      { $set: { status: 'packed', packedBy: this.oid(by), packedAt: new Date(), locationId: this.oid(loc.id) } },
    );
    if (!claimed) throw new ConflictException('This order is already packed or closed');
    const made = await Promise.all(needs.map((n) => this.addMove(t, {
      itemId: n.itemId, variant: n.variant, locationId: loc.id, qty: -n.pieces, type: 'pack', refType: 'shopOrder', refId: String(order._id), by,
    })));

    // another order may have taken the same pieces in the same moment: never leave the shelf below zero
    const after = await this.onShelfMap(t);
    const over = needs
      .map((n) => ({ ...n, onShelf: (after.get(stockKey(n.itemId, n.variant, loc.id)) ?? 0) + n.pieces }))
      .filter((n) => n.onShelf < n.pieces);
    if (over.length) {
      await this.moves.deleteMany({ tenantId: t, _id: { $in: made.map((m) => m._id) } });
      await this.orders.updateOne({ _id: order._id, tenantId: t }, { $set: { status: 'to_pack', packedBy: null, packedAt: null, locationId: null } });
      throw this.notOnShelf(over, loc.name, multi);
    }
    return this.orderOut(t, order._id);
  }

  /** Moves the order one step, only from the status it should be in. */
  private async step(tenantId: Tid, id: string, from: string[], set: object, wrong: string) {
    const order = await this.own(this.orders, tenantId, id, 'Order');
    const done = await this.orders.findOneAndUpdate({ _id: order._id, tenantId: this.oid(tenantId), status: { $in: from } }, { $set: set });
    if (!done) throw new ConflictException(wrong);
    return done;
  }

  /** "Handed to courier". The marketplace itself is NOT updated: no API is connected. */
  async ship(tenantId: Tid, id: string) {
    await this.step(tenantId, id, ['packed'], { status: 'shipped', shippedAt: new Date() }, 'Pack the order before handing it to the courier');
    return this.orderOut(tenantId, id);
  }

  async deliver(tenantId: Tid, id: string) {
    await this.step(tenantId, id, ['shipped'], { status: 'delivered', deliveredAt: new Date() }, 'Only a shipped order can be marked delivered');
    return this.orderOut(tenantId, id);
  }

  /** The pieces this order took off the shelf and has not given back, per item + variant + location. */
  private async packedPieces(tenantId: Tid, orderId: Id) {
    const rows = await this.moves.aggregate<{ _id: { i: Types.ObjectId; v: string; l: Types.ObjectId }; qty: number }>([
      { $match: { tenantId: this.oid(tenantId), refType: 'shopOrder', refId: String(orderId) } },
      { $group: { _id: { i: '$itemId', v: '$variant', l: '$locationId' }, qty: { $sum: '$qty' } } },
    ]);
    return rows.filter((r) => r.qty < 0).map((r) => ({ itemId: r._id.i, variant: r._id.v, locationId: r._id.l, pieces: -r.qty }));
  }

  /** Cancel before it ships. A packed order's pieces go straight back on the shelf. */
  async cancel(tenantId: Tid, by: string, id: string, reason: string) {
    const before = await this.step(tenantId, id, ['to_pack', 'packed'], { status: 'cancelled', cancelledAt: new Date(), cancelReason: reason.trim() },
      'Only an order that has not shipped can be cancelled. Use Return for a shipped order');
    if (before.status === 'packed') {
      for (const p of await this.packedPieces(tenantId, before._id)) {
        await this.addMove(tenantId, { ...p, qty: p.pieces, type: 'pack', refType: 'shopOrder', refId: String(before._id), note: 'Unpacked: order cancelled', by });
      }
    }
    return this.orderOut(tenantId, id);
  }

  /** The marketplace sent it back. Nothing reaches the shelf until a person checks it. */
  async markReturned(tenantId: Tid, id: string) {
    await this.step(tenantId, id, ['shipped', 'delivered'], { status: 'returned', returnedAt: new Date(), returnCheck: 'pending' },
      'Only a shipped or delivered order can be returned');
    return this.orderOut(tenantId, id);
  }

  /** A person looked at the returned pieces: back on the shelf, or written off. */
  async checkReturn(tenantId: Tid, by: string, id: string, result: 'restock' | 'discard', locationId?: string) {
    const t = this.oid(tenantId);
    const order = await this.own(this.orders, t, id, 'Order');
    const loc = result === 'restock' && locationId ? await this.location(t, locationId) : null;
    const claimed = await this.orders.findOneAndUpdate(
      { _id: order._id, tenantId: t, status: 'returned', returnCheck: 'pending' },
      { $set: { returnCheck: result === 'restock' ? 'restocked' : 'discarded', returnCheckedBy: this.oid(by) } },
    );
    if (!claimed) throw new ConflictException(order.status === 'returned' ? 'This return was already checked' : 'This order is not marked as returned');
    if (result === 'restock') {
      for (const p of await this.packedPieces(t, order._id)) {
        await this.addMove(t, {
          itemId: p.itemId, variant: p.variant, locationId: loc?.id ?? p.locationId, qty: p.pieces,
          type: 'return', refType: 'shopOrder', refId: String(order._id), by,
        });
      }
    }
    return this.orderOut(t, order._id);
  }

  /** Active catalog items, for the listing and shelf forms. */
  async catalog(tenantId: Tid) {
    const rows = await this.items.find({ tenantId: this.oid(tenantId), active: true }).select('name variants').sort({ name: 1 }).lean();
    return rows.map((i) => ({ id: String(i._id), name: i.name, variants: i.variants }));
  }
}

/* ---------- plain functions for later sprints (anything holding a ShopService can call them) ---------- */

/** Printer harvests credit good pieces to the shelf through this. */
export const addShelfHarvest = (shop: ShopService, tenantId: Tid, input: ShelfHarvestInput) => shop.addShelfHarvest(tenantId, input);
/** The weekly plan reads the restocks it still has to place or finish. */
export const openRestockRequests = (shop: ShopService, tenantId: Tid) => shop.openRestockRequests(tenantId);
/** The weekly plan calls this when it puts a request on a printer. */
export const markRestockPlanned = (shop: ShopService, tenantId: Tid, id: string) => shop.markRestockPlanned(tenantId, id);
