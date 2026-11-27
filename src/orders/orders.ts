import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Delete,
  Get,
  NotFoundException,
  Param,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsISO8601,
  IsMongoId,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';
import { Types, isValidObjectId } from 'mongoose';
import { type AuthUser, CurrentUser, Roles } from '../common/auth.guard.js';
import { Role, TENANT_ROLES } from '../common/constants.js';
import type { Client } from '../crm/crm.schemas.js';
import type { Location } from '../settings/settings.schemas.js';
import { ShiprocketTrackingAdapter, trackingLink } from './orders.courier.js';
import {
  type Lean,
  type LineNumbers,
  type Markers,
  type Oid,
  OrdersCore,
  ZERO,
  addDays,
  addMarkers,
  dayDiff,
  displayRef,
  escapeRegex,
  itemLabel,
  parseYmd,
  riskOf,
  shortDate,
  today,
  weekStart,
  ymd,
  ymdOrNull,
} from './orders.core.js';
import {
  ACTIVE_STATUSES,
  BAD_REASONS,
  DELIVERY_STATUSES,
  type DeliveryStatus,
  type Harvest,
  ORDER_STATUSES,
  type Order,
  type OrderLine,
  type OrderStatus,
  type Parcel,
} from './orders.schemas.js';

/* Spec "Who can do what": Orders & CRM: owner and manager edit, the rest view.
 * Stock, parcels & delivery: owner, manager and packer edit. Printing and
 * harvest: owner, manager and operator. */
const ORDER_EDIT = [Role.TenantAdmin, Role.Manager];
const DELIVERY_EDIT = [Role.TenantAdmin, Role.Manager, Role.Packer];
const HARVEST_EDIT = [Role.TenantAdmin, Role.Manager, Role.Operator];

const YMD = /^\d{4}-\d{2}-\d{2}$/;
const MAX_ROWS = 500;

/** What to do instead, when an order is no longer open to edits. */
const WHY_LOCKED: Partial<Record<OrderStatus, string>> = {
  cancelled: 'Reopen it first.',
  short_closed: 'Reopen it first.',
  closed: 'Everything on it has been delivered; add a new order for more pieces.',
  draft: 'Review it under WhatsApp drafts.',
};

class LineDto {
  /** Set when editing an existing line. */
  @IsOptional() @IsMongoId() id?: string;
  @IsMongoId() itemId: string;
  @IsOptional() @IsString() @MaxLength(40) variant?: string;
  @IsInt() @Min(1) @Max(1_000_000) qty: number;
  @IsOptional() @IsInt() @Min(1) @Max(1000) packOf?: number;
  @IsOptional() @IsString() @MaxLength(300) note?: string;
}
class OrderDto {
  @IsMongoId() clientId: string;
  @IsOptional() @Matches(YMD) orderDate?: string;
  @IsOptional() @Matches(YMD) dueDate?: string;
  @IsOptional() @IsIn(['small', 'bulk']) type?: string;
  @IsOptional() @IsString() @MaxLength(80) ref?: string;
  @IsOptional() @IsString() @MaxLength(80) poNumber?: string;
  @IsOptional() @IsString() @MaxLength(1000) note?: string;
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(200) @ValidateNested({ each: true }) @Type(() => LineDto)
  lines: LineDto[];
}
class CheckDto {
  @IsMongoId() clientId: string;
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(200) @ValidateNested({ each: true }) @Type(() => LineDto)
  lines: LineDto[];
}
class UpdateOrderDto {
  @IsOptional() @Matches(YMD) orderDate?: string;
  @IsOptional() @Matches(YMD) dueDate?: string;
  @IsOptional() @IsIn(['small', 'bulk']) type?: string;
  @IsOptional() @IsString() @MaxLength(80) ref?: string;
  @IsOptional() @IsString() @MaxLength(80) poNumber?: string;
  @IsOptional() @IsString() @MaxLength(1000) note?: string;
  @IsOptional() @IsArray() @ArrayMinSize(1) @ArrayMaxSize(200) @ValidateNested({ each: true }) @Type(() => LineDto)
  lines?: LineDto[];
}
class ReasonDto {
  @IsString() @MinLength(2) @MaxLength(300) reason: string;
}
class HarvestDto {
  @IsInt() @Min(0) @Max(1_000_000) good: number;
  @IsOptional() @IsInt() @Min(0) @Max(1_000_000) bad?: number;
  @IsOptional() @IsString() @MaxLength(40) badReason?: string;
  @IsOptional() @IsMongoId() locationId?: string;
  @IsOptional() @IsISO8601() harvestedAt?: string;
  @IsOptional() @IsMongoId() printerId?: string;
}
class ParcelLineDto {
  /** The order line this fills. Leave empty to let the app pick the oldest order line with stock. */
  @IsOptional() @IsMongoId() orderLineId?: string;
  @IsOptional() @IsMongoId() itemId?: string;
  @IsOptional() @IsString() @MaxLength(40) variant?: string;
  @IsInt() @Min(1) @Max(1_000_000) qty: number;
  /** Pieces that are on no open order; skips the printed-stock check. */
  @IsOptional() @IsBoolean() extra?: boolean;
}
class ParcelDto {
  @IsMongoId() clientId: string;
  @IsOptional() @IsMongoId() locationId?: string;
  @IsOptional() @Matches(YMD) shippedOn?: string;
  @IsOptional() @IsString() @MaxLength(60) awb?: string;
  @IsOptional() @IsString() @MaxLength(500) note?: string;
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(200) @ValidateNested({ each: true }) @Type(() => ParcelLineDto)
  lines: ParcelLineDto[];
}
class UpdateParcelDto {
  @IsOptional() @IsString() @MaxLength(60) awb?: string;
  @IsOptional() @IsString() @MaxLength(500) note?: string;
}
class StatusDto {
  @IsIn(DELIVERY_STATUSES) status: DeliveryStatus;
  @IsOptional() @IsString() @MaxLength(80) location?: string;
  @IsOptional() @IsISO8601() at?: string;
}

function dateOf(value: string, what: string): Date {
  const d = parseYmd(value);
  if (!YMD.test(value) || Number.isNaN(d.getTime()) || ymd(d) !== value) {
    throw new BadRequestException(`${what} must be a date like 2026-11-27`);
  }
  return d;
}
const oid = (id: string) => new Types.ObjectId(id);

interface ResolvedLine {
  itemId: Oid;
  variant: string;
  qty: number;
  packOf: number;
  note: string;
  name: string;
}

/* ====================================================================== */
/* Orders                                                                 */
/* ====================================================================== */

@Roles(...TENANT_ROLES)
@Controller()
export class OrdersController {
  constructor(private readonly core: OrdersCore) {}

  /* ---------- helpers ---------- */

  private locationView(l: Lean<Location>) {
    return {
      id: String(l._id),
      name: l.name,
      city: l.city,
      courier: l.courier,
      autoDelivered: l.autoDelivered,
      deliveryDays: l.deliveryDays,
      isDefault: l.isDefault,
    };
  }

  /** Checks an item and variant belong to this farm and suit the client. */
  private async resolveItem(tenantId: Oid, clientId: Oid, itemId: string, variantRaw: string | undefined) {
    const item = await this.core.items.findOne({ _id: itemId, tenantId }).lean();
    if (!item) throw new NotFoundException('Item not found');
    if (item.clientId && String(item.clientId) !== String(clientId)) {
      throw new BadRequestException(`${item.name} is made for another client`);
    }
    const typed = (variantRaw ?? '').trim();
    let variant = '';
    if (item.variants.length) {
      const match = item.variants.find((v) => v.toLowerCase() === typed.toLowerCase());
      if (!match) {
        throw new BadRequestException(
          typed
            ? `${item.name} has no variant "${typed}". Pick one of: ${item.variants.join(', ')}`
            : `Pick a variant for ${item.name}: ${item.variants.join(', ')}`,
        );
      }
      variant = match;
    } else if (typed) {
      throw new BadRequestException(`${item.name} has no variants`);
    }
    return { item, variant };
  }

