import { Injectable } from '@nestjs/common';
import { Types } from 'mongoose';
import { fromPaise, toPaise } from '../billing/billing.calc.js';
import { BillingService, payState } from '../billing/billing.service.js';
import { FilamentService } from '../filament/filament.service.js';
import { OrdersCore, dayOf, displayRef, itemLabel, ymd } from '../orders/orders.core.js';
import { OrdersSummaryService } from '../orders/orders.summary.js';
import { DEFAULT_HOURS_PER_DAY } from '../plan/plan.generator.js';
import { IdleService } from '../plan/plan.idle.service.js';
import { STALE_STATUS_MINUTES } from '../plan/plan.idle.js';
import { PlanService } from '../plan/plan.service.js';
import { CHANNEL_LABEL } from '../shop/shop.schemas.js';
import { ShopService } from '../shop/shop.service.js';
import {
  type Column,
  DAY_MS,
  type OnTime,
  type Range,
  type Table,
  addDaysYmd,
  avg,
  avgGapDays,
  dayIn,
  daysOf,
  farmDayOf,
  monthLabel,
  monthsOf,
  onTimeOf,
  onTimeStats,
  pct,
  rangeOf,
  resolveRange,
  resolveWeek,
  round1,
  round2,
  stockTurns,
  sum,
  usePct,
  weeksOf,
} from './reports.calc.js';

type Oid = Types.ObjectId;

/** The nine internal reports, and the module each one's data belongs to. */
export const REPORTS = {
  digest: { name: 'Weekly digest', modules: [] as string[] },
  production: { name: 'Production', modules: ['printing'] },
  orders: { name: 'Orders', modules: ['orders'] },
  online: { name: 'Online', modules: ['online_orders'] },
  clients: { name: 'Clients', modules: ['orders'] },
  money: { name: 'Money', modules: ['billing'] },
  filament: { name: 'Filament', modules: ['filament'] },
  delivery: { name: 'Delivery', modules: ['delivery'] },
  'plan-accuracy': { name: 'Plan accuracy', modules: ['plan'] },
} as const;
export type ReportName = keyof typeof REPORTS;
export const REPORT_NAMES = Object.keys(REPORTS) as ReportName[];

export interface Unavailable {
  available: false;
  /** The module that is switched off for the farm. */
  module: string;
  reason: string;
}
const MODULE_NAME: Record<string, string> = {
  orders: 'Orders',
  online_orders: 'Online orders',
  plan: 'Weekly plan',
  printing: 'Printing',
  filament: 'Filament',
  delivery: 'Stock & delivery',
  billing: 'Billing',
};
const off = (module: string): Unavailable => ({
  available: false,
  module,
  reason: `${MODULE_NAME[module] ?? module} is not on your plan, so there is nothing to report here.`,
});

export interface Report {
  report: ReportName;
  name: string;
  available: true;
  range: { from: string; to: string };
  kpis: Record<string, unknown>;
  charts: Record<string, unknown>;
  table: Table;
  /** What a figure means, or why one cannot be worked out. */
  notes: string[];
}
export type ReportResult = Report | ({ report: ReportName; name: string } & Unavailable);

const col = (key: string, label: string, type: Column['type'] = 'text'): Column => ({ key, label, type });
const id = (v: unknown) => String(v);
const hours = (minutes: number) => round1(minutes / 60);
const ymdN = (d: Date | null | undefined) => (d ? ymd(d) : null);

/**
 * Every internal report, worked out from records on each request. Nothing here
 * is stored. Figures another area already computes are taken from that area's
 * service (five markers, paid state, late parcels, filament usage) so a number
 * never has two definitions.
 */
@Injectable()
export class ReportsService {
  constructor(
    readonly core: OrdersCore,
    private readonly ordersSummary: OrdersSummaryService,
    private readonly billing: BillingService,
    private readonly plan: PlanService,
    private readonly filament: FilamentService,
    private readonly shop: ShopService,
    private readonly idle: IdleService,
  ) {}

  today(): string {
    return ymd(dayOf(new Date()));
  }

  async modules(tenantId: Oid): Promise<Set<string>> {
    const t = await this.core.tenants.findById(tenantId).select('modules').lean();
    return new Set(t?.modules ?? []);
  }

  /** Runs one report by name. */
  async run(tenantId: Oid, name: ReportName, q: { from?: string; to?: string; week?: string }): Promise<ReportResult> {
    const on = await this.modules(tenantId);
    const meta = REPORTS[name];
    const missing = meta.modules.find((m) => !on.has(m));
    if (missing) return { report: name, name: meta.name, ...off(missing) };
    const today = this.today();
    const range = name === 'digest' ? resolveWeek(q.week, today) : resolveRange(q.from, q.to, today);
    const body = await this.build(tenantId, name, range, on, today);
    return { report: name, name: meta.name, available: true, range: { from: range.from, to: range.to }, ...body };
  }

  private build(t: Oid, name: ReportName, r: Range, on: Set<string>, today: string): Promise<Omit<Report, 'report' | 'name' | 'available' | 'range'>> {
    switch (name) {
      case 'digest':
        return this.digest(t, r, on, today);
      case 'production':
        return this.production(t, r, today);
      case 'orders':
        return this.orders(t, r, today);
      case 'online':
        return this.online(t, r, today);
      case 'clients':
        return this.clients(t, r, on);
      case 'money':
        return this.money(t, r);
      case 'filament':
        return this.filamentReport(t, r);
      case 'delivery':
        return this.delivery(t, r);
      case 'plan-accuracy':
        return this.planAccuracy(t, r);
    }
  }

  /* ====================================================================== */
  /* Shared building blocks                                                 */
  /* ====================================================================== */

  /**
   * Good pieces confirmed per farm day: order harvest records, plus the good
   * pieces a print job sent to the shelf or to no order. The same rule as the
   * Home production chart (PlanSummaryService).
   */
  async printedByDay(t: Oid, r: Range): Promise<Map<string, number>> {
    const when = { $gte: r.start, $lt: r.end };
    const [harvests, jobs] = await Promise.all([
      this.core.harvests.find({ tenantId: t, harvestedAt: when }).select('good harvestedAt').lean(),
      this.plan.jobs.find({ tenantId: t, harvestedAt: when }).select('good orderGood harvestedAt').lean(),
    ]);
    const out = new Map<string, number>();
    const add = (at: Date | null, n: number) => {
      if (!at || n <= 0) return;
      const d = farmDayOf(at);
      out.set(d, (out.get(d) ?? 0) + n);
    };
    for (const h of harvests) add(h.harvestedAt, h.good);
    for (const j of jobs) add(j.harvestedAt, (j.good ?? 0) - j.orderGood);
    return out;
  }

