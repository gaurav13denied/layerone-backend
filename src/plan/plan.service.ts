import { BadRequestException, Injectable, NotFoundException, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types, isValidObjectId } from 'mongoose';
import { Item } from '../crm/crm.schemas.js';
import { FilamentLine } from '../filament/filament.schemas.js';
import { type Lean, OrdersCore, addDays, dayDiff, dayOf, displayRef, itemLabel, parseYmd, weekStart as mondayOf, ymd } from '../orders/orders.core.js';
import { ACTIVE_STATUSES } from '../orders/orders.schemas.js';
import { Printer } from '../printers/printers.schemas.js';
import type { Location } from '../settings/settings.schemas.js';
import {
  CARRY_FLAG_WEEKS,
  type GenDemand,
  type GenInput,
  type GenLocation,
  type GenPrinter,
  type GenProfile,
  type GenRow,
  LONG_RUN_HOURS,
  cannotPrint,
  earliestDelivery,
  generatePlan,
  itemKey,
  profileFor,
  weeklyCapacityHours,
} from './plan.generator.js';
import { type FilamentNeed, type PlanNextJob, getRestockSource, registerPlanHooks } from './plan.hooks.js';
import { ItemProfile, PlanRow, PlanWeek, PrintJob } from './plan.schemas.js';

type Oid = Types.ObjectId;
const same = (a: string | undefined | null, b: string | undefined | null) => (a ?? '').trim().toLowerCase() === (b ?? '').trim().toLowerCase();
const r1 = (n: number) => Math.round(n * 10) / 10;
const r2 = (n: number) => Math.round(n * 100) / 100;
export const filamentLabel = (f: { material?: string; brand?: string; colour?: string } | null | undefined) =>
  [f?.material, f?.brand, f?.colour].filter(Boolean).join(' ');

/** Where a printer is: its `location` text matched to a Location by name, else the default (first) one. */
export function locationOfPrinter<T extends { name: string }>(printer: { location?: string }, locations: T[]): T | null {
  return locations.find((l) => same(l.name, printer.location)) ?? locations[0] ?? null;
}

/** planned / part_done / done from printed pieces; `carried` and a fresh `failed` are kept until pieces come in. */
export function rowStatus(row: { pieces: number; printedPieces: number; status: string }): string {
  if (row.printedPieces >= row.pieces && row.pieces > 0) return 'done';
  if (row.printedPieces > 0) return row.status === 'carried' ? 'carried' : 'part_done';
  return row.status === 'carried' || row.status === 'failed' ? row.status : 'planned';
}
const unfinished = (r: { status: string; pieces: number; printedPieces: number }) => r.status !== 'done' && r.printedPieces < r.pieces;

/** Grams of each filament in one piece: the extra colours, and the rest on the main line. */
export function gramsByFilament(p: {
  gramsPerPiece?: number;
  filamentLine?: { material?: string; brand?: string; colour?: string } | null;
  multiColour?: { material: string; brand: string; colour: string; grams: number }[];
}): { material: string; brand: string; colour: string; grams: number }[] {
  const extra = (p.multiColour ?? []).filter((m) => m.colour && m.grams > 0);
  const main = Math.max(0, (p.gramsPerPiece ?? 0) - extra.reduce((s, m) => s + m.grams, 0));
  const out = extra.map((m) => ({ material: m.material || p.filamentLine?.material || '', brand: m.brand || '', colour: m.colour, grams: m.grams }));
  if (p.filamentLine?.colour && main > 0) {
    out.unshift({ material: p.filamentLine.material ?? '', brand: p.filamentLine.brand ?? '', colour: p.filamentLine.colour, grams: main });
  }
  return out;
}

export interface RowChange {
  printerId?: string;
  locked?: boolean;
  plates?: number;
}

/**
 * The weekly plan: item print profiles feed the generator, plans are drafted,
 * adjusted and published, and other areas read the plan through plan.hooks.
 */
@Injectable()
export class PlanService implements OnModuleInit, OnModuleDestroy {
  constructor(
    readonly core: OrdersCore,
    @InjectModel(Printer.name) readonly printers: Model<Printer>,
    @InjectModel(Item.name) readonly items: Model<Item>,
    @InjectModel(FilamentLine.name) readonly filamentLines: Model<FilamentLine>,
    @InjectModel(ItemProfile.name) readonly profiles: Model<ItemProfile>,
    @InjectModel(PrintJob.name) readonly jobs: Model<PrintJob>,
    @InjectModel(PlanWeek.name) readonly weeks: Model<PlanWeek>,
    @InjectModel(PlanRow.name) readonly rows: Model<PlanRow>,
  ) {}

  private readonly hooks = {
    filamentNeed: (t: { toString(): string }) => this.filamentNeed(this.oid(t)),
    filamentNeedByLine: (t: { toString(): string }) => this.filamentNeedByLine(this.oid(t)),
    nextJobs: (t: { toString(): string }, ids: string[]) => this.nextJobs(this.oid(t), ids),
  };
  onModuleInit() {
    registerPlanHooks(this.hooks);
    this.core.setPlannedProvider((tenantId, orderId) => this.orderIsPlanned(tenantId, orderId));
  }
  onModuleDestroy() {
    registerPlanHooks(null);
    this.core.setPlannedProvider(null);
  }