  private async resolveLines(tenantId: Oid, clientId: Oid, lines: LineDto[]): Promise<ResolvedLine[]> {
    const out: ResolvedLine[] = [];
    for (const l of lines) {
      const { item, variant } = await this.resolveItem(tenantId, clientId, l.itemId, l.variant);
      out.push({ itemId: item._id, variant, qty: l.qty, packOf: l.packOf ?? 1, note: l.note?.trim() ?? '', name: item.name });
    }
    return out;
  }

  /**
   * Spec "Duplicate warning": same client and items within 48 hours, or
   * pieces already on an open order. Warnings never block a save.
   */
  private async duplicateWarnings(tenantId: Oid, client: Lean<Client>, lines: ResolvedLine[], exceptOrderId?: Oid) {
    const wanted = new Set(lines.map((l) => `${l.itemId}|${l.variant}`));
    const names = new Map(lines.map((l) => [`${l.itemId}|${l.variant}`, itemLabel(l.name, l.variant)]));
    const sameItems = (
      await this.core.lines.find({ tenantId, clientId: client._id, itemId: { $in: lines.map((l) => l.itemId) } }).lean()
    ).filter((l) => wanted.has(`${l.itemId}|${l.variant}`) && String(l.orderId) !== String(exceptOrderId ?? ''));
    if (!sameItems.length) return [];
    const orders = await this.core.orders
      .find({ tenantId, _id: { $in: sameItems.map((l) => l.orderId) }, status: { $nin: ['cancelled', 'draft'] } })
      .sort({ createdAt: -1 })
      .lean();
    const numbers = await this.core.lineNumbers(tenantId, sameItems);
    const since = Date.now() - 48 * 3_600_000;
    const warnings: { type: 'recent' | 'open_order'; orderId: string; ref: string; items: string[]; message: string }[] = [];
    for (const o of orders) {
      const mine = sameItems.filter((l) => String(l.orderId) === String(o._id));
      const ref = displayRef(o);
      if (o.createdAt.getTime() >= since) {
        const items = [...new Set(mine.map((l) => names.get(`${l.itemId}|${l.variant}`)!))];
        const hours = Math.max(1, Math.round((Date.now() - o.createdAt.getTime()) / 3_600_000));
        warnings.push({
          type: 'recent',
          orderId: String(o._id),
          ref,
          items,
          message: `Order ${ref} for ${client.name} was entered ${hours} hour${hours === 1 ? '' : 's'} ago with the same items: ${items.join(', ')}`,
        });
      } else if (o.status === 'open' || o.status === 'in_production' || o.status === 'part_sent') {
        const pending = mine
          .map((l) => ({ l, left: numbers.get(String(l._id))!.ordered - numbers.get(String(l._id))!.sent }))
          .filter((x) => x.left > 0);
        if (!pending.length) continue;
        const items = pending.map((x) => `${names.get(`${x.l.itemId}|${x.l.variant}`)} – ${x.left}`);
        warnings.push({
          type: 'open_order',
          orderId: String(o._id),
          ref,
          items,
          message: `Open order ${ref} still has pieces to send: ${items.join(', ')}`,
        });
      }
    }
    return warnings;
  }

  /** List rows with marker totals for a set of orders. */
  private async rows(tenantId: Oid, orders: Lean<Order>[]) {
    const [{ linesByOrder, numbers, totals }, names, settings] = await Promise.all([
      this.core.orderNumbers(tenantId, orders.map((o) => o._id)),
      this.core.names(tenantId),
      this.core.settings(tenantId),
    ]);
    const now = today();
    return orders.map((o) => {
      const lines = linesByOrder.get(String(o._id)) ?? [];
      const m: Markers = totals.get(String(o._id)) ?? ZERO;
      const left = lines.reduce((sum, l) => {
        const n = numbers.get(String(l._id))!;
        return sum + Math.max(0, n.ordered - n.printed);
      }, 0);
      return {
        id: String(o._id),
        number: o.number,
        /** What to show: the typed reference, or the running number. */
        ref: displayRef(o),
        reference: o.ref,
        poNumber: o.poNumber,
        clientId: String(o.clientId),
        client: names.client.get(String(o.clientId)) ?? '',
        type: o.type,
        status: o.status,
        source: o.source,
        orderDate: ymd(o.orderDate),
        dueDate: ymd(o.dueDate),
        note: o.note,
        cancelReason: o.cancelReason,
        shortCloseReason: o.shortCloseReason,
        hasPoFile: !!o.poFile,
        lineCount: lines.length,
        items: [...new Set(lines.map((l) => itemLabel(names.item.get(String(l.itemId)) ?? 'Item', l.variant)))],
        ordered: m.ordered,
        printed: m.printed,
        sent: m.sent,
        delivered: m.delivered,
        billed: m.billed,
        paid: m.paid,
        /** Pieces still to print. */
        left,
        risk: riskOf(o, m, now, settings.dueSoonDays),
        createdAt: o.createdAt,
      };
    });
  }

  private async detail(tenantId: Oid, order: Lean<Order>) {
    const [row] = await this.rows(tenantId, [order]);
    const lines = await this.core.lines.find({ tenantId, orderId: order._id }).sort({ createdAt: 1, _id: 1 }).lean();
    const lineIds = lines.map((l) => l._id);
    const [numbers, stock, names, harvests, pLines] = await Promise.all([
      this.core.lineNumbers(tenantId, lines),
      this.core.stockByLine(tenantId, lineIds),
      this.core.names(tenantId),
      this.core.harvests.find({ tenantId, orderLineId: { $in: lineIds } }).sort({ harvestedAt: -1 }).lean(),
      this.core.parcelLines.find({ tenantId, orderLineId: { $in: lineIds } }).lean(),
    ]);
    const [people, parcels] = await Promise.all([
      this.core.users.find({ tenantId, _id: { $in: harvests.map((h) => h.harvestedBy).filter(Boolean) } }).select('name').lean(),
      this.core.parcels.find({ tenantId, _id: { $in: pLines.map((p) => p.parcelId) } }).sort({ shippedOn: -1, createdAt: -1 }).lean(),
    ]);
    const person = new Map(people.map((u) => [String(u._id), u.name]));
    const lineById = new Map(lines.map((l) => [String(l._id), l]));
    const label = (l: { itemId: Oid; variant: string }) => itemLabel(names.item.get(String(l.itemId)) ?? 'Item', l.variant);
    const now = today();

    return {
      ...row,
      /** Whether printed pieces can still be recorded against this order. */
      canRecord: ACTIVE_STATUSES.includes(order.status),
      poFile: order.poFile
        ? { name: order.poFile.name, mimeType: order.poFile.mimeType, size: order.poFile.size, uploadedAt: order.poFile.uploadedAt }
        : null,
      lines: lines.map((l) => {
        const n = numbers.get(String(l._id))!;
        return {
          id: String(l._id),
          itemId: String(l.itemId),
          item: names.item.get(String(l.itemId)) ?? 'Item',
          variant: l.variant,
          qty: l.qty,
          packOf: l.packOf,
          note: l.note,
          ordered: n.ordered,
          printed: n.printed,
          sent: n.sent,
          delivered: n.delivered,
          billed: n.billed,
          paid: n.paid,
          left: Math.max(0, n.ordered - n.printed),
          /** Harvest records (good or bad) against this line. */
          harvestRecords: n.harvests,
          /** Fewest pieces an edit may leave on the line (it never has to go up). */
          minPieces: Math.min(n.ordered, Math.max(n.printed, n.sent)),
          /** True once pieces are recorded or in a parcel: no removing, no change of item or variant. */
          locked: n.harvests > 0 || n.sent > 0,
          /** Printed pieces not yet in a parcel, per location. */
          stock: [...stock]
            .filter(([k, qty]) => k.startsWith(`${l._id}|`) && qty > 0)
            .map(([k, qty]) => ({ locationId: k.split('|')[1], location: names.location.get(k.split('|')[1]) ?? '', qty })),
        };
      }),
      harvests: harvests.map((h) => this.harvestView(h, label(h), names.location.get(String(h.locationId)) ?? '', person)),
      parcels: parcels.map((p) => ({
        id: String(p._id),
        shippedOn: ymd(p.shippedOn),
        location: names.location.get(String(p.locationId)) ?? '',
        courier: p.courier,
        awb: p.awb,
        trackingLink: p.courier === 'shiprocket' && p.awb ? trackingLink(p.awb) : null,
        deliveryStatus: p.deliveryStatus,
        deliveredOn: ymdOrNull(p.deliveredOn),
        expectedBy: ymd(p.expectedBy),
        late: OrdersCore.late(p, now),
        billed: !!p.billId,
        lines: pLines
          .filter((pl) => String(pl.parcelId) === String(p._id))
          .map((pl) => ({ orderLineId: String(pl.orderLineId), item: label(lineById.get(String(pl.orderLineId)) ?? pl), qty: pl.qty })),
      })),
    };
  }

