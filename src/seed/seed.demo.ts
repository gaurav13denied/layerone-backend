import { Logger } from '@nestjs/common';
import type { ModuleRef } from '@nestjs/core';
import type { Model, Types } from 'mongoose';
import { BillingController } from '../billing/billing.js';
import { BillingService } from '../billing/billing.service.js';
import type { AuthUser } from '../common/auth.guard.js';
import { ClientsController, ItemsController } from '../crm/crm.js';
import { FilamentController } from '../filament/filament.js';
import type { FilamentLine, Supplier, SupplierBill } from '../filament/filament.schemas.js';
import { OrdersCore, addDays, today, ymd } from '../orders/orders.core.js';
import { DeliveryController, OrdersController } from '../orders/orders.js';
import { PrintingService } from '../plan/plan.printing.js';
import { PlanService } from '../plan/plan.service.js';
import { SettingsController, SettingsService } from '../settings/settings.js';
import { ShopService } from '../shop/shop.service.js';
import { WhatsappService } from '../whatsapp/whatsapp.service.js';

type Oid = Types.ObjectId;
const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

export interface DemoModels {
  filamentLines: Model<FilamentLine>;
  suppliers: Model<Supplier>;
  supplierBills: Model<SupplierBill>;
}

/**
 * The records of the spec's invented farm, Printhaus 3D.
 *
 * Nothing is written into a collection by hand to look like a result: every
 * record is made by the same controller handler or service a person's tap
 * reaches, called as the farm's own admin, so validation, numbering, stock,
 * status and billing rules all apply and every write carries this farm's id.
 *
 * Each step first looks for what it would make (by name, reference, SKU,
 * invoice or order number) and only adds what is missing, so it is safe on
 * every start and on a farm that already has some of the data.
 */
export class DemoFarmSeeder {
  private readonly log = new Logger('Seed');
  /** Sections that could not be completed, with the reason. Empty after a clean run. */
  readonly problems: string[] = [];
  /** What this run added. */
  readonly added: string[] = [];

  private readonly core: OrdersCore;
  private readonly settings: SettingsService;
  private readonly settingsCtl: SettingsController;
  private readonly clientsCtl: ClientsController;
  private readonly itemsCtl: ItemsController;
  private readonly ordersCtl: OrdersController;
  private readonly deliveryCtl: DeliveryController;
  private readonly billingCtl: BillingController;
  private readonly billing: BillingService;
  private readonly filamentCtl: FilamentController;
  private readonly plan: PlanService;
  private readonly printing: PrintingService;
  private readonly shop: ShopService;
  private readonly whatsapp: WhatsappService;

  private readonly t: Oid;
  private readonly day: Date;
  private clients: Record<string, Oid> = {};
  private items: Record<string, { id: Oid; variants: string[] }> = {};
  private locations: Record<string, Oid> = {};

  constructor(
    ref: ModuleRef,
    private readonly me: AuthUser,
    private readonly models: DemoModels,
  ) {
    const get = <T>(token: new (...args: never[]) => T): T => ref.get(token, { strict: false });
    this.core = get(OrdersCore);
    this.settings = get(SettingsService);
    this.settingsCtl = get(SettingsController);
    this.clientsCtl = get(ClientsController);
    this.itemsCtl = get(ItemsController);
    this.ordersCtl = get(OrdersController);
    this.deliveryCtl = get(DeliveryController);
    this.billingCtl = get(BillingController);
    this.billing = get(BillingService);
    this.filamentCtl = get(FilamentController);
    this.plan = get(PlanService);
    this.printing = get(PrintingService);
    this.shop = get(ShopService);
    this.whatsapp = get(WhatsappService);
    this.t = me.tenantId!;
    this.day = today();
  }