  /** True while a published plan for this week or a later one has work allocated to the order. */
  async orderIsPlanned(tenantId: Oid, orderId: Oid, now = new Date()) {
    const weeks = await this.weeks.find({ tenantId, status: 'published', weekStart: { $gte: this.currentWeek(now) } }).select('_id').lean();
    if (!weeks.length) return false;
    return !!(await this.rows.exists({ tenantId, weekId: { $in: weeks.map((w) => w._id) }, 'allocations.orderId': orderId }));
  }

  /** Orders with work allocated on these plans. */
  private async ordersOnPlans(tenantId: Oid, weekIds: Oid[]): Promise<Oid[]> {
    if (!weekIds.length) return [];
    const ids = await this.rows.distinct('allocations.orderId', { tenantId, weekId: { $in: weekIds } });
    return (ids as (Oid | null)[]).filter((id): id is Oid => !!id);
  }

  oid(id: { toString(): string }) {
    return new Types.ObjectId(String(id));
  }
  currentWeek(now = new Date()) {
    return mondayOf(dayOf(now));
  }

  /* ================= item print profiles ================= */

  async genProfiles(tenantId: Oid): Promise<GenProfile[]> {
    const list = await this.profiles.find({ tenantId }).lean();
    return list.map((p) => ({
      itemId: String(p.itemId),
      variant: p.variant,
      piecesPerPlate: p.piecesPerPlate,
      minutesPerPlate: p.minutesPerPlate,
      gramsPerPiece: p.gramsPerPiece,
      material: p.filamentLine?.material ?? '',
      brand: p.filamentLine?.brand ?? '',
      colour: p.filamentLine?.colour ?? '',
      multiColour: p.multiColour ?? [],
      needsAMS: p.needsAMS,
      allowedModels: p.allowedModels,
    }));
  }

  profileView(p: Lean<ItemProfile>) {
    return {
      id: String(p._id),
      itemId: String(p.itemId),
      variant: p.variant,
      piecesPerPlate: p.piecesPerPlate,
      minutesPerPlate: p.minutesPerPlate,
      minutesPerPlateStart: p.minutesPerPlateStart,
      minutesSamples: p.minutesSamples,
      gramsPerPiece: p.gramsPerPiece,
      filamentLine: { material: p.filamentLine?.material ?? '', brand: p.filamentLine?.brand ?? '', colour: p.filamentLine?.colour ?? '' },
      multiColour: (p.multiColour ?? []).map((m) => ({ material: m.material, brand: m.brand, colour: m.colour, grams: m.grams })),
      needsAMS: p.needsAMS,
      allowedModels: p.allowedModels,
    };
  }

  /** One line per catalog item and variant, with its profile or none. */
  async profileList(tenantId: Oid) {
    const [items, profiles, printers, lines] = await Promise.all([
      this.items.find({ tenantId, active: true }).sort({ name: 1 }).lean(),
      this.profiles.find({ tenantId }).lean(),
      this.printers.find({ tenantId }).select('model').lean(),
      this.filamentLines.find({ tenantId, active: true }).select('material brand colour').lean(),
    ]);
    const rows = items.flatMap((item) =>
      (item.variants.length ? item.variants : ['']).map((variant) => {
        const exact = profiles.find((p) => String(p.itemId) === String(item._id) && same(p.variant, variant));
        const shared = exact ? null : profiles.find((p) => String(p.itemId) === String(item._id) && !p.variant);
        return {
          itemId: String(item._id),
          item: item.name,
          variant,
          profile: exact ? this.profileView(exact) : null,
          /** The item's profile without a variant is used until this variant gets its own. */
          inherited: shared ? this.profileView(shared) : null,
        };
      }),
    );
    const seen = new Set<string>();
    const filamentLines = lines
      .map((l) => ({ material: l.material, brand: l.brand, colour: l.colour }))
      .filter((l) => {
        const k = filamentLabel(l).toLowerCase();
        return seen.has(k) ? false : (seen.add(k), true);
      });
    return {
      rows,
      missing: rows.filter((r) => !r.profile && !r.inherited).length,
      models: [...new Set(printers.map((p) => p.model).filter(Boolean))].sort(),
      filamentLines,
    };
  }

  async saveProfile(
    tenantId: Oid,
    dto: {
      itemId: string;
      variant?: string;
      piecesPerPlate: number;
      minutesPerPlate: number;
      gramsPerPiece?: number;
      filamentLine?: { material?: string; brand?: string; colour?: string };
      multiColour?: { material?: string; brand?: string; colour: string; grams: number }[];
      needsAMS?: boolean;
      allowedModels?: string[];
    },
  ) {
    const item = await this.core.find(this.items, tenantId, dto.itemId, 'Item');
    const wanted = (dto.variant ?? '').trim();
    const variant = wanted ? item.variants.find((v) => same(v, wanted)) : '';
    if (variant === undefined) throw new BadRequestException(`"${wanted}" is not a variant of ${item.name}`);
    const extra = (dto.multiColour ?? []).reduce((s, m) => s + m.grams, 0);
    if (extra > (dto.gramsPerPiece ?? 0) + 1e-9) throw new BadRequestException('The extra colours add up to more than the grams per piece');
    const existing = await this.profiles.findOne({ tenantId, itemId: item._id, variant });
    const doc = existing ?? new this.profiles({ tenantId, itemId: item._id, variant });
    // A typed print time restarts the average from that value.
    if (!existing || existing.minutesPerPlate !== dto.minutesPerPlate) {
      doc.minutesPerPlateStart = dto.minutesPerPlate;
      doc.minutesSamples = 0;
    }
    doc.minutesPerPlate = dto.minutesPerPlate;
    doc.piecesPerPlate = dto.piecesPerPlate;
    doc.gramsPerPiece = dto.gramsPerPiece ?? 0;
    doc.filamentLine = {
      material: dto.filamentLine?.material?.trim() ?? '',
      brand: dto.filamentLine?.brand?.trim() ?? '',
      colour: dto.filamentLine?.colour?.trim() ?? '',
    };
    doc.multiColour = (dto.multiColour ?? []).map((m) => ({ material: m.material?.trim() ?? '', brand: m.brand?.trim() ?? '', colour: m.colour.trim(), grams: m.grams }));
    doc.needsAMS = dto.needsAMS ?? false;
    doc.allowedModels = [...new Set((dto.allowedModels ?? []).map((m) => m.trim()).filter(Boolean))];
    await doc.save();
    return this.profileView(doc.toObject() as Lean<ItemProfile>);
  }