  private harvestView(h: Lean<Harvest>, item: string, location: string, person: Map<string, string>) {
    return {
      id: String(h._id),
      orderId: String(h.orderId),
      orderLineId: String(h.orderLineId),
      itemId: String(h.itemId),
      item,
      variant: h.variant,
      locationId: String(h.locationId),
      location,
      good: h.good,
      bad: h.bad,
      badReason: h.badReason,
      harvestedBy: h.harvestedBy ? (person.get(String(h.harvestedBy)) ?? '') : '',
      harvestedAt: h.harvestedAt,
      printerId: h.printerId ? String(h.printerId) : null,
      printJobId: h.printJobId ? String(h.printJobId) : null,
    };
  }

  private async createOrder(tenantId: Oid, fields: Omit<Order, 'number' | 'createdAt' | 'updatedAt'>) {
    // The running number is unique per farm; retry if a teammate saved at the same moment.
    for (let attempt = 0; ; attempt++) {
      const last = await this.core.orders.findOne({ tenantId }).sort({ number: -1 }).select('number').lean();
      try {
        return await this.core.orders.create({ ...fields, number: (last?.number ?? 0) + 1 });
      } catch (e) {
        if ((e as { code?: number }).code !== 11000 || attempt >= 5) throw e;
      }
    }
  }

  /* ---------- routes ---------- */

  /** What the order forms need: today's date, the default due days, locations and harvest reasons. */
  @Get('orders/meta')
  async meta(@CurrentUser() me: AuthUser) {
    await this.core.gate(me, 'orders');
    const [settings, locations, farmName] = await Promise.all([
      this.core.settings(me.tenantId!),
      this.core.locations(me.tenantId!),
      this.core.farmName(me.tenantId!),
    ]);
    return {
      today: ymd(today()),
      dueDateDefaultDays: settings.dueDateDefaultDays,
      dueSoonDays: settings.dueSoonDays,
      farmName,
      locations: locations.map((l) => this.locationView(l)),
      badReasons: BAD_REASONS,
      statuses: ORDER_STATUSES,
    };
  }

  /** Orders with marker totals. Filters: clientId, status (a status, 'active' or 'all'), dueFrom, dueTo, q. */
  @Get('orders')
  async list(@CurrentUser() me: AuthUser, @Query() query: Record<string, string>) {
    await this.core.gate(me, 'orders');
    const tenantId = me.tenantId!;
    const filter: Record<string, unknown> = { tenantId };
    if (query.clientId) {
      if (!isValidObjectId(query.clientId)) throw new BadRequestException('Unknown client');
      filter.clientId = oid(query.clientId);
    }
    const status = query.status || 'all';
    if (status === 'active') filter.status = { $in: ACTIVE_STATUSES };
    else if (status !== 'all') {
      if (!(ORDER_STATUSES as readonly string[]).includes(status)) throw new BadRequestException('Unknown status');
      filter.status = status;
    }
    const due: Record<string, Date> = {};
    if (query.dueFrom) due.$gte = dateOf(query.dueFrom, 'Due from');
    if (query.dueTo) due.$lte = dateOf(query.dueTo, 'Due to');
    if (Object.keys(due).length) filter.dueDate = due;

    const [found, active] = await Promise.all([
      this.core.orders.find(filter as never).sort({ dueDate: 1, number: 1 }).limit(MAX_ROWS).lean(),
      this.core.orders.find({ tenantId, status: { $in: ACTIVE_STATUSES } }).lean(),
    ]);
    const [rowsFound, rowsActive] = await Promise.all([this.rows(tenantId, found), this.rows(tenantId, active)]);

    const needle = (query.q ?? '').trim().toLowerCase();
    const shown = needle
      ? rowsFound.filter((r) =>
          [r.ref, r.reference, r.poNumber, `#${r.number}`, r.client, ...r.items].some((v) => v.toLowerCase().includes(needle)),
        )
      : rowsFound;
    // Orders still in play first (soonest due on top), finished ones after (newest first).
    const rank = (s: string) => (ACTIVE_STATUSES.includes(s as OrderStatus) ? 0 : 1);
    shown.sort(
      (a, b) =>
        rank(a.status) - rank(b.status) ||
        (rank(a.status) === 0 ? a.dueDate.localeCompare(b.dueDate) : b.orderDate.localeCompare(a.orderDate)) ||
        a.number - b.number,
    );

    const now = today();
    const weekEnd = ymd(addDays(weekStart(now), 6));
    const nowYmd = ymd(now);
    return {
      kpis: {
        openOrders: rowsActive.length,
        dueThisWeek: rowsActive.filter((r) => r.status !== 'sent' && r.dueDate >= nowYmd && r.dueDate <= weekEnd).length,
        overdue: rowsActive.filter((r) => r.status !== 'sent' && r.dueDate < nowYmd).length,
        piecesToPrint: rowsActive.reduce((sum, r) => sum + r.left, 0),
      },
      orders: shown,
    };
  }

  /** Duplicate warnings for an order that is about to be saved. */
  @Roles(...ORDER_EDIT)
  @Post('orders/check')
  async check(@CurrentUser() me: AuthUser, @Body() dto: CheckDto) {
    await this.core.gate(me, 'orders');
    const client = (await this.core.find(this.core.clients, me.tenantId, dto.clientId, 'Client')).toObject();
    const lines = await this.resolveLines(me.tenantId!, client._id, dto.lines);
    return { warnings: await this.duplicateWarnings(me.tenantId!, client, lines) };
  }

  /** "Repeat last order": the client's previous order, ready to pre-fill the form. */
  @Get('orders/repeat')
  async repeat(@CurrentUser() me: AuthUser, @Query('clientId') clientId: string) {
    await this.core.gate(me, 'orders');
    const client = await this.core.find(this.core.clients, me.tenantId, clientId ?? '', 'Client');
    const last = await this.core.orders
      .findOne({ tenantId: me.tenantId!, clientId: client._id, status: { $nin: ['cancelled', 'draft'] } })
      .sort({ orderDate: -1, number: -1 })
      .lean();
    if (!last) return { order: null, lines: [] };
    const [lines, names] = await Promise.all([
      this.core.lines.find({ tenantId: me.tenantId!, orderId: last._id }).sort({ createdAt: 1, _id: 1 }).lean(),
      this.core.names(me.tenantId!),
    ]);
    return {
      order: { id: String(last._id), ref: displayRef(last), orderDate: ymd(last.orderDate), type: last.type },
      lines: lines.map((l) => ({
        itemId: String(l.itemId),
        item: names.item.get(String(l.itemId)) ?? 'Item',
        variant: l.variant,
        qty: l.qty,
        packOf: l.packOf,
        note: l.note,
      })),
    };
  }