  /** "YYYY-MM-DD" n days from the farm's today (negative = in the past). */
  private d(n: number) {
    return ymd(addDays(this.day, n));
  }
  /** Midday (farm time) n days ago, never in the future. */
  private at(daysAgo: number) {
    const noon = new Date(addDays(this.day, -daysAgo).getTime() + 6.5 * 3_600_000); // 12:00 IST
    return new Date(Math.min(noon.getTime(), Date.now() - 60_000)).toISOString();
  }

  private async section(name: string, run: () => Promise<void>) {
    try {
      await run();
    } catch (e) {
      const why = (e as Error).message;
      this.problems.push(`${name}: ${why}`);
      this.log.warn(`Demo farm: could not finish "${name}": ${why}`);
    }
  }

  async run() {
    await this.section('business details', () => this.business());
    await this.section('locations', () => this.seedLocations());
    await this.section('clients and contacts', () => this.seedClients());
    await this.section('item catalog', () => this.seedItems());
    await this.section('print profiles', () => this.seedProfiles());
    await this.section('file names', () => this.seedFileNames());
    await this.section('price list', () => this.seedPrices());
    await this.section('filament', () => this.seedFilament());
    await this.section('orders, harvests, parcels, bills and payment', () => this.seedOrders());
    await this.section('online channels, shelf and shop orders', () => this.seedShop());
    await this.section('WhatsApp draft', () => this.seedDraft());
    await this.section('weekly plan', () => this.seedPlan());
    if (this.added.length) this.log.log(`Demo farm topped up: ${this.added.join('; ')}`);
    return { added: this.added, problems: this.problems };
  }

  /* ---------- business, locations ---------- */

  private async business() {
    const b = await this.settings.businessFor(this.t);
    if (b.legalName) return;
    await this.settingsCtl.updateBusiness(this.me, {
      legalName: 'Printhaus 3D',
      address: 'Unit 4, Sinhgad Road Industrial Estate, Pune 411041',
      gstin: '27AAFCP4821K1Z6',
      state: 'Maharashtra',
      billPrefix: 'PH',
      hsnDefault: '3926',
      upi: 'printhaus@upi',
    });
    this.added.push('business details');
  }

  private async seedLocations() {
    let list = await this.settings.locationsFor(this.t);
    const pune = { name: 'Pune', city: 'Pune', deliveryDays: 1, courier: 'local', autoDelivered: true, opensAt: '09:00', closesAt: '21:00', packingBufferDays: 1 };
    if (!list.some((l) => same(l.name, 'Pune'))) {
      // the farm's first location ("Main") becomes Pune, the main site
      const main = list.find((l) => l.isDefault && same(l.name, 'Main'));
      if (main) await this.settingsCtl.updateLocation(this.me, String(main._id), pune);
      else await this.settingsCtl.createLocation(this.me, { ...pune, isDefault: !list.some((l) => l.isDefault) });
      this.added.push('location Pune');
    }
    if (!list.some((l) => same(l.name, 'Nagpur'))) {
      await this.settingsCtl.createLocation(this.me, {
        name: 'Nagpur', city: 'Nagpur', deliveryDays: 8, courier: 'shiprocket', autoDelivered: false, opensAt: '09:00', closesAt: '19:00', packingBufferDays: 1,
      });
      this.added.push('location Nagpur');
    }
    list = await this.settings.locationsFor(this.t);
    for (const l of list) if (l.active) this.locations[l.name.toLowerCase()] = l._id;
    if (!this.locations.pune || !this.locations.nagpur) throw new Error('Pune and Nagpur must both be active locations');
  }

  /* ---------- clients, items ---------- */

