import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types, isValidObjectId } from 'mongoose';
import { Tenant } from '../schemas/index.js';
import { SettingsService } from '../settings/settings.js';
import { BusinessSettings } from '../settings/settings.schemas.js';
import { getPlanNeed } from './filament.plan-need.js';
import { USE_WINDOW_WEEKS, buyRule, countCheck, r2, r3 } from './filament.rules.js';
import { FilamentLine, type MoveType, StockMove, Supplier, SupplierBill } from './filament.schemas.js';

type TenantId = Types.ObjectId | string;
const DAY = 864e5;

/** Days and months are cut in Indian time: the product is sold to Indian farms and has no per-farm timezone yet. */
export const FARM_TZ = 'Asia/Kolkata';
const TZ_OFFSET_MS = 330 * 60_000;

/** "2026-11-27" -> the first instant of that day in farm time. */
export const dayStart = (day: string) => new Date(`${day}T00:00:00+05:30`);
/** First instant of the month `now` falls in, in farm time. */
export function monthStart(now: Date) {
  const local = new Date(now.getTime() + TZ_OFFSET_MS);
  return new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), 1) - TZ_OFFSET_MS);
}

export const lineName = (l: { material: string; brand: string; colour: string }) =>
  [l.brand, l.material, l.colour].filter(Boolean).join(' ');

export interface UsageInput {
  lineId: string;
  /** Positive kg; stored as a negative move. */
  kg: number;
  type: 'used' | 'waste';
  /** What caused it: printJob | harvest | manual. */
  refType: string;
  refId?: string;
  at?: Date;
  by?: string | null;
  note?: string;
}

export interface BoardRow {
  id: string;
  locationId: string;
  locationName: string;
  name: string;
  material: string;
  brand: string;
  colour: string;
  colourHex: string;
  spoolKg: number;
  safetyPct: number;
  active: boolean;
  hasOpening: boolean;
  kgOnHand: number;
  spools: number;
  pricePerKgLatest: number | null;
  lastCountAt: Date | null;
  lastCountDiffKg: number | null;
  countMismatch: boolean;
  countOverdue: boolean;
  avgWeeklyUseKg: number;
  daysLeft: number | null;
  planNeedKg: number;
  buyPointKg: number;
  buy: boolean;
  buyKg: number;
  buySpools: number;
  /** Who this line was last bought from (from confirmed bills). */
  supplierId: string | null;
}

/** Everything about filament that is worked out from records rather than typed. */
@Injectable()
export class FilamentService {
  constructor(
    @InjectModel(Tenant.name) private readonly tenants: Model<Tenant>,
    private readonly settingsService: SettingsService,
    @InjectModel(BusinessSettings.name) private readonly settingsModel: Model<BusinessSettings>,
    @InjectModel(FilamentLine.name) private readonly lines: Model<FilamentLine>,
    @InjectModel(StockMove.name) private readonly moves: Model<StockMove>,
    @InjectModel(Supplier.name) private readonly suppliers: Model<Supplier>,
    @InjectModel(SupplierBill.name) private readonly bills: Model<SupplierBill>,
  ) {}

  /** Aggregations do not cast, so the tenant id must be a real ObjectId. */
  oid(id: TenantId): Types.ObjectId {
    return typeof id === 'string' ? new Types.ObjectId(id) : id;
  }

  async moduleOn(tenantId: TenantId | null): Promise<boolean> {
    return !!tenantId && !!(await this.tenants.exists({ _id: tenantId, modules: 'filament' }));
  }

  /** The farm's locations, default first. A farm with none gets its default one ("Main") here. */
  async locations(tenantId: TenantId) {
    // SettingsService owns the lazy "Main" (race-safe); here every location, default first, then oldest first.
    const list = (await this.settingsService.locationsFor(this.oid(tenantId))).sort(
      (a, b) => Number(b.isDefault) - Number(a.isDefault) || new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime(),
    );
    return list.map((l) => ({ id: String(l._id), name: l.name, city: l.city, isDefault: l.isDefault, active: l.active }));
  }