  @Roles(...ORDER_EDIT)
  @Post('orders')
  async create(@CurrentUser() me: AuthUser, @Body() dto: OrderDto) {
    await this.core.gate(me, 'orders');
    const tenantId = me.tenantId!;
    const client = (await this.core.find(this.core.clients, tenantId, dto.clientId, 'Client')).toObject();
    if (!client.active) throw new BadRequestException(`${client.name} is archived. Restore the client first.`);
    const lines = await this.resolveLines(tenantId, client._id, dto.lines);
    const settings = await this.core.settings(tenantId);
    const orderDate = dto.orderDate ? dateOf(dto.orderDate, 'Order date') : today();
    const dueDate = dto.dueDate ? dateOf(dto.dueDate, 'Due date') : addDays(orderDate, settings.dueDateDefaultDays);
    if (dueDate.getTime() < orderDate.getTime()) throw new BadRequestException('Due date cannot be before the order date');
    const warnings = await this.duplicateWarnings(tenantId, client, lines);

    const order = await this.createOrder(tenantId, {
      tenantId,
      clientId: client._id,
      ref: dto.ref?.trim() ?? '',
      poNumber: dto.poNumber?.trim() ?? '',
      orderDate,
      dueDate,
      type: dto.type ?? client.defaultOrderType,
      status: 'open',
      source: 'manual',
      draftId: null,
      confirmedAt: null,
      note: dto.note?.trim() ?? '',
      cancelReason: '',
      shortCloseReason: '',
      createdBy: oid(me.id),
      updatedBy: oid(me.id),
    });
    try {
      await this.core.lines.insertMany(
        lines.map((l) => ({
          tenantId,
          orderId: order._id,
          clientId: client._id,
          itemId: l.itemId,
          variant: l.variant,
          qty: l.qty,
          packOf: l.packOf,
          note: l.note,
        })),
      );
    } catch (e) {
      // An order with no lines is useless: take back the header the lines belonged to.
      await this.core.orders.deleteOne({ _id: order._id, tenantId });
      throw e;
    }
    return { ...(await this.detail(tenantId, order.toObject())), warnings };
  }

  @Get('orders/:id')
  async one(@CurrentUser() me: AuthUser, @Param('id') id: string) {
    await this.core.gate(me, 'orders');
    const order = await this.core.find(this.core.orders, me.tenantId, id, 'Order');
    return this.detail(me.tenantId!, order.toObject());
  }

  @Roles(...ORDER_EDIT)
  @Patch('orders/:id')
  async update(@CurrentUser() me: AuthUser, @Param('id') id: string, @Body() dto: UpdateOrderDto) {
    await this.core.gate(me, 'orders');
    const tenantId = me.tenantId!;
    const order = await this.core.find(this.core.orders, tenantId, id, 'Order');
    if (!ACTIVE_STATUSES.includes(order.status)) {
      throw new BadRequestException(`A ${order.status.replace('_', '-')} order cannot be edited. ${WHY_LOCKED[order.status] ?? ''}`.trim());
    }
    if (dto.orderDate) order.orderDate = dateOf(dto.orderDate, 'Order date');
    if (dto.dueDate) order.dueDate = dateOf(dto.dueDate, 'Due date');
    if (order.dueDate.getTime() < order.orderDate.getTime()) {
      throw new BadRequestException('Due date cannot be before the order date');
    }
    if (dto.type) order.type = dto.type;
    if (dto.ref !== undefined) order.ref = dto.ref.trim();
    if (dto.poNumber !== undefined) order.poNumber = dto.poNumber.trim();
    if (dto.note !== undefined) order.note = dto.note.trim();

    if (dto.lines) {
      const existing = await this.core.lines.find({ tenantId, orderId: order._id }).lean();
      const numbers = await this.core.lineNumbers(tenantId, existing);
      const byId = new Map(existing.map((l) => [String(l._id), l]));
      const kept = new Set<string>();
      const changes: { id: Oid; set: { itemId?: Oid; variant?: string; qty: number; packOf: number; note: string } }[] = [];
      const added: LineDto[] = [];
      const names = await this.core.names(tenantId);
      const labelOf = (l: { itemId: Oid; variant: string }) => itemLabel(names.item.get(String(l.itemId)) ?? 'Item', l.variant);
      // Everything is checked before anything is written, so a refused edit changes nothing.
      for (const l of dto.lines) {
        if (!l.id) {
          added.push(l);
          continue;
        }
        const old = byId.get(l.id);
        if (!old) throw new NotFoundException('Order line not found');
        if (kept.has(l.id)) throw new BadRequestException('The same line was sent twice');
        kept.add(l.id);
        const packOf = l.packOf ?? old.packOf;
        const n = numbers.get(l.id)!;
        const set: (typeof changes)[number]['set'] = { qty: l.qty, packOf, note: l.note?.trim() ?? old.note };

        // A different item or variant. Left alone, a line is not re-checked against the catalog,
        // so an old variant that was later removed from the item does not block other edits.
        const sameItem = l.itemId === String(old.itemId);
        if (!sameItem || (l.variant !== undefined && l.variant.trim().toLowerCase() !== old.variant.toLowerCase())) {
          if (n.harvests > 0 || n.sent > 0) {
            throw new BadRequestException(
              `${labelOf(old)} already has ${n.sent > 0 ? 'pieces in parcels' : 'harvest records'}, so its item and variant cannot change. Keep this line and add a new one instead.`,
            );
          }
          const { item, variant } = await this.resolveItem(tenantId, order.clientId, l.itemId, l.variant);
          set.itemId = item._id;
          set.variant = variant;
        }

        // Only a reduction is limited: a line that was over-printed can still have its note edited.
        const pieces = l.qty * packOf;
        if (pieces < n.ordered) {
          if (pieces < n.sent) {
            throw new BadRequestException(
              `${labelOf(old)}: ${n.sent} pieces are already in parcels, so the quantity cannot go below ${n.sent} pieces (you entered ${pieces}).`,
            );
          }
          if (pieces < n.printed) {
            throw new BadRequestException(
              `${labelOf(old)}: ${n.printed} good pieces are already confirmed from harvests, so the quantity cannot go below ${n.printed} pieces (you entered ${pieces}). If a harvest was recorded by mistake, undo it first; if the client now takes fewer, short-close the order.`,
            );
          }
        }
        changes.push({ id: old._id, set });
      }
      const removed = existing.filter((l) => !kept.has(String(l._id)));
      for (const l of removed) {
        const n: LineNumbers = numbers.get(String(l._id))!;
        if (n.harvests > 0 || n.sent > 0) {
          throw new BadRequestException(
            `${labelOf(l)} cannot be removed: it has ${n.sent > 0 ? `${n.sent} pieces in parcels` : 'harvest records'}. Short-close the order instead.`,
          );
        }
      }
      const fresh = await this.resolveLines(tenantId, order.clientId, added);
      await Promise.all(changes.map((c) => this.core.lines.updateOne({ _id: c.id, tenantId }, { $set: c.set })));
      if (removed.length) await this.core.lines.deleteMany({ tenantId, _id: { $in: removed.map((l) => l._id) } });
      if (fresh.length) {
        await this.core.lines.insertMany(
          fresh.map((l) => ({
            tenantId,
            orderId: order._id,
            clientId: order.clientId,
            itemId: l.itemId,
            variant: l.variant,
            qty: l.qty,
            packOf: l.packOf,
            note: l.note,
          })),
        );
      }
    }
    order.updatedBy = oid(me.id);
    await order.save();
    await this.core.recalc(tenantId, [order._id]);
    const saved = (await this.core.orders.findOne({ _id: order._id, tenantId }).lean())!;
    return {
      ...(await this.detail(tenantId, saved)),
      /** The items changed on an order that is on a published weekly plan: the week needs re-planning. */
      onPlan: !!dto.lines && ACTIVE_STATUSES.includes(saved.status) && (await this.core.isPlanned(tenantId, saved._id)),
    };
  }