  private async seedClients() {
    const wanted = [
      {
        client: {
          name: 'Orbit Toys', legalName: 'Orbit Toys Pvt Ltd', gstin: '27AABCO7719R1ZV', state: 'Maharashtra', defaultOrderType: 'bulk', paymentTermsDays: 30,
          billingAddress: '18 Karve Road, Kothrud, Pune 411038', tags: ['Bulk', 'Toys'], notes: 'Orders by purchase order.',
        },
        contact: { name: 'Rohan Mehta', role: 'Purchase manager', phone: '9820012345', whatsappOptIn: true, receivesUpdates: true, receivesBills: true },
      },
      {
        client: {
          name: 'Jewel Box', legalName: 'Jewel Box Retail LLP', gstin: '27AAKFJ3340M1Z2', state: 'Maharashtra', defaultOrderType: 'small', paymentTermsDays: 15,
          billingAddress: '7 Laxmi Road, Pune 411030', tags: ['Display stands'],
        },
        contact: { name: 'Priya Shah', role: 'Owner', phone: '9811198765', whatsappOptIn: true, receivesUpdates: true, receivesBills: true },
      },
      {
        // no GSTIN on file yet (spec)
        client: { name: 'Kala Gifts', state: 'Maharashtra', defaultOrderType: 'small', paymentTermsDays: 15, billingAddress: '22 FC Road, Pune 411004', tags: ['Gifts'] },
        contact: { name: 'Sameer Kale', role: 'Owner', phone: '9890054321', whatsappOptIn: false, receivesUpdates: true, receivesBills: true },
      },
    ];
    for (const w of wanted) {
      let found = (await this.core.clients.find({ tenantId: this.t }).select('name').lean()).find((c) => same(c.name, w.client.name));
      if (!found) {
        const made = await this.clientsCtl.create(this.me, w.client);
        found = (await this.core.clients.findOne({ tenantId: this.t, _id: made.id }).select('name').lean())!;
        this.added.push(`client ${w.client.name}`);
      }
      if (!(await this.core.contacts.exists({ tenantId: this.t, clientId: found._id }))) {
        await this.clientsCtl.addContact(this.me, String(found._id), w.contact);
        this.added.push(`contact ${w.contact.name}`);
      }
      this.clients[w.client.name] = found._id;
    }
  }

  private async seedItems() {
    const wanted = [
      { name: 'Desk Dragon', variants: ['Black', 'White'], aliases: ['Dragon', 'Articulated dragon'], hsn: '9503' },
      { name: 'Ring Stand', variants: [], aliases: ['Ring holder'], hsn: '3926' },
      { name: 'Phone Holder', variants: [], aliases: ['Mobile stand'], hsn: '3926' },
      { name: 'Cable Clip', variants: [], aliases: ['Clip'], hsn: '3926' },
      { name: 'Pen Cup', variants: [], aliases: ['Pen stand'], hsn: '3926' },
    ];
    const have = await this.core.items.find({ tenantId: this.t }).select('name variants').lean();
    for (const w of wanted) {
      let item = have.find((i) => same(i.name, w.name));
      if (!item) {
        const made = await this.itemsCtl.create(this.me, w);
        item = (await this.core.items.findOne({ tenantId: this.t, _id: made.id }).select('name variants').lean())!;
        this.added.push(`item ${w.name}`);
      }
      this.items[w.name] = { id: item._id, variants: item.variants };
    }
  }

  private item(name: string) {
    const item = this.items[name];
    if (!item) throw new Error(`Item ${name} is missing`);
    return item;
  }
  private client(name: string) {
    const id = this.clients[name];
    if (!id) throw new Error(`Client ${name} is missing`);
    return id;
  }

