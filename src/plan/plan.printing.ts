import { BadRequestException, Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types, isValidObjectId } from 'mongoose';
import { FilamentService } from '../filament/filament.service.js';
import { type Lean, addDays, dayOf, displayRef, itemLabel, weekStart as mondayOf, ymd } from '../orders/orders.core.js';
import { ACTIVE_STATUSES, BAD_REASONS } from '../orders/orders.schemas.js';
import { getRestockSource } from './plan.hooks.js';
import { IdleService } from './plan.idle.service.js';
import { type CatalogItem, type JobEvent, type Seen, UNKNOWN_AFTER_MINUTES, guessItem, linkKey, piecesFromName, transition } from './plan.jobs.js';
import { FAILURE_REASONS, JobNameLink, PlanRow, PrintJob, PrinterSeen, WeeklyReview } from './plan.schemas.js';
import { PlanService, gramsByFilament, locationOfPrinter, matchRow, nextAllocation, rowStatus } from './plan.service.js';

type Oid = Types.ObjectId;
const same = (a: string | undefined | null, b: string | undefined | null) => (a ?? '').trim().toLowerCase() === (b ?? '').trim().toLowerCase();
/** How often the watcher looks at every printer's status. */
export const WATCH_SECONDS = 30;
const MAX_ROWS = 300;

export interface HarvestConfirm {
  good: number;
  bad?: number;
  badReason?: string;
  /** Count the good pieces toward this order line instead of the plan's choice. */
  orderLineId?: string;
}

/**
 * Printing and harvest: the job log built by watching printer status, file
 * names linked to catalog items, harvest confirmation at the plate, failures
 * and the Monday review.
 */