  /** Cancelled orders keep their history; they are never deleted. */
  @Roles(...ORDER_EDIT)
  @Post('orders/:id/cancel')
  async cancel(@CurrentUser() me: AuthUser, @Param('id') id: string, @Body() dto: ReasonDto) {
    await this.core.gate(me, 'orders');
    const tenantId = me.tenantId!;
    const order = await this.core.find(this.core.orders, tenantId, id, 'Order');
    if (!ACTIVE_STATUSES.includes(order.status)) {
      throw new BadRequestException(`This order is already ${order.status.replace('_', '-')}`);
    }
    const { totals } = await this.core.orderNumbers(tenantId, [order._id]);
    if ((totals.get(String(order._id))?.sent ?? 0) > 0) {
      throw new BadRequestException('Some pieces have already been sent. Short-close the order instead.');
    }
    order.status = 'cancelled';
    order.cancelReason = dto.reason.trim();
    order.updatedBy = oid(me.id);
    await order.save();
    return this.detail(tenantId, order.toObject());
  }

  /** The client accepted fewer pieces; what is left is released. */
  @Roles(...ORDER_EDIT)
  @Post('orders/:id/short-close')
  async shortClose(@CurrentUser() me: AuthUser, @Param('id') id: string, @Body() dto: ReasonDto) {
    await this.core.gate(me, 'orders');
    const order = await this.core.find(this.core.orders, me.tenantId, id, 'Order');
    if (!ACTIVE_STATUSES.includes(order.status)) {
      throw new BadRequestException(`This order is already ${order.status.replace('_', '-')}`);
    }
    order.status = 'short_closed';
    order.shortCloseReason = dto.reason.trim();
    order.updatedBy = oid(me.id);
    await order.save();
    return this.detail(me.tenantId!, order.toObject());
  }

  /** Undo a cancel or short-close: the status is worked out from the records again. */
  @Roles(...ORDER_EDIT)
  @Post('orders/:id/reopen')
  async reopen(@CurrentUser() me: AuthUser, @Param('id') id: string) {
    await this.core.gate(me, 'orders');
    const tenantId = me.tenantId!;
    const order = await this.core.find(this.core.orders, tenantId, id, 'Order');
    if (order.status !== 'cancelled' && order.status !== 'short_closed') {
      throw new BadRequestException('Only a cancelled or short-closed order can be reopened');
    }
    order.status = 'open';
    order.cancelReason = '';
    order.shortCloseReason = '';
    order.updatedBy = oid(me.id);
    await order.save();
    await this.core.recalc(tenantId, [order._id]);
    return this.detail(tenantId, (await this.core.orders.findOne({ _id: order._id, tenantId }).lean())!);
  }

  /** "Share status": the order's progress as a message for the client. Never any prices. */
  @Get('orders/:id/share')
  async share(@CurrentUser() me: AuthUser, @Param('id') id: string) {
    await this.core.gate(me, 'orders');
    const tenantId = me.tenantId!;
    const order = (await this.core.find(this.core.orders, tenantId, id, 'Order')).toObject();
    const [d, contact, farm] = await Promise.all([
      this.detail(tenantId, order),
      this.core.updatesContact(tenantId, order.clientId),
      this.core.farmName(tenantId),
    ]);
    const text = [
      `Hi ${contact.firstName || d.client}, here is where your order ${d.ref} stands (due ${shortDate(order.dueDate)}):`,
      ...d.lines.map(
        (l) =>
          `• ${itemLabel(l.item, l.variant)} – ordered ${l.ordered}, ready ${Math.max(0, l.printed - l.sent)}, sent ${l.sent}, delivered ${l.delivered}`,
      ),
      `– ${farm}`,
    ].join('\n');
    return { text, ...whatsapp(contact, text) };
  }

  /**
   * Client page "Items and status": every item the client ordered, totalled
   * across orders. scope=open (orders still in play) or all.
   */
  @Get('clients/:id/items-status')
  async itemsStatus(@CurrentUser() me: AuthUser, @Param('id') id: string, @Query('scope') scope?: string) {
    await this.core.gate(me, 'orders');
    const tenantId = me.tenantId!;
    const client = await this.core.find(this.core.clients, tenantId, id, 'Client');
    const open = scope !== 'all';
    const orders = await this.core.orders
      .find({ tenantId, clientId: client._id, status: open ? { $in: ACTIVE_STATUSES } : { $nin: ['cancelled', 'draft'] } })
      .sort({ orderDate: 1, number: 1 })
      .lean();
    const [{ lines, numbers }, names, contact, farm] = await Promise.all([
      this.core.orderNumbers(tenantId, orders.map((o) => o._id)),
      this.core.names(tenantId),
      this.core.updatesContact(tenantId, client._id),
      this.core.farmName(tenantId),
    ]);
    const orderById = new Map(orders.map((o) => [String(o._id), o]));
    const groups = new Map<string, { itemId: string; item: string; variant: string; m: Markers; orders: Map<string, { id: string; ref: string; status: string }> }>();
    for (const l of lines) {
      const k = `${l.itemId}|${l.variant}`;
      const g = groups.get(k) ?? { itemId: String(l.itemId), item: names.item.get(String(l.itemId)) ?? 'Item', variant: l.variant, m: ZERO, orders: new Map() };
      g.m = addMarkers(g.m, numbers.get(String(l._id))!);
      const o = orderById.get(String(l.orderId))!;
      g.orders.set(String(o._id), { id: String(o._id), ref: displayRef(o), status: o.status });
      groups.set(k, g);
    }
    const items = [...groups.values()]
      .map((g) => ({
        itemId: g.itemId,
        item: g.item,
        variant: g.variant,
        ordered: g.m.ordered,
        printed: g.m.printed,
        /** Printed and waiting to ship. */
        ready: Math.max(0, g.m.printed - g.m.sent),
        sent: g.m.sent,
        delivered: g.m.delivered,
        status:
          g.m.delivered >= g.m.ordered ? 'Delivered'
          : g.m.sent >= g.m.ordered ? 'Sent'
          : g.m.printed >= g.m.ordered ? 'Printed'
          : g.m.printed > 0 || g.m.sent > 0 ? 'Printing'
          : 'Not started',
        orders: [...g.orders.values()],
      }))
      .sort((a, b) => a.item.localeCompare(b.item) || a.variant.localeCompare(b.variant));
    const text = [
      `Hi ${contact.firstName || client.name}, here is the status of your ${open ? 'open orders' : 'orders'}:`,
      ...items.map((i) => `• ${itemLabel(i.item, i.variant)} – ordered ${i.ordered}, ready ${i.ready}, sent ${i.sent}, delivered ${i.delivered} (${i.status})`),
      `– ${farm}`,
    ].join('\n');
    return {
      clientId: String(client._id),
      client: client.name,
      scope: open ? 'open' : 'all',
      items,
      share: { text, ...whatsapp(contact, text) },
    };
  }

  /* ---------- harvests: "Record printed pieces" ---------- */

  @Roles(...HARVEST_EDIT)
  @Post('order-lines/:id/harvests')
  async recordHarvest(@CurrentUser() me: AuthUser, @Param('id') id: string, @Body() dto: HarvestDto) {
    await this.core.gate(me, 'orders');
    const tenantId = me.tenantId!;
    const h = await this.core.recordHarvest({
      tenantId,
      orderLineId: id,
      good: dto.good,
      bad: dto.bad,
      badReason: dto.badReason,
      locationId: dto.locationId,
      harvestedBy: me.id,
      harvestedAt: dto.harvestedAt ? new Date(dto.harvestedAt) : undefined,
      printerId: dto.printerId,
    });
    const names = await this.core.names(tenantId);
    return this.harvestView(
      h,
      itemLabel(names.item.get(String(h.itemId)) ?? 'Item', h.variant),
      names.location.get(String(h.locationId)) ?? '',
      new Map([[me.id, me.name]]),
    );
  }

