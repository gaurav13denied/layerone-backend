import { getModelToken } from '@nestjs/mongoose';
import type { Model } from 'mongoose';
import { Types } from 'mongoose';
import { BillingService } from '../src/billing/billing.service.js';
import { BillingSummaryService } from '../src/billing/billing.summary.js';
import { bootApp } from './helpers.js';

type Harness = Awaited<ReturnType<typeof bootApp>>;
type Farm = Awaited<ReturnType<Harness['newFarm']>>;
type Caller = Pick<Farm, 'get' | 'post' | 'patch' | 'del' | 'put'>;
/* eslint-disable @typescript-eslint/no-explicit-any */

const plus = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 864e5).toISOString().slice(0, 10);
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const short = (day: string) => `${Number(day.slice(8))} ${MONTHS[Number(day.slice(5, 7)) - 1]}`;
/** "26-27" for a day, worked out here independently of the app. */
function fyLabel(day: string) {
  const y = Number(day.slice(0, 4));
  const start = Number(day.slice(5, 7)) >= 4 ? y : y - 1;
  const two = (n: number) => String(n % 100).padStart(2, '0');
  return `${two(start)}-${two(start + 1)}`;
}

/** Sprint 6: price list, one bill per delivered parcel, GST, payments, statements. */
describe('billing', () => {
  let t: Harness;
  let today: string;
  let fy: string;
  const model = (name: string) => t.app.get<Model<any>>(getModelToken(name), { strict: false });
  const no = (seq: number, prefix = 'INV') => `${prefix}/${fy}/${String(seq).padStart(4, '0')}`;

  beforeAll(async () => {
    t = await bootApp();
    const probe = await t.newFarm('Probe');
    today = (await probe.get('/orders/meta').expect(200)).body.today;
    fy = fyLabel(today);
  }, 120_000);
  afterAll(async () => { await t.close(); });

  /** A farm in Maharashtra with full business details, a client with a billing contact and two items. */
  async function setup(name: string, opts: { farmState?: string; clientState?: string; type?: 'small' | 'bulk'; terms?: number } = {}) {
    const farm = await t.newFarm(name);
    await farm.patch('/settings/business', {
      legalName: 'Printhaus 3D LLP', address: '12 Maker Lane\nPune 411001', gstin: '27ABCDE1234F1Z5',
      state: opts.farmState ?? 'Maharashtra', bankDetails: 'HDFC Bank · A/c 50100123456789 · IFSC HDFC0001234', upi: 'printhaus@okhdfc', hsnDefault: '3926',
    }).expect(200);
    const client = (await farm.post('/clients', {
      name: 'Orbit Toys', legalName: 'Orbit Toys Pvt Ltd', gstin: '27AAACO1234A1Z9', state: opts.clientState ?? 'Maharashtra',
      billingAddress: '4 MG Road\nPune 411002', defaultOrderType: opts.type ?? 'bulk', paymentTermsDays: opts.terms ?? 15,
    }).expect(201)).body;
    await farm.post(`/clients/${client.id}/contacts`, { name: 'Priya Shah', phone: '98765 43210', whatsappOptIn: true, receivesBills: true }).expect(201);
    const ring = (await farm.post('/items', { name: 'Ring Stand', hsn: '39269099' }).expect(201)).body;
    const dragon = (await farm.post('/items', { name: 'Desk Dragon', variants: ['Black', 'White'] }).expect(201)).body;
    return { farm, client, ring, dragon };
  }

  /** Order -> printed -> one local parcel per entry of `parcels` (delivered when logged). */
  async function ship(farm: Farm, clientId: string, lines: { itemId: string; variant?: string; qty: number }[], parcels?: number[][], body: object = {}) {
    const order = (await farm.post('/orders', { clientId, lines, ...body }).expect(201)).body;
    for (const [i, l] of order.lines.entries()) await farm.post(`/order-lines/${l.id}/harvests`, { good: lines[i].qty }).expect(201);
    const out: any[] = [];
    for (const qtys of parcels ?? [lines.map((l) => l.qty)]) {
      const pl = qtys.map((qty, i) => ({ orderLineId: order.lines[i].id, qty })).filter((l) => l.qty > 0);
      out.push((await farm.post('/parcels', { clientId, lines: pl }).expect(201)).body);
    }
    return { order, parcels: out };
  }
  const price = (who: Caller, clientId: string, itemId: string, body: object) => who.put('/prices', { clientId, itemId, ...body });
  const bills = async (who: Caller, query = '') => (await who.get(`/bills${query}`).expect(200)).body as any[];
  const bill = async (who: Caller, id: string) => (await who.get(`/bills/${id}`).expect(200)).body;
  const getOrder = async (farm: Farm, id: string) => (await farm.get(`/orders/${id}`).expect(200)).body;

  it('makes one bill per delivered parcel: quantities from the parcel, rates by order type, CGST + SGST', async () => {
    const { farm, client, ring, dragon } = await setup('Same state');
    await price(farm, client.id, ring.id, { small: 15, bulk: 12.5 }).expect(200);
    await price(farm, client.id, dragon.id, { small: 25, bulk: 19.99 }).expect(200);
    const { order, parcels } = await ship(farm, client.id, [{ itemId: ring.id, qty: 30 }, { itemId: dragon.id, variant: 'Black', qty: 7 }]);
    expect(order.type).toBe('bulk');
    expect(parcels[0].deliveryStatus).toBe('delivered');
    expect(parcels[0].billId).toBeNull(); // orders code does not know about billing

    // the list makes the missing bill
    const list = await bills(farm);
    expect(list).toHaveLength(1);
    // 30 × 12.50 = 375.00, 7 × 19.99 = 139.93, subtotal 514.93; 9% = 46.3437 -> 46.34 twice; total 607.61
    expect(list[0]).toMatchObject({
      number: no(1), client: 'Orbit Toys', date: today, dueOn: plus(today, 15), status: 'ready', holdReasons: [],
      subtotal: 514.93, extraAmount: 0, gstRate: 18, taxMode: 'intra', cgst: 46.34, sgst: 46.34, igst: 0, total: 607.61,
      amountReceived: 0, balance: 607.61, paidStatus: 'unpaid', overdue: false, paidOn: null, sentAt: null,
      priceMissing: 0, pieces: 37, orderRefs: ['#1'], parcelId: parcels[0].id,
    });
    expect(list[0].lines).toMatchObject([
      { item: 'Ring Stand', variant: '', hsn: '39269099', qty: 30, type: 'bulk', rate: 12.5, amount: 375, priceMissing: false, orderRef: '#1' },
      { item: 'Desk Dragon', variant: 'Black', hsn: '3926', qty: 7, type: 'bulk', rate: 19.99, amount: 139.93 }, // HSN falls back to the farm default
    ]);

    // idempotent: reading again, or asking for the bill again, never makes a second one
    expect(await bills(farm)).toHaveLength(1);
    const again = (await farm.post(`/bills/for-parcel/${parcels[0].id}`).expect(201)).body;
    expect(again.id).toBe(list[0].id);
    expect(await model('Bill').countDocuments({ tenantId: new Types.ObjectId(farm.tenantId) })).toBe(1);
    // the parcel carries its bill, and the order's Billed marker is real
    expect((await farm.get(`/parcels/${parcels[0].id}`).expect(200)).body.billId).toBe(list[0].id);
    expect(await getOrder(farm, order.id)).toMatchObject({ delivered: 37, billed: 37, paid: 0 });

    // packaging / shipping charge is part of the taxable value: 564.93; 9% = 50.8437 -> 50.84; total 666.61
    await farm.patch(`/bills/${list[0].id}`, { extraLabel: '', extraAmount: 50 }).expect(400);
    await farm.patch(`/bills/${list[0].id}`, { extraLabel: 'Packing', extraAmount: -1 }).expect(400);
    const withExtra = (await farm.patch(`/bills/${list[0].id}`, { extraLabel: 'Packaging and shipping', extraAmount: 50 }).expect(200)).body;
    expect(withExtra).toMatchObject({ subtotal: 514.93, extraLabel: 'Packaging and shipping', extraAmount: 50, cgst: 50.84, sgst: 50.84, total: 666.61 });
    expect(withExtra.clientDetails).toMatchObject({ legalName: 'Orbit Toys Pvt Ltd', gstin: '27AAACO1234A1Z9', state: 'Maharashtra' });
    expect(withExtra.parcel).toMatchObject({ shippedOn: today, deliveredOn: today, courier: 'local', awb: '' });
    // and it can be taken off again
    expect((await farm.patch(`/bills/${list[0].id}`, { extraLabel: '', extraAmount: 0 }).expect(200)).body).toMatchObject({ extraLabel: '', total: 607.61 });
  });

  it('uses IGST for another state, the Small price for small orders, and a variant price over the all-colours one', async () => {
    const { farm, client, dragon, ring } = await setup('Other state', { clientState: 'Gujarat', type: 'bulk', terms: 30 });
    await price(farm, client.id, dragon.id, { small: 25, bulk: 19.99 }).expect(200);
    await price(farm, client.id, dragon.id, { variant: 'white', small: 33.33 }).expect(200); // White only; no bulk price on this row
    await price(farm, client.id, ring.id, { bulk: 12.5 }).expect(200);
    // a small order although the client usually orders bulk
    await ship(farm, client.id, [{ itemId: dragon.id, variant: 'White', qty: 10 }, { itemId: dragon.id, variant: 'Black', qty: 2 }], undefined, { type: 'small' });
    const [b] = await bills(farm);
    // 10 × 33.33 = 333.30, 2 × 25 = 50.00, subtotal 383.30; IGST 18% = 68.994 -> 68.99; total 452.29
    expect(b).toMatchObject({ status: 'ready', taxMode: 'inter', subtotal: 383.3, cgst: 0, sgst: 0, igst: 68.99, total: 452.29, dueOn: plus(today, 30) });
    expect(b.lines.map((l: any) => [l.variant, l.type, l.rate, l.amount])).toEqual([['White', 'small', 33.33, 333.3], ['Black', 'small', 25, 50]]);

    // a bulk order of White falls back to the all-colours bulk price (the White row has none)
    await ship(farm, client.id, [{ itemId: dragon.id, variant: 'White', qty: 3 }]);
    const second = (await bills(farm))[0];
    expect(second.number).toBe(no(2));
    expect(second.lines[0]).toMatchObject({ type: 'bulk', rate: 19.99, amount: 59.97 });

    // an extra line with no order uses the client's usual order type (bulk)
    const extra = (await farm.post('/parcels', { clientId: client.id, lines: [{ itemId: ring.id, qty: 4, extra: true }] }).expect(201)).body;
    const third = (await farm.post(`/bills/for-parcel/${extra.id}`).expect(201)).body;
    expect(third.lines[0]).toMatchObject({ item: 'Ring Stand', type: 'bulk', rate: 12.5, amount: 50, orderRef: null });
    expect(third).toMatchObject({ number: no(3), subtotal: 50, igst: 9, total: 59, orderRefs: [] });
  });

  it('holds a bill in draft while a price is missing; the price is asked for once and saved to the price list', async () => {
    const { farm, client, ring, dragon } = await setup('Missing price');
    await price(farm, client.id, ring.id, { small: 15 }).expect(200); // no bulk price, and nothing for the dragon
    await ship(farm, client.id, [{ itemId: ring.id, qty: 10 }, { itemId: dragon.id, variant: 'Black', qty: 5 }]);
    const [draft] = await bills(farm);
    expect(draft).toMatchObject({ number: no(1), status: 'draft', priceMissing: 2, subtotal: 0, total: 0, holdReasons: ['Price missing for 2 items'] });
    expect(draft.lines.map((l: any) => [l.rate, l.priceMissing])).toEqual([[null, true], [null, true]]);
    expect((await farm.get('/billing/summary').expect(200)).body).toMatchObject({ priceMissingBills: 1, billsReadyToSend: 0, owed: 0, draftBills: 1 });
    // a draft cannot be sent, has no client message and takes no payment
    await farm.post(`/bills/${draft.id}/sent`).expect(400);
    expect((await bill(farm, draft.id)).message).toBeNull();
    expect((await farm.post('/payments/preview', { clientId: client.id, amount: 100 }).expect(201)).body).toMatchObject({ allocations: [], unallocated: 100, openBills: [] });

    await farm.post(`/bills/${draft.id}/missing-prices`, { prices: [] }).expect(400);
    await farm.post(`/bills/${draft.id}/missing-prices`, { prices: [{ lineId: draft.lines[0].id, rate: -1 }] }).expect(400);
    await farm.post(`/bills/${draft.id}/missing-prices`, { prices: [{ lineId: new Types.ObjectId().toString(), rate: 1 }] }).expect(404);
    // one of two: still a draft
    const half = (await farm.post(`/bills/${draft.id}/missing-prices`, { prices: [{ lineId: draft.lines[0].id, rate: 12 }] }).expect(201)).body;
    expect(half).toMatchObject({ status: 'draft', priceMissing: 1, holdReasons: ['Price missing for 1 item'] });
    await farm.post(`/bills/${draft.id}/missing-prices`, { prices: [{ lineId: draft.lines[0].id, rate: 13 }] }).expect(400); // already has a price
    // both: 10 × 12 + 5 × 20 = 220; 9% = 19.80 twice; total 259.60
    const ready = (await farm.post(`/bills/${draft.id}/missing-prices`, { prices: [{ lineId: draft.lines[1].id, rate: 20 }] }).expect(201)).body;
    expect(ready).toMatchObject({ status: 'ready', priceMissing: 0, subtotal: 220, cgst: 19.8, sgst: 19.8, total: 259.6, holdReasons: [] });
    await farm.post(`/bills/${draft.id}/missing-prices`, { prices: [{ lineId: draft.lines[1].id, rate: 20 }] }).expect(400); // no longer a draft

    // saved to the price list: the bulk price of the all-colours row, the small price untouched; history says where it came from
    const rows = (await farm.get('/prices').expect(200)).body;
    expect(rows.map((r: any) => [r.item, r.variant, r.small, r.bulk])).toEqual([['Desk Dragon', '', null, 20], ['Ring Stand', '', 15, 12]]);
    const hist = (await farm.get('/prices/history').expect(200)).body;
    expect(hist.filter((h: any) => h.source === 'bill').map((h: any) => [h.item, h.field, h.old, h.new])).toEqual(
      expect.arrayContaining([['Ring Stand', 'bulk', null, 12], ['Desk Dragon', 'bulk', null, 20]]),
    );
    // so the next parcel of the same items bills without asking
    await ship(farm, client.id, [{ itemId: dragon.id, variant: 'White', qty: 1 }]);
    expect((await bills(farm))[0]).toMatchObject({ number: no(2), status: 'ready', subtotal: 20 });
    expect((await farm.get('/billing/summary').expect(200)).body).toMatchObject({ priceMissingBills: 0, billsReadyToSend: 2 });
  });

  it('keeps a bill in draft, with the reason, until the farm and the client have a state', async () => {
    const farm = await t.newFarm('No state');
    const client = (await farm.post('/clients', { name: 'Kala Gifts' }).expect(201)).body;
    const ring = (await farm.post('/items', { name: 'Ring Stand' }).expect(201)).body;
    await price(farm, client.id, ring.id, { small: 100 }).expect(200);
    await ship(farm, client.id, [{ itemId: ring.id, qty: 2 }]);
    let [b] = await bills(farm);
    expect(b).toMatchObject({ status: 'draft', priceMissing: 0, subtotal: 200, taxMode: '', cgst: 0, sgst: 0, igst: 0, total: 200 });
    expect(b.holdReasons).toHaveLength(2);
    expect(b.holdReasons[0]).toMatch(/business state is not set/i);
    expect(b.holdReasons[1]).toMatch(/client has no state/i);
    await farm.post(`/bills/${b.id}/sent`).expect(400);

    await farm.patch('/settings/business', { state: 'Karnataka' }).expect(200);
    [b] = await bills(farm);
    expect(b.status).toBe('draft');
    expect(b.holdReasons).toHaveLength(1);
    await farm.patch(`/clients/${client.id}`, { state: 'karnataka ' }).expect(200);
    [b] = await bills(farm);
    expect(b).toMatchObject({ status: 'ready', taxMode: 'intra', cgst: 18, sgst: 18, total: 236, holdReasons: [] });
  });

  it('price corrections change unsent bills, never bills already sent', async () => {
    const { farm, client, ring } = await setup('Frozen');
    const row = (await price(farm, client.id, ring.id, { bulk: 10 }).expect(200)).body;
    const { parcels } = await ship(farm, client.id, [{ itemId: ring.id, qty: 30 }], [[10], [20]]);
    const [second, first] = await bills(farm);
    expect([first.number, first.total, second.number, second.total]).toEqual([no(1), 118, no(2), 236]);
    expect(first.parcelId).toBe(parcels[0].id);

    const sent = (await farm.post(`/bills/${first.id}/sent`).expect(201)).body;
    expect(sent.status).toBe('sent');
    expect(Date.parse(sent.sentAt)).toBeGreaterThan(Date.now() - 60_000);
    await farm.post(`/bills/${first.id}/sent`).expect(201); // tapping twice is harmless
    await farm.patch(`/bills/${first.id}`, { extraLabel: 'Packing', extraAmount: 10 }).expect(400);

    // the price is corrected, GST is changed and the client's terms change
    await farm.patch(`/prices/${row.id}`, { bulk: 12 }).expect(200);
    await farm.patch('/settings/business', { defaultGstRate: 12 }).expect(200);
    await farm.patch(`/clients/${client.id}`, { paymentTermsDays: 45 }).expect(200);
    const [after2, after1] = await bills(farm);
    expect(after1).toMatchObject({ status: 'sent', subtotal: 100, gstRate: 18, total: 118, dueOn: plus(today, 15) });
    expect(after1.lines[0]).toMatchObject({ rate: 10, amount: 100 });
    // 20 × 12 = 240; 6% = 14.40 twice; total 268.80
    expect(after2).toMatchObject({ status: 'ready', subtotal: 240, gstRate: 12, cgst: 14.4, sgst: 14.4, total: 268.8, dueOn: plus(today, 45) });
    expect(after2.lines[0]).toMatchObject({ rate: 12, amount: 240 });
    // renaming the item changes the unsent bill only
    await farm.patch(`/items/${ring.id}`, { name: 'Ring Stand v2' }).expect(200);
    const [renamed2, renamed1] = await bills(farm);
    expect([renamed1.lines[0].item, renamed2.lines[0].item]).toEqual(['Ring Stand', 'Ring Stand v2']);
  });

  it('numbers bills in order, never reuses a number, and keeps it when a bill is cancelled', async () => {
    const { farm, client, ring } = await setup('Numbering');
    await farm.patch('/settings/business', { billPrefix: 'ph' }).expect(200);
    await price(farm, client.id, ring.id, { bulk: 10 }).expect(200);
    const { parcels, order } = await ship(farm, client.id, [{ itemId: ring.id, qty: 6 }], [[1], [2], [3]]);
    const list = await bills(farm);
    expect(list.map((b) => b.number)).toEqual([no(3, 'PH'), no(2, 'PH'), no(1, 'PH')]);
    expect(await getOrder(farm, order.id)).toMatchObject({ billed: 6 });

    await farm.post(`/bills/${list[1].id}/cancel`, {}).expect(400); // a reason is needed
    const cancelled = (await farm.post(`/bills/${list[1].id}/cancel`, { reason: 'Wrong client GSTIN' }).expect(201)).body;
    expect(cancelled).toMatchObject({ number: no(2, 'PH'), status: 'cancelled', cancelReason: 'Wrong client GSTIN', balance: 0, canReplace: true, message: null });
    await farm.post(`/bills/${list[1].id}/cancel`, { reason: 'again' }).expect(400);
    await farm.post(`/bills/${list[1].id}/sent`).expect(400);
    // a cancelled bill no longer counts as billed, and reading the list does not quietly re-bill the parcel
    expect(await getOrder(farm, order.id)).toMatchObject({ billed: 4 });
    expect(await bills(farm)).toHaveLength(3);
    expect((await farm.get('/billing/summary').expect(200)).body).toMatchObject({ owed: 11.8 + 35.4, billsReadyToSend: 2 });
    expect(await bills(farm, '?status=cancelled')).toHaveLength(1);

    // "Make bill" replaces it with the next number; the cancelled one keeps 0002
    const replacement = (await farm.post(`/bills/for-parcel/${parcels[1].id}`).expect(201)).body;
    expect(replacement).toMatchObject({ number: no(4, 'PH'), status: 'ready', total: 23.6 });
    expect((await bill(farm, list[1].id))).toMatchObject({ number: no(2, 'PH'), status: 'cancelled', canReplace: false });
    expect((await bills(farm)).map((b) => b.number)).toEqual([4, 3, 2, 1].map((n) => no(n, 'PH')));
    expect(await getOrder(farm, order.id)).toMatchObject({ billed: 6 });

    // a parcel that is not delivered yet has no bill
    const loc = await model('Location').create({ tenantId: new Types.ObjectId(farm.tenantId), name: 'Nagpur unit', city: 'Nagpur', courier: 'shiprocket', autoDelivered: false, deliveryDays: 3 });
    const o2 = (await farm.post('/orders', { clientId: client.id, lines: [{ itemId: ring.id, qty: 2 }] }).expect(201)).body;
    await farm.post(`/order-lines/${o2.lines[0].id}/harvests`, { good: 2, locationId: String(loc._id) }).expect(201);
    const moving = (await farm.post('/parcels', { clientId: client.id, locationId: String(loc._id), awb: 'AWB-77', lines: [{ orderLineId: o2.lines[0].id, qty: 2 }] }).expect(201)).body;
    await farm.post(`/bills/for-parcel/${moving.id}`).expect(400);
    expect(await bills(farm)).toHaveLength(4);
    await farm.post(`/bills/for-parcel/${new Types.ObjectId().toString()}`).expect(404);
    await farm.post('/bills/for-parcel/nope').expect(404);
    // delivered by the courier: the bill is made, and the parcel can no longer be removed or put back in transit
    await farm.post(`/parcels/${moving.id}/status`, { status: 'delivered' }).expect(201);
    expect((await bills(farm))[0]).toMatchObject({ number: no(5, 'PH'), parcelId: moving.id });
    await farm.del(`/parcels/${moving.id}`).expect(400);
    await farm.post(`/parcels/${moving.id}/status`, { status: 'in_transit' }).expect(400);
    // a return the courier reports is still recorded; the bill stays in place for a person to cancel
    const back = (await farm.post(`/parcels/${moving.id}/status`, { status: 'returned' }).expect(201)).body;
    expect(back).toMatchObject({ deliveryStatus: 'returned', deliveredOn: null });
    expect((await bills(farm))[0]).toMatchObject({ number: no(5, 'PH'), parcelId: moving.id });
    expect((await bills(farm))[0].status).not.toBe('cancelled');
  });

  it('gives unique, gapless numbers and never two bills for a parcel under parallel requests', async () => {
    const { farm, client, ring } = await setup('Parallel');
    await price(farm, client.id, ring.id, { bulk: 10 }).expect(200);
    const N = 8;
    const { parcels } = await ship(farm, client.id, [{ itemId: ring.id, qty: N }], Array.from({ length: N }, () => [1]));
    // every parcel asked for at once, each twice, while two list reads also make missing bills
    const results = await Promise.all([
      ...parcels.map((p) => farm.post(`/bills/for-parcel/${p.id}`)),
      farm.get('/bills'),
      ...parcels.map((p) => farm.post(`/bills/for-parcel/${p.id}`)),
      farm.get('/bills'),
    ]);
    expect(results.map((r) => r.status).filter((s) => s >= 400)).toEqual([]);
    const tenantId = new Types.ObjectId(farm.tenantId);
    const docs = await model('Bill').find({ tenantId }).lean();
    expect(docs).toHaveLength(N);
    expect(new Set(docs.map((d: any) => String(d.parcelId))).size).toBe(N);
    expect(docs.map((d: any) => d.seq).sort((a: number, b: number) => a - b)).toEqual(Array.from({ length: N }, (_, i) => i + 1));
    expect(new Set(docs.map((d: any) => d.number)).size).toBe(N);
    expect(await model('BillLine').countDocuments({ tenantId })).toBe(N);
    const list = await bills(farm);
    expect(list.map((b) => b.number).sort()).toEqual(Array.from({ length: N }, (_, i) => no(i + 1)));
    expect(list.every((b) => b.status === 'ready' && b.total === 11.8)).toBe(true);
    // the service method the delivery flow will call is safe to repeat
    expect(await t.app.get(BillingService).ensureBillsForDeliveredParcels(farm.tenantId)).toBe(0);
    // the database itself refuses a second live bill for a parcel and a reused number
    const one = docs[0] as any;
    await expect(model('Bill').create({ tenantId, clientId: one.clientId, parcelId: one.parcelId, date: one.date, dueOn: one.dueOn })).rejects.toMatchObject({ code: 11000 });
    await expect(model('Bill').create({ tenantId, clientId: one.clientId, parcelId: new Types.ObjectId(), date: one.date, dueOn: one.dueOn, fy: one.fy, seq: one.seq })).rejects.toMatchObject({ code: 11000 });
  });

  it('records payments: preview first, oldest first or the picked bills, TDS settles, removal recomputes', async () => {
    const { farm, client, ring } = await setup('Payments');
    await price(farm, client.id, ring.id, { bulk: 100 }).expect(200);
    const { order } = await ship(farm, client.id, [{ itemId: ring.id, qty: 35 }], [[10], [5], [20]]);
    const [c, b, a] = await bills(farm); // a = 0001 (1,180), b = 0002 (590), c = 0003 (2,360)
    expect([a.total, b.total, c.total]).toEqual([1180, 590, 2360]);
    expect((await farm.get('/billing/summary').expect(200)).body).toMatchObject({ owed: 4130, overdue: 0, billedThisMonth: 4130, receivedThisMonth: 0, billsReadyToSend: 3, today });

    // --- preview: nothing is saved
    const oldest = (await farm.post('/payments/preview', { clientId: client.id, amount: 1500 }).expect(201)).body;
    expect(oldest).toMatchObject({ total: 1500, unallocated: 0 });
    expect(oldest.allocations).toMatchObject([
      { billId: a.id, number: no(1), balanceBefore: 1180, amount: 1180, balanceAfter: 0, paidStatusAfter: 'paid' },
      { billId: b.id, number: no(2), balanceBefore: 590, amount: 320, balanceAfter: 270, paidStatusAfter: 'part_paid' },
    ]);
    expect(oldest.openBills.map((o: any) => [o.number, o.balance, o.allocated])).toEqual([[no(1), 1180, 1180], [no(2), 590, 320], [no(3), 2360, 0]]);
    const picked = (await farm.post('/payments/preview', { clientId: client.id, amount: 1500, allocations: [{ billId: c.id }] }).expect(201)).body;
    expect(picked.allocations).toMatchObject([{ billId: c.id, amount: 1500, balanceAfter: 860 }]);
    const split = (await farm.post('/payments/preview', { clientId: client.id, amount: 1500, allocations: [{ billId: b.id }, { billId: c.id, amount: 500 }] }).expect(201)).body;
    expect(split).toMatchObject({ unallocated: 410 });
    expect(split.allocations.map((x: any) => [x.number, x.amount])).toEqual([[no(2), 590], [no(3), 500]]);
    // never more than a bill's balance, nor more than the payment
    await farm.post('/payments/preview', { clientId: client.id, amount: 5000, allocations: [{ billId: b.id, amount: 590.01 }] }).expect(400);
    await farm.post('/payments/preview', { clientId: client.id, amount: 500, allocations: [{ billId: a.id, amount: 400 }, { billId: b.id, amount: 400 }] }).expect(400);
    await farm.post('/payments/preview', { clientId: client.id, amount: 500, allocations: [{ billId: new Types.ObjectId().toString() }] }).expect(400);
    await farm.post('/payments/preview', { clientId: client.id, amount: 0 }).expect(400);
    await farm.post('/payments/preview', { clientId: new Types.ObjectId().toString(), amount: 10 }).expect(404);
    expect((await farm.get('/payments').expect(200)).body).toEqual([]);

    // --- validation
    const base = { clientId: client.id, amount: 100, mode: 'upi' };
    await farm.post('/payments', { ...base, mode: 'cheque' }).expect(400);
    await farm.post('/payments', { ...base, amount: -5 }).expect(400);
    await farm.post('/payments', { ...base, amount: 10.123 }).expect(400);
    await farm.post('/payments', { ...base, date: plus(today, 1) }).expect(400);
    await farm.post('/payments', { ...base, date: '2026-02-31' }).expect(400);
    await farm.post('/payments', { ...base, allocations: [{ billId: a.id, amount: 2000 }] }).expect(400);
    await farm.post('/payments', { amount: 100, mode: 'upi' }).expect(400);

    // --- ₹1,000 by bank with ₹180 TDS settles bill 0001 in full: TDS counts
    const p1 = (await farm.post('/payments', { clientId: client.id, amount: 1000, tdsDeducted: 180, mode: 'bank', reference: 'NEFT 4471', date: today }).expect(201)).body;
    expect(p1).toMatchObject({ client: 'Orbit Toys', date: today, amount: 1000, tdsDeducted: 180, mode: 'bank', reference: 'NEFT 4471', unallocated: 0 });
    expect(p1.allocations).toEqual([{ billId: a.id, number: no(1), amount: 1180 }]);
    expect(await bill(farm, a.id)).toMatchObject({ amountReceived: 1180, balance: 0, paidStatus: 'paid', paidOn: today, overdue: false });
    // the order's Paid marker follows: the 10 pieces of the paid bill
    expect(await getOrder(farm, order.id)).toMatchObject({ billed: 35, paid: 10 });

    // --- ₹300 by UPI on the bill the client named: part paid, ₹290 short
    const p2 = (await farm.post('/payments', { clientId: client.id, amount: 300, mode: 'upi', allocations: [{ billId: b.id }] }).expect(201)).body;
    const partPaid = await bill(farm, b.id);
    expect(partPaid).toMatchObject({ amountReceived: 300, balance: 290, paidStatus: 'part_paid', paidOn: null });
    expect(partPaid.payments).toEqual([{ id: p2.id, date: today, mode: 'upi', reference: '', amount: 300 }]);
    // a paid bill takes nothing more
    await farm.post('/payments', { ...base, allocations: [{ billId: a.id }] }).expect(400);
    expect((await farm.post('/payments/preview', { clientId: client.id, amount: 5000 }).expect(201)).body).toMatchObject({ unallocated: 2350 });

    expect((await farm.get('/billing/summary').expect(200)).body).toMatchObject({ owed: 2650, receivedThisMonth: 1300, billedThisMonth: 4130 });
    expect((await bills(farm, '?paid=paid')).map((x) => x.number)).toEqual([no(1)]);
    expect((await bills(farm, '?paid=part_paid')).map((x) => x.number)).toEqual([no(2)]);
    expect((await bills(farm, '?paid=unpaid')).map((x) => x.number)).toEqual([no(3)]);
    expect((await bills(farm, '?paid=open')).map((x) => x.number)).toEqual([no(3), no(2)]);
    expect(await bills(farm, '?paid=overdue')).toEqual([]);
    await farm.get('/bills?paid=nonsense').expect(400);
    await farm.get('/bills?status=nonsense').expect(400);
    expect((await bills(farm, `?q=${encodeURIComponent(no(2))}`)).map((x) => x.number)).toEqual([no(2)]);
    expect(await bills(farm, `?clientId=${new Types.ObjectId().toString()}`)).toEqual([]);
    expect(await bills(farm, `?from=${plus(today, 1)}`)).toEqual([]);
    expect(await bills(farm, `?from=${today}&to=${today}`)).toHaveLength(3);

    // --- statement: bills, payments, running balance
    const st = (await farm.get(`/clients/${client.id}/statement`).expect(200)).body;
    expect(st).toMatchObject({ client: 'Orbit Toys', to: today, opening: 0, billed: 4130, received: 1300, tds: 180, closing: 2650 });
    expect(st.rows.map((r: any) => [r.kind, r.ref, r.debit, r.credit, r.balance])).toEqual([
      ['bill', no(1), 1180, 0, 1180],
      ['bill', no(2), 590, 0, 1770],
      ['bill', no(3), 2360, 0, 4130],
      ['payment', 'Bank transfer', 0, 1180, 2950],
      ['payment', 'UPI', 0, 300, 2650],
    ]);
    expect(st.message.text).toContain('Balance due: ₹2,650.00');
    expect(st.message.text).toContain('Pay by UPI: printhaus@okhdfc');
    expect(st.message.waLink).toContain('https://wa.me/919876543210?text=');
    // a later range starts from what was owed before it
    const later = (await farm.get(`/clients/${client.id}/statement?from=${plus(today, 1)}&to=${plus(today, 5)}`).expect(200)).body;
    expect(later).toMatchObject({ opening: 2650, rows: [], billed: 0, received: 0, closing: 2650 });
    await farm.get(`/clients/${client.id}/statement?from=${plus(today, 2)}&to=${today}`).expect(400);
    await farm.get(`/clients/${client.id}/statement?from=yesterday`).expect(400);
    await farm.get(`/clients/${new Types.ObjectId().toString()}/statement`).expect(404);
    const html = (await farm.get(`/clients/${client.id}/statement/print`).expect(200));
    expect(html.headers['content-type']).toMatch(/text\/html/);
    for (const part of ['Statement', 'Orbit Toys Pvt Ltd', 'Printhaus 3D LLP', '27ABCDE1234F1Z5', no(3), '₹2,650.00', 'TDS deducted', 'printhaus@okhdfc']) {
      expect(html.text).toContain(part);
    }

    // --- a bill with a payment cannot be cancelled; removing the payment recomputes everything
    await farm.post(`/bills/${a.id}/cancel`, { reason: 'Mistake' }).expect(400);
    await farm.del(`/payments/${p1.id}`).expect(200);
    await farm.del(`/payments/${p1.id}`).expect(404);
    await farm.del('/payments/nope').expect(404);
    expect(await bill(farm, a.id)).toMatchObject({ amountReceived: 0, balance: 1180, paidStatus: 'unpaid', paidOn: null, payments: [] });
    expect(await getOrder(farm, order.id)).toMatchObject({ paid: 0 });
    expect((await farm.get('/payments').expect(200)).body.map((p: any) => p.id)).toEqual([p2.id]);
    expect((await farm.get('/billing/summary').expect(200)).body).toMatchObject({ owed: 3830, receivedThisMonth: 300 });
    expect((await farm.get(`/clients/${client.id}/statement`).expect(200)).body).toMatchObject({ received: 300, tds: 0, closing: 3830 });
    // the removed payment is kept for the record
    expect(await model('Payment').countDocuments({ tenantId: new Types.ObjectId(farm.tenantId) })).toBe(2);
    await farm.post(`/bills/${a.id}/cancel`, { reason: 'Mistake' }).expect(201);
    expect((await farm.get(`/clients/${client.id}/statement`).expect(200)).body).toMatchObject({ billed: 2950, closing: 2650 });

    // the dashboard service gives the same figures
    const summary = await t.app.get(BillingSummaryService).forTenant(farm.tenantId);
    expect(summary).toEqual({ owed: 2650, overdue: 0, billedThisMonth: 2950, receivedThisMonth: 300, billsReadyToSend: 2, priceMissingBills: 0 });
  });

  it('works out overdue from the due date, and prepares the delivered and reminder messages', async () => {
    const { farm, client, ring } = await setup('Overdue', { terms: 15 });
    await price(farm, client.id, ring.id, { bulk: 100 }).expect(200);
    const { order } = await ship(farm, client.id, [{ itemId: ring.id, qty: 10 }], undefined, { ref: 'WA 10 Oct' });
    const [b] = await bills(farm);
    const fresh = await bill(farm, b.id);
    // "Delivered + bill": prepared, with UPI details and a wa.me link to the billing contact
    expect(fresh.message.text).toBe(
      [`Hi Priya, your order WA 10 Oct was delivered on ${short(today)}.`, `Bill ${no(1)}: ₹1,180.00, due by ${short(plus(today, 15))}.`, 'Pay by UPI: printhaus@okhdfc', `– ${(await farm.get('/auth/me')).body.tenant.name}`].join('\n'),
    );
    expect(fresh.message).toMatchObject({ contactName: 'Priya Shah', phone: '919876543210', reason: '' });
    expect(fresh.message.waLink).toBe(`https://wa.me/919876543210?text=${encodeURIComponent(fresh.message.text)}`);
    expect(fresh.reminder).toBeNull(); // not due yet
    expect(fresh.sentAt).toBeNull(); // preparing a message sends nothing
    await farm.post(`/bills/${b.id}/sent`).expect(201);

    // 40 days later (the bill is dated 40 days back): due date + 15 has passed 25 days ago
    await model('Bill').updateOne({ _id: b.id }, { $set: { date: new Date(`${plus(today, -40)}T00:00:00Z`), dueOn: new Date(`${plus(today, -25)}T00:00:00Z`) } });
    const late = await bill(farm, b.id);
    expect(late).toMatchObject({ status: 'sent', dueOn: plus(today, -25), overdue: true, daysOverdue: 25, paidStatus: 'unpaid', balance: 1180 });
    expect(late.reminder.text).toContain(`₹1,180.00 was due on ${short(plus(today, -25))} (25 days ago).`);
    expect(late.reminder.text).toContain(`bill ${no(1)}`);
    expect(late.reminder.waLink).toContain('https://wa.me/919876543210?text=');
    expect((await bills(farm, '?paid=overdue')).map((x) => x.id)).toEqual([b.id]);
    expect((await farm.get('/billing/summary').expect(200)).body).toMatchObject({ owed: 1180, overdue: 1180, overdueBills: 1 });

    // part paid and still overdue: the reminder asks for the balance
    await farm.post('/payments', { clientId: client.id, amount: 1000, mode: 'cash' }).expect(201);
    const part = await bill(farm, b.id);
    expect(part).toMatchObject({ paidStatus: 'part_paid', balance: 180, overdue: true });
    expect(part.reminder.text).toContain('₹180.00 was due');
    expect((await farm.get('/billing/summary').expect(200)).body).toMatchObject({ owed: 180, overdue: 180 });
    // paid in full: no longer overdue, no reminder
    await farm.post('/payments', { clientId: client.id, amount: 180, mode: 'upi' }).expect(201);
    expect(await bill(farm, b.id)).toMatchObject({ paidStatus: 'paid', balance: 0, overdue: false, daysOverdue: 0, reminder: null, paidOn: today });
    expect(await getOrder(farm, order.id)).toMatchObject({ billed: 10, paid: 10 });
    expect((await farm.get('/billing/summary').expect(200)).body).toMatchObject({ owed: 0, overdue: 0, overdueBills: 0 });

    // due today counts as due, not overdue
    const { parcels } = await ship(farm, client.id, [{ itemId: ring.id, qty: 1 }]);
    const dueToday = (await bills(farm)).find((x) => x.parcelId === parcels[0].id)!;
    await farm.post(`/bills/${dueToday.id}/sent`).expect(201);
    await model('Bill').updateOne({ _id: dueToday.id }, { $set: { dueOn: new Date(`${today}T00:00:00Z`) } });
    const due = await bill(farm, dueToday.id);
    expect(due).toMatchObject({ overdue: false });
    expect(due.reminder.text).toContain('₹118.00 is due today.');
  });

  it('prepares the text but offers no WhatsApp link when the client has no billing contact with opt-in', async () => {
    const farm = await t.newFarm('No contact');
    await farm.patch('/settings/business', { state: 'Maharashtra' }).expect(200);
    const client = (await farm.post('/clients', { name: 'Zed Retail', state: 'Maharashtra' }).expect(201)).body;
    const ring = (await farm.post('/items', { name: 'Ring Stand' }).expect(201)).body;
    await price(farm, client.id, ring.id, { small: 10 }).expect(200);
    await ship(farm, client.id, [{ itemId: ring.id, qty: 1 }]);
    const [b] = await bills(farm);
    let d = await bill(farm, b.id);
    expect(d.message.text).toContain('Hi Zed Retail, your order #1 was delivered');
    expect(d.message.text).not.toContain('UPI'); // the farm has no UPI id on file
    expect(d.message).toMatchObject({ waLink: null, phone: '' });
    expect(d.message.reason).toMatch(/no contact .* receive bills/i);
    // a contact who gets updates but not bills does not count; nor one without opt-in
    await farm.post(`/clients/${client.id}/contacts`, { name: 'Ravi Store', phone: '9000000001', whatsappOptIn: true }).expect(201);
    const acct = (await farm.post(`/clients/${client.id}/contacts`, { name: 'Meera Accounts', phone: '+91 90000 00002', receivesBills: true }).expect(201)).body;
    d = await bill(farm, b.id);
    expect(d.message).toMatchObject({ waLink: null });
    expect(d.message.reason).toMatch(/opt-in/i);
    expect(d.message.text).toContain('Hi Meera,');
    await farm.patch(`/contacts/${acct.id}`, { whatsappOptIn: true }).expect(200);
    d = await bill(farm, b.id);
    expect(d.message.waLink).toContain('https://wa.me/919000000002?text=');
  });

  it('prints a clean HTML bill with everything the spec lists, and escapes every value', async () => {
    const farm = await t.newFarm('Print');
    await farm.patch('/settings/business', {
      legalName: 'Printhaus 3D LLP', address: '12 Maker Lane\nPune 411001', gstin: '27ABCDE1234F1Z5', state: 'Maharashtra',
      bankDetails: 'HDFC Bank · A/c 50100123456789 · IFSC HDFC0001234', upi: 'printhaus@okhdfc',
    }).expect(200);
    const client = (await farm.post('/clients', {
      name: 'Orbit <b>Toys</b>', legalName: 'Orbit "Toys" & Sons', gstin: '24AAACO1234A1Z9', state: 'Gujarat', billingAddress: '4 MG Road\n<img src=x onerror=alert(1)>',
    }).expect(201)).body;
    const evil = (await farm.post('/items', { name: '<script>alert(1)</script> Stand', hsn: '39269099' }).expect(201)).body;
    await price(farm, client.id, evil.id, { small: 1234.5 }).expect(200);
    const loc = await model('Location').create({ tenantId: new Types.ObjectId(farm.tenantId), name: 'Nagpur unit', city: 'Nagpur', courier: 'shiprocket', autoDelivered: false, deliveryDays: 3 });
    const o = (await farm.post('/orders', { clientId: client.id, ref: 'PO <77>', lines: [{ itemId: evil.id, qty: 100 }] }).expect(201)).body;
    await farm.post(`/order-lines/${o.lines[0].id}/harvests`, { good: 100, locationId: String(loc._id) }).expect(201);
    const parcel = (await farm.post('/parcels', { clientId: client.id, locationId: String(loc._id), awb: 'AWB<77310047752>', lines: [{ orderLineId: o.lines[0].id, qty: 100 }] }).expect(201)).body;
    await farm.post(`/parcels/${parcel.id}/status`, { status: 'delivered' }).expect(201);
    const [b] = await bills(farm);
    await farm.patch(`/bills/${b.id}`, { extraLabel: 'Shipping <fast>', extraAmount: 6.78 }).expect(200);
    // 100 × 1,234.50 = 1,23,450.00 + 6.78 = 1,23,456.78; IGST 18% = 22,222.2204 -> 22,222.22; total 1,45,679.00
    expect(await bill(farm, b.id)).toMatchObject({ subtotal: 123450, igst: 22222.22, total: 145679 });

    await t.http().get(`/api/bills/${b.id}/print`).expect(401); // needs the token like everything else
    const res = await farm.get(`/bills/${b.id}/print`).expect(200);
    expect(res.headers['content-type']).toMatch(/text\/html/);
    const html = res.text;
    // nothing typed by a person reaches the page as markup
    expect(html).not.toMatch(/<script/i);
    expect(html).not.toContain('<img');
    expect(html).not.toContain('<b>Toys');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt; Stand');
    expect(html).toContain('Orbit &quot;Toys&quot; &amp; Sons');
    expect(html).toContain('4 MG Road<br>&lt;img src=x onerror=alert(1)&gt;');
    expect(html).toContain('AWB&lt;77310047752&gt;');
    expect(html).toContain('PO &lt;77&gt;');
    expect(html).toContain('Shipping &lt;fast&gt;');
    // everything the spec lists
    for (const part of [
      'Printhaus 3D LLP', '12 Maker Lane<br>Pune 411001', 'GSTIN: <span class="strong">27ABCDE1234F1Z5</span>', // business details and GST
      '24AAACO1234A1Z9', 'State: Gujarat', // client's billing details
      'Parcel date:', 'Delivered:', 'Courier (Shiprocket)', // shipment details
      no(1), '39269099', '₹1,234.50', '₹1,23,450.00', // lines with HSN
      '₹6.78', 'IGST @ 18%', '₹22,222.22', '₹1,45,679.00', // extra charge, tax, total
      'Rupees One Lakh Forty Five Thousand Six Hundred Seventy Nine Only', // amount in words
      'UPI: <span class="strong">printhaus@okhdfc</span>', 'HDFC Bank · A/c 50100123456789 · IFSC HDFC0001234', // UPI and bank
      'Due date:', '@page { size: A4', 'color-scheme',
    ]) expect(html).toContain(part);
    expect(html).not.toContain('CGST');

    // same state prints CGST + SGST; a cancelled bill is stamped
    await farm.patch(`/clients/${client.id}`, { state: 'Maharashtra' }).expect(200);
    const intra = (await farm.get(`/bills/${b.id}/print`).expect(200)).text;
    expect(intra).toContain('CGST @ 9%');
    expect(intra).toContain('SGST @ 9%');
    expect(intra).not.toContain('IGST');
    await farm.post(`/bills/${b.id}/cancel`, { reason: 'Sent to the <wrong> client' }).expect(201);
    const stamped = (await farm.get(`/bills/${b.id}/print`).expect(200)).text;
    expect(stamped).toContain('class="stamp">Cancelled');
    expect(stamped).toContain('Sent to the &lt;wrong&gt; client');
    // the statement page escapes too
    const st = (await farm.get(`/clients/${client.id}/statement/print`).expect(200)).text;
    expect(st).not.toContain('<b>Toys');
    expect(st).toContain('Orbit &quot;Toys&quot; &amp; Sons');
    await farm.get('/bills/nope/print').expect(404);
  });

  it('price list: one row per client and item, edit in place, percent change, history, CSV out and back in', async () => {
    const { farm, client, ring, dragon } = await setup('Prices');
    const other = (await farm.post('/clients', { name: 'Kala, Gifts', state: 'Goa' }).expect(201)).body;
    const custom = (await farm.post('/items', { name: 'Kala Logo', clientId: other.id }).expect(201)).body;

    // --- validation
    await farm.put('/prices', { itemId: ring.id, small: 1 }).expect(400);
    await price(farm, client.id, ring.id, { small: -1 }).expect(400);
    await price(farm, client.id, ring.id, { small: 1.234 }).expect(400);
    await price(farm, client.id, ring.id, { small: 'ten' }).expect(400);
    await price(farm, new Types.ObjectId().toString(), ring.id, { small: 1 }).expect(404);
    await price(farm, client.id, new Types.ObjectId().toString(), { small: 1 }).expect(404);
    await price(farm, client.id, dragon.id, { variant: 'Pink', small: 1 }).expect(400);
    await price(farm, client.id, ring.id, { variant: 'Black', small: 1 }).expect(400); // the item has no variants
    await price(farm, client.id, custom.id, { small: 1 }).expect(400); // made for another client
    expect((await farm.get('/prices').expect(200)).body).toEqual([]);

    // --- one row per client and item; setting it again edits the same row
    const row = (await price(farm, client.id, ring.id, { small: 15, bulk: 12.5 }).expect(200)).body;
    expect(row).toMatchObject({ client: 'Orbit Toys', item: 'Ring Stand', variant: '', small: 15, bulk: 12.5, updatedBy: expect.stringMatching(/^Owner/) });
    const same = (await price(farm, client.id, ring.id, { bulk: 13 }).expect(200)).body;
    expect(same).toMatchObject({ id: row.id, small: 15, bulk: 13 });
    await price(farm, client.id, dragon.id, { small: 25, bulk: 19.99 }).expect(200);
    const white = (await price(farm, client.id, dragon.id, { variant: 'WHITE', small: 30 }).expect(200)).body;
    expect(white).toMatchObject({ variant: 'White', small: 30, bulk: null });
    await price(farm, other.id, custom.id, { small: 80 }).expect(200);
    await price(farm, other.id, ring.id, { small: 18 }).expect(200);
    expect((await farm.get('/prices').expect(200)).body).toHaveLength(5);
    // filter by client
    const mine = (await farm.get(`/prices?clientId=${client.id}`).expect(200)).body;
    expect(mine.map((r: any) => [r.item, r.variant, r.small, r.bulk])).toEqual([['Desk Dragon', '', 25, 19.99], ['Desk Dragon', 'White', 30, null], ['Ring Stand', '', 15, 13]]);
    await farm.get('/prices?clientId=nope').expect(400);

    // --- edit in place; null clears a price
    expect((await farm.patch(`/prices/${row.id}`, { small: 16 }).expect(200)).body).toMatchObject({ small: 16, bulk: 13 });
    expect((await farm.patch(`/prices/${white.id}`, { small: null }).expect(200)).body).toMatchObject({ small: null, bulk: null });
    await farm.patch(`/prices/${white.id}`, { small: 30 }).expect(200);
    await farm.patch(`/prices/${row.id}`, { small: -2 }).expect(400);
    await farm.patch(`/prices/${new Types.ObjectId().toString()}`, { small: 2 }).expect(404);
    await farm.patch('/prices/nope', { small: 2 }).expect(404);

    // --- tick rows and raise by 10%: 16 -> 17.60, 13 -> 14.30; 25 -> 27.50, 19.99 -> 21.99 (21.989); empty prices stay empty
    const dragonRow = mine.find((r: any) => r.item === 'Desk Dragon' && r.variant === '');
    await farm.post('/prices/adjust', { ids: [], percent: 10 }).expect(400);
    await farm.post('/prices/adjust', { ids: [row.id], percent: 0 }).expect(400);
    await farm.post('/prices/adjust', { ids: [row.id], percent: -95 }).expect(400);
    await farm.post('/prices/adjust', { ids: [row.id, new Types.ObjectId().toString()], percent: 10 }).expect(404);
    expect((await farm.post('/prices/adjust', { ids: [row.id, dragonRow.id, white.id], percent: 10 }).expect(201)).body).toEqual({ changed: 3 });
    let after = (await farm.get(`/prices?clientId=${client.id}`).expect(200)).body;
    expect(after.map((r: any) => [r.item, r.variant, r.small, r.bulk])).toEqual([['Desk Dragon', '', 27.5, 21.99], ['Desk Dragon', 'White', 33, null], ['Ring Stand', '', 17.6, 14.3]]);
    // lower only the bulk price by 50%
    await farm.post('/prices/adjust', { ids: [row.id], percent: -50, field: 'bulk' }).expect(201);
    after = (await farm.get(`/prices?clientId=${client.id}`).expect(200)).body;
    expect(after[2]).toMatchObject({ small: 17.6, bulk: 7.15 });

    // --- history: old, new, date, who, for every change
    const hist = (await farm.get(`/prices/history?priceId=${row.id}`).expect(200)).body;
    expect(hist.map((h: any) => [h.field, h.old, h.new, h.source])).toEqual([
      ['bulk', 14.3, 7.15, 'percent'],
      ['bulk', 13, 14.3, 'percent'],
      ['small', 16, 17.6, 'percent'],
      ['small', 15, 16, 'edit'],
      ['bulk', 12.5, 13, 'edit'],
      ['bulk', null, 12.5, 'edit'],
      ['small', null, 15, 'edit'],
    ].sort(() => 0));
    expect(hist.every((h: any) => /^Owner/.test(h.by) && h.item === 'Ring Stand' && h.client === 'Orbit Toys' && Date.parse(h.at) > Date.now() - 120_000)).toBe(true);
    // saving the same value writes no history
    await farm.patch(`/prices/${row.id}`, { small: 17.6 }).expect(200);
    expect((await farm.get(`/prices/history?priceId=${row.id}`).expect(200)).body).toHaveLength(7);
    expect((await farm.get(`/prices/history?clientId=${other.id}`).expect(200)).body).toHaveLength(2);

    // --- export: CSV that Excel opens (BOM, quoted commas)
    const csv = await farm.get('/prices/export').expect(200);
    expect(csv.headers['content-type']).toMatch(/text\/csv/);
    expect(csv.headers['content-disposition']).toContain('price-list.csv');
    expect(csv.text.replace(/^﻿/, '').trim().split('\r\n')).toEqual([
      'Client,Item,Variant,Small,Bulk',
      '"Kala, Gifts",Kala Logo,,80,',
      '"Kala, Gifts",Ring Stand,,18,',
      'Orbit Toys,Desk Dragon,,27.5,21.99',
      'Orbit Toys,Desk Dragon,White,33,',
      'Orbit Toys,Ring Stand,,17.6,7.15',
    ]);
    expect((await farm.get(`/prices/export?clientId=${other.id}`).expect(200)).text.trim().split('\r\n')).toHaveLength(3);

    // --- import: edited in Excel and brought back; good rows are saved, bad rows are listed
    const edited = [
      'Client,Item,Variant,Small,Bulk',
      '"Kala, Gifts",Kala Logo,,85,60', // both change
      'orbit toys,ring stand,,17.6,', // same small, empty bulk = leave as is
      'Orbit Toys,Desk Dragon,Black,"1,250.50",', // a new row, with an Indian-style number
      'Orbit Toys,Desk Dragon,Pink,5,5', // no such variant
      'Nobody Ltd,Ring Stand,,5,5', // no such client
      'Orbit Toys,Kala Logo,,5,5', // made for another client
      'Orbit Toys,Ring Stand,,abc,', // not a number
      'Orbit Toys,Ring Stand,,,', // nothing to set
    ].join('\r\n');
    const result = (await farm.post('/prices/import', { csv: edited }).expect(201)).body;
    expect(result).toMatchObject({ created: 1, updated: 1, unchanged: 1 });
    expect(result.errors.map((e: any) => e.row)).toEqual([5, 6, 7, 8, 9]);
    expect(result.errors[0].message).toMatch(/no variant "Pink"/);
    expect(result.errors[1].message).toMatch(/Nobody Ltd.*not in your client list/);
    expect(result.errors[2].message).toMatch(/another client/);
    expect(result.errors[3].message).toMatch(/not a valid amount/);
    const final = (await farm.get('/prices').expect(200)).body;
    expect(final).toHaveLength(6);
    expect(final.find((r: any) => r.item === 'Kala Logo')).toMatchObject({ small: 85, bulk: 60 });
    expect(final.find((r: any) => r.variant === 'Black')).toMatchObject({ small: 1250.5, bulk: null });
    expect(final.find((r: any) => r.item === 'Ring Stand' && r.client === 'Orbit Toys')).toMatchObject({ small: 17.6, bulk: 7.15 });
    expect((await farm.get(`/prices/history?clientId=${other.id}`).expect(200)).body.filter((h: any) => h.source === 'import')).toHaveLength(2);
    await farm.post('/prices/import', { csv: 'Client,Item\r\nOrbit Toys,Ring Stand' }).expect(400); // no price column
    await farm.post('/prices/import', { csv: 'Client,Item,Small' }).expect(400); // no rows
    await farm.post('/prices/import', {}).expect(400);
  });

  it('roles: owner and accountant edit, manager views, operator and packer have no access', async () => {
    const { farm, client, ring } = await setup('Roles');
    const row = (await price(farm, client.id, ring.id, { bulk: 100 }).expect(200)).body;
    const { parcels } = await ship(farm, client.id, [{ itemId: ring.id, qty: 3 }], [[1], [1], [1]]);
    const [b3, b2, b1] = await bills(farm);
    const manager = await farm.member('manager');
    const accountant = await farm.member('accountant');
    const operator = await farm.member('operator');
    const packer = await farm.member('packer');

    // manager: sees everything, changes nothing
    for (const path of ['/billing/summary', '/bills', `/bills/${b1.id}`, `/bills/${b1.id}/print`, '/prices', '/prices/export', '/prices/history', '/payments', `/clients/${client.id}/statement`, `/clients/${client.id}/statement/print`]) {
      await manager.get(path).expect(200);
    }
    await manager.patch(`/bills/${b1.id}`, { extraLabel: 'Packing', extraAmount: 10 }).expect(403);
    await manager.post(`/bills/${b1.id}/sent`).expect(403);
    await manager.post(`/bills/${b1.id}/cancel`, { reason: 'No' }).expect(403);
    await manager.post(`/bills/${b1.id}/missing-prices`, { prices: [{ lineId: b1.lines[0].id, rate: 1 }] }).expect(403);
    await manager.post(`/bills/for-parcel/${parcels[0].id}`).expect(403);
    await price(manager, client.id, ring.id, { bulk: 1 }).expect(403);
    await manager.patch(`/prices/${row.id}`, { bulk: 1 }).expect(403);
    await manager.post('/prices/adjust', { ids: [row.id], percent: 5 }).expect(403);
    await manager.post('/prices/import', { csv: 'Client,Item,Small\r\nOrbit Toys,Ring Stand,1' }).expect(403);
    await manager.post('/payments/preview', { clientId: client.id, amount: 10 }).expect(403);
    await manager.post('/payments', { clientId: client.id, amount: 10, mode: 'cash' }).expect(403);

    // accountant: edits
    await accountant.patch(`/prices/${row.id}`, { bulk: 110 }).expect(200);
    expect((await accountant.patch(`/bills/${b1.id}`, { extraLabel: 'Packing', extraAmount: 10 }).expect(200)).body.total).toBe(141.6); // (110 + 10) × 1.18
    await accountant.post(`/bills/${b1.id}/sent`).expect(201);
    const pay = (await accountant.post('/payments', { clientId: client.id, amount: 141.6, mode: 'upi' }).expect(201)).body;
    await manager.del(`/payments/${pay.id}`).expect(403);
    await accountant.del(`/payments/${pay.id}`).expect(200);
    await accountant.post(`/bills/${b2.id}/cancel`, { reason: 'Duplicate parcel entry' }).expect(201);
    await accountant.post(`/bills/for-parcel/${parcels[1].id}`).expect(201);

    // operator and packer: nothing at all
    for (const who of [operator, packer]) {
      for (const path of ['/billing/summary', '/bills', `/bills/${b3.id}`, `/bills/${b3.id}/print`, '/prices', '/prices/export', '/prices/history', '/payments', `/clients/${client.id}/statement`, `/clients/${client.id}/statement/print`]) {
        await who.get(path).expect(403);
      }
      await who.post('/payments', { clientId: client.id, amount: 10, mode: 'cash' }).expect(403);
      await price(who, client.id, ring.id, { bulk: 1 }).expect(403);
    }
    // not signed in
    await t.http().get('/api/bills').expect(401);
    await t.http().get(`/api/clients/${client.id}/statement/print`).expect(401);
  });

  it('keeps farms apart, and answers 403 when Billing is switched off', async () => {
    const a = await setup('Farm A');
    const rowA = (await price(a.farm, a.client.id, a.ring.id, { bulk: 100 }).expect(200)).body;
    const { parcels } = await ship(a.farm, a.client.id, [{ itemId: a.ring.id, qty: 2 }]);
    const [billA] = await bills(a.farm);
    const payA = (await a.farm.post('/payments', { clientId: a.client.id, amount: 100, mode: 'upi' }).expect(201)).body;

    const b = await setup('Farm B');
    expect(await bills(b.farm)).toEqual([]);
    expect((await b.farm.get('/prices').expect(200)).body).toEqual([]);
    expect((await b.farm.get('/payments').expect(200)).body).toEqual([]);
    expect((await b.farm.get('/prices/history').expect(200)).body).toEqual([]);
    expect((await b.farm.get('/billing/summary').expect(200)).body).toMatchObject({ owed: 0, billedThisMonth: 0, receivedThisMonth: 0 });
    await b.farm.get(`/bills/${billA.id}`).expect(404);
    await b.farm.get(`/bills/${billA.id}/print`).expect(404);
    await b.farm.patch(`/bills/${billA.id}`, { extraLabel: 'x', extraAmount: 1 }).expect(404);
    await b.farm.post(`/bills/${billA.id}/sent`).expect(404);
    await b.farm.post(`/bills/${billA.id}/cancel`, { reason: 'Not mine' }).expect(404);
    await b.farm.post(`/bills/${billA.id}/missing-prices`, { prices: [{ lineId: billA.lines[0].id, rate: 1 }] }).expect(404);
    await b.farm.post(`/bills/for-parcel/${parcels[0].id}`).expect(404);
    await b.farm.patch(`/prices/${rowA.id}`, { bulk: 1 }).expect(404);
    await b.farm.post('/prices/adjust', { ids: [rowA.id], percent: 5 }).expect(404);
    await b.farm.del(`/payments/${payA.id}`).expect(404);
    await b.farm.get(`/clients/${a.client.id}/statement`).expect(404);
    await b.farm.get(`/clients/${a.client.id}/statement/print`).expect(404);
    await b.farm.post('/payments', { clientId: a.client.id, amount: 10, mode: 'cash' }).expect(404);
    await b.farm.post('/payments/preview', { clientId: a.client.id, amount: 10 }).expect(404);
    await price(b.farm, a.client.id, b.ring.id, { bulk: 1 }).expect(404);
    await price(b.farm, b.client.id, a.ring.id, { bulk: 1 }).expect(404);
    // farm B's own client cannot be paid against farm A's bill
    await b.farm.post('/payments', { clientId: b.client.id, amount: 10, mode: 'cash', allocations: [{ billId: billA.id }] }).expect(400);
    // each farm has its own numbers, starting at 0001
    await price(b.farm, b.client.id, b.ring.id, { bulk: 5 }).expect(200);
    await ship(b.farm, b.client.id, [{ itemId: b.ring.id, qty: 1 }]);
    expect((await bills(b.farm)).map((x) => x.number)).toEqual([no(1)]);
    // nothing of A changed
    expect(await bill(a.farm, billA.id)).toMatchObject({ number: no(1), status: 'ready', total: 236, amountReceived: 100 });

    // --- module gate
    const admin = await t.superAdmin();
    const all = (await a.farm.get('/auth/me')).body.tenant.modules as string[];
    expect(all).toContain('billing');
    await admin.patch(`/admin/tenants/${a.farm.tenantId}`, { modules: all.filter((m) => m !== 'billing') }).expect(200);
    // delivered while Billing is off: the delivery hook makes no bill
    const { parcels: unbilled, order } = await ship(a.farm, a.client.id, [{ itemId: a.ring.id, qty: 1 }]);
    for (const path of ['/billing/summary', '/bills', `/bills/${billA.id}`, `/bills/${billA.id}/print`, '/prices', '/prices/export', '/payments', `/clients/${a.client.id}/statement`]) {
      const res = await a.farm.get(path).expect(403);
      expect(res.body.message).toMatch(/Billing is not switched on/);
    }
    await a.farm.post('/payments', { clientId: a.client.id, amount: 10, mode: 'cash' }).expect(403);
    await price(a.farm, a.client.id, a.ring.id, { bulk: 1 }).expect(403);
    await a.farm.post(`/bills/for-parcel/${unbilled[0].id}`).expect(403);
    // with Billing off no bill is made, even through the service
    expect(await t.app.get(BillingService).ensureBillsForDeliveredParcels(a.farm.tenantId)).toBe(0);
    expect(await getOrder(a.farm, order.id)).toMatchObject({ delivered: 1, billed: 0 });
    await admin.patch(`/admin/tenants/${a.farm.tenantId}`, { modules: all }).expect(200);
    expect(await bills(a.farm)).toHaveLength(2);
    expect(await getOrder(a.farm, order.id)).toMatchObject({ billed: 1 });
  });
});