@Injectable()
export class PrintingService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger('JobWatcher');
  private timer: ReturnType<typeof setInterval> | null = null;
  private ticking = false;

  constructor(
    private readonly plan: PlanService,
    private readonly filament: FilamentService,
    private readonly idle: IdleService,
    @InjectModel(PrintJob.name) readonly jobs: Model<PrintJob>,
    @InjectModel(JobNameLink.name) readonly links: Model<JobNameLink>,
    @InjectModel(PrinterSeen.name) readonly seen: Model<PrinterSeen>,
    @InjectModel(PlanRow.name) readonly rows: Model<PlanRow>,
    @InjectModel(WeeklyReview.name) readonly reviews: Model<WeeklyReview>,
  ) {}

  private get core() {
    return this.plan.core;
  }

  /* ================= the watcher ================= */

  onModuleInit() {
    // Tests drive the watcher by calling tick() themselves.
    if (!process.env.VITEST) this.start();
  }
  onModuleDestroy() {
    this.stop();
  }
  start(seconds = WATCH_SECONDS) {
    if (this.timer) return;
    this.timer = setInterval(() => {
      this.tick().catch((e) => this.log.error(`Watcher tick failed: ${(e as Error).message}`));
    }, seconds * 1000);
    this.timer.unref?.();
  }
  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
  get running() {
    return this.timer !== null;
  }

  /**
   * One look at every active printer: compares its live status with what was
   * last seen and writes the job events in between. `only` limits it to one farm.
   */
  async tick(now = new Date(), only?: Oid | string) {
    if (this.ticking) return { printers: 0, events: 0 };
    this.ticking = true;
    try {
      const printers = await this.plan.printers
        .find({ active: true, ...(only ? { tenantId: new Types.ObjectId(String(only)) } : {}) })
        .select('tenantId accountId name location status')
        .lean();
      const seenList = await this.seen.find({ printerId: { $in: printers.map((p) => p._id) } }).lean();
      const seenBy = new Map(seenList.map((s) => [String(s.printerId), s]));
      let events = 0;
      for (const p of printers) {
        const prev = seenBy.get(String(p._id)) ?? null;
        const cur = { state: p.status?.state ?? 'idle', percent: p.status?.percent ?? 0, jobName: p.status?.jobName ?? '' };
        const prevSeen: Seen | null = prev && {
          state: prev.state,
          percent: prev.percent,
          jobName: prev.jobName,
          jobOpen: prev.jobOpen,
          startedAt: prev.startedAt,
          awaySince: prev.awaySince,
        };
        const step = transition(prevSeen, cur, now);
        for (const e of step.events) {
          await this.apply(p.tenantId, p, e, prevSeen);
          events++;
        }
        const n = step.next;
        const changed =
          !prev || prev.state !== n.state || prev.percent !== n.percent || prev.jobName !== n.jobName || prev.jobOpen !== n.jobOpen ||
          String(prev.startedAt) !== String(n.startedAt) || String(prev.awaySince) !== String(n.awaySince);
        if (changed) {
          await this.seen.updateOne({ printerId: p._id }, { $set: { ...n, tenantId: p.tenantId } }, { upsert: true });
        }
      }
      events += await this.closeUnwatched(printers.map((p) => p._id), now, only);
      // after the job events, so a plate that just finished is already in the log
      try {
        await this.idle.record(printers, now);
      } catch (e) {
        // idle time is a measurement: failing to take it must not stop the job log
        this.log.error(`Could not record idle time: ${(e as Error).message}`);
      }
      return { printers: printers.length, events };
    } finally {
      this.ticking = false;
    }
  }

  /**
   * A job still "printing" on a printer that is no longer watched (deleted or
   * out of service) would stay open for ever. It is treated like a printer gone
   * offline: back within the wait, the job carries on; otherwise it ends with
   * an unknown result, dated from when the printer was first missed.
   */
  private async closeUnwatched(watched: Oid[], now: Date, only?: Oid | string) {
    const open = await this.jobs
      .find({ result: 'printing', printerId: { $nin: watched }, ...(only ? { tenantId: new Types.ObjectId(String(only)) } : {}) })
      .select('tenantId printerId jobName startedAt')
      .lean();
    let closed = 0;
    for (const job of open) {
      // the list of watched printers is a moment old: one added since then is not missing
      if (await this.plan.printers.exists({ _id: job.printerId, tenantId: job.tenantId, active: true })) continue;
      const seen = await this.seen.findOne({ printerId: job.printerId }).lean();
      const awaySince = seen?.awaySince ?? now;
      if (now.getTime() - awaySince.getTime() < UNKNOWN_AFTER_MINUTES * 60_000) {
        if (!seen?.awaySince) {
          await this.seen.updateOne(
            { printerId: job.printerId },
            {
              $set: { awaySince, jobOpen: true },
              $setOnInsert: { tenantId: job.tenantId, state: 'printing', percent: 0, jobName: job.jobName, startedAt: job.startedAt },
            },
            { upsert: true },
          );
        }
        continue;
      }
      const minutes = Math.max(0, Math.round((awaySince.getTime() - job.startedAt.getTime()) / 60_000));
      await this.apply(job.tenantId, { _id: job.printerId }, { type: 'unknown', at: awaySince, minutes, stoppedAtPct: seen?.percent ?? 0 }, null);
      // if the printer ever comes back it starts clean
      await this.seen.deleteOne({ printerId: job.printerId });
      closed++;
    }
    return closed;
  }

  private async apply(tenantId: Oid, printer: { _id: Oid; location?: string }, e: JobEvent, prev: Seen | null) {
    if (e.type === 'start') {
      const locations = await this.core.locations(tenantId);
      const job = await this.jobs.create({
        tenantId,
        printerId: printer._id,
        locationId: locationOfPrinter(printer, locations)?._id ?? null,
        jobName: e.jobName,
        startedAt: e.at,
        result: 'printing',
      });
      await this.linkJob(tenantId, job._id);
      return;
    }
    let job = await this.jobs.findOne({ tenantId, printerId: printer._id, result: 'printing' }).sort({ startedAt: -1 });
    if (!job) {
      // the open job's record is missing (e.g. removed by hand): keep the log whole
      const locations = await this.core.locations(tenantId);
      job = new this.jobs({
        tenantId,
        printerId: printer._id,
        locationId: locationOfPrinter(printer, locations)?._id ?? null,
        jobName: prev?.jobName ?? '',
        startedAt: prev?.startedAt ?? e.at,
      });
    }
    job.endedAt = e.at;
    job.minutes = Math.max(0, Math.round((e.at.getTime() - job.startedAt.getTime()) / 60_000));
    job.result = e.type;
    if (e.type !== 'done') job.stoppedAtPct = e.stoppedAtPct;
    await job.save();
    await this.linkJob(tenantId, job._id);
  }

  /* ================= linking jobs to items and plan rows ================= */

  /**
   * Fills what the app can work out for a job: its item (from the learned
   * file name), the plan row it counts toward, and, once it has ended, the
   * learned print time and the filament a failure wasted. Safe to call again.
   */
  async linkJob(tenantId: Oid, jobId: Oid) {
    const job = await this.jobs.findOne({ _id: jobId, tenantId });
    if (!job) return;
    if (!job.itemId && job.jobName) {
      const link = await this.links.findOne({ tenantId, jobName: linkKey(job.jobName) }).lean();
      if (link) {
        job.itemId = link.itemId;
        job.variant = link.variant;
        job.countedPieces = link.piecesPerPlate;
      }
    }
    if (!job.itemId) {
      await job.save();
      return;
    }
    if (!job.harvestedAt) {
      const week = await this.plan.publishedWeek(tenantId, mondayOf(dayOf(job.startedAt)));
      const rows = week ? await this.rows.find({ tenantId, weekId: week._id }).lean() : [];
      job.planRowId = matchRow(rows, String(job.printerId), String(job.itemId), job.variant)?._id ?? null;
    }
    if (job.result === 'done' && !job.learned) {
      job.learned = await this.plan.learnMinutes(tenantId, job.itemId, job.variant, job.minutes);
    }
    if (job.result === 'failed' && !job.filament) {
      // Waste: failed jobs × percent reached
      const pieces = (job.countedPieces * Math.min(100, Math.max(0, job.stoppedAtPct ?? 0))) / 100;
      const logged = await this.logFilament(tenantId, job, pieces, 'waste', 'printJob', null);
      job.filament = logged.state;
      job.gramsUsed = logged.grams;
      if (job.planRowId) {
        // the plate goes back on the plan: the row stays unfinished and shows the failure
        await this.rows.updateOne({ _id: job.planRowId, tenantId, printedPieces: 0, status: 'planned' }, { $set: { status: 'failed' } });
      }
    }
    await job.save();
  }

  /**
   * Logs grams for `pieces` of the job's item against the Filament lines its
   * profile names. A named line the farm does not have is skipped and reported
   * as 'no_line'; a profile that names no filament logs nothing.
   */
  private async logFilament(tenantId: Oid, job: PrintJob & { _id: Oid }, pieces: number, type: 'used' | 'waste', refType: string, by: string | null) {
    const out = { state: '' as '' | 'logged' | 'no_line', grams: 0 };
    if (!(pieces > 0) || !job.itemId) return out;
    const list = await this.plan.profiles.find({ tenantId, itemId: job.itemId }).lean();
    const profile = list.find((p) => same(p.variant, job.variant)) ?? list.find((p) => !p.variant);
    if (!profile) return out;
    for (const f of gramsByFilament(profile)) {
      const grams = f.grams * pieces;
      const line = await this.plan.findFilamentLine(tenantId, job.locationId, f);
      if (!line) {
        out.state = 'no_line';
        continue;
      }
      if (grams / 1000 < 0.0005) continue;
      await this.filament.recordUsage(tenantId, {
        lineId: String(line._id),
        kg: grams / 1000,
        type,
        refType,
        refId: String(job._id),
        at: job.endedAt ?? undefined,
        by,
        note: job.jobName,
      });
      out.grams += grams;
      if (!out.state) out.state = 'logged';
    }
    return out;
  }

  /* ================= file names ================= */

  private async catalog(tenantId: Oid): Promise<CatalogItem[]> {
    const items = await this.plan.items.find({ tenantId, active: true }).sort({ name: 1 }).select('name variants aliases').lean();
    return items.map((i) => ({ id: String(i._id), name: i.name, variants: i.variants, aliases: i.aliases }));
  }

  /** "New file name. Which catalog item is it?" with the best guess and the whole catalog. */
  async fileNames(tenantId: Oid) {
    const [jobs, catalog, printers] = await Promise.all([
      this.jobs.find({ tenantId, itemId: null, jobName: { $ne: '' } }).sort({ startedAt: -1 }).limit(1000).select('jobName printerId startedAt').lean(),
      this.catalog(tenantId),
      this.plan.printers.find({ tenantId }).select('name').lean(),
    ]);
    const printerName = new Map(printers.map((p) => [String(p._id), p.name]));
    const byName = new Map<string, { jobName: string; jobs: number; lastSeenAt: Date; printer: string }>();
    for (const j of jobs) {
      const k = linkKey(j.jobName);
      const row = byName.get(k);
      if (row) row.jobs++;
      else byName.set(k, { jobName: j.jobName, jobs: 1, lastSeenAt: j.startedAt, printer: printerName.get(String(j.printerId)) ?? '' });
    }
    return {
      names: [...byName.values()].map((n) => ({ ...n, guess: guessItem(n.jobName, catalog), piecesPerPlate: piecesFromName(n.jobName) })),
      catalog: catalog.map((c) => ({ id: c.id, name: c.name, variants: c.variants })),
    };
  }

  /** Saves the choice once; every job with that name, past and future, uses it. */
  async saveLink(tenantId: Oid, userId: string, dto: { jobName: string; itemId: string; variant?: string; piecesPerPlate: number }) {
    const jobName = linkKey(dto.jobName);
    if (!jobName) throw new BadRequestException('File name is empty');
    const item = await this.core.find(this.plan.items, tenantId, dto.itemId, 'Item');
    const wanted = (dto.variant ?? '').trim();
    const variant = wanted ? item.variants.find((v) => same(v, wanted)) : '';
    if (variant === undefined) throw new BadRequestException(`"${wanted}" is not a variant of ${item.name}`);
    if (!wanted && item.variants.length) throw new BadRequestException(`Pick which ${item.name} it is: ${item.variants.join(', ')}`);
    await this.links.updateOne(
      { tenantId, jobName },
      { $set: { itemId: item._id, variant, piecesPerPlate: dto.piecesPerPlate }, $setOnInsert: { tenantId, jobName, createdBy: new Types.ObjectId(userId) } },
      { upsert: true },
    );
    // jobs already in the log under that name, not yet confirmed
    const waiting = (await this.jobs.find({ tenantId, harvestedAt: null, jobName: { $ne: '' } }).select('jobName itemId').lean()).filter(
      (j) => linkKey(j.jobName) === jobName,
    );
    for (const j of waiting) {
      await this.jobs.updateOne({ _id: j._id, tenantId }, { $set: { itemId: item._id, variant, countedPieces: dto.piecesPerPlate } });
      await this.linkJob(tenantId, j._id);
    }
    return { ok: true, jobName, itemId: String(item._id), variant, piecesPerPlate: dto.piecesPerPlate, jobsLinked: waiting.length };
  }

  /* ================= views ================= */

  private async labels(tenantId: Oid) {
    const [names, printers] = await Promise.all([this.core.names(tenantId), this.plan.printers.find({ tenantId }).select('name status').lean()]);
    return { names, printer: new Map(printers.map((p) => [String(p._id), p])) };
  }

  private jobView(j: Lean<PrintJob>, l: Awaited<ReturnType<PrintingService['labels']>>, people?: Map<string, string>) {
    return {
      id: String(j._id),
      printerId: String(j.printerId),
      printer: l.printer.get(String(j.printerId))?.name ?? 'Removed printer',
      location: j.locationId ? (l.names.location.get(String(j.locationId)) ?? '') : '',
      jobName: j.jobName,
      itemId: j.itemId ? String(j.itemId) : null,
      item: j.itemId ? itemLabel(l.names.item.get(String(j.itemId)) ?? 'Item', j.variant) : null,
      /** Shown as "New file name" until a person says which item it is. */
      newFileName: !j.itemId,
      planRowId: j.planRowId ? String(j.planRowId) : null,
      startedAt: j.startedAt,
      endedAt: j.endedAt,
      minutes: j.minutes,
      result: j.result,
      stoppedAtPct: j.stoppedAtPct,
      failureReason: j.failureReason,
      countedPieces: j.countedPieces,
      good: j.good,
      bad: j.bad,
      badReason: j.badReason,
      harvestedAt: j.harvestedAt,
      harvestedBy: j.harvestedBy ? (people?.get(String(j.harvestedBy)) ?? '') : '',
      confirmed: !!j.harvestedAt,
      gramsUsed: Math.round(j.gramsUsed * 10) / 10,
      filament: j.filament,
    };
  }

  /** The job log. Filters: result, printerId, newFileName=1, q (file or item name). */
  async jobLog(tenantId: Oid, query: Record<string, string | undefined>) {
    const filter: Record<string, unknown> = { tenantId };
    if (query.result) filter.result = query.result;
    if (query.printerId) {
      if (!isValidObjectId(query.printerId)) return [];
      filter.printerId = new Types.ObjectId(query.printerId);
    }
    if (query.newFileName === '1') filter.itemId = null;
    const list = await this.jobs.find(filter as never).sort({ startedAt: -1 }).limit(MAX_ROWS).lean();
    const [l, people] = await Promise.all([
      this.labels(tenantId),
      this.core.users.find({ tenantId, _id: { $in: list.map((j) => j.harvestedBy).filter(Boolean) } }).select('name').lean(),
    ]);
    const person = new Map(people.map((u) => [String(u._id), u.name]));
    const q = (query.q ?? '').trim().toLowerCase();
    return list
      .map((j) => this.jobView(j, l, person))
      .filter((j) => !q || j.jobName.toLowerCase().includes(q) || (j.item ?? '').toLowerCase().includes(q) || j.printer.toLowerCase().includes(q));
  }

  /** Open order lines of an item that still need pieces, oldest due first. */
  private async openLines(tenantId: Oid, itemId: Oid, variant: string) {
    const lines = await this.core.lines.find({ tenantId, itemId }).lean();
    const mine = lines.filter((l) => same(l.variant, variant));
    if (!mine.length) return [];
    const [orders, numbers, names] = await Promise.all([
      this.core.orders.find({ tenantId, _id: { $in: mine.map((l) => l.orderId) }, status: { $in: ACTIVE_STATUSES } }).lean(),
      this.core.lineNumbers(tenantId, mine),
      this.core.names(tenantId),
    ]);
    const orderById = new Map(orders.map((o) => [String(o._id), o]));
    return mine
      .filter((l) => orderById.has(String(l.orderId)))
      .map((l) => {
        const o = orderById.get(String(l.orderId))!;
        const n = numbers.get(String(l._id))!;
        return {
          orderLineId: String(l._id),
          orderId: String(o._id),
          orderRef: displayRef(o),
          client: names.client.get(String(o.clientId)) ?? '',
          dueDate: ymd(o.dueDate),
          left: Math.max(0, n.ordered - n.printed),
        };
      })
      .sort((a, b) => a.dueDate.localeCompare(b.dueDate));
  }

  /**
   * Where a job's good pieces go, in order: the plan row's allocations (oldest
   * due first, shelf last), then any other open order line for the item.
   */
  private async targets(tenantId: Oid, job: Lean<PrintJob>, row: Lean<PlanRow> | null) {
    const open = job.itemId ? await this.openLines(tenantId, job.itemId, job.variant) : [];
    const openById = new Map(open.map((o) => [o.orderLineId, o]));
    const out: { kind: 'order' | 'shelf'; orderLineId: string | null; restockId: string; orderRef: string; client: string; dueDate: string | null; room: number }[] = [];
    if (row) {
      const allocs = [...row.allocations].sort((a, b) => (a.dueDate?.getTime() ?? Infinity) - (b.dueDate?.getTime() ?? Infinity));
      for (const a of allocs) {
        if (a.printed >= a.qty) continue;
        if (a.kind === 'shelf') {
          out.push({ kind: 'shelf', orderLineId: null, restockId: a.restockId, orderRef: 'Shelf restock', client: '', dueDate: null, room: a.qty - a.printed });
        } else {
          const o = openById.get(String(a.orderLineId));
          // an order cancelled or closed since the plan was made takes no more pieces
          if (o) out.push({ kind: 'order', orderLineId: o.orderLineId, restockId: '', orderRef: o.orderRef, client: o.client, dueDate: o.dueDate, room: a.qty - a.printed });
        }
      }
    }
    for (const o of open) {
      if (o.left > 0 && !out.some((t) => t.orderLineId === o.orderLineId)) {
        out.push({ kind: 'order', orderLineId: o.orderLineId, restockId: '', orderRef: o.orderRef, client: o.client, dueDate: o.dueDate, room: o.left });
      }
    }
    return { targets: out, open };
  }

  /** Ready to harvest, the harvest log (unconfirmed), failed jobs and the last confirmed ones. */
  async harvestBoard(tenantId: Oid, now = new Date()) {
    const since = addDays(now, -14);
    const [waiting, failed, recent, l, noFilamentLine] = await Promise.all([
      this.jobs.find({ tenantId, result: 'done', harvestedAt: null }).sort({ endedAt: 1 }).limit(MAX_ROWS).lean(),
      this.jobs.find({ tenantId, result: 'failed', endedAt: { $gte: since } }).sort({ endedAt: -1 }).limit(100).lean(),
      this.jobs.find({ tenantId, harvestedAt: { $ne: null } }).sort({ harvestedAt: -1 }).limit(20).lean(),
      this.labels(tenantId),
      this.jobs.countDocuments({ tenantId, filament: 'no_line' }),
    ]);
    const people = await this.core.users.find({ tenantId, _id: { $in: recent.map((j) => j.harvestedBy).filter(Boolean) } }).select('name').lean();
    const person = new Map(people.map((u) => [String(u._id), u.name]));
    const rows = await this.rows.find({ tenantId, _id: { $in: waiting.map((j) => j.planRowId).filter(Boolean) } }).lean();
    const rowById = new Map(rows.map((r) => [String(r._id), r]));
    // the newest finished job of a printer still showing "harvest" is the plate on it now
    const newest = new Map<string, string>();
    for (const j of waiting) newest.set(String(j.printerId), String(j._id));
    const next = await this.plan.nextJobs(tenantId, [...new Set(waiting.map((j) => String(j.printerId)))], now);

    const sheets = [];
    for (const j of waiting) {
      const row = j.planRowId ? (rowById.get(String(j.planRowId)) ?? null) : null;
      const { targets, open } = await this.targets(tenantId, j, row);
      const onPrinter = l.printer.get(String(j.printerId))?.status?.state === 'harvest' && newest.get(String(j.printerId)) === String(j._id);
      sheets.push({
        ...this.jobView(j, l),
        /** True while the plate is still on the printer; false = in the harvest log. */
        ready: onPrinter,
        waitingMinutes: j.endedAt ? Math.max(0, Math.floor((now.getTime() - j.endedAt.getTime()) / 60_000)) : 0,
        /** Which order (or the shelf) the pieces count toward. */
        countsToward: targets[0] ?? null,
        /** Other open orders for the item the person may pick instead. */
        orderOptions: open,
        nextJob: onPrinter ? (next[String(j.printerId)]?.label ?? null) : null,
      });
    }
    return {
      ready: sheets.filter((s) => s.ready),
      unconfirmed: sheets.filter((s) => !s.ready),
      failed: failed.map((j) => this.jobView(j, l)),
      recent: recent.map((j) => this.jobView(j, l, person)),
      badReasons: BAD_REASONS,
      failureReasons: FAILURE_REASONS,
      /** Jobs whose profile names a filament line the farm does not have in Filament. */
      noFilamentLine,
      shelfConnected: getRestockSource().connected,
    };
  }

  /* ================= harvest at the plate ================= */

  async confirmHarvest(tenantId: Oid, userId: string, jobId: string, dto: HarvestConfirm, now = new Date()) {
    const job = await this.core.find(this.jobs, tenantId, jobId, 'Job');
    if (job.result === 'printing') throw new BadRequestException('This job is still printing');
    if (job.result === 'failed') throw new BadRequestException('A failed job has no pieces to harvest');
    if (job.harvestedAt) throw new BadRequestException('This harvest is already confirmed');
    if (!job.itemId) throw new BadRequestException('Say which catalog item this file is first');
    const good = dto.good;
    const bad = dto.bad ?? 0;
    if (good + bad < 1) throw new BadRequestException('Enter at least one good or bad piece');
    const badReason = (dto.badReason ?? '').trim();
    if (bad > 0 && !(BAD_REASONS as readonly string[]).includes(badReason)) {
      throw new BadRequestException(`Bad pieces need a reason: ${BAD_REASONS.join(', ')}`);
    }
    const row = job.planRowId ? await this.rows.findOne({ _id: job.planRowId, tenantId }) : null;
    let { targets } = await this.targets(tenantId, job.toObject() as Lean<PrintJob>, row ? (row.toObject() as Lean<PlanRow>) : null);
    if (dto.orderLineId) {
      const pick = targets.find((t) => t.orderLineId === dto.orderLineId);
      if (!pick) throw new BadRequestException('That order line is not an open order for this item');
      targets = [pick, ...targets.filter((t) => t !== pick)];
    }

    // split the good pieces across the targets; what is over goes to the first order
    const split = new Map<(typeof targets)[number], number>();
    let left = good;
    for (const t of targets) {
      if (left <= 0) break;
      const n = Math.min(left, t.room);
      if (n > 0) split.set(t, n);
      left -= n;
    }
    const firstOrder = targets.find((t) => t.kind === 'order');
    if (left > 0 && firstOrder) {
      split.set(firstOrder, (split.get(firstOrder) ?? 0) + left);
      left = 0;
    }
    if (bad > 0 && firstOrder && !split.has(firstOrder) && ![...split.keys()].some((t) => t.kind === 'order')) split.set(firstOrder, 0);

    const counted: { orderRef: string; client: string; qty: number; kind: string }[] = [];
    let orderGood = 0;
    let badLeft = bad;
    let shelfMessage = '';
    const source = getRestockSource();
    for (const [t, qty] of split) {
      if (t.kind === 'order') {
        await this.core.recordHarvest({
          tenantId,
          orderLineId: t.orderLineId!,
          good: qty,
          bad: badLeft,
          badReason: badLeft ? badReason : '',
          locationId: job.locationId,
          harvestedBy: userId,
          harvestedAt: now,
          printerId: job.printerId,
          printJobId: job._id,
        });
        badLeft = 0;
        orderGood += qty;
      } else if (qty > 0) {
        if (source.connected) {
          await source.addShelfHarvest(tenantId, {
            itemId: String(job.itemId),
            variant: job.variant,
            locationId: job.locationId ? String(job.locationId) : undefined,
            pieces: qty,
            refType: 'printJob',
            refId: String(job._id),
            by: userId,
            at: now,
          });
        } else {
          shelfMessage = 'Shelf not connected: the pieces are confirmed on the job but not added to shelf stock';
        }
      }
      if (qty > 0) counted.push({ orderRef: t.orderRef, client: t.client, qty, kind: t.kind });
      if (row && qty > 0) {
        const a = row.allocations.find((x) => (t.kind === 'shelf' ? x.kind === 'shelf' && x.restockId === t.restockId : String(x.orderLineId) === t.orderLineId));
        if (a) a.printed += qty;
      }
    }
    if (row) {
      row.printedPieces += good;
      row.status = rowStatus({ pieces: row.pieces, printedPieces: row.printedPieces, status: row.status === 'failed' ? 'planned' : row.status });
      row.markModified('allocations');
      await row.save();
    }

    job.good = good;
    job.bad = bad;
    job.badReason = bad > 0 ? badReason : '';
    job.harvestedBy = new Types.ObjectId(userId);
    job.harvestedAt = now;
    job.orderGood = orderGood;
    // Filament: good pieces are used, bad pieces are waste
    const lean = job.toObject() as Lean<PrintJob>;
    const used = await this.logFilament(tenantId, lean, good, 'used', 'printJob', userId);
    const waste = await this.logFilament(tenantId, lean, bad, 'waste', 'harvest', userId);
    job.gramsUsed = used.grams + waste.grams;
    job.filament = used.state === 'no_line' || waste.state === 'no_line' ? 'no_line' : used.state || waste.state;
    await job.save();
    return {
      ok: true,
      counted,
      /** Good pieces that had no open order or shelf row to go to. */
      extra: left,
      shelf: shelfMessage,
      filament: job.filament,
      planRow: row ? { id: String(row._id), printedPieces: row.printedPieces, pieces: row.pieces, status: row.status, next: nextAllocation(row) ? 'more' : 'done' } : null,
    };
  }

  /** Optional reason on a failed job. */
  async setFailureReason(tenantId: Oid, jobId: string, reason: string) {
    const job = await this.core.find(this.jobs, tenantId, jobId, 'Job');
    if (job.result !== 'failed') throw new BadRequestException('Only a failed job takes a failure reason');
    job.failureReason = reason;
    await job.save();
    return { ok: true };
  }

  /** A job that ended unseen: a person who saw the plate says how it ended. */
  async setResult(tenantId: Oid, jobId: string, result: 'done' | 'failed', stoppedAtPct?: number) {
    const job = await this.core.find(this.jobs, tenantId, jobId, 'Job');
    if (job.result !== 'unknown') throw new BadRequestException('Only a job with an unknown end can be set by hand');
    job.result = result;
    if (result === 'failed' && stoppedAtPct !== undefined) job.stoppedAtPct = stoppedAtPct;
    await job.save();
    await this.linkJob(tenantId, job._id);
    return { ok: true };
  }

  /* ================= weekly review ================= */

  /** Monday's review: harvests nobody confirmed, last week's jobs per printer, and whether it is done. */
  async review(tenantId: Oid, now = new Date()) {
    const week = mondayOf(dayOf(now));
    const lastWeek = addDays(week, -7);
    const [board, marker, lastJobs, printers] = await Promise.all([
      this.harvestBoard(tenantId, now),
      this.reviews.findOne({ tenantId, weekStart: week }).lean(),
      this.jobs.find({ tenantId, startedAt: { $gte: lastWeek, $lt: week }, result: { $ne: 'printing' } }).select('printerId result minutes').lean(),
      this.plan.printers.find({ tenantId }).sort({ name: 1 }).select('name').lean(),
    ]);
    const idle = await this.idle.summary(tenantId, ymd(lastWeek), ymd(addDays(lastWeek, 6)), now);
    /** Idle fields are sent only when something was actually observed last week. */
    const watched = idle.total.idleHours !== null;
    const idleOf = new Map(idle.printers.filter((p) => p.idleHours !== null).map((p) => [p.printerId, p]));
    const by = marker?.doneBy ? await this.core.users.findOne({ tenantId, _id: marker.doneBy }).select('name').lean() : null;
    return {
      week: ymd(week),
      done: !!marker,
      doneAt: marker?.doneAt ?? null,
      doneBy: by?.name ?? '',
      unconfirmed: [...board.ready, ...board.unconfirmed],
      badReasons: board.badReasons,
      /** "Close last week": finished and failed jobs, busy hours and observed idle time per printer. */
      lastWeek: {
        week: ymd(lastWeek),
        ...(watched ? { idle: idle.total } : {}),
        printers: printers
          .map((p) => {
            const mine = lastJobs.filter((j) => String(j.printerId) === String(p._id));
            return {
              printerId: String(p._id),
              printer: p.name,
              done: mine.filter((j) => j.result === 'done').length,
              failed: mine.filter((j) => j.result === 'failed').length,
              unknown: mine.filter((j) => j.result === 'unknown').length,
              busyHours: Math.round(mine.reduce((s, j) => s + j.minutes, 0) / 6) / 10,
              /** null when this printer was never observed that week. */
              ...(watched ? { idle: idleOf.get(String(p._id)) ?? null } : {}),
            };
          })
          .filter((p) => p.done + p.failed + p.unknown > 0 || !!p.idle),
      },
    };
  }

  async reviewDone(tenantId: Oid, userId: string, now = new Date()) {
    const week = mondayOf(dayOf(now));
    const leftUnconfirmed = await this.jobs.countDocuments({ tenantId, result: 'done', harvestedAt: null });
    await this.reviews.updateOne(
      { tenantId, weekStart: week },
      { $set: { doneAt: now, doneBy: new Types.ObjectId(userId), leftUnconfirmed }, $setOnInsert: { tenantId, weekStart: week } },
      { upsert: true },
    );
    return { ok: true, week: ymd(week), leftUnconfirmed };
  }
}