  /** Farm-wide filament defaults, falling back to the spec's 20% and 14 days. */
  async settings(tenantId: TenantId) {
    const s = await this.settingsModel
      .findOne({ tenantId: this.oid(tenantId) })
      .select('filamentSafetyPct filamentCountDays')
      .lean();
    return { safetyPct: s?.filamentSafetyPct ?? 20, countDays: s?.filamentCountDays ?? 14 };
  }

  /** Kg on hand = Σ stock moves for the line. */
  async kgOnHand(tenantId: TenantId, lineId: Types.ObjectId): Promise<number> {
    const [row] = await this.moves.aggregate<{ kg: number }>([
      { $match: { tenantId: this.oid(tenantId), lineId } },
      { $group: { _id: null, kg: { $sum: '$kg' } } },
    ]);
    return r3(row?.kg ?? 0);
  }

  async ownLine(tenantId: TenantId, id: string) {
    const line = isValidObjectId(id) ? await this.lines.findOne({ _id: id, tenantId: this.oid(tenantId) }) : null;
    if (!line) throw new NotFoundException('Filament line not found');
    return line;
  }

  /**
   * Logs filament used by a finished job, or wasted by a failed job or bad
   * pieces at harvest. The Printing / harvest sprint calls this; the Filament
   * screen also calls it for a hand-typed entry (refType "manual").
   */
  async recordUsage(tenantId: TenantId, input: UsageInput) {
    if (!(input.kg > 0)) throw new BadRequestException('kg must be more than 0');
    const line = await this.ownLine(tenantId, input.lineId);
    const move = await this.moves.create({
      tenantId: line.tenantId,
      lineId: line._id,
      type: input.type,
      kg: -r3(input.kg),
      at: input.at ?? new Date(),
      by: input.by && isValidObjectId(input.by) ? new Types.ObjectId(input.by) : null,
      refType: input.refType,
      refId: input.refId ?? '',
      note: input.note ?? '',
    });
    return { id: String(move._id), kg: move.kg, kgOnHand: await this.kgOnHand(tenantId, line._id) };
  }

  /** Any other ledger entry (opening, purchase, count adjust). kg is signed. */
  async addMove(
    tenantId: TenantId,
    lineId: Types.ObjectId,
    m: { type: MoveType; kg: number; by?: string | null; refType: string; refId?: string; at?: Date; expectedKg?: number; note?: string },
  ) {
    return this.moves.create({
      tenantId: this.oid(tenantId),
      lineId,
      type: m.type,
      kg: r3(m.kg),
      at: m.at ?? new Date(),
      by: m.by && isValidObjectId(m.by) ? new Types.ObjectId(m.by) : null,
      refType: m.refType,
      refId: m.refId ?? '',
      note: m.note ?? '',
      expectedKg: m.expectedKg ?? null,
    });
  }