  /**
   * Folds one real finished job into the item's learned print time. The
   * person's first value counts as one sample, so one odd job cannot swing it.
   */
  async learnMinutes(tenantId: Oid, itemId: Oid, variant: string, minutes: number) {
    if (!(minutes >= 1)) return false;
    const list = await this.profiles.find({ tenantId, itemId });
    const p = list.find((x) => same(x.variant, variant)) ?? list.find((x) => !x.variant);
    if (!p) return false;
    const n = p.minutesSamples;
    p.minutesPerPlate = Math.max(1, Math.round((p.minutesPerPlate * (n + 1) + minutes) / (n + 2)));
    p.minutesSamples = n + 1;
    await p.save();
    return true;
  }

  /* ================= inputs for the generator ================= */

  async genLocations(tenantId: Oid): Promise<{ list: Lean<Location>[]; gen: GenLocation[] }> {
    const list = await this.core.locations(tenantId);
    return { list, gen: list.map((l) => ({ id: String(l._id), name: l.name, deliveryDays: l.deliveryDays, packingBufferDays: l.packingBufferDays })) };
  }

  /** Active printers with their location and real weekly capacity. */
  async genPrinters(tenantId: Oid, week: Date, locations: Lean<Location>[]) {
    const [printers, jobs] = await Promise.all([
      this.printers.find({ tenantId, active: true }).sort({ name: 1 }).lean(),
      this.jobs
        .find({ tenantId, result: { $ne: 'printing' }, startedAt: { $gte: addDays(week, -56), $lt: week } })
        .select('printerId startedAt minutes')
        .lean(),
    ]);
    const learned: Record<string, boolean> = {};
    const gen: GenPrinter[] = printers.map((p) => {
      const cap = weeklyCapacityHours(jobs.filter((j) => String(j.printerId) === String(p._id)), week);
      learned[String(p._id)] = cap.learned;
      return {
        id: String(p._id),
        name: p.name,
        model: p.model,
        hasAMS: p.hasAMS,
        locationId: String(locationOfPrinter(p, locations)?._id ?? ''),
        hoursPerWeek: cap.hours,
      };
    });
    return { printers, gen, learned };
  }

  /** Pieces left per open order line (ordered − printed) with due dates, oldest due first. */
  async orderDemand(tenantId: Oid, now = new Date()): Promise<GenDemand[]> {
    const orders = await this.core.orders.find({ tenantId, status: { $in: ACTIVE_STATUSES } }).sort({ dueDate: 1, number: 1 }).lean();
    if (!orders.length) return [];
    const [{ lines, numbers }, names] = await Promise.all([this.core.orderNumbers(tenantId, orders.map((o) => o._id)), this.core.names(tenantId)]);
    const orderById = new Map(orders.map((o) => [String(o._id), o]));
    const today = dayOf(now);
    const out: GenDemand[] = [];
    for (const l of lines) {
      const n = numbers.get(String(l._id))!;
      const left = n.ordered - n.printed;
      const o = orderById.get(String(l.orderId));
      if (left <= 0 || !o) continue;
      out.push({
        kind: 'order',
        id: String(l._id),
        orderId: String(o._id),
        orderRef: displayRef(o),
        client: names.client.get(String(o.clientId)) ?? '',
        itemId: String(l.itemId),
        variant: l.variant,
        itemName: itemLabel(names.item.get(String(l.itemId)) ?? 'Item', l.variant),
        pieces: left,
        dueDate: o.dueDate,
        // an order already past its due date jumps the queue
        urgent: o.dueDate.getTime() < today.getTime(),
      });
    }
    return out.sort((a, b) => a.dueDate!.getTime() - b.dueDate!.getTime());
  }

  private toGenRow(r: Lean<PlanRow>): GenRow {
    return {
      printerId: String(r.printerId),
      locationId: r.locationId ? String(r.locationId) : null,
      itemId: String(r.itemId),
      variant: r.variant,
      plates: r.plates,
      pieces: r.pieces,
      estHours: r.estHours,
      allocations: r.allocations.map((a) => ({
        kind: a.kind as 'order' | 'shelf',
        orderLineId: a.orderLineId ? String(a.orderLineId) : null,
        orderId: a.orderId ? String(a.orderId) : null,
        restockId: a.restockId,
        qty: a.qty,
        printed: a.printed,
        dueDate: a.dueDate,
        late: a.late,
      })),
      locked: r.locked,
      carriedCount: r.carriedCount,
      eveningStart: r.eveningStart,
      printedPieces: r.printedPieces,
      seq: r.seq,
      piecesPerPlate: r.piecesPerPlate,
      minutesPerPlate: r.minutesPerPlate,
      gramsPerPiece: r.gramsPerPiece,
      filamentLine: { material: r.filamentLine?.material ?? '', brand: r.filamentLine?.brand ?? '', colour: r.filamentLine?.colour ?? '' },
      multiColour: r.multiColour ?? [],
      days: r.days?.length === 7 ? [...r.days] : [0, 0, 0, 0, 0, 0, 0],
      why: r.why ?? [],
    };
  }

