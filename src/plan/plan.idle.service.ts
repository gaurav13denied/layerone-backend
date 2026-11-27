import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { FARM_TZ, dayOf, weekStart as mondayOf } from '../orders/orders.core.js';
import { PrinterAccount } from '../printers/printers.schemas.js';
import {
  COUNTER,
  DEFAULT_HOURS,
  type DayCounters,
  IDLE_KINDS,
  type IdleFigures,
  type IdleKind,
  type WatchMode,
  idleFigures,
  instantAt,
  modeOf,
  observe,
  secondsOf,
  workingSpans,
} from './plan.idle.js';
import { IdleDay, IdlePeriod, PlanRow, PrintJob, PrinterWatch } from './plan.schemas.js';
import { PlanService, locationOfPrinter } from './plan.service.js';

type Oid = Types.ObjectId;

/** What the watcher already read about a printer. */
export interface WatchedPrinter {
  _id: Oid;
  tenantId: Oid;
  accountId?: Oid | null;
  location?: string;
  status?: { state?: string; updatedAt?: Date | null } | null;
}

export interface PrinterIdle extends IdleFigures {
  printerId: string;
  printer: string;
  active: boolean;
}

const FREE = ['idle', 'harvest'];

/**
 * Records idle time as the job watcher looks at the printers, and adds it up
 * for the Production report and the weekly review. The rules are in
 * plan.idle.ts.
 */
@Injectable()
export class IdleService {
  constructor(
    private readonly plan: PlanService,
    @InjectModel(PrinterWatch.name) readonly watches: Model<PrinterWatch>,
    @InjectModel(IdlePeriod.name) readonly periods: Model<IdlePeriod>,
    @InjectModel(IdleDay.name) readonly days: Model<IdleDay>,
    @InjectModel(PrintJob.name) private readonly jobs: Model<PrintJob>,
    @InjectModel(PlanRow.name) private readonly rows: Model<PlanRow>,
    @InjectModel(PrinterAccount.name) private readonly accounts: Model<PrinterAccount>,
  ) {}

  /* ================= recording ================= */

  /** One look at these printers at `now`. */
  async record(printers: WatchedPrinter[], now: Date) {
    const byTenant = new Map<string, WatchedPrinter[]>();
    for (const p of printers) {
      const k = String(p.tenantId);
      byTenant.set(k, [...(byTenant.get(k) ?? []), p]);
    }
    for (const list of byTenant.values()) await this.recordFarm(list[0].tenantId, list, now);
  }

  private async recordFarm(tenantId: Oid, printers: WatchedPrinter[], now: Date) {
    const ids = printers.map((p) => p._id);
    const free = printers.filter((p) => FREE.includes(p.status?.state ?? 'idle')).map((p) => p._id);
    const [watches, accounts, planned, cleared] = await Promise.all([
      this.watches.find({ tenantId, printerId: { $in: ids } }).lean(),
      this.accounts.find({ tenantId }).select('connection').lean(),
      this.plannedPrinters(tenantId, free, now),
      this.clearedPlates(tenantId, printers.filter((p) => p.status?.state === 'harvest').map((p) => p._id), now),
    ]);
    const watchOf = new Map(watches.map((w) => [String(w.printerId), w]));
    const connection = new Map(accounts.map((a) => [String(a._id), a.connection]));
    let locations: Awaited<ReturnType<PlanService['core']['locations']>> | null = null;

    for (const p of printers) {
      const id = String(p._id);
      const mode = modeOf(
        {
          state: p.status?.state ?? 'idle',
          manual: !p.accountId || connection.get(String(p.accountId)) === 'manual',
          statusAt: p.status?.updatedAt ?? null,
          workPlanned: planned.has(id),
          plateCleared: cleared.has(id),
        },
        now,
      );
      const prev = watchOf.get(id) ?? null;
      const step = observe(prev && { observedAt: prev.observedAt, mode: prev.mode as WatchMode }, mode, now);
      if (!step.save) continue;
      // Claim the stretch before writing it: if two servers watch at once (during a deploy)
      // only one moves the cursor, and after a crash a stretch is lost rather than counted twice.
      if (!(await this.claim(tenantId, p._id, prev?.observedAt ?? null, mode, now)) || !step.observed) continue;
      locations ??= await this.plan.core.locations(tenantId);
      const location = locationOfPrinter(p, locations);
      for (const s of workingSpans(step.observed.from, step.observed.to, location ?? DEFAULT_HOURS, FARM_TZ)) {
        const seconds = secondsOf([s]);
        await this.days.updateOne(
          { tenantId, printerId: p._id, day: s.day },
          {
            $inc: { [COUNTER[step.observed.mode]]: seconds },
            $setOnInsert: { date: new Date(`${s.day}T00:00:00.000Z`) },
          },
          { upsert: true },
        );
        if (!(IDLE_KINDS as readonly string[]).includes(step.observed.mode)) continue;
        const kind = step.observed.mode as IdleKind;
        // carry the period on when this stretch starts exactly where it stopped
        const grown = await this.periods.updateOne({ tenantId, printerId: p._id, kind, to: s.from }, { $set: { to: s.to }, $inc: { seconds } });
        if (!grown.matchedCount) {
          await this.periods.create({ tenantId, printerId: p._id, locationId: location?._id ?? null, kind, from: s.from, to: s.to, seconds });
        }
      }
    }
  }