  /**
   * One row per filament line with every computed figure: kg on hand, latest
   * price, last count, average weekly use (last 4 weeks of used + waste),
   * days left and the buy rule.
   */
  async board(tenantId: TenantId, now = new Date()): Promise<BoardRow[]> {
    const t = this.oid(tenantId);
    const since = new Date(now.getTime() - USE_WINDOW_WEEKS * 7 * DAY);
    const [lines, locations, settings, planNeed, sums, counts, prices] = await Promise.all([
      this.lines.find({ tenantId: t }).sort({ material: 1, brand: 1, colour: 1 }).lean(),
      this.locations(t),
      this.settings(t),
      getPlanNeed(t),
      this.moves.aggregate<{ _id: Types.ObjectId; kg: number; recentUse: number; firstAt: Date; opening: number }>([
        { $match: { tenantId: t } },
        {
          $group: {
            _id: '$lineId',
            kg: { $sum: '$kg' },
            recentUse: {
              $sum: {
                $cond: [
                  { $and: [{ $in: ['$type', ['used', 'waste']] }, { $gte: ['$at', since] }, { $lte: ['$at', now] }] },
                  { $multiply: ['$kg', -1] },
                  0,
                ],
              },
            },
            firstAt: { $min: '$at' },
            opening: { $max: { $cond: [{ $eq: ['$type', 'opening'] }, 1, 0] } },
          },
        },
      ]),
      this.moves.aggregate<{ _id: Types.ObjectId; at: Date; kg: number; expectedKg: number | null }>([
        { $match: { tenantId: t, type: 'count_adjust' } },
        { $sort: { at: -1, _id: -1 } },
        { $group: { _id: '$lineId', at: { $first: '$at' }, kg: { $first: '$kg' }, expectedKg: { $first: '$expectedKg' } } },
      ]),
      this.bills.aggregate<{ _id: Types.ObjectId; pricePerKg: number; supplierId: Types.ObjectId }>([
        { $match: { tenantId: t, status: 'confirmed' } },
        { $unwind: '$lines' },
        { $sort: { date: -1, confirmedAt: -1 } },
        { $group: { _id: '$lines.lineId', pricePerKg: { $first: '$lines.pricePerKg' }, supplierId: { $first: '$supplierId' } } },
      ]),
    ]);

    const locName = new Map(locations.map((l) => [l.id, l.name]));
    const sumBy = new Map(sums.map((s) => [String(s._id), s]));
    const countBy = new Map(counts.map((c) => [String(c._id), c]));
    const priceBy = new Map(prices.map((p) => [String(p._id), p]));

    return lines.map((l) => {
      const id = String(l._id);
      const sum = sumBy.get(id);
      const count = countBy.get(id);
      const price = priceBy.get(id);
      const kgOnHand = r3(sum?.kg ?? 0);
      const avgWeeklyUseKg = r3((sum?.recentUse ?? 0) / USE_WINDOW_WEEKS);
      const planNeedKg = r3(planNeed.get(id) ?? 0);
      const rule = buyRule({ kgOnHand, planNeedKg, avgWeeklyUseKg, safetyPct: l.safetyPct, spoolKg: l.spoolKg });
      const lastCountAt = count?.at ?? null;
      // a line is due a count once it has held stock for the count period with no count since
      const countedFrom = lastCountAt ?? sum?.firstAt ?? null;
      const expected = count ? (count.expectedKg ?? 0) : 0;
      return {
        id,
        locationId: String(l.locationId),
        locationName: locName.get(String(l.locationId)) ?? '',
        name: lineName(l),
        material: l.material,
        brand: l.brand,
        colour: l.colour,
        colourHex: l.colourHex,
        spoolKg: l.spoolKg,
        safetyPct: l.safetyPct,
        active: l.active,
        hasOpening: !!sum?.opening,
        kgOnHand,
        pricePerKgLatest: price?.pricePerKg ?? null,
        lastCountAt,
        lastCountDiffKg: count ? r3(count.kg) : null,
        countMismatch: count ? countCheck(expected, expected + count.kg).mismatch : false,
        countOverdue: l.active && !!countedFrom && now.getTime() - countedFrom.getTime() > settings.countDays * DAY,
        avgWeeklyUseKg,
        planNeedKg,
        ...rule,
        // an archived line is never on the buy list
        buy: l.active && rule.buy,
        buyKg: l.active ? rule.buyKg : 0,
        buySpools: l.active ? rule.buySpools : 0,
        supplierId: price ? String(price.supplierId) : null,
      };
    });
  }