  /** The plan a person is looking at for a week: the draft if there is one, else the published plan. */
  async plansOf(tenantId: Oid, week: Date) {
    const list = await this.weeks.find({ tenantId, weekStart: week, status: { $in: ['draft', 'published'] } }).sort({ generatedAt: -1 }).lean();
    const draft = list.find((w) => w.status === 'draft') ?? null;
    const published = list.find((w) => w.status === 'published') ?? null;
    return { draft, published, showing: draft ?? published };
  }
  publishedWeek(tenantId: Oid, week: Date) {
    return this.weeks.findOne({ tenantId, weekStart: week, status: 'published' }).lean();
  }

  async buildInput(tenantId: Oid, week: Date, now = new Date()) {
    const { list: locations, gen: genLocations } = await this.genLocations(tenantId);
    const [{ printers, gen: genPrinters, learned }, profiles, orderDemand, restocks, plans, prevWeek, items] = await Promise.all([
      this.genPrinters(tenantId, week, locations),
      this.genProfiles(tenantId),
      this.orderDemand(tenantId, now),
      getRestockSource().openRestockRequests(tenantId),
      this.plansOf(tenantId, week),
      this.publishedWeek(tenantId, addDays(week, -7)),
      this.items.find({ tenantId }).select('name').lean(),
    ]);
    const itemName = new Map(items.map((i) => [String(i._id), i.name]));
    const [basisRows, publishedRows, prevRows] = await Promise.all([
      plans.showing ? this.rows.find({ tenantId, weekId: plans.showing._id }).lean() : [],
      plans.published ? this.rows.find({ tenantId, weekId: plans.published._id }).lean() : [],
      prevWeek ? this.rows.find({ tenantId, weekId: prevWeek._id }).lean() : [],
    ]);
    /* Carry over: what last week planned and did not print moves on with one more week on its count;
     * a re-plan inside the same week keeps the count the work already has. */
    const carried: Record<string, number> = {};
    for (const r of prevRows) {
      if (unfinished(r)) carried[itemKey(String(r.itemId), r.variant)] = Math.max(carried[itemKey(String(r.itemId), r.variant)] ?? 0, r.carriedCount + 1);
    }
    for (const r of publishedRows) {
      const k = itemKey(String(r.itemId), r.variant);
      if (unfinished(r) && r.carriedCount > 0) carried[k] = Math.max(carried[k] ?? 0, r.carriedCount);
    }
    const shelf: GenDemand[] = restocks
      .filter((r) => r.pieces > 0)
      .map((r) => ({
        kind: 'shelf',
        id: r.id,
        itemId: r.itemId,
        variant: r.variant,
        itemName: itemLabel(itemName.get(r.itemId) ?? 'Item', r.variant),
        pieces: r.pieces,
        dueDate: null,
        locationId: r.locationId,
      }));
    // a locked row for work that is gone (order cancelled, all printed) is still kept: a person locked it
    const locked = basisRows.filter((r) => r.locked).map((r) => this.toGenRow(r));
    // ...but not one on a deleted or out-of-service printer: the generator plans that work again and says why
    const active = new Set(genPrinters.map((p) => p.id));
    const goneIds = [...new Set(locked.map((r) => r.printerId).filter((id) => !active.has(id)))];
    const gone = goneIds.length
      ? await this.printers.find({ tenantId, _id: { $in: goneIds.map((id) => this.oid(id)) } }).select('name removedAt').lean()
      : [];
    const input: GenInput = {
      weekStart: week,
      today: dayOf(now),
      locations: genLocations,
      printers: genPrinters,
      profiles,
      demand: [...orderDemand, ...shelf],
      locked,
      unavailable: Object.fromEntries(gone.map((p) => [String(p._id), `${p.name}, which ${p.removedAt ? 'has been deleted' : 'is out of service'}`])),
      carried,
    };
    return { input, locations, printers, learned, plans };
  }

  /* ================= generate, adjust, publish ================= */