  private async seedProfiles() {
    const pla = (colour: string) => ({ material: 'PLA', brand: 'PolyMax', colour });
    const wanted = [
      { item: 'Desk Dragon', variant: 'Black', piecesPerPlate: 8, minutesPerPlate: 540, gramsPerPiece: 42, filamentLine: pla('Black') },
      { item: 'Desk Dragon', variant: 'White', piecesPerPlate: 8, minutesPerPlate: 540, gramsPerPiece: 42, filamentLine: pla('White') },
      { item: 'Ring Stand', variant: '', piecesPerPlate: 12, minutesPerPlate: 300, gramsPerPiece: 18, filamentLine: pla('White') },
      { item: 'Phone Holder', variant: '', piecesPerPlate: 6, minutesPerPlate: 360, gramsPerPiece: 55, filamentLine: pla('Black') },
      { item: 'Cable Clip', variant: '', piecesPerPlate: 24, minutesPerPlate: 180, gramsPerPiece: 4, filamentLine: pla('Black') },
      { item: 'Pen Cup', variant: '', piecesPerPlate: 4, minutesPerPlate: 420, gramsPerPiece: 70, filamentLine: pla('White') },
    ];
    let n = 0;
    for (const { item: name, ...p } of wanted) {
      const item = this.item(name);
      // a variant the existing item does not have gets no profile of its own
      if (p.variant && !item.variants.some((v) => same(v, p.variant))) continue;
      if (await this.plan.profiles.exists({ tenantId: this.t, itemId: item.id, variant: item.variants.find((v) => same(v, p.variant)) ?? '' })) continue;
      await this.plan.saveProfile(this.t, { ...p, itemId: String(item.id) });
      n++;
    }
    if (n) this.added.push(`${n} print profiles`);
  }

  /** The file names the demo printers are running, linked once to their catalog items (spec: learned names). */
  private async seedFileNames() {
    const wanted: [jobName: string, item: string, variant: string, piecesPerPlate: number][] = [
      ['Desk Dragon White ×8', 'Desk Dragon', 'White', 8],
      ['Desk Dragon Black ×8', 'Desk Dragon', 'Black', 8],
      ['Cable Clip ×24', 'Cable Clip', '', 24],
      ['Ring Stand ×12', 'Ring Stand', '', 12],
      ['Phone Holder ×6', 'Phone Holder', '', 6],
      ['Pen Cup ×4', 'Pen Cup', '', 4],
      ['Pen Cup ×2', 'Pen Cup', '', 2],
    ];
    const have = new Set((await this.printing.links.find({ tenantId: this.t }).select('jobName').lean()).map((l) => l.jobName));
    let n = 0;
    for (const [jobName, name, variant, piecesPerPlate] of wanted) {
      const item = this.item(name);
      if (have.has(jobName.trim().toLowerCase())) continue;
      if (variant && !item.variants.some((v) => same(v, variant))) continue;
      await this.printing.saveLink(this.t, this.me.id, { jobName, itemId: String(item.id), variant, piecesPerPlate });
      n++;
    }
    if (n) this.added.push(`${n} file names linked to items`);
  }

  private async seedPrices() {
    const wanted: [client: string, item: string, small: number, bulk: number][] = [
      ['Orbit Toys', 'Desk Dragon', 220, 180],
      ['Orbit Toys', 'Cable Clip', 15, 12],
      ['Orbit Toys', 'Phone Holder', 160, 130],
      ['Jewel Box', 'Ring Stand', 95, 80],
      ['Kala Gifts', 'Pen Cup', 140, 120],
      ['Kala Gifts', 'Phone Holder', 170, 145],
      ['Kala Gifts', 'Cable Clip', 16, 13],
    ];
    let n = 0;
    for (const [client, item, small, bulk] of wanted) {
      const target = { clientId: this.client(client), itemId: this.item(item).id, variant: '' };
      if (await this.billing.prices.exists({ tenantId: this.t, ...target })) continue;
      await this.billing.savePrice(this.t, { id: this.me.id, name: this.me.name }, target, { small, bulk }, 'edit');
      n++;
    }
    if (n) this.added.push(`${n} prices`);
  }

  /* ---------- filament ---------- */