  /** Harvest log. Filters: orderId, orderLineId. */
  @Get('harvests')
  async harvests(@CurrentUser() me: AuthUser, @Query() query: Record<string, string>) {
    await this.core.gate(me, 'orders');
    const tenantId = me.tenantId!;
    const filter: Record<string, unknown> = { tenantId };
    for (const k of ['orderId', 'orderLineId'] as const) {
      if (!query[k]) continue;
      if (!isValidObjectId(query[k])) return [];
      filter[k] = oid(query[k]);
    }
    const list = await this.core.harvests.find(filter as never).sort({ harvestedAt: -1 }).limit(MAX_ROWS).lean();
    const [names, people] = await Promise.all([
      this.core.names(tenantId),
      this.core.users.find({ tenantId, _id: { $in: list.map((h) => h.harvestedBy).filter(Boolean) } }).select('name').lean(),
    ]);
    const person = new Map(people.map((u) => [String(u._id), u.name]));
    return list.map((h) =>
      this.harvestView(h, itemLabel(names.item.get(String(h.itemId)) ?? 'Item', h.variant), names.location.get(String(h.locationId)) ?? '', person),
    );
  }

  /** Undo a harvest typed by mistake. Refused once its pieces are in a parcel. */
  @Roles(...HARVEST_EDIT)
  @Delete('harvests/:id')
  async undoHarvest(@CurrentUser() me: AuthUser, @Param('id') id: string) {
    await this.core.gate(me, 'orders');
    await this.core.undoHarvest(me.tenantId!, id);
    return { ok: true };
  }
}

/** Phone and link for the one-tap WhatsApp send. A person always taps Send. */
function whatsapp(contact: { name: string; phone: string; whatsappOptIn: boolean }, text: string) {
  return {
    contactName: contact.name,
    phone: contact.phone,
    whatsappOptIn: contact.whatsappOptIn,
    waLink: contact.phone ? `https://wa.me/${contact.phone}?text=${encodeURIComponent(text)}` : null,
  };
}

/* ====================================================================== */
/* Stock, parcels & delivery                                              */
/* ====================================================================== */

@Roles(...TENANT_ROLES)
@Controller()
export class DeliveryController {
  constructor(
    private readonly core: OrdersCore,
    private readonly courier: ShiprocketTrackingAdapter,
  ) {}

  /** Parcels with their lines, labelled. */
  private async views(tenantId: Oid, parcels: Lean<Parcel>[]) {
    const pLines = parcels.length
      ? await this.core.parcelLines.find({ tenantId, parcelId: { $in: parcels.map((p) => p._id) } }).sort({ createdAt: 1, _id: 1 }).lean()
      : [];
    const orderLines = await this.core.lines
      .find({ tenantId, _id: { $in: pLines.map((l) => l.orderLineId).filter(Boolean) } })
      .select('orderId')
      .lean();
    const [orders, names] = await Promise.all([
      this.core.orders.find({ tenantId, _id: { $in: orderLines.map((l) => l.orderId) } }).select('ref number').lean(),
      this.core.names(tenantId),
    ]);
    const orderOfLine = new Map(orderLines.map((l) => [String(l._id), String(l.orderId)]));
    const orderById = new Map(orders.map((o) => [String(o._id), o]));
    const now = today();
    return parcels.map((p) => {
      const lines = pLines
        .filter((l) => String(l.parcelId) === String(p._id))
        .map((l) => {
          const orderId = l.orderLineId ? orderOfLine.get(String(l.orderLineId)) : undefined;
          const order = orderId ? orderById.get(orderId) : undefined;
          return {
            id: String(l._id),
            itemId: String(l.itemId),
            item: names.item.get(String(l.itemId)) ?? 'Item',
            variant: l.variant,
            qty: l.qty,
            orderLineId: l.orderLineId ? String(l.orderLineId) : null,
            orderId: orderId ?? null,
            orderRef: order ? displayRef(order) : null,
            extra: l.extra,
          };
        });
      return {
        id: String(p._id),
        clientId: String(p.clientId),
        client: names.client.get(String(p.clientId)) ?? '',
        locationId: String(p.locationId),
        location: names.location.get(String(p.locationId)) ?? '',
        shippedOn: ymd(p.shippedOn),
        courier: p.courier,
        awb: p.awb,
        trackingLink: p.courier === 'shiprocket' && p.awb ? trackingLink(p.awb) : null,
        trackingSentAt: p.trackingSentAt,
        deliveryStatus: p.deliveryStatus,
        deliveredOn: ymdOrNull(p.deliveredOn),
        expectedBy: ymd(p.expectedBy),
        late: OrdersCore.late(p, now),
        daysTaken: p.deliveryStatus === 'delivered' && p.deliveredOn ? dayDiff(p.deliveredOn, p.shippedOn) : null,
        billId: p.billId ? String(p.billId) : null,
        note: p.note,
        pieces: lines.reduce((s, l) => s + l.qty, 0),
        orderRefs: [...new Set(lines.map((l) => l.orderRef).filter((r): r is string => !!r))],
        lines,
        createdAt: p.createdAt,
      };
    });
  }

  private async detail(tenantId: Oid, parcel: Lean<Parcel>) {
    const [[view], events, message] = await Promise.all([
      this.views(tenantId, [parcel]),
      this.core.events.find({ tenantId, parcelId: parcel._id }).sort({ at: 1, createdAt: 1 }).lean(),
      this.message(tenantId, parcel),
    ]);
    return {
      ...view,
      trackingEvents: events.map((e) => ({ id: String(e._id), status: e.status, location: e.location, at: e.at, source: e.source })),
      message,
    };
  }

  /**
   * The shipped message, in the spec's format:
   *   Hi Priya, your order WA 10 Oct has shipped from our Nagpur workshop.
   *   • Ring Stand – 30
   *   Track it: https://shiprocket.co/tracking/77310047752
   *   Expected by 4 Nov.
   *   – Printhaus 3D
   * The app only prepares it; a person taps Send in WhatsApp.
   */
  private async message(tenantId: Oid, parcel: Lean<Parcel>) {
    const [[view], contact, farm, location] = await Promise.all([
      this.views(tenantId, [parcel]),
      this.core.updatesContact(tenantId, parcel.clientId),
      this.core.farmName(tenantId),
      this.core.locationModel.findOne({ _id: parcel.locationId, tenantId }).select('city').lean(),
    ]);
    const refs = view.orderRefs;
    const what =
      refs.length === 0 ? 'your parcel has'
      : refs.length === 1 ? `your order ${refs[0]} has`
      : `your orders ${refs.slice(0, -1).join(', ')} and ${refs[refs.length - 1]} have`;
    // Same item on several order lines reads as one bullet.
    const totals = new Map<string, number>();
    for (const l of view.lines) {
      const label = itemLabel(l.item, l.variant);
      totals.set(label, (totals.get(label) ?? 0) + l.qty);
    }
    const text = [
      `Hi ${contact.firstName || view.client}, ${what} shipped from our ${location?.city ? `${location.city} ` : ''}workshop.`,
      ...[...totals].map(([label, qty]) => `• ${label} – ${qty}`),
      ...(view.trackingLink ? [`Track it: ${view.trackingLink}`] : []),
      `Expected by ${shortDate(parcel.expectedBy)}.`,
      `– ${farm}`,
    ].join('\n');
    return { text, ...whatsapp(contact, text), sentAt: parcel.trackingSentAt };
  }

  /* ---------- routes ---------- */

  @Get('delivery/meta')
  async meta(@CurrentUser() me: AuthUser) {
    await this.core.gate(me, 'delivery');
    const locations = await this.core.locations(me.tenantId!);
    return {
      today: ymd(today()),
      statuses: DELIVERY_STATUSES,
      locations: locations.map((l) => ({
        id: String(l._id),
        name: l.name,
        city: l.city,
        courier: l.courier,
        autoDelivered: l.autoDelivered,
        deliveryDays: l.deliveryDays,
        isDefault: l.isDefault,
      })),
      /** False until the Shiprocket connection is built: statuses are updated by hand. */
      courierTracking: await this.courier.isConnected(),
    };
  }

