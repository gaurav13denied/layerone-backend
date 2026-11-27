import type { Model, Types } from 'mongoose';
import type { BillingService } from '../billing/billing.service.js';
import type { FollowUp } from '../crm/client-page.schemas.js';
import type { Supplier, SupplierBill } from '../filament/filament.schemas.js';
import type { FilamentService } from '../filament/filament.service.js';
import { ZERO, dayOf, displayRef, type Markers, type OrdersCore } from '../orders/orders.core.js';
import { ACTIVE_STATUSES } from '../orders/orders.schemas.js';
import { planFilamentNeed } from '../plan/plan.hooks.js';
import type { PrintingService } from '../plan/plan.printing.js';
import type { PlanService } from '../plan/plan.service.js';
import type { ReportsSummaryService } from '../reports/reports.summary.js';
import type { Printer } from '../printers/printers.schemas.js';
import type { BusinessSettings, Location } from '../settings/settings.schemas.js';
import type { ShopService } from '../shop/shop.service.js';
import type { WhatsappService } from '../whatsapp/whatsapp.service.js';

type Oid = Types.ObjectId;
type BillRow = { _id: Oid; clientId: Oid; parcelId: Oid; number: string; date: Date; total: number; status: string; dueOn: Date };
export interface BillsData {
  /** Ready and sent bills. */
  open: BillRow[];
  /** Bills held back by the app. */
  drafts: BillRow[];
  settled: Awaited<ReturnType<BillingService['settled']>>;
  /** Lines of draft bills with no price. */
  missing: { billId: Oid; itemId: Oid; variant: string; type: string }[];
}

/** The services and models the rules read from. Every one belongs to another area; nothing is copied. */
export interface RuleSources {
  core: OrdersCore;
  billing: BillingService;
  plan: PlanService;
  printing: PrintingService;
  filament: FilamentService;
  shop: ShopService;
  whatsapp: WhatsappService;
  reports: ReportsSummaryService;
  printers: Model<Printer>;
  supplierBills: Model<SupplierBill>;
  suppliers: Model<Supplier>;
  followUps: Model<FollowUp>;
}

/**
 * What one run of the rules engine knows about one farm. Every loader reads
 * through the owning area's service or model, filters on this farm's id, and
 * is memoised, so rules that need the same records share one read.
 */
export class RuleContext {
  readonly today: Date;
  private readonly memo = new Map<string, Promise<unknown>>();

  constructor(
    readonly tenantId: Oid,
    readonly now: Date,
    readonly modules: Set<string>,
    readonly settings: Pick<BusinessSettings, 'dueSoonDays' | 'harvestWaitMinutes' | 'filamentCountDays'>,
    readonly locations: (Location & { _id: Oid })[],
    readonly src: RuleSources,
  ) {
    this.today = dayOf(now);
  }

  has(...modules: string[]) {
    return modules.every((m) => this.modules.has(m));
  }

  private once<T>(key: string, load: () => Promise<T>): Promise<T> {
    let hit = this.memo.get(key) as Promise<T> | undefined;
    if (!hit) {
      // awaited inside one promise: a Mongoose query can only be run once
      hit = (async () => await load())();
      this.memo.set(key, hit);
    }
    return hit;
  }

  /** id -> name for clients, items and locations. */
  names() {
    return this.once('names', () => this.src.core.names(this.tenantId));
  }

  /** Orders still in play with their five markers. */
  orders() {
    return this.once('orders', async () => {
      const { core } = this.src;
      const orders = await core.orders.find({ tenantId: this.tenantId, status: { $in: ACTIVE_STATUSES } }).sort({ dueDate: 1, number: 1 }).lean();
      const [{ totals }, names] = await Promise.all([core.orderNumbers(this.tenantId, orders.map((o) => o._id)), this.names()]);
      return orders.map((o) => ({
        id: String(o._id),
        ref: displayRef(o),
        client: names.client.get(String(o.clientId)) ?? '',
        status: o.status,
        dueDate: o.dueDate,
        m: (totals.get(String(o._id)) ?? ZERO) as Markers,
      }));
    });
  }

  /** Parcels that are still on the way, or came back. Delivered ones need nothing. */
  parcels() {
    return this.once('parcels', () =>
      this.src.core.parcels.find({ tenantId: this.tenantId, deliveryStatus: { $ne: 'delivered' } }).sort({ shippedOn: 1 }).lean(),
    );
  }

  /** Bills that still matter: on hold (draft), ready or sent, with what has been settled on the open ones. */
  bills(): Promise<BillsData> {
    return this.once('bills', async (): Promise<BillsData> => {
      const { billing } = this.src;
      // a delivered parcel always has its bill before the billing rules look
      await billing.ensureBillsForDeliveredParcels(this.tenantId);
      const bills = await billing.bills
        .find({ tenantId: this.tenantId, status: { $in: ['draft', 'ready', 'sent'] }, building: { $ne: true } })
        .select('clientId parcelId number date total status dueOn')
        .lean();
      const open = bills.filter((b) => b.status !== 'draft');
      const drafts = bills.filter((b) => b.status === 'draft');
      const [settled, missing] = await Promise.all([
        billing.settled(this.tenantId, open.map((b) => b._id)),
        drafts.length
          ? billing.billLines.find({ tenantId: this.tenantId, billId: { $in: drafts.map((b) => b._id) }, rate: null }).select('billId itemId variant type').lean()
          : [],
      ]);
      return { open, drafts, settled, missing };
    });
  }

  /** Filament stock board: one row per line with every computed figure. */
  filamentBoard() {
    return this.once('filamentBoard', () => this.src.filament.board(this.tenantId, this.now));
  }

  /** Kg the plan needs next week per location and material + brand + colour. */
  filamentNeed() {
    return this.once('filamentNeed', () => planFilamentNeed(this.tenantId));
  }

  shelfBoard() {
    return this.once('shelfBoard', () => this.src.shop.shelfBoard(this.tenantId));
  }

  /** This week's draft and published plan, with the published plan's rows. */
  plans() {
    return this.once('plans', async () => {
      const { plan } = this.src;
      const week = plan.currentWeek(this.now);
      const plans = await plan.plansOf(this.tenantId, week);
      const rows = plans.published
        ? await plan.rows.find({ tenantId: this.tenantId, weekId: plans.published._id }).select('allocations').lean()
        : [];
      return { week, ...plans, rows };
    });
  }

  /** Pieces left to print per open order line. */
  demand() {
    return this.once('demand', () => this.src.plan.orderDemand(this.tenantId, this.now));
  }

  activePrinters() {
    return this.once('printers', () => this.src.printers.find({ tenantId: this.tenantId, active: true }).sort({ name: 1 }).lean());
  }

  /** Finished jobs nobody has confirmed, oldest first. */
  waitingJobs() {
    return this.once('waitingJobs', () =>
      this.src.printing.jobs.find({ tenantId: this.tenantId, result: 'done', harvestedAt: null }).sort({ endedAt: 1 }).limit(500).lean(),
    );
  }
}
