import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { BillingService } from '../billing/billing.service.js';
import { FollowUp } from '../crm/client-page.schemas.js';
import { Supplier, SupplierBill } from '../filament/filament.schemas.js';
import { FilamentService } from '../filament/filament.service.js';
import { OrdersCore } from '../orders/orders.core.js';
import { PrintingService } from '../plan/plan.printing.js';
import { PlanService } from '../plan/plan.service.js';
import { Printer } from '../printers/printers.schemas.js';
import { ReportsSummaryService } from '../reports/reports.summary.js';
import { Notification, Tenant } from '../schemas/index.js';
import { SettingsService } from '../settings/settings.js';
import { ShopService } from '../shop/shop.service.js';
import { WhatsappService } from '../whatsapp/whatsapp.service.js';
import { RuleContext, type RuleSources } from './notifications.data.js';
import { type Condition, RULES, RULE_BY_TYPE, type Rule } from './notifications.rules.js';
import { NotificationRun } from './notifications.schemas.js';

/** The dashboard runs the engine when the farm's last run is older than this. */
export const STALE_MS = 60_000;
/** Spec "What runs on its own": notification rules every 15 minutes. */
export const INTERVAL_MS = 15 * 60_000;

const isDup = (e: unknown) => (e as { code?: number })?.code === 11000;
const key = (type: string, recordId: string | undefined | null) => `${type}|${recordId ?? ''}`;

export interface RunResult {
  /** Notifications opened by this run. */
  opened: number;
  /** Open notifications closed because their cause is fixed. */
  resolved: number;
  /** Conditions true right now. */
  open: number;
  /** Rules that threw; their notifications were left as they were. */
  failed: string[];
}

/**
 * The notification rules engine (spec: "Home and notifications").
 * Each run asks every rule which records its condition is true for, keeps
 * exactly one open notification per (farm, type, record), and sets
 * `resolvedAt` on the ones whose condition is no longer true. Snooze and
 * dismiss live on the open row, so they last as long as the condition does:
 * when it resolves and later comes back, a fresh row opens.
 */