  /** Numbers at the top of Stock & delivery. */
  @Get('delivery/summary')
  async summary(@CurrentUser() me: AuthUser) {
    await this.core.gate(me, 'delivery');
    const tenantId = me.tenantId!;
    const now = today();
    const [stock, moving, deliveredThisWeek] = await Promise.all([
      this.core.stock(tenantId),
      this.core.parcels.find({ tenantId, deliveryStatus: { $nin: ['delivered', 'returned'] } }).select('deliveryStatus expectedBy deliveredOn').lean(),
      this.core.parcels.countDocuments({ tenantId, deliveryStatus: 'delivered', deliveredOn: { $gte: weekStart(now) } }),
    ]);
    return {
      piecesReady: stock.reduce((s, r) => s + r.qty, 0),
      parcelsInTransit: moving.length,
      late: moving.filter((p) => OrdersCore.late(p, now)).length,
      deliveredThisWeek,
      returned: await this.core.parcels.countDocuments({ tenantId, deliveryStatus: 'returned' }),
    };
  }

  /** Printed stock ready to ship, grouped by location, then client. Worked out, never typed. */
  @Get('delivery/stock')
  async stock(@CurrentUser() me: AuthUser) {
    await this.core.gate(me, 'delivery');
    const tenantId = me.tenantId!;
    const [rows, locations, names] = await Promise.all([
      this.core.stock(tenantId),
      this.core.locations(tenantId),
      this.core.names(tenantId),
    ]);
    // Stock can sit at a location that was later switched off; it still has to be shipped.
    const locIds = [...new Set([...locations.map((l) => String(l._id)), ...rows.map((r) => r.locationId)])];
    const groups = locIds.map((locId) => {
      const loc = locations.find((l) => String(l._id) === locId);
      const mine = rows.filter((r) => r.locationId === locId);
      const clients = new Map<string, { clientId: string; client: string; pieces: number; lines: object[] }>();
      for (const r of mine) {
        const cid = String(r.order.clientId);
        const c = clients.get(cid) ?? { clientId: cid, client: names.client.get(cid) ?? '', pieces: 0, lines: [] };
        c.pieces += r.qty;
        c.lines.push({
          orderLineId: String(r.line._id),
          orderId: String(r.order._id),
          orderRef: displayRef(r.order),
          orderDate: ymd(r.order.orderDate),
          dueDate: ymd(r.order.dueDate),
          itemId: String(r.line.itemId),
          item: names.item.get(String(r.line.itemId)) ?? 'Item',
          variant: r.line.variant,
          qty: r.qty,
        });
        clients.set(cid, c);
      }
      return {
        id: locId,
        name: loc?.name ?? names.location.get(locId) ?? '',
        city: loc?.city ?? '',
        courier: loc?.courier ?? null,
        autoDelivered: loc?.autoDelivered ?? false,
        deliveryDays: loc?.deliveryDays ?? null,
        active: !!loc,
        pieces: mine.reduce((s, r) => s + r.qty, 0),
        clients: [...clients.values()].sort((a, b) => a.client.localeCompare(b.client)),
      };
    });
    return {
      total: rows.reduce((s, r) => s + r.qty, 0),
      multiLocation: locations.length > 1,
      locations: groups,
    };
  }

  /** Parcels. Filters: clientId, locationId, status (a status or 'open'), late=1, q. */
  @Get('parcels')
  async list(@CurrentUser() me: AuthUser, @Query() query: Record<string, string>) {
    await this.core.gate(me, 'delivery');
    const tenantId = me.tenantId!;
    const filter: Record<string, unknown> = { tenantId };
    for (const k of ['clientId', 'locationId'] as const) {
      if (!query[k]) continue;
      if (!isValidObjectId(query[k])) return [];
      filter[k] = oid(query[k]);
    }
    const status = query.status || 'all';
    if (status === 'open') filter.deliveryStatus = { $nin: ['delivered', 'returned'] };
    else if (status !== 'all') {
      if (!(DELIVERY_STATUSES as readonly string[]).includes(status)) throw new BadRequestException('Unknown status');
      filter.deliveryStatus = status;
    }
    const parcels = await this.core.parcels.find(filter as never).sort({ shippedOn: -1, createdAt: -1 }).limit(MAX_ROWS).lean();
    let views = await this.views(tenantId, parcels);
    if (query.late === '1' || query.late === 'true') views = views.filter((v) => v.late && v.deliveryStatus !== 'delivered');
    const needle = (query.q ?? '').trim().toLowerCase();
    if (needle) {
      views = views.filter((v) =>
        [v.awb, v.client, ...v.orderRefs, ...v.lines.map((l) => itemLabel(l.item, l.variant))].some((s) => s.toLowerCase().includes(needle)),
      );
    }
    return views;
  }

  /** Log parcel. */
  @Roles(...DELIVERY_EDIT)
  @Post('parcels')
  async create(@CurrentUser() me: AuthUser, @Body() dto: ParcelDto) {
    await this.core.gate(me, 'delivery');
    const tenantId = me.tenantId!;
    const client = await this.core.find(this.core.clients, tenantId, dto.clientId, 'Client');
    const location = await this.core.location(tenantId, dto.locationId);
    const now = today();
    const shippedOn = dto.shippedOn ? dateOf(dto.shippedOn, 'Shipped on') : now;
    if (shippedOn.getTime() > now.getTime()) throw new BadRequestException('Shipped on cannot be in the future');

    // The location decides the courier. Courier parcels are booked in Shiprocket and the AWB pasted here.
    const courier = location.courier;
    const awb = courier === 'shiprocket' ? (dto.awb ?? '').trim() : '';
    if (courier === 'shiprocket') {
      if (!awb) throw new BadRequestException(`Parcels from ${location.name} go by courier: paste the AWB (tracking number)`);
      if (await this.core.parcels.exists({ tenantId, awb })) {
        throw new ConflictException(`AWB ${awb} is already on another parcel`);
      }
    }

    /* Work out which order line each parcel line fills. */
    const stockRows = await this.core.stock(tenantId, { clientId: client._id, locationId: location._id });
    const onHand = new Map(stockRows.map((r) => [String(r.line._id), r.qty]));
    const names = await this.core.names(tenantId);
    const label = (itemId: unknown, variant: string) => itemLabel(names.item.get(String(itemId)) ?? 'Item', variant);
    const out: { itemId: Oid; variant: string; qty: number; orderLineId: Oid | null; extra: boolean }[] = [];
    const take = (lineId: string, itemId: Oid, variant: string, qty: number) => {
      onHand.set(lineId, (onHand.get(lineId) ?? 0) - qty);
      out.push({ itemId, variant, qty, orderLineId: oid(lineId), extra: false });
    };
    const short = (name: string, have: number) =>
      new BadRequestException(
        `Only ${have} printed ${have === 1 ? 'piece' : 'pieces'} of ${name} ${have === 1 ? 'is' : 'are'} in stock at ${location.name}. Record the printed pieces first, or mark the rest as extra.`,
      );

    for (const l of dto.lines) {
      if (l.orderLineId) {
        if (l.extra) throw new BadRequestException('An extra line cannot point at an order line');
        const line = await this.core.lines.findOne({ _id: l.orderLineId, tenantId }).lean();
        if (!line) throw new NotFoundException('Order line not found');
        if (String(line.clientId) !== String(client._id)) throw new BadRequestException('That order line belongs to another client');
        const have = Math.max(0, onHand.get(String(line._id)) ?? 0);
        if (l.qty > have) throw short(label(line.itemId, line.variant), have);
        take(String(line._id), line.itemId, line.variant, l.qty);
        continue;
      }
      if (!l.itemId) throw new BadRequestException('Each line needs an order line or an item');
      const item = await this.core.items.findOne({ _id: l.itemId, tenantId }).lean();
      if (!item) throw new NotFoundException('Item not found');
      const typed = (l.variant ?? '').trim().toLowerCase();
      const variant = item.variants.find((v) => v.toLowerCase() === typed) ?? '';
      if (item.variants.length ? !variant : !!typed) {
        throw new BadRequestException(
          item.variants.length ? `Pick a variant for ${item.name}: ${item.variants.join(', ')}` : `${item.name} has no variants`,
        );
      }
      const matches = (line: { itemId: Oid; variant: string }) => String(line.itemId) === String(item._id) && line.variant === variant;
      // Extra: the person said so, or the item is on none of the client's open orders.
      const onOpenOrder =
        !l.extra &&
        (await this.core.lines.exists({
          tenantId,
          clientId: client._id,
          itemId: item._id,
          variant,
          orderId: { $in: (await this.core.orders.distinct('_id', { tenantId, clientId: client._id, status: { $in: ACTIVE_STATUSES } })) as Oid[] },
        }));
      if (!onOpenOrder) {
        out.push({ itemId: item._id, variant, qty: l.qty, orderLineId: null, extra: true });
        continue;
      }
      // Oldest order line first (stock rows are already in that order).
      let left = l.qty;
      const candidates = stockRows.filter((r) => matches(r.line));
      const have = candidates.reduce((s, r) => s + Math.max(0, onHand.get(String(r.line._id)) ?? 0), 0);
      if (left > have) throw short(label(item._id, variant), have);
      for (const r of candidates) {
        const qty = Math.min(left, Math.max(0, onHand.get(String(r.line._id)) ?? 0));
        if (qty > 0) take(String(r.line._id), item._id, variant, qty);
        left -= qty;
        if (!left) break;
      }
    }

    const autoDelivered = courier === 'local' && location.autoDelivered;
    const parcel = await this.core.parcels.create({
      tenantId,
      clientId: client._id,
      locationId: location._id,
      shippedOn,
      courier,
      awb,
      deliveryStatus: autoDelivered ? 'delivered' : 'booked',
      // Local parcels have no tracking: they count as delivered when logged.
      deliveredOn: autoDelivered ? shippedOn : null,
      expectedBy: addDays(shippedOn, location.deliveryDays),
      note: dto.note?.trim() ?? '',
      createdBy: oid(me.id),
    });
    try {
      await this.core.parcelLines.insertMany(out.map((l) => ({ ...l, tenantId, parcelId: parcel._id, clientId: client._id })));
      await this.core.events.create({
        tenantId,
        parcelId: parcel._id,
        status: parcel.deliveryStatus,
        location: location.city || location.name,
        at: new Date(),
        source: 'manual',
        by: oid(me.id),
      });
    } catch (e) {
      await this.core.parcelLines.deleteMany({ tenantId, parcelId: parcel._id });
      await this.core.parcels.deleteOne({ _id: parcel._id, tenantId });
      throw e;
    }
    await this.core.recalcForParcels(tenantId, [parcel._id]);
    // A local parcel is delivered the moment it is logged: Billing makes its bill now.
    if (autoDelivered) await this.core.parcelDelivered(tenantId, parcel._id);
    return this.detail(tenantId, parcel.toObject());
  }