  private async claim(tenantId: Oid, printerId: Oid, before: Date | null, mode: WatchMode, now: Date): Promise<boolean> {
    if (before) {
      const res = await this.watches.updateOne({ tenantId, printerId, observedAt: before }, { $set: { observedAt: now, mode } });
      return res.matchedCount === 1;
    }
    try {
      await this.watches.create({ tenantId, printerId, observedAt: now, mode });
      return true;
    } catch (e) {
      if ((e as { code?: number }).code === 11000) return false;
      throw e;
    }
  }

  /** Printers that this week's published plan still has work for (the same rule as "Next job"). */
  private async plannedPrinters(tenantId: Oid, printerIds: Oid[], now: Date): Promise<Set<string>> {
    if (!printerIds.length) return new Set();
    const week = await this.plan.publishedWeek(tenantId, mondayOf(dayOf(now)));
    if (!week) return new Set();
    const rows = await this.rows.find({ tenantId, weekId: week._id, printerId: { $in: printerIds } }).select('printerId status pieces printedPieces').lean();
    return new Set(rows.filter((r) => r.status !== 'done' && r.printedPieces < r.pieces).map((r) => String(r.printerId)));
  }

  /** Of the printers showing "finished", those whose newest finished plate has been confirmed. */
  private async clearedPlates(tenantId: Oid, printerIds: Oid[], now: Date): Promise<Set<string>> {
    const out = new Set<string>();
    for (const printerId of printerIds) {
      const job = await this.jobs.findOne({ tenantId, printerId, result: 'done' }).sort({ endedAt: -1 }).select('harvestedAt').lean();
      if (job?.harvestedAt && job.harvestedAt.getTime() <= now.getTime()) out.add(String(printerId));
    }
    return out;
  }

  /* ================= adding up ================= */

  /**
   * Idle figures per printer for the farm days `from`..`to` (both included),
   * with how much of the working time was observed.
   */
  async summary(tenantId: Oid, from: string, to: string, now = new Date()) {
    const [printers, days, locations] = await Promise.all([
      this.plan.printers.find({ tenantId }).sort({ name: 1 }).select('name location active createdAt').lean(),
      this.days.find({ tenantId, day: { $gte: from, $lte: to } }).lean(),
      this.plan.core.locations(tenantId),
    ]);
    const byPrinter = new Map<string, typeof days>();
    for (const d of days) {
      const k = String(d.printerId);
      byPrinter.set(k, [...(byPrinter.get(k) ?? []), d]);
    }
    const start = instantAt(from, 0, FARM_TZ);
    const end = new Date(Math.min(now.getTime(), instantAt(to, 1440, FARM_TZ).getTime()));
    const cache = new Map<string, number>();
    const workingSec = (printer: { location?: string; createdAt?: Date }) => {
      const hours = locationOfPrinter(printer, locations) ?? DEFAULT_HOURS;
      // a printer offers no hours before it was added
      const since = new Date(Math.max(start.getTime(), printer.createdAt?.getTime() ?? 0));
      const key = `${hours.opensAt}|${hours.closesAt}|${since.getTime()}`;
      let n = cache.get(key);
      if (n === undefined) cache.set(key, (n = secondsOf(workingSpans(since, end, hours, FARM_TZ))));
      return n;
    };
    let allWorking = 0;
    const list: PrinterIdle[] = [];
    for (const p of printers) {
      const mine: Partial<DayCounters>[] = byPrinter.get(String(p._id)) ?? [];
      if (!p.active && !mine.length) continue;
      const offered = p.active ? workingSec(p as never) : 0;
      // observations can reach back before today's working-hour settings or the printer's record: never show over 100%
      const sec = Math.max(offered, secondsOfDays(mine));
      allWorking += sec;
      list.push({ printerId: String(p._id), printer: p.name, active: p.active, ...idleFigures(mine, sec) });
    }
    const listed = new Set(list.map((l) => l.printerId));
    return { total: idleFigures(days.filter((d) => listed.has(String(d.printerId))), allWorking), printers: list };
  }

  /** The newest idle periods, optionally of one printer. */
  async recent(tenantId: Oid, printerId?: Oid, limit = 100) {
    const [list, printers] = await Promise.all([
      this.periods.find({ tenantId, ...(printerId ? { printerId } : {}) }).sort({ to: -1 }).limit(limit).lean(),
      this.plan.printers.find({ tenantId }).select('name').lean(),
    ]);
    const name = new Map(printers.map((p) => [String(p._id), p.name]));
    return list.map((p) => ({
      id: String(p._id),
      printerId: String(p.printerId),
      printer: name.get(String(p.printerId)) ?? 'Removed printer',
      kind: p.kind,
      from: p.from,
      to: p.to,
      minutes: Math.round(p.seconds / 60),
    }));
  }
}

function secondsOfDays(days: Partial<DayCounters>[]) {
  return days.reduce(
    (s, d) => s + (d.busySec ?? 0) + (d.harvestWaitSec ?? 0) + (d.idlePlannedSec ?? 0) + (d.idleUnplannedSec ?? 0) + (d.failedSec ?? 0) + (d.offlineSec ?? 0),
    0,
  );
}
