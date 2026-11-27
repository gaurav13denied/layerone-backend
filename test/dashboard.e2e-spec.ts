import { getConnectionToken } from '@nestjs/mongoose';
import type { Connection } from 'mongoose';
import { NotificationsEngine } from '../src/notifications/notifications.engine.js';
import { bootApp } from './helpers.js';

type Harness = Awaited<ReturnType<typeof bootApp>>;
type Farm = Awaited<ReturnType<Harness['newFarm']>>;

const DAY = 864e5;
const plus = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);
const farmDay = (at: Date) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(at);

/** Home: every figure is worked out from records made through the real API. */
describe('dashboard on real data', () => {
  let t: Harness;
  let engine: NotificationsEngine;
  let today: string;

  beforeAll(async () => {
    t = await bootApp();
    engine = t.app.get(NotificationsEngine, { strict: false });
    const probe = await t.newFarm('Probe');
    today = (await probe.get('/orders/meta').expect(200)).body.today;
  }, 120_000);
  afterAll(async () => { await t.close(); });

  /** The dashboard after a fresh run of the rules, so the notification list is current. */
  const dash = async (who: Pick<Farm, 'get'>, farm: Farm) => {
    await engine.runFor(farm.tenantId);
    return (await who.get('/dashboard').expect(200)).body;
  };
  const tile = (d: { tiles: { key: string; value: unknown; label: string; level: string | null }[] }, key: string) => d.tiles.find((x) => x.key === key);

  it('a brand-new farm shows zeros, an honest checklist and no leftovers from a snapshot', async () => {
    const farm = await t.newFarm('Empty');
    const d = await dash(farm, farm);
    expect(d.hasData).toBe(false);
    expect(d.setup).toEqual({ printers: false, clients: false, items: false, team: false, firstOrder: false });
    expect(d.counts).toEqual({ urgent: 0, attention: 0, info: 0 });
    expect(d.notifications).toEqual([]);
    expect(d.teamSize).toBe(1);
    expect(d.tiles.map((x: { key: string }) => x.key)).toEqual([
      'whatsapp', 'orders', 'online_orders', 'plan', 'printing', 'filament', 'delivery', 'billing', 'reports', 'crm', 'calendar',
    ]);
    expect(d.tiles.map((x: { key: string; value: unknown; label: string }) => [x.key, x.value, x.label])).toEqual([
      ['whatsapp', 0, 'drafts to review'],
      ['orders', 0, 'open orders'],
      ['online_orders', 0, 'orders to pack'],
      ['plan', '0%', 'no plan published this week'],
      ['printing', '0/0', 'printers printing'],
      ['filament', 0, 'lines to buy'],
      ['delivery', 0, 'pieces ready · 0 parcels in transit'],
      ['billing', '₹0', 'owed to you'],
      ['reports', 0, 'pieces printed today'],
      ['crm', 0, 'active clients'],
      ['calendar', 0, 'plates finishing today'],
    ]);
    expect(d.tiles.every((x: { level: unknown }) => x.level === null)).toBe(true);
    expect(d.production).toHaveLength(7);
    expect(d.production.map((p: { day: string }) => p.day)).toEqual(['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']);
    expect(d.production.every((p: { planned: number; printed: number }) => p.planned === 0 && p.printed === 0)).toBe(true);
    expect(d.production.filter((p: { today: boolean }) => p.today)).toHaveLength(1);
    expect(d.printedToday).toBe(0);
    expect(d.planPublished).toBe(false);
    expect(d.printers).toEqual([]);
    expect(d.orders).toEqual([]);
    expect(d.orderTotals).toEqual({ open: 0, atRisk: 0, pieces: 0 });
    expect(d.money).toEqual({ owed: 0, overdue: 0, billedThisMonth: 0, receivedThisMonth: 0 });

    // the old snapshot is gone: no model, no collection, nothing made at sign-up
    const conn = t.app.get<Connection>(getConnectionToken());
    expect(Object.keys(conn.models)).not.toContain('DashboardSnapshot');
    expect((await conn.db!.listCollections().toArray()).map((c) => c.name)).not.toContain('dashboardsnapshots');
  });

  it('every tile, KPI, chart and list matches numbers worked out by hand', async () => {
    const farm = await t.newFarm('Numbers');
    const other = await t.newFarm('Other'); // must stay untouched

    /* setup: business state, a second (courier) location, two clients, one item with prices */
    await farm.patch('/settings/business', { state: 'Maharashtra' }).expect(200);
    const main = (await farm.get('/settings').expect(200)).body.locations[0];
    const nagpur = (await farm.post('/settings/locations', { name: 'Nagpur', courier: 'shiprocket', autoDelivered: false, deliveryDays: 8 }).expect(201)).body;
    const a = (await farm.post('/clients', { name: 'Orbit Toys', gstin: '27AAACO1234A1Z9', state: 'Maharashtra', paymentTermsDays: 30 }).expect(201)).body;
    const b = (await farm.post('/clients', { name: 'Jewel Box', gstin: '27AAACJ1234A1Z9', state: 'Maharashtra' }).expect(201)).body;
    const ring = (await farm.post('/items', { name: 'Ring Stand' }).expect(201)).body;
    await farm.put('/prices', { clientId: a.id, itemId: ring.id, small: 100, bulk: 80 }).expect(200);

    /* printers: one printing (30 minutes left), one waiting for harvest, one idle */
    const account = (await farm.post('/printer-accounts', { label: 'Voron', connection: 'moonraker' }).expect(201)).body;
    const connector = (await farm.post('/connectors', { name: 'Office PC' }).expect(201)).body;
    await t.http().post('/api/connector/sync').set('x-connector-key', connector.key)
      .send({ accountId: account.id, printers: [{ serial: 'V1', name: 'Voron-1', state: 'printing', percent: 40, minutesLeft: 30, jobName: 'ring.gcode' }] }).expect(201);
    const sent = new Date();
    const p2 = (await farm.post('/printers', { name: 'Ender-1', brand: 'Creality' }).expect(201)).body;
    await farm.post(`/printers/${p2.id}/state`, { state: 'harvest' }).expect(201);
    await farm.post('/printers', { name: 'Ender-2', brand: 'Creality' }).expect(201);

    /* orders
     * 1: Orbit, small, 10 pieces, due in 10 days. 6 printed in Main, 4 of them sent (local = delivered at once).
     * 2: Jewel Box, 5 pieces, due tomorrow, nothing printed  -> due soon.
     * 3: Orbit, 8 pieces, due 2 days ago. 3 printed in Nagpur, 2 sent by courier (booked, in transit) -> overdue. */
    const o1 = (await farm.post('/orders', { clientId: a.id, type: 'small', ref: 'PO-1', dueDate: plus(today, 10), lines: [{ itemId: ring.id, qty: 10 }] }).expect(201)).body;
    const o2 = (await farm.post('/orders', { clientId: b.id, ref: 'JB-2', dueDate: plus(today, 1), lines: [{ itemId: ring.id, qty: 5 }] }).expect(201)).body;
    const o3 = (await farm.post('/orders', { clientId: a.id, type: 'small', ref: 'PO-3', orderDate: plus(today, -5), dueDate: plus(today, -2), lines: [{ itemId: ring.id, qty: 8 }] }).expect(201)).body;
    await farm.post(`/order-lines/${o1.lines[0].id}/harvests`, { good: 6, locationId: main.id }).expect(201);
    await farm.post(`/order-lines/${o3.lines[0].id}/harvests`, { good: 3, bad: 1, badReason: 'Warped', locationId: nagpur.id }).expect(201);
    const parcel = (await farm.post('/parcels', { clientId: a.id, locationId: main.id, lines: [{ orderLineId: o1.lines[0].id, qty: 4 }] }).expect(201)).body;
    await farm.post('/parcels', { clientId: a.id, locationId: nagpur.id, awb: 'AWB-1', lines: [{ orderLineId: o3.lines[0].id, qty: 2 }] }).expect(201);

    /* billing: the delivered parcel's bill is 4 × ₹100 = ₹400 + 18% GST (same state: 36 + 36) = ₹472. ₹100 received. */
    const bills = (await farm.get('/bills').expect(200)).body;
    const billList = Array.isArray(bills) ? bills : bills.bills;
    expect(billList).toHaveLength(1);
    expect(billList[0]).toMatchObject({ total: 472, status: 'ready' });
    await farm.post(`/bills/${billList[0].id}/sent`).expect(201);
    await farm.post('/payments', { clientId: a.id, amount: 100, mode: 'upi', reference: 'UPI-1' }).expect(201);

    /* online orders: one channel, one listing, two orders to pack */
    const amazon = (await farm.post('/shop/channels', { kind: 'amazon', accountName: 'Main seller account' }).expect(201)).body;
    const listing = (await farm.post('/shop/listings', { channelId: amazon.id, sku: 'RING-1', itemId: ring.id, price: 249 }).expect(201)).body;
    for (const externalId of ['408-1', '408-2']) {
      await farm.post('/shop/orders', { channelId: amazon.id, externalId, dispatchBy: new Date(Date.now() + 3 * DAY).toISOString(), lines: [{ listingId: listing.id, qty: 1 }] }).expect(201);
    }

    /* filament: 2 kg opening, 1.8 kg used today -> 0.2 kg left. Average weekly use 1.8 / 4 = 0.45; buy point 0.45 × 1.2 = 0.54 -> buy. */
    const line = (await farm.post('/filament/lines', { material: 'PLA', brand: 'PolyMax', colour: 'Black', spoolKg: 1, safetyPct: 20 }).expect(201)).body;
    await farm.post(`/filament/lines/${line.id}/opening`, { sealedSpools: 2 }).expect(201);
    await farm.post(`/filament/lines/${line.id}/usage`, { kg: 1.8, type: 'used' }).expect(201);
    await farm.post('/filament/lines', { material: 'PLA', brand: 'PolyMax', colour: 'White' }).expect(201); // no stock, no use: nothing to buy

    /* WhatsApp: one pasted message becomes one pending draft */
    const pasted = (await farm.post('/whatsapp/intake', { text: '#ORDER\nRing Stand 12', clientId: b.id }).expect(201)).body;
    expect(pasted.outcome).toBe('draft');

    const d = await dash(farm, farm);

    expect(d.hasData).toBe(true);
    expect(d.setup).toEqual({ printers: true, clients: true, items: true, team: false, firstOrder: true });
    expect(d.teamSize).toBe(1);

    // tiles
    expect(tile(d, 'whatsapp')).toMatchObject({ value: 1, label: 'draft to review' });
    expect(tile(d, 'orders')).toMatchObject({ value: 3, label: 'open orders' });
    expect(tile(d, 'online_orders')).toMatchObject({ value: 2, label: 'orders to pack' });
    expect(tile(d, 'plan')).toMatchObject({ value: '0%', label: 'no plan published this week' });
    expect(tile(d, 'printing')).toMatchObject({ value: '1/3', label: 'printers printing' });
    expect(tile(d, 'filament')).toMatchObject({ value: 1, label: 'line to buy' });
    // printed stock: 6 − 4 in Main, 3 − 2 in Nagpur = 3; the courier parcel is still on its way
    expect(tile(d, 'delivery')).toMatchObject({ value: 3, label: 'pieces ready · 1 parcel in transit' });
    expect(tile(d, 'billing')).toMatchObject({ value: '₹372', label: 'owed to you' });
    expect(tile(d, 'reports')).toMatchObject({ value: 9, label: 'pieces printed today' }); // 6 + 3 good pieces
    expect(tile(d, 'crm')).toMatchObject({ value: 2, label: 'active clients' });
    const finishing = farmDay(new Date(sent.getTime() + 30 * 60_000)) === farmDay(new Date()) ? 1 : 0;
    expect(tile(d, 'calendar')).toMatchObject({ value: finishing, label: finishing === 1 ? 'plate finishing today' : 'plates finishing today' });

    // money
    expect(d.money).toEqual({ owed: 372, overdue: 0, billedThisMonth: 472, receivedThisMonth: 100 });

    // production: nothing planned, 9 good pieces today
    expect(d.printedToday).toBe(9);
    expect(d.planPublished).toBe(false);
    const todayBar = d.production.find((p: { today: boolean }) => p.today);
    expect(todayBar).toMatchObject({ date: today, planned: 0, printed: 9, future: false });
    expect(d.production.reduce((s: number, p: { printed: number }) => s + p.printed, 0)).toBe(9);
    expect(d.production.reduce((s: number, p: { planned: number }) => s + p.planned, 0)).toBe(0);

    // printers, straight from the Printer records
    expect(d.printers.map((p: { name: string; state: string; percent: number; minutesLeft: number }) => [p.name, p.state, p.percent, p.minutesLeft])).toEqual([
      ['Ender-1', 'harvest', 100, 0],
      ['Ender-2', 'idle', 0, 0],
      ['Voron-1', 'printing', 40, 30],
    ]);
    expect(d.printers.find((p: { name: string }) => p.name === 'Voron-1')).toMatchObject({ job: 'ring.gcode', model: 'Klipper' });

    // open orders, soonest due first, with the five markers
    expect(d.orderTotals).toEqual({ open: 3, atRisk: 2, pieces: 23 });
    expect(d.orders.map((o: Record<string, unknown>) => [o.ref, o.client, o.type, o.dueAt, o.status, o.risk, o.ordered, o.printed, o.sent, o.delivered, o.billed, o.paid])).toEqual([
      ['PO-3', 'Orbit Toys', 'Small', plus(today, -2), 'Part sent', 'urgent', 8, 3, 2, 0, 0, 0],
      ['JB-2', 'Jewel Box', 'Small', plus(today, 1), 'Open', 'attention', 5, 0, 0, 0, 0, 0],
      ['PO-1', 'Orbit Toys', 'Small', plus(today, 10), 'Part sent', null, 10, 6, 4, 4, 4, 0],
    ]);
    expect(d.orders.map((o: { id: string }) => o.id)).toEqual([o3.id, o2.id, o1.id]);

    // the counts are the notification list, and a tile's stripe is its area's worst level
    const levels = d.notifications.map((n: { level: string }) => n.level);
    expect(d.counts).toEqual({
      urgent: levels.filter((l: string) => l === 'urgent').length,
      attention: levels.filter((l: string) => l === 'attention').length,
      info: levels.filter((l: string) => l === 'info').length,
    });
    // ('plan not published' only starts at Monday noon, so it is left out of this fixed list)
    const types = d.notifications.map((n: { type: string }) => n.type).filter((x: string) => x !== 'plan_not_published').sort();
    expect(types).toEqual([
      'bill_part_paid', 'buy_now', 'due_soon',
      'order_not_on_plan', 'order_not_on_plan', 'order_not_on_plan', // no plan covers the three open orders
      'overdue', 'tracking_not_sent', 'whatsapp_draft',
    ]);
    expect(tile(d, 'orders')!.level).toBe('urgent'); // overdue
    expect(tile(d, 'whatsapp')!.level).toBe('info'); // only the draft, not the overdue order
    expect(tile(d, 'filament')!.level).toBe('urgent');
    expect(tile(d, 'delivery')!.level).toBe('attention');
    expect(tile(d, 'billing')!.level).toBe('attention');
    expect(tile(d, 'crm')!.level).toBe(null);
    expect(tile(d, 'plan')!.level).toBe('urgent'); // orders not on the plan
    expect(tile(d, 'printing')!.level).toBe(null); // a plate that only just finished is not waiting yet

    // every notification names its record and where a tap goes
    const byType = Object.fromEntries(d.notifications.map((n: { type: string }) => [n.type, n]));
    expect(byType.overdue).toMatchObject({ area: 'orders', recordType: 'order', recordId: o3.id, href: `/app/orders?order=${o3.id}` });
    expect(byType.bill_part_paid).toMatchObject({ recordType: 'bill', recordId: billList[0].id, href: `/app/billing?bill=${billList[0].id}` });
    expect(byType.buy_now).toMatchObject({ recordType: 'filamentLine', recordId: line.id, href: `/app/filament?tab=buy&line=${line.id}` });
    expect(byType.whatsapp_draft.href).toBe(`/app/whatsapp?draft=${pasted.draftId}`);

    // pay the rest: the order line's 4 delivered pieces become paid, and nothing is owed
    await farm.post('/payments', { clientId: a.id, amount: 372, mode: 'bank' }).expect(201);
    const paid = await dash(farm, farm);
    expect(paid.money).toEqual({ owed: 0, overdue: 0, billedThisMonth: 472, receivedThisMonth: 472 });
    expect(tile(paid, 'billing')).toMatchObject({ value: '₹0', level: null });
    expect(paid.orders.find((o: { ref: string }) => o.ref === 'PO-1')).toMatchObject({ billed: 4, paid: 4 });

    // a second person makes the team step done
    await farm.member('manager');
    expect((await dash(farm, farm)).setup.team).toBe(true);

    // the other farm saw none of it
    const quiet = await dash(other, other);
    expect(quiet.hasData).toBe(false);
    expect(quiet.orders).toEqual([]);
    expect(quiet.printers).toEqual([]);
    expect(quiet.notifications).toEqual([]);
    expect(quiet.tiles.find((x: { key: string }) => x.key === 'crm').value).toBe(0);
    void parcel;
  });

  it('a published plan drives the plan tile and the planned line of the chart', async () => {
    const farm = await t.newFarm('Planned');
    const client = (await farm.post('/clients', { name: 'Orbit Toys' }).expect(201)).body;
    const ring = (await farm.post('/items', { name: 'Ring Stand' }).expect(201)).body;
    await farm.put('/plan/profiles', { itemId: ring.id, piecesPerPlate: 12, minutesPerPlate: 60, gramsPerPiece: 20, filamentLine: { material: 'PLA', brand: 'PolyMax', colour: 'Black' } }).expect(200);
    await farm.post('/printers', { name: 'P1S-1', brand: 'Bambu Lab', model: 'P1S' }).expect(201);
    await farm.post('/orders', { clientId: client.id, dueDate: plus(today, 20), lines: [{ itemId: ring.id, qty: 24 }] }).expect(201);

    const before = await dash(farm, farm);
    expect(tile(before, 'plan')).toMatchObject({ value: '0%', label: 'no plan published this week' });
    expect(before.notifications.map((n: { type: string }) => n.type)).toContain('order_not_on_plan');
    expect(tile(before, 'plan')!.level).toBe('urgent');

    const draft = (await farm.post('/plan/generate', {}).expect(201)).body;
    await farm.post(`/plan/weeks/${draft.id}/publish`).expect(201);
    const d = await dash(farm, farm);
    expect(draft.rows).toBe(1); // one row: 2 plates of 12 on the one printer
    const kpis = (await farm.get('/plan').expect(200)).body.kpis;
    expect(kpis.plannedPieces).toBe(24);
    expect(d.planPublished).toBe(true);
    expect(tile(d, 'plan')).toMatchObject({ value: `${draft.capacityUsedPct}%`, label: 'of capacity used' });
    expect(d.production.reduce((s: number, p: { planned: number }) => s + p.planned, 0)).toBe(24);
    expect(d.notifications.map((n: { type: string }) => n.type)).not.toContain('order_not_on_plan');
  });

  it('leaves out the sections of switched-off modules', async () => {
    const admin = await t.superAdmin();
    const farm = await t.newFarm('Mods');
    const client = (await farm.post('/clients', { name: 'Orbit Toys' }).expect(201)).body;
    const ring = (await farm.post('/items', { name: 'Ring Stand' }).expect(201)).body;
    await farm.post('/printers', { name: 'Ender-1' }).expect(201);
    await farm.post('/orders', { clientId: client.id, orderDate: plus(today, -4), dueDate: plus(today, -1), lines: [{ itemId: ring.id, qty: 5 }] }).expect(201);

    await admin.patch(`/admin/tenants/${farm.tenantId}`, { modules: ['orders'] }).expect(200);
    const d = await dash(farm, farm);
    expect(d.tiles.map((x: { key: string }) => x.key)).toEqual(['orders', 'crm']);
    expect(d.money).toBeNull();
    expect(d.production).toEqual([]);
    expect(d.printers).toEqual([]);
    expect(d.orders).toHaveLength(1);
    expect(d.orderTotals).toEqual({ open: 1, atRisk: 1, pieces: 5 });
    expect(d.hasData).toBe(true);
    expect(d.notifications.map((n: { type: string }) => n.type)).toEqual(['overdue']);

    await admin.patch(`/admin/tenants/${farm.tenantId}`, { modules: ['billing', 'printing'] }).expect(200);
    const e = await dash(farm, farm);
    expect(e.tiles.map((x: { key: string }) => x.key)).toEqual(['printing', 'billing', 'crm']);
    expect(e.orders).toEqual([]);
    expect(e.orderTotals).toBeNull();
    expect(e.printers).toHaveLength(1);
    expect(e.production).toHaveLength(7);
    expect(e.money).toEqual({ owed: 0, overdue: 0, billedThisMonth: 0, receivedThisMonth: 0 });
    expect(e.notifications).toEqual([]);
  });

  it('is open to every role of the farm and to nobody else', async () => {
    const farm = await t.newFarm('Roles');
    for (const role of ['manager', 'operator', 'packer', 'accountant'] as const) {
      const who = await farm.member(role);
      const d = (await who.get('/dashboard').expect(200)).body;
      expect(d.teamSize).toBeGreaterThan(1);
    }
    await t.http().get('/api/dashboard').expect(401);
    const admin = await t.superAdmin();
    await admin.get('/dashboard').expect(403);
  });

  it('answers in well under a second for a farm with a few hundred orders', async () => {
    const farm = await t.newFarm('Busy');
    const client = (await farm.post('/clients', { name: 'Orbit Toys', state: 'Maharashtra', gstin: '27AAACO1234A1Z9' }).expect(201)).body;
    const items = [];
    for (const name of ['Ring Stand', 'Pen Cup', 'Cable Clip']) items.push((await farm.post('/items', { name }).expect(201)).body);
    for (let i = 0; i < 4; i++) await farm.post('/printers', { name: `P-${i}` }).expect(201);
    const ORDERS = 300;
    let lineIds: string[] = [];
    for (let i = 0; i < ORDERS; i++) {
      const o = (await farm.post('/orders', {
        clientId: client.id, dueDate: plus(today, (i % 30) - 3), orderDate: plus(today, -5),
        lines: [{ itemId: items[i % 3].id, qty: 10 + (i % 7) }, { itemId: items[(i + 1) % 3].id, qty: 5 }],
      }).expect(201)).body;
      if (i % 5 === 0) lineIds.push(o.lines[0].id);
    }
    for (const id of lineIds) await farm.post(`/order-lines/${id}/harvests`, { good: 4 }).expect(201);
    lineIds = [];

    // first read: the rules engine runs too (hundreds of notifications to open)
    let at = Date.now();
    const first = (await farm.get('/dashboard').expect(200)).body;
    const firstMs = Date.now() - at;
    expect(first.orderTotals.open).toBe(ORDERS);
    expect(first.orders).toHaveLength(6);
    expect(first.printedToday).toBe(60 * 4);

    // a forced fresh run of the rules plus the read
    at = Date.now();
    await engine.runFor(farm.tenantId);
    await farm.get('/dashboard').expect(200);
    const againMs = Date.now() - at;

    // the usual read, inside the engine's one-minute window
    at = Date.now();
    const warm = (await farm.get('/dashboard').expect(200)).body;
    const warmMs = Date.now() - at;
    expect(warm.orderTotals.open).toBe(ORDERS);

    console.info(`dashboard with ${ORDERS} orders: first read ${firstMs} ms, rules + read ${againMs} ms, warm read ${warmMs} ms`);
    expect(firstMs).toBeLessThan(1000);
    expect(againMs).toBeLessThan(1000);
    expect(warmMs).toBeLessThan(600);
  }, 180_000);
});