  private async seedFilament() {
    const { suppliers, filamentLines, supplierBills } = this.models;
    let supplier = (await suppliers.find({ tenantId: this.t }).lean()).find((s) => same(s.name, 'PolyMax Filaments'));
    if (!supplier) {
      const made = await this.filamentCtl.createSupplier(this.me, { name: 'PolyMax Filaments', contact: '9822000111', leadTimeDays: 7 });
      supplier = (await suppliers.findOne({ tenantId: this.t, _id: made.id }).lean())!;
      this.added.push('supplier PolyMax Filaments');
    }

    const wanted = [
      { loc: 'pune', colour: 'Black', hex: '#1f1f1f', opening: { sealedSpools: 4, openHalf: 1 }, used: [[12, 1.1], [8, 0.9], [4, 1.2], [1, 0.8]], waste: [[6, 0.15]] },
      { loc: 'pune', colour: 'White', hex: '#f4f4f0', opening: { sealedSpools: 8 }, used: [[10, 0.7], [3, 0.6]], waste: [] },
      { loc: 'nagpur', colour: 'Black', hex: '#1f1f1f', opening: { sealedSpools: 10 }, used: [[11, 0.9], [5, 1.0]], waste: [[5, 0.1]] },
      { loc: 'nagpur', colour: 'White', hex: '#f4f4f0', opening: { sealedSpools: 9, openLow: 1 }, used: [[9, 0.8], [2, 0.5]], waste: [] },
    ] as const;
    const lineId: Record<string, string> = {};
    let made = 0;
    for (const w of wanted) {
      const locationId = this.locations[w.loc];
      let line = (await filamentLines.find({ tenantId: this.t, locationId }).lean()).find(
        (l) => same(l.material, 'PLA') && same(l.brand, 'PolyMax') && same(l.colour, w.colour),
      );
      if (!line) {
        const row = await this.filamentCtl.createLine(this.me, { material: 'PLA', brand: 'PolyMax', colour: w.colour, colourHex: w.hex, spoolKg: 1, locationId: String(locationId) });
        const id = row.id;
        await this.filamentCtl.opening(this.me, id, { ...w.opening });
        for (const [daysAgo, kg] of w.used) await this.filamentCtl.usageEntry(this.me, id, { kg, type: 'used', at: this.at(daysAgo), note: 'Printing' });
        for (const [daysAgo, kg] of w.waste) await this.filamentCtl.usageEntry(this.me, id, { kg, type: 'waste', at: this.at(daysAgo), note: 'Failed print' });
        line = (await filamentLines.findOne({ tenantId: this.t, _id: id }).lean())!;
        made++;
      }
      lineId[`${w.loc}|${w.colour}`] = String(line._id);
    }
    if (made) this.added.push(`${made} filament lines with opening stock and usage`);

    const bills = [
      { invoiceNo: 'PMX/2611', daysAgo: 9, loc: 'nagpur', lines: [{ lineId: lineId['nagpur|Black'], kg: 5, pricePerKg: 950 }, { lineId: lineId['nagpur|White'], kg: 3, pricePerKg: 980 }], confirm: true },
      { invoiceNo: 'PMX/2640', daysAgo: 1, loc: 'pune', lines: [{ lineId: lineId['pune|Black'], kg: 6, pricePerKg: 950 }], confirm: false },
    ];
    for (const b of bills) {
      if ((await supplierBills.find({ tenantId: this.t, supplierId: supplier._id }).select('invoiceNo').lean()).some((x) => same(x.invoiceNo, b.invoiceNo))) continue;
      const subtotal = b.lines.reduce((s, l) => s + l.kg * l.pricePerKg, 0);
      const gst = Math.round(subtotal * 0.18 * 100) / 100;
      const bill = await this.filamentCtl.createBill(this.me, {
        supplierId: String(supplier._id), invoiceNo: b.invoiceNo, date: this.d(-b.daysAgo), locationId: String(this.locations[b.loc]), lines: b.lines, gst,
      });
      if (b.confirm) await this.filamentCtl.confirmBill(this.me, bill.id);
      this.added.push(`supplier bill ${b.invoiceNo}${b.confirm ? ' (confirmed)' : ' (not confirmed)'}`);
    }
  }

  /* ---------- orders ---------- */