  /** Buy list per location, split by the supplier each line was last bought from, with a ready-to-copy message. */
  async buyList(tenantId: TenantId, now = new Date()) {
    const t = this.oid(tenantId);
    const [rows, locations, suppliers, tenant] = await Promise.all([
      this.board(t, now),
      this.locations(t),
      this.suppliers.find({ tenantId: t }).lean(),
      this.tenants.findById(t).select('name').lean(),
    ]);
    const supplierBy = new Map(suppliers.map((s) => [String(s._id), s]));
    const toBuy = rows.filter((r) => r.buy);
    return locations
      .map((loc) => {
        const here = toBuy.filter((r) => r.locationId === loc.id);
        const supplierIds = [...new Set(here.map((r) => r.supplierId))];
        return {
          locationId: loc.id,
          locationName: loc.name,
          totalKg: r3(here.reduce((s, r) => s + r.buyKg, 0)),
          groups: supplierIds.map((sid) => {
            const supplier = sid ? supplierBy.get(sid) : undefined;
            const lines = here.filter((r) => r.supplierId === sid);
            const totalKg = r3(lines.reduce((s, r) => s + r.buyKg, 0));
            const estimatedCost = Math.round(lines.reduce((s, r) => s + r.buyKg * (r.pricePerKgLatest ?? 0), 0));
            const where = [loc.name, loc.city].filter(Boolean).join(', ');
            const message = [
              `Hi${supplier ? ` ${supplier.name}` : ''}, please send this filament to ${tenant?.name ?? 'us'} (${where}):`,
              ...lines.map((r) => `- ${r.name}: ${r.buyKg} kg (${r.buySpools} × ${r.spoolKg} kg spool${r.buySpools === 1 ? '' : 's'})`),
              `Total: ${totalKg} kg`,
              'Please confirm the price and the delivery date. Thank you.',
            ].join('\n');
            return {
              supplierId: sid,
              supplierName: supplier?.name ?? null,
              supplierContact: supplier?.contact ?? '',
              leadTimeDays: supplier?.leadTimeDays ?? null,
              totalKg,
              estimatedCost,
              lines: lines.map((r) => ({
                lineId: r.id, name: r.name, colourHex: r.colourHex, spoolKg: r.spoolKg, kgOnHand: r.kgOnHand,
                daysLeft: r.daysLeft, buyPointKg: r.buyPointKg, buyKg: r.buyKg, buySpools: r.buySpools,
                pricePerKgLatest: r.pricePerKgLatest,
              })),
              message,
            };
          }),
        };
      })
      .filter((l) => l.groups.length);
  }

  /** Kg used and wasted between two instants, and what confirmed bills in that time cost. */
  async usageTotals(tenantId: TenantId, from: Date, to: Date) {
    const t = this.oid(tenantId);
    const [byType, [spend]] = await Promise.all([
      this.moves.aggregate<{ _id: string; kg: number }>([
        { $match: { tenantId: t, type: { $in: ['used', 'waste'] }, at: { $gte: from, $lt: to } } },
        { $group: { _id: '$type', kg: { $sum: { $multiply: ['$kg', -1] } } } },
      ]),
      this.bills.aggregate<{ total: number }>([
        { $match: { tenantId: t, status: 'confirmed', date: { $gte: from, $lt: to } } },
        { $group: { _id: null, total: { $sum: '$total' } } },
      ]),
    ]);
    const usedKg = r3(byType.find((b) => b._id === 'used')?.kg ?? 0);
    const wasteKg = r3(byType.find((b) => b._id === 'waste')?.kg ?? 0);
    return { usedKg, wasteKg, wastePct: wastePct(usedKg, wasteKg), spend: r2(spend?.total ?? 0) };
  }

