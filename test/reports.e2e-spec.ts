import { getModelToken } from '@nestjs/mongoose';
import type { Model } from 'mongoose';
import { Types } from 'mongoose';
import { parseCsv } from '../src/billing/billing.calc.js';
import { PrintingService } from '../src/plan/plan.printing.js';
import { PlanSummaryService } from '../src/plan/plan.summary.js';
import { ReportsSummaryService } from '../src/reports/reports.summary.js';
import { bootApp } from './helpers.js';

type Harness = Awaited<ReturnType<typeof bootApp>>;
type Farm = Awaited<ReturnType<Harness['newFarm']>>;
type Caller = Pick<Farm, 'get' | 'post' | 'put' | 'patch' | 'del'>;
/* eslint-disable @typescript-eslint/no-explicit-any */

const DAY = 864e5;
const MIN = 60_000;
const plus = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);
/** An instant given as a wall-clock time in India. */
const ist = (day: string, hhmm: string) => `${day}T${hhmm}:00+05:30`;
const utc = (day: string) => new Date(`${day}T00:00:00.000Z`);
const mondayOf = (day: string) => plus(day, -((utc(day).getUTCDay() + 6) % 7));
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const r1 = (n: number) => Math.round(n * 10) / 10;
const r2 = (n: number) => Math.round(n * 100) / 100;

