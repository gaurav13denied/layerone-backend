import { getModelToken } from '@nestjs/mongoose';
import { type Model, Types } from 'mongoose';
import { vi } from 'vitest';
import { IdleService } from '../src/plan/plan.idle.service.js';
import { PrintingService } from '../src/plan/plan.printing.js';
import { bootApp } from './helpers.js';

type Harness = Awaited<ReturnType<typeof bootApp>>;
type Farm = Awaited<ReturnType<Harness['newFarm']>>;

const DAY = 864e5;
const MIN = 60_000;
const plus = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);
const ist = (day: string, hhmm: string) => new Date(`${day}T${hhmm}:00+05:30`);

describe('printer idle time', () => {
  let t: Harness;
  let printing: PrintingService;
  let today: string;
  let monday: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const model = (name: string) => t.app.get<Model<any>>(getModelToken(name), { strict: false });
  const oid = (id: string) => new Types.ObjectId(id);

  beforeAll(async () => {
    t = await bootApp();
    printing = t.app.get(PrintingService, { strict: false });
    const probe = await t.newFarm('Probe');
    today = (await probe.get('/orders/meta').expect(200)).body.today;
    monday = (await probe.get('/plan').expect(200)).body.week;
  }, 120_000);
  afterAll(async () => { await t.close(); });

  /** A manual printer that has existed for a month. */
  async function printer(farm: Farm, name: string) {
    const id = (await farm.post('/printers', { name, brand: 'Bambu Lab', model: 'P1S' }).expect(201)).body.id as string;
    await model('Printer').collection.updateOne({ _id: oid(id) }, { $set: { createdAt: new Date(Date.now() - 30 * DAY) } });
    return id;
  }
  const setState = (farm: Farm, id: string, state: 'idle' | 'printing' | 'harvest' | 'failed', jobName?: string) =>
    farm.post(`/printers/${id}/state`, { state, ...(jobName ? { jobName } : {}) }).expect(201);
  /** The watcher looking every `every` minutes from `from` to `to`. */
  async function watch(farm: Farm, day: string, from: string, to: string, every = 4) {
    for (let at = ist(day, from).getTime(); at <= ist(day, to).getTime(); at += every * MIN) await printing.tick(new Date(at), farm.tenantId);
  }
  const counters = async (printerId: string, day: string) => {
    const d = await model('IdleDay').findOne({ printerId: oid(printerId), day }).lean();
    const min = (k: string) => Math.round((d?.[k] ?? 0) / 6) / 10;
    return {
      busy: min('busySec'), wait: min('harvestWaitSec'), planned: min('idlePlannedSec'), unplanned: min('idleUnplannedSec'),
      failed: min('failedSec'), offline: min('offlineSec'),
    };
  };
  const periods = async (farm: Farm, printerId: string) =>
    ((await farm.get(`/printing/idle?printerId=${printerId}`).expect(200)).body as { kind: string; from: string; to: string; minutes: number }[])
      .map((p) => `${p.kind} ${p.from.slice(0, 16)}→${p.to.slice(11, 16)} ${p.minutes}`)
      .reverse();
  const utc = (day: string, hhmm: string) => ist(day, hhmm).toISOString().slice(0, 16);
  const report = async (farm: Farm, from: string, to: string) => (await farm.get(`/reports/production?from=${from}&to=${to}`).expect(200)).body;

  it('records idle from when a printer is free until it prints again, split by kind', async () => {
    const farm = await t.newFarm('Idle');
    const p = await printer(farm, 'P1S-1');
    const D = plus(today, -3);
    await setState(farm, p, 'idle');
    await watch(farm, D, '10:00', '10:08');
    await setState(farm, p, 'printing', 'a.gcode');
    await watch(farm, D, '10:12', '10:20');
    await setState(farm, p, 'harvest');
    await watch(farm, D, '10:24', '10:32');
    await setState(farm, p, 'printing', 'b.gcode');
    await watch(farm, D, '10:36', '10:40');
    // idle 10:00-10:12 (the change is noticed at 10:12), busy to 10:24, waiting 10:24-10:36, busy again
    expect(await counters(p, D)).toEqual({ busy: 16, wait: 12, planned: 0, unplanned: 12, failed: 0, offline: 0 });
    expect(await periods(farm, p)).toEqual([
      `idle_unplanned ${utc(D, '10:00')}→${utc(D, '10:12').slice(11)} 12`,
      `harvest_wait ${utc(D, '10:24')}→${utc(D, '10:36').slice(11)} 12`,
    ]);
  });

  it('invents nothing over a gap, and carries on from what was saved after a restart', async () => {
    const farm = await t.newFarm('Gaps');
    const p = await printer(farm, 'P1S-1');
    const D = plus(today, -3);
    await setState(farm, p, 'idle');
    await watch(farm, D, '10:00', '10:04');
    // the server slept for two hours
    await watch(farm, D, '12:00', '12:04');
    expect((await counters(p, D)).unplanned).toBe(8);
    expect(await periods(farm, p)).toEqual([
      `idle_unplanned ${utc(D, '10:00')}→${utc(D, '10:04').slice(11)} 4`,
      `idle_unplanned ${utc(D, '12:00')}→${utc(D, '12:04').slice(11)} 4`,
    ]);
    // the cursor is in the database: a "new" watcher within five minutes carries the period on
    expect(await model('PrinterWatch').findOne({ printerId: oid(p) }).lean()).toMatchObject({ observedAt: ist(D, '12:04'), mode: 'idle_unplanned' });
    await printing.tick(ist(D, '12:08'), farm.tenantId);
    expect((await periods(farm, p)).at(-1)).toBe(`idle_unplanned ${utc(D, '12:00')}→${utc(D, '12:08').slice(11)} 8`);
    // looking every 30 seconds writes every two minutes and loses nothing
    await watch(farm, D, '12:08', '12:20', 0.5);
    expect((await counters(p, D)).unplanned).toBe(24);
    // the same moment twice, or an earlier one, adds nothing
    await printing.tick(ist(D, '12:20'), farm.tenantId);
    await printing.tick(ist(D, '12:18'), farm.tenantId);
    expect((await counters(p, D)).unplanned).toBe(24);
  });

  it("counts only the location's working hours, and offline is not idle", async () => {
    const farm = await t.newFarm('Hours');
    const settings = (await farm.get('/settings').expect(200)).body;
    const main = settings.locations[0];
    await farm.patch(`/settings/locations/${main.id}`, { opensAt: '10:00', closesAt: '18:00' }).expect(200);
    const p = await printer(farm, 'P1S-1');
    const D = plus(today, -3);
    await setState(farm, p, 'idle');
    await watch(farm, D, '09:52', '10:04');
    await watch(farm, D, '17:54', '18:10');
    await watch(farm, D, '22:00', '22:08');
    expect((await counters(p, D)).unplanned).toBe(10); // 10:00-10:04 and 17:54-18:00
    await model('Printer').updateOne({ _id: oid(p) }, { $set: { 'status.state': 'offline' } });
    await watch(farm, D, '11:00', '11:08');
    expect(await counters(p, D)).toMatchObject({ unplanned: 10, offline: 8 });

    const r = await report(farm, D, D);
    expect(r.kpis).toMatchObject({
      idleHours: 0.2, idleNothingPlannedHours: 0.2, waitingToHarvestHours: 0, idleWorkPlannedHours: 0,
      observedHours: 0.2, offlineHours: 0.1, workingHours: 8, observedPct: 2.1,
    });
  });

  it('knows work was planned, and that a confirmed plate is no longer waiting', async () => {
    const farm = await t.newFarm('Planned');
    const client = (await farm.post('/clients', { name: 'Orbit Toys' }).expect(201)).body;
    const ring = (await farm.post('/items', { name: 'Ring Stand' }).expect(201)).body;
    await farm.put('/plan/profiles', { itemId: ring.id, piecesPerPlate: 12, minutesPerPlate: 60 }).expect(200);
    const p = await printer(farm, 'P1S-1');
    await farm.post('/orders', { clientId: client.id, lines: [{ itemId: ring.id, qty: 48 }] }).expect(201);
    await setState(farm, p, 'idle');
    // nothing published yet: nothing planned
    await watch(farm, today, '09:00', '09:04');
    const draft = (await farm.post('/plan/generate', {}).expect(201)).body;
    await watch(farm, today, '09:20', '09:24'); // a draft is not the plan
    await farm.post(`/plan/weeks/${draft.id}/publish`).expect(201);
    await watch(farm, today, '09:40', '09:48');
    expect(await counters(p, today)).toMatchObject({ unplanned: 8, planned: 8, wait: 0 });

    await farm.post('/printing/job-links', { jobName: 'ring.gcode', itemId: ring.id, piecesPerPlate: 12 }).expect(201);
    await setState(farm, p, 'printing', 'ring.gcode');
    await watch(farm, today, '10:00', '10:04');
    await setState(farm, p, 'harvest');
    await watch(farm, today, '10:08', '10:16');
    expect(await counters(p, today)).toMatchObject({ wait: 8, planned: 8 });
    // the harvest is confirmed but the printer still says "finished" (as Bambu does)
    const job = await model('PrintJob').findOne({ tenantId: oid(farm.tenantId), result: 'done' }).lean();
    await model('PrintJob').updateOne({ _id: job._id }, { $set: { harvestedAt: ist(today, '10:17'), harvestedBy: oid(farm.userId), good: 12 } });
    await watch(farm, today, '10:20', '10:28');
    // 10:16-10:20 was seen as waiting; from 10:20 it is free with work still on the plan
    expect(await counters(p, today)).toMatchObject({ wait: 12, planned: 16 });
  });

  it('a connected printer that stops reporting is unknown, not idle', async () => {
    const farm = await t.newFarm('Stale');
    const settings = (await farm.get('/settings').expect(200)).body;
    const main = settings.locations[0];
    // round the clock, set directly so the result does not depend on when the test runs
    await model('Location').updateOne({ _id: oid(main.id) }, { $set: { opensAt: '00:00', closesAt: '00:00' } });
    const account = (await farm.post('/printer-accounts', { label: 'Shed', connection: 'moonraker' }).expect(201)).body;
    const key = (await farm.post('/connectors', { name: 'PC' }).expect(201)).body.key as string;
    await t.http().post('/api/connector/sync').set('x-connector-key', key).send({ accountId: account.id, printers: [{ serial: 'K1', name: 'K1-1', state: 'idle' }] }).expect(201);
    const now = Date.now();
    // the connector stops here; the app keeps showing "idle"
    for (let m = 0; m <= 60; m += 4) await printing.tick(new Date(now + m * MIN), farm.tenantId);
    const days = await model('IdleDay').find({ tenantId: oid(farm.tenantId) }).lean();
    const idle = days.reduce((s: number, d: { idleUnplannedSec: number }) => s + d.idleUnplannedSec, 0);
    // only while the status was still fresh (15 minutes)
    expect(idle / 60).toBeGreaterThanOrEqual(12);
    expect(idle / 60).toBeLessThanOrEqual(16.1);
  });

  it('shows idle figures with coverage in the Production report and the weekly review', async () => {
    const farm = await t.newFarm('Report');
    const a = await printer(farm, 'A');
    const b = await printer(farm, 'B');
    const D = plus(monday, -5); // a day of last week
    const empty = await report(farm, plus(monday, -7), plus(monday, -1));
    expect(empty.kpis).toMatchObject({ idleHours: null, idleNothingPlannedHours: null });
    expect(empty.kpis).not.toHaveProperty('observedPct');
    expect(empty.table.columns.map((c: { key: string }) => c.key)).not.toContain('idleNothingHours');
    expect(empty.notes.join(' ')).toMatch(/cannot be reported yet/);

    await setState(farm, a, 'idle');
    await setState(farm, b, 'printing', 'long.gcode');
    await watch(farm, D, '09:00', '12:00'); // three hours watched, of twelve
    await setState(farm, a, 'harvest');
    await watch(farm, D, '12:04', '13:04');

    const r = await report(farm, D, D);
    expect(r.kpis).toMatchObject({
      waitingToHarvestHours: 1, idleNothingPlannedHours: 3.1, idleWorkPlannedHours: 0, idleHours: 4.1,
      observedHours: 8.1, workingHours: 24, observedPct: 33.9,
    });
    const rowA = r.table.rows.find((x: { printer: string }) => x.printer === 'A');
    expect(rowA).toMatchObject({ idleWaitingHours: 1, idlePlannedHours: 0, idleNothingHours: 3.1, observedPct: 33.9 });
    expect(r.table.rows.find((x: { printer: string }) => x.printer === 'B')).toMatchObject({ idleWaitingHours: 0, idleNothingHours: 0 });
    expect(r.charts.idleByKind).toEqual([
      { label: 'Waiting to be harvested', count: 1 }, { label: 'Idle, work planned', count: 0 }, { label: 'Idle, nothing planned', count: 3.1 },
    ]);
    expect(r.charts.idleByPrinter[0]).toMatchObject({ label: 'A', waiting: 1, nothing: 3.1 });
    expect(r.notes.join(' ')).toMatch(/watched 33\.9% of the working hours/);
    const csv = await farm.get(`/reports/production?from=${D}&to=${D}&format=csv`).expect(200);
    expect(csv.text).toContain('Idle: nothing planned');

    const review = (await farm.get('/printing/review').expect(200)).body;
    expect(review.lastWeek.idle).toMatchObject({ waitingToHarvestHours: 1, idleNothingPlannedHours: 3.1, observedHours: 8.1 });
    expect(review.lastWeek.printers.map((x: { printer: string; idle: { waitingToHarvestHours: number } | null }) => [x.printer, x.idle?.waitingToHarvestHours])).toEqual([['A', 1], ['B', 0]]);

    // idle time does not change planned capacity: real capacity is already busy hours only
    const plan = (await farm.get('/plan').expect(200)).body;
    expect(plan.printers.map((x: { capacityHours: number }) => x.capacityHours)).toEqual([112, 112]);

    // another farm sees none of it
    const other = await t.newFarm('Other');
    expect((await other.get('/printing/idle').expect(200)).body).toEqual([]);
    expect((await other.get(`/printing/idle?printerId=${a}`).expect(200)).body).toEqual([]);
    expect((await report(other, D, D)).kpis).toMatchObject({ idleHours: null });
    expect((await other.get('/printing/review').expect(200)).body.lastWeek).toEqual({ week: plus(monday, -7), printers: [] });
  });

  it('periods are for those who see printing, behind the module; a recording fault does not stop the job log; records expire', async () => {
    const farm = await t.newFarm('Access');
    await (await farm.member('operator')).get('/printing/idle').expect(200);
    await (await farm.member('packer')).get('/printing/idle').expect(403);
    await (await farm.member('accountant')).get('/printing/idle').expect(403);
    await farm.get('/printing/idle?printerId=nope').expect(400);
    await t.http().get('/api/printing/idle').expect(401);

    const p = await printer(farm, 'P1S-1');
    const broken = vi.spyOn(t.app.get(IdleService, { strict: false }), 'record').mockRejectedValue(new Error('boom'));
    await setState(farm, p, 'printing', 'x.gcode');
    await expect(printing.tick(ist(today, '10:00'), farm.tenantId)).resolves.toMatchObject({ events: 1 });
    broken.mockRestore();
    expect(await model('PrintJob').countDocuments({ tenantId: oid(farm.tenantId) })).toBe(1);

    await (await t.superAdmin()).patch(`/admin/tenants/${farm.tenantId}`, { modules: ['plan'] }).expect(200);
    await farm.get('/printing/idle').expect(403);

    for (const [name, key] of [['IdlePeriod', { to: 1 }], ['IdleDay', { date: 1 }]] as const) {
      await model(name).init();
      expect((await model(name).collection.indexes()).find((i) => i.expireAfterSeconds !== undefined)).toMatchObject({ key, expireAfterSeconds: 400 * 86_400 });
    }
  });
});
