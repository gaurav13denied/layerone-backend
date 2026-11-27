import { getModelToken } from '@nestjs/mongoose';
import type { Model } from 'mongoose';
import { getPlanNeed } from '../src/filament/filament.plan-need.js';
import { readBillLinesFromPdf } from '../src/filament/filament.bill-reader.js';
import { buyRule, countCheck, openingKg } from '../src/filament/filament.rules.js';
import { FilamentService } from '../src/filament/filament.service.js';
import { FilamentSummaryService } from '../src/filament/filament.summary.js';
import { bootApp } from './helpers.js';

type Farm = Awaited<ReturnType<Awaited<ReturnType<typeof bootApp>>['newFarm']>>;
const DAY = 864e5;
const daysAgo = (n: number) => new Date(Date.now() - n * DAY).toISOString();

describe('filament', () => {
  let t: Awaited<ReturnType<typeof bootApp>>;
  beforeAll(async () => { t = await bootApp(); }, 120_000);
  afterAll(async () => { await t.close(); });

  const mkLine = async (farm: Pick<Farm, 'post'>, body: object = {}) =>
    (await farm.post('/filament/lines', { material: 'PLA', brand: 'PolyMax', colour: 'Black', colourHex: '#111111', ...body }).expect(201)).body;
  const board = async (farm: Pick<Farm, 'get'>) => (await farm.get('/filament').expect(200)).body;
  const lineOf = async (farm: Pick<Farm, 'get'>, id: string) => (await board(farm)).lines.find((l: { id: string }) => l.id === id);

  it('a brand-new farm gets its default location and an empty board', async () => {
    const farm = await t.newFarm('Fresh');
    const b = await board(farm);
    expect(b.locations).toHaveLength(1);
    expect(b.locations[0]).toMatchObject({ name: 'Main', isDefault: true });
    expect(b.lines).toEqual([]);
    expect(b.settings).toEqual({ safetyPct: 20, countDays: 14, openSpoolFraction: { full: 1, half: 0.5, low: 0.25 }, countMismatchPct: 10 });
    expect(b.kpis).toMatchObject({ kgOnHand: 0, linesToBuy: 0, wastePctThisMonth: 0, spendThisMonth: 0, unconfirmedBills: 0 });
    // asking twice never makes a second default location
    expect((await board(farm)).locations).toHaveLength(1);
    expect((await farm.get('/filament/buy-list').expect(200)).body).toEqual([]);
    expect((await farm.get('/filament/bills').expect(200)).body).toEqual([]);
    expect((await farm.get('/filament/suppliers').expect(200)).body).toEqual([]);
    expect((await farm.get('/filament/moves').expect(200)).body).toEqual([]);
    const usage = (await farm.get('/filament/usage').expect(200)).body;
    expect(usage.rows).toEqual([]);
    expect(usage.totals).toEqual({ usedKg: 0, wasteKg: 0, wastePct: 0, spend: 0 });
  });

  it('creates and edits lines with spec defaults, and validates them', async () => {
    const farm = await t.newFarm('Lines');
    const line = await mkLine(farm);
    expect(line).toMatchObject({
      name: 'PolyMax PLA Black', spoolKg: 1, safetyPct: 20, colourHex: '#111111', active: true,
      kgOnHand: 0, spools: 0, pricePerKgLatest: null, lastCountAt: null, buy: false, daysLeft: null, hasOpening: false,
    });
    // the farm-wide safety % is the default for new lines
    const settings: Model<object> = t.app.get(getModelToken('BusinessSettings'));
    await settings.create({ tenantId: farm.tenantId, filamentSafetyPct: 35 });
    expect((await mkLine(farm, { colour: 'White' })).safetyPct).toBe(35);

    await farm.post('/filament/lines', { material: 'pla', brand: 'polymax', colour: 'black' }).expect(409);
    await farm.post('/filament/lines', { material: 'PLA' }).expect(400);
    await farm.post('/filament/lines', { material: 'PLA', colour: 'Red', colourHex: 'red' }).expect(400);
    await farm.post('/filament/lines', { material: 'PLA', colour: 'Red', spoolKg: 0 }).expect(400);
    await farm.post('/filament/lines', { material: 'PLA', colour: 'Red', locationId: farm.userId }).expect(404);

    const edited = (await farm.patch(`/filament/lines/${line.id}`, { spoolKg: 0.75, safetyPct: 25, colour: 'Jet Black' }).expect(200)).body;
    expect(edited).toMatchObject({ spoolKg: 0.75, safetyPct: 25, name: 'PolyMax PLA Jet Black' });
    await farm.patch(`/filament/lines/${line.id}`, { colour: 'White' }).expect(409);
    await farm.patch('/filament/lines/not-an-id', { colour: 'X' }).expect(404);
    // typed stock figures are ignored: they are computed
    const sneaky = (await farm.patch(`/filament/lines/${line.id}`, { kgOnHand: 99, pricePerKgLatest: 5 }).expect(200)).body;
    expect(sneaky).toMatchObject({ kgOnHand: 0, pricePerKgLatest: null });
    expect((await farm.patch(`/filament/lines/${line.id}`, { active: false }).expect(200)).body.active).toBe(false);
  });

  it('opening stock counts sealed spools plus open spools as full, half or low', async () => {
    const farm = await t.newFarm('Opening');
    const line = await mkLine(farm);
    await farm.post(`/filament/lines/${line.id}/opening`, { sealedSpools: 0 }).expect(400);
    await farm.post(`/filament/lines/${line.id}/opening`, { sealedSpools: -1 }).expect(400);
    await farm.post(`/filament/lines/${line.id}/opening`, { sealedSpools: 1.5 }).expect(400);
    // 4 sealed + 1 full + 2 half (1.0) + 2 low (0.5) = 6.5 spools of 1 kg
    const after = (await farm.post(`/filament/lines/${line.id}/opening`, { sealedSpools: 4, openFull: 1, openHalf: 2, openLow: 2 }).expect(201)).body;
    expect(after).toMatchObject({ kgOnHand: 6.5, spools: 6, hasOpening: true });
    // once per line: corrections go through a count check
    await farm.post(`/filament/lines/${line.id}/opening`, { sealedSpools: 1 }).expect(409);
    // 0.75 kg spools: 2 sealed + 1 half = 2.5 spools = 1.875 kg
    const small = await mkLine(farm, { colour: 'Silk Gold', spoolKg: 0.75 });
    expect((await farm.post(`/filament/lines/${small.id}/opening`, { sealedSpools: 2, openHalf: 1 }).expect(201)).body)
      .toMatchObject({ kgOnHand: 1.875, spools: 2 });
    expect(openingKg({ sealedSpools: 4, openFull: 1, openHalf: 2, openLow: 2 }, 1)).toBe(6.5);
    const log = (await farm.get(`/filament/moves?lineId=${line.id}`).expect(200)).body;
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({ type: 'opening', kg: 6.5, refType: 'opening', by: farm.userId, lineName: 'PolyMax PLA Black' });
    expect(log[0].byName).toMatch(/Owner/);
  });

  it('kg on hand is the sum of the stock moves', async () => {
    const farm = await t.newFarm('Ledger');
    const line = await mkLine(farm);
    await farm.post(`/filament/lines/${line.id}/opening`, { sealedSpools: 6, openHalf: 1 }).expect(201); // +6.5
    await farm.post(`/filament/lines/${line.id}/usage`, { kg: 1.2, type: 'used', note: 'Dragon ×40' }).expect(201); // −1.2
    const row = (await farm.post(`/filament/lines/${line.id}/usage`, { kg: 0.3, type: 'waste' }).expect(201)).body; // −0.3
    expect(row.kgOnHand).toBe(5); // 6.5 − 1.2 − 0.3
    expect(row.spools).toBe(5);
    const log = (await farm.get(`/filament/moves?lineId=${line.id}`).expect(200)).body;
    expect(log.map((m: { type: string; kg: number }) => [m.type, m.kg]).sort()).toEqual([['opening', 6.5], ['used', -1.2], ['waste', -0.3]]);
    expect(log.reduce((s: number, m: { kg: number }) => s + m.kg, 0)).toBeCloseTo(5, 6);
    expect((await board(farm)).kpis.kgOnHand).toBe(5);

    await farm.post(`/filament/lines/${line.id}/usage`, { kg: 0, type: 'used' }).expect(400);
    await farm.post(`/filament/lines/${line.id}/usage`, { kg: 1, type: 'purchase' }).expect(400);
    await farm.post(`/filament/lines/${line.id}/usage`, { kg: 1, type: 'used', at: new Date(Date.now() + 2 * DAY).toISOString() }).expect(400);
    await farm.post('/filament/lines/nope/usage', { kg: 1, type: 'used' }).expect(404);

    // the function later sprints call for print jobs and harvests
    const svc = t.app.get(FilamentService);
    const res = await svc.recordUsage(farm.tenantId, { lineId: line.id, kg: 0.5, type: 'waste', refType: 'harvest', refId: 'h-1' });
    expect(res.kgOnHand).toBe(4.5);
    const last = (await farm.get(`/filament/moves?lineId=${line.id}`).expect(200)).body[0];
    expect(last).toMatchObject({ type: 'waste', kg: -0.5, refType: 'harvest', refId: 'h-1', by: null });
    // ...and it never crosses tenants
    const other = await t.newFarm('LedgerOther');
    await expect(svc.recordUsage(other.tenantId, { lineId: line.id, kg: 1, type: 'used', refType: 'printJob' })).rejects.toThrow(/not found/i);
  });

  it('suppliers: create with a 7-day default, edit, validate', async () => {
    const farm = await t.newFarm('Suppliers');
    const s = (await farm.post('/filament/suppliers', { name: 'PolyMax Filaments', contact: '+91 98765 43210' }).expect(201)).body;
    expect(s).toMatchObject({ name: 'PolyMax Filaments', leadTimeDays: 7, active: true });
    await farm.post('/filament/suppliers', { name: 'polymax filaments' }).expect(409);
    await farm.post('/filament/suppliers', { name: 'X' }).expect(400);
    await farm.post('/filament/suppliers', { name: 'Slow Co', leadTimeDays: -1 }).expect(400);
    expect((await farm.patch(`/filament/suppliers/${s.id}`, { leadTimeDays: 10, active: false }).expect(200)).body)
      .toMatchObject({ leadTimeDays: 10, active: false });
    await farm.patch('/filament/suppliers/bad', { name: 'Nope' }).expect(404);
    expect((await farm.get('/filament/suppliers').expect(200)).body).toHaveLength(1);
  });

  it('a supplier bill adds stock and sets the latest price only when confirmed, then locks', async () => {
    const farm = await t.newFarm('Bills');
    const a = await mkLine(farm);
    const b = await mkLine(farm, { colour: 'White', colourHex: '#ffffff' });
    const supplier = (await farm.post('/filament/suppliers', { name: 'PolyMax Filaments' }).expect(201)).body;
    const body = {
      supplierId: supplier.id, invoiceNo: 'PM-1042', date: daysAgo(2),
      lines: [{ lineId: a.id, kg: 10, pricePerKg: 800 }, { lineId: b.id, kg: 5, pricePerKg: 950 }],
      gst: 2295, // 18% of 12,750
    };
    const bill = (await farm.post('/filament/bills', body).expect(201)).body;
    // 10 × 800 + 5 × 950 = 12,750; + 2,295 GST = 15,045
    expect(bill).toMatchObject({ status: 'uploaded', invoiceNo: 'PM-1042', supplierName: 'PolyMax Filaments', kg: 15, subtotal: 12750, gst: 2295, total: 15045, locationName: 'Main' });
    expect(bill.lines[0]).toMatchObject({ name: 'PolyMax PLA Black', kg: 10, pricePerKg: 800, amount: 8000 });

    // nothing moves until it is confirmed
    expect(await lineOf(farm, a.id)).toMatchObject({ kgOnHand: 0, pricePerKgLatest: null });
    expect((await board(farm)).kpis.unconfirmedBills).toBe(1);

    // validation
    await farm.post('/filament/bills', { ...body, invoiceNo: 'PM-1042' }).expect(409); // same invoice, same supplier
    await farm.post('/filament/bills', { ...body, invoiceNo: 'X1', lines: [] }).expect(400);
    await farm.post('/filament/bills', { ...body, invoiceNo: 'X2', lines: [{ lineId: a.id, kg: 0, pricePerKg: 800 }] }).expect(400);
    await farm.post('/filament/bills', { ...body, invoiceNo: 'X3', date: 'yesterday' }).expect(400);
    await farm.post('/filament/bills', { ...body, invoiceNo: 'X4', supplierId: a.id }).expect(404);
    await farm.post('/filament/bills', { ...body, invoiceNo: 'X5', lines: [{ lineId: supplier.id, kg: 1, pricePerKg: 1 }] }).expect(404);
    await farm.post('/filament/bills', { ...body, invoiceNo: 'X6', lines: [body.lines[0], body.lines[0]] }).expect(400);

    // editable while unconfirmed: price corrected to 820 -> 8,200 + 4,750 = 12,950; GST 2,331; total 15,281
    const edited = (await farm.patch(`/filament/bills/${bill.id}`, {
      ...body, lines: [{ lineId: a.id, kg: 10, pricePerKg: 820 }, body.lines[1]], gst: 2331,
    }).expect(200)).body;
    expect(edited).toMatchObject({ subtotal: 12950, total: 15281, status: 'uploaded' });

    const confirmed = (await farm.post(`/filament/bills/${bill.id}/confirm`).expect(201)).body;
    expect(confirmed.status).toBe('confirmed');
    expect(confirmed.confirmedAt).toBeTruthy();
    expect(await lineOf(farm, a.id)).toMatchObject({ kgOnHand: 10, spools: 10, pricePerKgLatest: 820, supplierId: supplier.id });
    expect(await lineOf(farm, b.id)).toMatchObject({ kgOnHand: 5, pricePerKgLatest: 950 });
    const moves = (await farm.get(`/filament/moves?lineId=${a.id}`).expect(200)).body;
    expect(moves).toHaveLength(1);
    expect(moves[0]).toMatchObject({ type: 'purchase', kg: 10, refType: 'supplierBill', refId: bill.id });

    // confirmed: view only
    await farm.post(`/filament/bills/${bill.id}/confirm`).expect(409);
    await farm.patch(`/filament/bills/${bill.id}`, body).expect(409);
    await farm.del(`/filament/bills/${bill.id}`).expect(409);
    expect((await farm.get(`/filament/bills/${bill.id}`).expect(200)).body).toMatchObject({ status: 'confirmed', total: 15281 });
    expect(await lineOf(farm, a.id)).toMatchObject({ kgOnHand: 10 }); // the second confirm added nothing
    expect((await board(farm)).kpis.unconfirmedBills).toBe(0);

    // a newer bill moves the latest price; an unconfirmed one can be removed
    const next = (await farm.post('/filament/bills', { supplierId: supplier.id, invoiceNo: 'PM-1101', date: new Date().toISOString(), lines: [{ lineId: a.id, kg: 4, pricePerKg: 900 }] }).expect(201)).body;
    expect(next.total).toBe(3600);
    await farm.post(`/filament/bills/${next.id}/confirm`).expect(201);
    expect(await lineOf(farm, a.id)).toMatchObject({ kgOnHand: 14, pricePerKgLatest: 900 });
    const draft = (await farm.post('/filament/bills', { supplierId: supplier.id, invoiceNo: 'PM-DRAFT', date: new Date().toISOString(), lines: [{ lineId: a.id, kg: 1, pricePerKg: 1 }] }).expect(201)).body;
    await farm.del(`/filament/bills/${draft.id}`).expect(200);
    await farm.get(`/filament/bills/${draft.id}`).expect(404);
    expect((await farm.get('/filament/bills').expect(200)).body.map((x: { invoiceNo: string }) => x.invoiceNo)).toEqual(['PM-1101', 'PM-1042']);

    // usage report: spend from confirmed bills and the ₹ per kg trend, oldest first
    const day = (d: Date) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(d);
    const usage = (await farm.get(`/filament/usage?from=${day(new Date(Date.now() - 5 * DAY))}&to=${day(new Date())}`).expect(200)).body;
    expect(usage.totals.spend).toBe(15281 + 3600);
    const rowA = usage.rows.find((r: { lineId: string }) => r.lineId === a.id);
    expect(rowA.priceTrend.map((p: { pricePerKg: number }) => p.pricePerKg)).toEqual([820, 900]);
    expect(rowA).toMatchObject({ boughtKg: 14, spend: 10 * 820 + 4 * 900 });
  });

  it('spend this month comes from confirmed bills dated this month', async () => {
    const farm = await t.newFarm('Spend');
    const a = await mkLine(farm);
    const supplier = (await farm.post('/filament/suppliers', { name: 'PolyMax Filaments' }).expect(201)).body;
    const mk = async (invoiceNo: string, date: string, confirm: boolean) => {
      const bill = (await farm.post('/filament/bills', { supplierId: supplier.id, invoiceNo, date, lines: [{ lineId: a.id, kg: 2, pricePerKg: 1000 }], gst: 360 }).expect(201)).body;
      if (confirm) await farm.post(`/filament/bills/${bill.id}/confirm`).expect(201);
    };
    await mk('NOW', new Date().toISOString(), true); // 2,360 counts
    await mk('OLD', daysAgo(45), true); // last month or earlier: not counted
    await mk('DRAFT', new Date().toISOString(), false); // not confirmed: not counted
    expect((await board(farm)).kpis).toMatchObject({ spendThisMonth: 2360, unconfirmedBills: 1, kgOnHand: 4 });
  });

  it('count check logs the difference and flags a mismatch over 10%', async () => {
    const farm = await t.newFarm('Count');
    const line = await mkLine(farm);
    await farm.post(`/filament/lines/${line.id}/opening`, { sealedSpools: 10 }).expect(201);
    await farm.post(`/filament/lines/${line.id}/count`, { countedKg: -1 }).expect(400);
    await farm.post(`/filament/lines/${line.id}/count`, {}).expect(400);

    // 9.5 counted against 10: −0.5 kg = 5% off, inside the limit
    const ok = (await farm.post(`/filament/lines/${line.id}/count`, { countedKg: 9.5 }).expect(201)).body;
    expect(ok).toMatchObject({ expectedKg: 10, countedKg: 9.5, diffKg: -0.5, pct: 5, mismatch: false });
    expect(ok.line).toMatchObject({ kgOnHand: 9.5, countMismatch: false, lastCountDiffKg: -0.5 });
    expect(ok.line.lastCountAt).toBeTruthy();

    // 8 counted against 9.5: −1.5 kg = 15.79% off -> mismatch
    const bad = (await farm.post(`/filament/lines/${line.id}/count`, { countedKg: 8 }).expect(201)).body;
    expect(bad).toMatchObject({ expectedKg: 9.5, diffKg: -1.5, pct: 15.79, mismatch: true });
    expect(bad.line).toMatchObject({ kgOnHand: 8, countMismatch: true });
    expect(new Date(bad.line.lastCountAt).getTime()).toBeGreaterThanOrEqual(new Date(ok.line.lastCountAt).getTime());
    expect((await board(farm)).kpis.countMismatchLines).toBe(1);

    const log = (await farm.get(`/filament/moves?lineId=${line.id}`).expect(200)).body;
    expect(log[0]).toMatchObject({ type: 'count_adjust', kg: -1.5, expectedKg: 9.5, refType: 'count' });

    // a count that agrees still updates lastCountAt and clears the flag; exactly 10% is not "over 10%"
    const same = (await farm.post(`/filament/lines/${line.id}/count`, { countedKg: 8 }).expect(201)).body;
    expect(same).toMatchObject({ diffKg: 0, mismatch: false });
    expect(same.line.countMismatch).toBe(false);
    expect(countCheck(10, 9)).toMatchObject({ diffKg: -1, pct: 10, mismatch: false });
    expect(countCheck(10, 11.5)).toMatchObject({ diffKg: 1.5, pct: 15, mismatch: true });
  });

  it('buy rule: on hand < plan + one week of average use + safety %, with the average over 4 weeks', async () => {
    const farm = await t.newFarm('Buy');
    const line = await mkLine(farm); // 1 kg spools, 20% safety
    await farm.post(`/filament/lines/${line.id}/opening`, { sealedSpools: 12 }).expect(201); // +12
    const use = (kg: number, type: string, days: number) =>
      farm.post(`/filament/lines/${line.id}/usage`, { kg, type, at: daysAgo(days) }).expect(201);
    await use(2, 'used', 3);
    await use(1.5, 'used', 10);
    await use(0.5, 'waste', 20);
    await use(5, 'used', 40); // older than 4 weeks: lowers stock but not the average

    // on hand 12 − 2 − 1.5 − 0.5 − 5 = 3 kg
    // average weekly use = (2 + 1.5 + 0.5) / 4 weeks = 1 kg
    // days left = 3 ÷ (1 ÷ 7) = 21
    // buy point = (plan 0 + 1) × 1.2 = 1.2 kg -> 3 is not below it
    let row = await lineOf(farm, line.id);
    expect(row).toMatchObject({ kgOnHand: 3, spools: 3, avgWeeklyUseKg: 1, daysLeft: 21, planNeedKg: 0, buyPointKg: 1.2, buy: false, buyKg: 0, buySpools: 0 });
    expect((await farm.get('/filament/buy-list').expect(200)).body).toEqual([]);

    // use 2 kg more today:
    // on hand 1 kg; average = 6 / 4 = 1.5 kg; days left = 1 ÷ (1.5 ÷ 7) = 4.67 -> 4.7
    // buy point = 1.5 × 1.2 = 1.8 kg -> 1 < 1.8, buy 0.8 kg -> rounded up to 1 spool = 1 kg
    await farm.post(`/filament/lines/${line.id}/usage`, { kg: 2, type: 'used' }).expect(201);
    row = await lineOf(farm, line.id);
    expect(row).toMatchObject({ kgOnHand: 1, avgWeeklyUseKg: 1.5, daysLeft: 4.7, buyPointKg: 1.8, buy: true, buyKg: 1, buySpools: 1 });
    expect((await board(farm)).kpis.linesToBuy).toBe(1);

    const list = (await farm.get('/filament/buy-list').expect(200)).body;
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ locationName: 'Main', totalKg: 1 });
    expect(list[0].groups).toHaveLength(1);
    expect(list[0].groups[0]).toMatchObject({ supplierId: null, totalKg: 1 });
    expect(list[0].groups[0].lines[0]).toMatchObject({ lineId: line.id, buyKg: 1, buySpools: 1 });
    expect(list[0].groups[0].message).toContain('- PolyMax PLA Black: 1 kg (1 × 1 kg spool)');
    expect(list[0].groups[0].message).toContain('Total: 1 kg');
    expect(list[0].groups[0].message).toContain('Buy '); // the farm's own name

    // an archived line drops off the buy list
    await farm.patch(`/filament/lines/${line.id}`, { active: false }).expect(200);
    expect((await farm.get('/filament/buy-list').expect(200)).body).toEqual([]);
    await farm.patch(`/filament/lines/${line.id}`, { active: true }).expect(200);

    // usage report for the default last 30 days: used 2 + 1.5 + 2 = 5.5, waste 0.5, waste % = 0.5 ÷ 6 = 8.3
    const usage = (await farm.get('/filament/usage').expect(200)).body;
    expect(usage.totals).toMatchObject({ usedKg: 5.5, wasteKg: 0.5, wastePct: 8.3 });
    expect(usage.rows).toHaveLength(1);
    expect(usage.rows[0]).toMatchObject({ lineId: line.id, usedKg: 5.5, wasteKg: 0.5, wastePct: 8.3, locationName: 'Main' });
    expect(usage.byLocation).toEqual([expect.objectContaining({ locationName: 'Main', usedKg: 5.5, wasteKg: 0.5 })]);
    expect(usage.days.reduce((s: number, d: { usedKg: number }) => s + d.usedKg, 0)).toBeCloseTo(5.5, 6);
    expect(usage.days.reduce((s: number, d: { wasteKg: number }) => s + d.wasteKg, 0)).toBeCloseTo(0.5, 6);
    // a wider range picks up the 5 kg from 40 days ago
    const day = (d: Date) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(d);
    const wide = (await farm.get(`/filament/usage?from=${day(new Date(Date.now() - 60 * DAY))}&to=${day(new Date())}`).expect(200)).body;
    expect(wide.totals).toMatchObject({ usedKg: 10.5, wasteKg: 0.5 });
    await farm.get('/filament/usage?from=2026-05-10&to=2026-05-01').expect(400);
    await farm.get('/filament/usage?from=10-05-2026').expect(400);

    // dashboard summary: 1 line to buy, 4.7 days left, first move 40 days ago with no count -> count overdue
    const summary = t.app.get(FilamentSummaryService);
    expect(await summary.filamentSummary(farm.tenantId)).toEqual({ linesToBuy: 1, lowestDaysLeft: 4.7, countOverdueLines: 1, unconfirmedBills: 0 });
    await farm.post(`/filament/lines/${line.id}/count`, { countedKg: 1 }).expect(201);
    const supplier = (await farm.post('/filament/suppliers', { name: 'PolyMax Filaments' }).expect(201)).body;
    await farm.post('/filament/bills', { supplierId: supplier.id, invoiceNo: 'B-1', date: new Date().toISOString(), lines: [{ lineId: line.id, kg: 3, pricePerKg: 800 }] }).expect(201);
    expect(await summary.filamentSummary(farm.tenantId)).toEqual({ linesToBuy: 1, lowestDaysLeft: 4.7, countOverdueLines: 0, unconfirmedBills: 1 });
    // the count goes overdue again once the farm's count period (14 days) has passed
    expect((await summary.filamentSummary(farm.tenantId, new Date(Date.now() + 13 * DAY))).countOverdueLines).toBe(0);
    expect((await summary.filamentSummary(farm.tenantId, new Date(Date.now() + 15 * DAY))).countOverdueLines).toBe(1);
    // another farm's summary is untouched
    const other = await t.newFarm('BuyOther');
    expect(await summary.filamentSummary(other.tenantId)).toEqual({ linesToBuy: 0, lowestDaysLeft: null, countOverdueLines: 0, unconfirmedBills: 0 });
  });

  it('buy rule arithmetic with a plan need (worked by hand)', async () => {
    // the Weekly plan sprint will supply this; today it is empty
    expect((await getPlanNeed('000000000000000000000000')).size).toBe(0);
    // plan 6 + week of use 1.5 = 7.5; × 1.2 = 9 kg buy point; on hand 4 -> buy 5 kg = 5 spools of 1 kg
    expect(buyRule({ kgOnHand: 4, planNeedKg: 6, avgWeeklyUseKg: 1.5, safetyPct: 20, spoolKg: 1 }))
      .toEqual({ spools: 4, daysLeft: 18.7, buyPointKg: 9, buy: true, buyKg: 5, buySpools: 5 });
    // same need in 0.75 kg spools: 5 ÷ 0.75 = 6.67 -> 7 spools = 5.25 kg
    expect(buyRule({ kgOnHand: 4, planNeedKg: 6, avgWeeklyUseKg: 1.5, safetyPct: 20, spoolKg: 0.75 }))
      .toMatchObject({ spools: 5, buy: true, buySpools: 7, buyKg: 5.25 });
    // exactly at the buy point is not below it
    expect(buyRule({ kgOnHand: 9, planNeedKg: 6, avgWeeklyUseKg: 1.5, safetyPct: 20, spoolKg: 1 }))
      .toMatchObject({ buy: false, buyKg: 0, buySpools: 0 });
    // an exact number of spools is not rounded up further: point 2.4, on hand 0.4 -> 2 spools
    expect(buyRule({ kgOnHand: 0.4, planNeedKg: 2, avgWeeklyUseKg: 0, safetyPct: 20, spoolKg: 1 }))
      .toMatchObject({ buyPointKg: 2.4, buy: true, buySpools: 2, buyKg: 2, daysLeft: null });
    // nothing planned and nothing used: nothing to buy
    expect(buyRule({ kgOnHand: 0, planNeedKg: 0, avgWeeklyUseKg: 0, safetyPct: 20, spoolKg: 1 }).buy).toBe(false);
  });

  it('with two locations, lines and bills stay with their own location', async () => {
    const farm = await t.newFarm('TwoLoc');
    const main = (await board(farm)).locations[0];
    const locations: Model<object> = t.app.get(getModelToken('Location'));
    const nagpur = await locations.create({ tenantId: farm.tenantId, name: 'Nagpur', city: 'Nagpur' });
    const a = await mkLine(farm); // default location
    const b = await mkLine(farm, { locationId: String(nagpur._id) }); // the same filament at another location is its own line
    expect(a.locationId).toBe(main.id);
    expect(b).toMatchObject({ locationId: String(nagpur._id), locationName: 'Nagpur' });
    expect((await board(farm)).locations.map((l: { name: string }) => l.name)).toEqual(['Main', 'Nagpur']);

    const supplier = (await farm.post('/filament/suppliers', { name: 'PolyMax Filaments' }).expect(201)).body;
    const bill = { supplierId: supplier.id, invoiceNo: 'N-1', date: new Date().toISOString(), locationId: String(nagpur._id) };
    // stock is bought per location, never moved between them
    await farm.post('/filament/bills', { ...bill, lines: [{ lineId: a.id, kg: 2, pricePerKg: 800 }] }).expect(400);
    const ok = (await farm.post('/filament/bills', { ...bill, lines: [{ lineId: b.id, kg: 2, pricePerKg: 800 }] }).expect(201)).body;
    expect(ok.locationName).toBe('Nagpur');
    await farm.post(`/filament/bills/${ok.id}/confirm`).expect(201);
    expect(await lineOf(farm, a.id)).toMatchObject({ kgOnHand: 0, pricePerKgLatest: null });
    expect(await lineOf(farm, b.id)).toMatchObject({ kgOnHand: 2, pricePerKgLatest: 800 });

    // buy list is split per location, and names the supplier the line was last bought from
    await farm.post(`/filament/lines/${b.id}/usage`, { kg: 1.9, type: 'used' }).expect(201);
    const list = (await farm.get('/filament/buy-list').expect(200)).body;
    expect(list).toHaveLength(1);
    expect(list[0].locationName).toBe('Nagpur');
    expect(list[0].groups[0]).toMatchObject({ supplierName: 'PolyMax Filaments', leadTimeDays: 7 });
    expect(list[0].groups[0].message).toMatch(/^Hi PolyMax Filaments, please send this filament to .*\(Nagpur, Nagpur\):/);
  });

  it('roles: owner, manager and operator edit; accountant views; packer has no access', async () => {
    const farm = await t.newFarm('Roles');
    const line = await mkLine(farm);
    const supplier = (await farm.post('/filament/suppliers', { name: 'PolyMax Filaments' }).expect(201)).body;
    const billBody = (invoiceNo: string) => ({ supplierId: supplier.id, invoiceNo, date: new Date().toISOString(), lines: [{ lineId: line.id, kg: 1, pricePerKg: 800 }] });
    const bill = (await farm.post('/filament/bills', billBody('R-1')).expect(201)).body;

    for (const role of ['manager', 'operator'] as const) {
      const who = await farm.member(role);
      await who.get('/filament').expect(200);
      const own = await mkLine(who, { colour: `Colour ${role}` });
      await who.patch(`/filament/lines/${own.id}`, { safetyPct: 30 }).expect(200);
      await who.post(`/filament/lines/${own.id}/opening`, { sealedSpools: 2 }).expect(201);
      await who.post(`/filament/lines/${own.id}/count`, { countedKg: 2 }).expect(201);
      await who.post(`/filament/lines/${own.id}/usage`, { kg: 0.1, type: 'used' }).expect(201);
      await who.post('/filament/suppliers', { name: `Supplier ${role}` }).expect(201);
      const b = (await who.post('/filament/bills', billBody(`R-${role}`)).expect(201)).body;
      await who.post(`/filament/bills/${b.id}/confirm`).expect(201);
    }

    const accountant = await farm.member('accountant');
    for (const path of ['/filament', '/filament/buy-list', '/filament/bills', `/filament/bills/${bill.id}`, '/filament/suppliers', '/filament/usage', '/filament/moves']) {
      await accountant.get(path).expect(200);
    }
    await accountant.post('/filament/lines', { material: 'PLA', colour: 'Red' }).expect(403);
    await accountant.patch(`/filament/lines/${line.id}`, { safetyPct: 5 }).expect(403);
    await accountant.post(`/filament/lines/${line.id}/opening`, { sealedSpools: 1 }).expect(403);
    await accountant.post(`/filament/lines/${line.id}/count`, { countedKg: 1 }).expect(403);
    await accountant.post(`/filament/lines/${line.id}/usage`, { kg: 1, type: 'used' }).expect(403);
    await accountant.post('/filament/suppliers', { name: 'Nope Co' }).expect(403);
    await accountant.patch(`/filament/suppliers/${supplier.id}`, { name: 'Nope Co' }).expect(403);
    await accountant.post('/filament/bills', billBody('R-acc')).expect(403);
    await accountant.patch(`/filament/bills/${bill.id}`, billBody('R-1')).expect(403);
    await accountant.post(`/filament/bills/${bill.id}/confirm`).expect(403);
    await accountant.del(`/filament/bills/${bill.id}`).expect(403);

    const packer = await farm.member('packer');
    for (const path of ['/filament', '/filament/buy-list', '/filament/bills', `/filament/bills/${bill.id}`, '/filament/suppliers', '/filament/usage', '/filament/moves']) {
      await packer.get(path).expect(403);
    }
    await packer.post('/filament/lines', { material: 'PLA', colour: 'Red' }).expect(403);
    await packer.post(`/filament/lines/${line.id}/usage`, { kg: 1, type: 'used' }).expect(403);
    await packer.post(`/filament/bills/${bill.id}/confirm`).expect(403);

    await t.http().get('/api/filament').expect(401);
    const admin = await t.superAdmin();
    await admin.get('/filament').expect(403);
  });

  it('module gate: everything is refused when Filament is switched off', async () => {
    const admin = await t.superAdmin();
    const farm = await t.newFarm('Gate');
    const line = await mkLine(farm);
    await admin.patch(`/admin/tenants/${farm.tenantId}`, { modules: ['orders'] }).expect(200);
    for (const path of ['/filament', '/filament/buy-list', '/filament/bills', '/filament/suppliers', '/filament/usage', '/filament/moves']) {
      await farm.get(path).expect(403);
    }
    await farm.post('/filament/lines', { material: 'PLA', colour: 'Red' }).expect(403);
    await farm.post(`/filament/lines/${line.id}/usage`, { kg: 1, type: 'used' }).expect(403);
    await farm.post('/filament/suppliers', { name: 'Nope Co' }).expect(403);
    await admin.patch(`/admin/tenants/${farm.tenantId}`, { modules: ['orders', 'filament'] }).expect(200);
    await farm.get('/filament').expect(200);
  });

  it('keeps farms apart', async () => {
    const a = await t.newFarm('IsoA');
    const b = await t.newFarm('IsoB');
    const line = await mkLine(a);
    await a.post(`/filament/lines/${line.id}/opening`, { sealedSpools: 5 }).expect(201);
    const supplier = (await a.post('/filament/suppliers', { name: 'PolyMax Filaments' }).expect(201)).body;
    const bill = (await a.post('/filament/bills', { supplierId: supplier.id, invoiceNo: 'A-1', date: new Date().toISOString(), lines: [{ lineId: line.id, kg: 1, pricePerKg: 800 }] }).expect(201)).body;
    const aLocation = (await board(a)).locations[0].id;

    const bBoard = await board(b);
    expect(bBoard.lines).toEqual([]);
    expect(bBoard.kpis.kgOnHand).toBe(0);
    expect(bBoard.locations[0].id).not.toBe(aLocation);
    expect((await b.get('/filament/suppliers').expect(200)).body).toEqual([]);
    expect((await b.get('/filament/bills').expect(200)).body).toEqual([]);
    expect((await b.get('/filament/moves').expect(200)).body).toEqual([]);
    expect((await b.get(`/filament/moves?lineId=${line.id}`).expect(200)).body).toEqual([]);
    expect((await b.get('/filament/buy-list').expect(200)).body).toEqual([]);
    expect((await b.get('/filament/usage').expect(200)).body.rows).toEqual([]);

    await b.patch(`/filament/lines/${line.id}`, { safetyPct: 1 }).expect(404);
    await b.post(`/filament/lines/${line.id}/opening`, { sealedSpools: 1 }).expect(404);
    await b.post(`/filament/lines/${line.id}/count`, { countedKg: 0 }).expect(404);
    await b.post(`/filament/lines/${line.id}/usage`, { kg: 1, type: 'used' }).expect(404);
    await b.patch(`/filament/suppliers/${supplier.id}`, { name: 'Taken over' }).expect(404);
    await b.get(`/filament/bills/${bill.id}`).expect(404);
    await b.post(`/filament/bills/${bill.id}/confirm`).expect(404);
    await b.del(`/filament/bills/${bill.id}`).expect(404);
    await b.post('/filament/lines', { material: 'PLA', colour: 'Red', locationId: aLocation }).expect(404);

    // B cannot build a bill out of A's supplier or A's line, and a tenantId in the body is ignored
    const bLine = await mkLine(b);
    const bSupplier = (await b.post('/filament/suppliers', { name: 'PolyMax Filaments', tenantId: a.tenantId }).expect(201)).body;
    const base = { invoiceNo: 'B-1', date: new Date().toISOString() };
    await b.post('/filament/bills', { ...base, supplierId: supplier.id, lines: [{ lineId: bLine.id, kg: 1, pricePerKg: 1 }] }).expect(404);
    await b.post('/filament/bills', { ...base, supplierId: bSupplier.id, lines: [{ lineId: line.id, kg: 1, pricePerKg: 1 }] }).expect(404);
    expect((await a.get('/filament/suppliers').expect(200)).body).toHaveLength(1);
    expect((await b.get('/filament/suppliers').expect(200)).body).toHaveLength(1);

    // A is untouched
    expect(await lineOf(a, line.id)).toMatchObject({ kgOnHand: 5, safetyPct: 20 });
    expect((await a.get(`/filament/bills/${bill.id}`).expect(200)).body.status).toBe('uploaded');
  });

  it('reading a bill PDF is a named, unimplemented boundary', async () => {
    await expect(readBillLinesFromPdf(Buffer.from(''))).rejects.toThrow(/not built yet/i);
  });
});