@Injectable()
export class NotificationsEngine implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger('Notifications');
  private timer: ReturnType<typeof setInterval> | null = null;
  /** Runs in flight per farm, so overlapping callers share one. */
  private readonly running = new Map<string, Promise<RunResult>>();
  private readonly src: RuleSources;

  constructor(
    @InjectModel(Notification.name) private readonly notifications: Model<Notification>,
    @InjectModel(NotificationRun.name) private readonly runs: Model<NotificationRun>,
    @InjectModel(Tenant.name) private readonly tenants: Model<Tenant>,
    @InjectModel(Printer.name) printers: Model<Printer>,
    @InjectModel(SupplierBill.name) supplierBills: Model<SupplierBill>,
    @InjectModel(Supplier.name) suppliers: Model<Supplier>,
    @InjectModel(FollowUp.name) followUps: Model<FollowUp>,
    private readonly settings: SettingsService,
    core: OrdersCore,
    billing: BillingService,
    plan: PlanService,
    printing: PrintingService,
    filament: FilamentService,
    shop: ShopService,
    whatsapp: WhatsappService,
    reports: ReportsSummaryService,
  ) {
    this.src = { core, billing, plan, printing, filament, shop, whatsapp, reports, printers, supplierBills, suppliers, followUps };
  }

  async onModuleInit() {
    // The unique index is what makes "one row per open condition" hold under races.
    try {
      await Promise.all([this.notifications.init(), this.runs.init()]);
    } catch (e) {
      this.log.error(`Could not build the notification indexes: ${(e as Error).message}`);
    }
    // Tests call runFor() themselves.
    if (!process.env.VITEST) this.start();
  }
  onModuleDestroy() {
    this.stop();
  }

  start(ms = INTERVAL_MS) {
    if (this.timer) return;
    this.timer = setInterval(() => {
      this.runAll().catch((e) => this.log.error(`Scheduled run failed: ${(e as Error).message}`));
    }, ms);
    this.timer.unref?.();
  }
  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Every active farm, one after another. */
  async runAll(now = new Date()) {
    const tenants = await this.tenants.find({ status: 'active' }).select('_id').lean();
    for (const t of tenants) {
      await this.runFor(t._id, now).catch((e) => this.log.error(`Run failed for farm ${String(t._id)}: ${(e as Error).message}`));
    }
    return tenants.length;
  }

  /** Runs the rules for a farm unless they ran in the last minute. Used by the dashboard read. */
  async runIfStale(tenantId: Types.ObjectId | string, now = new Date()): Promise<RunResult | null> {
    const tid = new Types.ObjectId(String(tenantId));
    const last = await this.runs.findOne({ tenantId: tid }).select('lastRunAt').lean();
    if (last?.lastRunAt && now.getTime() - last.lastRunAt.getTime() < STALE_MS) return null;
    return this.runFor(tid, now);
  }

  /** Opens and resolves this farm's notifications now. Overlapping calls for one farm share a run. */
  runFor(tenantId: Types.ObjectId | string, now = new Date()): Promise<RunResult> {
    const id = String(tenantId);
    let run = this.running.get(id);
    if (!run) {
      run = this.run(new Types.ObjectId(id), now).finally(() => this.running.delete(id));
      this.running.set(id, run);
    }
    return run;
  }

  private async run(tenantId: Types.ObjectId, now: Date): Promise<RunResult> {
    const started = Date.now();
    const tenant = await this.tenants.findById(tenantId).select('modules status').lean();
    if (!tenant) return { opened: 0, resolved: 0, open: 0, failed: [] };
    // Settings and the default location exist before any rule reads them (and before rules read in parallel).
    const [settings, locations] = await Promise.all([this.settings.businessFor(tenantId), this.settings.locationsFor(tenantId)]);
    const ctx = new RuleContext(tenantId, now, new Set(tenant.modules), settings, locations.filter((l) => l.active), this.src);

    const failed: string[] = [];
    const found = await Promise.all(
      RULES.map(async (rule): Promise<{ rule: Rule; conditions: Condition[] | null }> => {
        // a switched-off module produces nothing, and what it had open closes
        if (!ctx.has(...rule.modules)) return { rule, conditions: [] };
        try {
          return { rule, conditions: await rule.find(ctx) };
        } catch (e) {
          this.log.error(`Rule ${rule.type} failed for farm ${String(tenantId)}: ${(e as Error).message}`);
          failed.push(rule.type);
          return { rule, conditions: null };
        }
      }),
    );

    const openRows = await this.notifications
      .find({ tenantId, resolvedAt: null })
      .select('type recordId level area title detail recordType audienceRoles audienceUserIds')
      .lean();
    const rowByKey = new Map(openRows.map((n) => [key(n.type, n.recordId), n]));
    const stillTrue = new Set<string>();
    const inserts: Record<string, unknown>[] = [];
    const updates: Promise<unknown>[] = [];
    let open = 0;

    for (const { rule, conditions } of found) {
      if (!conditions) continue;
      for (const c of conditions) {
        const k = key(rule.type, c.recordId);
        if (stillTrue.has(k)) continue; // a rule named the same record twice
        stillTrue.add(k);
        open++;
        const row = rowByKey.get(k);
        const fields = {
          area: rule.area,
          level: rule.level,
          title: c.title,
          detail: c.detail,
          recordType: c.recordType,
          audienceRoles: rule.audienceRoles as string[],
          audienceUserIds: c.audienceUserIds ?? [],
        };
        if (!row) {
          inserts.push({ tenantId, type: rule.type, recordId: c.recordId, ...fields, resolvedAt: null, snoozedUntil: null, dismissedBy: null });
        } else if (
          row.title !== fields.title || (row.detail ?? '') !== fields.detail || row.level !== fields.level || row.area !== fields.area ||
          row.recordType !== fields.recordType || row.audienceRoles.join() !== fields.audienceRoles.join() ||
          // rows written before this field existed have none
          (row.audienceUserIds ?? []).join() !== fields.audienceUserIds.join()
        ) {
          // the wording follows the record (3 days late becomes 4); snooze and dismiss stay
          updates.push(this.notifications.updateOne({ _id: row._id, tenantId, resolvedAt: null }, { $set: fields }));
        }
      }
    }

    // Close what is no longer true. Rows of a rule that failed this time are left alone;
    // rows whose type has no rule any more (old data) are closed.
    const failedTypes = new Set(failed);
    const toResolve = openRows.filter((n) => !stillTrue.has(key(n.type, n.recordId)) && !failedTypes.has(n.type));
    if (toResolve.length) {
      updates.push(this.notifications.updateMany({ tenantId, _id: { $in: toResolve.map((n) => n._id) }, resolvedAt: null }, { $set: { resolvedAt: now } }));
    }
    await Promise.all(updates);

    let opened = 0;
    if (inserts.length) {
      try {
        opened = (await this.notifications.insertMany(inserts, { ordered: false })).length;
      } catch (e) {
        // another run opened some of the same rows a moment ago: the unique index kept them single
        if (!isDup(e)) throw e;
        opened = ((e as { insertedDocs?: unknown[] }).insertedDocs ?? []).length;
      }
    }

    await this.runs.updateOne(
      { tenantId },
      { $set: { lastRunAt: now, failedRules: failed, open, tookMs: Date.now() - started }, $setOnInsert: { tenantId } },
      { upsert: true },
    ).catch((e) => {
      if (!isDup(e)) throw e;
    });
    return { opened, resolved: toResolve.length, open, failed };
  }

  /** The rule behind a stored notification, if it still exists. */
  ruleOf(type: string) {
    return RULE_BY_TYPE.get(type);
  }
}