  private async seedOrders() {
    /* A. Orbit Toys, part sent: one parcel delivered, billed, sent and paid; one delivered with its bill ready to send. */
    const a = await this.order('Orbit Toys', 'PO-2298', 'bulk', -14, 4, [['Desk Dragon', 'Black', 60], ['Desk Dragon', 'White', 40]]);
    if (a.fresh) {
      await this.harvest(a.lines[0], 30, 9, 'pune');
      await this.harvest(a.lines[0], 30, 6, 'pune', { bad: 2, badReason: 'Stringing' });
      await this.harvest(a.lines[1], 24, 5, 'pune');
      await this.harvest(a.lines[1], 16, 0, 'pune');
      const first = await this.parcel('Orbit Toys', 'pune', 8, [[a.lines[0], 30]]);
      const bill = await this.billing.bills.findOne({ tenantId: this.t, parcelId: first, live: true }).lean();
      if (bill?.status === 'ready') {
        await this.billingCtl.markSent(this.me, String(bill._id));
        await this.billingCtl.record(this.me, {
          clientId: String(this.client('Orbit Toys')), amount: bill.total, mode: 'bank', reference: 'NEFT 4471920', date: this.d(-3),
          allocations: [{ billId: String(bill._id) }],
        });
      }
      await this.parcel('Orbit Toys', 'pune', 4, [[a.lines[0], 30], [a.lines[1], 24]]);
    }

    /* B. Jewel Box, in production and due soon. */
    const b = await this.order('Jewel Box', 'WA 12', 'small', -6, 2, [['Ring Stand', '', 30]]);
    if (b.fresh) await this.harvest(b.lines[0], 18, 1, 'nagpur');

    /* C. Kala Gifts, sent by courier from Nagpur: one parcel late, one in transit with its tracking not sent. */
    const c = await this.order('Kala Gifts', 'KG-018', 'small', -12, -1, [['Pen Cup', '', 20], ['Phone Holder', '', 10]]);
    if (c.fresh) {
      await this.harvest(c.lines[0], 20, 11, 'nagpur');
      await this.harvest(c.lines[1], 10, 3, 'nagpur', { bad: 1, badReason: 'Warped' });
      const late = await this.parcel('Kala Gifts', 'nagpur', 10, [[c.lines[0], 20]], '77310047752');
      await this.deliveryCtl.messageSent(this.me, String(late));
      await this.deliveryCtl.setStatus(this.me, String(late), { status: 'in_transit', location: 'Nagpur hub', at: this.at(9) });
      const moving = await this.parcel('Kala Gifts', 'nagpur', 2, [[c.lines[1], 10]], '77310051884');
      await this.deliveryCtl.setStatus(this.me, String(moving), { status: 'in_transit', location: 'Nagpur hub', at: this.at(1) });
    }

    /* D. Kala Gifts, closed: delivered locally, bill sent and not paid yet. */
    const d = await this.order('Kala Gifts', 'KG-015', 'small', -22, -15, [['Cable Clip', '', 48]]);
    if (d.fresh) {
      await this.harvest(d.lines[0], 48, 19, 'pune');
      const parcel = await this.parcel('Kala Gifts', 'pune', 18, [[d.lines[0], 48]]);
      const bill = await this.billing.bills.findOne({ tenantId: this.t, parcelId: parcel, live: true }).lean();
      if (bill?.status === 'ready') await this.billingCtl.markSent(this.me, String(bill._id));
    }

    /* E. Orbit Toys, new and open: waiting for the plan. */
    await this.order('Orbit Toys', 'PO-2311', 'bulk', -1, 9, [['Desk Dragon', 'Black', 120], ['Cable Clip', '', 200], ['Phone Holder', '', 30]]);
  }