  /** Planned pieces of the published plan of each week (Monday "YYYY-MM-DD" -> pieces and rows). */
  private async plannedByWeek(t: Oid, mondays: string[]) {
    const weeks = await this.plan.weeks
      .find({ tenantId: t, status: 'published', weekStart: { $in: mondays.map((m) => new Date(`${m}T00:00:00.000Z`)) } })
      .select('weekStart capacityUsedPct')
      .lean();
    const rows = weeks.length
      ? await this.plan.rows
          .find({ tenantId: t, weekId: { $in: weeks.map((w) => w._id) } })
          .select('weekId itemId variant pieces printedPieces days status carriedCount')
          .lean()
      : [];
    return new Map(
      weeks.map((w) => {
        const mine = rows.filter((x) => id(x.weekId) === id(w._id));
        return [ymd(w.weekStart), { rows: mine, planned: sum(mine.map((x) => sum(x.days ?? []))) }] as const;
      }),
    );
  }

  /**
   * Orders due inside the range with whether each was delivered in full on or
   * before its due date. Draft, cancelled and short-closed orders are left out.
   * An order's delivery day is the day its last piece was delivered.
   */
  async dueOrders(t: Oid, r: Range, today: string, clientId?: Oid) {
    const orders = await this.core.orders
      .find({
        tenantId: t,
        dueDate: { $gte: r.fromDay, $lte: r.toDay },
        status: { $nin: ['draft', 'cancelled', 'short_closed'] },
        ...(clientId ? { clientId } : {}),
      })
      .sort({ dueDate: 1, number: 1 })
      .lean();
    const done = await this.deliveredOn(t, orders.map((o) => o._id));
    return orders.map((o) => {
      const deliveredOn = done.get(id(o._id)) ?? null;
      return { order: o, deliveredOn, state: onTimeOf(ymd(o.dueDate), deliveredOn, today) };
    });
  }