  private parseWeek(week: string | undefined, now: Date) {
    const current = this.currentWeek(now);
    if (!week) return current;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(week) || Number.isNaN(parseYmd(week).getTime())) throw new BadRequestException('Week must be a date like 2026-11-02');
    const d = parseYmd(week);
    if (d.getUTCDay() !== 1) throw new BadRequestException('Weeks start on Monday');
    return d;
  }

  /** Makes a draft plan for the week. A draft already there is replaced; its locked rows are kept. */
  async generate(tenantId: Oid, userId: string | null, week?: string, now = new Date()) {
    const weekStart = this.parseWeek(week, now);
    if (weekStart.getTime() < this.currentWeek(now).getTime()) throw new BadRequestException('A past week cannot be planned again');
    if (dayDiff(weekStart, this.currentWeek(now)) > 28) throw new BadRequestException('Plan at most four weeks ahead');
    const { input, plans } = await this.buildInput(tenantId, weekStart, now);
    const result = generatePlan(input);
    const doc = await this.weeks.create({
      tenantId,
      weekStart,
      status: 'draft',
      generatedAt: now,
      generatedBy: userId && isValidObjectId(userId) ? this.oid(userId) : null,
      capacityUsedPct: result.capacityUsedPct,
      notFit: result.notFit as never,
      atRisk: result.atRisk as never,
      capacity: result.capacity,
    });
    if (result.rows.length) {
      await this.rows.insertMany(
        result.rows.map((r) => ({
          ...r,
          tenantId,
          weekId: doc._id,
          status: rowStatus({ pieces: r.pieces, printedPieces: r.printedPieces, status: 'planned' }),
        })),
      );
    }
    if (plans.draft) {
      // a draft is a working copy, not a record: the new one replaces it
      await this.rows.deleteMany({ tenantId, weekId: plans.draft._id });
      await this.weeks.deleteOne({ tenantId, _id: plans.draft._id, status: 'draft' });
    }
    return { id: String(doc._id), ...result };
  }

  async discardDraft(tenantId: Oid, weekId: string) {
    const week = await this.core.find(this.weeks, tenantId, weekId, 'Plan');
    if (week.status !== 'draft') throw new BadRequestException('Only a draft can be discarded');
    await this.rows.deleteMany({ tenantId, weekId: week._id });
    await week.deleteOne();
  }

  /** Publishes a draft. The week's earlier published plan is kept as "superseded": only one is live. */
  async publish(tenantId: Oid, userId: string, weekId: string, now = new Date()) {
    const week = await this.core.find(this.weeks, tenantId, weekId, 'Plan');
    if (week.status !== 'draft') throw new BadRequestException(week.status === 'published' ? 'This plan is already published' : 'This plan was replaced by a newer one');
    const old = await this.weeks.find({ tenantId, weekStart: week.weekStart, status: 'published' }).select('_id').lean();
    const oldIds = old.map((w) => w._id);
    await this.weeks.updateMany({ tenantId, _id: { $in: oldIds } }, { $set: { status: 'superseded' } });
    week.status = 'published';
    week.publishedAt = now;
    week.publishedBy = this.oid(userId);
    await week.save();

    const rows = await this.rows.find({ tenantId, weekId: week._id }).lean();
    // last week's unfinished rows are now carried
    const prev = await this.weeks.find({ tenantId, weekStart: addDays(week.weekStart, -7), status: 'published' }).select('_id').lean();
    if (prev.length) {
      await this.rows.updateMany(
        { tenantId, weekId: { $in: prev.map((w) => w._id) }, status: { $in: ['planned', 'part_done', 'failed'] }, $expr: { $lt: ['$printedPieces', '$pieces'] } },
        { $set: { status: 'carried' } },
      );
    }
    // plates still waiting for a harvest now count toward the new plan's rows
    if (oldIds.length) {
      const oldRows = await this.rows.find({ tenantId, weekId: { $in: oldIds } }).select('_id').lean();
      const waiting = await this.jobs.find({ tenantId, planRowId: { $in: oldRows.map((r) => r._id) }, harvestedAt: null }).select('printerId itemId variant').lean();
      await Promise.all(
        waiting.map((j) =>
          this.jobs.updateOne({ _id: j._id, tenantId }, { $set: { planRowId: matchRow(rows, String(j.printerId), String(j.itemId), j.variant)?._id ?? null } }),
        ),
      );
    }
    const source = getRestockSource();
    const restockIds = [...new Set(rows.flatMap((r) => r.allocations.filter((a) => a.kind === 'shelf' && a.restockId).map((a) => a.restockId)))];
    await Promise.all(restockIds.map((id) => source.markRestockPlanned(tenantId, id)));
    // orders on the new plan are now in production; orders only the replaced plan had go back to open
    await this.core.recalc(tenantId, await this.ordersOnPlans(tenantId, [week._id, ...oldIds]));
    return { ok: true, id: String(week._id), publishedAt: week.publishedAt };
  }

  /** Move a row to another printer, lock or unlock it, or change its plates. */
  async updateRow(tenantId: Oid, rowId: string, change: RowChange) {
    const row = await this.core.find(this.rows, tenantId, rowId, 'Plan row');
    const week = await this.weeks.findOne({ _id: row.weekId, tenantId });
    if (!week || week.status === 'superseded') throw new BadRequestException('This plan was replaced by a newer one');
    if (change.printerId !== undefined && change.printerId !== String(row.printerId)) {
      const printer = await this.core.find(this.printers, tenantId, change.printerId, 'Printer');
      if (!printer.active) throw new BadRequestException(`${printer.name} is out of service`);
      const locations = await this.core.locations(tenantId);
      const loc = locationOfPrinter(printer, locations);
      const profile = profileFor(await this.genProfiles(tenantId), String(row.itemId), row.variant);
      const why = profile
        ? cannotPrint(profile, { id: String(printer._id), name: printer.name, model: printer.model, hasAMS: printer.hasAMS, locationId: String(loc?._id ?? ''), hoursPerWeek: 0 })
        : '';
      if (why) throw new BadRequestException(`${printer.name} cannot print this item: ${why}`);
      row.printerId = printer._id;
      row.locationId = loc?._id ?? null;
      row.why = [...row.why, `Moved to ${printer.name} by hand.`];
    }
    if (change.plates !== undefined && change.plates !== row.plates) {
      const minPlates = Math.ceil(row.printedPieces / row.piecesPerPlate);
      if (change.plates < Math.max(1, minPlates)) throw new BadRequestException(`${row.printedPieces} pieces are already printed, so this row needs at least ${Math.max(1, minPlates)} plates`);
      const allocated = row.allocations.reduce((s, a) => s + a.qty, 0);
      const pieces = allocated > 0 ? Math.min(allocated, change.plates * row.piecesPerPlate) : change.plates * row.piecesPerPlate;
      // keep the day split in step: the difference goes on (or comes off) the last day with work
      const days = row.days.length === 7 ? [...row.days] : [0, 0, 0, 0, 0, 0, 0];
      let diff = pieces - days.reduce((s, n) => s + n, 0);
      for (let i = 6; i >= 0 && diff !== 0; i--) {
        if (diff > 0 && (days[i] > 0 || i === 0)) {
          days[i] += diff;
          diff = 0;
        } else if (diff < 0 && days[i] > 0) {
          const cut = Math.min(days[i], -diff);
          days[i] -= cut;
          diff += cut;
        }
      }
      // fewer plates cover fewer pieces: the latest-due allocations give theirs up, so a re-plan places them again
      let over = allocated - pieces;
      const byLatest = [...row.allocations].sort((a, b) => (b.dueDate?.getTime() ?? Infinity) - (a.dueDate?.getTime() ?? Infinity));
      for (const a of byLatest) {
        if (over <= 0) break;
        const cut = Math.min(over, Math.max(0, a.qty - a.printed));
        a.qty -= cut;
        over -= cut;
      }
      row.allocations = row.allocations.filter((a) => a.qty > 0);
      row.markModified('allocations');
      row.days = days;
      row.plates = change.plates;
      row.pieces = pieces;
      row.estHours = r2((change.plates * row.minutesPerPlate) / 60);
      row.eveningStart = row.minutesPerPlate / 60 >= LONG_RUN_HOURS;
    }
    if (change.locked !== undefined) row.locked = change.locked;
    row.status = rowStatus(row);
    await row.save();
    await this.recalcWeek(tenantId, week._id);
    return { ok: true };
  }

  /** Capacity used %, from the rows as they stand and the hours each printer had when the plan was made. */
  async recalcWeek(tenantId: Oid, weekId: Oid) {
    const [week, rows] = await Promise.all([this.weeks.findOne({ _id: weekId, tenantId }), this.rows.find({ tenantId, weekId }).select('printerId estHours').lean()]);
    if (!week) return;
    const cap = Object.entries(week.capacity ?? {});
    const total = cap.reduce((s, [, h]) => s + h, 0);
    const used = cap.reduce((s, [id, h]) => s + Math.min(h, rows.filter((r) => String(r.printerId) === id).reduce((n, r) => n + r.estHours, 0)), 0);
    week.capacityUsedPct = total > 0 ? r1((used / total) * 100) : 0;
    await week.save();
  }

  /* ================= the screen ================= */

  async overview(tenantId: Oid, weekParam?: string, now = new Date()) {
    const week = this.parseWeek(weekParam, now);
    const current = this.currentWeek(now);
    const [{ list: locations }, plans, demand, profiles, unconfirmedHarvests] = await Promise.all([
      this.genLocations(tenantId),
      this.plansOf(tenantId, week),
      this.orderDemand(tenantId, now),
      this.genProfiles(tenantId),
      this.jobs.countDocuments({ tenantId, result: 'done', harvestedAt: null }),
    ]);
    const { printers, gen, learned } = await this.genPrinters(tenantId, week, locations);
    const showing = plans.showing;
    const rows = showing ? await this.rows.find({ tenantId, weekId: showing._id }).sort({ seq: 1 }).lean() : [];
    const publishedRows =
      plans.published && plans.published !== showing ? await this.rows.find({ tenantId, weekId: plans.published._id }).select('allocations').lean() : rows;

    const [names, orders, people] = await Promise.all([
      this.core.names(tenantId),
      this.core.orders
        .find({ tenantId, _id: { $in: [...new Set(rows.flatMap((r) => r.allocations.map((a) => a.orderId).filter(Boolean)))] } })
        .select('ref number clientId dueDate')
        .lean(),
      this.core.users
        .find({ tenantId, _id: { $in: [showing?.publishedBy, showing?.generatedBy].filter(Boolean) } })
        .select('name')
        .lean(),
    ]);
    const orderById = new Map(orders.map((o) => [String(o._id), o]));
    const person = new Map(people.map((u) => [String(u._id), u.name]));
    const locName = new Map(locations.map((l) => [String(l._id), l.name]));
    const genById = new Map(gen.map((p) => [p.id, p]));

    const rowView = (r: Lean<PlanRow>) => ({
      id: String(r._id),
      printerId: String(r.printerId),
      itemId: String(r.itemId),
      item: itemLabel(names.item.get(String(r.itemId)) ?? 'Item', r.variant),
      variant: r.variant,
      plates: r.plates,
      pieces: r.pieces,
      piecesPerPlate: r.piecesPerPlate,
      minutesPerPlate: r.minutesPerPlate,
      estHours: r.estHours,
      printedPieces: r.printedPieces,
      status: r.status,
      locked: r.locked,
      carriedCount: r.carriedCount,
      carriedFlag: r.carriedCount >= CARRY_FLAG_WEEKS,
      eveningStart: r.eveningStart,
      filament: filamentLabel(r.filamentLine),
      why: r.why,
      allocations: [...r.allocations]
        .sort((a, b) => (a.dueDate?.getTime() ?? Infinity) - (b.dueDate?.getTime() ?? Infinity))
        .map((a) => {
          const o = a.orderId ? orderById.get(String(a.orderId)) : null;
          return {
            kind: a.kind,
            orderId: a.orderId ? String(a.orderId) : null,
            orderRef: a.kind === 'shelf' ? 'Shelf restock' : o ? displayRef(o) : 'Order',
            client: o ? (names.client.get(String(o.clientId)) ?? '') : '',
            qty: a.qty,
            printed: a.printed,
            dueDate: a.dueDate ? ymd(a.dueDate) : null,
            late: a.late,
          };
        }),
    });

    const onPlan = new Set(publishedRows.flatMap((r) => r.allocations.map((a) => String(a.orderId ?? ''))));
    const openOrderIds = [...new Set(demand.map((d) => d.orderId!))];
    const noProfile = [...new Set(demand.filter((d) => !profileFor(profiles, d.itemId, d.variant)).map((d) => itemKey(d.itemId, d.variant)))];

    const planView = (w: Lean<PlanWeek> | null) =>
      w && {
        id: String(w._id),
        status: w.status,
        generatedAt: w.generatedAt,
        generatedBy: w.generatedBy ? (person.get(String(w.generatedBy)) ?? '') : '',
        publishedAt: w.publishedAt,
        publishedBy: w.publishedBy ? (person.get(String(w.publishedBy)) ?? '') : '',
        capacityUsedPct: w.capacityUsedPct,
      };

    return {
      week: ymd(week),
      weekEnd: ymd(addDays(week, 6)),
      currentWeek: ymd(current),
      today: ymd(dayOf(now)),
      isPast: week.getTime() < current.getTime(),
      multiLocation: locations.length > 1,
      draft: planView(plans.draft),
      published: planView(plans.published),
      /** Which of the two the rows below belong to. */
      showing: showing ? showing.status : null,
      kpis: {
        capacityUsedPct: showing?.capacityUsedPct ?? 0,
        atRisk: showing?.atRisk.length ?? 0,
        notFit: showing?.notFit.length ?? 0,
        unconfirmedHarvests,
        plannedPieces: rows.reduce((s, r) => s + r.pieces, 0),
        printedPieces: rows.reduce((s, r) => s + Math.min(r.printedPieces, r.pieces), 0),
      },
      printers: printers.map((p) => {
        const mine = rows.filter((r) => String(r.printerId) === String(p._id));
        const g = genById.get(String(p._id))!;
        return {
          id: String(p._id),
          name: p.name,
          model: p.model,
          hasAMS: p.hasAMS,
          location: locName.get(g.locationId) ?? '',
          state: p.status?.state ?? 'idle',
          /** Hours this printer had for the plan shown (a full week when no plan is shown). */
          capacityHours: showing?.capacity?.[String(p._id)] ?? g.hoursPerWeek,
          capacityLearned: learned[String(p._id)] ?? false,
          plannedHours: r1(mine.reduce((s, r) => s + r.estHours, 0)),
          rows: mine.map(rowView),
        };
      }),
      /** Rows whose printer was removed or switched off since the plan was made. */
      orphanRows: rows.filter((r) => !genById.has(String(r.printerId))).map(rowView),
      notFit: showing?.notFit ?? [],
      atRisk: showing?.atRisk ?? [],
      setup: {
        printers: printers.length,
        openOrders: openOrderIds.length,
        /** Open orders that the published plan does not cover: "Re-plan this week". */
        notOnPlanOrders: plans.published ? openOrderIds.filter((id) => !onPlan.has(id)).length : openOrderIds.length,
        itemsWithoutProfile: noProfile.length,
        shelfConnected: getRestockSource().connected,
      },
    };
  }

  /* ================= what other areas ask ================= */

  /** "Earliest delivery" for an order that does not exist yet (shown when approving a draft). */
  async earliest(tenantId: Oid, itemId: string, variant: string, qty: number, now = new Date()) {
    const item = await this.core.find(this.items, tenantId, itemId, 'Item');
    const profile = profileFor(await this.genProfiles(tenantId), String(item._id), variant);
    if (!profile) return { date: null, reason: 'Add print profile', item: item.name };
    const week = this.currentWeek(now);
    const today = dayOf(now);
    const { list: locations, gen: genLocations } = await this.genLocations(tenantId);
    const [{ gen }, plans] = await Promise.all([this.genPrinters(tenantId, week, locations), this.plansOf(tenantId, week)]);
    const rows = plans.published ? await this.rows.find({ tenantId, weekId: plans.published._id }).lean() : [];
    const printers = gen.map((p) => ({
      ...p,
      usedHours: rows
        .filter((r) => String(r.printerId) === p.id && r.pieces > 0)
        .reduce((s, r) => s + r.estHours * Math.max(0, 1 - r.printedPieces / r.pieces), 0),
    }));
    const best = earliestDelivery({ today, pieces: qty, profile, locations: genLocations, printers });
    if (!best) return { date: null, reason: printers.length ? 'No printer can print this item' : 'No active printers', item: item.name };
    return {
      date: ymd(best.date),
      printDone: ymd(best.printDone),
      location: locations.find((l) => String(l._id) === best.locationId)?.name ?? '',
      plates: best.plates,
      hours: r1((best.plates * profile.minutesPerPlate) / 60),
      item: item.name,
      reason: '',
    };
  }

  /** The plan whose filament is still to be used: next week's if one exists, else what is left of this week's. */
  async filamentNeed(tenantId: Oid, now = new Date()): Promise<FilamentNeed[]> {
    const current = this.currentWeek(now);
    const next = await this.plansOf(tenantId, addDays(current, 7));
    const week = next.published ?? next.draft ?? (await this.plansOf(tenantId, current)).published;
    if (!week) return [];
    const rows = await this.rows.find({ tenantId, weekId: week._id }).lean();
    const need = new Map<string, FilamentNeed>();
    for (const r of rows) {
      const left = Math.max(0, r.pieces - r.printedPieces);
      if (!left || !r.locationId) continue;
      for (const f of gramsByFilament(r)) {
        const k = [String(r.locationId), f.material, f.brand, f.colour].map((s) => s.toLowerCase()).join('|');
        const row = need.get(k) ?? { locationId: String(r.locationId), material: f.material, brand: f.brand, colour: f.colour, kg: 0 };
        row.kg += (left * f.grams) / 1000;
        need.set(k, row);
      }
    }
    return [...need.values()].map((n) => ({ ...n, kg: Math.round(n.kg * 1000) / 1000 }));
  }

  /** The Filament line (at that location) a profile's filament names; null when the farm has no such line. */
  async findFilamentLine(tenantId: Oid, locationId: Oid | string | null, f: { material: string; brand: string; colour: string }) {
    if (!locationId || !f.colour) return null;
    const lines = await this.filamentLines.find({ tenantId, locationId: this.oid(locationId) }).lean();
    return lines.find((l) => same(l.material, f.material) && same(l.brand, f.brand) && same(l.colour, f.colour)) ?? null;
  }

  async filamentNeedByLine(tenantId: Oid, now = new Date()) {
    const out = new Map<string, number>();
    for (const n of await this.filamentNeed(tenantId, now)) {
      const line = await this.findFilamentLine(tenantId, n.locationId, n);
      if (line) out.set(String(line._id), (out.get(String(line._id)) ?? 0) + n.kg);
    }
    return out;
  }

  /** Spec "Next job": the first unfinished row on the printer's published list for this week. */
  async nextJobs(tenantId: Oid, printerIds: string[], now = new Date()): Promise<Record<string, PlanNextJob | null>> {
    const out: Record<string, PlanNextJob | null> = {};
    for (const id of printerIds) out[id] = null;
    const ids = printerIds.filter((id) => isValidObjectId(id));
    const week = await this.publishedWeek(tenantId, this.currentWeek(now));
    if (!week || !ids.length) return out;
    const rows = await this.rows
      .find({ tenantId, weekId: week._id, printerId: { $in: ids.map((id) => this.oid(id)) } })
      .sort({ seq: 1 })
      .lean();
    const open = rows.filter(unfinished);
    if (!open.length) return out;
    const [names, orders] = await Promise.all([
      this.core.names(tenantId),
      this.core.orders.find({ tenantId, _id: { $in: open.flatMap((r) => r.allocations.map((a) => a.orderId).filter(Boolean)) } }).select('ref number').lean(),
    ]);
    const orderById = new Map(orders.map((o) => [String(o._id), o]));
    for (const id of ids) {
      const r = open.find((x) => String(x.printerId) === id);
      if (!r) continue;
      const a = nextAllocation(r);
      const name = names.item.get(String(r.itemId)) ?? 'Item';
      const o = a?.orderId ? orderById.get(String(a.orderId)) : null;
      out[id] = {
        label: `${itemLabel(name, r.variant)} ×${r.piecesPerPlate}`,
        minutes: r.minutesPerPlate || null,
        orderRef: a?.kind === 'shelf' ? 'Shelf restock' : o ? displayRef(o) : '',
        filament: filamentLabel(r.filamentLine),
        itemId: String(r.itemId),
        itemName: name,
        variant: r.variant,
        piecesPerPlate: r.piecesPerPlate,
        platesLeft: Math.max(1, r.plates - Math.floor(r.printedPieces / r.piecesPerPlate)),
        planRowId: String(r._id),
        orderLineId: a?.orderLineId ? String(a.orderLineId) : null,
        longRun: r.eveningStart,
      };
    }
    return out;
  }
}

/** The allocation a row's next pieces count toward: oldest due first, shelf last. */
export function nextAllocation<A extends { qty: number; printed: number; dueDate: Date | null }>(row: { allocations: A[] }): A | null {
  return (
    [...row.allocations]
      .filter((a) => a.printed < a.qty)
      .sort((a, b) => (a.dueDate?.getTime() ?? Infinity) - (b.dueDate?.getTime() ?? Infinity))[0] ?? null
  );
}

/** The plan row a job counts toward: same printer and item first, else the same item on any printer. */
export function matchRow<R extends { printerId: unknown; itemId: unknown; variant: string; status: string; pieces: number; printedPieces: number; seq: number }>(
  rows: R[],
  printerId: string,
  itemId: string,
  variant: string,
): R | null {
  const fits = rows.filter((r) => String(r.itemId) === itemId && same(r.variant, variant)).sort((a, b) => a.seq - b.seq);
  const open = fits.filter(unfinished);
  return open.find((r) => String(r.printerId) === printerId) ?? open[0] ?? fits.find((r) => String(r.printerId) === printerId) ?? fits[0] ?? null;
}
