import { getModelToken } from '@nestjs/mongoose';
import type { Model } from 'mongoose';
import { Types } from 'mongoose';
import { OrdersSummaryService } from '../src/orders/orders.summary.js';
import { bootApp } from './helpers.js';

type Harness = Awaited<ReturnType<typeof bootApp>>;
type Farm = Awaited<ReturnType<Harness['newFarm']>>;

const plus = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 864e5).toISOString().slice(0, 10);
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const short = (day: string) => `${Number(day.slice(8))} ${MONTHS[Number(day.slice(5, 7)) - 1]}`;

/** Sprint 5: orders, harvest records, printed stock, parcels and delivery. */
describe('orders, parcels, printed stock and delivery', () => {
  let t: Harness;
  let today: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const model = (name: string) => t.app.get<Model<any>>(getModelToken(name), { strict: false });

  beforeAll(async () => {
    t = await bootApp();
    const probe = await t.newFarm('Probe');
    today = (await probe.get('/orders/meta').expect(200)).body.today;
  }, 120_000);
  afterAll(async () => { await t.close(); });

  /** A client with a contact, an item without variants and one with. */
  async function seed(farm: Farm, clientName = 'Orbit Toys') {
    const client = (await farm.post('/clients', { name: clientName, defaultOrderType: 'bulk' }).expect(201)).body;
    await farm.post(`/clients/${client.id}/contacts`, { name: 'Priya Shah', phone: '98765 43210', whatsappOptIn: true }).expect(201);
    const ring = (await farm.post('/items', { name: 'Ring Stand' }).expect(201)).body;
    const dragon = (await farm.post('/items', { name: 'Desk Dragon', variants: ['Black', 'White'] }).expect(201)).body;
    return { client, ring, dragon };
  }

  /** A second location that ships by courier (the default one is local and auto-delivered). */
  async function courierLocation(farm: Farm, deliveryDays = 3) {
    await farm.get('/orders/meta').expect(200); // makes the default location
    const loc = await model('Location').create({
      tenantId: new Types.ObjectId(farm.tenantId), name: 'Nagpur unit', city: 'Nagpur', courier: 'shiprocket', autoDelivered: false, deliveryDays,
    });
    return String(loc._id);
  }

  const order = async (farm: Farm, body: object) => (await farm.post('/orders', body).expect(201)).body;
  const harvest = (farm: Farm, lineId: string, body: object) => farm.post(`/order-lines/${lineId}/harvests`, body);
  const getOrder = async (farm: Farm, id: string) => (await farm.get(`/orders/${id}`).expect(200)).body;
  const markers = (o: Record<string, number>) => [o.ordered, o.printed, o.sent, o.delivered, o.billed, o.paid];

  it('fills the defaults: today, due in 7 days, type from the client, a running number', async () => {
    const farm = await t.newFarm('Defaults');
    const { client, ring } = await seed(farm);

    const meta = (await farm.get('/orders/meta').expect(200)).body;
    expect(meta).toMatchObject({ dueDateDefaultDays: 7, badReasons: ['Stringing', 'Warped', 'Layer shift', 'Broke off plate', 'Other'] });
    // a farm with no location gets its default one lazily: Main, local, delivered when logged
    expect(meta.locations).toHaveLength(1);
    expect(meta.locations[0]).toMatchObject({ name: 'Main', courier: 'local', autoDelivered: true, isDefault: true });

    const o = await order(farm, { clientId: client.id, lines: [{ itemId: ring.id, qty: 30 }] });
    expect(o).toMatchObject({
      status: 'open', type: 'bulk', source: 'manual', orderDate: today, dueDate: plus(today, 7),
      number: 1, ref: '#1', client: 'Orbit Toys', ordered: 30, printed: 0, sent: 0, delivered: 0, billed: 0, paid: 0, warnings: [],
    });
    expect(o.lines[0]).toMatchObject({ item: 'Ring Stand', qty: 30, packOf: 1, ordered: 30 });
    expect(JSON.stringify(o)).not.toMatch(/price|amount|rate/i); // orders carry no prices

    // explicit values win; the reference is what is shown
    const o2 = await order(farm, {
      clientId: client.id, ref: 'WA 10 Oct', poNumber: 'PO-77', type: 'small', orderDate: plus(today, -3), dueDate: plus(today, 20),
      lines: [{ itemId: ring.id, qty: 5 }],
    });
    expect(o2).toMatchObject({ number: 2, ref: 'WA 10 Oct', poNumber: 'PO-77', type: 'small', orderDate: plus(today, -3), dueDate: plus(today, 20) });

    // the farm's own "due date default" setting is used
    await model('BusinessSettings').create({ tenantId: new Types.ObjectId(farm.tenantId), dueDateDefaultDays: 10 });
    const o3 = await order(farm, { clientId: client.id, orderDate: plus(today, -1), lines: [{ itemId: ring.id, qty: 1 }] });
    expect(o3.dueDate).toBe(plus(today, 9));
  });

  it('counts pack units: 20 pairs are 40 pieces', async () => {
    const farm = await t.newFarm('Packs');
    const { client, ring, dragon } = await seed(farm);
    const o = await order(farm, {
      clientId: client.id,
      lines: [{ itemId: dragon.id, variant: 'black', qty: 20, packOf: 2, note: '20 pairs as per PO' }, { itemId: ring.id, qty: 30 }],
    });
    expect(o.lines[0]).toMatchObject({ item: 'Desk Dragon', variant: 'Black', qty: 20, packOf: 2, ordered: 40, note: '20 pairs as per PO' });
    expect(o.ordered).toBe(70);
    expect(o.left).toBe(70);
  });

  it('rejects bad order input', async () => {
    const farm = await t.newFarm('Validation');
    const { client, ring, dragon } = await seed(farm);
    const other = (await farm.post('/clients', { name: 'Zed Retail' }).expect(201)).body;
    const custom = (await farm.post('/items', { name: 'Zed Logo', clientId: other.id }).expect(201)).body;
    const line = { itemId: ring.id, qty: 1 };
    await farm.post('/orders', { clientId: client.id, lines: [] }).expect(400);
    await farm.post('/orders', { lines: [line] }).expect(400);
    await farm.post('/orders', { clientId: new Types.ObjectId().toString(), lines: [line] }).expect(404);
    await farm.post('/orders', { clientId: client.id, lines: [{ itemId: new Types.ObjectId().toString(), qty: 1 }] }).expect(404);
    await farm.post('/orders', { clientId: client.id, lines: [{ itemId: ring.id, qty: 0 }] }).expect(400);
    await farm.post('/orders', { clientId: client.id, lines: [{ itemId: ring.id, qty: 1, packOf: 0 }] }).expect(400);
    await farm.post('/orders', { clientId: client.id, lines: [{ itemId: dragon.id, qty: 1 }] }).expect(400); // variant needed
    await farm.post('/orders', { clientId: client.id, lines: [{ itemId: dragon.id, variant: 'Pink', qty: 1 }] }).expect(400);
    await farm.post('/orders', { clientId: client.id, lines: [{ itemId: ring.id, variant: 'Black', qty: 1 }] }).expect(400);
    await farm.post('/orders', { clientId: client.id, lines: [{ itemId: custom.id, qty: 1 }] }).expect(400); // another client's item
    await farm.post('/orders', { clientId: client.id, orderDate: today, dueDate: plus(today, -1), lines: [line] }).expect(400);
    await farm.post('/orders', { clientId: client.id, dueDate: '2026-13-45', lines: [line] }).expect(400);
    await farm.post('/orders', { clientId: client.id, type: 'huge', lines: [line] }).expect(400);
    await farm.get('/orders/not-an-id').expect(404);
    await farm.get('/orders?status=nonsense').expect(400);
    expect((await farm.get('/orders').expect(200)).body.orders).toHaveLength(0);
  });

  it('warns about duplicates without blocking the save', async () => {
    const farm = await t.newFarm('Dupes');
    const { client, ring, dragon } = await seed(farm);
    const body = { clientId: client.id, lines: [{ itemId: ring.id, qty: 30 }] };
    expect((await farm.post('/orders/check', body).expect(201)).body.warnings).toEqual([]);
    const first = await order(farm, body);

    // same client and items within 48 hours
    const check = (await farm.post('/orders/check', body).expect(201)).body.warnings;
    expect(check).toHaveLength(1);
    expect(check[0]).toMatchObject({ type: 'recent', orderId: first.id, ref: '#1', items: ['Ring Stand'] });
    // a different item does not warn
    expect((await farm.post('/orders/check', { clientId: client.id, lines: [{ itemId: dragon.id, variant: 'White', qty: 1 }] }).expect(201)).body.warnings).toEqual([]);
    // still saved, with the warning returned
    const second = await order(farm, body);
    expect(second.warnings[0].type).toBe('recent');
    await farm.post(`/orders/${second.id}/cancel`, { reason: 'Entered twice' }).expect(201);

    // older than 48 hours: the pieces are still on an open order
    await model('Order').collection.updateOne({ _id: new Types.ObjectId(first.id) }, { $set: { createdAt: new Date(Date.now() - 72 * 3_600_000) } });
    const old = (await farm.post('/orders/check', body).expect(201)).body.warnings;
    expect(old).toHaveLength(1);
    expect(old[0]).toMatchObject({ type: 'open_order', orderId: first.id, items: ['Ring Stand – 30'] });

    // a cancelled order never warns
    await farm.post(`/orders/${first.id}/cancel`, { reason: 'Client changed plans' }).expect(201);
    expect((await farm.post('/orders/check', body).expect(201)).body.warnings).toEqual([]);
  });

  it('repeats the last order', async () => {
    const farm = await t.newFarm('Repeat');
    const { client, ring, dragon } = await seed(farm);
    expect((await farm.get(`/orders/repeat?clientId=${client.id}`).expect(200)).body).toEqual({ order: null, lines: [] });
    await order(farm, { clientId: client.id, orderDate: plus(today, -9), lines: [{ itemId: ring.id, qty: 3 }] });
    const last = await order(farm, { clientId: client.id, orderDate: plus(today, -2), type: 'small', lines: [{ itemId: dragon.id, variant: 'White', qty: 20, packOf: 2, note: 'pairs' }, { itemId: ring.id, qty: 30 }] });
    const rep = (await farm.get(`/orders/repeat?clientId=${client.id}`).expect(200)).body;
    expect(rep.order).toMatchObject({ id: last.id, type: 'small' });
    expect(rep.lines).toEqual([
      { itemId: dragon.id, item: 'Desk Dragon', variant: 'White', qty: 20, packOf: 2, note: 'pairs' },
      { itemId: ring.id, item: 'Ring Stand', variant: '', qty: 30, packOf: 1, note: '' },
    ]);
    await farm.get('/orders/repeat?clientId=nope').expect(404);
  });

  it('moves an order open → in production → part sent → sent → closed, with markers worked out at each step', async () => {
    const farm = await t.newFarm('Lifecycle');
    const { client, ring, dragon } = await seed(farm);
    const nagpur = await courierLocation(farm);
    const o = await order(farm, {
      clientId: client.id, ref: 'WA 10 Oct',
      lines: [{ itemId: ring.id, qty: 30 }, { itemId: dragon.id, variant: 'Black', qty: 20, packOf: 2 }],
    });
    const [ringLine, dragonLine] = o.lines.map((l: { id: string }) => l.id);
    expect(o.status).toBe('open');
    expect(markers(o)).toEqual([70, 0, 0, 0, 0, 0]);

    // --- harvest: good pieces count as printed, bad pieces need a reason
    await harvest(farm, ringLine, { good: 10, bad: 2 }).expect(400);
    await harvest(farm, ringLine, { good: 10, bad: 2, badReason: 'Melted' }).expect(400);
    await harvest(farm, ringLine, { good: 0, bad: 0 }).expect(400);
    await harvest(farm, ringLine, { good: -1 }).expect(400);
    await harvest(farm, ringLine, { good: 1, locationId: new Types.ObjectId().toString() }).expect(404);
    const h = (await harvest(farm, ringLine, { good: 10, bad: 2, badReason: 'Warped' }).expect(201)).body;
    expect(h).toMatchObject({ good: 10, bad: 2, badReason: 'Warped', location: 'Main', item: 'Ring Stand', orderLineId: ringLine });
    let d = await getOrder(farm, o.id);
    expect(d.status).toBe('in_production');
    expect(markers(d)).toEqual([70, 10, 0, 0, 0, 0]);
    expect(d.lines[0]).toMatchObject({ printed: 10, left: 20, stock: [{ location: 'Main', qty: 10 }] });
    expect(d.harvests).toHaveLength(1);
    expect((await farm.get(`/harvests?orderId=${o.id}`).expect(200)).body).toHaveLength(1);

    // --- printed stock = printed − pieces in parcels, by location then client
    let stock = (await farm.get('/delivery/stock').expect(200)).body;
    expect(stock).toMatchObject({ total: 10, multiLocation: true });
    const main = stock.locations.find((l: { name: string }) => l.name === 'Main');
    expect(main.pieces).toBe(10);
    expect(main.clients[0]).toMatchObject({ client: 'Orbit Toys', pieces: 10 });
    expect(main.clients[0].lines[0]).toMatchObject({ orderRef: 'WA 10 Oct', item: 'Ring Stand', qty: 10, orderLineId: ringLine });

    // --- cannot ship more than the printed stock
    const over = await farm.post('/parcels', { clientId: client.id, lines: [{ orderLineId: ringLine, qty: 11 }] }).expect(400);
    expect(over.body.message).toMatch(/Only 10 printed pieces of Ring Stand/);
    await farm.post('/parcels', { clientId: client.id, lines: [{ itemId: ring.id, qty: 11 }] }).expect(400);
    await farm.post('/parcels', { clientId: client.id, lines: [{ orderLineId: dragonLine, qty: 1 }] }).expect(400); // nothing printed
    await farm.post('/parcels', { clientId: client.id, lines: [] }).expect(400);
    await farm.post('/parcels', { clientId: client.id, shippedOn: plus(today, 1), lines: [{ orderLineId: ringLine, qty: 1 }] }).expect(400);

    // --- a local parcel is delivered when logged
    const local = (await farm.post('/parcels', { clientId: client.id, lines: [{ itemId: ring.id, qty: 10 }] }).expect(201)).body;
    expect(local).toMatchObject({ courier: 'local', awb: '', deliveryStatus: 'delivered', deliveredOn: today, shippedOn: today, daysTaken: 0, late: false, pieces: 10, trackingLink: null });
    expect(local.lines[0]).toMatchObject({ orderLineId: ringLine, orderRef: 'WA 10 Oct', extra: false, qty: 10 });
    expect(local.trackingEvents.map((e: { status: string }) => e.status)).toEqual(['delivered']);
    d = await getOrder(farm, o.id);
    expect(d.status).toBe('part_sent');
    // delivered, so Billing made its bill at once: the 10 pieces are billed
    expect(markers(d)).toEqual([70, 10, 10, 10, 10, 0]);
    expect((await farm.get('/delivery/stock').expect(200)).body.total).toBe(0);

    // --- the rest is printed at the courier location
    await harvest(farm, ringLine, { good: 20, locationId: nagpur }).expect(201);
    await harvest(farm, dragonLine, { good: 40, locationId: nagpur }).expect(201);
    d = await getOrder(farm, o.id);
    expect(d.status).toBe('part_sent');
    expect(markers(d)).toEqual([70, 70, 10, 10, 10, 0]);
    stock = (await farm.get('/delivery/stock').expect(200)).body;
    expect(stock.locations.find((l: { name: string }) => l.name === 'Nagpur unit').pieces).toBe(60);
    // stock at Nagpur cannot be shipped from Main
    await farm.post('/parcels', { clientId: client.id, lines: [{ orderLineId: ringLine, qty: 20 }] }).expect(400);

    // --- a courier parcel needs its AWB and starts as booked
    const lines = [{ orderLineId: ringLine, qty: 20 }, { orderLineId: dragonLine, qty: 40 }];
    const noAwb = await farm.post('/parcels', { clientId: client.id, locationId: nagpur, lines }).expect(400);
    expect(noAwb.body.message).toMatch(/AWB/);
    const sent = (await farm.post('/parcels', { clientId: client.id, locationId: nagpur, awb: ' 77310047752 ', lines }).expect(201)).body;
    expect(sent).toMatchObject({
      courier: 'shiprocket', awb: '77310047752', deliveryStatus: 'booked', deliveredOn: null, daysTaken: null,
      expectedBy: plus(today, 3), late: false, pieces: 60, trackingLink: 'https://shiprocket.co/tracking/77310047752',
    });
    await farm.post('/parcels', { clientId: client.id, locationId: nagpur, awb: '77310047752', lines: [{ itemId: ring.id, qty: 1, extra: true }] }).expect(409);
    d = await getOrder(farm, o.id);
    expect(d.status).toBe('sent');
    expect(markers(d)).toEqual([70, 70, 70, 10, 10, 0]);
    expect(d.parcels).toHaveLength(2);

    // --- a person moves it along; nothing talks to Shiprocket
    await farm.post(`/parcels/${sent.id}/refresh-tracking`).expect(501);
    await farm.post(`/parcels/${sent.id}/status`, { status: 'flying' }).expect(400);
    await farm.post(`/parcels/${sent.id}/status`, { status: 'picked_up', location: 'Nagpur' }).expect(201);
    const moving = (await farm.post(`/parcels/${sent.id}/status`, { status: 'in_transit' }).expect(201)).body;
    expect(moving.deliveryStatus).toBe('in_transit');
    expect((await getOrder(farm, o.id)).status).toBe('sent');
    expect((await farm.get('/delivery/summary').expect(200)).body).toMatchObject({ piecesReady: 0, parcelsInTransit: 1, late: 0, deliveredThisWeek: 1 });

    const done = (await farm.post(`/parcels/${sent.id}/status`, { status: 'delivered' }).expect(201)).body;
    expect(done).toMatchObject({ deliveryStatus: 'delivered', deliveredOn: today, daysTaken: 0 });
    expect(done.trackingEvents.map((e: { status: string; source: string }) => [e.status, e.source])).toEqual([
      ['booked', 'manual'], ['picked_up', 'manual'], ['in_transit', 'manual'], ['delivered', 'manual'],
    ]);
    d = await getOrder(farm, o.id);
    expect(d.status).toBe('closed');
    expect(markers(d)).toEqual([70, 70, 70, 70, 70, 0]); // the courier parcel was billed the moment it was delivered
    expect((await farm.get('/delivery/summary').expect(200)).body).toMatchObject({ parcelsInTransit: 0, deliveredThisWeek: 2 });

    // --- billed follows the parcel's bill (made by Billing on delivery); paid stays 0 until a payment settles it
    expect((await model('Parcel').findById(sent.id).lean()).billId).toBeTruthy();
    expect(d.lines.map((l: { billed: number }) => l.billed)).toEqual([30, 40]);
    // a billed parcel does not go back to being on its way, and cannot be removed
    await farm.post(`/parcels/${sent.id}/status`, { status: 'in_transit' }).expect(400);
    await farm.del(`/parcels/${sent.id}`).expect(400);
    // nothing more can be recorded against a closed order
    await harvest(farm, ringLine, { good: 1 }).expect(400);

    // the list shows the same totals
    const row = (await farm.get('/orders').expect(200)).body.orders[0];
    expect(row).toMatchObject({ status: 'closed', ordered: 70, printed: 70, sent: 70, delivered: 70, billed: 70, paid: 0, risk: null });
  });

  it('a delivered parcel that comes back re-opens the order; removing a parcel returns its stock', async () => {
    const farm = await t.newFarm('Returns');
    const { client, ring } = await seed(farm);
    const o = await order(farm, { clientId: client.id, lines: [{ itemId: ring.id, qty: 5 }] });
    await harvest(farm, o.lines[0].id, { good: 5 }).expect(201);
    const p = (await farm.post('/parcels', { clientId: client.id, lines: [{ orderLineId: o.lines[0].id, qty: 5 }] }).expect(201)).body;
    expect((await getOrder(farm, o.id)).status).toBe('closed');
    const back = (await farm.post(`/parcels/${p.id}/status`, { status: 'returned' }).expect(201)).body;
    expect(back).toMatchObject({ deliveryStatus: 'returned', deliveredOn: null });
    expect(await getOrder(farm, o.id)).toMatchObject({ status: 'sent', sent: 5, delivered: 0 });
    // it was billed on delivery: the bill stays for a person to cancel, and until then the parcel cannot be removed
    expect((await farm.del(`/parcels/${p.id}`).expect(400)).body.message).toMatch(/Cancel the bill first/);
    const [bill] = (await farm.get('/bills').expect(200)).body;
    expect(bill.parcel?.id ?? bill.parcelId).toBe(p.id);
    await farm.post(`/bills/${bill.id}/cancel`, { reason: 'Parcel came back' }).expect(201);
    await farm.del(`/parcels/${p.id}`).expect(200);
    expect(await getOrder(farm, o.id)).toMatchObject({ status: 'in_production', sent: 0, printed: 5 });
    expect((await farm.get('/delivery/stock').expect(200)).body.total).toBe(5);
    await farm.get(`/parcels/${p.id}`).expect(404);
  });

  it('fills order lines oldest first and marks items on no open order as extra', async () => {
    const farm = await t.newFarm('Allocation');
    const { client, ring, dragon } = await seed(farm);
    const older = await order(farm, { clientId: client.id, orderDate: plus(today, -5), lines: [{ itemId: ring.id, qty: 10 }] });
    const newer = await order(farm, { clientId: client.id, orderDate: plus(today, -1), lines: [{ itemId: ring.id, qty: 10 }] });
    await harvest(farm, newer.lines[0].id, { good: 10 }).expect(201);
    await harvest(farm, older.lines[0].id, { good: 6 }).expect(201);

    // the stock list and the prefill put the oldest order line first
    const group = (await farm.get('/delivery/stock').expect(200)).body.locations[0].clients[0];
    expect(group.lines.map((l: { orderId: string; qty: number }) => [l.orderId, l.qty])).toEqual([[older.id, 6], [newer.id, 10]]);

    const p = (await farm.post('/parcels', {
      clientId: client.id,
      lines: [{ itemId: ring.id, qty: 9 }, { itemId: dragon.id, variant: 'White', qty: 2 }, { itemId: ring.id, qty: 3, extra: true }],
    }).expect(201)).body;
    expect(p.lines.map((l: { orderId: string | null; qty: number; extra: boolean; item: string }) => [l.item, l.orderId, l.qty, l.extra])).toEqual([
      ['Ring Stand', older.id, 6, false],
      ['Ring Stand', newer.id, 3, false],
      ['Desk Dragon', null, 2, true], // on no open order
      ['Ring Stand', null, 3, true], // marked extra: no stock check
    ]);
    expect(await getOrder(farm, older.id)).toMatchObject({ status: 'part_sent', sent: 6 });
    expect(await getOrder(farm, newer.id)).toMatchObject({ status: 'part_sent', sent: 3 });
    // extras never count toward an order
    expect((await farm.get('/delivery/stock').expect(200)).body.total).toBe(7);
    // an order line of another client cannot be used
    const other = (await farm.post('/clients', { name: 'Zed Retail' }).expect(201)).body;
    await farm.post('/parcels', { clientId: other.id, lines: [{ orderLineId: newer.lines[0].id, qty: 1 }] }).expect(400);
  });

  it('flags late parcels and works out days taken', async () => {
    const farm = await t.newFarm('Late');
    const { client, ring } = await seed(farm);
    const nagpur = await courierLocation(farm, 3);
    const o = await order(farm, { clientId: client.id, orderDate: plus(today, -12), lines: [{ itemId: ring.id, qty: 4 }] });
    await harvest(farm, o.lines[0].id, { good: 4, locationId: nagpur }).expect(201);
    const mk = async (awb: string, shippedOn: string) =>
      (await farm.post('/parcels', { clientId: client.id, locationId: nagpur, awb, shippedOn, lines: [{ orderLineId: o.lines[0].id, qty: 2 }] }).expect(201)).body;
    const late = await mk('AWB-LATE', plus(today, -10));
    const fine = await mk('AWB-FINE', plus(today, -1));
    expect(late).toMatchObject({ expectedBy: plus(today, -7), late: true });
    expect(fine).toMatchObject({ expectedBy: plus(today, 2), late: false });

    expect((await farm.get('/delivery/summary').expect(200)).body).toMatchObject({ parcelsInTransit: 2, late: 1 });
    expect((await farm.get('/parcels?late=1').expect(200)).body.map((p: { awb: string }) => p.awb)).toEqual(['AWB-LATE']);
    expect((await farm.get('/parcels?status=open').expect(200)).body).toHaveLength(2);
    expect((await farm.get('/parcels?q=awb-fi').expect(200)).body).toHaveLength(1);
    expect((await farm.get(`/parcels?clientId=${client.id}&locationId=${nagpur}&status=booked`).expect(200)).body).toHaveLength(2);
    await farm.get('/parcels?status=nonsense').expect(400);

    // delivered before it was shipped makes no sense
    await farm.post(`/parcels/${fine.id}/status`, { status: 'delivered', at: new Date(Date.now() - 5 * 864e5).toISOString() }).expect(400);
    const done = (await farm.post(`/parcels/${late.id}/status`, { status: 'delivered' }).expect(201)).body;
    expect(done).toMatchObject({ deliveryStatus: 'delivered', daysTaken: 10, late: true });
    expect((await farm.get('/delivery/summary').expect(200)).body).toMatchObject({ parcelsInTransit: 1, late: 0, deliveredThisWeek: 1 });

    // fixing a mistyped AWB
    await farm.patch(`/parcels/${fine.id}`, { awb: 'AWB-LATE' }).expect(409);
    await farm.patch(`/parcels/${fine.id}`, { awb: '' }).expect(400);
    expect((await farm.patch(`/parcels/${fine.id}`, { awb: 'AWB-OK', note: 'box 2' }).expect(200)).body).toMatchObject({ awb: 'AWB-OK', note: 'box 2' });
  });

  it('prepares the shipped message in the spec format and records when it was sent', async () => {
    const farm = await t.newFarm('Printhaus');
    const { client, ring } = await seed(farm);
    const nagpur = await courierLocation(farm, 3);
    const farmName = (await farm.get('/auth/me').expect(200)).body.tenant.name;
    const o = await order(farm, { clientId: client.id, ref: 'WA 10 Oct', lines: [{ itemId: ring.id, qty: 30 }] });
    await harvest(farm, o.lines[0].id, { good: 30, locationId: nagpur }).expect(201);
    const p = (await farm.post('/parcels', {
      clientId: client.id, locationId: nagpur, awb: '77310047752', shippedOn: plus(today, -2), lines: [{ orderLineId: o.lines[0].id, qty: 30 }],
    }).expect(201)).body;

    const text = [
      'Hi Priya, your order WA 10 Oct has shipped from our Nagpur workshop.',
      '• Ring Stand – 30',
      'Track it: https://shiprocket.co/tracking/77310047752',
      `Expected by ${short(plus(today, 1))}.`,
      `– ${farmName}`,
    ].join('\n');
    const msg = (await farm.get(`/parcels/${p.id}/message`).expect(200)).body;
    expect(msg).toMatchObject({ text, contactName: 'Priya Shah', phone: '919876543210', whatsappOptIn: true, sentAt: null });
    expect(msg.waLink).toBe(`https://wa.me/919876543210?text=${encodeURIComponent(text)}`);
    expect(p.message.text).toBe(text);
    expect(p.trackingSentAt).toBeNull();

    const sent = (await farm.post(`/parcels/${p.id}/message-sent`).expect(201)).body;
    expect(sent.trackingSentAt).toBeTruthy();
    expect(sent.message.sentAt).toBeTruthy();

    // order status to share: no prices
    const share = (await farm.get(`/orders/${o.id}/share`).expect(200)).body;
    expect(share.text).toBe([
      `Hi Priya, here is where your order WA 10 Oct stands (due ${short(plus(today, 7))}):`,
      '• Ring Stand – ordered 30, ready 0, sent 30, delivered 0',
      `– ${farmName}`,
    ].join('\n'));
    expect(share.text).not.toMatch(/₹|Rs|price/i);
    expect(share.phone).toBe('919876543210');
  });

  it('only undoes a harvest whose pieces are still in stock', async () => {
    const farm = await t.newFarm('Undo');
    const { client, ring } = await seed(farm);
    const o = await order(farm, { clientId: client.id, lines: [{ itemId: ring.id, qty: 20 }] });
    const line = o.lines[0].id;
    const first = (await harvest(farm, line, { good: 10 }).expect(201)).body;
    expect((await getOrder(farm, o.id)).status).toBe('in_production');
    await farm.del(`/harvests/${first.id}`).expect(200);
    expect(await getOrder(farm, o.id)).toMatchObject({ status: 'open', printed: 0 });
    await farm.del(`/harvests/${first.id}`).expect(404);

    const a = (await harvest(farm, line, { good: 10 }).expect(201)).body;
    const b = (await harvest(farm, line, { good: 4 }).expect(201)).body;
    await farm.post('/parcels', { clientId: client.id, lines: [{ orderLineId: line, qty: 8 }] }).expect(201);
    // 6 left in stock: the 10 cannot go, the 4 can
    await farm.del(`/harvests/${a.id}`).expect(400);
    await farm.del(`/harvests/${b.id}`).expect(200);
    expect(await getOrder(farm, o.id)).toMatchObject({ printed: 10, sent: 8 });
    // a harvest of only bad pieces is waste: it never adds stock
    const waste = (await harvest(farm, line, { good: 0, bad: 3, badReason: 'Layer shift' }).expect(201)).body;
    expect((await farm.get('/delivery/stock').expect(200)).body.total).toBe(2);
    await farm.del(`/harvests/${waste.id}`).expect(200);
  });

  it('cancels and short-closes with a reason, and never deletes', async () => {
    const farm = await t.newFarm('Closing');
    const { client, ring } = await seed(farm);
    const a = await order(farm, { clientId: client.id, lines: [{ itemId: ring.id, qty: 10 }] });
    await farm.post(`/orders/${a.id}/cancel`, {}).expect(400);
    await farm.post(`/orders/${a.id}/cancel`, { reason: ' ' }).expect(400);
    const cancelled = (await farm.post(`/orders/${a.id}/cancel`, { reason: 'Client withdrew the PO' }).expect(201)).body;
    expect(cancelled).toMatchObject({ status: 'cancelled', cancelReason: 'Client withdrew the PO', canRecord: false });
    await farm.del(`/orders/${a.id}`).expect(404); // there is no delete route
    await farm.get(`/orders/${a.id}`).expect(200); // kept for history
    await harvest(farm, a.lines[0].id, { good: 1 }).expect(400);
    await farm.patch(`/orders/${a.id}`, { note: 'x' }).expect(400);
    await farm.post(`/orders/${a.id}/cancel`, { reason: 'again' }).expect(400);
    expect((await farm.get('/orders?status=cancelled').expect(200)).body.orders).toHaveLength(1);
    expect((await farm.get('/orders?status=active').expect(200)).body.orders).toHaveLength(0);
    expect((await farm.post(`/orders/${a.id}/reopen`).expect(201)).body).toMatchObject({ status: 'open', cancelReason: '' });

    // part sent: cancel is refused, short-close releases the rest
    const b = await order(farm, { clientId: client.id, lines: [{ itemId: ring.id, qty: 10 }] });
    await harvest(farm, b.lines[0].id, { good: 8 }).expect(201);
    await farm.post('/parcels', { clientId: client.id, lines: [{ orderLineId: b.lines[0].id, qty: 6 }] }).expect(201);
    await farm.post(`/orders/${b.id}/cancel`, { reason: 'No longer needed' }).expect(400);
    await farm.post(`/orders/${b.id}/short-close`, {}).expect(400);
    const closed = (await farm.post(`/orders/${b.id}/short-close`, { reason: 'Client accepted 6' }).expect(201)).body;
    expect(closed).toMatchObject({ status: 'short_closed', shortCloseReason: 'Client accepted 6', ordered: 10, printed: 8, sent: 6, delivered: 6 });
    // its 2 unsent pieces are released from printed stock, and the engine leaves the status alone
    expect((await farm.get('/delivery/stock').expect(200)).body.total).toBe(0);
    expect((await farm.get('/orders').expect(200)).body.kpis).toMatchObject({ openOrders: 1 });
    await farm.post(`/orders/${b.id}/reopen`).expect(201);
    expect((await getOrder(farm, b.id)).status).toBe('part_sent');
  });

  it('edits an order without losing what was printed or sent', async () => {
    const farm = await t.newFarm('Edit');
    const { client, ring, dragon } = await seed(farm);
    const o = await order(farm, { clientId: client.id, lines: [{ itemId: ring.id, qty: 10 }, { itemId: dragon.id, variant: 'Black', qty: 5 }] });
    const [ringLine, dragonLine] = o.lines;
    await harvest(farm, ringLine.id, { good: 10 }).expect(201);
    await farm.post('/parcels', { clientId: client.id, lines: [{ orderLineId: ringLine.id, qty: 10 }] }).expect(201);
    expect((await getOrder(farm, o.id)).status).toBe('part_sent');

    // quantity cannot drop below what is already in parcels; a line with history cannot be removed
    await farm.patch(`/orders/${o.id}`, { lines: [{ id: ringLine.id, itemId: ring.id, qty: 9 }, { id: dragonLine.id, itemId: dragon.id, qty: 5 }] }).expect(400);
    await farm.patch(`/orders/${o.id}`, { lines: [{ id: dragonLine.id, itemId: dragon.id, qty: 5 }] }).expect(400);
    await farm.patch(`/orders/${o.id}`, { dueDate: plus(today, -30) }).expect(400);

    // drop the untouched line, add another, change the header: the status follows the records
    const edited = (await farm.patch(`/orders/${o.id}`, {
      ref: 'PO 4411', dueDate: plus(today, 14), note: 'Call before dispatch',
      lines: [{ id: ringLine.id, itemId: ring.id, qty: 10 }, { itemId: dragon.id, variant: 'White', qty: 3, packOf: 2 }],
    }).expect(200)).body;
    expect(edited).toMatchObject({ ref: 'PO 4411', dueDate: plus(today, 14), note: 'Call before dispatch', ordered: 16, status: 'part_sent' });
    expect(edited.lines.map((l: { item: string; variant: string; ordered: number }) => [l.item, l.variant, l.ordered])).toEqual([['Ring Stand', '', 10], ['Desk Dragon', 'White', 6]]);
    const only = (await farm.patch(`/orders/${o.id}`, { lines: [{ id: ringLine.id, itemId: ring.id, qty: 10 }] }).expect(200)).body;
    expect(only.status).toBe('closed'); // local parcel was delivered when logged
  });

  it('filters the order list and totals the KPIs', async () => {
    const farm = await t.newFarm('List');
    const { client, ring, dragon } = await seed(farm);
    const other = (await farm.post('/clients', { name: 'Zed Retail' }).expect(201)).body;
    const overdue = await order(farm, { clientId: client.id, ref: 'PO-OLD', orderDate: plus(today, -20), dueDate: plus(today, -3), lines: [{ itemId: ring.id, qty: 10 }] });
    const soon = await order(farm, { clientId: client.id, poNumber: 'PO-SOON', dueDate: today, lines: [{ itemId: dragon.id, variant: 'Black', qty: 4, packOf: 2 }] });
    const far = await order(farm, { clientId: other.id, dueDate: plus(today, 40), lines: [{ itemId: ring.id, qty: 5 }] });
    await harvest(farm, overdue.lines[0].id, { good: 4 }).expect(201);

    const all = (await farm.get('/orders').expect(200)).body;
    expect(all.kpis).toEqual({ openOrders: 3, dueThisWeek: 1, overdue: 1, piecesToPrint: 6 + 8 + 5 });
    expect(all.orders.map((o: { id: string }) => o.id)).toEqual([overdue.id, soon.id, far.id]); // soonest due first
    expect(all.orders.map((o: { risk: string | null }) => o.risk)).toEqual(['urgent', 'attention', null]);
    expect(all.orders[0]).toMatchObject({ ordered: 10, printed: 4, left: 6, items: ['Ring Stand'], client: 'Orbit Toys' });

    const ids = async (qs: string) => (await farm.get(`/orders?${qs}`).expect(200)).body.orders.map((o: { id: string }) => o.id);
    expect(await ids(`clientId=${other.id}`)).toEqual([far.id]);
    expect(await ids('status=in_production')).toEqual([overdue.id]);
    expect(await ids('status=open')).toEqual([soon.id, far.id]);
    expect(await ids(`dueFrom=${plus(today, -5)}&dueTo=${today}`)).toEqual([overdue.id, soon.id]);
    expect(await ids(`dueFrom=${plus(today, 1)}`)).toEqual([far.id]);
    expect(await ids('q=po-old')).toEqual([overdue.id]);
    expect(await ids('q=PO-SOON')).toEqual([soon.id]);
    expect(await ids('q=dragon')).toEqual([soon.id]);
    expect(await ids('q=zed')).toEqual([far.id]);
    expect(await ids('q=%233')).toEqual([far.id]);
    expect(await ids('q=nothing-like-this')).toEqual([]);
    await farm.get('/orders?dueFrom=tomorrow').expect(400);
    await farm.get('/orders?clientId=nope').expect(400);
    // KPIs do not change with the filter
    expect((await farm.get(`/orders?clientId=${other.id}`).expect(200)).body.kpis.openOrders).toBe(3);
  });

  it("totals a client's items across orders with a status tag", async () => {
    const farm = await t.newFarm('Items');
    const { client, ring, dragon } = await seed(farm);
    const a = await order(farm, { clientId: client.id, ref: 'A', orderDate: plus(today, -9), lines: [{ itemId: ring.id, qty: 10 }, { itemId: dragon.id, variant: 'Black', qty: 5 }] });
    const b = await order(farm, { clientId: client.id, ref: 'B', lines: [{ itemId: ring.id, qty: 20 }, { itemId: dragon.id, variant: 'White', qty: 2 }] });
    await harvest(farm, a.lines[0].id, { good: 10 }).expect(201);
    await harvest(farm, b.lines[0].id, { good: 5 }).expect(201);
    await harvest(farm, a.lines[1].id, { good: 5 }).expect(201);
    await farm.post('/parcels', { clientId: client.id, lines: [{ orderLineId: a.lines[0].id, qty: 10 }] }).expect(201);

    const open = (await farm.get(`/clients/${client.id}/items-status`).expect(200)).body;
    expect(open.scope).toBe('open');
    expect(open.items.map((i: Record<string, unknown>) => [i.item, i.variant, i.ordered, i.printed, i.ready, i.sent, i.delivered, i.status])).toEqual([
      ['Desk Dragon', 'Black', 5, 5, 5, 0, 0, 'Printed'],
      ['Desk Dragon', 'White', 2, 0, 0, 0, 0, 'Not started'],
      ['Ring Stand', '', 30, 15, 5, 10, 10, 'Printing'],
    ]);
    expect(open.items[2].orders.map((o: { ref: string }) => o.ref)).toEqual(['A', 'B']);
    expect(open.share.text).toContain('• Ring Stand – ordered 30, ready 5, sent 10, delivered 10 (Printing)');
    expect(open.share.text).not.toMatch(/₹|price/i);

    // finish order A: it leaves "open" but stays in "all"
    await farm.post('/parcels', { clientId: client.id, lines: [{ orderLineId: a.lines[1].id, qty: 5 }] }).expect(201);
    expect((await getOrder(farm, a.id)).status).toBe('closed');
    const openNow = (await farm.get(`/clients/${client.id}/items-status?scope=open`).expect(200)).body;
    expect(openNow.items.map((i: { item: string; variant: string; ordered: number }) => [i.item, i.variant, i.ordered])).toEqual([['Desk Dragon', 'White', 2], ['Ring Stand', '', 20]]);
    const all = (await farm.get(`/clients/${client.id}/items-status?scope=all`).expect(200)).body;
    expect(all.items.find((i: { variant: string }) => i.variant === 'Black')).toMatchObject({ ordered: 5, delivered: 5, status: 'Delivered' });
    expect(all.items.find((i: { item: string }) => i.item === 'Ring Stand')).toMatchObject({ ordered: 30, sent: 10 });
  });

  it('follows the role table', async () => {
    const farm = await t.newFarm('Roles');
    const { client, ring } = await seed(farm);
    const [manager, operator, packer, accountant] = await Promise.all([
      farm.member('manager'), farm.member('operator'), farm.member('packer'), farm.member('accountant'),
    ]);
    const body = { clientId: client.id, lines: [{ itemId: ring.id, qty: 20 }] };

    // Orders: owner and manager edit; operator, packer and accountant view
    const o = (await manager.post('/orders', body).expect(201)).body;
    const line = o.lines[0].id;
    for (const viewer of [operator, packer, accountant]) {
      await viewer.post('/orders', body).expect(403);
      await viewer.post('/orders/check', body).expect(403);
      await viewer.patch(`/orders/${o.id}`, { note: 'x' }).expect(403);
      await viewer.post(`/orders/${o.id}/cancel`, { reason: 'nope' }).expect(403);
      await viewer.post(`/orders/${o.id}/short-close`, { reason: 'nope' }).expect(403);
      await viewer.post(`/orders/${o.id}/reopen`).expect(403);
      expect((await viewer.get('/orders').expect(200)).body.orders).toHaveLength(1);
      await viewer.get(`/orders/${o.id}`).expect(200);
      await viewer.get(`/orders/${o.id}/share`).expect(200);
      await viewer.get('/orders/meta').expect(200);
      await viewer.get(`/orders/repeat?clientId=${client.id}`).expect(200);
      await viewer.get(`/clients/${client.id}/items-status`).expect(200);
      await viewer.get('/harvests').expect(200);
      await viewer.get('/delivery/stock').expect(200);
      await viewer.get('/delivery/summary').expect(200);
      await viewer.get('/delivery/meta').expect(200);
      await viewer.get('/parcels').expect(200);
    }

    // Recording a harvest: owner, manager, operator
    await packer.post(`/order-lines/${line}/harvests`, { good: 1 }).expect(403);
    await accountant.post(`/order-lines/${line}/harvests`, { good: 1 }).expect(403);
    const h = (await operator.post(`/order-lines/${line}/harvests`, { good: 6 }).expect(201)).body;
    expect(h.harvestedBy).toMatch(/operator/);
    await manager.post(`/order-lines/${line}/harvests`, { good: 6 }).expect(201);
    const mine = (await farm.post(`/order-lines/${line}/harvests`, { good: 1 }).expect(201)).body;
    await packer.del(`/harvests/${mine.id}`).expect(403);
    await accountant.del(`/harvests/${mine.id}`).expect(403);
    await operator.del(`/harvests/${mine.id}`).expect(200);

    // Stock, parcels & delivery: owner, manager and packer edit; operator and accountant view
    const parcel = { clientId: client.id, lines: [{ orderLineId: line, qty: 2 }] };
    await operator.post('/parcels', parcel).expect(403);
    await accountant.post('/parcels', parcel).expect(403);
    const p = (await packer.post('/parcels', parcel).expect(201)).body;
    await manager.post('/parcels', parcel).expect(201);
    await farm.post('/parcels', parcel).expect(201);
    for (const viewer of [operator, accountant]) {
      await viewer.post(`/parcels/${p.id}/status`, { status: 'returned' }).expect(403);
      await viewer.post(`/parcels/${p.id}/message-sent`).expect(403);
      await viewer.patch(`/parcels/${p.id}`, { note: 'x' }).expect(403);
      await viewer.del(`/parcels/${p.id}`).expect(403);
      await viewer.get(`/parcels/${p.id}`).expect(200);
      await viewer.get(`/parcels/${p.id}/message`).expect(200);
    }
    await packer.post(`/parcels/${p.id}/message-sent`).expect(201);
    await packer.patch(`/parcels/${p.id}`, { note: 'left at gate' }).expect(200);
    await packer.post(`/parcels/${p.id}/status`, { status: 'returned' }).expect(201);
    // the parcel was billed on delivery; the owner cancels that bill, then the packer may remove the parcel
    await packer.del(`/parcels/${p.id}`).expect(400);
    const pBill = await model('Bill').findOne({ parcelId: p.id, live: true }).lean();
    await farm.post(`/bills/${pBill._id}/cancel`, { reason: 'Parcel came back' }).expect(201);
    await packer.del(`/parcels/${p.id}`).expect(200);
    // a packer still cannot edit orders, and the super admin has no farm data
    await packer.post(`/orders/${o.id}/cancel`, { reason: 'nope' }).expect(403);
    const admin = await t.superAdmin();
    await admin.get('/orders').expect(403);
    await admin.get('/parcels').expect(403);
    await t.http().get('/api/orders').expect(401);
    await t.http().get('/api/parcels').expect(401);
  });

  it('gates orders and delivery by their own module switches', async () => {
    const admin = await t.superAdmin();
    const farm = await t.newFarm('Gates');
    const { client, ring } = await seed(farm);
    const o = await order(farm, { clientId: client.id, lines: [{ itemId: ring.id, qty: 2 }] });
    await harvest(farm, o.lines[0].id, { good: 2 }).expect(201);
    const parcel = { clientId: client.id, lines: [{ orderLineId: o.lines[0].id, qty: 1 }] };
    const p = (await farm.post('/parcels', parcel).expect(201)).body;

    // only Orders on: every delivery route is closed
    await admin.patch(`/admin/tenants/${farm.tenantId}`, { modules: ['orders'] }).expect(200);
    await farm.get('/orders').expect(200);
    await farm.get(`/orders/${o.id}`).expect(200);
    await harvest(farm, o.lines[0].id, { good: 1 }).expect(201);
    for (const path of ['/delivery/meta', '/delivery/summary', '/delivery/stock', '/parcels', `/parcels/${p.id}`, `/parcels/${p.id}/message`]) {
      await farm.get(path).expect(403);
    }
    await farm.post('/parcels', parcel).expect(403);
    await farm.post(`/parcels/${p.id}/status`, { status: 'returned' }).expect(403);
    await farm.post(`/parcels/${p.id}/message-sent`).expect(403);
    await farm.post(`/parcels/${p.id}/refresh-tracking`).expect(403);
    await farm.patch(`/parcels/${p.id}`, { note: 'x' }).expect(403);
    await farm.del(`/parcels/${p.id}`).expect(403);

    // only Delivery on: every order route is closed
    await admin.patch(`/admin/tenants/${farm.tenantId}`, { modules: ['delivery'] }).expect(200);
    await farm.get('/parcels').expect(200);
    await farm.get('/delivery/stock').expect(200);
    await farm.post('/parcels', parcel).expect(201);
    for (const path of ['/orders', '/orders/meta', `/orders/${o.id}`, `/orders/${o.id}/share`, `/orders/repeat?clientId=${client.id}`, `/clients/${client.id}/items-status`, '/harvests']) {
      await farm.get(path).expect(403);
    }
    const body = { clientId: client.id, lines: [{ itemId: ring.id, qty: 2 }] };
    await farm.post('/orders', body).expect(403);
    await farm.post('/orders/check', body).expect(403);
    await farm.patch(`/orders/${o.id}`, { note: 'x' }).expect(403);
    await farm.post(`/orders/${o.id}/cancel`, { reason: 'nope' }).expect(403);
    await farm.post(`/orders/${o.id}/short-close`, { reason: 'nope' }).expect(403);
    await farm.post(`/orders/${o.id}/reopen`).expect(403);
    await harvest(farm, o.lines[0].id, { good: 1 }).expect(403);
    await farm.del(`/harvests/${new Types.ObjectId()}`).expect(403);
    // CRM is core and stays reachable
    await farm.get('/clients').expect(200);
  });

  it('keeps farms apart', async () => {
    const a = await t.newFarm('A');
    const b = await t.newFarm('B');
    const sa = await seed(a);
    const sb = await seed(b);
    const o = await order(a, { clientId: sa.client.id, lines: [{ itemId: sa.ring.id, qty: 10 }] });
    const line = o.lines[0].id;
    const h = (await harvest(a, line, { good: 10 }).expect(201)).body;
    const p = (await a.post('/parcels', { clientId: sa.client.id, lines: [{ orderLineId: line, qty: 4 }] }).expect(201)).body;
    const locA = (await a.get('/delivery/meta').expect(200)).body.locations[0].id;

    // farm B sees nothing of farm A
    expect((await b.get('/orders').expect(200)).body).toMatchObject({ orders: [], kpis: { openOrders: 0, piecesToPrint: 0 } });
    expect((await b.get('/parcels').expect(200)).body).toEqual([]);
    expect((await b.get('/harvests').expect(200)).body).toEqual([]);
    expect((await b.get(`/harvests?orderId=${o.id}`).expect(200)).body).toEqual([]);
    expect((await b.get('/delivery/stock').expect(200)).body.total).toBe(0);
    expect((await b.get('/delivery/summary').expect(200)).body).toMatchObject({ piecesReady: 0, parcelsInTransit: 0, deliveredThisWeek: 0 });
    expect((await b.get(`/orders?clientId=${sa.client.id}`).expect(200)).body.orders).toEqual([]);
    expect((await b.get(`/parcels?clientId=${sa.client.id}`).expect(200)).body).toEqual([]);

    // and gets 404 on its records
    await b.get(`/orders/${o.id}`).expect(404);
    await b.get(`/orders/${o.id}/share`).expect(404);
    await b.patch(`/orders/${o.id}`, { note: 'x' }).expect(404);
    await b.post(`/orders/${o.id}/cancel`, { reason: 'not mine' }).expect(404);
    await b.post(`/orders/${o.id}/short-close`, { reason: 'not mine' }).expect(404);
    await b.post(`/orders/${o.id}/reopen`).expect(404);
    await b.get(`/orders/repeat?clientId=${sa.client.id}`).expect(404);
    await b.get(`/clients/${sa.client.id}/items-status`).expect(404);
    await harvest(b, line, { good: 1 }).expect(404);
    await b.del(`/harvests/${h.id}`).expect(404);
    await b.get(`/parcels/${p.id}`).expect(404);
    await b.get(`/parcels/${p.id}/message`).expect(404);
    await b.patch(`/parcels/${p.id}`, { note: 'x' }).expect(404);
    await b.post(`/parcels/${p.id}/status`, { status: 'returned' }).expect(404);
    await b.post(`/parcels/${p.id}/message-sent`).expect(404);
    await b.del(`/parcels/${p.id}`).expect(404);

    // it cannot build on farm A's client, item, order line or location either
    await b.post('/orders', { clientId: sa.client.id, lines: [{ itemId: sb.ring.id, qty: 1 }] }).expect(404);
    await b.post('/orders', { clientId: sb.client.id, lines: [{ itemId: sa.ring.id, qty: 1 }] }).expect(404);
    await b.post('/orders/check', { clientId: sb.client.id, lines: [{ itemId: sa.ring.id, qty: 1 }] }).expect(404);
    await b.post('/parcels', { clientId: sa.client.id, lines: [{ itemId: sb.ring.id, qty: 1, extra: true }] }).expect(404);
    await b.post('/parcels', { clientId: sb.client.id, lines: [{ orderLineId: line, qty: 1 }] }).expect(404);
    await b.post('/parcels', { clientId: sb.client.id, lines: [{ itemId: sa.ring.id, qty: 1, extra: true }] }).expect(404);
    await b.post('/parcels', { clientId: sb.client.id, locationId: locA, lines: [{ itemId: sb.ring.id, qty: 1, extra: true }] }).expect(404);
    const ob = await order(b, { clientId: sb.client.id, lines: [{ itemId: sb.ring.id, qty: 1 }] });
    await harvest(b, ob.lines[0].id, { good: 1, locationId: locA }).expect(404);
    expect(ob.number).toBe(1); // numbering is per farm

    // farm A is untouched
    expect(await getOrder(a, o.id)).toMatchObject({ status: 'part_sent', printed: 10, sent: 4, note: '' });
  });

  it('gives the dashboard its summary', async () => {
    const farm = await t.newFarm('Summary');
    const summary = () => t.app.get(OrdersSummaryService, { strict: false }).forTenant(farm.tenantId);
    expect(await summary()).toEqual({ openOrders: 0, atRisk: 0, piecesReady: 0, parcelsInTransit: 0, orders: [] });

    const { client, ring } = await seed(farm);
    const nagpur = await courierLocation(farm);
    const overdue = await order(farm, { clientId: client.id, ref: 'PO-1', orderDate: plus(today, -15), dueDate: plus(today, -2), lines: [{ itemId: ring.id, qty: 10 }] });
    const soon = await order(farm, { clientId: client.id, type: 'small', dueDate: plus(today, 2), lines: [{ itemId: ring.id, qty: 20, packOf: 2 }] });
    const printedSoon = await order(farm, { clientId: client.id, dueDate: plus(today, 1), lines: [{ itemId: ring.id, qty: 5 }] });
    const far = await order(farm, { clientId: client.id, dueDate: plus(today, 30), lines: [{ itemId: ring.id, qty: 8 }] });
    const gone = await order(farm, { clientId: client.id, lines: [{ itemId: ring.id, qty: 99 }] });
    await farm.post(`/orders/${gone.id}/cancel`, { reason: 'Not needed' }).expect(201);

    await harvest(farm, overdue.lines[0].id, { good: 7, bad: 1, badReason: 'Stringing', locationId: nagpur }).expect(201);
    await farm.post('/parcels', { clientId: client.id, locationId: nagpur, awb: 'AWB-S1', lines: [{ orderLineId: overdue.lines[0].id, qty: 4 }] }).expect(201);
    await harvest(farm, printedSoon.lines[0].id, { good: 5 }).expect(201); // due soon but fully printed: not at risk
    await harvest(farm, far.lines[0].id, { good: 2 }).expect(201);
    await farm.post('/parcels', { clientId: client.id, lines: [{ orderLineId: far.lines[0].id, qty: 2 }] }).expect(201); // local: delivered

    const s = await summary();
    expect(s).toMatchObject({ openOrders: 4, atRisk: 2, piecesReady: 3 + 5, parcelsInTransit: 1 });
    expect(s.orders.map((o) => o.id)).toEqual([overdue.id, printedSoon.id, soon.id, far.id]);
    expect(s.orders[0]).toEqual({
      id: overdue.id, client: 'Orbit Toys', ref: 'PO-1', type: 'bulk', dueAt: plus(today, -2), status: 'part_sent', risk: 'urgent',
      ordered: 10, printed: 7, sent: 4, delivered: 0, billed: 0, paid: 0,
    });
    expect(s.orders[1]).toMatchObject({ risk: null, status: 'in_production', ordered: 5, printed: 5 });
    expect(s.orders[2]).toMatchObject({ risk: 'attention', type: 'small', status: 'open', ordered: 40, printed: 0, ref: '#2' });
    expect(s.orders[3]).toMatchObject({ risk: null, status: 'part_sent', sent: 2, delivered: 2 });
    expect((await t.app.get(OrdersSummaryService, { strict: false }).forTenant(farm.tenantId, 2)).orders).toHaveLength(2);

    // another farm's summary is its own
    const other = await t.newFarm('Other');
    expect(await t.app.get(OrdersSummaryService, { strict: false }).forTenant(other.tenantId)).toMatchObject({ openOrders: 0, piecesReady: 0 });
  });
});