  /** Finds the client's order by its reference, or enters it. `fresh` = entered now, so its follow-up steps run. */
  private async order(client: string, ref: string, type: string, orderedDays: number, dueDays: number, lines: [item: string, variant: string, qty: number][]) {
    const clientId = this.client(client);
    const find = () => this.core.orders.findOne({ tenantId: this.t, clientId, ref }).lean();
    let order = await find();
    let fresh = false;
    if (!order) {
      await this.ordersCtl.create(this.me, {
        clientId: String(clientId), ref, poNumber: ref.startsWith('PO-') ? ref : '', type, orderDate: this.d(orderedDays), dueDate: this.d(dueDays),
        lines: lines.map(([item, variant, qty]) => ({ itemId: String(this.item(item).id), variant, qty })),
      });
      order = (await find())!;
      fresh = true;
      this.added.push(`order ${client} ${ref}`);
    }
    const rows = await this.core.lines.find({ tenantId: this.t, orderId: order._id }).sort({ createdAt: 1, _id: 1 }).lean();
    return { id: order._id, fresh, lines: rows.map((l) => String(l._id)) };
  }

  private async harvest(lineId: string, good: number, daysAgo: number, loc: string, bad?: { bad: number; badReason: string }) {
    await this.ordersCtl.recordHarvest(this.me, lineId, { good, ...bad, locationId: String(this.locations[loc]), harvestedAt: this.at(daysAgo) });
  }

  private async parcel(client: string, loc: string, daysAgo: number, lines: [lineId: string, qty: number][], awb?: string) {
    const clientId = this.client(client);
    await this.deliveryCtl.create(this.me, {
      clientId: String(clientId), locationId: String(this.locations[loc]), shippedOn: this.d(-daysAgo), awb,
      lines: lines.map(([orderLineId, qty]) => ({ orderLineId, qty })),
    });
    const made = await this.core.parcels.findOne({ tenantId: this.t, clientId, locationId: this.locations[loc] }).sort({ createdAt: -1, _id: -1 }).select('_id').lean();
    return made!._id;
  }

  /* ---------- online orders ---------- */

