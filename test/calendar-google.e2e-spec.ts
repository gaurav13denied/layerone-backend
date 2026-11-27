import { getModelToken } from '@nestjs/mongoose';
import { Types, type Model } from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { GOOGLE_SCOPE } from '../src/calendar/calendar.google.api.js';
import { GoogleCalendarSync } from '../src/calendar/calendar.google.js';
import { bootApp } from './helpers.js';

/** A stand-in for Google: only what the app calls, and it records every call. */
class FakeGoogle {
  /** refresh token -> account name */
  accounts = new Map<string, string>();
  calendars = new Map<string, { owner: string; summary: string; timeZone: string }>();
  events = new Map<string, Map<string, Record<string, any>>>();
  calls: string[] = [];
  revoked: string[] = [];
  grantedScope = GOOGLE_SCOPE;
  refreshError = '';
  /** Make the next matching call fail: [method, path part, status]. */
  failNext: { method: string; match: string; status: number; afterWrite?: boolean } | null = null;
  private n = 0;

  reply(status: number, body?: unknown) {
    return new Response(body === undefined ? null : JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  }

  handle = async (input: unknown, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(String(input));
    const method = init.method ?? 'GET';
    if (url.host === 'oauth2.googleapis.com') {
      const form = new URLSearchParams(String(init.body));
      if (url.pathname === '/revoke') {
        this.revoked.push(form.get('token')!);
        return this.reply(200, {});
      }
      if (form.get('grant_type') === 'authorization_code') {
        this.calls.push('token:code');
        const account = form.get('code')!.replace('code-for-', '');
        if (account === 'bad') return this.reply(400, { error: 'invalid_grant' });
        this.accounts.set(`refresh-${account}`, account);
        return this.reply(200, { access_token: `access-${account}`, refresh_token: `refresh-${account}`, expires_in: 30, scope: this.grantedScope });
      }
      this.calls.push('token:refresh');
      if (this.refreshError) return this.reply(400, { error: this.refreshError });
      const account = this.accounts.get(form.get('refresh_token')!);
      return account ? this.reply(200, { access_token: `access-${account}`, expires_in: 30 }) : this.reply(400, { error: 'invalid_grant' });
    }

    const owner = String((init.headers as Record<string, string>).Authorization).replace('Bearer access-', '');
    const path = url.pathname.replace('/calendar/v3', '');
    this.calls.push(`${method} ${path}`);
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    const fail = this.failNext;
    const failing = fail && fail.method === method && path.includes(fail.match);
    if (failing && !fail.afterWrite) {
      this.failNext = null;
      return this.reply(fail.status, { error: { message: 'fake failure' } });
    }

    if (method === 'POST' && path === '/calendars') {
      const id = `cal-${++this.n}@group.calendar.google.com`;
      this.calendars.set(id, { owner, ...body });
      this.events.set(id, new Map());
      return this.reply(200, { id });
    }
    const m = /^\/calendars\/([^/]+)\/events(?:\/([^/]+))?$/.exec(path)!;
    const calendarId = decodeURIComponent(m[1]);
    const cal = this.calendars.get(calendarId);
    // an account can only ever reach its own calendar
    if (!cal || cal.owner !== owner) return this.reply(404, { error: { message: 'Not Found' } });
    const list = this.events.get(calendarId)!;
    if (method === 'POST') {
      if (list.has(body.id)) return this.reply(409, { error: { message: 'duplicate' } });
      list.set(body.id, body);
      if (failing) {
        this.failNext = null; // written, but the reply is lost
        return this.reply(fail.status, { error: { message: 'reply lost' } });
      }
      return this.reply(200, body);
    }
    const id = m[2];
    if (!list.has(id)) return this.reply(404, { error: { message: 'Not Found' } });
    if (method === 'PATCH') {
      list.set(id, { ...list.get(id), ...body });
      return this.reply(200, list.get(id));
    }
    list.delete(id);
    return new Response(null, { status: 204 });
  };

  eventsOf(account: string) {
    return [...this.calendars].filter(([, c]) => c.owner === account).flatMap(([id]) => [...this.events.get(id)!.values()]);
  }
  plates(account: string) {
    return this.eventsOf(account).filter((e) => e.summary !== 'Start long runs before you leave');
  }
}

describe('Google Calendar sync', () => {
  let t: Awaited<ReturnType<typeof bootApp>>;
  let google: FakeGoogle;
  let sync: GoogleCalendarSync;
  let links: Model<any>;
  let printers: Model<any>;
  type Farm = Awaited<ReturnType<typeof t.newFarm>>;

  beforeAll(async () => {
    t = await bootApp();
    sync = t.app.get(GoogleCalendarSync);
    links = t.app.get(getModelToken('GoogleCalendarLink'));
    printers = t.app.get(getModelToken('Printer'));
  });
  afterAll(async () => {
    vi.unstubAllGlobals();
    await t.close();
  });
  beforeEach(() => {
    google = new FakeGoogle();
    vi.stubGlobal('fetch', google.handle);
    process.env.GOOGLE_CLIENT_ID = 'client-1.apps.googleusercontent.com';
    process.env.GOOGLE_CLIENT_SECRET = 'fake-client-secret';
    process.env.APP_URL = 'https://app.example.test';
  });

  const tid = (f: Farm) => new Types.ObjectId(f.tenantId);
  /** Open all day, so the result does not depend on the hour the tests run at. */
  async function openAllDay(f: Farm) {
    await f.get('/calendar').expect(200); // makes the default location
    await (t.app.get(getModelToken('Location')) as Model<any>).updateMany({ tenantId: tid(f) }, { $set: { opensAt: '00:00', closesAt: '23:59' } });
  }
  const addPrinter = async (f: Farm, name: string, status: Record<string, unknown> = {}) => (await openAllDay(f),
    printers.create({
      tenantId: tid(f), name, brand: 'Snapmaker', active: true,
      status: { state: 'printing', percent: 10, minutesLeft: 120, jobName: 'Dragon', updatedAt: new Date(), ...status },
    }));
  const setStatus = (id: unknown, status: Record<string, unknown>) =>
    printers.updateOne({ _id: id }, { $set: Object.fromEntries(Object.entries({ updatedAt: new Date(), ...status }).map(([k, v]) => [`status.${k}`, v])) });
  const stateFrom = (url: string) => new URL(url).searchParams.get('state')!;
  async function connect(f: Farm, account: string) {
    const start = (await f.post('/calendar/google/start').expect(201)).body;
    return (await f.post('/calendar/google/finish', { code: `code-for-${account}`, state: stateFrom(start.url) }).expect(201)).body;
  }
  const view = async (f: Farm) => (await f.get('/calendar').expect(200)).body.google;

  it('stays off, and says so, until the server has Google sign-in set up', async () => {
    delete process.env.GOOGLE_CLIENT_ID;
    const farm = await t.newFarm('NoSetup');
    expect(await view(farm)).toMatchObject({ available: false, connected: false });
    expect((await view(farm)).note).toMatch(/not connected/i);
    await farm.post('/calendar/google/start').expect(503);
    await farm.post('/calendar/google/finish', { code: 'x', state: 'y'.repeat(43) }).expect(503);
    expect(google.calls).toEqual([]);
  });

  it('sends the owner to Google asking only for the app-created calendar permission', async () => {
    const farm = await t.newFarm('Url');
    const { url, redirectUri } = (await farm.post('/calendar/google/start').expect(201)).body;
    const u = new URL(url);
    expect(`${u.origin}${u.pathname}`).toBe('https://accounts.google.com/o/oauth2/v2/auth');
    expect(redirectUri).toBe('https://app.example.test/app/calendar/google');
    expect(Object.fromEntries(u.searchParams)).toMatchObject({
      client_id: 'client-1.apps.googleusercontent.com', redirect_uri: redirectUri, response_type: 'code',
      scope: 'https://www.googleapis.com/auth/calendar.app.created', access_type: 'offline', prompt: 'consent',
    });
    expect(url).not.toContain('fake-client-secret');
    // only a hash of the state is kept
    const doc = await links.findOne({ tenantId: tid(farm) }).select('+stateHash').lean() as any;
    expect(doc.stateHash).not.toBe(u.searchParams.get('state'));
  });

  it('connects, makes the calendar and writes the events, keeping the token encrypted and private', async () => {
    const farm = await t.newFarm('Connect');
    await addPrinter(farm, 'U1-1');
    const status = await connect(farm, 'alice');
    expect(status).toMatchObject({ available: true, connected: true, needsReconnect: false, lastError: '', calendarName: 'Printer finishes' });
    expect([...google.calendars.values()]).toEqual([{ owner: 'alice', summary: 'Printer finishes', timeZone: 'Asia/Kolkata' }]);
    expect(google.plates('alice')).toHaveLength(1);
    expect(google.plates('alice')[0]).toMatchObject({ summary: 'U1-1 done · next —', reminders: { useDefault: false, overrides: [{ method: 'popup', minutes: 10 }] } });
    expect(google.plates('alice')[0].id).toMatch(/^[a-v0-9]{5,1024}$/);

    const doc = await links.findOne({ tenantId: tid(farm) }).select('+refreshTokenEnc').lean() as any;
    expect(doc.refreshTokenEnc).toBeTruthy();
    expect(JSON.stringify(doc)).not.toContain('refresh-alice');
    for (const path of ['/calendar', '/settings/connections']) {
      const text = JSON.stringify((await farm.get(path).expect(200)).body);
      expect(text).not.toMatch(/refresh-alice|access-alice|fake-client-secret|refreshTokenEnc/);
    }
    const conn = (await farm.get('/settings/connections').expect(200)).body.find((c: any) => c.key === 'google_calendar');
    expect(conn).toMatchObject({ status: 'connected', count: 1, href: '/app/calendar' });
  });

  it('gives every farm its own Google calendar, with only its own printers', async () => {
    const a = await t.newFarm('OwnA');
    const b = await t.newFarm('OwnB');
    await addPrinter(a, 'A-printer');
    await addPrinter(b, 'B-printer');
    await connect(a, 'anna');
    expect((await view(b)).connected).toBe(false);
    await connect(b, 'bela');
    expect(google.calendars.size).toBe(2);
    expect(google.plates('anna').map((e) => e.summary)).toEqual(['A-printer done · next —']);
    expect(google.plates('bela').map((e) => e.summary)).toEqual(['B-printer done · next —']);
    // one farm disconnecting leaves the other as it was
    await a.del('/calendar/google').expect(200);
    expect(google.revoked).toEqual(['refresh-anna']);
    expect((await view(b)).connected).toBe(true);
    await sync.syncAll();
    expect(google.plates('bela')).toHaveLength(1);
  });

  it('accepts a sign-in only once, only from the person and farm that started it, and only in time', async () => {
    const farm = await t.newFarm('State');
    const other = await t.newFarm('StateOther');
    const start = async (f: Farm) => stateFrom((await f.post('/calendar/google/start').expect(201)).body.url);
    const state = await start(farm);
    // another farm cannot use this farm's sign-in, so nobody's Google can be tied to the wrong farm
    await other.post('/calendar/google/finish', { code: 'code-for-eve', state }).expect(400);
    await farm.post('/calendar/google/finish', { code: 'code-for-eve', state: 'x'.repeat(43) }).expect(400);
    await farm.post('/calendar/google/finish', { code: 'code-for-carl', state }).expect(201);
    await farm.post('/calendar/google/finish', { code: 'code-for-carl', state }).expect(400);

    const late = await start(farm);
    await links.updateOne({ tenantId: tid(farm) }, { $set: { stateExpiresAt: new Date(Date.now() - 1000) } });
    await farm.post('/calendar/google/finish', { code: 'code-for-carl', state: late }).expect(400);
    expect(google.calls.filter((c) => c === 'token:code')).toHaveLength(1);
    expect((await view(other)).connected).toBe(false);
  });

  it('does not connect when Google refuses the code or the permission was unticked', async () => {
    const farm = await t.newFarm('Refused');
    const start = async () => stateFrom((await farm.post('/calendar/google/start').expect(201)).body.url);
    await farm.post('/calendar/google/finish', { code: 'code-for-bad', state: await start() }).expect(400);
    google.grantedScope = 'openid';
    const res = await farm.post('/calendar/google/finish', { code: 'code-for-dina', state: await start() }).expect(400);
    expect(res.body.message).toMatch(/permission/i);
    expect((await view(farm)).connected).toBe(false);
    await farm.post('/calendar/google/finish', {}).expect(400);
  });

  it('lets only the owner connect or disconnect, and follows the module switch', async () => {
    const farm = await t.newFarm('Roles');
    const manager = await farm.member('manager');
    const operator = await farm.member('operator');
    const packer = await farm.member('packer');
    for (const who of [manager, operator, packer]) {
      await who.post('/calendar/google/start').expect(403);
      await who.post('/calendar/google/finish', { code: 'c', state: 's'.repeat(43) }).expect(403);
      await who.del('/calendar/google').expect(403);
    }
    await manager.post('/calendar/google/sync').expect(201);
    await operator.post('/calendar/google/sync').expect(403);
    await t.http().post('/api/calendar/google/start').expect(401);

    await addPrinter(farm, 'R-1');
    await connect(farm, 'rita');
    const tenants: Model<any> = t.app.get(getModelToken('Tenant'));
    await tenants.updateOne({ _id: tid(farm) }, { $pull: { modules: 'calendar' } });
    await farm.post('/calendar/google/start').expect(403);
    await farm.post('/calendar/google/sync').expect(403);
    const before = google.calls.length;
    await setStatus((await printers.findOne({ tenantId: tid(farm) }))!._id, { minutesLeft: 400 });
    await sync.syncAll();
    expect(google.calls.slice(before).filter((c) => !c.startsWith('token'))).toEqual([]);
  });

  it('keeps Google in step: no calls without a change, move, finish, fail', async () => {
    const farm = await t.newFarm('Life');
    const p = await addPrinter(farm, 'L-1');
    await connect(farm, 'lena');
    const first = google.plates('lena')[0];

    const before = google.calls.length;
    await sync.syncFarm(tid(farm));
    expect(google.calls.length).toBe(before); // not even a token refresh

    await setStatus(p._id, { percent: 30, minutesLeft: 200 });
    expect((await farm.post('/calendar/google/sync').expect(201)).body).toMatchObject({ created: 0, updated: 1, deleted: 0, error: '' });
    expect(google.plates('lena')).toHaveLength(1);
    expect(google.plates('lena')[0].id).toBe(first.id);
    expect(google.plates('lena')[0].start.dateTime).not.toBe(first.start.dateTime);

    await setStatus(p._id, { state: 'failed' });
    await sync.syncFarm(tid(farm));
    expect(google.plates('lena')).toEqual([]);
  });

  it('never makes a second event when a reply from Google is lost', async () => {
    const farm = await t.newFarm('Lost');
    await addPrinter(farm, 'N-1');
    google.failNext = { method: 'POST', match: '/events', status: 503, afterWrite: true };
    const status = await connect(farm, 'nora');
    expect(status.lastError).toMatch(/503/);
    for (let i = 0; i < 3; i++) await sync.syncFarm(tid(farm));
    expect(google.plates('nora')).toHaveLength(1);
    expect((await view(farm)).lastError).toBe('');
  });

  it('puts back an event deleted by hand, and a whole calendar deleted by hand', async () => {
    const farm = await t.newFarm('Hand');
    const p = await addPrinter(farm, 'H-1');
    await connect(farm, 'hana');
    const calendarId = [...google.calendars.keys()][0];
    google.events.get(calendarId)!.clear();
    await setStatus(p._id, { minutesLeft: 300 });
    await sync.syncFarm(tid(farm));
    expect(google.plates('hana')).toHaveLength(1);

    google.calendars.clear();
    google.events.clear();
    await setStatus(p._id, { minutesLeft: 500 });
    await sync.syncFarm(tid(farm)); // notices
    await sync.syncFarm(tid(farm)); // makes a new one
    expect(google.calendars.size).toBe(1);
    expect(google.plates('hana')).toHaveLength(1);
    expect((await view(farm)).lastError).toBe('');
  });

  it('uses the same calendar again after disconnect and reconnect', async () => {
    const farm = await t.newFarm('Again');
    await addPrinter(farm, 'G-1');
    await connect(farm, 'gita');
    const after = (await farm.del('/calendar/google').expect(200)).body;
    expect(after.connected).toBe(false);
    expect((await links.findOne({ tenantId: tid(farm) }).select('+refreshTokenEnc').lean() as any).refreshTokenEnc).toBeUndefined();
    const before = google.calls.length;
    await sync.syncFarm(tid(farm));
    expect(google.calls.length).toBe(before);
    await connect(farm, 'gita');
    expect(google.calendars.size).toBe(1);
    expect(google.plates('gita')).toHaveLength(1);
  });

  it('asks for a new sign-in when Google rejects the saved one, and stops calling', async () => {
    const farm = await t.newFarm('Expired');
    const p = await addPrinter(farm, 'E-1');
    await connect(farm, 'ed');
    google.refreshError = 'invalid_grant';
    await setStatus(p._id, { minutesLeft: 400 });
    // the fake hands out access tokens that expire at once, so this needs a refresh
    await sync.syncFarm(tid(farm));
    expect(await view(farm)).toMatchObject({ connected: false, needsReconnect: true });
    const conn = (await farm.get('/settings/connections').expect(200)).body.find((c: any) => c.key === 'google_calendar');
    expect(conn.status).toBe('attention');
    const before = google.calls.length;
    await sync.syncAll();
    await sync.syncFarm(tid(farm));
    expect(google.calls.slice(before)).toEqual([]);
    google.refreshError = '';
    expect((await connect(farm, 'ed')).connected).toBe(true);
  });

  it('keeps the connection through a passing Google outage', async () => {
    const farm = await t.newFarm('Outage');
    const p = await addPrinter(farm, 'O-1');
    await connect(farm, 'olga');
    vi.stubGlobal('fetch', async () => { throw new Error('network down'); });
    await setStatus(p._id, { minutesLeft: 400 });
    const res = await sync.syncFarm(tid(farm));
    expect(res.error).toMatch(/could not be reached/i);
    expect(await view(farm)).toMatchObject({ connected: true, needsReconnect: false });
  });
});
