import { getModelToken } from '@nestjs/mongoose';
import type { Model } from 'mongoose';
import { Types } from 'mongoose';
import { NextJobService } from '../src/calendar/calendar.next-job.js';
import {
  NO_RESTOCK_SOURCE,
  type RestockSource,
  type ShelfHarvest,
  getRestockSource,
  nextJobFor,
  planFilamentNeed,
  planFilamentNeedByLine,
  setRestockSource,
} from '../src/plan/plan.hooks.js';
import { PrintingService } from '../src/plan/plan.printing.js';
import { PlanService } from '../src/plan/plan.service.js';
import { PlanSummaryService } from '../src/plan/plan.summary.js';
import { bootApp } from './helpers.js';

type Harness = Awaited<ReturnType<typeof bootApp>>;
type Farm = Awaited<ReturnType<Harness['newFarm']>>;
type Caller = Pick<Farm, 'get' | 'post' | 'put' | 'patch' | 'del'>;

const DAY = 864e5;
const plus = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);
const MIN = 60_000;

/** Sprint 7: item print profiles, the weekly plan, the job log and harvest. */
describe('weekly plan, print profiles, job log and harvest', () => {
  let t: Harness;
  let today: string;
  let week: string;
  let plan: PlanService;
  let printing: PrintingService;
  let summary: PlanSummaryService;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const model = (name: string) => t.app.get<Model<any>>(getModelToken(name), { strict: false });
  const oid = (id: string) => new Types.ObjectId(id);

  beforeAll(async () => {
    t = await bootApp();
    plan = t.app.get(PlanService, { strict: false });
    printing = t.app.get(PrintingService, { strict: false });
    summary = t.app.get(PlanSummaryService, { strict: false });
    const probe = await t.newFarm('Probe');
    today = (await probe.get('/orders/meta').expect(200)).body.today;
    week = (await probe.get('/plan').expect(200)).body.week;
  }, 120_000);
  afterAll(async () => { await t.close(); });

  /* ---------- builders ---------- */
  const mkClient = async (farm: Caller, name = 'Orbit Toys') => (await farm.post('/clients', { name }).expect(201)).body;
  const mkItem = async (farm: Caller, name = 'Ring Stand', extra: object = {}) => (await farm.post('/items', { name, ...extra }).expect(201)).body;
  const mkPrinter = async (farm: Caller, name: string, extra: object = {}) =>
    (await farm.post('/printers', { name, brand: 'Bambu Lab', model: 'P1S', ...extra }).expect(201)).body.id as string;
  const mkProfile = async (farm: Caller, itemId: string, extra: object = {}) =>
    (await farm.put('/plan/profiles', {
      itemId, piecesPerPlate: 12, minutesPerPlate: 60, gramsPerPiece: 20, filamentLine: { material: 'PLA', brand: 'PolyMax', colour: 'Black' }, ...extra,
    }).expect(200)).body;
  const mkOrder = async (farm: Caller, clientId: string, itemId: string, qty: number, extra: object = {}) =>
    (await farm.post('/orders', { clientId, dueDate: plus(today, 20), lines: [{ itemId, qty }], ...extra }).expect(201)).body;
  const overview = async (farm: Caller, w?: string) => (await farm.get(`/plan${w ? `?week=${w}` : ''}`).expect(200)).body;
  const allRows = (o: { printers: { rows: Row[] }[] }) => o.printers.flatMap((p) => p.rows);
  interface Row { id: string; printerId: string; item: string; plates: number; pieces: number; estHours: number; printedPieces: number; status: string; locked: boolean; carriedCount: number; carriedFlag: boolean; eveningStart: boolean; why: string[]; allocations: { orderRef: string; qty: number; printed: number; late: boolean; kind: string }[] }
  const generate = async (farm: Caller, body: object = {}) => (await farm.post('/plan/generate', body).expect(201)).body;
  const publish = (farm: Caller, id: string) => farm.post(`/plan/weeks/${id}/publish`);
  const getOrder = async (farm: Caller, id: string) => (await farm.get(`/orders/${id}`).expect(200)).body;

  /** A farm with a client, an item with a profile, one printer and one open order; nothing planned yet. */
  async function ready(name: string, qty = 24) {
    const farm = await t.newFarm(name);
    const client = await mkClient(farm);
    const ring = await mkItem(farm);
    await mkProfile(farm, ring.id);
    const p1 = await mkPrinter(farm, 'P1S-1');
    const order = await mkOrder(farm, client.id, ring.id, qty);
    return { farm, client, ring, p1, order, tenant: oid(farm.tenantId) };
  }
  /** Generate + publish in one go. */
  async function published(farm: Caller) {
    const g = await generate(farm);
    await publish(farm, g.id).expect(201);
    return overview(farm);
  }
  /** Runs one job on a manual printer through the watcher: started, then finished or failed. */
  async function runJob(farm: Farm, printerId: string, jobName: string, opts: { end?: 'harvest' | 'failed'; minutes?: number; ago?: number } = {}) {
    const minutes = opts.minutes ?? 60;
    const end = Date.now() - (opts.ago ?? 5) * MIN;
    await farm.post(`/printers/${printerId}/state`, { state: 'printing', jobName }).expect(201);
    await printing.tick(new Date(end - minutes * MIN), farm.tenantId);
    await farm.post(`/printers/${printerId}/state`, { state: opts.end ?? 'harvest' }).expect(201);
    await printing.tick(new Date(end), farm.tenantId);
    const jobs = (await farm.get(`/printing/jobs?printerId=${printerId}`).expect(200)).body;
    return jobs[0];
  }

  /* ================= item print profiles ================= */

  it('print profiles: one per item and variant, entered once', async () => {
    const farm = await t.newFarm('Profiles');
    const ring = await mkItem(farm);
    const dragon = await mkItem(farm, 'Desk Dragon', { variants: ['Black', 'White'] });
    await mkPrinter(farm, 'X1C-1', { model: 'X1C', hasAMS: true });

    let list = (await farm.get('/plan/profiles').expect(200)).body;
    expect(list.rows.map((r: { item: string; variant: string }) => `${r.item}|${r.variant}`)).toEqual(['Desk Dragon|Black', 'Desk Dragon|White', 'Ring Stand|']);
    expect(list).toMatchObject({ missing: 3, models: ['X1C'], canEdit: true });
    expect(list.rows.every((r: { profile: unknown }) => r.profile === null)).toBe(true);

    const saved = await mkProfile(farm, ring.id, { needsAMS: true, allowedModels: ['X1C', ' X1C ', ''], multiColour: [{ colour: 'White', grams: 4 }] });
    expect(saved).toMatchObject({
      itemId: ring.id, variant: '', piecesPerPlate: 12, minutesPerPlate: 60, minutesPerPlateStart: 60, minutesSamples: 0, gramsPerPiece: 20,
      filamentLine: { material: 'PLA', brand: 'PolyMax', colour: 'Black' }, needsAMS: true, allowedModels: ['X1C'],
    });
    expect(saved.multiColour).toEqual([{ material: '', brand: '', colour: 'White', grams: 4 }]);

    // a variant is matched case-insensitively and stored as the catalog spells it
    expect((await mkProfile(farm, dragon.id, { variant: 'black', piecesPerPlate: 6 })).variant).toBe('Black');
    // saving again updates the same profile: still one per item and variant
    expect((await mkProfile(farm, ring.id, { piecesPerPlate: 10 })).id).toBe(saved.id);
    expect(await model('ItemProfile').countDocuments({ tenantId: oid(farm.tenantId) })).toBe(2);

    list = (await farm.get('/plan/profiles').expect(200)).body;
    expect(list.missing).toBe(1); // Desk Dragon White
    expect(list.rows.find((r: { item: string }) => r.item === 'Ring Stand').profile.piecesPerPlate).toBe(10);

    // an item-wide profile covers variants without their own
    await mkProfile(farm, dragon.id, { piecesPerPlate: 4 });
    list = (await farm.get('/plan/profiles').expect(200)).body;
    expect(list.missing).toBe(0);
    expect(list.rows.find((r: { variant: string }) => r.variant === 'White')).toMatchObject({ profile: null, inherited: { piecesPerPlate: 4 } });
  });

  it('rejects bad profile input', async () => {
    const farm = await t.newFarm('ProfileValidation');
    const ring = await mkItem(farm);
    const ok = { itemId: ring.id, piecesPerPlate: 12, minutesPerPlate: 60 };
    await farm.put('/plan/profiles', { ...ok, piecesPerPlate: 0 }).expect(400);
    await farm.put('/plan/profiles', { ...ok, piecesPerPlate: 1.5 }).expect(400);
    await farm.put('/plan/profiles', { ...ok, minutesPerPlate: 0 }).expect(400);
    await farm.put('/plan/profiles', { ...ok, gramsPerPiece: -1 }).expect(400);
    await farm.put('/plan/profiles', { piecesPerPlate: 12, minutesPerPlate: 60 }).expect(400);
    await farm.put('/plan/profiles', { ...ok, itemId: 'nope' }).expect(400);
    await farm.put('/plan/profiles', { ...ok, itemId: new Types.ObjectId().toString() }).expect(404);
    await farm.put('/plan/profiles', { ...ok, variant: 'Pink' }).expect(400);
    await farm.put('/plan/profiles', { ...ok, multiColour: [{ grams: 2 }] }).expect(400);
    await farm.put('/plan/profiles', { ...ok, gramsPerPiece: 5, multiColour: [{ colour: 'White', grams: 9 }] }).expect(400); // more than the whole piece
    await farm.put('/plan/profiles', ok).expect(200);
  });

  /* ================= generate, adjust, publish ================= */

  it('a new farm sees empty states, not a broken plan', async () => {
    const farm = await t.newFarm('Empty');
    const o = await overview(farm);
    expect(o).toMatchObject({ week, currentWeek: week, showing: null, draft: null, published: null, printers: [], notFit: [], atRisk: [], canEdit: true, multiLocation: false });
    expect(o.setup).toMatchObject({ printers: 0, openOrders: 0, itemsWithoutProfile: 0 });
    expect(o.kpis).toMatchObject({ capacityUsedPct: 0, atRisk: 0, notFit: 0, unconfirmedHarvests: 0 });
    // generating with nothing to plan still works and says so
    const g = await generate(farm);
    expect(g).toMatchObject({ rows: 0, notFit: 0, atRisk: 0, capacityUsedPct: 0 });
    expect((await farm.get('/printing/jobs').expect(200)).body).toEqual([]);
    expect((await farm.get('/printing/harvest').expect(200)).body).toMatchObject({ ready: [], unconfirmed: [], failed: [], recent: [] });
  });

  it('generates a draft, adjusts it and publishes; only one plan is published per week', async () => {
    const { farm, order, p1, ring, tenant } = await ready('Flow', 30);
    const p2 = await mkPrinter(farm, 'P1S-2');
    const before = await overview(farm);
    expect(before.setup).toMatchObject({ printers: 2, openOrders: 1, notOnPlanOrders: 1, itemsWithoutProfile: 0 });

    const g = await generate(farm);
    expect(g).toMatchObject({ rows: 1, notFit: 0, atRisk: 0 });
    let o = await overview(farm);
    expect(o).toMatchObject({ showing: 'draft', published: null });
    expect(o.draft).toMatchObject({ id: g.id, status: 'draft', generatedBy: expect.stringContaining('Owner') });
    const row = allRows(o)[0];
    // 30 pieces at 12 a plate and 60 minutes a plate
    expect(row).toMatchObject({ printerId: p1, item: 'Ring Stand', plates: 3, pieces: 30, estHours: 3, printedPieces: 0, status: 'planned', locked: false, eveningStart: false });
    expect(row.allocations).toEqual([expect.objectContaining({ kind: 'order', orderRef: order.ref, client: 'Orbit Toys', qty: 30, printed: 0, late: false })]);
    expect(row.why.join(' ')).toContain('Uses P1S-1');
    expect(o.kpis.plannedPieces).toBe(30);
    expect(o.kpis.capacityUsedPct).toBeGreaterThan(0);
    // a draft is not the live plan: nothing is "next" on a printer yet
    expect(await nextJobFor(farm.tenantId, p1)).toBeNull();

    // adjust: more plates, move to the other printer, lock
    await farm.patch(`/plan/rows/${row.id}`, { plates: 2 }).expect(200);
    expect(allRows(await overview(farm))[0]).toMatchObject({ plates: 2, pieces: 24, estHours: 2 });
    await farm.patch(`/plan/rows/${row.id}`, { plates: 4, printerId: p2, locked: true }).expect(200);
    o = await overview(farm);
    expect(allRows(o)[0]).toMatchObject({ printerId: p2, plates: 4, pieces: 24, estHours: 4, locked: true }); // the 6 pieces given up wait for a re-plan
    expect(o.printers.find((p: { id: string }) => p.id === p2).plannedHours).toBe(4);
    await farm.patch(`/plan/rows/${row.id}`, { plates: 0 }).expect(400);
    await farm.patch(`/plan/rows/${row.id}`, { printerId: 'x' }).expect(400);
    await farm.patch(`/plan/rows/${row.id}`, { printerId: new Types.ObjectId().toString() }).expect(404);
    await farm.patch(`/plan/rows/${new Types.ObjectId()}`, { locked: true }).expect(404);

    // a printer that cannot print the item is refused
    await farm.put('/plan/profiles', { itemId: ring.id, piecesPerPlate: 12, minutesPerPlate: 60, needsAMS: true }).expect(200);
    const res = await farm.patch(`/plan/rows/${row.id}`, { printerId: p1 }).expect(400);
    expect(res.body.message).toContain('needs AMS');
    await mkProfile(farm, ring.id);

    // publish
    const pub = await publish(farm, g.id).expect(201);
    expect(pub.body.ok).toBe(true);
    await publish(farm, g.id).expect(400);
    await publish(farm, new Types.ObjectId().toString()).expect(404);
    o = await overview(farm);
    expect(o).toMatchObject({ showing: 'published', draft: null });
    expect(o.published).toMatchObject({ id: g.id, status: 'published', publishedBy: expect.stringContaining('Owner') });
    expect(o.setup.notOnPlanOrders).toBe(0);
    // a published plan cannot be discarded
    await farm.del(`/plan/weeks/${g.id}`).expect(400);

    // re-plan: a new draft; the published plan stays live until the draft is published
    const g2 = await generate(farm);
    o = await overview(farm);
    expect(o).toMatchObject({ showing: 'draft' });
    expect(o.published.id).toBe(g.id);
    expect(o.draft.id).toBe(g2.id);
    // a second re-plan replaces the draft instead of piling drafts up
    const g3 = await generate(farm);
    expect(await model('PlanWeek').countDocuments({ tenantId: tenant, status: 'draft' })).toBe(1);
    await publish(farm, g2.id).expect(404);
    await publish(farm, g3.id).expect(201);
    expect(await model('PlanWeek').countDocuments({ tenantId: tenant, weekStart: new Date(`${week}T00:00:00Z`), status: 'published' })).toBe(1);
    expect(await model('PlanWeek').countDocuments({ tenantId: tenant, status: 'superseded' })).toBe(1);
    // rows of a superseded plan can no longer be edited
    await farm.patch(`/plan/rows/${row.id}`, { locked: false }).expect(400);

    // a draft can be discarded
    const g4 = await generate(farm);
    await farm.del(`/plan/weeks/${g4.id}`).expect(200);
    expect((await overview(farm)).draft).toBeNull();
  });

  it('publishing a plan puts its orders in production; an order a re-plan drops goes back to open', async () => {
    const { farm, client, ring, order } = await ready('Status', 24);
    const vase = await mkItem(farm, 'Vase'); // no print profile, so the plan cannot place it
    const unplanned = await mkOrder(farm, client.id, vase.id, 5);
    const status = async (id: string) => (await getOrder(farm, id)).status;
    expect(await status(order.id)).toBe('open');

    // a draft changes nothing
    const g = await generate(farm);
    expect(g).toMatchObject({ rows: 1, notFit: 1 });
    expect(await status(order.id)).toBe('open');

    await publish(farm, g.id).expect(201);
    expect(await status(order.id)).toBe('in_production');
    expect(await status(unplanned.id)).toBe('open'); // not on the plan

    // the item can no longer be printed (needs AMS, the printer has none): the re-plan drops the order
    await mkProfile(farm, ring.id, { needsAMS: true });
    const g2 = await generate(farm);
    expect(g2).toMatchObject({ rows: 0, notFit: 2 });
    expect(await status(order.id)).toBe('in_production'); // the published plan is still the live one
    await publish(farm, g2.id).expect(201);
    expect(await status(order.id)).toBe('open');
    expect(await status(unplanned.id)).toBe('open');

    // back on the plan with the next re-plan
    await mkProfile(farm, ring.id);
    await published(farm);
    expect(await status(order.id)).toBe('in_production');
  });

  it('locked rows survive a re-plan; unlocked rows are planned afresh', async () => {
    const { farm, client, p1 } = await ready('Locked', 24);
    const p2 = await mkPrinter(farm, 'P1S-2');
    const dragon = await mkItem(farm, 'Desk Dragon');
    await mkProfile(farm, dragon.id, { filamentLine: { material: 'PLA', brand: 'PolyMax', colour: 'White' } });
    await mkOrder(farm, client.id, dragon.id, 12);
    const o = await published(farm);
    const ringRow = allRows(o).find((r) => r.item === 'Ring Stand')!;
    const dragonRow = allRows(o).find((r) => r.item === 'Desk Dragon')!;
    expect(ringRow.printerId).toBe(p1);
    expect(dragonRow.printerId).toBe(p2); // most free hours

    // lock the ring row on the other printer with one plate; the generator would never choose that
    await farm.patch(`/plan/rows/${ringRow.id}`, { printerId: p2, plates: 1, locked: true }).expect(200);
    const g = await generate(farm);
    const draft = await overview(farm);
    const locked = allRows(draft).filter((r) => r.locked);
    expect(locked).toHaveLength(1);
    expect(locked[0]).toMatchObject({ item: 'Ring Stand', printerId: p2, plates: 1, pieces: 12, locked: true });
    // the 12 ring pieces the locked row does not cover are planned again; nothing is planned twice
    const ringRows = allRows(draft).filter((r) => r.item === 'Ring Stand');
    expect(ringRows.reduce((s, r) => s + r.pieces, 0)).toBe(24);
    expect(allRows(draft).filter((r) => r.item === 'Desk Dragon').reduce((s, r) => s + r.pieces, 0)).toBe(12);
    await publish(farm, g.id).expect(201);

    // unlock, re-plan: the row is free to move back
    const lockedNow = allRows(await overview(farm)).find((r) => r.locked)!;
    await farm.patch(`/plan/rows/${lockedNow.id}`, { locked: false }).expect(200);
    await generate(farm);
    expect(allRows(await overview(farm)).some((r) => r.locked)).toBe(false);
  });

  it('a locked row on a deleted or out-of-service printer does not cover its pieces on re-plan', async () => {
    for (const how of ['deleted', 'out of service'] as const) {
      const { farm, p1 } = await ready(`Gone ${how}`, 24);
      const o = await published(farm);
      const row = allRows(o)[0];
      expect(row.printerId).toBe(p1);
      await farm.patch(`/plan/rows/${row.id}`, { locked: true }).expect(200);
      const p2 = await mkPrinter(farm, 'P1S-2');
      if (how === 'deleted') await farm.del(`/printers/${p1}`).expect(200);
      else await farm.patch(`/printers/${p1}`, { active: false }).expect(200);

      const g = await generate(farm);
      const rows = allRows(await overview(farm));
      expect(rows.map((r) => [r.printerId, r.pieces, r.locked])).toEqual([[p2, 24, false]]);
      expect(rows[0].why.join(' ')).toContain(`24 pieces were locked on P1S-1, which ${how === 'deleted' ? 'has been deleted' : 'is out of service'}`);
      expect(await model('PlanRow').countDocuments({ weekId: oid(g.id), printerId: oid(p1) })).toBe(0);

      // no printer left at all: it is listed as not fitting, with the reason
      await farm.del(`/printers/${p2}`).expect(200);
      await generate(farm);
      expect((await overview(farm)).notFit).toMatchObject([{ qty: 24, code: 'no_printer' }]);
    }
  });

  it("puts items with no profile on Doesn't fit with \"Add print profile\"", async () => {
    const farm = await t.newFarm('NoProfile');
    const client = await mkClient(farm);
    const ring = await mkItem(farm);
    await mkPrinter(farm, 'P1S-1');
    const order = await mkOrder(farm, client.id, ring.id, 10);
    expect((await overview(farm)).setup.itemsWithoutProfile).toBe(1);
    const g = await generate(farm);
    expect(g).toMatchObject({ rows: 0, notFit: 1 });
    const o = await overview(farm);
    expect(o.notFit).toEqual([
      expect.objectContaining({ kind: 'order', itemName: 'Ring Stand', qty: 10, code: 'profile', fix: 'Add print profile', orderRef: order.ref, client: 'Orbit Toys' }),
    ]);
    expect(o.kpis.notFit).toBe(1);
    // once the profile is entered a re-plan places it
    await mkProfile(farm, ring.id);
    expect(await generate(farm)).toMatchObject({ rows: 1, notFit: 0 });
  });

  it('pieces already printed are not planned again (demand = ordered − printed)', async () => {
    const { farm, order } = await ready('Demand', 30);
    await farm.post(`/order-lines/${order.lines[0].id}/harvests`, { good: 18 }).expect(201);
    await generate(farm);
    const row = allRows(await overview(farm))[0];
    expect(row).toMatchObject({ plates: 1, pieces: 12 });
  });

  it("the spec's Pune / Nagpur example through the API, with at-risk orders", async () => {
    const farm = await t.newFarm('TwoSites');
    const client = await mkClient(farm);
    const ring = await mkItem(farm);
    await mkProfile(farm, ring.id);
    await farm.get('/orders/meta').expect(200); // makes the default location
    const tenantId = oid(farm.tenantId);
    await model('Location').updateOne({ tenantId, isDefault: true }, { $set: { name: 'Pune', deliveryDays: 1, packingBufferDays: 1 } });
    await model('Location').create({ tenantId, name: 'Nagpur', deliveryDays: 8, packingBufferDays: 1, courier: 'shiprocket', autoDelivered: false });
    const pune = await mkPrinter(farm, 'PUN-1', { location: 'pune' }); // matched by name, any case
    await mkPrinter(farm, 'NGP-1', { location: 'Nagpur' });
    await mkPrinter(farm, 'NGP-2', { location: 'Nagpur' });

    // due in 3 days: from Nagpur the latest start was 6 days ago; from Pune it is tomorrow
    const due = plus(today, 3);
    const order = await mkOrder(farm, client.id, ring.id, 12, { dueDate: due });
    await generate(farm);
    let o = await overview(farm);
    expect(o.multiLocation).toBe(true);
    const row = allRows(o)[0];
    expect(row.printerId).toBe(pune);
    expect(row.allocations[0].late).toBe(false);
    expect(row.why.join(' ')).toMatch(/from Nagpur: .* − 8 − 1 = latest start .*, already late/);
    expect(row.why.join(' ')).toMatch(/from Pune: .* − 1 − 1 = latest start .*, fits/);
    expect(o.atRisk).toEqual([]);
    expect(o.printers.find((p: { id: string }) => p.id === pune).location).toBe('Pune');

    // an order already past due cannot make it from anywhere: at risk, with the reason
    const lateOrder = await mkOrder(farm, client.id, ring.id, 12, { orderDate: plus(today, -10), dueDate: plus(today, -1) });
    await generate(farm);
    o = await overview(farm);
    expect(o.atRisk).toHaveLength(1);
    expect(o.atRisk[0]).toMatchObject({ orderId: lateOrder.id, orderRef: lateOrder.ref, client: 'Orbit Toys', dueDate: plus(today, -1) });
    expect(o.atRisk[0].text).toMatch(/^Won't make \d+ \w{3}$/);
    expect(o.atRisk[0].reason).toContain('Latest start was');
    expect(o.kpis.atRisk).toBe(1);
    // overdue work jumps the queue and still goes to the faster location
    const rows = allRows(o);
    expect(rows).toHaveLength(1); // both orders share the one Pune row
    expect(rows[0].printerId).toBe(pune);
    expect(rows[0].allocations.map((a) => a.orderRef)).toEqual([lateOrder.ref, order.ref]);
    expect(rows[0].allocations.map((a) => a.late)).toEqual([true, false]);
  });

  it('capacity: 16 hours a day by default, then learned from 4 weeks of jobs', async () => {
    const { farm, p1, tenant } = await ready('Capacity');
    const p2 = await mkPrinter(farm, 'P1S-2');
    const next = plus(week, 7);
    await generate(farm, { week: next });
    let o = await overview(farm, next);
    expect(o.printers.map((p: { capacityHours: number; capacityLearned: boolean }) => [p.capacityHours, p.capacityLearned])).toEqual([[112, false], [112, false]]);

    // P1S-1 has five weeks of history: 40 busy hours in each of the last four weeks
    const nextStart = Date.parse(`${next}T00:00:00Z`);
    const job = (daysBefore: number, minutes: number) => ({
      tenantId: tenant, printerId: oid(p1), jobName: 'old.3mf', startedAt: new Date(nextStart - daysBefore * DAY), endedAt: new Date(nextStart - daysBefore * DAY + minutes * MIN),
      minutes, result: 'done', harvestedAt: new Date(), good: 1, bad: 0,
    });
    await model('PrintJob').insertMany([job(34, 600), job(26, 2400), job(19, 2400), job(12, 2400), job(5, 2400)]);
    await generate(farm, { week: next });
    o = await overview(farm, next);
    expect(o.printers.find((p: { id: string }) => p.id === p1)).toMatchObject({ capacityHours: 40, capacityLearned: true });
    expect(o.printers.find((p: { id: string }) => p.id === p2)).toMatchObject({ capacityHours: 112, capacityLearned: false });
    // rule 5 now sees P1S-2 as the printer with the most free hours
    expect(allRows(o)[0].printerId).toBe(p2);
  });

  it('refuses bad weeks', async () => {
    const { farm } = await ready('Weeks');
    await farm.post('/plan/generate', { week: 'next' }).expect(400);
    await farm.post('/plan/generate', { week: plus(week, 1) }).expect(400); // a Tuesday
    await farm.post('/plan/generate', { week: plus(week, -7) }).expect(400); // the past
    await farm.post('/plan/generate', { week: plus(week, 70) }).expect(400);
    await farm.get(`/plan?week=${plus(week, 2)}`).expect(400);
    expect((await overview(farm, plus(week, -7))).isPast).toBe(true);
  });

  it('carries over what was not printed and flags it after two weeks', async () => {
    const { farm, tenant } = await ready('Carry', 24);
    const monday = (n: number) => new Date(Date.parse(`${plus(week, 7 * n)}T06:00:00Z`));
    const userId = farm.userId;
    const rowsOf = async (weekId: string) => model('PlanRow').find({ tenantId: tenant, weekId: oid(weekId) }).lean();

    const w0 = await plan.generate(tenant, userId, week, monday(0));
    await plan.publish(tenant, userId, w0.id, monday(0));
    expect((await rowsOf(w0.id))[0]).toMatchObject({ carriedCount: 0, status: 'planned' });

    // nothing was printed: next Monday's plan carries it
    const w1 = await plan.generate(tenant, userId, plus(week, 7), monday(1));
    expect(w1.rows[0]).toMatchObject({ carriedCount: 1, pieces: 24 });
    await plan.publish(tenant, userId, w1.id, monday(1));
    expect((await rowsOf(w0.id))[0].status).toBe('carried');

    // and again: two weeks, flagged
    const w2 = await plan.generate(tenant, userId, plus(week, 14), monday(2));
    expect(w2.rows[0].carriedCount).toBe(2);
    const o = await plan.overview(tenant, plus(week, 14), monday(2));
    expect(o.printers[0].rows[0]).toMatchObject({ carriedCount: 2, carriedFlag: true });
    // a re-plan inside the same week does not count the week twice
    await plan.publish(tenant, userId, w2.id, monday(2));
    const again = await plan.generate(tenant, userId, plus(week, 14), new Date(monday(2).getTime() + 2 * DAY));
    expect(again.rows[0].carriedCount).toBe(2);
  });

  it('earliest delivery for a new order', async () => {
    const { farm, ring } = await ready('Earliest');
    const res = (await farm.get(`/plan/earliest-delivery?itemId=${ring.id}&qty=24`).expect(200)).body;
    // 2 plates of an hour: printed today, + 1 day packing + 1 day delivery (the default location)
    expect(res).toMatchObject({ date: plus(today, 2), printDone: today, plates: 2, hours: 2, location: 'Main', item: 'Ring Stand', reason: '' });
    // a big order takes days of printer time: 16 hours a day on one printer
    const big = (await farm.get(`/plan/earliest-delivery?itemId=${ring.id}&qty=${12 * 40}`).expect(200)).body;
    expect(big).toMatchObject({ plates: 40, printDone: plus(today, 2), date: plus(today, 4) });
    const noProfile = await mkItem(farm, 'Vase');
    expect((await farm.get(`/plan/earliest-delivery?itemId=${noProfile.id}&qty=5`).expect(200)).body).toMatchObject({ date: null, reason: 'Add print profile' });
    await farm.get(`/plan/earliest-delivery?itemId=${ring.id}`).expect(400);
    await farm.get(`/plan/earliest-delivery?itemId=${ring.id}&qty=0`).expect(400);
    await farm.get(`/plan/earliest-delivery?itemId=${new Types.ObjectId()}&qty=1`).expect(404);
  });

  /* ================= job log and file names ================= */

  it('builds the job log by watching printer status, and asks about a new file name once', async () => {
    const { farm, ring, p1, tenant } = await ready('Jobs');
    await mkItem(farm, 'Desk Dragon', { variants: ['Black', 'White'] });
    await published(farm);

    // started
    await farm.post(`/printers/${p1}/state`, { state: 'printing', jobName: 'ringstand_new_x12' }).expect(201);
    const t0 = new Date(Date.now() - 90 * MIN);
    expect(await printing.tick(t0, tenant)).toMatchObject({ printers: 1, events: 1 });
    expect(await printing.tick(new Date(t0.getTime() + MIN), tenant)).toMatchObject({ events: 0 }); // nothing changed
    let jobs = (await farm.get('/printing/jobs').expect(200)).body;
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({ printer: 'P1S-1', jobName: 'ringstand_new_x12', result: 'printing', newFileName: true, item: null, countedPieces: 0, confirmed: false, location: 'Main' });
    // the watcher's memory is in the database, so it survives a restart
    expect(await model('PrinterSeen').findOne({ printerId: oid(p1) }).lean()).toMatchObject({ state: 'printing', jobOpen: true, jobName: 'ringstand_new_x12' });

    // finished 75 minutes later
    await farm.post(`/printers/${p1}/state`, { state: 'harvest' }).expect(201);
    await printing.tick(new Date(t0.getTime() + 75 * MIN), tenant);
    jobs = (await farm.get('/printing/jobs').expect(200)).body;
    expect(jobs[0]).toMatchObject({ result: 'done', minutes: 75, newFileName: true });

    // "New file name. Which catalog item is it?": the whole catalog, best guess preselected, x12 read
    const names = (await farm.get('/printing/file-names').expect(200)).body;
    expect(names.names).toEqual([expect.objectContaining({ jobName: 'ringstand_new_x12', jobs: 1, printer: 'P1S-1', guess: { itemId: ring.id, variant: '' }, piecesPerPlate: 12 })]);
    expect(names.catalog.map((c: { name: string }) => c.name)).toEqual(['Desk Dragon', 'Ring Stand']);
    // an unlinked job cannot be harvested yet
    await farm.post(`/printing/jobs/${jobs[0].id}/harvest`, { good: 12 }).expect(400);

    // link it once
    await farm.post('/printing/job-links', { jobName: 'ringstand_new_x12', itemId: 'nope', piecesPerPlate: 12 }).expect(400);
    await farm.post('/printing/job-links', { jobName: 'ringstand_new_x12', itemId: ring.id, piecesPerPlate: 0 }).expect(400);
    await farm.post('/printing/job-links', { jobName: 'ringstand_new_x12', itemId: new Types.ObjectId().toString(), piecesPerPlate: 12 }).expect(404);
    await farm.post('/printing/job-links', { jobName: 'ringstand_new_x12', itemId: ring.id, variant: 'Pink', piecesPerPlate: 12 }).expect(400);
    const link = (await farm.post('/printing/job-links', { jobName: 'RingStand_New_X12 ', itemId: ring.id, piecesPerPlate: 12 }).expect(201)).body;
    expect(link).toMatchObject({ ok: true, jobsLinked: 1, piecesPerPlate: 12 });
    jobs = (await farm.get('/printing/jobs').expect(200)).body;
    expect(jobs[0]).toMatchObject({ item: 'Ring Stand', newFileName: false, countedPieces: 12 });
    expect(jobs[0].planRowId).toBeTruthy(); // matched to this week's row for the same printer and item
    expect((await farm.get('/printing/file-names').expect(200)).body.names).toEqual([]);

    // every later job with that name is linked on its own
    await farm.post(`/printers/${p1}/state`, { state: 'printing', jobName: 'ringstand_new_x12' }).expect(201);
    await printing.tick(new Date(t0.getTime() + 80 * MIN), tenant);
    jobs = (await farm.get('/printing/jobs?result=printing').expect(200)).body;
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({ item: 'Ring Stand', countedPieces: 12, newFileName: false });
    expect(await model('JobNameLink').countDocuments({ tenantId: tenant })).toBe(1);

    // filters
    expect((await farm.get('/printing/jobs?result=done').expect(200)).body).toHaveLength(1);
    expect((await farm.get('/printing/jobs?newFileName=1').expect(200)).body).toHaveLength(0);
    expect((await farm.get('/printing/jobs?q=ring').expect(200)).body).toHaveLength(2);
    expect((await farm.get('/printing/jobs?q=zzz').expect(200)).body).toHaveLength(0);
    expect((await farm.get(`/printing/jobs?printerId=${new Types.ObjectId()}`).expect(200)).body).toHaveLength(0);
    await farm.get('/printing/jobs?result=melted').expect(400);

    // an item with variants needs the variant to be picked
    await farm.post(`/printers/${p1}/state`, { state: 'harvest' }).expect(201);
    await printing.tick(new Date(t0.getTime() + 85 * MIN), tenant);
    const dragon = (await farm.get('/printing/file-names').expect(200)).body.catalog.find((c: { name: string }) => c.name === 'Desk Dragon');
    await farm.post('/printing/job-links', { jobName: 'dragon.3mf', itemId: dragon.id, piecesPerPlate: 4 }).expect(400);
    await farm.post('/printing/job-links', { jobName: 'dragon.3mf', itemId: dragon.id, variant: 'white', piecesPerPlate: 4 }).expect(201);
  });

  it('a job that ends unseen gets no guessed result; a person can set it', async () => {
    const { farm, p1, tenant } = await ready('Unknown');
    const t0 = Date.now() - 400 * MIN;
    await farm.post(`/printers/${p1}/state`, { state: 'printing', jobName: 'a.3mf' }).expect(201);
    await printing.tick(new Date(t0), tenant);
    await farm.post(`/printers/${p1}/state`, { state: 'idle' }).expect(201);
    await printing.tick(new Date(t0 + 30 * MIN), tenant);
    expect((await farm.get('/printing/jobs').expect(200)).body[0].result).toBe('printing'); // not long enough to say
    await printing.tick(new Date(t0 + 200 * MIN), tenant);
    const job = (await farm.get('/printing/jobs').expect(200)).body[0];
    expect(job).toMatchObject({ result: 'unknown', minutes: 30, good: null, confirmed: false });
    expect((await farm.get('/printing/harvest').expect(200)).body).toMatchObject({ ready: [], unconfirmed: [], failed: [] });

    await farm.post(`/printing/jobs/${job.id}/result`, { result: 'exploded' }).expect(400);
    await farm.post(`/printing/jobs/${job.id}/result`, { result: 'failed', stoppedAtPct: 40 }).expect(201);
    expect((await farm.get('/printing/jobs').expect(200)).body[0]).toMatchObject({ result: 'failed', stoppedAtPct: 40 });
    await farm.post(`/printing/jobs/${job.id}/result`, { result: 'done' }).expect(400); // only an unknown end can be set
  });

  it('a job left printing on a deleted printer ends as unknown instead of staying open for ever', async () => {
    const { farm, p1, tenant } = await ready('Orphan');
    const t0 = Date.now() - 600 * MIN;
    const job = async () => (await farm.get(`/printing/jobs?printerId=${p1}`).expect(200)).body;
    await farm.post(`/printers/${p1}/state`, { state: 'printing', jobName: 'a.3mf' }).expect(201);
    await printing.tick(new Date(t0), tenant);
    await farm.del(`/printers/${p1}`).expect(200);

    // the same wait as a printer gone offline
    expect(await printing.tick(new Date(t0 + 30 * MIN), tenant)).toMatchObject({ printers: 0, events: 0 });
    expect(await printing.tick(new Date(t0 + 100 * MIN), tenant)).toMatchObject({ events: 0 });
    expect((await job())[0].result).toBe('printing');
    expect(await printing.tick(new Date(t0 + 151 * MIN), tenant)).toMatchObject({ events: 1 });
    // dated from when the printer was first missed
    expect((await job())[0]).toMatchObject({ result: 'unknown', minutes: 30, good: null });
    expect(await printing.tick(new Date(t0 + 200 * MIN), tenant)).toMatchObject({ events: 0 });
    // and a person can say how it ended
    await farm.post(`/printing/jobs/${(await job())[0].id}/result`, { result: 'done' }).expect(201);

    // restored and printing again: a new job, not the old one reopened
    await farm.post(`/printers/${p1}/restore`).expect(201);
    await farm.post(`/printers/${p1}/state`, { state: 'printing', jobName: 'a.3mf' }).expect(201);
    expect(await printing.tick(new Date(t0 + 300 * MIN), tenant)).toMatchObject({ events: 1 });
    expect(await job()).toHaveLength(2);

    // out of service and back within the wait: the same job carries on
    await farm.patch(`/printers/${p1}`, { active: false }).expect(200);
    await printing.tick(new Date(t0 + 310 * MIN), tenant);
    await farm.patch(`/printers/${p1}`, { active: true }).expect(200);
    expect(await printing.tick(new Date(t0 + 320 * MIN), tenant)).toMatchObject({ events: 0 });
    await printing.tick(new Date(t0 + 500 * MIN), tenant);
    expect((await job()).map((j: { result: string }) => j.result)).toEqual(['printing', 'done']);
  });

  it('the watcher starts and stops, and does not run by itself under test', () => {
    expect(printing.running).toBe(false);
    printing.start(3600);
    expect(printing.running).toBe(true);
    printing.stop();
    expect(printing.running).toBe(false);
  });

  /* ================= harvest ================= */

  it('harvest at the plate: good pieces reach the order, the plan row and filament', async () => {
    const { farm, ring, p1, order, tenant } = await ready('Harvest', 30);
    const line = (await farm.post('/filament/lines', { material: 'PLA', brand: 'PolyMax', colour: 'Black' }).expect(201)).body;
    await published(farm);
    await farm.post('/printing/job-links', { jobName: 'ring_x12.3mf', itemId: ring.id, piecesPerPlate: 12 }).expect(201);
    const job = await runJob(farm, p1, 'ring_x12.3mf');
    expect(job).toMatchObject({ result: 'done', item: 'Ring Stand', countedPieces: 12, confirmed: false });

    // Ready to harvest: counted pieces, the order it counts toward, the location, the next job
    let board = (await farm.get('/printing/harvest').expect(200)).body;
    expect(board.unconfirmed).toEqual([]);
    expect(board.ready).toHaveLength(1);
    expect(board.ready[0]).toMatchObject({
      id: job.id, ready: true, printer: 'P1S-1', jobName: 'ring_x12.3mf', countedPieces: 12, location: 'Main', nextJob: 'Ring Stand ×12',
      countsToward: { kind: 'order', orderRef: order.ref, client: 'Orbit Toys', orderLineId: order.lines[0].id },
    });
    expect(board.badReasons).toEqual(['Stringing', 'Warped', 'Layer shift', 'Broke off plate', 'Other']);
    expect(board.failureReasons).toEqual(['Bed adhesion', 'Spaghetti', 'Nozzle clog', 'Filament ran out', 'Other']);
    expect((await overview(farm)).kpis.unconfirmedHarvests).toBe(1);

    // validation: whole numbers, at least one piece, bad pieces need a reason from the list
    await farm.post(`/printing/jobs/${job.id}/harvest`, {}).expect(400);
    await farm.post(`/printing/jobs/${job.id}/harvest`, { good: -1 }).expect(400);
    await farm.post(`/printing/jobs/${job.id}/harvest`, { good: 1.5 }).expect(400);
    await farm.post(`/printing/jobs/${job.id}/harvest`, { good: 0 }).expect(400);
    await farm.post(`/printing/jobs/${job.id}/harvest`, { good: 10, bad: 2 }).expect(400);
    await farm.post(`/printing/jobs/${job.id}/harvest`, { good: 10, bad: 2, badReason: 'Ugly' }).expect(400);
    await farm.post(`/printing/jobs/${job.id}/harvest`, { good: 10, orderLineId: new Types.ObjectId().toString() }).expect(400);
    await farm.post(`/printing/jobs/${new Types.ObjectId()}/harvest`, { good: 10 }).expect(404);
    expect((await getOrder(farm, order.id)).printed).toBe(0);

    // confirm: 10 good, 2 bad
    const res = (await farm.post(`/printing/jobs/${job.id}/harvest`, { good: 10, bad: 2, badReason: 'Warped' }).expect(201)).body;
    expect(res).toMatchObject({ ok: true, extra: 0, shelf: '', filament: 'logged', counted: [{ orderRef: order.ref, qty: 10, kind: 'order' }] });
    expect(res.planRow).toMatchObject({ printedPieces: 10, pieces: 30, status: 'part_done' });
    await farm.post(`/printing/jobs/${job.id}/harvest`, { good: 10 }).expect(400); // already confirmed

    // the order's printed count comes from the harvest record, through the real orders API
    const after = await getOrder(farm, order.id);
    expect(after).toMatchObject({ ordered: 30, printed: 10, status: 'in_production' });
    const harvests = (await farm.get(`/harvests?orderId=${order.id}`).expect(200)).body;
    expect(harvests).toHaveLength(1);
    expect(harvests[0]).toMatchObject({ good: 10, bad: 2, badReason: 'Warped' });
    const stored = await model('Harvest').findOne({ tenantId: tenant }).lean();
    expect(String(stored.printerId)).toBe(p1);
    expect(String(stored.printJobId)).toBe(job.id);
    // printed stock at the job's location
    expect((await farm.get('/delivery/stock').expect(200)).body).toBeTruthy();

    // the plan row and the log
    const row = allRows(await overview(farm))[0];
    expect(row).toMatchObject({ printedPieces: 10, status: 'part_done' });
    expect(row.allocations[0]).toMatchObject({ qty: 30, printed: 10 });
    board = (await farm.get('/printing/harvest').expect(200)).body;
    expect(board.ready).toEqual([]);
    expect(board.recent[0]).toMatchObject({ id: job.id, good: 10, bad: 2, badReason: 'Warped', confirmed: true, harvestedBy: expect.stringContaining('Owner'), gramsUsed: 240 });

    // filament: 10 good × 20 g used, 2 bad × 20 g waste
    const moves = (await farm.get(`/filament/moves?lineId=${line.id}`).expect(200)).body;
    expect(moves.map((m: { type: string; kg: number; refType: string }) => [m.type, m.kg, m.refType]).sort()).toEqual([['used', -0.2, 'printJob'], ['waste', -0.04, 'harvest']]);
    expect(moves.every((m: { refId: string }) => m.refId === job.id)).toBe(true);

    // finishing the order closes the row; extra pieces still count toward the order
    const job2 = await runJob(farm, p1, 'ring_x12.3mf');
    const res2 = (await farm.post(`/printing/jobs/${job2.id}/harvest`, { good: 22 }).expect(201)).body;
    expect(res2.planRow).toMatchObject({ printedPieces: 32, status: 'done' });
    expect((await getOrder(farm, order.id)).printed).toBe(32);
    expect(await nextJobFor(farm.tenantId, p1)).toBeNull(); // nothing unfinished is left on the printer's list
  });

  it('pieces count toward the oldest due order first, and a person may pick another', async () => {
    const { farm, client, ring, p1, order } = await ready('Split', 8);
    const later = await mkOrder(farm, client.id, ring.id, 10, { dueDate: plus(today, 30) });
    await published(farm);
    const row = allRows(await overview(farm))[0];
    expect(row.allocations.map((a) => [a.orderRef, a.qty])).toEqual([[order.ref, 8], [later.ref, 10]]);
    await farm.post('/printing/job-links', { jobName: 'ring.3mf', itemId: ring.id, piecesPerPlate: 12 }).expect(201);

    const job = await runJob(farm, p1, 'ring.3mf');
    const sheet = (await farm.get('/printing/harvest').expect(200)).body.ready[0];
    expect(sheet.countsToward.orderRef).toBe(order.ref);
    expect(sheet.orderOptions.map((o: { orderRef: string; left: number }) => [o.orderRef, o.left])).toEqual([[order.ref, 8], [later.ref, 10]]);
    // 12 good: 8 finish the first order, 4 go to the next
    const res = (await farm.post(`/printing/jobs/${job.id}/harvest`, { good: 12 }).expect(201)).body;
    expect(res.counted).toEqual([{ orderRef: order.ref, client: 'Orbit Toys', qty: 8, kind: 'order' }, { orderRef: later.ref, client: 'Orbit Toys', qty: 4, kind: 'order' }]);
    expect((await getOrder(farm, order.id)).printed).toBe(8);
    expect((await getOrder(farm, later.id)).printed).toBe(4);
    expect(allRows(await overview(farm))[0].allocations.map((a) => a.printed)).toEqual([8, 4]);

    // a job with no plan row still counts toward an open order of the item, chosen by the person
    const other = await mkOrder(farm, client.id, ring.id, 5, { dueDate: plus(today, 40) });
    const job2 = await runJob(farm, p1, 'ring.3mf');
    await farm.post(`/printing/jobs/${job2.id}/harvest`, { good: 5, orderLineId: other.lines[0].id }).expect(201);
    expect((await getOrder(farm, other.id)).printed).toBe(5);
    expect((await getOrder(farm, later.id)).printed).toBe(4);
  });

  it('a cancelled order takes no more pieces; with no open order the job is still confirmed', async () => {
    const { farm, ring, p1, order } = await ready('Cancelled', 12);
    await published(farm);
    await farm.post('/printing/job-links', { jobName: 'ring.3mf', itemId: ring.id, piecesPerPlate: 12 }).expect(201);
    const job = await runJob(farm, p1, 'ring.3mf');
    await farm.post(`/orders/${order.id}/cancel`, { reason: 'Client changed their mind' }).expect(201);
    expect((await farm.get('/printing/harvest').expect(200)).body.ready[0].countsToward).toBeNull();
    const res = (await farm.post(`/printing/jobs/${job.id}/harvest`, { good: 12 }).expect(201)).body;
    expect(res).toMatchObject({ counted: [], extra: 12 });
    expect((await farm.get('/printing/jobs').expect(200)).body[0]).toMatchObject({ good: 12, confirmed: true });
    expect((await farm.get(`/harvests?orderId=${order.id}`).expect(200)).body).toEqual([]);
  });

  it('jobs nobody harvested stay in the harvest log with Confirm', async () => {
    const { farm, ring, p1 } = await ready('Log', 36);
    await published(farm);
    await farm.post('/printing/job-links', { jobName: 'ring.3mf', itemId: ring.id, piecesPerPlate: 12 }).expect(201);
    const first = await runJob(farm, p1, 'ring.3mf', { ago: 200 });
    // the operator cleared the plate and started the next print without confirming
    const second = await runJob(farm, p1, 'ring.3mf', { ago: 10 });
    const board = (await farm.get('/printing/harvest').expect(200)).body;
    expect(board.ready.map((j: { id: string }) => j.id)).toEqual([second.id]);
    expect(board.unconfirmed.map((j: { id: string }) => j.id)).toEqual([first.id]);
    expect(board.unconfirmed[0]).toMatchObject({ ready: false, nextJob: null });
    expect(board.unconfirmed[0].waitingMinutes).toBeGreaterThanOrEqual(199);
    await farm.post(`/printing/jobs/${first.id}/harvest`, { good: 12 }).expect(201);
    expect((await farm.get('/printing/harvest').expect(200)).body.unconfirmed).toEqual([]);
  });

  it('failed jobs: zero pieces, optional reason, the plate goes back on the plan, waste is logged', async () => {
    const { farm, ring, p1, order, tenant } = await ready('Failed', 24);
    const line = (await farm.post('/filament/lines', { material: 'pla', brand: 'polymax', colour: 'black' }).expect(201)).body;
    await published(farm);
    await farm.post('/printing/job-links', { jobName: 'ring.3mf', itemId: ring.id, piecesPerPlate: 12 }).expect(201);

    // printing, seen at 50%, then failed
    const t0 = Date.now() - 100 * MIN;
    await farm.post(`/printers/${p1}/state`, { state: 'printing', jobName: 'ring.3mf' }).expect(201);
    await printing.tick(new Date(t0), tenant);
    await model('Printer').updateOne({ _id: oid(p1) }, { $set: { 'status.percent': 50 } });
    await printing.tick(new Date(t0 + 30 * MIN), tenant);
    await farm.post(`/printers/${p1}/state`, { state: 'failed' }).expect(201);
    await printing.tick(new Date(t0 + 31 * MIN), tenant);

    const job = (await farm.get('/printing/jobs').expect(200)).body[0];
    expect(job).toMatchObject({ result: 'failed', stoppedAtPct: 50, minutes: 31, good: null, failureReason: '', gramsUsed: 120, filament: 'logged' });
    // waste = 12 pieces × 20 g × 50%
    const moves = (await farm.get(`/filament/moves?lineId=${line.id}`).expect(200)).body;
    expect(moves).toHaveLength(1);
    expect(moves[0]).toMatchObject({ type: 'waste', kg: -0.12, refType: 'printJob', refId: job.id });

    const board = (await farm.get('/printing/harvest').expect(200)).body;
    expect(board.ready).toEqual([]);
    expect(board.failed.map((j: { id: string }) => j.id)).toEqual([job.id]);
    await farm.post(`/printing/jobs/${job.id}/harvest`, { good: 5 }).expect(400); // zero pieces
    expect((await getOrder(farm, order.id)).printed).toBe(0);

    // optional reason from the spec's list
    await farm.post(`/printing/jobs/${job.id}/failure`, { reason: 'Gremlins' }).expect(400);
    await farm.post(`/printing/jobs/${job.id}/failure`, { reason: 'Spaghetti' }).expect(201);
    expect((await farm.get('/printing/jobs?result=failed').expect(200)).body[0].failureReason).toBe('Spaghetti');
    await farm.post(`/printing/jobs/${job.id}/failure`, { reason: '' }).expect(201);

    // the plate is back on the plan: the row is unfinished, marked failed, and still the next job
    const row = allRows(await overview(farm))[0];
    expect(row).toMatchObject({ status: 'failed', printedPieces: 0, plates: 2 });
    expect(await nextJobFor(farm.tenantId, p1)).toMatchObject({ label: 'Ring Stand ×12', platesLeft: 2 });
    // printing it again clears the failure
    const again = await runJob(farm, p1, 'ring.3mf');
    await farm.post(`/printing/jobs/${again.id}/harvest`, { good: 12 }).expect(201);
    expect(allRows(await overview(farm))[0]).toMatchObject({ status: 'part_done', printedPieces: 12 });
    // a reason only goes on a failed job
    await farm.post(`/printing/jobs/${again.id}/failure`, { reason: 'Spaghetti' }).expect(400);
  });

  it('filament with no matching line is skipped and counted, never invented', async () => {
    const { farm, ring, p1, tenant } = await ready('NoLine', 12);
    await farm.post('/filament/lines', { material: 'PLA', brand: 'PolyMax', colour: 'White' }).expect(201); // not the profile's Black
    await published(farm);
    await farm.post('/printing/job-links', { jobName: 'ring.3mf', itemId: ring.id, piecesPerPlate: 12 }).expect(201);
    const job = await runJob(farm, p1, 'ring.3mf');
    const res = (await farm.post(`/printing/jobs/${job.id}/harvest`, { good: 12 }).expect(201)).body;
    expect(res.filament).toBe('no_line');
    expect((await farm.get('/filament/moves').expect(200)).body).toEqual([]);
    expect((await farm.get('/printing/harvest').expect(200)).body.noFilamentLine).toBe(1);
    expect(await model('PrintJob').countDocuments({ tenantId: tenant, filament: 'no_line' })).toBe(1);

    // a profile that names no filament logs nothing and is not counted
    const vase = await mkItem(farm, 'Vase');
    await farm.put('/plan/profiles', { itemId: vase.id, piecesPerPlate: 2, minutesPerPlate: 30 }).expect(200);
    await farm.post('/printing/job-links', { jobName: 'vase.3mf', itemId: vase.id, piecesPerPlate: 2 }).expect(201);
    const j2 = await runJob(farm, p1, 'vase.3mf');
    expect((await farm.post(`/printing/jobs/${j2.id}/harvest`, { good: 2 }).expect(201)).body.filament).toBe('');
    expect((await farm.get('/printing/harvest').expect(200)).body.noFilamentLine).toBe(1);
  });

  it('multi-colour items log each colour against its own line', async () => {
    const { farm, ring, p1 } = await ready('Colours', 12);
    const black = (await farm.post('/filament/lines', { material: 'PLA', brand: 'PolyMax', colour: 'Black' }).expect(201)).body;
    const white = (await farm.post('/filament/lines', { material: 'PLA', brand: 'PolyMax', colour: 'White' }).expect(201)).body;
    await mkProfile(farm, ring.id, { multiColour: [{ material: 'PLA', brand: 'PolyMax', colour: 'White', grams: 5 }] }); // 20 g a piece: 15 black + 5 white
    await published(farm);
    await farm.post('/printing/job-links', { jobName: 'ring.3mf', itemId: ring.id, piecesPerPlate: 12 }).expect(201);
    const job = await runJob(farm, p1, 'ring.3mf');
    await farm.post(`/printing/jobs/${job.id}/harvest`, { good: 10 }).expect(201);
    expect((await farm.get(`/filament/moves?lineId=${black.id}`).expect(200)).body[0]).toMatchObject({ type: 'used', kg: -0.15 });
    expect((await farm.get(`/filament/moves?lineId=${white.id}`).expect(200)).body[0]).toMatchObject({ type: 'used', kg: -0.05 });
  });

  it('learns minutes per plate from finished jobs, starting from the typed value', async () => {
    const { farm, ring, p1 } = await ready('Learn', 60);
    await farm.post('/printing/job-links', { jobName: 'ring.3mf', itemId: ring.id, piecesPerPlate: 12 }).expect(201);
    const profile = async () => (await farm.get('/plan/profiles').expect(200)).body.rows[0].profile;
    expect(await profile()).toMatchObject({ minutesPerPlate: 60, minutesPerPlateStart: 60, minutesSamples: 0 });

    await runJob(farm, p1, 'ring.3mf', { minutes: 100, ago: 300 });
    expect(await profile()).toMatchObject({ minutesPerPlate: 80, minutesPerPlateStart: 60, minutesSamples: 1 }); // (60 + 100) / 2
    await runJob(farm, p1, 'ring.3mf', { minutes: 110, ago: 150 });
    expect(await profile()).toMatchObject({ minutesPerPlate: 90, minutesSamples: 2 }); // (60 + 100 + 110) / 3
    // a failed job teaches nothing
    await runJob(farm, p1, 'ring.3mf', { minutes: 10, ago: 100, end: 'failed' });
    expect(await profile()).toMatchObject({ minutesPerPlate: 90, minutesSamples: 2 });
    // the plan uses the learned time
    await generate(farm);
    expect(allRows(await overview(farm))[0]).toMatchObject({ plates: 5, estHours: 7.5 });
    // typing a new time restarts the average from it
    await mkProfile(farm, ring.id, { minutesPerPlate: 70 });
    expect(await profile()).toMatchObject({ minutesPerPlate: 70, minutesPerPlateStart: 70, minutesSamples: 0 });
    // a job finished before its name was linked is learned from when the link is made
    await runJob(farm, p1, 'ring_v2.3mf', { minutes: 90, ago: 20 });
    expect(await profile()).toMatchObject({ minutesPerPlate: 70, minutesSamples: 0 });
    await farm.post('/printing/job-links', { jobName: 'ring_v2.3mf', itemId: ring.id, piecesPerPlate: 12 }).expect(201);
    expect(await profile()).toMatchObject({ minutesPerPlate: 80, minutesSamples: 1 });
  });

  /* ================= shelf restocks ================= */

  describe('shelf restocks through the RestockSource seam', () => {
    let wired: RestockSource;
    beforeAll(() => { wired = getRestockSource(); });
    afterAll(() => setRestockSource(wired));

    it('Online orders is wired in as the restock source when the app starts', () => {
      expect(wired.connected).toBe(true);
      expect(NO_RESTOCK_SOURCE.connected).toBe(false);
    });

    it('restocks fill free hours, are marked planned on publish, and harvests go to the shelf', async () => {
      const { farm, ring, p1, order, tenant } = await ready('Shelf', 12);
      const planned: string[] = [];
      const shelf: ShelfHarvest[] = [];
      setRestockSource({
        connected: true,
        openRestockRequests: async (id) => (String(id) === farm.tenantId ? [{ id: 'rs-1', itemId: ring.id, variant: '', locationId: '', pieces: 24, status: 'requested' }] : []),
        markRestockPlanned: async (_t, id) => { planned.push(id); },
        addShelfHarvest: async (_t, input) => { shelf.push(input); },
      });
      const g = await generate(farm);
      let row = allRows(await overview(farm))[0];
      expect(row).toMatchObject({ plates: 3, pieces: 36 });
      expect(row.allocations.map((a) => [a.kind, a.orderRef, a.qty])).toEqual([['order', order.ref, 12], ['shelf', 'Shelf restock', 24]]);
      expect(planned).toEqual([]); // a draft plans nothing
      await publish(farm, g.id).expect(201);
      expect(planned).toEqual(['rs-1']);

      await farm.post('/printing/job-links', { jobName: 'ring.3mf', itemId: ring.id, piecesPerPlate: 12 }).expect(201);
      // the order comes first, the shelf after
      const j1 = await runJob(farm, p1, 'ring.3mf');
      await farm.post(`/printing/jobs/${j1.id}/harvest`, { good: 12 }).expect(201);
      expect(shelf).toEqual([]);
      const j2 = await runJob(farm, p1, 'ring.3mf');
      expect((await farm.get('/printing/harvest').expect(200)).body.ready[0].countsToward).toMatchObject({ kind: 'shelf', orderRef: 'Shelf restock' });
      const res = (await farm.post(`/printing/jobs/${j2.id}/harvest`, { good: 11, bad: 1, badReason: 'Stringing' }).expect(201)).body;
      expect(res).toMatchObject({ counted: [{ orderRef: 'Shelf restock', qty: 11, kind: 'shelf' }], shelf: '' });
      expect(shelf).toHaveLength(1);
      expect(shelf[0]).toMatchObject({ itemId: ring.id, variant: '', pieces: 11, refType: 'printJob', refId: j2.id });
      expect((await getOrder(farm, order.id)).printed).toBe(12); // shelf pieces never touch the order
      row = allRows(await overview(farm))[0];
      expect(row).toMatchObject({ printedPieces: 23, status: 'part_done' });
      expect(row.allocations.map((a) => a.printed)).toEqual([12, 11]);
      // shelf pieces still show as printed today on the dashboard
      expect((await summary.forTenant(tenant)).printedToday).toBe(23);

      // with no shelf connected the harvest is confirmed and says so, without pretending
      setRestockSource(null);
      const j3 = await runJob(farm, p1, 'ring.3mf');
      const res3 = (await farm.post(`/printing/jobs/${j3.id}/harvest`, { good: 12 }).expect(201)).body;
      expect(res3.shelf).toContain('Shelf not connected');
      expect(shelf).toHaveLength(1);
      expect((await farm.get('/printing/harvest').expect(200)).body.shelfConnected).toBe(false);
    });
  });

  /* ================= hooks for Filament and the calendar ================= */

  it('tells Filament the kg the plan needs and the calendar each printer\'s next job', async () => {
    const { farm, client, p1, tenant } = await ready('Hooks', 24);
    const dragon = await mkItem(farm, 'Desk Dragon');
    await mkProfile(farm, dragon.id, { gramsPerPiece: 50, filamentLine: { material: 'PETG', brand: '', colour: 'White' } });
    await mkOrder(farm, client.id, dragon.id, 10, { dueDate: plus(today, 25) });
    const line = (await farm.post('/filament/lines', { material: 'PLA', brand: 'PolyMax', colour: 'Black' }).expect(201)).body;
    expect(await planFilamentNeed(farm.tenantId)).toEqual([]); // nothing published

    await published(farm);
    const main = String((await model('Location').findOne({ tenantId: tenant, isDefault: true }).lean())._id);
    const need = await planFilamentNeed(farm.tenantId);
    expect(need.sort((a, b) => a.colour.localeCompare(b.colour))).toEqual([
      { locationId: main, material: 'PLA', brand: 'PolyMax', colour: 'Black', kg: 0.48 }, // 24 × 20 g
      { locationId: main, material: 'PETG', brand: '', colour: 'White', kg: 0.5 }, // 10 × 50 g
    ]);
    // keyed by Filament's own line id; the PETG line does not exist, so it is left out
    expect([...(await planFilamentNeedByLine(farm.tenantId))]).toEqual([[line.id, 0.48]]);
    // next week's plan, once made, is what "next week" means
    const next = await generate(farm, { week: plus(week, 7) });
    expect(next.rows).toBe(2);
    expect((await planFilamentNeed(farm.tenantId)).reduce((s, n) => s + n.kg, 0)).toBeCloseTo(0.98);

    // next job: the first unfinished row on the printer's published list
    const job = await nextJobFor(farm.tenantId, p1);
    expect(job).toMatchObject({ label: 'Ring Stand ×12', minutes: 60, filament: 'PLA PolyMax Black', itemName: 'Ring Stand', piecesPerPlate: 12, platesLeft: 2, longRun: false });
    expect(job!.orderRef).toBe('#1');
    expect(await nextJobFor(farm.tenantId, new Types.ObjectId().toString())).toBeNull();
    expect(await nextJobFor(farm.tenantId, 'not-an-id')).toBeNull();
    // the calendar's NextJobService gets the same answer
    const calendar = t.app.get(NextJobService, { strict: false });
    expect(calendar.hasProvider).toBe(true);
    expect((await calendar.nextJobs(tenant, [p1]))[p1]).toMatchObject({ label: 'Ring Stand ×12', orderRef: '#1' });
  });

  /* ================= weekly review and the dashboard summary ================= */

  it('weekly review lists unconfirmed harvests and keeps a "done" marker', async () => {
    const { farm, ring, p1, tenant } = await ready('Review', 24);
    await farm.post('/printing/job-links', { jobName: 'ring.3mf', itemId: ring.id, piecesPerPlate: 12 }).expect(201);
    const job = await runJob(farm, p1, 'ring.3mf');
    // last week's finished and failed jobs, for "Close last week"
    const lastWeek = Date.parse(`${plus(week, -7)}T00:00:00Z`);
    await model('PrintJob').insertMany([
      { tenantId: tenant, printerId: oid(p1), jobName: 'x', startedAt: new Date(lastWeek + DAY), endedAt: new Date(lastWeek + DAY + 90 * MIN), minutes: 90, result: 'done', harvestedAt: new Date(), good: 1 },
      { tenantId: tenant, printerId: oid(p1), jobName: 'x', startedAt: new Date(lastWeek + 2 * DAY), endedAt: new Date(lastWeek + 2 * DAY + 30 * MIN), minutes: 30, result: 'failed' },
    ]);

    let review = (await farm.get('/printing/review').expect(200)).body;
    expect(review).toMatchObject({ week, done: false, doneAt: null });
    expect(review.unconfirmed.map((j: { id: string }) => j.id)).toEqual([job.id]);
    expect(review.lastWeek).toEqual({ week: plus(week, -7), printers: [{ printerId: p1, printer: 'P1S-1', done: 1, failed: 1, unknown: 0, busyHours: 2 }] });

    await farm.post(`/printing/jobs/${job.id}/harvest`, { good: 11, bad: 1, badReason: 'Layer shift' }).expect(201);
    expect((await farm.post('/printing/review/done').expect(201)).body).toMatchObject({ ok: true, week, leftUnconfirmed: 0 });
    review = (await farm.get('/printing/review').expect(200)).body;
    expect(review).toMatchObject({ done: true, doneBy: expect.stringContaining('Owner'), unconfirmed: [] });
    expect(review.doneAt).toBeTruthy();
    // marking it twice keeps one marker
    await farm.post('/printing/review/done').expect(201);
    expect(await model('WeeklyReview').countDocuments({ tenantId: tenant })).toBe(1);
  });

  it('summary for the dashboard', async () => {
    const { farm, client, ring, p1, tenant } = await ready('Summary', 24);
    let s = await summary.forTenant(tenant);
    expect(s).toMatchObject({
      capacityUsedPct: 0, planPublished: false, draftWaiting: false, notOnPlanOrders: 1, atRiskOrders: 0, notFit: 0,
      printedToday: 0, unconfirmedHarvests: 0, newFileNames: 0, itemsWithoutProfile: 0, weeklyReviewDone: false,
    });
    expect(s.production.map((d) => d.day)).toEqual(['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']);
    expect(s.production.filter((d) => d.today)).toHaveLength(1);
    expect(s.production.find((d) => d.today)!.date).toBe(today);
    expect(s.production.every((d) => d.planned === 0 && d.printed === 0)).toBe(true);
    expect(s.production.filter((d) => d.future).length).toBe(s.production.length - 1 - s.production.findIndex((d) => d.today));

    await generate(farm);
    expect(await summary.forTenant(tenant)).toMatchObject({ planPublished: false, draftWaiting: true, notOnPlanOrders: 1 });
    await published(farm);
    s = await summary.forTenant(tenant);
    expect(s).toMatchObject({ planPublished: true, draftWaiting: false, notOnPlanOrders: 0 });
    expect(s.capacityUsedPct).toBeGreaterThan(0);
    expect(s.production.reduce((n, d) => n + d.planned, 0)).toBe(24);
    expect(s.production.find((d) => d.today)!.planned).toBe(24); // two one-hour plates come off today
    expect(s.production.filter((d) => !d.today && !d.future).every((d) => d.planned === 0)).toBe(true);

    // a new order after publishing is "not on the plan"; an item without a profile and an at-risk order show too
    const vase = await mkItem(farm, 'Vase');
    await mkOrder(farm, client.id, vase.id, 3, { orderDate: plus(today, -9), dueDate: plus(today, -2) });
    s = await summary.forTenant(tenant);
    expect(s).toMatchObject({ notOnPlanOrders: 1, itemsWithoutProfile: 1 });
    await published(farm);
    expect(await summary.forTenant(tenant)).toMatchObject({ notFit: 1, atRiskOrders: 1, notOnPlanOrders: 1 });

    // jobs: one waiting for a harvest under a new file name, then confirmed
    const job = await runJob(farm, p1, 'mystery.3mf');
    expect(await summary.forTenant(tenant)).toMatchObject({ unconfirmedHarvests: 1, newFileNames: 1, printedToday: 0 });
    await farm.post('/printing/job-links', { jobName: 'mystery.3mf', itemId: ring.id, piecesPerPlate: 12 }).expect(201);
    await farm.post(`/printing/jobs/${job.id}/harvest`, { good: 9, bad: 3, badReason: 'Other' }).expect(201);
    await farm.post('/printing/review/done').expect(201);
    s = await summary.forTenant(tenant);
    expect(s).toMatchObject({ unconfirmedHarvests: 0, newFileNames: 0, printedToday: 9, weeklyReviewDone: true });
    expect(s.production.find((d) => d.today)!.printed).toBe(9);
    // the same numbers over the API
    expect((await farm.get('/plan/summary').expect(200)).body).toMatchObject({ printedToday: 9, planPublished: true });
  });

  /* ================= roles, module gates, tenant isolation ================= */

  it('role matrix: plan is view-only for operators; harvest is theirs to do; packers and accountants have neither', async () => {
    const { farm, ring, p1 } = await ready('Roles', 24);
    const manager = await farm.member('manager');
    const operator = await farm.member('operator');
    const packer = await farm.member('packer');
    const accountant = await farm.member('accountant');
    const g = await generate(farm);
    const row = allRows(await overview(farm))[0];
    const profileBody = { itemId: ring.id, piecesPerPlate: 12, minutesPerPlate: 60 };

    // manager: edits everything
    await manager.put('/plan/profiles', profileBody).expect(200);
    await manager.patch(`/plan/rows/${row.id}`, { locked: true }).expect(200);
    await manager.post(`/plan/weeks/${g.id}/publish`).expect(201);
    await manager.post('/plan/generate', {}).expect(201);

    // operator: sees the plan and profiles, changes neither
    expect((await operator.get('/plan').expect(200)).body.canEdit).toBe(false);
    expect((await operator.get('/plan/profiles').expect(200)).body.canEdit).toBe(false);
    await operator.get('/plan/summary').expect(200);
    await operator.get(`/plan/earliest-delivery?itemId=${ring.id}&qty=5`).expect(200);
    await operator.post('/plan/generate', {}).expect(403);
    await operator.patch(`/plan/rows/${row.id}`, { locked: false }).expect(403);
    await operator.post(`/plan/weeks/${g.id}/publish`).expect(403);
    await operator.del(`/plan/weeks/${g.id}`).expect(403);
    await operator.put('/plan/profiles', profileBody).expect(403);

    // operator: Printing and harvest is theirs
    await operator.post('/printing/job-links', { jobName: 'ring.3mf', itemId: ring.id, piecesPerPlate: 12 }).expect(201);
    const job = await runJob(farm, p1, 'ring.3mf');
    await operator.get('/printing/harvest').expect(200);
    await operator.get('/printing/jobs').expect(200);
    await operator.get('/printing/file-names').expect(200);
    await operator.post(`/printing/jobs/${job.id}/harvest`, { good: 12 }).expect(201);
    await operator.get('/printing/review').expect(200);
    await operator.post('/printing/review/done').expect(201);
    const failed = await runJob(farm, p1, 'ring.3mf', { end: 'failed' });
    await operator.post(`/printing/jobs/${failed.id}/failure`, { reason: 'Nozzle clog' }).expect(201);

    // packer and accountant: no access to either area
    for (const who of [packer, accountant]) {
      await who.get('/plan').expect(403);
      await who.get('/plan/profiles').expect(403);
      await who.get('/plan/summary').expect(403);
      await who.post('/plan/generate', {}).expect(403);
      await who.put('/plan/profiles', profileBody).expect(403);
      await who.get('/printing/jobs').expect(403);
      await who.get('/printing/harvest').expect(403);
      await who.get('/printing/review').expect(403);
      await who.post(`/printing/jobs/${job.id}/harvest`, { good: 1 }).expect(403);
      await who.post('/printing/job-links', { jobName: 'x', itemId: ring.id, piecesPerPlate: 1 }).expect(403);
    }
    await t.http().get('/api/plan').expect(401);
    await t.http().get('/api/printing/jobs').expect(401);
  });

  it('module gates: plan and printing are switched separately', async () => {
    const admin = await t.superAdmin();
    const { farm, ring } = await ready('Gates');
    const all = (await farm.get('/auth/me').expect(200)).body.tenant.modules as string[];

    await admin.patch(`/admin/tenants/${farm.tenantId}`, { modules: all.filter((m) => m !== 'plan') }).expect(200);
    await farm.get('/plan').expect(403);
    await farm.get('/plan/profiles').expect(403);
    await farm.get('/plan/summary').expect(403);
    await farm.post('/plan/generate', {}).expect(403);
    await farm.put('/plan/profiles', { itemId: ring.id, piecesPerPlate: 1, minutesPerPlate: 1 }).expect(403);
    await farm.get(`/plan/earliest-delivery?itemId=${ring.id}&qty=1`).expect(403);
    await farm.get('/printing/jobs').expect(200); // printing is still on
    await farm.get('/printing/harvest').expect(200);

    await admin.patch(`/admin/tenants/${farm.tenantId}`, { modules: all.filter((m) => m !== 'printing') }).expect(200);
    await farm.get('/plan').expect(200);
    await farm.get('/printing/jobs').expect(403);
    await farm.get('/printing/harvest').expect(403);
    await farm.get('/printing/file-names').expect(403);
    await farm.get('/printing/review').expect(403);
    await farm.post('/printing/review/done').expect(403);
    await farm.post('/printing/job-links', { jobName: 'x', itemId: ring.id, piecesPerPlate: 1 }).expect(403);
    await farm.post(`/printing/jobs/${new Types.ObjectId()}/harvest`, { good: 1 }).expect(403);
  });

  it('keeps tenants apart', async () => {
    const a = await ready('IsoA', 24);
    const b = await ready('IsoB', 12);
    const ga = await generate(a.farm);
    const rowA = allRows(await overview(a.farm))[0];
    await a.farm.post('/printing/job-links', { jobName: 'ring.3mf', itemId: a.ring.id, piecesPerPlate: 12 }).expect(201);
    const jobA = await runJob(a.farm, a.p1, 'ring.3mf');

    // B sees none of A's plan, profiles, jobs or file names
    const ob = await overview(b.farm);
    expect(ob).toMatchObject({ showing: null, draft: null });
    expect(ob.printers).toHaveLength(1);
    expect(ob.printers[0].rows).toEqual([]);
    expect((await b.farm.get('/printing/jobs').expect(200)).body).toEqual([]);
    expect((await b.farm.get('/printing/harvest').expect(200)).body.ready).toEqual([]);
    expect((await b.farm.get('/printing/review').expect(200)).body.unconfirmed).toEqual([]);
    expect((await b.farm.get('/plan/profiles').expect(200)).body.rows).toHaveLength(1);
    expect((await b.farm.get(`/printing/jobs?printerId=${a.p1}`).expect(200)).body).toEqual([]);

    // and cannot touch A's records: 404, never 403 or 200
    await b.farm.patch(`/plan/rows/${rowA.id}`, { locked: true }).expect(404);
    await b.farm.post(`/plan/weeks/${ga.id}/publish`).expect(404);
    await b.farm.del(`/plan/weeks/${ga.id}`).expect(404);
    await b.farm.post(`/printing/jobs/${jobA.id}/harvest`, { good: 12 }).expect(404);
    await b.farm.post(`/printing/jobs/${jobA.id}/failure`, { reason: '' }).expect(404);
    await b.farm.post(`/printing/jobs/${jobA.id}/result`, { result: 'done' }).expect(404);
    await b.farm.put('/plan/profiles', { itemId: a.ring.id, piecesPerPlate: 1, minutesPerPlate: 1 }).expect(404);
    await b.farm.post('/printing/job-links', { jobName: 'ring.3mf', itemId: a.ring.id, piecesPerPlate: 12 }).expect(404);
    await b.farm.get(`/plan/earliest-delivery?itemId=${a.ring.id}&qty=1`).expect(404);
    // A's row cannot be moved onto B's printer, nor B's file name link reuse A's
    await a.farm.patch(`/plan/rows/${rowA.id}`, { printerId: b.p1 }).expect(404);
    await b.farm.post(`/printers/${b.p1}/state`, { state: 'printing', jobName: 'ring.3mf' }).expect(201);
    await printing.tick(new Date(), b.tenant);
    expect((await b.farm.get('/printing/jobs').expect(200)).body[0]).toMatchObject({ jobName: 'ring.3mf', newFileName: true, item: null });

    // hooks and the summary are tenant-scoped too
    await publish(a.farm, ga.id).expect(201);
    expect(await nextJobFor(b.farm.tenantId, a.p1)).toBeNull();
    expect(await planFilamentNeed(b.farm.tenantId)).toEqual([]);
    expect(await summary.forTenant(b.tenant)).toMatchObject({ planPublished: false, unconfirmedHarvests: 0, newFileNames: 1 });
    expect(await summary.forTenant(a.tenant)).toMatchObject({ planPublished: true, unconfirmedHarvests: 1, newFileNames: 0 });
    // A's data is untouched
    expect(allRows(await overview(a.farm))[0]).toMatchObject({ locked: false, printedPieces: 0 });
  });

  it('plans 20 printers and a few hundred order lines well inside the 10 second target', async () => {
    const farm = await t.newFarm('Big');
    const tenantId = oid(farm.tenantId);
    const client = await mkClient(farm);
    await farm.get('/orders/meta').expect(200);
    const items = await model('Item').insertMany(Array.from({ length: 30 }, (_, i) => ({ tenantId, name: `Item ${String(i).padStart(2, '0')}` })));
    await model('ItemProfile').insertMany(items.map((item, i) => ({
      tenantId, itemId: item._id, variant: '', piecesPerPlate: 4 + (i % 8), minutesPerPlate: 60 + (i % 5) * 45, minutesPerPlateStart: 60, gramsPerPiece: 15,
      filamentLine: { material: 'PLA', brand: 'PolyMax', colour: ['Black', 'White', 'Red'][i % 3] }, needsAMS: i % 9 === 0,
    })));
    await model('Printer').insertMany(Array.from({ length: 20 }, (_, i) => ({
      tenantId, name: `P-${String(i + 1).padStart(2, '0')}`, brand: 'Bambu Lab', model: i % 2 ? 'P1S' : 'X1C', hasAMS: i % 4 === 0, active: true, status: { state: 'idle' },
    })));
    const due = (n: number) => new Date(Date.parse(`${plus(today, n)}T00:00:00Z`));
    const orders = await model('Order').insertMany(Array.from({ length: 60 }, (_, i) => ({
      tenantId, clientId: oid(client.id), number: i + 1, orderDate: due(-2), dueDate: due(1 + (i % 20)), status: 'open',
    })));
    await model('OrderLine').insertMany(orders.flatMap((o, i) => Array.from({ length: 5 }, (_, k) => ({
      tenantId, orderId: o._id, clientId: oid(client.id), itemId: items[(i * 5 + k) % 30]._id, variant: '', qty: 3 + ((i + k) % 12), packOf: 1,
    }))));

    const t0 = performance.now();
    const g = await generate(farm);
    const ms = performance.now() - t0;
    expect(ms).toBeLessThan(5000);
    expect(g.rows).toBeGreaterThan(20);
    const o = await overview(farm);
    expect(o.printers).toHaveLength(20);
    expect(o.setup.openOrders).toBe(60);
    // all 300 lines are accounted for: planned or on the Doesn't fit list
    const totalOrdered = (await model('OrderLine').find({ tenantId }).lean()).reduce((s: number, l: { qty: number }) => s + l.qty, 0);
    const planned = allRows(o).reduce((s, r) => s + r.allocations.reduce((n, a) => n + a.qty, 0), 0);
    const left = o.notFit.reduce((s: number, n: { qty: number }) => s + n.qty, 0);
    expect(planned + left).toBe(totalOrdered);
  }, 60_000);
});