  /** Usage report: by line, by location, by day, plus spend and the ₹ per kg trend from confirmed bills. */
  async usage(tenantId: TenantId, from: Date, to: Date) {
    const t = this.oid(tenantId);
    const [lines, locations, perLine, perDay, totals, billLines] = await Promise.all([
      this.lines.find({ tenantId: t }).lean(),
      this.locations(t),
      this.moves.aggregate<{ _id: { lineId: Types.ObjectId; type: string }; kg: number }>([
        { $match: { tenantId: t, type: { $in: ['used', 'waste'] }, at: { $gte: from, $lt: to } } },
        { $group: { _id: { lineId: '$lineId', type: '$type' }, kg: { $sum: { $multiply: ['$kg', -1] } } } },
      ]),
      this.moves.aggregate<{ _id: { day: string; type: string }; kg: number }>([
        { $match: { tenantId: t, type: { $in: ['used', 'waste'] }, at: { $gte: from, $lt: to } } },
        {
          $group: {
            _id: { day: { $dateToString: { format: '%Y-%m-%d', date: '$at', timezone: FARM_TZ } }, type: '$type' },
            kg: { $sum: { $multiply: ['$kg', -1] } },
          },
        },
      ]),
      this.usageTotals(t, from, to),
      this.bills.aggregate<{ lineId: Types.ObjectId; date: Date; kg: number; pricePerKg: number; invoiceNo: string }>([
        { $match: { tenantId: t, status: 'confirmed' } },
        { $unwind: '$lines' },
        { $sort: { date: 1, confirmedAt: 1 } },
        { $project: { _id: 0, lineId: '$lines.lineId', date: 1, kg: '$lines.kg', pricePerKg: '$lines.pricePerKg', invoiceNo: 1 } },
      ]),
    ]);

    const locName = new Map(locations.map((l) => [l.id, l.name]));
    const kgOf = (lineId: string, type: string) =>
      r3(perLine.find((p) => String(p._id.lineId) === lineId && p._id.type === type)?.kg ?? 0);
    const inRange = (d: Date) => d >= from && d < to;

    const rows = lines
      .map((l) => {
        const id = String(l._id);
        const usedKg = kgOf(id, 'used');
        const wasteKg = kgOf(id, 'waste');
        const bought = billLines.filter((b) => String(b.lineId) === id);
        const boughtInRange = bought.filter((b) => inRange(b.date));
        return {
          lineId: id,
          name: lineName(l),
          colourHex: l.colourHex,
          locationId: String(l.locationId),
          locationName: locName.get(String(l.locationId)) ?? '',
          usedKg,
          wasteKg,
          wastePct: wastePct(usedKg, wasteKg),
          boughtKg: r3(boughtInRange.reduce((s, b) => s + b.kg, 0)),
          /** Line value before GST. */
          spend: r2(boughtInRange.reduce((s, b) => s + b.kg * b.pricePerKg, 0)),
          /** ₹ per kg over time, oldest first (the last 12 purchases). */
          priceTrend: bought.slice(-12).map((b) => ({ date: b.date, pricePerKg: b.pricePerKg, invoiceNo: b.invoiceNo })),
        };
      })
      .filter((r) => r.usedKg || r.wasteKg || r.boughtKg || r.priceTrend.length);

    const byLocation = locations
      .map((loc) => {
        const mine = rows.filter((r) => r.locationId === loc.id);
        const usedKg = r3(mine.reduce((s, r) => s + r.usedKg, 0));
        const wasteKg = r3(mine.reduce((s, r) => s + r.wasteKg, 0));
        return { locationId: loc.id, locationName: loc.name, usedKg, wasteKg, wastePct: wastePct(usedKg, wasteKg) };
      })
      .filter((l) => l.usedKg || l.wasteKg);

    // every day in the range, so the chart has no gaps
    const days: { day: string; usedKg: number; wasteKg: number }[] = [];
    const fmt = new Intl.DateTimeFormat('en-CA', { timeZone: FARM_TZ, year: 'numeric', month: '2-digit', day: '2-digit' });
    for (let d = from.getTime(); d < to.getTime() && days.length < 370; d += DAY) {
      const day = fmt.format(new Date(d));
      const of = (type: string) => r3(perDay.find((p) => p._id.day === day && p._id.type === type)?.kg ?? 0);
      days.push({ day, usedKg: of('used'), wasteKg: of('waste') });
    }

    return { from, to, totals, rows, byLocation, days };
  }
}

/** Waste as a share of everything that left the spool. */
export function wastePct(usedKg: number, wasteKg: number) {
  const all = usedKg + wasteKg;
  return all > 0 ? Math.round((wasteKg / all) * 1000) / 10 : 0;
}
