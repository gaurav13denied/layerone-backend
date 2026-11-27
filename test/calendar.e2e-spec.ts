import { getModelToken } from '@nestjs/mongoose';
import type { Model } from 'mongoose';
import { NextJobService } from '../src/calendar/calendar.next-job.js';
import { CalendarService } from '../src/calendar/calendar.service.js';
import { CalendarSummaryService } from '../src/calendar/calendar.summary.js';
import { bootApp } from './helpers.js';

type Farm = Awaited<ReturnType<Awaited<ReturnType<typeof bootApp>>['newFarm']>>;
interface Ev {
  id: string; kind: string; printer: string; title: string; start: string; end: string; day: string; time: string; finishAt: string | null;
  afterHours: boolean; note: string; percent: number | null; minutesLeft: number | null; minutesWaiting: number | null; location: string;
  details: string[]; nextJob: unknown; reminderMinutes: number;
}

/** A farm-local (India) wall-clock time as an instant. */
const ist = (s: string) => new Date(`${s}:00+05:30`);
const octets = (s: string) => new TextEncoder().encode(s).length;
const unfold = (ics: string) => ics.replace(/\r\n /g, '');

/** Printer calendar: agenda from live printer status, settings, the iCalendar feed and the dashboard summary. */
describe('printer calendar', () => {
  let t: Awaited<ReturnType<typeof bootApp>>;
  beforeAll(async () => { t = await bootApp(); }, 120_000);
  afterAll(async () => { await t.close(); });

  const model = (name: string) => t.app.get<Model<Record<string, unknown>>>(getModelToken(name));

  /** Adds a printer and writes its live status the way a sync would. */
  async function addPrinter(farm: Farm, name: string, status: { state: string; percent?: number; minutesLeft?: number; jobName?: string; updatedAt: Date }, location?: string) {
    const res = await farm.post('/printers', { name, ...(location ? { location } : {}) }).expect(201);
    await model('Printer').updateOne(
      { _id: res.body.id },
      { $set: { status: { state: status.state, percent: status.percent ?? 0, minutesLeft: status.minutesLeft ?? 0, jobName: status.jobName ?? '', updatedAt: status.updatedAt } } },
    );
    return res.body.id as string;
  }
  const minsAgo = (m: number) => new Date(Date.now() - m * 60_000);

  /* ---------- access ---------- */

  it('needs a token; super admins (no farm) are refused', async () => {
    await t.http().get('/api/calendar').expect(401);
    await t.http().get('/api/calendar/settings').expect(401);
    await t.http().post('/api/calendar/feed-token').expect(401);
    const admin = await t.superAdmin();
    await admin.get('/calendar').expect(403);
  });

  it('owner, manager and operator may see it; packer and accountant may not', async () => {
    const farm = await t.newFarm('Roles');
    await farm.post('/calendar/feed-token').expect(201);
    for (const role of ['manager', 'operator'] as const) {
      const m = await farm.member(role);
      await m.get('/calendar').expect(200);
      await m.get('/calendar/settings').expect(200);
      await m.get('/calendar/feed').expect(200);
    }
    for (const role of ['packer', 'accountant'] as const) {
      const m = await farm.member(role);
      await m.get('/calendar').expect(403);
      await m.get('/calendar/settings').expect(403);
      await m.get('/calendar/feed').expect(403);
      await m.patch('/calendar/settings', { reminderMinutes: 5 }).expect(403);
      await m.post('/calendar/feed-token').expect(403);
    }
  });

  it('is refused unless both Printing and Printer calendar are switched on', async () => {
    const farm = await t.newFarm('Gate');
    const admin = await t.superAdmin();
    const { body: feed } = await farm.post('/calendar/feed-token').expect(201);
    const all = (await farm.get('/auth/me')).body.tenant.modules as string[];
    const refused = async () => {
      await farm.get('/calendar').expect(403);
      await farm.get('/calendar/settings').expect(403);
      await farm.patch('/calendar/settings', { reminderMinutes: 5 }).expect(403);
      await farm.get('/calendar/feed').expect(403);
      await farm.post('/calendar/feed-token').expect(403);
      await farm.del('/calendar/feed-token').expect(403);
      await t.http().get(`/api${feed.path}`).expect(404); // the link stops working too
    };

    await admin.patch(`/admin/tenants/${farm.tenantId}`, { modules: all.filter((m) => m !== 'calendar') }).expect(200);
    await refused();
    await admin.patch(`/admin/tenants/${farm.tenantId}`, { modules: all.filter((m) => m !== 'printing') }).expect(200);
    await refused();
    await admin.patch(`/admin/tenants/${farm.tenantId}`, { modules: all }).expect(200);
    await farm.get('/calendar').expect(200);
    await t.http().get(`/api${feed.path}`).expect(200);
  });

  /* ---------- agenda ---------- */

  it('a farm with no printers has an empty agenda and honest Google status', async () => {
    const farm = await t.newFarm('Empty');
    const res = await farm.get('/calendar').expect(200);
    expect(res.body.events).toEqual([]);
    expect(res.body.timeline).toEqual([]);
    expect(res.body.counts.printers).toBe(0);
    expect(res.body.kpis).toEqual({ finishingToday: 0, readyToHarvest: 0, idleNow: 0, failedNow: 0, nextFinish: null });
    expect(res.body.timeZone).toBe('Asia/Kolkata');
    expect(res.body.google.connected).toBe(false);
    expect(res.body.google.note).toMatch(/not connected/i);
    expect(res.body.feed).toEqual({ enabled: false, path: null, createdAt: null });
    expect(res.body.multiLocation).toBe(false);
    expect(res.body.nextJobsKnown).toBe(true); // the weekly plan now supplies next jobs
    expect(res.body.settings).toEqual({ reminderMinutes: 10, eventMinutes: 15, eveningReminderAt: '20:30', locations: [], showOrders: false });
    // nothing Google-related is stored
    const doc = await model('CalendarSettings').findOne({ tenantId: farm.tenantId }).lean();
    expect(doc).toBeTruthy();
    expect(doc).not.toHaveProperty('googleAccount');
    expect(doc).not.toHaveProperty('calendarId');
  });

  it('builds events from live printer status over HTTP', async () => {
    const farm = await t.newFarm('Live');
    await addPrinter(farm, 'P1S-1', { state: 'printing', percent: 40, minutesLeft: 90, jobName: 'Ring Stand x12', updatedAt: minsAgo(20) });
    await addPrinter(farm, 'P1S-2', { state: 'harvest', percent: 100, jobName: 'Pen Cup x4', updatedAt: minsAgo(42) });
    await addPrinter(farm, 'P1S-3', { state: 'idle', updatedAt: minsAgo(300) });
    await addPrinter(farm, 'P1S-4', { state: 'failed', jobName: 'Vase', updatedAt: minsAgo(5) });
    await addPrinter(farm, 'P1S-5', { state: 'offline', updatedAt: minsAgo(900) });

    const res = await farm.get('/calendar').expect(200);
    const events = res.body.events as Ev[];
    const by = (kind: string) => events.filter((e) => e.kind === kind);

    const [finish] = by('finish');
    expect(finish.title).toBe('P1S-1 done · next —');
    expect(finish.nextJob).toBeNull();
    expect(finish.percent).toBe(40);
    expect([69, 70]).toContain(finish.minutesLeft);
    // finish = updatedAt + minutesLeft, i.e. about 70 minutes from now
    expect(Math.abs(new Date(finish.finishAt!).getTime() - (Date.now() + 70 * 60_000))).toBeLessThan(60_000);
    expect(new Date(finish.end).getTime() - new Date(finish.start).getTime()).toBe(15 * 60_000);
    expect(finish.details).toContain('On the plate: Ring Stand x12');

    const [waiting] = by('waiting');
    expect(waiting.printer).toBe('P1S-2');
    expect([42, 43]).toContain(waiting.minutesWaiting);

    expect(by('idle').map((e) => e.title)).toEqual(['P1S-3 idle']);
    expect(by('failed').map((e) => e.title)).toEqual(['P1S-4 failed']);
    expect(by('evening')).toHaveLength(1);
    expect(events.some((e) => e.printer === 'P1S-5')).toBe(false);

    expect(res.body.counts).toEqual({ printers: 5, printing: 1, paused: 0, harvest: 1, idle: 1, failed: 1, offline: 1 });
    expect(res.body.kpis.readyToHarvest).toBe(1);
    expect(res.body.kpis.idleNow).toBe(1);
    expect(res.body.kpis.failedNow).toBe(1);
    expect(res.body.kpis.nextFinish.printer).toBe('P1S-1');
    expect(res.body.timeline).toHaveLength(5);
    // events are computed, never stored
    expect(t.app.get(getModelToken('CalendarSettings'))).toBeTruthy();
    expect(Object.keys(res.body.events[0])).not.toContain('tenantId');
  });

  it('with a fixed clock: finish arithmetic, after-hours shift, harvest waiting and the evening reminder', async () => {
    const farm = await t.newFarm('Clock');
    const calendar = t.app.get(CalendarService);
    await addPrinter(farm, 'A-day', { state: 'printing', percent: 10, minutesLeft: 60, jobName: 'Clip', updatedAt: ist('2026-11-27T19:00') });
    await addPrinter(farm, 'B-night', { state: 'printing', percent: 5, minutesLeft: 430, jobName: 'Bracket', updatedAt: ist('2026-11-27T19:00') });
    await addPrinter(farm, 'C-long', { state: 'printing', percent: 1, minutesLeft: 620, jobName: 'Lamp Shade', updatedAt: ist('2026-11-27T18:00') });
    await addPrinter(farm, 'D-wait', { state: 'harvest', percent: 100, jobName: 'Pen Cup', updatedAt: ist('2026-11-27T18:18') });

    const { result } = await calendar.build(farm.tenantId, ist('2026-11-27T19:00'));
    const ev = (name: string) => result.events.find((e) => e.printer === name)!;

    expect(ev('A-day').finishAt).toEqual(ist('2026-11-27T20:00'));
    expect(ev('A-day').start).toEqual(ist('2026-11-27T20:00'));
    expect(ev('A-day').afterHours).toBe(false);

    // 19:00 + 430 min = 02:10, outside Main's 09:00–21:00
    expect(ev('B-night').finishAt).toEqual(ist('2026-11-28T02:10'));
    expect(ev('B-night').start).toEqual(ist('2026-11-28T09:00'));
    expect(ev('B-night').note).toBe('Finishes 02:10 after hours · first thing in the morning');

    expect(ev('D-wait').kind).toBe('waiting');
    expect(ev('D-wait').minutesWaiting).toBe(42);

    const evening = result.events.find((e) => e.kind === 'evening')!;
    expect(evening.start).toEqual(ist('2026-11-27T20:30'));
    expect(evening.details).toEqual(['C-long · Lamp Shade · 9h 20m left · runs overnight, finishes 04:20']);

    expect(result.kpis.finishingToday).toBe(1);
    expect(result.kpis.nextFinish).toMatchObject({ printer: 'A-day', inMinutes: 60 });
  });

  it('uses the hours of the matching location (any letter case), else the default location', async () => {
    const farm = await t.newFarm('Hours');
    const calendar = t.app.get(CalendarService);
    await farm.get('/settings').expect(200); // creates "Main" 09:00–21:00
    const nagpur = await farm.post('/settings/locations', { name: 'Nagpur', opensAt: '07:00', closesAt: '23:30' }).expect(201);
    const at = ist('2026-11-27T20:00');
    await addPrinter(farm, 'N1', { state: 'printing', minutesLeft: 150, updatedAt: at }, 'nagpur');
    await addPrinter(farm, 'M1', { state: 'printing', minutesLeft: 150, updatedAt: at }, 'Back room');

    const { result } = await calendar.build(farm.tenantId, at);
    const n1 = result.events.find((e) => e.printer === 'N1')!;
    const m1 = result.events.find((e) => e.printer === 'M1')!;
    expect(n1.afterHours).toBe(false);
    expect(n1.start).toEqual(ist('2026-11-27T22:30'));
    expect(m1.afterHours).toBe(true);
    expect(m1.start).toEqual(ist('2026-11-28T09:00'));

    const res = await farm.get('/calendar').expect(200);
    expect(res.body.multiLocation).toBe(true);
    expect(res.body.locations.map((l: { name: string }) => l.name).sort()).toEqual(['Main', 'Nagpur']);

    // include only Nagpur
    await farm.patch('/calendar/settings', { locations: [nagpur.body.id] }).expect(200);
    const only = await calendar.build(farm.tenantId, at);
    expect(only.result.events.filter((e) => e.kind === 'finish').map((e) => e.printer)).toEqual(['N1']);
    await farm.patch('/calendar/settings', { locations: [] }).expect(200);
    expect((await calendar.build(farm.tenantId, at)).result.counts.printers).toBe(2);
  });

  it('takes next jobs only from the registered provider', async () => {
    const farm = await t.newFarm('Next');
    const other = await t.newFarm('NextOther');
    const id = await addPrinter(farm, 'P1S-3', { state: 'idle', updatedAt: minsAgo(10) });
    await addPrinter(other, 'X1', { state: 'idle', updatedAt: minsAgo(10) });
    const next = t.app.get(NextJobService);
    const seen: string[] = [];
    next.setProvider((tenantId, ids) => {
      seen.push(String(tenantId));
      return ids.includes(id) ? { [id]: { label: 'Pen Cup ×4', minutes: 600 } } : {};
    });
    try {
      const res = await farm.get('/calendar').expect(200);
      expect(res.body.nextJobsKnown).toBe(true);
      const events = res.body.events as Ev[];
      expect(events.find((e) => e.kind === 'idle')!.title).toBe('P1S-3 idle · start Pen Cup ×4');
      expect(events.find((e) => e.kind === 'evening')!.details).toEqual(['P1S-3 · start Pen Cup ×4 · 10h 00m']);
      expect(seen).toEqual([farm.tenantId]); // asked for this farm only
      const o = await other.get('/calendar').expect(200);
      expect((o.body.events as Ev[]).find((e) => e.kind === 'idle')!.title).toBe('X1 idle');
    } finally {
      next.setProvider(null);
    }
    const res = await farm.get('/calendar').expect(200);
    expect((res.body.events as Ev[]).find((e) => e.kind === 'idle')!.title).toBe('P1S-3 idle');
  });

  /* ---------- settings ---------- */

  it('creates settings lazily, once, with the spec defaults', async () => {
    const farm = await t.newFarm('Lazy');
    expect(await model('CalendarSettings').countDocuments({ tenantId: farm.tenantId })).toBe(0);
    const [a, b] = await Promise.all([farm.get('/calendar/settings').expect(200), farm.get('/calendar/settings').expect(200)]);
    expect(a.body).toEqual({ reminderMinutes: 10, eventMinutes: 15, eveningReminderAt: '20:30', locations: [], showOrders: false });
    expect(b.body).toEqual(a.body);
    expect(await model('CalendarSettings').countDocuments({ tenantId: farm.tenantId })).toBe(1);
  });

  it('owner and manager change settings; an operator cannot', async () => {
    const farm = await t.newFarm('Edit');
    const manager = await farm.member('manager');
    const operator = await farm.member('operator');
    const res = await farm.patch('/calendar/settings', { reminderMinutes: 5, eventMinutes: 30, eveningReminderAt: '19:45' }).expect(200);
    expect(res.body).toEqual({ reminderMinutes: 5, eventMinutes: 30, eveningReminderAt: '19:45', locations: [], showOrders: false });
    // only what was sent changes
    expect((await manager.patch('/calendar/settings', { reminderMinutes: 0 }).expect(200)).body)
      .toEqual({ reminderMinutes: 0, eventMinutes: 30, eveningReminderAt: '19:45', locations: [], showOrders: false });
    await operator.patch('/calendar/settings', { reminderMinutes: 20 }).expect(403);
    expect((await operator.get('/calendar/settings').expect(200)).body.reminderMinutes).toBe(0);

    // the settings drive the events
    await addPrinter(farm, 'A', { state: 'printing', minutesLeft: 60, updatedAt: ist('2026-11-27T10:00') });
    const { result } = await t.app.get(CalendarService).build(farm.tenantId, ist('2026-11-27T10:00'));
    const finish = result.events.find((e) => e.kind === 'finish')!;
    expect(finish.end.getTime() - finish.start.getTime()).toBe(30 * 60_000);
    expect(finish.reminderMinutes).toBe(0);
    expect(result.events.find((e) => e.kind === 'evening')!.start).toEqual(ist('2026-11-27T19:45'));
  });

  it('validates settings', async () => {
    const farm = await t.newFarm('Valid');
    const other = await t.newFarm('ValidOther');
    const theirs = (await other.get('/settings').expect(200)).body.locations[0].id as string;
    const mine = (await farm.get('/settings').expect(200)).body.locations[0].id as string;
    const bad: object[] = [
      { reminderMinutes: -1 }, { reminderMinutes: 121 }, { reminderMinutes: 2.5 }, { reminderMinutes: '10' },
      { eventMinutes: 4 }, { eventMinutes: 121 }, { eventMinutes: 0 },
      { eveningReminderAt: '25:00' }, { eveningReminderAt: '8:30' }, { eveningReminderAt: '20:60' }, { eveningReminderAt: 'evening' },
      { locations: 'all' }, { locations: ['nope'] }, { locations: [mine, mine] },
      { locations: [theirs] }, // another farm's location
    ];
    for (const body of bad) await farm.patch('/calendar/settings', body).expect(400);
    expect((await farm.get('/calendar/settings')).body).toEqual({ reminderMinutes: 10, eventMinutes: 15, eveningReminderAt: '20:30', locations: [], showOrders: false });
    // unknown and tenant fields are dropped, never saved
    const res = await farm.patch('/calendar/settings', { locations: [mine], tenantId: other.tenantId, feedToken: 'x', googleAccount: 'a@b.c' }).expect(200);
    expect(res.body.locations).toEqual([mine]);
    expect(await model('CalendarSettings').countDocuments({ tenantId: farm.tenantId })).toBe(1);
    expect(await model('CalendarSettings').countDocuments({ tenantId: other.tenantId, locations: { $ne: [] } })).toBe(0);
    const doc = await model('CalendarSettings').findOne({ tenantId: farm.tenantId }).select('+feedToken').lean();
    expect(doc!.feedToken).toBeUndefined();
    expect(doc).not.toHaveProperty('googleAccount');
  });

  /* ---------- tenant isolation ---------- */

  it('one farm never sees another farm’s printers, settings or link', async () => {
    const a = await t.newFarm('IsoA');
    const b = await t.newFarm('IsoB');
    await addPrinter(a, 'A-only', { state: 'printing', minutesLeft: 60, jobName: 'Secret job', updatedAt: minsAgo(1) });
    await a.patch('/calendar/settings', { reminderMinutes: 33 }).expect(200);
    const feedA = (await a.post('/calendar/feed-token').expect(201)).body;

    const res = await b.get('/calendar').expect(200);
    expect(res.body.events).toEqual([]);
    expect(JSON.stringify(res.body)).not.toContain('A-only');
    expect(res.body.settings.reminderMinutes).toBe(10);
    expect(res.body.feed.enabled).toBe(false);
    expect((await b.get('/calendar/feed').expect(200)).body.path).toBeNull();

    const feedB = (await b.post('/calendar/feed-token').expect(201)).body;
    expect(feedB.path).not.toBe(feedA.path);
    const icsB = await t.http().get(`/api${feedB.path}`).expect(200);
    expect(icsB.text).not.toContain('A-only');
    expect(icsB.text).not.toContain('VEVENT');
    expect((await t.http().get(`/api${feedA.path}`).expect(200)).text).toContain('A-only');
    // B rotating its link leaves A's untouched
    await b.post('/calendar/feed-token').expect(201);
    await t.http().get(`/api${feedA.path}`).expect(200);
  });

  /* ---------- calendar link ---------- */

  it('only the owner creates, rotates and switches off the link; the team can read it', async () => {
    const farm = await t.newFarm('Link');
    const manager = await farm.member('manager');
    const operator = await farm.member('operator');
    await manager.post('/calendar/feed-token').expect(403);
    await operator.post('/calendar/feed-token').expect(403);
    const created = (await farm.post('/calendar/feed-token').expect(201)).body;
    expect(created.enabled).toBe(true);
    expect(created.path).toMatch(/^\/calendar\/feed\.ics\?token=[A-Za-z0-9_-]{43}$/);
    expect(new Date(created.createdAt).getTime()).toBeGreaterThan(Date.now() - 60_000);
    expect((await operator.get('/calendar/feed').expect(200)).body.path).toBe(created.path);
    expect((await manager.get('/calendar').expect(200)).body.feed.path).toBe(created.path);
    await manager.del('/calendar/feed-token').expect(403);
    await t.http().get(`/api${created.path}`).expect(200);
    expect((await farm.del('/calendar/feed-token').expect(200)).body).toEqual({ enabled: false, path: null, createdAt: null });
    await t.http().get(`/api${created.path}`).expect(404);
  });

  it('wrong, missing and rotated tokens are refused; a suspended farm’s link stops', async () => {
    const farm = await t.newFarm('Token');
    await addPrinter(farm, 'P1', { state: 'idle', updatedAt: minsAgo(1) });
    const first = (await farm.post('/calendar/feed-token').expect(201)).body.path as string;
    await t.http().get('/api/calendar/feed.ics').expect(401);
    await t.http().get('/api/calendar/feed.ics?token=').expect(401);
    await t.http().get('/api/calendar/feed.ics?token=short').expect(401);
    await t.http().get('/api/calendar/feed.ics?token[$ne]=x').expect(401); // not a plain string
    await t.http().get(`/api/calendar/feed.ics?token=${'A'.repeat(43)}`).expect(404);
    await t.http().get(`/api${first}`).expect(200);

    const second = (await farm.post('/calendar/feed-token').expect(201)).body.path as string;
    expect(second).not.toBe(first);
    await t.http().get(`/api${first}`).expect(404); // the old link is dead at once
    await t.http().get(`/api${second}`).expect(200);

    const admin = await t.superAdmin();
    await admin.patch(`/admin/tenants/${farm.tenantId}`, { status: 'suspended' }).expect(200);
    await t.http().get(`/api${second}`).expect(404);
    await admin.patch(`/admin/tenants/${farm.tenantId}`, { status: 'active' }).expect(200);
    await t.http().get(`/api${second}`).expect(200);
  });

  it('the right token returns a valid iCalendar with one VEVENT per event', async () => {
    const farm = await t.newFarm('Feed');
    await farm.patch('/calendar/settings', { reminderMinutes: 12 }).expect(200);
    await addPrinter(farm, 'P1S-1', { state: 'printing', percent: 40, minutesLeft: 600, jobName: 'Ring; Stand, x12 — a long plate name that makes the description line fold more than once', updatedAt: minsAgo(1) });
    await addPrinter(farm, 'P1S-2', { state: 'harvest', percent: 100, jobName: 'Pen Cup', updatedAt: minsAgo(30) });
    await addPrinter(farm, 'P1S-3', { state: 'idle', updatedAt: minsAgo(30) });
    await addPrinter(farm, 'P1S-4', { state: 'failed', jobName: 'Vase', updatedAt: minsAgo(3) });
    const path = (await farm.post('/calendar/feed-token').expect(201)).body.path as string;

    const events = (await farm.get('/calendar').expect(200)).body.events as Ev[];
    expect(events).toHaveLength(5); // finish, waiting, idle, failed, evening

    const res = await t.http().get(`/api${path}`).expect(200); // no Authorization header
    expect(res.headers['content-type']).toBe('text/calendar; charset=utf-8');
    const ics = res.text;
    expect(ics.startsWith('BEGIN:VCALENDAR\r\nVERSION:2.0\r\n')).toBe(true);
    expect(ics.endsWith('END:VCALENDAR\r\n')).toBe(true);
    for (const line of ics.split('\r\n')) expect(octets(line)).toBeLessThanOrEqual(75);
    expect(ics.split('\r\n').some((l) => l.startsWith(' '))).toBe(true); // something really was folded

    const lines = unfold(ics).split('\r\n');
    expect(lines.filter((l) => l === 'BEGIN:VEVENT')).toHaveLength(events.length);
    expect(lines.filter((l) => l === 'END:VEVENT')).toHaveLength(events.length);
    const uids = lines.filter((l) => l.startsWith('UID:')).sort();
    expect(uids).toEqual(events.map((e) => `UID:${e.id}@${farm.tenantId}.layerone`).sort());
    expect(new Set(uids).size).toBe(uids.length);

    // escaped separators
    const desc = lines.find((l) => l.startsWith('DESCRIPTION:') && l.includes('Ring'))!;
    expect(desc).toContain('On the plate: Ring\\; Stand\\, x12 — a long plate name');
    expect(desc).toContain('\\n40% done\\n');

    // UTC times that match the agenda
    const finish = events.find((e) => e.kind === 'finish')!;
    const utc = (iso: string) => iso.replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
    const i = lines.indexOf(`UID:${finish.id}@${farm.tenantId}.layerone`);
    const block = lines.slice(i, lines.indexOf('END:VEVENT', i));
    expect(block.find((l) => l.startsWith('DTSTART:'))).toMatch(/^DTSTART:\d{8}T\d{6}Z$/);
    expect(block).toContain(`DTSTART:${utc(finish.start)}`);
    expect(block).toContain(`DTEND:${utc(finish.end)}`);
    // reminder alarm from settings, on the finish only
    expect(block).toContain('BEGIN:VALARM');
    expect(block).toContain('TRIGGER:-PT12M');
    expect(lines.filter((l) => l === 'BEGIN:VALARM')).toHaveLength(1);
    // single-location farm: no location line
    expect(lines.some((l) => l.startsWith('LOCATION:'))).toBe(false);

    // a second read keeps the same UIDs, so calendar apps update instead of duplicating
    const again = await t.http().get(`/api${path}`).expect(200);
    expect(unfold(again.text).split('\r\n').filter((l) => l.startsWith('UID:')).sort()).toEqual(uids);
  });

  /* ---------- dashboard summary ---------- */

  it('summary for the dashboard: finishing today, ready to harvest, next finish', async () => {
    const farm = await t.newFarm('Summary');
    const other = await t.newFarm('SummaryOther');
    const summary = t.app.get(CalendarSummaryService);
    const now = ist('2026-11-27T10:30');
    expect(await summary.calendarSummary(farm.tenantId, now)).toEqual({ finishingToday: 0, readyToHarvest: 0, nextFinish: null });

    await addPrinter(farm, 'A', { state: 'printing', minutesLeft: 240, updatedAt: ist('2026-11-27T10:00') }); // 14:00 today
    await addPrinter(farm, 'B', { state: 'printing', minutesLeft: 90, updatedAt: ist('2026-11-27T10:00') }); // 11:30 today
    await addPrinter(farm, 'C', { state: 'printing', minutesLeft: 900, updatedAt: ist('2026-11-27T10:00') }); // 01:00 tomorrow
    await addPrinter(farm, 'D', { state: 'harvest', updatedAt: ist('2026-11-27T09:00') });
    await addPrinter(farm, 'E', { state: 'harvest', updatedAt: ist('2026-11-27T09:30') });
    await addPrinter(other, 'Z', { state: 'harvest', updatedAt: ist('2026-11-27T09:30') });

    expect(await summary.calendarSummary(farm.tenantId, now)).toEqual({
      finishingToday: 2,
      readyToHarvest: 2,
      nextFinish: { printer: 'B', at: ist('2026-11-27T11:30') },
    });
    // accepts an ObjectId too, and stays inside the farm
    const { Types } = await import('mongoose');
    expect(await summary.calendarSummary(new Types.ObjectId(other.tenantId), now)).toEqual({ finishingToday: 0, readyToHarvest: 1, nextFinish: null });
  });
});