  /**
   * The day each of these orders was delivered in full (every line's delivered
   * pieces ≥ ordered, by the same markers Orders shows), or nothing when it
   * is not there yet.
   */
  async deliveredOn(t: Oid, orderIds: Oid[]): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    if (!orderIds.length) return out;
    const { lines, numbers, linesByOrder } = await this.core.orderNumbers(t, orderIds);
    const full = orderIds.filter((o) => {
      const mine = linesByOrder.get(id(o)) ?? [];
      return mine.length > 0 && mine.every((l) => numbers.get(id(l._id))!.delivered >= numbers.get(id(l._id))!.ordered);
    });
    if (!full.length) return out;
    const fullSet = new Set(full.map(id));
    const fullLines = lines.filter((l) => fullSet.has(id(l.orderId)));
    const pLines = await this.core.parcelLines
      .find({ tenantId: t, orderLineId: { $in: fullLines.map((l) => l._id) } })
      .select('orderLineId parcelId')
      .lean();
    const parcels = await this.core.parcels
      .find({ tenantId: t, _id: { $in: [...new Set(pLines.map((p) => id(p.parcelId)))] }, deliveryStatus: 'delivered' })
      .select('deliveredOn')
      .lean();
    const when = new Map(parcels.map((p) => [id(p._id), p.deliveredOn]));
    const orderOfLine = new Map(fullLines.map((l) => [id(l._id), id(l.orderId)]));
    for (const pl of pLines) {
      const d = when.get(id(pl.parcelId));
      const o = orderOfLine.get(id(pl.orderLineId));
      if (!d || !o) continue;
      const day = ymd(d);
      if (!out.has(o) || day > out.get(o)!) out.set(o, day);
    }
    return out;
  }

  /** Ready and sent bills dated inside the range (the bills that count as billed everywhere in Billing). */
  private billsIn(t: Oid, r: Range) {
    return this.billing.bills
      .find({ tenantId: t, status: { $in: ['ready', 'sent'] }, building: { $ne: true }, date: { $gte: r.fromDay, $lte: r.toDay } })
      .select('clientId number date dueOn total status')
      .sort({ date: 1, fy: 1, seq: 1 })
      .lean();
  }

  /* ====================================================================== */
  /* Weekly digest                                                          */
  /* ====================================================================== */

  /** The numbers the dashboard and the digest share for one Monday–Sunday week. */
  async weekNumbers(t: Oid, r: Range, on: Set<string>, today: string) {
    const [planned, printedMap, due, bills, usage] = await Promise.all([
      on.has('plan') ? this.plannedByWeek(t, [r.from]) : null,
      on.has('plan') ? this.printedByDay(t, r) : null,
      on.has('orders') ? this.dueOrders(t, r, today) : null,
      on.has('billing') ? this.billing.ensureBillsForDeliveredParcels(t).then(() => this.billsIn(t, r)) : null,
      on.has('filament') ? this.filament.usageTotals(t, r.start, r.end) : null,
    ]);
    const week = planned?.get(r.from) ?? null;
    const printed = printedMap ? sum([...printedMap.values()]) : 0;
    const stats = due ? onTimeStats(due.map((d) => d.state)) : null;
    return {
      plan: planned
        ? {
            available: true as const,
            published: !!week,
            planned: week?.planned ?? 0,
            printed,
            pct: week ? pct(printed, week.planned) : null,
            days: daysOf(r).map((day, i) => ({ day, planned: week ? sum(week.rows.map((x) => x.days?.[i] ?? 0)) : 0, printed: printedMap!.get(day) ?? 0 })),
          }
        : off('plan'),
      orders: stats ? { available: true as const, due: due!.length, ...stats } : off('orders'),
      billing: bills
        ? { available: true as const, bills: bills.length, billed: fromPaise(sum(bills.map((b) => toPaise(b.total)))) }
        : off('billing'),
      filament: usage ? { available: true as const, ...usage } : off('filament'),
      due: due ?? [],
    };
  }

  private async digest(t: Oid, r: Range, on: Set<string>, today: string) {
    const [n, names] = await Promise.all([this.weekNumbers(t, r, on, today), this.core.names(t)]);
    const rows: Table['rows'] = [];
    if (n.plan.available) {
      rows.push(
        { section: 'Printed vs plan', measure: 'Planned pieces', value: n.plan.planned, detail: n.plan.published ? 'Published plan' : 'No plan was published for this week' },
        { section: 'Printed vs plan', measure: 'Printed pieces', value: n.plan.printed, detail: n.plan.pct === null ? '' : `${n.plan.pct}% of plan` },
      );
    }
    if (n.orders.available) {
      rows.push(
        { section: 'Orders on time', measure: 'Orders due this week', value: n.orders.due, detail: '' },
        { section: 'Orders on time', measure: 'Delivered on or before the due date', value: n.orders.onTime, detail: n.orders.pct === null ? '' : `${n.orders.pct}%` },
        { section: 'Orders on time', measure: 'Late', value: n.orders.late, detail: n.due.filter((d) => d.state === 'late').map((d) => `${names.client.get(id(d.order.clientId)) ?? ''} ${displayRef(d.order)}`).join('; ') },
      );
    }
    if (n.billing.available) rows.push({ section: 'Billed', measure: 'Bills dated this week', value: n.billing.bills, detail: `Total ₹${n.billing.billed.toFixed(2)}` });
    if (n.filament.available) {
      rows.push(
        { section: 'Filament', measure: 'Used (kg)', value: n.filament.usedKg, detail: '' },
        { section: 'Filament', measure: 'Wasted (kg)', value: n.filament.wasteKg, detail: `${n.filament.wastePct}% waste` },
      );
    }
    const { due: _due, ...kpis } = n;
    void _due;
    return {
      kpis: { ...kpis, weekStart: r.from, weekEnd: r.to, completed: r.to < today },
      charts: { days: n.plan.available ? n.plan.days : [] },
      table: { columns: [col('section', 'Section'), col('measure', 'Measure'), col('value', 'Value', 'number'), col('detail', 'Detail')], rows },
      notes: [
        'Printed counts every good piece confirmed at harvest in the week. Planned is the published plan for that week.',
        'An order is on time when its last piece was delivered on or before its due date; an order that is past due and not fully delivered counts as late.',
        'Billed is the total of ready and sent bills dated in the week. Waste is wasted kg as a share of everything that left the spool.',
      ],
    };
  }

  /* ====================================================================== */
  /* Production                                                             */
  /* ====================================================================== */

  private async production(t: Oid, r: Range, today: string) {
    const [jobs, printers, names, waiting, idle] = await Promise.all([
      this.plan.jobs.find({ tenantId: t, startedAt: { $gte: r.start, $lt: r.end }, result: { $ne: 'printing' } }).lean(),
      this.plan.printers.find({ tenantId: t }).sort({ name: 1 }).select('name model active').lean(),
      this.core.names(t),
      this.plan.jobs.countDocuments({ tenantId: t, result: 'done', harvestedAt: null }),
      this.idle.summary(t, r.from, r.to),
    ]);
    /** False when the watcher saw nothing in the range: then no idle figure is shown at all. */
    const watched = idle.total.idleHours !== null;
    const idleOf = new Map(idle.printers.map((p) => [p.printerId, p]));
    // a day that has not come yet offers no hours
    const elapsedDays = daysOf(r).filter((d) => d <= today).length;
    const perPrinterAvailable = elapsedDays * DEFAULT_HOURS_PER_DAY;
    const waitOf = (j: (typeof jobs)[number]) =>
      j.result === 'done' && j.endedAt && j.harvestedAt ? Math.max(0, j.harvestedAt.getTime() - j.endedAt.getTime()) / 3_600_000 : null;

    const rows = printers
      .map((p) => {
        const mine = jobs.filter((j) => id(j.printerId) === id(p._id));
        const busy = hours(sum(mine.map((j) => Math.max(0, j.minutes))));
        const waits = mine.map(waitOf).filter((w): w is number => w !== null);
        return {
          printer: p.name,
          model: p.model,
          active: p.active,
          jobs: mine.length,
          done: mine.filter((j) => j.result === 'done').length,
          failed: mine.filter((j) => j.result === 'failed').length,
          unknown: mine.filter((j) => j.result === 'unknown').length,
          busyHours: busy,
          availableHours: perPrinterAvailable,
          usePct: usePct(busy, perPrinterAvailable),
          harvestWaitHours: round1(sum(waits)),
          // idle columns only when something was observed in the range; null = this printer was not
          ...(watched
            ? {
                idleWaitingHours: idleOf.get(id(p._id))?.waitingToHarvestHours ?? null,
                idlePlannedHours: idleOf.get(id(p._id))?.idleWorkPlannedHours ?? null,
                idleNothingHours: idleOf.get(id(p._id))?.idleNothingPlannedHours ?? null,
                observedPct: idleOf.get(id(p._id))?.observedPct ?? null,
              }
            : {}),
        };
      })
      .filter((p) => p.active || p.jobs > 0 || p.idleWaitingHours != null);

    const failed = jobs.filter((j) => j.result === 'failed');
    const tally = (keys: string[]) => {
      const m = new Map<string, number>();
      for (const k of keys) m.set(k, (m.get(k) ?? 0) + 1);
      return [...m].map(([label, count]) => ({ label, count })).sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));
    };
    const printerName = new Map(printers.map((p) => [id(p._id), p.name]));
    const itemOf = (j: (typeof jobs)[number]) => (j.itemId ? itemLabel(names.item.get(id(j.itemId)) ?? 'Item', j.variant) : 'Not linked to an item');
    const waits = jobs.map(waitOf).filter((w): w is number => w !== null);
    const busyHours = round1(sum(rows.map((p) => p.busyHours)));
    const availableHours = sum(rows.filter((p) => p.active).map((p) => p.availableHours));
    const done = jobs.filter((j) => j.result === 'done').length;
    const byDay = daysOf(r).map((day) => {
      const mine = jobs.filter((j) => farmDayOf(j.startedAt) === day);
      return {
        day,
        busyHours: hours(sum(mine.map((j) => Math.max(0, j.minutes)))),
        done: mine.filter((j) => j.result === 'done').length,
        failed: mine.filter((j) => j.result === 'failed').length,
      };
    });
    return {
      kpis: {
        printers: rows.filter((p) => p.active).length,
        jobs: jobs.length,
        done,
        failed: failed.length,
        unknown: jobs.filter((j) => j.result === 'unknown').length,
        failurePct: pct(failed.length, done + failed.length),
        busyHours,
        availableHours,
        usePct: usePct(busyHours, availableHours),
        availableHoursPerDay: DEFAULT_HOURS_PER_DAY,
        harvestWaitHours: round1(sum(waits)),
        avgHarvestWaitHours: avg(waits),
        harvestsConfirmed: waits.length,
        waitingNow: waiting,
        /** Observed idle time inside working hours; null (not zero) when nothing was observed. */
        idleHours: idle.total.idleHours,
        idleNothingPlannedHours: idle.total.idleNothingPlannedHours,
        ...(watched
          ? {
              waitingToHarvestHours: idle.total.waitingToHarvestHours,
              idleWorkPlannedHours: idle.total.idleWorkPlannedHours,
              observedHours: idle.total.observedHours,
              offlineHours: idle.total.offlineHours,
              workingHours: idle.total.workingHours,
              observedPct: idle.total.observedPct,
            }
          : {}),
      },
      charts: {
        byDay,
        failuresByPrinter: tally(failed.map((j) => printerName.get(id(j.printerId)) ?? 'Removed printer')),
        failuresByItem: tally(failed.map(itemOf)),
        failuresByReason: tally(failed.map((j) => j.failureReason || 'No reason given')),
        ...(watched
          ? {
              idleByKind: [
                { label: 'Waiting to be harvested', count: idle.total.waitingToHarvestHours! },
                { label: 'Idle, work planned', count: idle.total.idleWorkPlannedHours! },
                { label: 'Idle, nothing planned', count: idle.total.idleNothingPlannedHours! },
              ],
              idleByPrinter: idle.printers
                .filter((p) => p.idleHours !== null)
                .map((p) => ({
                  label: p.printer,
                  waiting: p.waitingToHarvestHours!,
                  planned: p.idleWorkPlannedHours!,
                  nothing: p.idleNothingPlannedHours!,
                  observedPct: p.observedPct,
                }))
                .sort((a, b) => b.waiting + b.planned + b.nothing - (a.waiting + a.planned + a.nothing) || a.label.localeCompare(b.label)),
            }
          : {}),
        results: [
          { label: 'Finished', count: done },
          { label: 'Failed', count: failed.length },
          { label: 'Unknown', count: jobs.filter((j) => j.result === 'unknown').length },
        ],
      },
      table: {
        columns: [
          col('printer', 'Printer'), col('model', 'Model'), col('jobs', 'Jobs', 'number'), col('done', 'Finished', 'number'), col('failed', 'Failed', 'number'),
          col('unknown', 'Unknown', 'number'), col('busyHours', 'Busy hours', 'hours'), col('availableHours', 'Available hours', 'hours'),
          col('usePct', 'Use %', 'pct'), col('harvestWaitHours', watched ? 'Finish to confirm (h)' : 'Waiting for harvest (h)', 'hours'),
          ...(watched
            ? [
                col('idleWaitingHours', 'Idle: to be harvested', 'hours'), col('idlePlannedHours', 'Idle: work planned', 'hours'),
                col('idleNothingHours', 'Idle: nothing planned', 'hours'), col('observedPct', 'Observed %', 'pct'),
              ]
            : []),
        ],
        rows: rows.map(({ active: _a, ...p }) => (void _a, p)),
      },
      notes: [
        `Printer use % = busy hours from the job log ÷ available hours. Available hours are ${DEFAULT_HOURS_PER_DAY} a day per active printer (the weekly plan's default working day) for each day of the range up to today.`,
        'Jobs are counted in the range by when they started; a job still printing is not counted.',
        'Waiting for harvest is the time from a plate finishing to a person confirming the harvest. Plates not confirmed yet are shown as "waiting now" and are not in the hours.',
        ...(watched
          ? [
              `Idle time is only what the app actually watched, inside each location's working hours. In this range it watched ${idle.total.observedPct ?? 0}% of the working hours (${idle.total.observedHours} of ${idle.total.workingHours} printer-hours); the rest is unknown and is neither busy nor idle in these figures.`,
              'Waiting to be harvested = a finished plate not yet confirmed or cleared. Idle with work planned = free while the published weekly plan still had work for that printer. Idle with nothing planned = free with no such work.',
              `Time is not watched while the server is asleep or restarting, or while a connected printer has sent no status for ${STALE_STATUS_MINUTES} minutes. Offline time (${idle.total.offlineHours} h here) is not counted as idle.`,
              'Finish to confirm counts all hours, nights included, from a plate finishing to the harvest being confirmed.',
            ]
          : [
              'Idle time with nothing planned cannot be reported yet: no printer was watched in working hours in this range, so no figure is shown rather than a guess. Idle time is recorded from the day this was switched on, while the server is awake.',
            ]),
      ],
    };
  }

  /* ====================================================================== */
  /* Orders                                                                 */
  /* ====================================================================== */

  private async orders(t: Oid, r: Range, today: string) {
    const [snapshot, due, placed, names, extras] = await Promise.all([
      this.ordersSummary.forTenant(t, 0),
      this.dueOrders(t, r, today),
      this.core.orders
        .find({ tenantId: t, orderDate: { $gte: r.fromDay, $lte: r.toDay }, status: { $nin: ['draft', 'cancelled'] } })
        .sort({ orderDate: 1, number: 1 })
        .lean(),
      this.core.names(t),
      this.extras(t, r),
    ]);
    // one row per order placed or due in the range
    const byId = new Map([...placed, ...due.map((d) => d.order)].map((o) => [id(o._id), o]));
    const all = [...byId.values()].sort((a, b) => a.orderDate.getTime() - b.orderDate.getTime() || a.number - b.number);
    const [{ totals }, deliveredOn] = await Promise.all([
      this.core.orderNumbers(t, all.map((o) => o._id)),
      this.deliveredOn(t, all.map((o) => o._id)),
    ]);
    const dueState = new Map(due.map((d) => [id(d.order._id), d.state]));
    const rows = all.map((o) => {
      const m = totals.get(id(o._id));
      const done = deliveredOn.get(id(o._id)) ?? null;
      const state: OnTime | null = dueState.get(id(o._id)) ?? (o.status === 'short_closed' ? null : onTimeOf(ymd(o.dueDate), done, today));
      return {
        order: displayRef(o),
        client: names.client.get(id(o.clientId)) ?? '',
        orderDate: ymd(o.orderDate),
        dueDate: ymd(o.dueDate),
        status: o.status,
        ordered: m?.ordered ?? 0,
        printed: m?.printed ?? 0,
        sent: m?.sent ?? 0,
        delivered: m?.delivered ?? 0,
        deliveredOn: done,
        daysToDeliver: done ? Math.round((Date.parse(`${done}T00:00:00Z`) - o.orderDate.getTime()) / DAY_MS) : null,
        onTime: state === 'on_time' ? 'On time' : state === 'late' ? 'Late' : state === 'pending' ? 'Not due yet' : '',
      };
    });
    // order-to-delivery days: orders whose last piece was delivered inside the range
    const completedInRange = await this.completedIn(t, r);
    const stats = onTimeStats(due.map((d) => d.state));
    const placedIds = new Set(placed.map((o) => id(o._id)));
    return {
      kpis: {
        openNow: snapshot.openOrders,
        atRiskNow: snapshot.atRisk,
        placed: placed.length,
        piecesOrdered: sum(all.filter((o) => placedIds.has(id(o._id))).map((o) => totals.get(id(o._id))?.ordered ?? 0)),
        due: due.length,
        onTime: stats.onTime,
        late: stats.late,
        notDueYet: stats.pending,
        onTimePct: stats.pct,
        delivered: completedInRange.length,
        avgOrderToDeliveryDays: avg(completedInRange.map((c) => c.days)),
        extrasPieces: extras.pieces,
        extrasParcels: extras.parcels,
      },
      charts: {
        placedByDay: daysOf(r).map((day) => ({ day, orders: placed.filter((o) => ymd(o.orderDate) === day).length })),
        onTime: [
          { label: 'On time', count: stats.onTime },
          { label: 'Late', count: stats.late },
          { label: 'Not due yet', count: stats.pending },
        ],
      },
      table: {
        columns: [
          col('order', 'Order'), col('client', 'Client'), col('orderDate', 'Order date', 'date'), col('dueDate', 'Due date', 'date'), col('status', 'Status'),
          col('ordered', 'Ordered', 'number'), col('printed', 'Printed', 'number'), col('sent', 'Sent', 'number'), col('delivered', 'Delivered', 'number'),
          col('deliveredOn', 'Delivered on', 'date'), col('daysToDeliver', 'Order to delivery (days)', 'days'), col('onTime', 'On time'),
        ],
        rows,
      },
      notes: [
        'Open orders and at risk are as of now. Everything else covers orders placed or due inside the range.',
        'On-time delivery % looks at orders due inside the range: delivered in full on or before the due date ÷ (on time + late). An order past its due date and not fully delivered is late; cancelled and short-closed orders are left out.',
        'Order-to-delivery days is the order date to the day the last piece was delivered, averaged over orders whose delivery finished inside the range.',
        'Extras are pieces put in a parcel that were on no open order, for parcels shipped inside the range.',
      ],
    };
  }

  /** Orders whose last piece was delivered inside the range, with order-to-delivery days. */
  private async completedIn(t: Oid, r: Range, clientId?: Oid) {
    const parcels = await this.core.parcels
      .find({ tenantId: t, deliveryStatus: 'delivered', deliveredOn: { $gte: r.fromDay, $lte: r.toDay }, ...(clientId ? { clientId } : {}) })
      .select('_id')
      .lean();
    if (!parcels.length) return [];
    const lineIds = await this.core.parcelLines.distinct('orderLineId', { tenantId: t, parcelId: { $in: parcels.map((p) => p._id) }, orderLineId: { $ne: null } });
    const orderIds = (await this.core.lines.distinct('orderId', { tenantId: t, _id: { $in: lineIds } })) as Oid[];
    const [orders, done] = await Promise.all([
      this.core.orders.find({ tenantId: t, _id: { $in: orderIds }, status: { $nin: ['draft', 'cancelled', 'short_closed'] } }).select('orderDate dueDate number ref clientId').lean(),
      this.deliveredOn(t, orderIds),
    ]);
    return orders
      .map((o) => ({ order: o, deliveredOn: done.get(id(o._id)) ?? null }))
      .filter((c): c is { order: (typeof orders)[number]; deliveredOn: string } => !!c.deliveredOn && c.deliveredOn >= r.from && c.deliveredOn <= r.to)
      .map((c) => ({ ...c, days: Math.round((Date.parse(`${c.deliveredOn}T00:00:00Z`) - c.order.orderDate.getTime()) / DAY_MS) }));
  }

  private async extras(t: Oid, r: Range) {
    const parcels = await this.core.parcels.find({ tenantId: t, shippedOn: { $gte: r.fromDay, $lte: r.toDay } }).select('_id').lean();
    if (!parcels.length) return { pieces: 0, parcels: 0 };
    const lines = await this.core.parcelLines.find({ tenantId: t, parcelId: { $in: parcels.map((p) => p._id) }, extra: true }).select('qty parcelId').lean();
    return { pieces: sum(lines.map((l) => l.qty)), parcels: new Set(lines.map((l) => id(l.parcelId))).size };
  }

  /* ====================================================================== */
  /* Online                                                                 */
  /* ====================================================================== */

  private async online(t: Oid, r: Range, today: string) {
    const [orders, channels, before, inRange] = await Promise.all([
      this.shop.orders.find({ tenantId: t, orderedAt: { $gte: r.start, $lt: r.end } }).sort({ orderedAt: 1 }).lean(),
      this.shop.channels.find({ tenantId: t }).sort({ createdAt: 1 }).lean(),
      this.shop.moves.aggregate<{ qty: number }>([{ $match: { tenantId: t, at: { $lt: r.start } } }, { $group: { _id: null, qty: { $sum: '$qty' } } }]),
      this.shop.moves.aggregate<{ _id: string; qty: number }>([
        { $match: { tenantId: t, at: { $gte: r.start, $lt: r.end } } },
        { $group: { _id: '$type', qty: { $sum: '$qty' } } },
      ]),
    ]);
    const value = (o: (typeof orders)[number]) => sum(o.lines.map((l) => l.qty * l.price));
    // the same rule as "sold this week" on Home: cancelled and returned orders earn nothing
    const earns = (o: (typeof orders)[number]) => o.status !== 'cancelled' && o.status !== 'returned';
    const dispatch = (o: (typeof orders)[number]): OnTime | null =>
      o.status === 'cancelled' ? null : onTimeOf(farmDayOf(o.dispatchBy), o.shippedAt ? farmDayOf(o.shippedAt) : null, today);
    const rows = channels
      .map((c) => {
        const mine = orders.filter((o) => id(o.channelId) === id(c._id));
        const live = mine.filter((o) => o.status !== 'cancelled');
        const d = onTimeStats(live.map(dispatch).filter((s): s is OnTime => s !== null));
        return {
          channel: c.accountName,
          kind: CHANNEL_LABEL[c.kind] ?? c.kind,
          orders: live.length,
          units: sum(live.flatMap((o) => o.lines.map((l) => l.qty))),
          revenue: round2(sum(mine.filter(earns).map(value))),
          dispatchedOnTime: d.onTime,
          dispatchedLate: d.late,
          dispatchOnTimePct: d.pct,
          cancelled: mine.filter((o) => o.status === 'cancelled').length,
          returned: mine.filter((o) => o.status === 'returned').length,
        };
      })
      .filter((c) => c.orders + c.cancelled > 0);
    const live = orders.filter((o) => o.status !== 'cancelled');
    const d = onTimeStats(live.map(dispatch).filter((s): s is OnTime => s !== null));
    const opening = before[0]?.qty ?? 0;
    const closing = opening + sum(inRange.map((m) => m.qty));
    // pack moves are negative when packed and positive when a packed order is cancelled: the net is what left
    const packed = -(inRange.find((m) => m._id === 'pack')?.qty ?? 0);
    const returnedToShelf = inRange.find((m) => m._id === 'return')?.qty ?? 0;
    const sold = Math.max(0, packed - returnedToShelf);
    return {
      kpis: {
        orders: live.length,
        revenue: round2(sum(orders.filter(earns).map(value))),
        avgOrderValue: live.filter(earns).length ? round2(sum(orders.filter(earns).map(value)) / orders.filter(earns).length) : null,
        dispatchedOnTime: d.onTime,
        dispatchedLate: d.late,
        dispatchOnTimePct: d.pct,
        cancelled: orders.length - live.length,
        returned: orders.filter((o) => o.status === 'returned').length,
        shelfSoldPieces: sold,
        shelfOpening: opening,
        shelfClosing: closing,
        shelfTurns: stockTurns(sold, opening, closing),
      },
      charts: {
        revenueByChannel: rows.map((c) => ({ label: c.channel, value: c.revenue })),
        ordersByChannel: rows.map((c) => ({ label: c.channel, count: c.orders })),
        revenueByDay: daysOf(r).map((day) => ({ day, revenue: round2(sum(orders.filter((o) => earns(o) && farmDayOf(o.orderedAt) === day).map(value))) })),
      },
      table: {
        columns: [
          col('channel', 'Channel'), col('kind', 'Type'), col('orders', 'Orders', 'number'), col('units', 'Units', 'number'), col('revenue', 'Revenue', 'money'),
          col('dispatchedOnTime', 'Dispatched on time', 'number'), col('dispatchedLate', 'Dispatched late', 'number'), col('dispatchOnTimePct', 'Dispatch on time %', 'pct'),
          col('cancelled', 'Cancelled', 'number'), col('returned', 'Returned', 'number'),
        ],
        rows,
      },
      notes: [
        'Orders are counted by when they were placed. Revenue is quantity × selling price, without cancelled and returned orders.',
        'Dispatch on time: handed to the courier on or before the dispatch-by day. An order not handed over whose day has passed is late; one still inside its time is left out.',
        'Shelf stock turns = pieces that left the shelf for orders in the range (less returns put back) ÷ the average of shelf stock at the start and end of the range. It is empty when the shelf held nothing.',
      ],
    };
  }

  /* ====================================================================== */
  /* Clients                                                                */
  /* ====================================================================== */

  private async clients(t: Oid, r: Range, on: Set<string>) {
    const billingOn = on.has('billing');
    if (billingOn) await this.billing.ensureBillsForDeliveredParcels(t);
    const [clients, orders, bills] = await Promise.all([
      this.core.clients.find({ tenantId: t }).sort({ name: 1 }).select('name active').lean(),
      this.core.orders.find({ tenantId: t, orderDate: { $gte: r.fromDay, $lte: r.toDay }, status: { $nin: ['draft', 'cancelled'] } }).lean(),
      billingOn
        ? this.billing.bills.find({ tenantId: t, status: { $in: ['ready', 'sent'] }, building: { $ne: true } }).select('clientId date dueOn total status').lean()
        : [],
    ]);
    const [{ totals }, settled] = await Promise.all([
      this.core.orderNumbers(t, orders.map((o) => o._id)),
      billingOn ? this.billing.settled(t, bills.map((b) => b._id)) : new Map(),
    ]);
    const now = dayOf(new Date());
    const rows = clients
      .map((c) => {
        const mine = orders.filter((o) => id(o.clientId) === id(c._id));
        const pieces = sum(mine.map((o) => totals.get(id(o._id))?.ordered ?? 0));
        const myBills = bills.filter((b) => id(b.clientId) === id(c._id));
        const states = myBills.map((b) => ({ b, s: payState(b, settled.get(id(b._id)), now) }));
        // days to pay: bill date to the day it was paid in full, for bills paid inside the range
        const paid = states.filter(({ s }) => s.paidOn && s.paidOn >= r.from && s.paidOn <= r.to);
        return {
          client: c.name,
          active: c.active,
          orders: mine.length,
          pieces,
          avgOrderPieces: mine.length ? round1(pieces / mine.length) : null,
          avgDaysBetweenOrders: avgGapDays(mine.map((o) => o.orderDate)),
          billed: billingOn ? fromPaise(sum(myBills.filter((b) => dayIn(r, b.date)).map((b) => toPaise(b.total)))) : null,
          avgDaysToPay: billingOn ? avg(paid.map(({ b, s }) => Math.round((Date.parse(`${s.paidOn}T00:00:00Z`) - b.date.getTime()) / DAY_MS))) : null,
          billsPaid: billingOn ? paid.length : null,
          owed: billingOn ? fromPaise(sum(states.map(({ s }) => toPaise(s.balance)))) : null,
          overdue: billingOn ? fromPaise(sum(states.filter(({ s }) => s.overdue).map(({ s }) => toPaise(s.balance)))) : null,
        };
      })
      .filter((c) => c.orders > 0 || (c.owed ?? 0) > 0 || (c.billed ?? 0) > 0 || (c.billsPaid ?? 0) > 0)
      .sort((a, b) => b.pieces - a.pieces || a.client.localeCompare(b.client));
    const payDays = rows.flatMap((c) => (c.avgDaysToPay === null ? [] : [{ days: c.avgDaysToPay, n: c.billsPaid ?? 0 }]));
    const paidBills = sum(payDays.map((p) => p.n));
    return {
      kpis: {
        clients: rows.filter((c) => c.orders > 0).length,
        orders: orders.length,
        pieces: sum(rows.map((c) => c.pieces)),
        avgOrderPieces: orders.length ? round1(sum(rows.map((c) => c.pieces)) / orders.length) : null,
        billing: billingOn,
        owed: billingOn ? round2(sum(rows.map((c) => c.owed ?? 0))) : null,
        overdue: billingOn ? round2(sum(rows.map((c) => c.overdue ?? 0))) : null,
        avgDaysToPay: billingOn && paidBills ? round1(sum(payDays.map((p) => p.days * p.n)) / paidBills) : null,
      },
      charts: {
        piecesByClient: rows.filter((c) => c.pieces > 0).slice(0, 10).map((c) => ({ label: c.client, value: c.pieces })),
        owedByClient: rows.filter((c) => (c.owed ?? 0) > 0).sort((a, b) => (b.owed ?? 0) - (a.owed ?? 0)).slice(0, 10).map((c) => ({ label: c.client, value: c.owed ?? 0 })),
      },
      table: {
        columns: [
          col('client', 'Client'), col('orders', 'Orders', 'number'), col('pieces', 'Pieces ordered', 'number'), col('avgOrderPieces', 'Average order (pieces)', 'number'),
          col('avgDaysBetweenOrders', 'Days between orders', 'days'),
          ...(billingOn
            ? [col('billed', 'Billed', 'money'), col('avgDaysToPay', 'Average days to pay', 'days'), col('owed', 'Owed now', 'money'), col('overdue', 'Overdue now', 'money')]
            : []),
        ],
        rows: rows.map(({ active: _a, billsPaid: _b, ...c }) => (void _a, void _b, c)),
      },
      notes: [
        'Volume is the pieces on orders placed inside the range (cancelled orders and drafts left out). Days between orders needs at least two orders in the range.',
        ...(billingOn
          ? ['Days to pay is the bill date to the day the bill was paid in full, averaged over bills paid inside the range. Owed and overdue are as of today.']
          : ['Billing is not on your plan, so billed, days to pay and owed are not shown.']),
      ],
    };
  }

  /* ====================================================================== */
  /* Money                                                                  */
  /* ====================================================================== */

  private async money(t: Oid, r: Range) {
    await this.billing.ensureBillsForDeliveredParcels(t);
    const [open, payments, names] = await Promise.all([
      this.billing.bills.find({ tenantId: t, status: { $in: ['ready', 'sent'] }, building: { $ne: true } }).select('clientId number date dueOn total status').lean(),
      this.billing.payments.find({ tenantId: t, removedAt: null, date: { $gte: r.fromDay, $lte: r.toDay } }).select('clientId date amount tdsDeducted').lean(),
      this.core.names(t),
    ]);
    const settled = await this.billing.settled(t, open.map((b) => b._id));
    const now = dayOf(new Date());
    const states = open.map((b) => ({ b, s: payState(b, settled.get(id(b._id)), now) }));
    const inRange = states.filter(({ b }) => dayIn(r, b.date));
    const paise = (list: number[]) => fromPaise(sum(list.map(toPaise)));

    const clientIds = [...new Set([...states.filter(({ s, b }) => s.balance > 0 || dayIn(r, b.date)).map(({ b }) => id(b.clientId)), ...payments.map((p) => id(p.clientId))])];
    const rows = clientIds
      .map((c) => {
        const mine = states.filter(({ b }) => id(b.clientId) === c);
        return {
          client: names.client.get(c) ?? '',
          bills: mine.filter(({ b }) => dayIn(r, b.date)).length,
          billed: paise(mine.filter(({ b }) => dayIn(r, b.date)).map(({ b }) => b.total)),
          received: paise(payments.filter((p) => id(p.clientId) === c).map((p) => p.amount)),
          tds: paise(payments.filter((p) => id(p.clientId) === c).map((p) => p.tdsDeducted)),
          owed: paise(mine.map(({ s }) => s.balance)),
          overdue: paise(mine.filter(({ s }) => s.overdue).map(({ s }) => s.balance)),
        };
      })
      .sort((a, b) => b.owed - a.owed || b.billed - a.billed || a.client.localeCompare(b.client));

    const byMonth = monthsOf(r).map((month) => {
      const ofMonth = inRange.filter(({ b }) => ymd(b.date).slice(0, 7) === month);
      return {
        month,
        label: monthLabel(month),
        billed: paise(ofMonth.map(({ b }) => b.total)),
        received: paise(payments.filter((p) => ymd(p.date).slice(0, 7) === month).map((p) => p.amount)),
        /** Still unpaid on the bills dated in this month, as of today. */
        owed: paise(ofMonth.map(({ s }) => s.balance)),
        overdue: paise(ofMonth.filter(({ s }) => s.overdue).map(({ s }) => s.balance)),
      };
    });
    return {
      kpis: {
        bills: inRange.length,
        billed: paise(inRange.map(({ b }) => b.total)),
        received: paise(payments.map((p) => p.amount)),
        tds: paise(payments.map((p) => p.tdsDeducted)),
        owed: paise(states.map(({ s }) => s.balance)),
        overdue: paise(states.filter(({ s }) => s.overdue).map(({ s }) => s.balance)),
        overdueBills: states.filter(({ s }) => s.overdue).length,
      },
      charts: { byMonth, owedByClient: rows.filter((c) => c.owed > 0).slice(0, 10).map((c) => ({ label: c.client, value: c.owed })) },
      table: {
        columns: [
          col('client', 'Client'), col('bills', 'Bills', 'number'), col('billed', 'Billed', 'money'), col('received', 'Received', 'money'),
          col('tds', 'TDS deducted', 'money'), col('owed', 'Owed now', 'money'), col('overdue', 'Overdue now', 'money'),
        ],
        rows,
      },
      notes: [
        'Billed is the total of ready and sent bills dated inside the range. Received is money that came in inside the range; TDS a client held back is shown apart.',
        'Owed and overdue are as of today across all bills, whatever their date. In the monthly view they are what is still unpaid on the bills dated in that month.',
      ],
    };
  }

  /* ====================================================================== */
  /* Filament                                                               */
  /* ====================================================================== */

  private async filamentReport(t: Oid, r: Range) {
    const u = await this.filament.usage(t, r.start, r.end);
    // rupees per kg over time: every confirmed purchase of every line, oldest first
    const trend = u.rows
      .flatMap((l) => l.priceTrend.map((p) => ({ day: farmDayOf(p.date), line: l.name, pricePerKg: p.pricePerKg })))
      .sort((a, b) => a.day.localeCompare(b.day));
    const boughtKg = sum(u.rows.map((l) => l.boughtKg));
    const lineSpend = sum(u.rows.map((l) => l.spend));
    return {
      kpis: {
        usedKg: u.totals.usedKg,
        wasteKg: u.totals.wasteKg,
        wastePct: u.totals.wastePct,
        /** Invoice totals of confirmed supplier bills dated in the range (GST included). */
        spend: u.totals.spend,
        boughtKg: Math.round(boughtKg * 1000) / 1000,
        /** Before GST: line value ÷ kg bought in the range. */
        avgPricePerKg: boughtKg > 0 ? round2(lineSpend / boughtKg) : null,
      },
      charts: {
        byDay: u.days,
        byLine: u.rows.filter((l) => l.usedKg || l.wasteKg).map((l) => ({ label: l.name, value: Math.round((l.usedKg + l.wasteKg) * 1000) / 1000 })),
        byLocation: u.byLocation.map((l) => ({ label: l.locationName, usedKg: l.usedKg, wasteKg: l.wasteKg, wastePct: l.wastePct })),
        priceTrend: trend,
      },
      table: {
        columns: [
          col('line', 'Filament line'), col('location', 'Location'), col('usedKg', 'Used (kg)', 'kg'), col('wasteKg', 'Wasted (kg)', 'kg'), col('wastePct', 'Waste %', 'pct'),
          col('boughtKg', 'Bought (kg)', 'kg'), col('spend', 'Spend before GST', 'money'), col('latestPricePerKg', 'Latest ₹ per kg', 'money'),
        ],
        rows: u.rows.map((l) => ({
          line: l.name,
          location: l.locationName,
          usedKg: l.usedKg,
          wasteKg: l.wasteKg,
          wastePct: l.wastePct,
          boughtKg: l.boughtKg,
          spend: l.spend,
          latestPricePerKg: l.priceTrend.length ? l.priceTrend[l.priceTrend.length - 1].pricePerKg : null,
        })),
      },
      notes: [
        'Used and wasted kg come from the filament stock log. Waste % is wasted kg as a share of everything that left the spool.',
        'Spend is the invoice total of confirmed supplier bills dated inside the range. Per line, spend is kg × ₹ per kg before GST.',
        'The ₹ per kg trend shows each line\'s confirmed purchases over time (up to the last 12 per line), whatever the range.',
      ],
    };
  }

  /* ====================================================================== */
  /* Delivery                                                               */
  /* ====================================================================== */

  private async delivery(t: Oid, r: Range) {
    const [parcels, names] = await Promise.all([
      this.core.parcels.find({ tenantId: t, shippedOn: { $gte: r.fromDay, $lte: r.toDay } }).sort({ shippedOn: 1 }).lean(),
      this.core.names(t),
    ]);
    const now = dayOf(new Date());
    const transit = (p: (typeof parcels)[number]) =>
      p.deliveryStatus === 'delivered' && p.deliveredOn ? Math.round((p.deliveredOn.getTime() - p.shippedOn.getTime()) / DAY_MS) : null;
    const stats = (list: typeof parcels) => {
      const counted = list.filter((p) => p.deliveryStatus !== 'returned');
      const late = counted.filter((p) => OrdersCore.late(p, now)).length;
      return {
        parcels: list.length,
        delivered: list.filter((p) => p.deliveryStatus === 'delivered').length,
        inTransit: list.filter((p) => !['delivered', 'returned'].includes(p.deliveryStatus)).length,
        avgTransitDays: avg(list.map(transit).filter((d): d is number => d !== null)),
        late,
        latePct: pct(late, counted.length),
        returned: list.length - counted.length,
      };
    };
    const rows = [...new Set(parcels.map((p) => id(p.locationId)))]
      .map((loc) => ({ location: names.location.get(loc) ?? '', ...stats(parcels.filter((p) => id(p.locationId) === loc)) }))
      .sort((a, b) => b.parcels - a.parcels || a.location.localeCompare(b.location));
    const all = stats(parcels);
    return {
      kpis: { ...all, returnPct: pct(all.returned, all.parcels) },
      charts: {
        transitByLocation: rows.filter((l) => l.avgTransitDays !== null).map((l) => ({ label: l.location, value: l.avgTransitDays })),
        outcome: [
          { label: 'Delivered on time', count: all.delivered - parcels.filter((p) => p.deliveryStatus === 'delivered' && OrdersCore.late(p, now)).length },
          { label: 'Late', count: all.late },
          { label: 'On the way', count: parcels.filter((p) => !['delivered', 'returned'].includes(p.deliveryStatus) && !OrdersCore.late(p, now)).length },
          { label: 'Returned', count: all.returned },
        ],
        shippedByDay: daysOf(r).map((day) => ({ day, parcels: parcels.filter((p) => ymdN(p.shippedOn) === day).length })),
      },
      table: {
        columns: [
          col('location', 'Ships from'), col('parcels', 'Parcels', 'number'), col('delivered', 'Delivered', 'number'), col('inTransit', 'On the way', 'number'),
          col('avgTransitDays', 'Average days in transit', 'days'), col('late', 'Late', 'number'), col('latePct', 'Late %', 'pct'), col('returned', 'Returned', 'number'),
        ],
        rows,
      },
      notes: [
        'Parcels are counted by the day they were shipped. Days in transit is shipped day to delivered day, for delivered parcels.',
        'Late means delivered after the expected date, or still on the way after it (the same rule as Stock & delivery). Late % leaves returned parcels out.',
      ],
    };
  }

  /* ====================================================================== */
  /* Plan accuracy                                                          */
  /* ====================================================================== */

  private async planAccuracy(t: Oid, r: Range) {
    const mondays = weeksOf(r);
    const first = mondays[0];
    const last = mondays[mondays.length - 1];
    const span = rangeOf(first, addDaysYmd(last, 6));
    const [planned, printed, names] = await Promise.all([this.plannedByWeek(t, mondays), this.printedByDay(t, span), this.core.names(t)]);
    const rows = mondays.map((week) => {
      const p = planned.get(week);
      const weekDays = Array.from({ length: 7 }, (_, i) => addDaysYmd(week, i));
      const done = sum(weekDays.map((d) => printed.get(d) ?? 0));
      const carried = (p?.rows ?? []).filter((x) => x.status === 'carried');
      return {
        week,
        published: p ? 'Yes' : 'No',
        planned: p?.planned ?? 0,
        printed: done,
        printedOnPlan: sum((p?.rows ?? []).map((x) => x.printedPieces)),
        accuracyPct: p ? pct(done, p.planned) : null,
        carriedItems: carried.length,
        carriedPieces: sum(carried.map((x) => Math.max(0, x.pieces - x.printedPieces))),
      };
    });
    const carriedItems = mondays.flatMap((week) =>
      (planned.get(week)?.rows ?? [])
        .filter((x) => x.status === 'carried')
        .map((x) => ({
          week,
          item: itemLabel(names.item.get(id(x.itemId)) ?? 'Item', x.variant),
          planned: x.pieces,
          printed: x.printedPieces,
          left: Math.max(0, x.pieces - x.printedPieces),
          weeksCarried: x.carriedCount + 1,
        })),
    );
    const withPlan = rows.filter((w) => w.published === 'Yes');
    return {
      kpis: {
        weeks: rows.length,
        weeksWithPlan: withPlan.length,
        planned: sum(withPlan.map((w) => w.planned)),
        printed: sum(withPlan.map((w) => w.printed)),
        accuracyPct: pct(sum(withPlan.map((w) => w.printed)), sum(withPlan.map((w) => w.planned))),
        carriedItems: carriedItems.length,
        carriedPieces: sum(carriedItems.map((c) => c.left)),
      },
      charts: { byWeek: rows.map((w) => ({ week: w.week, planned: w.planned, printed: w.printed })), carriedItems },
      table: {
        columns: [
          col('week', 'Week starting', 'date'), col('published', 'Plan published'), col('planned', 'Planned pieces', 'number'), col('printed', 'Printed pieces', 'number'),
          col('printedOnPlan', 'Printed against plan rows', 'number'), col('accuracyPct', 'Printed vs plan %', 'pct'),
          col('carriedItems', 'Items carried over', 'number'), col('carriedPieces', 'Pieces carried over', 'number'),
        ],
        rows,
      },
      notes: [
        'One row per Monday–Sunday week that touches the range. Planned is the published plan; printed is every good piece confirmed in that week (the Home production chart uses the same two numbers).',
        'An item is carried over when its plan row was still unfinished when the next week\'s plan was published.',
        'The totals and the percentage only count weeks that had a published plan.',
      ],
    };
  }
}
