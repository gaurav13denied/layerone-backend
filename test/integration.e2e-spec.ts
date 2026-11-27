import { getConnectionToken, getModelToken } from '@nestjs/mongoose';
import type { Connection, Model } from 'mongoose';
import { Types } from 'mongoose';
import { BillingService } from '../src/billing/billing.service.js';
import { NotificationsEngine } from '../src/notifications/notifications.engine.js';
import { OrdersCore } from '../src/orders/orders.core.js';
import { PlanService } from '../src/plan/plan.service.js';
import { DEMO_SLUG, SeedService } from '../src/seed/seed.service.js';
import { SettingsService } from '../src/settings/settings.js';
import { bootApp } from './helpers.js';

type Harness = Awaited<ReturnType<typeof bootApp>>;
type Farm = Awaited<ReturnType<Harness['newFarm']>>;

const DAY = 864e5;
const plus = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);

/** The areas working together: one order from first entry to paid, and the cross-module seams. */
describe('integration', () => {
  let t: Harness;
  let engine: NotificationsEngine;
  let core: OrdersCore;
  let billing: BillingService;
  let settings: SettingsService;
  let plan: PlanService;
  let conn: Connection;
  let today: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const model = (name: string) => t.app.get<Model<any>>(getModelToken(name), { strict: false });
  const oid = (id: string) => new Types.ObjectId(id);

  beforeAll(async () => {
    t = await bootApp();
    engine = t.app.get(NotificationsEngine, { strict: false });
    core = t.app.get(OrdersCore, { strict: false });
    billing = t.app.get(BillingService, { strict: false });
    settings = t.app.get(SettingsService, { strict: false });
    plan = t.app.get(PlanService, { strict: false });
    conn = t.app.get<Connection>(getConnectionToken());
    const probe = await t.newFarm('Probe');
    today = (await probe.get('/orders/meta').expect(200)).body.today;
  }, 120_000);
  afterAll(async () => { await t.close(); });

  /** Home after a fresh run of the rules. ("Plan not published" depends on the hour of the week, so it is left out.) */
  async function home(farm: Farm) {
    await engine.runFor(farm.tenantId);
    const d = (await farm.get('/dashboard').expect(200)).body;
    const tile = (key: string) => d.tiles.find((x: { key: string }) => x.key === key) as { value: string | number; label: string; level: string | null };
    const types = (d.notifications as { type: string }[]).map((n) => n.type).filter((x) => x !== 'plan_not_published').sort();
    return { d, tile, types };
  }

  it('client → item, profile and price → order → harvest → parcel → delivered → bill at once → payment → closed and paid', async () => {
    const farm = await t.newFarm('Story');
    const tid = oid(farm.tenantId);
    await farm.patch('/settings/business', { state: 'Maharashtra', billPrefix: 'PH' }).expect(200);
    const nagpur = (await farm.post('/settings/locations', { name: 'Nagpur', courier: 'shiprocket', autoDelivered: false, deliveryDays: 8 }).expect(201)).body;

    /* 1. client */
    const client = (await farm.post('/clients', { name: 'Orbit Toys', legalName: 'Orbit Toys Pvt Ltd', gstin: '27AAACO1234A1Z9', state: 'Maharashtra', paymentTermsDays: 30 }).expect(201)).body;
    let h = await home(farm);
    expect(h.d.hasData).toBe(true);
    expect(h.d.setup).toMatchObject({ clients: true, items: false, firstOrder: false });
    expect(h.tile('crm').value).toBe(1);
    expect(h.types).toEqual([]);

    /* 2. item + print profile + price */
    const ring = (await farm.post('/items', { name: 'Ring Stand', hsn: '3926' }).expect(201)).body;
    await farm.put('/plan/profiles', { itemId: ring.id, piecesPerPlate: 12, minutesPerPlate: 60, gramsPerPiece: 18 }).expect(200);
    await farm.put('/prices', { clientId: client.id, itemId: ring.id, small: 100, bulk: 80 }).expect(200);
    h = await home(farm);
    expect(h.d.setup).toMatchObject({ clients: true, items: true, firstOrder: false });
    expect(h.tile('orders').value).toBe(0);

    /* 3. order: 12 Ring Stands, bulk, due in 5 days */
    const order = (await farm.post('/orders', { clientId: client.id, type: 'bulk', ref: 'PO-2311', dueDate: plus(today, 5), lines: [{ itemId: ring.id, qty: 12 }] }).expect(201)).body;
    const lineId = order.lines[0].id as string;
    h = await home(farm);
    expect(h.d.setup.firstOrder).toBe(true);
    expect(h.tile('orders')).toMatchObject({ value: 1, label: 'open order' });
    expect(h.d.orderTotals).toEqual({ open: 1, atRisk: 0, pieces: 12 });
    expect(h.d.orders[0]).toMatchObject({ id: order.id, ref: 'PO-2311', client: 'Orbit Toys', type: 'Bulk', status: 'Open', risk: null, ordered: 12, printed: 0, sent: 0, delivered: 0, billed: 0, paid: 0 });
    expect(h.types).toEqual(['order_not_on_plan']); // approved and not planned yet
    expect(h.tile('plan').level).toBe('urgent');

    /* 4. harvest: 12 good pieces in Nagpur */
    await farm.post(`/order-lines/${lineId}/harvests`, { good: 12, bad: 1, badReason: 'Stringing', locationId: nagpur.id }).expect(201);
    h = await home(farm);
    expect(h.d.orders[0]).toMatchObject({ status: 'In production', printed: 12, sent: 0 });
    expect(h.d.printedToday).toBe(12);
    expect(h.tile('reports').value).toBe(12);
    expect(h.tile('delivery')).toMatchObject({ value: 12, label: 'pieces ready · 0 parcels in transit' });
    expect(h.types).toEqual([]); // fully printed: nothing left to plan

    /* 5. parcel by courier: booked, on its way */
    const parcel = (await farm.post('/parcels', { clientId: client.id, locationId: nagpur.id, awb: 'AWB-2311', lines: [{ orderLineId: lineId, qty: 12 }] }).expect(201)).body;
    expect(parcel.deliveryStatus).toBe('booked');
    h = await home(farm);
    expect(h.d.orders[0]).toMatchObject({ status: 'Sent', sent: 12, delivered: 0, billed: 0 });
    expect(h.tile('delivery')).toMatchObject({ value: 0, label: 'pieces ready · 1 parcel in transit', level: 'attention' });
    expect(h.types).toEqual(['tracking_not_sent']);
    expect(h.d.money).toEqual({ owed: 0, overdue: 0, billedThisMonth: 0, receivedThisMonth: 0 });
    expect(await model('Bill').countDocuments({ tenantId: tid })).toBe(0); // not delivered: no bill
    await farm.post(`/parcels/${parcel.id}/message-sent`).expect(201);
    await farm.post(`/parcels/${parcel.id}/status`, { status: 'in_transit', location: 'Nagpur hub' }).expect(201);
    expect((await home(farm)).types).toEqual([]);

    /* 6. delivered: the bill exists at once, before anything reads Billing */
    const delivered = (await farm.post(`/parcels/${parcel.id}/status`, { status: 'delivered' }).expect(201)).body;
    expect(delivered.deliveryStatus).toBe('delivered');
    const made = await model('Bill').find({ tenantId: tid }).lean();
    expect(made).toHaveLength(1);
    // 12 × ₹80 (bulk) = ₹960; CGST 9% + SGST 9% = 86.40 + 86.40; total ₹1,132.80
    expect(made[0]).toMatchObject({ status: 'ready', number: expect.stringMatching(/^PH\/\d\d-\d\d\/0001$/), subtotal: 960, cgst: 86.4, sgst: 86.4, igst: 0, total: 1132.8 });
    expect(String(made[0].parcelId)).toBe(parcel.id);
    expect(String((await model('Parcel').findById(parcel.id).lean()).billId)).toBe(String(made[0]._id));
    const billId = String(made[0]._id);

    h = await home(farm);
    expect(h.d.orders).toEqual([]); // every piece delivered: the order is closed
    expect(h.d.orderTotals).toEqual({ open: 0, atRisk: 0, pieces: 0 });
    expect(h.tile('orders').value).toBe(0);
    expect(h.tile('delivery')).toMatchObject({ value: 0, label: 'pieces ready · 0 parcels in transit', level: null });
    expect(h.tile('billing')).toMatchObject({ value: '₹1,133', level: 'attention' });
    expect(h.d.money).toEqual({ owed: 1132.8, overdue: 0, billedThisMonth: 1132.8, receivedThisMonth: 0 });
    expect(h.types).toEqual(['bill_ready']);
    expect(h.d.notifications.find((n: { type: string }) => n.type === 'bill_ready')).toMatchObject({ recordId: billId, href: `/app/billing?bill=${billId}` });
    expect((await farm.get(`/orders/${order.id}`).expect(200)).body).toMatchObject({ status: 'closed', delivered: 12, billed: 12, paid: 0 });

    /* 7. bill sent, then paid in two parts */
    await farm.post(`/bills/${billId}/sent`).expect(201);
    expect((await home(farm)).types).toEqual([]);
    await farm.post('/payments', { clientId: client.id, amount: 500, mode: 'upi', reference: 'UPI-1' }).expect(201);
    h = await home(farm);
    expect(h.types).toEqual(['bill_part_paid']);
    expect(h.d.money).toEqual({ owed: 632.8, overdue: 0, billedThisMonth: 1132.8, receivedThisMonth: 500 });
    expect((await farm.get(`/orders/${order.id}`).expect(200)).body).toMatchObject({ status: 'closed', billed: 12, paid: 0 });
    await farm.post('/payments', { clientId: client.id, amount: 632.8, mode: 'bank', reference: 'NEFT-2' }).expect(201);

    /* 8. closed and paid; Home is quiet */
    h = await home(farm);
    expect(h.types).toEqual([]);
    expect(h.d.counts).toMatchObject({ urgent: 0 });
    expect(h.d.money).toEqual({ owed: 0, overdue: 0, billedThisMonth: 1132.8, receivedThisMonth: 1132.8 });
    expect(h.tile('billing')).toMatchObject({ value: '₹0', level: null });
    expect((await farm.get(`/orders/${order.id}`).expect(200)).body).toMatchObject({ status: 'closed', ordered: 12, printed: 12, sent: 12, delivered: 12, billed: 12, paid: 12 });
    expect((await farm.get(`/bills/${billId}`).expect(200)).body).toMatchObject({ status: 'sent', paidStatus: 'paid', balance: 0 });
    // every notification this story raised closed itself: none is left open, none was deleted
    const rows = await model('Notification').find({ tenantId: tid }).lean();
    expect(rows.filter((n: { resolvedAt: Date | null; type: string }) => !n.resolvedAt && n.type !== 'plan_not_published')).toEqual([]);
    expect([...new Set(rows.map((n: { type: string }) => n.type))].filter((x) => x !== 'plan_not_published').sort()).toEqual(['bill_part_paid', 'bill_ready', 'order_not_on_plan', 'tracking_not_sent']);
  });

  it('a local parcel is billed the moment it is logged, and a billing failure never stops the parcel', async () => {
    const farm = await t.newFarm('Instant');
    const tid = oid(farm.tenantId);
    await farm.patch('/settings/business', { state: 'Maharashtra' }).expect(200);
    const client = (await farm.post('/clients', { name: 'Jewel Box', state: 'Maharashtra' }).expect(201)).body;
    const ring = (await farm.post('/items', { name: 'Ring Stand' }).expect(201)).body;
    await farm.put('/prices', { clientId: client.id, itemId: ring.id, small: 50 }).expect(200);
    const order = (await farm.post('/orders', { clientId: client.id, lines: [{ itemId: ring.id, qty: 10 }] }).expect(201)).body;
    await farm.post(`/order-lines/${order.lines[0].id}/harvests`, { good: 10 }).expect(201);

    // logged = delivered (local): its bill is there without anyone opening Billing
    const first = (await farm.post('/parcels', { clientId: client.id, lines: [{ orderLineId: order.lines[0].id, qty: 4 }] }).expect(201)).body;
    expect(first.deliveryStatus).toBe('delivered');
    let bills = await model('Bill').find({ tenantId: tid }).lean();
    expect(bills).toHaveLength(1);
    expect(bills[0]).toMatchObject({ status: 'ready', total: 236 }); // 4 × 50 + 18%
    expect(String(bills[0].parcelId)).toBe(first.id);

    // the hook fails: the parcel is still logged, the order still moves, and the next Billing read makes the bill
    core.setOnDelivered(() => { throw new Error('billing is down'); });
    try {
      const second = (await farm.post('/parcels', { clientId: client.id, lines: [{ orderLineId: order.lines[0].id, qty: 6 }] }).expect(201)).body;
      expect(second.deliveryStatus).toBe('delivered');
      expect((await farm.get(`/orders/${order.id}`).expect(200)).body).toMatchObject({ status: 'closed', delivered: 10 });
      expect(await model('Bill').countDocuments({ tenantId: tid })).toBe(1);
    } finally {
      core.setOnDelivered((tenantId) => billing.ensureBillsForDeliveredParcels(tenantId));
    }
    expect((await farm.get('/billing/summary').expect(200)).body.billsReadyToSend).toBe(2);
    bills = await model('Bill').find({ tenantId: tid }).lean();
    expect(bills).toHaveLength(2);

    // a billed parcel that the courier brings back can still be recorded as returned; its bill stays for a person to cancel
    const back = (await farm.post(`/parcels/${first.id}/status`, { status: 'returned' }).expect(201)).body;
    expect(back.deliveryStatus).toBe('returned');
    await farm.post(`/parcels/${first.id}/status`, { status: 'in_transit' }).expect(201); // no longer delivered, so it may move again
    await farm.post(`/parcels/${first.id}/status`, { status: 'returned' }).expect(201);
    await engine.runFor(farm.tenantId);
    const open = await model('Notification').find({ tenantId: tid, resolvedAt: null, type: 'parcel_returned' }).lean();
    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({ level: 'urgent', recordId: first.id });
    expect(open[0].detail).toContain('it has a bill');
    expect(await model('Bill').countDocuments({ tenantId: tid, live: true })).toBe(2);
  });

  it('an open order on a published plan shows as in production (planned hook)', async () => {
    const farm = await t.newFarm('Planned');
    const other = await t.newFarm('Not planned');
    const setup = async (f: Farm) => {
      const client = (await f.post('/clients', { name: 'Orbit Toys' }).expect(201)).body;
      const ring = (await f.post('/items', { name: 'Ring Stand' }).expect(201)).body;
      return async (ref: string) => (await f.post('/orders', { clientId: client.id, ref, lines: [{ itemId: ring.id, qty: 10 }] }).expect(201)).body;
    };
    const mine = await setup(farm);
    const order = await mine('A');
    const spare = await mine('B');
    const foreign = await (await setup(other))('C');
    const status = async (f: Farm, id: string) => (await f.get(`/orders/${id}`).expect(200)).body.status;

    // no plan is published for this farm: not planned
    await core.recalc(oid(farm.tenantId), [order.id]);
    expect(await status(farm, order.id)).toBe('open');

    // a stand-in for the weekly plan: this one order of this one farm is on a published plan
    const calls: string[] = [];
    core.setPlannedProvider(async (tenantId, orderId) => {
      calls.push(`${String(tenantId)}|${String(orderId)}`);
      return String(tenantId) === farm.tenantId && String(orderId) === order.id;
    });
    try {
      await core.recalc(oid(farm.tenantId), [order.id, spare.id]);
      await core.recalc(oid(other.tenantId), [foreign.id]);
      expect(await status(farm, order.id)).toBe('in_production');
      expect(await status(farm, spare.id)).toBe('open');
      expect(await status(other, foreign.id)).toBe('open');
      expect(calls.sort()).toEqual([`${farm.tenantId}|${order.id}`, `${farm.tenantId}|${spare.id}`, `${other.tenantId}|${foreign.id}`].sort());
      expect((await farm.get('/dashboard').expect(200)).body.orders.map((o: { id: string; status: string }) => [o.id, o.status]).sort()).toEqual(
        [[order.id, 'In production'], [spare.id, 'Open']].sort(),
      );

      // only an otherwise open order asks the plan: one with pieces sent keeps its own status
      calls.length = 0;
      await farm.post(`/order-lines/${spare.lines[0].id}/harvests`, { good: 10 }).expect(201);
      expect(await status(farm, spare.id)).toBe('in_production'); // from the harvest record
      expect(calls).toEqual([]);

      // taken off the plan: back to open at the next recalc
      core.setPlannedProvider(() => false);
      await core.recalc(oid(farm.tenantId), [order.id]);
      expect(await status(farm, order.id)).toBe('open');
      // a person's own statuses are never touched
      await farm.post(`/orders/${order.id}/cancel`, { reason: 'Client changed their mind' }).expect(201);
      core.setPlannedProvider(() => true);
      await core.recalc(oid(farm.tenantId), [order.id]);
      expect(await status(farm, order.id)).toBe('cancelled');
    } finally {
      // hand the hook back to the weekly plan, which registered itself when the app started
      core.setPlannedProvider((tenantId, orderId) => plan.orderIsPlanned(tenantId, orderId));
    }
  });

  it('parallel first reads create exactly one default location', async () => {
    const indexes = await model('Location').collection.indexes();
    expect(indexes.find((i) => i.name === 'one_default_location')).toMatchObject({ key: { tenantId: 1, isDefault: 1 }, unique: true, partialFilterExpression: { isDefault: true } });

    for (let round = 0; round < 5; round++) {
      const farm = await t.newFarm('Race');
      const tid = oid(farm.tenantId);
      expect(await model('Location').countDocuments({ tenantId: tid })).toBe(0);
      // every route that reads locations through SettingsService, all at once
      const paths = ['/settings', '/settings', '/settings', '/shop', '/shop/orders', '/dashboard', '/dashboard', '/calendar', '/settings', '/settings'];
      const results = await Promise.all([
        ...paths.map((p) => farm.get(p)),
        ...Array.from({ length: 10 }, () => settings.locationsFor(tid)),
      ]);
      for (const [i, p] of paths.entries()) expect([p, (results[i] as { status: number }).status]).toEqual([p, 200]);
      const all = await model('Location').find({ tenantId: tid }).lean();
      expect(all).toHaveLength(1);
      expect(all[0]).toMatchObject({ name: 'Main', isDefault: true, active: true, courier: 'local', autoDelivered: true });
      for (const r of results.slice(paths.length) as { _id: Types.ObjectId }[][]) expect(r.map((l) => String(l._id))).toEqual([String(all[0]._id)]);
    }

    // Orders and Filament read locations through SettingsService too: first reads of a brand-new farm
    // across every area, all at once, all answer 200 and leave exactly one location behind.
    for (let round = 0; round < 8; round++) {
      const farm = await t.newFarm('Race all');
      const tid = oid(farm.tenantId);
      const mixedPaths = ['/settings', '/orders/meta', '/filament', '/delivery/meta', '/shop', '/orders/meta', '/filament', '/settings'];
      const mixed = await Promise.all(mixedPaths.map((p) => farm.get(p)));
      expect(mixed.map((r, i) => [mixedPaths[i], r.status])).toEqual(mixedPaths.map((p) => [p, 200]));
      expect(await model('Location').countDocuments({ tenantId: tid, isDefault: true })).toBe(1);
      expect(await model('Location').countDocuments({ tenantId: tid })).toBe(1);
      // and whatever lost the race works on the next read
      for (const p of ['/settings', '/orders/meta', '/filament', '/delivery/meta', '/shop']) await farm.get(p).expect(200);
    }

    // making another location the default never leaves the farm with two, or with none
    const farm = await t.newFarm('Default');
    const main = (await farm.get('/settings').expect(200)).body.locations[0];
    const second = (await farm.post('/settings/locations', { name: 'Nagpur', isDefault: true }).expect(201)).body;
    let list = (await farm.get('/settings').expect(200)).body.locations as { id: string; isDefault: boolean }[];
    expect(list.filter((l) => l.isDefault).map((l) => l.id)).toEqual([second.id]);
    await farm.patch(`/settings/locations/${main.id}`, { isDefault: true }).expect(200);
    list = (await farm.get('/settings').expect(200)).body.locations;
    expect(list.filter((l) => l.isDefault).map((l) => l.id)).toEqual([main.id]);
    await farm.patch(`/settings/locations/${main.id}`, { isDefault: false }).expect(400);
    await farm.patch(`/settings/locations/${second.id}`, { isDefault: true, closesAt: '08:00' }).expect(400); // closes before it opens
    list = (await farm.get('/settings').expect(200)).body.locations;
    expect(list.filter((l) => l.isDefault).map((l) => l.id)).toEqual([main.id]); // the failed save put the old default back
  });

  it('repairs a farm left with two default locations and re-points its records', async () => {
    const farm = await t.newFarm('Doubled');
    const bystander = await t.newFarm('Bystander');
    const tid = oid(farm.tenantId);
    const Location = model('Location');
    const keep = (await farm.get('/settings').expect(200)).body.locations[0];
    const bystanderMain = (await bystander.get('/settings').expect(200)).body.locations[0];

    // recreate the old damage: the index is taken away, a second default "Main" is written, records are hung on it
    await Location.collection.dropIndex('one_default_location');
    let dupId: string;
    try {
      const dup = await Location.create({ tenantId: tid, name: 'Main', isDefault: true, active: true, courier: 'local', autoDelivered: true });
      dupId = String(dup._id);
      const client = (await farm.post('/clients', { name: 'Orbit Toys' }).expect(201)).body;
      const ring = (await farm.post('/items', { name: 'Ring Stand' }).expect(201)).body;
      const order = (await farm.post('/orders', { clientId: client.id, lines: [{ itemId: ring.id, qty: 10 }] }).expect(201)).body;
      await farm.post(`/order-lines/${order.lines[0].id}/harvests`, { good: 6, locationId: dupId }).expect(201);
      await farm.post('/parcels', { clientId: client.id, locationId: dupId, lines: [{ orderLineId: order.lines[0].id, qty: 2 }] }).expect(201);
      const lineHere = (await farm.post('/filament/lines', { material: 'PLA', colour: 'Black', locationId: keep.id }).expect(201)).body;
      const lineThere = (await farm.post('/filament/lines', { material: 'PLA', colour: 'Black', locationId: dupId }).expect(201)).body;
      const lineOnly = (await farm.post('/filament/lines', { material: 'PLA', colour: 'White', locationId: dupId }).expect(201)).body;
      await farm.post('/shop/shelf/minimum', { itemId: ring.id, locationId: keep.id, minStock: 5 }).expect(201);
      await farm.post('/shop/shelf/minimum', { itemId: ring.id, locationId: dupId, minStock: 9 }).expect(201);
      await farm.post('/shop/shelf/count', { itemId: ring.id, locationId: dupId, counted: 7 }).expect(201);

      const result = await settings.repairDefaultLocations(tid);
      expect(result.kept).toBe(keep.id); // the oldest stays
      expect(result.merged).toEqual([dupId]);
      expect(result.repointed).toMatchObject({ Harvest: 1, Parcel: 1, FilamentLine: 2, ShelfMove: 1, ShelfItem: 1 });
      expect(result.notes.join(' ')).toMatch(/shelf minimum .* kept the higher one/);
      expect(result.notes.join(' ')).toMatch(/1 filament line\(s\) now exist twice/);

      const after = await Location.find({ tenantId: tid }).sort({ createdAt: 1 }).lean();
      expect(after.map((l: { _id: unknown; isDefault: boolean; active: boolean }) => [String(l._id), l.isDefault, l.active])).toEqual([[keep.id, true, true], [dupId, false, false]]);
      // nothing points at the merged location any more
      for (const name of ['Harvest', 'Parcel', 'FilamentLine', 'ShelfMove', 'ShelfItem']) {
        expect([name, await model(name).countDocuments({ tenantId: tid, locationId: oid(dupId) })]).toEqual([name, 0]);
      }
      expect(await model('Harvest').countDocuments({ tenantId: tid, locationId: oid(keep.id) })).toBe(1);
      expect((await model('ShelfItem').find({ tenantId: tid }).lean()).map((s: { minStock: number }) => s.minStock)).toEqual([9]);
      expect((await model('FilamentLine').find({ tenantId: tid, _id: { $in: [lineHere.id, lineThere.id, lineOnly.id] } }).lean()).every((l: { locationId: unknown }) => String(l.locationId) === keep.id)).toBe(true);
      // the farm's screens read the merged data from the one location
      expect((await farm.get('/delivery/stock').expect(200)).body.total).toBe(4);
      expect((await farm.get('/settings').expect(200)).body.multiLocation).toBe(false);

      // idempotent: a second run finds nothing to do; a healthy farm is left alone
      expect(await settings.repairDefaultLocations(tid)).toMatchObject({ kept: keep.id, merged: [], repointed: {} });
      expect(await settings.repairDefaultLocations(bystander.tenantId)).toMatchObject({ kept: bystanderMain.id, merged: [], repointed: {} });
      expect(await Location.countDocuments({ tenantId: oid(bystander.tenantId) })).toBe(1);
    } finally {
      // with the duplicates merged the index builds again (this is what start-up does: repair, then index)
      await settings.onModuleInit();
    }
    expect((await Location.collection.indexes()).some((i) => i.name === 'one_default_location')).toBe(true);
    await expect(Location.create({ tenantId: tid, name: 'Again', isDefault: true })).rejects.toMatchObject({ code: 11000 });
  });

  it('the demo farm is real records, seeded twice with identical counts, topped up when something is missing', async () => {
    process.env.DEMO_ADMIN_EMAIL = 'anil@printhaus.test';
    process.env.DEMO_ADMIN_PASSWORD = 'demo-test-pass';
    const seed = t.app.get(SeedService, { strict: false });
    const bystander = await t.newFarm('Bystander');
    await bystander.post('/clients', { name: 'Orbit Toys' }).expect(201); // same name as a demo client, in another farm

    const collections = async () => (await conn.db!.listCollections().toArray()).map((c) => c.name).sort();
    /** Documents per collection: the demo farm's, and everybody else's. */
    const counts = async (demo: Types.ObjectId | null) => {
      const mine: Record<string, number> = {};
      const others: Record<string, number> = {};
      for (const name of await collections()) {
        const c = conn.db!.collection(name);
        const total = await c.countDocuments();
        const own = demo ? await c.countDocuments(name === 'tenants' ? { _id: demo } : { tenantId: demo }) : 0;
        mine[name] = own;
        others[name] = total - own;
      }
      return { mine, others };
    };
    const before = await counts(null);

    const first = await seed.seedDemo();
    expect(first!.problems).toEqual([]);
    expect(first!.added.length).toBeGreaterThan(30);
    const tenant = await model('Tenant').findOne({ slug: DEMO_SLUG }).lean();
    const tid = tenant._id as Types.ObjectId;
    const one = await counts(tid);

    const second = await seed.seedDemo();
    expect(second).toEqual({ added: [], problems: [] });
    const two = await counts(tid);
    expect(two.mine).toEqual(one.mine);
    // nobody else's data moved, in either run
    delete one.others.notificationruns; // (other tests' farms are not touched by the seed; this collection is per farm and unaffected)
    for (const name of Object.keys(before.others)) expect([name, two.others[name]]).toEqual([name, before.others[name]]);
    expect(await model('Client').countDocuments({ tenantId: oid(bystander.tenantId) })).toBe(1);

    // what the spec's example farm holds
    expect(one.mine).toMatchObject({
      tenants: 1, users: 5, printers: 9, printeraccounts: 4, locations: 2, businesssettings: 1,
      clients: 3, contacts: 3, items: 5, itemprofiles: 6, prices: 7,
      orders: 5, orderlines: 9, harvests: 8, parcels: 5, parcellines: 6, bills: 3, payments: 1,
      suppliers: 1, filamentlines: 4, supplierbills: 2,
      saleschannels: 2, listings: 5, shelfitems: 4, shoporders: 3, restockrequests: 1,
      orderdrafts: 1, messages: 1, planweeks: 1,
    });
    expect(one.mine.planrows).toBeGreaterThan(0);
    expect(await collections()).not.toContain('dashboardsnapshots');
    // no notification is written by the seed: they come from the rules
    expect(one.mine.notifications).toBe(0);

    // the records hang together the way the app made them
    const locs = await model('Location').find({ tenantId: tid }).sort({ isDefault: -1 }).lean();
    expect(locs.map((l: Record<string, unknown>) => [l.name, l.isDefault, l.courier, l.deliveryDays, l.autoDelivered, l.opensAt, l.closesAt])).toEqual([
      ['Pune', true, 'local', 1, true, '09:00', '21:00'],
      ['Nagpur', false, 'shiprocket', 8, false, '09:00', '19:00'],
    ]);
    const statuses = await model('Order').find({ tenantId: tid }).sort({ ref: 1 }).lean();
    expect(statuses.map((o: { ref: string; status: string }) => [o.ref, o.status])).toEqual([
      ['KG-015', 'closed'], ['KG-018', 'sent'], ['PO-2298', 'part_sent'], ['PO-2311', 'in_production'], ['WA 12', 'in_production'], // PO-2311 has no harvest yet: it is on the published plan
    ]);
    const parcels = await model('Parcel').find({ tenantId: tid }).lean();
    expect(parcels.map((p: { deliveryStatus: string }) => p.deliveryStatus).sort()).toEqual(['delivered', 'delivered', 'delivered', 'in_transit', 'in_transit']);
    expect(parcels.filter((p: { deliveryStatus: string; billId: unknown }) => p.deliveryStatus === 'delivered').every((p: { billId: unknown }) => !!p.billId)).toBe(true);
    const bills = await model('Bill').find({ tenantId: tid }).sort({ seq: 1 }).lean();
    expect(bills.map((b: { number: string; status: string }) => [b.number.replace(/\/\d\d-\d\d\//, '/FY/'), b.status])).toEqual([['PH/FY/0001', 'sent'], ['PH/FY/0002', 'ready'], ['PH/FY/0003', 'sent']]);
    // 30 Desk Dragons at the bulk price of ₹180 = 5,400 + 18% = 6,372: the payment settles exactly that bill
    expect(bills[0].total).toBe(6372);
    expect((await model('Payment').findOne({ tenantId: tid }).lean())).toMatchObject({ amount: 6372, mode: 'bank' });

    // signed in as the demo owner: Home runs on those records
    const owner = await t.login('anil@printhaus.test', 'demo-test-pass');
    await engine.runFor(tid);
    const d = (await owner.get('/dashboard').expect(200)).body;
    const tile = (key: string) => d.tiles.find((x: { key: string }) => x.key === key);
    expect(d.hasData).toBe(true);
    expect(d.setup).toEqual({ printers: true, clients: true, items: true, team: true, firstOrder: true });
    expect(tile('orders').value).toBe(4);
    expect(tile('crm').value).toBe(3);
    expect(tile('online_orders').value).toBe(2);
    expect(tile('whatsapp').value).toBe(1);
    expect(tile('printing').value).toBe('6/9');
    expect(tile('delivery').label).toBe('pieces ready · 2 parcels in transit');
    expect(d.planPublished).toBe(true);
    expect(d.money.receivedThisMonth + d.money.owed).toBeGreaterThan(0);
    const types = new Set((d.notifications as { type: string }[]).map((n) => n.type));
    for (const must of ['overdue', 'due_soon', 'whatsapp_draft', 'item_not_recognised', 'billing_details_missing', 'dispatch_today', 'low_shelf_stock', 'parcel_late', 'tracking_not_sent', 'bill_ready', 'print_failed', 'supplier_bill_not_confirmed']) {
      expect([must, types.has(must)]).toEqual([must, true]);
    }
    // the old seeded lines are gone: every notification is a rule's, with a record behind it
    expect((d.notifications as { recordId: string; href: string }[]).every((n) => !!n.recordId && n.href.startsWith('/app/'))).toBe(true);

    // top-up: things removed from the existing demo farm come back, and nothing else is added twice
    const listing = await model('Listing').findOne({ tenantId: tid, sku: 'FK-RING-01' }).lean();
    await model('Listing').deleteOne({ _id: listing._id, tenantId: tid });
    await model('Contact').deleteMany({ tenantId: tid, name: 'Priya Shah' });
    await model('SupplierBill').deleteOne({ tenantId: tid, invoiceNo: 'PMX/2640' });
    const third = await seed.seedDemo();
    expect(third!.problems).toEqual([]);
    expect(third!.added.sort()).toEqual(['contact Priya Shah', 'listing FK-RING-01', 'supplier bill PMX/2640 (not confirmed)']);
    const three = await counts(tid);
    for (const name of ['clients', 'contacts', 'items', 'orders', 'orderlines', 'harvests', 'parcels', 'bills', 'payments', 'listings', 'supplierbills', 'shoporders', 'planweeks', 'planrows', 'orderdrafts', 'filamentlines', 'stockmoves', 'shelfmoves', 'users', 'printers', 'locations']) {
      expect([name, three.mine[name]]).toEqual([name, one.mine[name]]);
    }
  }, 120_000);

  it('a fresh database gets the same demo farm on every start', async () => {
    // a second, empty database: the whole app boots on it and seeds twice
    const other = await bootApp();
    try {
      process.env.DEMO_ADMIN_EMAIL = 'anil@printhaus.test';
      process.env.DEMO_ADMIN_PASSWORD = 'demo-test-pass';
      const seed = other.app.get(SeedService, { strict: false });
      const db = other.app.get<Connection>(getConnectionToken()).db!;
      const counts = async () => {
        const out: Record<string, number> = {};
        for (const c of await db.listCollections().toArray()) out[c.name] = await db.collection(c.name).countDocuments();
        return out;
      };
      expect((await seed.seedDemo())!.problems).toEqual([]);
      const one = await counts();
      expect(await seed.seedDemo()).toEqual({ added: [], problems: [] });
      expect(await counts()).toEqual(one);
      expect(one).toMatchObject({ tenants: 1, clients: 3, items: 5, orders: 5, parcels: 5, bills: 3, payments: 1, shoporders: 3, orderdrafts: 1 });
    } finally {
      await other.close();
    }
  }, 120_000);
});