  private async seedShop() {
    const by = this.me.id;
    const t = String(this.t);
    const channelId: Record<string, string> = {};
    for (const [kind, accountName] of [['amazon', 'Printhaus 3D'], ['flipkart', 'Printhaus 3D']] as const) {
      let ch = await this.shop.channels.findOne({ tenantId: this.t, kind }).lean();
      if (!ch) {
        const made = await this.shop.createChannel(t, by, { kind, accountName });
        ch = (await this.shop.channels.findOne({ tenantId: this.t, _id: made.id }).lean())!;
        this.added.push(`channel ${kind}`);
      }
      channelId[kind] = String(ch._id);
    }

    const listings: [channel: string, sku: string, item: string, price: number, piecesPerUnit: number][] = [
      ['amazon', 'PH-RING-STD', 'Ring Stand', 249, 1],
      ['amazon', 'PH-PHONE-HLD', 'Phone Holder', 349, 1],
      ['amazon', 'PH-CLIP-10', 'Cable Clip', 199, 10],
      ['flipkart', 'FK-PENCUP-01', 'Pen Cup', 299, 1],
      ['flipkart', 'FK-RING-01', 'Ring Stand', 239, 1],
    ];
    const listingId: Record<string, string> = {};
    for (const [channel, sku, item, price, piecesPerUnit] of listings) {
      let l = await this.shop.listings.findOne({ tenantId: this.t, channelId: channelId[channel], sku }).select('_id').lean();
      if (!l) {
        await this.shop.createListing(t, by, { channelId: channelId[channel], sku, itemId: String(this.item(item).id), price, piecesPerUnit });
        l = (await this.shop.listings.findOne({ tenantId: this.t, channelId: channelId[channel], sku }).select('_id').lean())!;
        this.added.push(`listing ${sku}`);
      }
      listingId[sku] = String(l._id);
    }

    // Shelf stock in Pune: a minimum and a first count per item. Phone Holder is left low with no
    // restock asked for; Pen Cup is low with a restock request the weekly plan picks up.
    const pune = String(this.locations.pune);
    const shelf: [item: string, minStock: number, counted: number, restock: boolean][] = [
      ['Ring Stand', 20, 34, false],
      ['Phone Holder', 10, 6, false],
      ['Cable Clip', 100, 140, false],
      ['Pen Cup', 12, 5, true],
    ];
    for (const [name, minStock, counted, restock] of shelf) {
      const itemId = this.item(name).id;
      if (await this.shop.shelfItems.exists({ tenantId: this.t, itemId, variant: '', locationId: this.locations.pune })) continue;
      await this.shop.setMinimum(t, by, { itemId: String(itemId), locationId: pune, minStock });
      if (!(await this.shop.moves.exists({ tenantId: this.t, itemId, variant: '' }))) {
        await this.shop.countAdjust(t, by, { itemId: String(itemId), locationId: pune, counted, note: 'First shelf count' });
      }
      if (restock) await this.shop.requestRestock(t, by, { itemId: String(itemId), locationId: pune }).catch(() => null);
      this.added.push(`shelf stock ${name}`);
    }

    const noon = (n: number) => new Date(addDays(this.day, n).getTime() + 6.5 * 3_600_000).toISOString();
    const orders: { channel: string; externalId: string; city: string; ordered: number; dispatch: number; sku: string; qty: number; price: number; then?: 'ship' }[] = [
      { channel: 'amazon', externalId: '408-2291-7731', city: 'Mumbai', ordered: 1, dispatch: 0, sku: 'PH-RING-STD', qty: 2, price: 249 },
      { channel: 'flipkart', externalId: 'OD431057219664', city: 'Indore', ordered: 2, dispatch: -1, sku: 'FK-PENCUP-01', qty: 1, price: 299, then: 'ship' },
      { channel: 'amazon', externalId: '408-7745-1120', city: 'Bengaluru', ordered: 0, dispatch: 2, sku: 'PH-CLIP-10', qty: 3, price: 199 },
    ];
    for (const o of orders) {
      const made = await this.shop.createOrder(t, by, {
        channelId: channelId[o.channel], externalId: o.externalId, buyerCity: o.city, orderedAt: this.at(o.ordered), dispatchBy: noon(o.dispatch),
        lines: [{ listingId: listingId[o.sku], qty: o.qty, price: o.price }],
      });
      if ((made as { alreadyEntered?: boolean }).alreadyEntered) continue;
      if (o.then === 'ship') {
        await this.shop.pack(t, by, (made as { id: string }).id, pune);
        await this.shop.ship(t, (made as { id: string }).id);
      }
      this.added.push(`online order ${o.externalId}`);
    }
  }

  /* ---------- WhatsApp ---------- */

  private async seedDraft() {
    if (await this.whatsapp.drafts.exists({ tenantId: this.t })) return;
    const { tag } = await this.whatsapp.tag(this.t);
    const result = await this.whatsapp.intake({
      tenantId: this.t,
      text: [tag, 'Desk Dragon black 40', 'Cable Clip 100', 'Phone Holder 12', 'Keychain 25'].join('\n'),
      via: 'paste',
      actor: this.me,
      clientId: this.client('Orbit Toys'),
      clientSource: 'picked',
      receivedAt: new Date(),
    });
    if (result.outcome !== 'draft') throw new Error(`the message was not read as a draft (${result.outcome}: ${(result as { message?: string }).message ?? ''})`);
    this.added.push('WhatsApp draft from Orbit Toys');
  }

  /* ---------- weekly plan ---------- */

  private async seedPlan() {
    const week = this.plan.currentWeek();
    const plans = await this.plan.plansOf(this.t, week);
    if (plans.published || plans.draft) return;
    const draft = await this.plan.generate(this.t, this.me.id);
    if (!draft.rows.length) {
      // nothing the generator could place (no printers, no hours left this week…): an empty plan is not published
      await this.plan.discardDraft(this.t, draft.id);
      throw new Error('the generator placed no work this week, so no plan was published');
    }
    await this.plan.publish(this.t, this.me.id, draft.id);
    this.added.push(`published plan for the week of ${ymd(week)} (${draft.rows.length} rows)`);
  }
}