/** Sprint 11: internal reports and the documents shared with a client. */
describe('reports', () => {
  let t: Harness;
  let T: string; // the farm's today
  let printing: PrintingService;
  const model = (name: string) => t.app.get<Model<any>>(getModelToken(name), { strict: false });
  const oid = (id: string) => new Types.ObjectId(id);
  const rep = async (who: Caller, name: string, query = '') => (await who.get(`/reports/${name}${query}`).expect(200)).body;
  const range = (from: string, to: string) => `?from=${from}&to=${to}`;
  const rowOf = (r: any, key: string, value: string) => r.table.rows.find((x: any) => x[key] === value);

  const BUSINESS = { legalName: 'Printhaus 3D LLP', address: '12 Maker Lane\nPune 411001', gstin: '27ABCDE1234F1Z5', state: 'Maharashtra', upi: 'printhaus@okhdfc', hsnDefault: '3926' };
  const mkClient = async (farm: Caller, name: string, extra: object = {}) =>
    (await farm.post('/clients', { name, state: 'Maharashtra', defaultOrderType: 'small', paymentTermsDays: 15, ...extra }).expect(201)).body;
  const mkItem = async (farm: Caller, name: string, extra: object = {}) => (await farm.post('/items', { name, ...extra }).expect(201)).body;
  const mkOrder = async (farm: Caller, clientId: string, lines: object[], extra: object = {}) =>
    (await farm.post('/orders', { clientId, lines, ...extra }).expect(201)).body;
  const harvest = (farm: Caller, lineId: string, body: object) => farm.post(`/order-lines/${lineId}/harvests`, body).expect(201);
  const mkParcel = async (farm: Caller, body: object) => (await farm.post('/parcels', body).expect(201)).body;
  const price = (farm: Caller, clientId: string, itemId: string, rupees: number) =>
    farm.put('/prices', { clientId, itemId, small: rupees, bulk: rupees }).expect(200);
  const setModules = async (farm: Farm, change: (all: string[]) => string[]) => {
    const all = (await farm.get('/auth/me').expect(200)).body.tenant.modules as string[];
    const admin = await t.superAdmin();
    await admin.patch(`/admin/tenants/${farm.tenantId}`, { modules: change(all) }).expect(200);
    return () => admin.patch(`/admin/tenants/${farm.tenantId}`, { modules: all }).expect(200);
  };

  /* ------------------------------------------------------------------ */
  /* The main fixture: "Printhaus", built through the real API.          */
  /*                                                                     */
  /*  Orbit Toys                                                         */
  /*   O1  placed T-8  due T-4   30 Ring Stand   delivered T-5  (on time, 3 days)
   *   O2  placed T-7  due T-3   10 Desk Dragon  delivered T-2  (late, 5 days) + 2 Ring Stand extra
   *   O3  placed T-2  due T+5   20 Ring Stand   8 sent, on the way
   *   O5  placed T-20 due T-15   4 Desk Dragon  delivered T-10 (parcel late: expected T-13)
   *  Rival Corp
   *   O4  placed T-6  due T-1   12 Ring Stand   nothing printed (late)
   *   P6  3 Ring Stand extra, returned
   *  Prices: Ring Stand ₹10, Desk Dragon ₹20; GST 18% (same state).
   *   B1 = 30×10 = 300 + 54 = 354.00      dated T-5, paid in full on T-1
   *   B2 = 10×20 + 2×10 = 220 + 39.60 = 259.60   dated T, ₹100 + ₹10 TDS received
   *   B5 = 4×20 = 80 + 14.40 = 94.40      dated T-40, due T-25: overdue                */
  /* ------------------------------------------------------------------ */
  let main: Farm;
  const m: Record<string, any> = {};

  async function buildMain() {
    const farm = await t.newFarm('Printhaus');
    await farm.patch('/settings/business', BUSINESS).expect(200);
    await farm.get('/delivery/meta').expect(200); // creates the default location "Main"
    m.nagpur = (await farm.post('/settings/locations', { name: 'Nagpur Unit', city: 'Nagpur', courier: 'shiprocket', autoDelivered: false, deliveryDays: 3 }).expect(201)).body.id;
    m.printer = (await farm.post('/printers', { name: 'ZZ-K1', brand: 'Bambu Lab', model: 'P1S' }).expect(201)).body.id;

    m.orbit = await mkClient(farm, 'Orbit Toys', { notes: 'SECRET-CLIENT-NOTE: pays slowly' });
    await farm.post(`/clients/${m.orbit.id}/contacts`, { name: 'Priya Shah', phone: '98765 43210', whatsappOptIn: true, receivesUpdates: true, receivesBills: true }).expect(201);
    m.rival = await mkClient(farm, 'Rival Corp');
    await farm.post(`/clients/${m.rival.id}/contacts`, { name: 'Dev Rao', phone: '91234 56789', whatsappOptIn: false, receivesUpdates: true }).expect(201);
    m.ring = await mkItem(farm, 'Ring Stand', { hsn: '39269099' });
    m.dragon = await mkItem(farm, 'Desk Dragon', { variants: ['Black', 'White'] });
    for (const c of [m.orbit, m.rival]) {
      await price(farm, c.id, m.ring.id, 10);
      await price(farm, c.id, m.dragon.id, 20);
    }

    // O5: the old one
    m.o5 = await mkOrder(farm, m.orbit.id, [{ itemId: m.dragon.id, variant: 'Black', qty: 4 }], { orderDate: plus(T, -20), dueDate: plus(T, -15) });
    await harvest(farm, m.o5.lines[0].id, { good: 4, locationId: m.nagpur, harvestedAt: ist(plus(T, -18), '12:00') });
    m.p5 = await mkParcel(farm, { clientId: m.orbit.id, locationId: m.nagpur, awb: 'AWB-5', shippedOn: plus(T, -16), lines: [{ orderLineId: m.o5.lines[0].id, qty: 4 }] });
    await farm.post(`/parcels/${m.p5.id}/status`, { status: 'delivered', at: ist(plus(T, -10), '12:00') }).expect(201);

    // O1: on time, local parcel (delivered when logged)
    m.o1 = await mkOrder(farm, m.orbit.id, [{ itemId: m.ring.id, qty: 30, note: 'LINE-NOTE-INTERNAL' }], {
      orderDate: plus(T, -8), dueDate: plus(T, -4), note: 'INTERNAL-ORDER-NOTE: rush', poNumber: 'PO-771',
    });
    await harvest(farm, m.o1.lines[0].id, { good: 30, bad: 2, badReason: 'Warped', printerId: m.printer, harvestedAt: ist(plus(T, -6), '12:00') });
    m.p1 = await mkParcel(farm, { clientId: m.orbit.id, shippedOn: plus(T, -5), lines: [{ orderLineId: m.o1.lines[0].id, qty: 30 }] });

    // O2: late by a day, courier parcel with 2 extra Ring Stands
    m.o2 = await mkOrder(farm, m.orbit.id, [{ itemId: m.dragon.id, variant: 'Black', qty: 10 }], { orderDate: plus(T, -7), dueDate: plus(T, -3) });
    await harvest(farm, m.o2.lines[0].id, { good: 10, locationId: m.nagpur, harvestedAt: ist(plus(T, -5), '12:00') });
    m.p2 = await mkParcel(farm, {
      clientId: m.orbit.id, locationId: m.nagpur, awb: 'AWB-2', shippedOn: plus(T, -4),
      lines: [{ orderLineId: m.o2.lines[0].id, qty: 10 }, { itemId: m.ring.id, qty: 2, extra: true }],
    });
    await farm.post(`/parcels/${m.p2.id}/status`, { status: 'delivered', at: ist(plus(T, -2), '12:00') }).expect(201);

    // O3: part sent, still on the way
    m.o3 = await mkOrder(farm, m.orbit.id, [{ itemId: m.ring.id, qty: 20 }], { orderDate: plus(T, -2), dueDate: plus(T, 5) });
    await harvest(farm, m.o3.lines[0].id, { good: 8, locationId: m.nagpur, harvestedAt: ist(plus(T, -1), '12:00') });
    m.p3 = await mkParcel(farm, { clientId: m.orbit.id, locationId: m.nagpur, awb: 'AWB-3', shippedOn: plus(T, -1), lines: [{ orderLineId: m.o3.lines[0].id, qty: 8 }] });
    await farm.post(`/parcels/${m.p3.id}/status`, { status: 'in_transit' }).expect(201);

    // Rival Corp: one order nobody printed, and a returned parcel of extras
    m.o4 = await mkOrder(farm, m.rival.id, [{ itemId: m.ring.id, qty: 12 }], { orderDate: plus(T, -6), dueDate: plus(T, -1) });
    m.p6 = await mkParcel(farm, { clientId: m.rival.id, locationId: m.nagpur, awb: 'AWB-6', shippedOn: plus(T, -3), lines: [{ itemId: m.ring.id, qty: 3, extra: true }] });
    await farm.post(`/parcels/${m.p6.id}/status`, { status: 'returned' }).expect(201);

    // bills: made today by Billing; two are moved back in time so ranges and months have something to cut
    const bills = (await farm.get('/bills').expect(200)).body as any[];
    const billOf = (parcelId: string) => bills.find((b) => b.parcelId === parcelId);
    m.b1 = billOf(m.p1.id);
    m.b2 = billOf(m.p2.id);
    m.b5 = billOf(m.p5.id);
    expect([m.b1.total, m.b2.total, m.b5.total]).toEqual([354, 259.6, 94.4]);
    expect(bills).toHaveLength(3);
    await model('Bill').updateOne({ _id: m.b1.id }, { $set: { date: utc(plus(T, -5)), dueOn: utc(plus(T, 10)) } });
    await model('Bill').updateOne({ _id: m.b5.id }, { $set: { date: utc(plus(T, -40)), dueOn: utc(plus(T, -25)) } });
    await farm.post('/payments', { clientId: m.orbit.id, amount: 354, mode: 'upi', date: plus(T, -1), allocations: [{ billId: m.b1.id }] }).expect(201);
    await farm.post('/payments', { clientId: m.orbit.id, amount: 100, tdsDeducted: 10, mode: 'bank', allocations: [{ billId: m.b2.id }] }).expect(201);
    return farm;
  }

  beforeAll(async () => {
    t = await bootApp();
    printing = t.app.get(PrintingService, { strict: false });
    const probe = await t.newFarm('Probe');
    T = (await probe.get('/orders/meta').expect(200)).body.today;
    main = await buildMain();
  }, 240_000);
  afterAll(async () => { await t.close(); });

  /* ================= index, defaults, validation ================= */

  it('lists the nine reports and defaults to the last 30 days', async () => {
    const index = (await main.get('/reports').expect(200)).body;
    expect(index).toMatchObject({ today: T, canExport: true, canShare: true });
    expect(index.reports.map((r: any) => r.key)).toEqual(['digest', 'production', 'orders', 'online', 'clients', 'money', 'filament', 'delivery', 'plan-accuracy']);
    expect(index.reports.every((r: any) => r.available && r.module === null)).toBe(true);

    const orders = await rep(main, 'orders');
    expect(orders).toMatchObject({ report: 'orders', name: 'Orders', available: true, range: { from: plus(T, -29), to: T } });
    // only one end given: 30 days from it
    expect((await rep(main, 'orders', `?from=${plus(T, -50)}`)).range).toEqual({ from: plus(T, -50), to: plus(T, -21) });
  });

  it('rejects bad ranges and unknown reports', async () => {
    await main.get('/reports/orders?from=2026-13-40').expect(400);
    await main.get('/reports/orders?from=yesterday').expect(400);
    await main.get(`/reports/orders${range(T, plus(T, -1))}`).expect(400);
    await main.get(`/reports/orders${range(plus(T, -900), T)}`).expect(400);
    await main.get('/reports/orders?format=xlsx').expect(400);
    await main.get('/reports/digest?week=last').expect(400);
    await main.get('/reports/nonsense').expect(400);
    await main.get(`/reports/share/clients/${m.orbit.id}/monthly?month=2026-13`).expect(400);
    await main.get(`/reports/share/clients/${m.orbit.id}/items?scope=secret`).expect(400);
  });

  /* ================= orders ================= */

  it('orders: open now, on-time %, order-to-delivery days and extras', async () => {
    const r = await rep(main, 'orders', range(plus(T, -9), T));
    expect(r.kpis).toEqual({
      openNow: 2, // O3 (part sent) and O4 (open)
      atRiskNow: 1, // O4 is past due
      placed: 4, // O1 O2 O3 O4
      piecesOrdered: 72, // 30 + 10 + 20 + 12
      due: 3, // O1 O2 O4 (O3 is due T+5, O5 was due T-15)
      onTime: 1, // O1: delivered T-5, due T-4
      late: 2, // O2 delivered a day late, O4 past due and not delivered
      notDueYet: 0,
      onTimePct: 33.3,
      delivered: 2, // O1 on T-5, O2 on T-2 (O5 finished on T-10, before the range)
      avgOrderToDeliveryDays: 4, // (3 + 5) / 2
      extrasPieces: 5, // 2 with O2's parcel + 3 to Rival
      extrasParcels: 2,
    });
    expect(r.table.rows).toHaveLength(4);
    expect(rowOf(r, 'order', '#2')).toEqual({
      order: '#2', client: 'Orbit Toys', orderDate: plus(T, -8), dueDate: plus(T, -4), status: 'closed',
      ordered: 30, printed: 30, sent: 30, delivered: 30, deliveredOn: plus(T, -5), daysToDeliver: 3, onTime: 'On time',
    });
    expect(rowOf(r, 'order', '#3')).toMatchObject({ deliveredOn: plus(T, -2), daysToDeliver: 5, onTime: 'Late', delivered: 10 });
    expect(rowOf(r, 'order', '#4')).toMatchObject({ status: 'part_sent', ordered: 20, printed: 8, sent: 8, delivered: 0, deliveredOn: null, daysToDeliver: null, onTime: 'Not due yet' });
    expect(rowOf(r, 'order', '#5')).toMatchObject({ client: 'Rival Corp', status: 'open', onTime: 'Late' });
    expect(r.charts.onTime).toEqual([{ label: 'On time', count: 1 }, { label: 'Late', count: 2 }, { label: 'Not due yet', count: 0 }]);
    expect(r.charts.placedByDay).toHaveLength(10);
    expect(r.charts.placedByDay.find((d: any) => d.day === plus(T, -8))).toEqual({ day: plus(T, -8), orders: 1 });
    expect(r.charts.placedByDay.reduce((s: number, d: any) => s + d.orders, 0)).toBe(4);

    // a calendar-day boundary: O2 was delivered on T-2; a range ending T-3 does not have it
    const early = await rep(main, 'orders', range(plus(T, -9), plus(T, -3)));
    expect(early.kpis).toMatchObject({ placed: 3, due: 2, delivered: 1, avgOrderToDeliveryDays: 3, extrasPieces: 5 });
    const wide = await rep(main, 'orders', range(plus(T, -20), T));
    // O5: delivered T-10, due T-15: late; 10 days from order to delivery -> (3 + 5 + 10) / 3 = 6
    expect(wide.kpis).toMatchObject({ placed: 5, piecesOrdered: 76, due: 4, onTime: 1, late: 3, onTimePct: 25, delivered: 3, avgOrderToDeliveryDays: 6 });
  });

  /* ================= clients and money ================= */

  it('clients: volume, frequency, average order, days to pay and owed', async () => {
    const r = await rep(main, 'clients', range(plus(T, -9), T));
    expect(r.table.rows).toEqual([
      {
        client: 'Orbit Toys', orders: 3, pieces: 60, avgOrderPieces: 20,
        avgDaysBetweenOrders: 3, // T-8, T-7, T-2: 6 days over 2 gaps
        billed: 613.6, // B1 354 + B2 259.60
        avgDaysToPay: 4, // B1: dated T-5, paid T-1
        owed: 244, // B2 259.60 − 110 = 149.60, + B5 94.40
        overdue: 94.4,
      },
      { client: 'Rival Corp', orders: 1, pieces: 12, avgOrderPieces: 12, avgDaysBetweenOrders: null, billed: 0, avgDaysToPay: null, owed: 0, overdue: 0 },
    ]);
    expect(r.kpis).toEqual({ clients: 2, orders: 4, pieces: 72, avgOrderPieces: 18, billing: true, owed: 244, overdue: 94.4, avgDaysToPay: 4 });
    expect(r.charts.piecesByClient).toEqual([{ label: 'Orbit Toys', value: 60 }, { label: 'Rival Corp', value: 12 }]);
    expect(r.charts.owedByClient).toEqual([{ label: 'Orbit Toys', value: 244 }]);
  });

  it('money: billed, received, owed and overdue by client and by month', async () => {
    const r = await rep(main, 'money', range(plus(T, -9), T));
    expect(r.kpis).toEqual({ bills: 2, billed: 613.6, received: 454, tds: 10, owed: 244, overdue: 94.4, overdueBills: 1 });
    expect(r.table.rows).toEqual([{ client: 'Orbit Toys', bills: 2, billed: 613.6, received: 454, tds: 10, owed: 244, overdue: 94.4 }]);

    // by month, worked out here from the fixture: B1 (T-5, paid), B2 (T, 149.60 left); payments 354 on T-1 and 100 on T
    const bills = [{ day: plus(T, -5), total: 354, left: 0 }, { day: T, total: 259.6, left: 149.6 }];
    const pays = [{ day: plus(T, -1), amount: 354 }, { day: T, amount: 100 }];
    const months = [...new Set([plus(T, -9), T].map((d) => d.slice(0, 7)))].sort();
    if (months.length === 2 && plus(T, -9).slice(0, 7) === T.slice(0, 7)) months.pop();
    expect(r.charts.byMonth.map((x: any) => x.month)).toEqual(months);
    for (const row of r.charts.byMonth) {
      const mine = bills.filter((b) => b.day.startsWith(row.month));
      expect(row).toEqual({
        month: row.month,
        label: `${MONTHS[Number(row.month.slice(5)) - 1]} ${row.month.slice(0, 4)}`,
        billed: r2(mine.reduce((s, b) => s + b.total, 0)),
        received: pays.filter((p) => p.day.startsWith(row.month)).reduce((s, p) => s + p.amount, 0),
        owed: r2(mine.reduce((s, b) => s + b.left, 0)),
        overdue: 0,
      });
    }

    // the old overdue bill comes into "billed" only when the range reaches back to it
    const wide = await rep(main, 'money', range(plus(T, -45), T));
    expect(wide.kpis).toMatchObject({ bills: 3, billed: 708, received: 454, owed: 244, overdue: 94.4 });
    expect(wide.charts.byMonth.reduce((s: number, x: any) => s + x.overdue, 0)).toBe(94.4);
    // a bill dated T-5 is inside a range that ends on T-5 and outside one that ends on T-6
    expect((await rep(main, 'money', range(plus(T, -9), plus(T, -5)))).kpis).toMatchObject({ bills: 1, billed: 354, received: 0 });
    expect((await rep(main, 'money', range(plus(T, -9), plus(T, -6)))).kpis).toMatchObject({ bills: 0, billed: 0, received: 0, owed: 244 });
    // agrees with Billing's own summary
    const billing = (await main.get('/billing/summary').expect(200)).body;
    expect(billing).toMatchObject({ owed: 244, overdue: 94.4 });
  });

  /* ================= delivery ================= */

  it('delivery: days in transit by location, late % and returns', async () => {
    const r = await rep(main, 'delivery', range(plus(T, -20), T));
    // P1 Main T-5 → T-5 (0 days); P2 Nagpur T-4 → T-2 (2); P5 Nagpur T-16 → T-10 (6, expected T-13: late); P3 on the way; P6 returned
    expect(r.kpis).toEqual({ parcels: 5, delivered: 3, inTransit: 1, avgTransitDays: 2.7, late: 1, latePct: 25, returned: 1, returnPct: 20 });
    expect(r.table.rows).toEqual([
      { location: 'Nagpur Unit', parcels: 4, delivered: 2, inTransit: 1, avgTransitDays: 4, late: 1, latePct: 33.3, returned: 1 },
      { location: 'Main', parcels: 1, delivered: 1, inTransit: 0, avgTransitDays: 0, late: 0, latePct: 0, returned: 0 },
    ]);
    expect(r.charts.outcome).toEqual([
      { label: 'Delivered on time', count: 2 }, { label: 'Late', count: 1 }, { label: 'On the way', count: 1 }, { label: 'Returned', count: 1 },
    ]);
    expect(r.charts.transitByLocation).toEqual([{ label: 'Nagpur Unit', value: 4 }, { label: 'Main', value: 0 }]);
    // shipped on T-16 is outside a range that starts on T-15
    const narrow = await rep(main, 'delivery', range(plus(T, -15), T));
    expect(narrow.kpis).toMatchObject({ parcels: 4, delivered: 2, avgTransitDays: 1, late: 0, latePct: 0, returned: 1, returnPct: 25 });
    expect((await rep(main, 'delivery', range(plus(T, -16), plus(T, -16)))).kpis).toMatchObject({ parcels: 1, late: 1, latePct: 100 });
  });

  /* ================= filament ================= */

  it('filament: kg by line and location, waste %, spend and ₹ per kg; days cut in Asia/Kolkata', async () => {
    const black = (await main.post('/filament/lines', { material: 'PLA', brand: 'PolyMax', colour: 'Black' }).expect(201)).body;
    const petg = (await main.post('/filament/lines', { material: 'PETG', brand: 'eSun', colour: 'Grey', locationId: m.nagpur }).expect(201)).body;
    const use = (lineId: string, kg: number, type: string, at: string) => main.post(`/filament/lines/${lineId}/usage`, { kg, type, at }).expect(201);
    await use(black.id, 0.3, 'used', ist(plus(T, -3), '00:30')); // first half hour of T-3
    await use(black.id, 2, 'used', ist(plus(T, -2), '12:00'));
    await use(black.id, 0.5, 'waste', ist(plus(T, -2), '12:00'));
    await use(black.id, 0.7, 'used', ist(plus(T, -2), '23:30')); // 23:30 IST on the last day: inside
    await use(black.id, 0.4, 'used', ist(plus(T, -1), '00:30')); // 00:30 IST the next day: outside
    await use(petg.id, 1, 'used', ist(plus(T, -1), '12:00'));
    await use(black.id, 9, 'used', ist(plus(T, -4), '23:30')); // the evening before the range starts: outside
    const supplier = (await main.post('/filament/suppliers', { name: 'Spool Mart' }).expect(201)).body;
    const buy = async (date: string, kg: number, pricePerKg: number, gst: number) => {
      const bill = (await main.post('/filament/bills', { supplierId: supplier.id, invoiceNo: `SM-${date}`, date, lines: [{ lineId: black.id, kg, pricePerKg }], gst }).expect(201)).body;
      await main.post(`/filament/bills/${bill.id}/confirm`).expect(201);
    };
    await buy(plus(T, -2), 10, 800, 1440); // 8,000 + 1,440 = 9,440
    await buy(plus(T, -1), 5, 900, 810); // 4,500 + 810 = 5,310

    const r = await rep(main, 'filament', range(plus(T, -3), plus(T, -2)));
    // used 0.3 + 2 + 0.7 = 3.0; waste 0.5; waste % = 0.5 / 3.5
    expect(r.kpis).toEqual({ usedKg: 3, wasteKg: 0.5, wastePct: 14.3, spend: 9440, boughtKg: 10, avgPricePerKg: 800 });
    expect(r.table.rows).toEqual([
      { line: 'PolyMax PLA Black', location: 'Main', usedKg: 3, wasteKg: 0.5, wastePct: 14.3, boughtKg: 10, spend: 8000, latestPricePerKg: 900 },
    ]);
    expect(r.charts.byDay).toEqual([
      { day: plus(T, -3), usedKg: 0.3, wasteKg: 0 },
      { day: plus(T, -2), usedKg: 2.7, wasteKg: 0.5 },
    ]);
    expect(r.charts.byLocation).toEqual([{ label: 'Main', usedKg: 3, wasteKg: 0.5, wastePct: 14.3 }]);
    expect(r.charts.priceTrend.map((p: any) => p.pricePerKg)).toEqual([800, 900]);
    expect(r.charts.priceTrend[0]).toMatchObject({ line: 'PolyMax PLA Black', day: plus(T, -2) });

    const all = await rep(main, 'filament', range(plus(T, -3), T));
    // used 3.0 + 0.4 + 1.0 = 4.4; waste 0.5 / 4.9 = 10.2%; spend 9,440 + 5,310; ₹/kg = 12,500 / 15
    expect(all.kpis).toEqual({ usedKg: 4.4, wasteKg: 0.5, wastePct: 10.2, spend: 14750, boughtKg: 15, avgPricePerKg: 833.33 });
    expect(all.charts.byLocation).toEqual([
      { label: 'Main', usedKg: 3.4, wasteKg: 0.5, wastePct: 12.8 },
      { label: 'Nagpur Unit', usedKg: 1, wasteKg: 0, wastePct: 0 },
    ]);
    expect(all.charts.byLine).toEqual([{ label: 'PolyMax PLA Black', value: 3.9 }, { label: 'eSun PETG Grey', value: 1 }]);
    // agrees with Filament's own usage screen
    const own = (await main.get(`/filament/usage${range(plus(T, -3), T)}`).expect(200)).body;
    expect(own.totals).toMatchObject({ usedKg: all.kpis.usedKg, wasteKg: all.kpis.wasteKg, wastePct: all.kpis.wastePct });
  });

  /* ================= online ================= */

  it('online: orders and revenue by channel, dispatch on time and shelf turns', async () => {
    const amazon = (await main.post('/shop/channels', { kind: 'amazon', accountName: 'Amazon IN' }).expect(201)).body;
    const web = (await main.post('/shop/channels', { kind: 'shopify', accountName: 'Web shop' }).expect(201)).body;
    const ringL = (await main.post('/shop/listings', { channelId: amazon.id, sku: 'RING-1', itemId: m.ring.id, price: 199 }).expect(201)).body;
    const dragonL = (await main.post('/shop/listings', { channelId: web.id, sku: 'dragon-black', itemId: m.dragon.id, variant: 'Black', price: 499 }).expect(201)).body;
    await main.post('/shop/shelf/harvest', { itemId: m.ring.id, pieces: 20 }).expect(201);
    const order = async (channelId: string, externalId: string, orderedAt: string, dispatchBy: string, lines: object[]) =>
      (await main.post('/shop/orders', { channelId, externalId, orderedAt, dispatchBy, lines }).expect(201)).body;
    // A1: placed 23:30 IST on T-2, due out T-1, handed over today: late. 2 × 199 = 398
    const a1 = await order(amazon.id, 'A-1', ist(plus(T, -2), '23:30'), plus(T, -1), [{ listingId: ringL.id, qty: 2 }]);
    // A2: placed 00:30 IST on T-1, due out T+1, handed over today: on time. 199
    const a2 = await order(amazon.id, 'A-2', ist(plus(T, -1), '00:30'), plus(T, 1), [{ listingId: ringL.id, qty: 1 }]);
    // A3: cancelled before packing: no revenue
    const a3 = await order(amazon.id, 'A-3', ist(plus(T, -1), '12:00'), plus(T, 2), [{ listingId: ringL.id, qty: 1 }]);
    // W1: website order still to pack, not due out yet. 499
    await order(web.id, 'W-1', ist(plus(T, -1), '12:00'), plus(T, 3), [{ listingId: dragonL.id, qty: 1 }]);
    for (const o of [a1, a2]) {
      await main.post(`/shop/orders/${o.id}/pack`).expect(201);
      await main.post(`/shop/orders/${o.id}/ship`).expect(201);
    }
    await main.post(`/shop/orders/${a3.id}/cancel`, { reason: 'Buyer cancelled' }).expect(201);

    const r = await rep(main, 'online', range(plus(T, -2), T));
    expect(r.kpis).toEqual({
      orders: 3, revenue: 1096, avgOrderValue: 365.33, // (398 + 199 + 499) / 3
      dispatchedOnTime: 1, dispatchedLate: 1, dispatchOnTimePct: 50,
      cancelled: 1, returned: 0,
      shelfSoldPieces: 3, shelfOpening: 0, shelfClosing: 17, shelfTurns: 0.35, // 3 ÷ ((0 + 17) / 2)
    });
    expect(r.table.rows).toEqual([
      { channel: 'Amazon IN', kind: 'Amazon', orders: 2, units: 3, revenue: 597, dispatchedOnTime: 1, dispatchedLate: 1, dispatchOnTimePct: 50, cancelled: 1, returned: 0 },
      { channel: 'Web shop', kind: 'Shopify', orders: 1, units: 1, revenue: 499, dispatchedOnTime: 0, dispatchedLate: 0, dispatchOnTimePct: null, cancelled: 0, returned: 0 },
    ]);
    expect(r.charts.revenueByChannel).toEqual([{ label: 'Amazon IN', value: 597 }, { label: 'Web shop', value: 499 }]);
    expect(r.charts.revenueByDay).toEqual([
      { day: plus(T, -2), revenue: 398 }, { day: plus(T, -1), revenue: 698 }, { day: T, revenue: 0 },
    ]);

    // 23:30 IST on T-2 belongs to T-2; 00:30 IST on T-1 belongs to T-1
    const dayBefore = await rep(main, 'online', range(plus(T, -3), plus(T, -2)));
    expect(dayBefore.kpis).toMatchObject({ orders: 1, revenue: 398, cancelled: 0, shelfSoldPieces: 0, shelfTurns: null });
    const fromYesterday = await rep(main, 'online', range(plus(T, -1), T));
    expect(fromYesterday.kpis).toMatchObject({ orders: 2, revenue: 698, cancelled: 1, dispatchedOnTime: 1, dispatchedLate: 0, dispatchOnTimePct: 100 });
    expect((await rep(main, 'online', range(plus(T, -9), plus(T, -3)))).kpis).toMatchObject({ orders: 0, revenue: 0, avgOrderValue: null, dispatchOnTimePct: null });
  });

  /* ================= production ================= */

  it('production: printer use %, finished vs failed, failures by printer and item, harvest wait; idle is not invented', async () => {
    const farm = await t.newFarm('Prod');
    const tenantId = oid(farm.tenantId);
    const ring = await mkItem(farm, 'Ring Stand');
    const k1 = (await farm.post('/printers', { name: 'ZZ-K1', brand: 'Bambu Lab', model: 'P1S' }).expect(201)).body.id as string;
    const k2 = (await farm.post('/printers', { name: 'ZZ-K2', brand: 'Bambu Lab', model: 'A1' }).expect(201)).body.id as string;
    await farm.post('/printing/job-links', { jobName: 'ring_stand_x12.gcode', itemId: ring.id, piecesPerPlate: 12 }).expect(201);
    /** One job through the watcher (state taps + tick), then its times pinned so the arithmetic below is exact. */
    const job = async (printerId: string, jobName: string, startIso: string, minutes: number, end: 'harvest' | 'failed') => {
      const start = new Date(startIso);
      const stop = new Date(start.getTime() + minutes * MIN);
      await farm.post(`/printers/${printerId}/state`, { state: 'printing', jobName }).expect(201);
      await printing.tick(start, farm.tenantId);
      await farm.post(`/printers/${printerId}/state`, { state: end }).expect(201);
      await printing.tick(stop, farm.tenantId);
      const made = await model('PrintJob').findOne({ tenantId, printerId: oid(printerId) }).sort({ createdAt: -1 }).lean();
      expect(made.result).toBe(end === 'harvest' ? 'done' : 'failed');
      await model('PrintJob').updateOne({ _id: made._id }, { $set: { startedAt: start, endedAt: stop, minutes } });
      return String(made._id);
    };
    // K1: a 30-minute failure that started 23:30 IST on T-4, then a 2-hour plate on T-3
    const j2 = await job(k1, 'ring_stand_x12.gcode', ist(plus(T, -4), '23:30'), 30, 'failed');
    await farm.post(`/printing/jobs/${j2}/failure`, { reason: 'Spaghetti' }).expect(201);
    const j1 = await job(k1, 'mystery.gcode', ist(plus(T, -3), '10:00'), 120, 'harvest');
    // K2: a 1-hour plate that started 00:30 IST on T-2, never confirmed
    await job(k2, 'mystery.gcode', ist(plus(T, -2), '00:30'), 60, 'harvest');
    // J1 was confirmed 90 minutes after it finished
    const j1Doc = await model('PrintJob').findById(j1).lean();
    await model('PrintJob').updateOne({ _id: j1 }, { $set: { harvestedAt: new Date(j1Doc.endedAt.getTime() + 90 * MIN), harvestedBy: oid(farm.userId), good: 12, bad: 0, orderGood: 0 } });

    const r = await rep(farm, 'production', range(plus(T, -4), T));
    // 5 days × 16 h = 80 h a printer, 160 h in all. Busy: K1 2.5 h, K2 1 h
    expect(r.kpis).toEqual({
      printers: 2, jobs: 3, done: 2, failed: 1, unknown: 0, failurePct: 33.3,
      busyHours: 3.5, availableHours: 160, usePct: 2.2, availableHoursPerDay: 16,
      harvestWaitHours: 1.5, avgHarvestWaitHours: 1.5, harvestsConfirmed: 1, waitingNow: 1,
      idleHours: null, idleNothingPlannedHours: null,
    });
    expect(r.notes.join(' ')).toMatch(/Idle time with nothing planned cannot be reported yet/);
    expect(r.table.rows).toEqual([
      { printer: 'ZZ-K1', model: 'P1S', jobs: 2, done: 1, failed: 1, unknown: 0, busyHours: 2.5, availableHours: 80, usePct: 3.1, harvestWaitHours: 1.5 },
      { printer: 'ZZ-K2', model: 'A1', jobs: 1, done: 1, failed: 0, unknown: 0, busyHours: 1, availableHours: 80, usePct: 1.3, harvestWaitHours: 0 },
    ]);
    expect(r.charts.failuresByPrinter).toEqual([{ label: 'ZZ-K1', count: 1 }]);
    expect(r.charts.failuresByItem).toEqual([{ label: 'Ring Stand', count: 1 }]);
    expect(r.charts.failuresByReason).toEqual([{ label: 'Spaghetti', count: 1 }]);
    expect(r.charts.results).toEqual([{ label: 'Finished', count: 2 }, { label: 'Failed', count: 1 }, { label: 'Unknown', count: 0 }]);
    expect(r.charts.byDay).toEqual([
      { day: plus(T, -4), busyHours: 0.5, done: 0, failed: 1 },
      { day: plus(T, -3), busyHours: 2, done: 1, failed: 0 },
      { day: plus(T, -2), busyHours: 1, done: 1, failed: 0 },
      { day: plus(T, -1), busyHours: 0, done: 0, failed: 0 },
      { day: T, busyHours: 0, done: 0, failed: 0 },
    ]);

    // the job that started 23:30 IST on T-4 is outside a range that starts on T-3
    const later = await rep(farm, 'production', range(plus(T, -3), T));
    expect(later.kpis).toMatchObject({ jobs: 2, done: 2, failed: 0, failurePct: 0, busyHours: 3, availableHours: 128, usePct: 2.3 });
    // the job that started 00:30 IST on T-2 is outside a range that ends on T-3
    const earlier = await rep(farm, 'production', range(plus(T, -4), plus(T, -3)));
    expect(earlier.kpis).toMatchObject({ jobs: 2, done: 1, failed: 1, busyHours: 2.5, availableHours: 64, usePct: 3.9 });
    // days that have not come yet offer no hours
    expect((await rep(farm, 'production', range(T, plus(T, 6)))).kpis).toMatchObject({ jobs: 0, availableHours: 32, usePct: 0 });
  });

  /* ================= weekly digest, plan accuracy, dashboard summary ================= */

  it('weekly digest and plan accuracy: printed vs plan, on time, billed, waste, carried-over items', async () => {
    const farm = await t.newFarm('Planner');
    const tenantId = oid(farm.tenantId);
    const W0 = mondayOf(T);
    const W1 = plus(W0, -7); // last completed week
    await farm.patch('/settings/business', BUSINESS).expect(200);
    const client = await mkClient(farm, 'Orbit Toys');
    const ring = await mkItem(farm, 'Ring Stand');
    const dragon = await mkItem(farm, 'Desk Dragon');
    await price(farm, client.id, dragon.id, 20);
    await farm.put('/plan/profiles', { itemId: ring.id, piecesPerPlate: 12, minutesPerPlate: 60, gramsPerPiece: 20, filamentLine: { material: 'PLA', brand: 'PolyMax', colour: 'Black' } }).expect(200);
    await farm.post('/printers', { name: 'P1S-1', brand: 'Bambu Lab', model: 'P1S' }).expect(201);

    // order A: 36 Ring Stands, planned. The plan is published, then moved back to last week (a past week cannot be planned).
    const a = await mkOrder(farm, client.id, [{ itemId: ring.id, qty: 36 }], { dueDate: plus(T, 20) });
    const first = (await farm.post('/plan/generate', {}).expect(201)).body;
    await farm.post(`/plan/weeks/${first.id}/publish`).expect(201);
    await model('PlanWeek').updateOne({ _id: first.id, tenantId }, { $set: { weekStart: utc(W1) } });
    await harvest(farm, a.lines[0].id, { good: 12, harvestedAt: ist(plus(W1, 2), '12:00') }); // Wednesday of last week
    // order B: 5 Desk Dragons due Thursday of last week, delivered on its Wednesday: on time
    const b = await mkOrder(farm, client.id, [{ itemId: dragon.id, qty: 5 }], { orderDate: W1, dueDate: plus(W1, 3) });
    await harvest(farm, b.lines[0].id, { good: 5, harvestedAt: ist(plus(W1, 1), '12:00') });
    await mkParcel(farm, { clientId: client.id, shippedOn: plus(W1, 2), lines: [{ orderLineId: b.lines[0].id, qty: 5 }] });
    // filament last week: 0.9 kg used, 0.1 kg wasted
    const line = (await farm.post('/filament/lines', { material: 'PLA', brand: 'PolyMax', colour: 'Black' }).expect(201)).body;
    await farm.post(`/filament/lines/${line.id}/usage`, { kg: 0.9, type: 'used', at: ist(plus(W1, 2), '12:00') }).expect(201);
    await farm.post(`/filament/lines/${line.id}/usage`, { kg: 0.1, type: 'waste', at: ist(plus(W1, 6), '23:30') }).expect(201); // Sunday 23:30 IST: still last week
    await farm.post(`/filament/lines/${line.id}/usage`, { kg: 5, type: 'waste', at: ist(W0, '00:30') }).expect(201); // Monday 00:30 IST: this week

    // this week's plan: 24 left to print; publishing it marks last week's unfinished row as carried
    const second = (await farm.post('/plan/generate', {}).expect(201)).body;
    await farm.post(`/plan/weeks/${second.id}/publish`).expect(201);
    await harvest(farm, a.lines[0].id, { good: 6 }); // now: this week

    // ---- the digest of the last completed week (the default) ----
    const d = await rep(farm, 'digest');
    expect(d.range).toEqual({ from: W1, to: plus(W1, 6) });
    expect(d.kpis).toMatchObject({
      weekStart: W1, weekEnd: plus(W1, 6), completed: true,
      plan: { available: true, published: true, planned: 36, printed: 17, pct: 47.2 }, // 12 + 5 of 36
      orders: { available: true, due: 1, onTime: 1, late: 0, pending: 0, pct: 100 },
      billing: { available: true, bills: 0, billed: 0 }, // B's bill is dated today
      filament: { available: true, usedKg: 0.9, wasteKg: 0.1, wastePct: 10, spend: 0 },
    });
    expect(d.kpis.plan.days.map((x: any) => x.printed)).toEqual([0, 5, 12, 0, 0, 0, 0]);
    expect(d.kpis.plan.days.reduce((s: number, x: any) => s + x.planned, 0)).toBe(36);
    expect(d.table.rows.find((x: any) => x.measure === 'Printed pieces')).toMatchObject({ value: 17, detail: '47.2% of plan' });
    expect(d.table.rows.find((x: any) => x.measure === 'Wasted (kg)')).toMatchObject({ value: 0.1, detail: '10% waste' });

    // ---- this week, asked for by any day in it ----
    const now = await rep(farm, 'digest', `?week=${T}`);
    expect(now.range).toEqual({ from: W0, to: plus(W0, 6) });
    expect(now.kpis).toMatchObject({
      completed: false,
      plan: { published: true, planned: 24, printed: 6, pct: 25 },
      orders: { due: 0, onTime: 0, late: 0, pct: null },
      billing: { bills: 1, billed: 118 }, // 5 × 20 = 100 + 18% GST
      filament: { usedKg: 0, wasteKg: 5, wastePct: 100 },
    });
    // the Home production chart shows the same two numbers for this week
    const home = await t.app.get(PlanSummaryService, { strict: false }).forTenant(farm.tenantId);
    expect(home.production.reduce((s, x) => s + x.planned, 0)).toBe(now.kpis.plan.planned);
    expect(home.production.reduce((s, x) => s + x.printed, 0)).toBe(now.kpis.plan.printed);

    // ---- plan accuracy over both weeks ----
    const acc = await rep(farm, 'plan-accuracy', range(W1, T));
    expect(acc.table.rows).toEqual([
      { week: W1, published: 'Yes', planned: 36, printed: 17, printedOnPlan: 0, accuracyPct: 47.2, carriedItems: 1, carriedPieces: 36 },
      { week: W0, published: 'Yes', planned: 24, printed: 6, printedOnPlan: 0, accuracyPct: 25, carriedItems: 0, carriedPieces: 0 },
    ]);
    expect(acc.kpis).toEqual({ weeks: 2, weeksWithPlan: 2, planned: 60, printed: 23, accuracyPct: 38.3, carriedItems: 1, carriedPieces: 36 });
    expect(acc.charts.carriedItems).toEqual([{ week: W1, item: 'Ring Stand', planned: 36, printed: 0, left: 36, weeksCarried: 1 }]);
    expect(acc.charts.byWeek).toEqual([{ week: W1, planned: 36, printed: 17 }, { week: W0, planned: 24, printed: 6 }]);
    // a week with no published plan is listed, and left out of the totals
    const older = await rep(farm, 'plan-accuracy', range(plus(W1, -7), plus(W1, -1)));
    expect(older.table.rows).toEqual([{ week: plus(W1, -7), published: 'No', planned: 0, printed: 0, printedOnPlan: 0, accuracyPct: null, carriedItems: 0, carriedPieces: 0 }]);
    expect(older.kpis).toMatchObject({ weeks: 1, weeksWithPlan: 0, accuracyPct: null });

    // ---- the dashboard's summary service ----
    const summary = t.app.get(ReportsSummaryService, { strict: false });
    expect(await summary.forTenant(farm.tenantId)).toEqual({ digestReady: true, weekStart: W1, printedVsPlanPct: 47.2, onTimePct: 100 });
    const empty = await t.newFarm('Brand new');
    expect(await summary.forTenant(empty.tenantId)).toEqual({ digestReady: false, weekStart: W1, printedVsPlanPct: null, onTimePct: null });
    const restore = await setModules(farm, (all) => all.filter((k) => k !== 'reports'));
    expect(await summary.forTenant(farm.tenantId)).toEqual({ digestReady: false, weekStart: W1, printedVsPlanPct: null, onTimePct: null });
    await restore();
  });

  /* ================= empty farm ================= */

  it('a brand-new farm gets empty reports, not errors or invented numbers', async () => {
    const farm = await t.newFarm('Empty');
    for (const name of ['production', 'orders', 'online', 'clients', 'money', 'filament', 'delivery']) {
      const r = await rep(farm, name);
      expect(r.available).toBe(true);
      expect(r.table.rows).toEqual([]);
    }
    expect((await rep(farm, 'orders')).kpis).toMatchObject({ openNow: 0, placed: 0, due: 0, onTimePct: null, avgOrderToDeliveryDays: null, extrasPieces: 0 });
    expect((await rep(farm, 'money')).kpis).toEqual({ bills: 0, billed: 0, received: 0, tds: 0, owed: 0, overdue: 0, overdueBills: 0 });
    expect((await rep(farm, 'delivery')).kpis).toMatchObject({ parcels: 0, avgTransitDays: null, latePct: null, returnPct: null });
    expect((await rep(farm, 'production')).kpis).toMatchObject({ printers: 0, jobs: 0, usePct: null, failurePct: null, avgHarvestWaitHours: null });
    expect((await rep(farm, 'filament')).kpis).toEqual({ usedKg: 0, wasteKg: 0, wastePct: 0, spend: 0, boughtKg: 0, avgPricePerKg: null });
    expect((await rep(farm, 'online')).kpis).toMatchObject({ orders: 0, revenue: 0, shelfTurns: null });
    const digest = await rep(farm, 'digest');
    expect(digest.kpis.plan).toMatchObject({ published: false, planned: 0, printed: 0, pct: null });
    expect(digest.kpis.orders).toMatchObject({ due: 0, pct: null });
    const acc = await rep(farm, 'plan-accuracy');
    expect(acc.kpis).toMatchObject({ weeksWithPlan: 0, planned: 0, accuracyPct: null });
    expect(acc.table.rows.every((w: any) => w.published === 'No')).toBe(true);
    const options = (await farm.get('/reports/share').expect(200)).body;
    expect(options.clients).toEqual([]);
  });

  /* ================= CSV ================= */

  it('exports each report as CSV that Excel opens, with values escaped', async () => {
    const farm = await t.newFarm('Csv');
    const evil = await mkClient(farm, '=SUM(A1), "Evil" Co');
    const ring = await mkItem(farm, 'Ring Stand');
    await mkOrder(farm, evil.id, [{ itemId: ring.id, qty: 7 }], { ref: '+91 order\nline two', dueDate: plus(T, 3) });

    const res = await farm.get(`/reports/orders${range(T, T)}&format=csv`).expect(200);
    expect(res.headers['content-type']).toMatch(/^text\/csv; charset=utf-8/);
    expect(res.headers['content-disposition']).toBe(`attachment; filename="orders-${T}-to-${T}.csv"`);
    const csv = res.text;
    expect(csv.charCodeAt(0)).toBe(0xfeff);
    expect(csv).toContain('\r\n');
    // comma and quotes: quoted and doubled; a leading = or + is defused with an apostrophe; a line break stays inside its cell
    expect(csv).toContain(`"'=SUM(A1), ""Evil"" Co"`);
    expect(csv).toContain(`"'+91 order\nline two"`);
    const rows = parseCsv(csv);
    expect(rows[0]).toEqual(['Order', 'Client', 'Order date', 'Due date', 'Status', 'Ordered', 'Printed', 'Sent', 'Delivered', 'Delivered on', 'Order to delivery (days)', 'On time']);
    expect(rows).toHaveLength(2);
    expect(rows[1]).toEqual(["'+91 order\nline two", `'=SUM(A1), "Evil" Co`, T, plus(T, 3), 'open', '7', '0', '0', '0', '', '', 'Not due yet']);

    // every report has a CSV with a header row matching its table
    for (const name of ['digest', 'production', 'orders', 'online', 'clients', 'money', 'filament', 'delivery', 'plan-accuracy']) {
      const json = await rep(main, name);
      const file = await main.get(`/reports/${name}?format=csv`).expect(200);
      const parsed = parseCsv(file.text);
      expect(parsed[0]).toEqual(json.table.columns.map((c: any) => c.label));
      expect(parsed.length - 1).toBe(json.table.rows.length);
    }
    // the money CSV carries the same figures as the screen
    const money = parseCsv((await main.get(`/reports/money${range(plus(T, -9), T)}&format=csv`).expect(200)).text);
    expect(money[1]).toEqual(['Orbit Toys', '2', '613.6', '454', '10', '244', '94.4']);
  });

  /* ================= documents shared with a client ================= */

  const FORBIDDEN_KEYS = /cost|margin|price|rate|note|printer|location|capacity|fail|idle|waste|internal|supplier/i;
  const FORBIDDEN_WORDS = /\b(cost|costs|margin|margins|price list|price history|capacity|idle|failure|failures|failed|printer|printers|internal)\b/i;
  /** Every key, at any depth. */
  const keysOf = (v: unknown, out: string[] = []): string[] => {
    if (Array.isArray(v)) v.forEach((x) => keysOf(x, out));
    else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) { out.push(k); keysOf(x, out); }
    return out;
  };
  /** What a reader sees: the page without its stylesheet and tags. */
  const visible = (html: string) => html.replace(/<style[\s\S]*?<\/style>/g, ' ').replace(/<[^>]+>/g, ' ');
  function assertNoLeak(json: unknown, html: string) {
    expect(keysOf(json).filter((k) => FORBIDDEN_KEYS.test(k))).toEqual([]);
    const text = `${JSON.stringify(json)}\n${visible(html)}`;
    // this farm's internal facts, by name
    for (const secret of ['Rival', 'Dev Rao', 'ZZ-K1', 'Nagpur', 'Main', 'SECRET-CLIENT-NOTE', 'INTERNAL-ORDER-NOTE', 'LINE-NOTE-INTERNAL', 'Warped', 'Spool Mart', 'PolyMax', 'Amazon', 'AWB-']) {
      expect(text).not.toContain(secret);
    }
    expect(text).not.toMatch(FORBIDDEN_WORDS);
  }

  it('order status per item: no prices, no internal data, wa.me link for an opted-in contact', async () => {
    const view = (await main.get(`/reports/share/orders/${m.o2.id}`).expect(200)).body;
    expect(view).toMatchObject({
      document: 'order', title: 'Order status #3', client: 'Orbit Toys', ref: '#3', orderDate: plus(T, -7), dueDate: plus(T, -3), status: 'Delivered',
      items: [{ item: 'Desk Dragon', variant: 'Black', ordered: 10, ready: 0, sent: 10, delivered: 10, status: 'Delivered' }],
      totals: { ordered: 10, ready: 0, sent: 10, delivered: 10 },
    });
    // the text is the Orders screen's own "Share status" text
    const own = (await main.get(`/orders/${m.o2.id}/share`).expect(200)).body;
    expect(view.share.text).toBe(own.text);
    expect(view.share).toMatchObject({ contactName: 'Priya Shah', whatsappOptIn: true });
    expect(view.share.waLink).toBe(`https://wa.me/919876543210?text=${encodeURIComponent(own.text)}`);

    const part = (await main.get(`/reports/share/orders/${m.o3.id}`).expect(200)).body;
    expect(part).toMatchObject({ status: 'Part sent', items: [{ item: 'Ring Stand', ordered: 20, ready: 0, sent: 8, delivered: 0, status: 'Printing' }] });
    const po = (await main.get(`/reports/share/orders/${m.o1.id}`).expect(200)).body;
    expect(po.poNumber).toBe('PO-771');

    const page = await main.get(`/reports/share/orders/${m.o1.id}/print`).expect(200);
    expect(page.headers['content-type']).toMatch(/^text\/html; charset=utf-8/);
    expect(page.headers['cache-control']).toBe('no-store');
    expect(page.text).toContain('<!doctype html>');
    expect(page.text).toContain('size: A4');
    expect(page.text).toContain("default-src 'none'");
    expect(page.text).not.toContain('<script');
    expect(visible(page.text)).toContain('Printhaus 3D LLP');
    expect(visible(page.text)).toContain('PO-771');
    expect(visible(page.text)).toContain('Ring Stand');
    assertNoLeak(po, page.text);
    assertNoLeak(view, (await main.get(`/reports/share/orders/${m.o2.id}/print`).expect(200)).text);

    // a client whose contact has not opted in to WhatsApp: text, but no link
    const rival = (await main.get(`/reports/share/orders/${m.o4.id}`).expect(200)).body;
    expect(rival.share).toMatchObject({ contactName: 'Dev Rao', whatsappOptIn: false, waLink: null });
    expect(rival.share.text).toContain('Ring Stand');
  });

  it('client item status across orders reuses the Orders view', async () => {
    const view = (await main.get(`/reports/share/clients/${m.orbit.id}/items?scope=all`).expect(200)).body;
    const own = (await main.get(`/clients/${m.orbit.id}/items-status?scope=all`).expect(200)).body;
    // Desk Dragon: O2 10 + O5 4; Ring Stand: O1 30 + O3 20 (extras are on no order)
    expect(view).toMatchObject({
      document: 'items', client: 'Orbit Toys', scope: 'all',
      items: [
        { item: 'Desk Dragon', variant: 'Black', ordered: 14, ready: 0, sent: 14, delivered: 14, status: 'Delivered', orders: ['#1', '#3'] },
        { item: 'Ring Stand', variant: '', ordered: 50, ready: 0, sent: 38, delivered: 30, status: 'Printing', orders: ['#2', '#4'] },
      ],
    });
    expect(view.share.text).toBe(own.share.text);
    expect(view.items.map((i: any) => [i.ordered, i.ready, i.sent, i.delivered])).toEqual(own.items.map((i: any) => [i.ordered, i.ready, i.sent, i.delivered]));
    expect(view.share.waLink).toContain('https://wa.me/919876543210?text=');

    const open = (await main.get(`/reports/share/clients/${m.orbit.id}/items`).expect(200)).body;
    expect(open).toMatchObject({ scope: 'open', items: [{ item: 'Ring Stand', ordered: 20, sent: 8, orders: ['#4'] }] });
    const page = (await main.get(`/reports/share/clients/${m.orbit.id}/items/print?scope=all`).expect(200)).text;
    expect(visible(page)).toContain('Desk Dragon');
    expect(visible(page)).toContain('All orders');
    assertNoLeak(view, page);
  });

  it('monthly summary: orders placed, pieces delivered, bills raised and paid in the month', async () => {
    const month = T.slice(0, 7);
    const inMonth = (day: string) => day.startsWith(month);
    // the fixture, as a client would list it
    const orders = [
      { ref: '#1', day: plus(T, -20), due: plus(T, -15), pieces: 4, status: 'Delivered' },
      { ref: '#2', day: plus(T, -8), due: plus(T, -4), pieces: 30, status: 'Delivered' },
      { ref: '#3', day: plus(T, -7), due: plus(T, -3), pieces: 10, status: 'Delivered' },
      { ref: '#4', day: plus(T, -2), due: plus(T, 5), pieces: 20, status: 'Part sent' },
    ].filter((o) => inMonth(o.day));
    const deliveries = [
      { day: plus(T, -10), item: 'Desk Dragon', variant: 'Black', pieces: 4 },
      { day: plus(T, -5), item: 'Ring Stand', variant: '', pieces: 30 },
      { day: plus(T, -2), item: 'Desk Dragon', variant: 'Black', pieces: 10 },
      { day: plus(T, -2), item: 'Ring Stand', variant: '', pieces: 2 },
    ].filter((d) => inMonth(d.day));
    const bills = [
      { day: plus(T, -40), total: 94.4, status: 'Unpaid' },
      { day: plus(T, -5), total: 354, status: 'Paid' },
      { day: T, total: 259.6, status: 'Part paid' },
    ].filter((b) => inMonth(b.day));
    const pays = [{ day: plus(T, -1), amount: 354, mode: 'UPI' }, { day: T, amount: 100, mode: 'Bank transfer' }].filter((p) => inMonth(p.day));
    const delivered = (item: string) => deliveries.filter((d) => d.item === item).reduce((s, d) => s + d.pieces, 0);

    const view = (await main.get(`/reports/share/clients/${m.orbit.id}/monthly?month=${month}`).expect(200)).body;
    expect(view).toMatchObject({
      document: 'monthly', client: 'Orbit Toys', month, monthLabel: `${MONTHS[Number(month.slice(5)) - 1]} ${month.slice(0, 4)}`, from: `${month}-01`,
      ordersPlaced: orders.length,
      piecesOrdered: orders.reduce((s, o) => s + o.pieces, 0),
      piecesDelivered: deliveries.reduce((s, d) => s + d.pieces, 0),
      billed: r2(bills.reduce((s, b) => s + b.total, 0)),
      paid: pays.reduce((s, p) => s + p.amount, 0),
    });
    expect(view.orders).toEqual(orders.map((o) => ({ ref: o.ref, orderDate: o.day, dueDate: o.due, pieces: o.pieces, status: o.status })));
    expect(view.delivered).toEqual(
      [{ item: 'Desk Dragon', variant: 'Black' }, { item: 'Ring Stand', variant: '' }]
        .map((i) => ({ ...i, pieces: delivered(i.item) }))
        .filter((i) => i.pieces > 0),
    );
    expect(view.bills.map((b: any) => [b.date, b.total, b.status])).toEqual(bills.map((b) => [b.day, b.total, b.status]));
    expect(view.payments).toEqual(pays.map((p) => ({ date: p.day, mode: p.mode, amount: p.amount })));
    // today's facts are always in this month
    expect(view.bills.at(-1)).toMatchObject({ number: m.b2.number, total: 259.6, status: 'Part paid' });
    expect(view.share.text).toContain(`Orders placed: ${orders.length}`);
    expect(view.share.text).toContain('Hi Priya');
    expect(view.share.waLink).toContain('https://wa.me/919876543210?text=');
    // this month is the default
    expect((await main.get(`/reports/share/clients/${m.orbit.id}/monthly`).expect(200)).body.month).toBe(month);

    const page = (await main.get(`/reports/share/clients/${m.orbit.id}/monthly/print?month=${month}`).expect(200)).text;
    expect(visible(page)).toContain('Monthly summary');
    expect(visible(page)).toContain('₹259.60');
    assertNoLeak(view, page);

    // a month with nothing in it
    const quiet = (await main.get(`/reports/share/clients/${m.orbit.id}/monthly?month=2020-01`).expect(200)).body;
    expect(quiet).toMatchObject({ ordersPlaced: 0, piecesOrdered: 0, piecesDelivered: 0, orders: [], delivered: [], bills: [], payments: [], billed: 0, paid: 0 });
  });

  it('the share picker lists clients, their orders and the documents on offer', async () => {
    const options = (await main.get('/reports/share').expect(200)).body;
    expect(options.clients.map((c: any) => c.name)).toEqual(['Orbit Toys', 'Rival Corp']);
    expect(options.documents).toEqual({ order: true, items: true, monthly: true, statement: true, bills: true });
    expect(options.thisMonth).toBe(T.slice(0, 7));
    const orbit = (await main.get(`/reports/share/clients/${m.orbit.id}`).expect(200)).body;
    expect(orbit).toMatchObject({ client: { id: m.orbit.id, name: 'Orbit Toys' }, contactName: 'Priya Shah', whatsappOptIn: true });
    expect(orbit.orders.map((o: any) => o.ref)).toEqual(['#4', '#3', '#2', '#1']);
    expect(orbit.months[0]).toBe(T.slice(0, 7));
    expect(keysOf(orbit).filter((k) => FORBIDDEN_KEYS.test(k))).toEqual([]);
    expect((await main.get(`/reports/share/clients/${m.rival.id}`).expect(200)).body).toMatchObject({ contactName: 'Dev Rao', whatsappOptIn: false });
    await main.get('/reports/share/clients/not-an-id').expect(404);
    await main.get(`/reports/share/orders/${new Types.ObjectId()}`).expect(404);
    await main.get('/reports/share/orders/not-an-id/print').expect(404);
  });

  it('print views escape names that carry HTML', async () => {
    const farm = await t.newFarm('<b>Farm</b>');
    const client = await mkClient(farm, '<script>alert(1)</script> & Sons');
    const item = await mkItem(farm, '"><img src=x onerror=alert(1)>', { variants: ['<i>Red</i>'] });
    const order = await mkOrder(farm, client.id, [{ itemId: item.id, variant: '<i>Red</i>', qty: 3 }], { ref: '<u>REF</u>', poNumber: '<svg onload=1>' });
    await harvest(farm, order.lines[0].id, { good: 3 });
    await mkParcel(farm, { clientId: client.id, lines: [{ orderLineId: order.lines[0].id, qty: 3 }] });
    const pages = [
      (await farm.get(`/reports/share/orders/${order.id}/print`).expect(200)).text,
      (await farm.get(`/reports/share/clients/${client.id}/items/print?scope=all`).expect(200)).text,
      (await farm.get(`/reports/share/clients/${client.id}/monthly/print`).expect(200)).text,
    ];
    for (const html of pages) {
      expect(html).not.toMatch(/<script|<img|<svg|<i>|<u>|<b>Farm/);
      expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt; &amp; Sons');
      expect(html).toContain('&quot;&gt;&lt;img src=x onerror=alert(1)&gt;');
      expect(html).toContain('&lt;b&gt;Farm&lt;/b&gt;');
    }
    expect(pages[0]).toContain('&lt;u&gt;REF&lt;/u&gt;');
    expect(pages[0]).toContain('&lt;svg onload=1&gt;');
    // the JSON is data, not markup: it carries the name as typed
    expect((await farm.get(`/reports/share/orders/${order.id}`).expect(200)).body.client).toBe('<script>alert(1)</script> & Sons');
  });

  /* ================= roles, module gate, switched-off modules, isolation ================= */

  it('role matrix: owner, manager and accountant export and share; operator views; packer has no access', async () => {
    const [manager, accountant, operator, packer] = await Promise.all((['manager', 'accountant', 'operator', 'packer'] as const).map((role) => main.member(role)));
    for (const who of [manager, accountant]) {
      expect((await who.get('/reports').expect(200)).body).toMatchObject({ canExport: true, canShare: true });
      await who.get('/reports/money').expect(200);
      await who.get('/reports/money?format=csv').expect(200);
      await who.get('/reports/share').expect(200);
      await who.get(`/reports/share/clients/${m.orbit.id}`).expect(200);
      await who.get(`/reports/share/orders/${m.o1.id}`).expect(200);
      await who.get(`/reports/share/orders/${m.o1.id}/print`).expect(200);
      await who.get(`/reports/share/clients/${m.orbit.id}/items/print`).expect(200);
      await who.get(`/reports/share/clients/${m.orbit.id}/monthly`).expect(200);
    }
    // a manager may share, but only views Billing: the statement link is offered to roles that can open Billing
    expect((await manager.get('/reports/share').expect(200)).body.documents.statement).toBe(true);

    expect((await operator.get('/reports').expect(200)).body).toMatchObject({ canExport: false, canShare: false });
    for (const name of ['digest', 'production', 'orders', 'online', 'clients', 'money', 'filament', 'delivery', 'plan-accuracy']) {
      expect((await operator.get(`/reports/${name}`).expect(200)).body.available).toBe(true);
      await operator.get(`/reports/${name}?format=csv`).expect(403);
    }
    await operator.get('/reports/share').expect(403);
    await operator.get(`/reports/share/clients/${m.orbit.id}`).expect(403);
    await operator.get(`/reports/share/orders/${m.o1.id}`).expect(403);
    await operator.get(`/reports/share/orders/${m.o1.id}/print`).expect(403);
    await operator.get(`/reports/share/clients/${m.orbit.id}/items`).expect(403);
    await operator.get(`/reports/share/clients/${m.orbit.id}/monthly/print`).expect(403);

    await packer.get('/reports').expect(403);
    await packer.get('/reports/orders').expect(403);
    await packer.get('/reports/orders?format=csv').expect(403);
    await packer.get('/reports/share').expect(403);
    await packer.get(`/reports/share/orders/${m.o1.id}/print`).expect(403);

    await t.http().get('/api/reports/orders').expect(401);
    await t.http().get(`/api/reports/share/orders/${m.o1.id}/print`).expect(401);
    const admin = await t.superAdmin();
    await admin.get('/reports/orders').expect(403);
  });

  it('module gate: every route answers 403 when Reports is switched off', async () => {
    const farm = await t.newFarm('Gate');
    const client = await mkClient(farm, 'Orbit Toys');
    const restore = await setModules(farm, (all) => all.filter((k) => k !== 'reports'));
    await farm.get('/reports').expect(403);
    await farm.get('/reports/orders').expect(403);
    await farm.get('/reports/digest?format=csv').expect(403);
    await farm.get('/reports/share').expect(403);
    await farm.get(`/reports/share/clients/${client.id}`).expect(403);
    await farm.get(`/reports/share/clients/${client.id}/monthly/print`).expect(403);
    await restore();
    await farm.get('/reports/orders').expect(200);
  });

  it('a section whose module is switched off is omitted, never faked', async () => {
    const farm = await t.newFarm('Lean');
    await farm.patch('/settings/business', BUSINESS).expect(200);
    const client = await mkClient(farm, 'Orbit Toys');
    const ring = await mkItem(farm, 'Ring Stand');
    await price(farm, client.id, ring.id, 10);
    const order = await mkOrder(farm, client.id, [{ itemId: ring.id, qty: 10 }]);
    await harvest(farm, order.lines[0].id, { good: 10 });
    await mkParcel(farm, { clientId: client.id, lines: [{ orderLineId: order.lines[0].id, qty: 10 }] });
    expect((await rep(farm, 'money', range(T, T))).kpis).toMatchObject({ bills: 1, billed: 118 });

    const restore = await setModules(farm, () => ['orders', 'delivery', 'reports']);
    const index = (await farm.get('/reports').expect(200)).body;
    expect(Object.fromEntries(index.reports.map((r: any) => [r.key, r.module]))).toEqual({
      digest: null, production: 'printing', orders: null, online: 'online_orders', clients: null, money: 'billing', filament: 'filament', delivery: null, 'plan-accuracy': 'plan',
    });
    for (const [name, module] of [['money', 'billing'], ['production', 'printing'], ['online', 'online_orders'], ['filament', 'filament'], ['plan-accuracy', 'plan']]) {
      const r = await rep(farm, name);
      expect(r).toMatchObject({ report: name, available: false, module });
      expect(r.reason).toMatch(/not on your plan/);
      expect(r.kpis).toBeUndefined();
      expect(r.table).toBeUndefined();
      await farm.get(`/reports/${name}?format=csv`).expect(403);
    }
    // reports that still have a home keep working, without the switched-off parts
    const clients = await rep(farm, 'clients', range(T, T));
    expect(clients.kpis).toMatchObject({ billing: false, owed: null, overdue: null, avgDaysToPay: null, pieces: 10 });
    expect(clients.table.columns.map((c: any) => c.key)).toEqual(['client', 'orders', 'pieces', 'avgOrderPieces', 'avgDaysBetweenOrders']);
    expect(clients.table.rows).toEqual([{ client: 'Orbit Toys', orders: 1, pieces: 10, avgOrderPieces: 10, avgDaysBetweenOrders: null, billed: null, avgDaysToPay: null, owed: null, overdue: null }]);
    const digest = await rep(farm, 'digest', `?week=${T}`);
    expect(digest.kpis.plan).toEqual({ available: false, module: 'plan', reason: expect.stringMatching(/Weekly plan is not on your plan/) });
    expect(digest.kpis.billing).toMatchObject({ available: false, module: 'billing' });
    expect(digest.kpis.filament).toMatchObject({ available: false, module: 'filament' });
    expect(digest.kpis.orders).toMatchObject({ available: true });
    expect(digest.table.rows.map((x: any) => x.section)).toEqual(['Orders on time', 'Orders on time', 'Orders on time']);
    // shared documents: the money part of the monthly summary is left out, and Billing's documents are not offered
    const monthly = (await farm.get(`/reports/share/clients/${client.id}/monthly`).expect(200)).body;
    expect(monthly).toMatchObject({ ordersPlaced: 1, piecesDelivered: 10, bills: null, payments: null, billed: 0, paid: 0 });
    expect(monthly.share.text).not.toMatch(/Bills raised|₹/);
    expect((await farm.get(`/reports/share/clients/${client.id}/monthly/print`).expect(200)).text).not.toMatch(/Bills raised|₹/);
    expect((await farm.get('/reports/share').expect(200)).body.documents).toEqual({ order: true, items: true, monthly: true, statement: false, bills: false });

    // without Orders the order documents are refused, and the order-based reports are omitted
    const admin = await t.superAdmin();
    await admin.patch(`/admin/tenants/${farm.tenantId}`, { modules: ['reports', 'billing'] }).expect(200);
    expect(await rep(farm, 'orders')).toMatchObject({ available: false, module: 'orders' });
    expect(await rep(farm, 'clients')).toMatchObject({ available: false, module: 'orders' });
    expect(await rep(farm, 'delivery')).toMatchObject({ available: false, module: 'delivery' });
    expect((await rep(farm, 'money', range(T, T))).kpis).toMatchObject({ bills: 1, billed: 118 });
    await farm.get(`/reports/share/orders/${order.id}`).expect(403);
    await farm.get(`/reports/share/clients/${client.id}/items`).expect(403);
    await farm.get(`/reports/share/clients/${client.id}/monthly`).expect(403);
    expect((await farm.get('/reports/share').expect(200)).body.documents).toMatchObject({ order: false, items: false, monthly: false, statement: true });
    await restore();
  });

  it("tenant isolation: another farm's records never change this farm's numbers, and its documents are 404", async () => {
    const names = ['orders', 'clients', 'money', 'delivery', 'filament', 'online', 'production', 'plan-accuracy'];
    const q = range(plus(T, -20), T);
    const before: Record<string, any> = {};
    for (const n of names) before[n] = await rep(main, n, q);
    const digestBefore = await rep(main, 'digest', `?week=${T}`);

    // a second farm with the same kind of records, some of them today
    const other = await t.newFarm('Other farm');
    await other.patch('/settings/business', BUSINESS).expect(200);
    const client = await mkClient(other, 'Zeta Stores');
    const ring = await mkItem(other, 'Ring Stand');
    await price(other, client.id, ring.id, 99);
    const order = await mkOrder(other, client.id, [{ itemId: ring.id, qty: 500 }], { orderDate: plus(T, -3), dueDate: plus(T, -1) });
    await harvest(other, order.lines[0].id, { good: 400, bad: 50, badReason: 'Warped' });
    await mkParcel(other, { clientId: client.id, lines: [{ orderLineId: order.lines[0].id, qty: 400 }, { itemId: ring.id, qty: 9, extra: true }] });
    const bills = (await other.get('/bills').expect(200)).body as any[];
    await other.post('/payments', { clientId: client.id, amount: 1000, mode: 'cash', allocations: [{ billId: bills[0].id }] }).expect(201);
    const line = (await other.post('/filament/lines', { material: 'PLA', brand: 'PolyMax', colour: 'Black' }).expect(201)).body;
    await other.post(`/filament/lines/${line.id}/usage`, { kg: 77, type: 'waste' }).expect(201);
    const channel = (await other.post('/shop/channels', { kind: 'amazon', accountName: 'Amazon IN' }).expect(201)).body;
    const listing = (await other.post('/shop/listings', { channelId: channel.id, sku: 'RING-1', itemId: ring.id, price: 5000 }).expect(201)).body;
    await other.post('/shop/orders', { channelId: channel.id, externalId: 'Z-1', dispatchBy: plus(T, 1), lines: [{ listingId: listing.id, qty: 4 }] }).expect(201);
    const printer = (await other.post('/printers', { name: 'Other-1', brand: 'Bambu Lab', model: 'P1S' }).expect(201)).body.id;
    await other.post(`/printers/${printer}/state`, { state: 'printing', jobName: 'x.gcode' }).expect(201);
    await printing.tick(new Date(Date.now() - 90 * MIN), other.tenantId);
    await other.post(`/printers/${printer}/state`, { state: 'failed' }).expect(201);
    await printing.tick(new Date(Date.now() - 30 * MIN), other.tenantId);

    // the first farm's reports are exactly what they were
    for (const n of names) expect(await rep(main, n, q)).toEqual(before[n]);
    expect(await rep(main, 'digest', `?week=${T}`)).toEqual(digestBefore);

    // and the second farm sees only its own
    const mine = await rep(other, 'orders', q);
    expect(mine.kpis).toMatchObject({ placed: 1, piecesOrdered: 500, due: 1, late: 1, extrasPieces: 9 });
    expect(mine.table.rows.map((x: any) => x.client)).toEqual(['Zeta Stores']);
    expect((await rep(other, 'money', q)).table.rows.map((x: any) => x.client)).toEqual(['Zeta Stores']);
    expect((await rep(other, 'filament', q)).kpis).toMatchObject({ usedKg: 0, wasteKg: 77, wastePct: 100 });
    expect((await rep(other, 'online', q)).kpis).toMatchObject({ orders: 1, revenue: 20000 });
    expect((await rep(other, 'production', q)).kpis).toMatchObject({ printers: 1, jobs: 1, failed: 1 });
    expect((await other.get('/reports/share').expect(200)).body.clients.map((c: any) => c.name)).toEqual(['Zeta Stores']);

    // one farm cannot open another farm's client or order documents
    for (const path of [
      `/reports/share/clients/${m.orbit.id}`,
      `/reports/share/clients/${m.orbit.id}/items`,
      `/reports/share/clients/${m.orbit.id}/items/print`,
      `/reports/share/clients/${m.orbit.id}/monthly`,
      `/reports/share/clients/${m.orbit.id}/monthly/print`,
      `/reports/share/orders/${m.o1.id}`,
      `/reports/share/orders/${m.o1.id}/print`,
    ]) {
      await other.get(path).expect(404);
    }
    await main.get(`/reports/share/orders/${order.id}`).expect(404);
    await main.get(`/reports/share/clients/${client.id}/monthly`).expect(404);
    // and nobody can ask for another farm by id in the query
    expect(await rep(main, 'orders', `${q}&tenantId=${other.tenantId}`)).toEqual(before.orders);
  });
});