  @Get('parcels/:id')
  async one(@CurrentUser() me: AuthUser, @Param('id') id: string) {
    await this.core.gate(me, 'delivery');
    const parcel = await this.core.find(this.core.parcels, me.tenantId, id, 'Parcel');
    return this.detail(me.tenantId!, parcel.toObject());
  }

  /** Fix a mistyped AWB or the note. */
  @Roles(...DELIVERY_EDIT)
  @Patch('parcels/:id')
  async update(@CurrentUser() me: AuthUser, @Param('id') id: string, @Body() dto: UpdateParcelDto) {
    await this.core.gate(me, 'delivery');
    const tenantId = me.tenantId!;
    const parcel = await this.core.find(this.core.parcels, tenantId, id, 'Parcel');
    if (dto.awb !== undefined) {
      const awb = dto.awb.trim();
      if (parcel.courier !== 'shiprocket') {
        if (awb) throw new BadRequestException('Local parcels have no AWB');
      } else {
        if (!awb) throw new BadRequestException('A courier parcel needs its AWB');
        if (await this.core.parcels.exists({ tenantId, awb, _id: { $ne: parcel._id } })) {
          throw new ConflictException(`AWB ${awb} is already on another parcel`);
        }
        parcel.awb = awb;
      }
    }
    if (dto.note !== undefined) parcel.note = dto.note.trim();
    await parcel.save();
    return this.detail(tenantId, parcel.toObject());
  }

  /** A person moves the parcel along: picked up, in transit, out for delivery, delivered, returned. */
  @Roles(...DELIVERY_EDIT)
  @Post('parcels/:id/status')
  async setStatus(@CurrentUser() me: AuthUser, @Param('id') id: string, @Body() dto: StatusDto) {
    await this.core.gate(me, 'delivery');
    const tenantId = me.tenantId!;
    const parcel = await this.core.find(this.core.parcels, tenantId, id, 'Parcel');
    const at = dto.at ? new Date(dto.at) : new Date();
    if (at.getTime() > Date.now() + 5 * 60_000) throw new BadRequestException('The time cannot be in the future');
    const saved = await this.core.setParcelStatus(tenantId, parcel._id, dto.status, {
      location: dto.location,
      at,
      source: 'manual',
      by: me.id,
    });
    return this.detail(tenantId, saved.toObject());
  }

  /** The prepared shipped message, to preview, copy or open in WhatsApp. */
  @Get('parcels/:id/message')
  async shippedMessage(@CurrentUser() me: AuthUser, @Param('id') id: string) {
    await this.core.gate(me, 'delivery');
    const parcel = await this.core.find(this.core.parcels, me.tenantId, id, 'Parcel');
    return this.message(me.tenantId!, parcel.toObject());
  }

  /** "Mark shipped message sent": the person confirms they sent it. */
  @Roles(...DELIVERY_EDIT)
  @Post('parcels/:id/message-sent')
  async messageSent(@CurrentUser() me: AuthUser, @Param('id') id: string) {
    await this.core.gate(me, 'delivery');
    const parcel = await this.core.find(this.core.parcels, me.tenantId, id, 'Parcel');
    parcel.trackingSentAt = new Date();
    await parcel.save();
    return this.detail(me.tenantId!, parcel.toObject());
  }

  /**
   * Reads the courier's tracking for this AWB. The courier adapter is not
   * built (no Shiprocket credentials), so this answers 501 and changes nothing.
   */
  @Roles(...DELIVERY_EDIT)
  @Post('parcels/:id/refresh-tracking')
  async refreshTracking(@CurrentUser() me: AuthUser, @Param('id') id: string) {
    await this.core.gate(me, 'delivery');
    const tenantId = me.tenantId!;
    const parcel = await this.core.find(this.core.parcels, tenantId, id, 'Parcel');
    if (parcel.courier !== 'shiprocket') throw new BadRequestException('Local parcels have no tracking');
    const events = await this.courier.fetchEvents(); // throws 501 until the adapter is written
    for (const e of events) {
      await this.core.setParcelStatus(tenantId, parcel._id, e.status, { location: e.location, at: e.at, source: 'check' });
    }
    return this.detail(tenantId, (await this.core.parcels.findOne({ _id: parcel._id, tenantId }).lean())!);
  }

  /** Undo a parcel logged by mistake: its pieces go back into printed stock. Not once it has a bill. */
  @Roles(...DELIVERY_EDIT)
  @Delete('parcels/:id')
  async remove(@CurrentUser() me: AuthUser, @Param('id') id: string) {
    await this.core.gate(me, 'delivery');
    const tenantId = me.tenantId!;
    const parcel = await this.core.find(this.core.parcels, tenantId, id, 'Parcel');
    // Bills are made the moment a parcel is delivered, so a parcel logged by mistake has one: cancel that bill first.
    if (await this.core.parcelBilled(tenantId, parcel)) {
      throw new BadRequestException('This parcel has a bill and cannot be removed. Cancel the bill first.');
    }
    const lineIds = await this.core.parcelLines.distinct('orderLineId', { tenantId, parcelId: parcel._id, orderLineId: { $ne: null } });
    const orderIds = lineIds.length ? await this.core.lines.distinct('orderId', { tenantId, _id: { $in: lineIds } }) : [];
    await this.core.parcelLines.deleteMany({ tenantId, parcelId: parcel._id });
    await this.core.events.deleteMany({ tenantId, parcelId: parcel._id });
    await parcel.deleteOne();
    await this.core.recalc(tenantId, orderIds as Oid[]);
    return { ok: true };
  }
}
