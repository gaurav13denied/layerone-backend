import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { getConnectionToken, getModelToken } from '@nestjs/mongoose';
import type { Connection, Model } from 'mongoose';
import { Types } from 'mongoose';
import request from 'supertest';
import { WhatsappAutomation } from '../src/whatsapp/whatsapp.automation.js';
import { takeFarmCode } from '../src/whatsapp/whatsapp.platform.js';
import { WhatsappSender } from '../src/whatsapp/whatsapp.sender.js';
import { signBody } from '../src/whatsapp/whatsapp.signature.js';
import { WhatsappSummaryService } from '../src/whatsapp/whatsapp.summary.js';
import { TEMPLATES } from '../src/whatsapp/whatsapp.templates.js';
import { bootApp } from './helpers.js';

type Harness = Awaited<ReturnType<typeof bootApp>>;
type Farm = Awaited<ReturnType<Harness['newFarm']>>;

const SECRET = 'meta-app-secret-for-platform-tests';
const APP_ID = '900000000000001';

/* ---------------- a fake Graph API ---------------- */

interface Call { method: string; path: string; query: Record<string, string>; auth: string; body: any }
interface Waba { phones: { id: string; display_phone_number: string; verified_name: string }[]; apps: string[]; templates: { id: string; name: string; language: string; status: string; category: string }[] }

function fakeGraph() {
  const calls: Call[] = [];
  const wabas = new Map<string, Waba>();
  /** token -> the accounts it may reach */
  const tokens = new Map<string, Set<string>>();
  const codes = new Map<string, string>();
  const pins = new Map<string, string>();
  const failures: { match: RegExp; status: number; code?: number; message: string }[] = [];
  let delayMs = 0;
  let seq = 0;

  const send = (res: ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  const fail = (res: ServerResponse, status: number, code: number | undefined, message: string) => send(res, status, { error: { message, type: 'OAuthException', code } });

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const url = new URL(req.url ?? '/', 'http://fake');
    const path = url.pathname.replace(/^\/v\d+\.\d+\//, '');
    const query = Object.fromEntries(url.searchParams);
    const auth = String(req.headers.authorization ?? '');
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : undefined;
    const method = req.method ?? 'GET';
    calls.push({ method, path, query, auth, body });

    const failure = failures.findIndex((f) => f.match.test(`${method} ${path}`));
    if (failure >= 0) {
      const [f] = failures.splice(failure, 1);
      return fail(res, f.status, f.code, f.message);
    }
    if (path === 'oauth/access_token') {
      const token = codes.get(query.code);
      if (query.client_id !== APP_ID || query.client_secret !== SECRET || !token) return fail(res, 400, 100, `This authorization code has expired: ${query.code} / ${query.client_secret}`);
      codes.delete(query.code);
      return send(res, 200, { access_token: token, token_type: 'bearer' });
    }
    const token = auth.replace(/^Bearer /, '');
    const access = tokens.get(token);
    // like a badly behaved server, the fake echoes the token, to prove the app removes it
    if (!access) return fail(res, 401, 190, `Invalid OAuth access token ${token}`);

    const [id, edge] = path.split('/');
    const phoneOwner = [...wabas.entries()].find(([, w]) => w.phones.some((p) => p.id === id));
    const waba = wabas.get(id);
    if (!edge) {
      if (!phoneOwner || !access.has(phoneOwner[0])) return fail(res, 400, 100, 'Unsupported get request. Object does not exist or missing permissions');
      return send(res, 200, phoneOwner[1].phones.find((p) => p.id === id));
    }
    if (edge === 'messages' || edge === 'register') {
      if (!phoneOwner || !access.has(phoneOwner[0])) return fail(res, 400, 100, 'No permission for this phone number');
      if (edge === 'register') {
        if (pins.has(id) && pins.get(id) !== body.pin) return fail(res, 400, 133005, 'Two step verification PIN Mismatch');
        pins.set(id, body.pin);
        return send(res, 200, { success: true });
      }
      if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
      return send(res, 200, { messaging_product: 'whatsapp', contacts: [{ input: body.to }], messages: [{ id: `wamid.OUT${++seq}` }] });
    }
    if (!waba || !access.has(id)) return fail(res, 400, 100, 'Unsupported get request. Object does not exist or missing permissions');
    if (edge === 'phone_numbers') return send(res, 200, { data: waba.phones });
    if (edge === 'subscribed_apps') {
      if (method === 'POST') {
        const app = token.startsWith('OTHERAPP') ? '999' : APP_ID;
        if (!waba.apps.includes(app)) waba.apps.push(app);
        return send(res, 200, { success: true });
      }
      return send(res, 200, { data: waba.apps.map((a) => ({ whatsapp_business_api_data: { id: a, name: 'app' } })) });
    }
    if (edge === 'message_templates') {
      if (method === 'POST') {
        const t = { id: `tpl${++seq}`, name: body.name, language: body.language, status: 'PENDING', category: body.category };
        waba.templates.push(t);
        return send(res, 200, { id: t.id, status: t.status, category: t.category });
      }
      return send(res, 200, { data: waba.templates });
    }
    return fail(res, 404, 100, 'Unknown path');
  }

  let server: Server;
  return {
    calls,
    wabas,
    tokens,
    codes,
    pins,
    failNext(match: RegExp, status: number, code: number | undefined, message: string) {
      failures.push({ match, status, code, message });
    },
    setDelay(ms: number) {
      delayMs = ms;
    },
    sends: (phoneNumberId?: string) => calls.filter((c) => c.method === 'POST' && c.path.endsWith('/messages') && (!phoneNumberId || c.path.startsWith(`${phoneNumberId}/`))),
    async start() {
      server = createServer((req, res) => void handle(req, res).catch(() => send(res, 500, {})));
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
      return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    },
    stop: () => new Promise<void>((r) => server.close(() => r())),
  };
}

/* ---------------- the tests ---------------- */

describe('WhatsApp Cloud API: connections, shared number, unmatched, auto-approve and sending (fake Meta)', () => {
  let t: Harness;
  const graph = fakeGraph();
  /** Everything the API answered and everything it logged, to prove no token ever appears. */
  const answers: string[] = [];
  const logs: string[] = [];
  const secrets = new Set<string>([SECRET]);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const model = (name: string) => t.app.get<Model<any>>(getModelToken(name), { strict: false });
  const envKeys = ['WHATSAPP_GRAPH_URL', 'WHATSAPP_APP_SECRET', 'WHATSAPP_VERIFY_TOKEN', 'META_APP_ID', 'META_APP_SECRET', 'META_ES_CONFIG_ID'];

  beforeAll(async () => {
    for (const k of envKeys) delete process.env[k];
    process.env.WHATSAPP_GRAPH_URL = await graph.start();
    t = await bootApp();
    await t.app.listen(0, '127.0.0.1'); // one listening port for every request
    const keep = (...parts: unknown[]) => void logs.push(parts.map((p) => (typeof p === 'string' ? p : JSON.stringify(p))).join(' '));
    t.app.useLogger({ log: keep, error: keep, warn: keep, debug: keep, verbose: keep, fatal: keep });
    t.app.getHttpServer().prependListener('request', (_req: unknown, res: ServerResponse) => {
      const end = res.end.bind(res);
      res.end = ((chunk: unknown, ...rest: unknown[]) => {
        if (chunk) answers.push(String(chunk));
        return (end as (...a: unknown[]) => ServerResponse)(chunk, ...rest);
      }) as typeof res.end;
    });
    await model('WhatsappConnection').init();
    await model('WhatsappMessage').init();
  }, 180_000);
  afterAll(async () => {
    for (const k of envKeys) delete process.env[k];
    await t.close();
    await graph.stop();
  });

  /* ---------- helpers ---------- */

  let n = 0;
  const digitsId = () => `${Date.now()}${++n}`.slice(-15);
  /** A WhatsApp account in the fake Meta, with one number and a token that can reach it. */
  function metaAccount(tokenPrefix = 'EAAG') {
    const wabaId = `7${digitsId()}`;
    const phoneNumberId = `8${digitsId()}`;
    const accessToken = `${tokenPrefix}-token-${phoneNumberId}-abcdefghijklmnop`;
    graph.wabas.set(wabaId, { phones: [{ id: phoneNumberId, display_phone_number: `+91 2000 ${String(++n).padStart(6, '0')}`, verified_name: 'Test Farm' }], apps: [], templates: [] });
    graph.tokens.set(accessToken, new Set([wabaId]));
    secrets.add(accessToken);
    return { wabaId, phoneNumberId, accessToken };
  }
  type Account = ReturnType<typeof metaAccount>;

  async function seed(farm: Farm, opts: { optIn?: boolean; clientName?: string; phone?: string } = {}) {
    const client = (await farm.post('/clients', { name: opts.clientName ?? 'Orbit Toys' }).expect(201)).body;
    const contact = (await farm.post(`/clients/${client.id}/contacts`, { name: 'Priya Shah', phone: opts.phone ?? '98765 43210', whatsappOptIn: opts.optIn ?? true }).expect(201)).body;
    const dragon = (await farm.post('/items', { name: 'Desk Dragon', variants: ['Black', 'White'] }).expect(201)).body;
    const ring = (await farm.post('/items', { name: 'Ring Stand' }).expect(201)).body;
    return { client, contact, dragon, ring };
  }

  let msg = 0;
  const waId = () => `wamid.IN${Date.now()}${++msg}`;
  const now = () => String(Math.floor(Date.now() / 1000));
  const textMsg = (from: string, body: string, extra: Record<string, unknown> = {}) => ({ from, id: waId(), timestamp: now(), type: 'text', text: { body }, ...extra });
  const payload = (phoneNumberId: string, value: object, field = 'messages') => ({
    object: 'whatsapp_business_account',
    entry: [{ id: 'WABA', changes: [{ field, value: { messaging_product: 'whatsapp', metadata: { phone_number_id: phoneNumberId }, ...value } }] }],
  });
  const hook = (body: object, secret = SECRET) => {
    const bytes = JSON.stringify(body);
    return t.http().post('/api/whatsapp/webhook').set('Content-Type', 'application/json').set('X-Hub-Signature-256', signBody(bytes, secret)).send(bytes);
  };
  const flush = () => t.app.get(WhatsappAutomation, { strict: false }).flush();
  const deliver = async (phoneNumberId: string, ...messages: object[]) => {
    const res = await hook(payload(phoneNumberId, { messages })).expect(200);
    await flush();
    return res.body as { stored: number; repeated: number; drafts: number; ignored: number };
  };
  const tid = (f: { tenantId: string }) => new Types.ObjectId(f.tenantId);
  const draftCount = (f: Farm) => model('OrderDraft').countDocuments({ tenantId: tid(f) });
  const messageCount = (f: Farm) => model('WhatsappMessage').countDocuments({ tenantId: tid(f) });
  const unmatched = async (f: Farm, state = 'open') => (await f.get(`/whatsapp/unmatched?state=${state}`).expect(200)).body;
  const drafts = async (f: Farm, status = 'pending') => (await f.get(`/whatsapp/drafts?status=${status}`).expect(200)).body;

  let platformAccount: Account | null = null;
  async function platform(helpReplies = false) {
    const admin = await t.superAdmin();
    if (!platformAccount) {
      platformAccount = metaAccount();
      await admin.post('/admin/whatsapp/platform', platformAccount).expect(201);
    }
    await admin.patch('/admin/whatsapp/platform', { helpReplies }).expect(200);
    return platformAccount;
  }
  type Caller = ReturnType<Harness['as']>;
  async function link(who: Caller, phone: string, extra: Record<string, unknown> = {}) {
    const p = platformAccount!;
    const made = (await who.post('/whatsapp/link/code').expect(201)).body;
    await deliver(p.phoneNumberId, textMsg(phone, `LINK ${made.code}`, extra));
    const state = (await who.get('/whatsapp/link').expect(200)).body;
    expect(state.link?.phone).toBe(phone);
    return state;
  }
  let phoneSeq = 0;
  const phone = () => `9170000${String(++phoneSeq).padStart(5, '0')}`;

  /* ---------------------------------------------------------------- */

  it('starts honest: nothing connected, Embedded Signup off, no number to link to', async () => {
    const farm = await t.newFarm('Cold');
    const state = (await farm.get('/whatsapp/connection').expect(200)).body;
    expect(state).toEqual({
      connection: null,
      embeddedSignup: { available: false, appId: '', configId: '', graphVersion: 'v27.0' },
      server: { webhookReady: false, tokenStorageReady: true },
      webhookPath: '/whatsapp/webhook',
    });
    await farm.post('/whatsapp/connection/embedded', { token: 'some-exchange-code', wabaId: '1234567' }).expect(503);
    await farm.post('/whatsapp/connection/check').expect(404);
    await farm.del('/whatsapp/connection').expect(404);
    await farm.post('/whatsapp/templates').expect(404);
    expect((await farm.get('/whatsapp/link').expect(200)).body).toMatchObject({ platform: { available: false, displayPhone: '' }, link: null, needsFarmCode: false });
    await farm.post('/whatsapp/link/code').expect(503);
    expect((await farm.get('/whatsapp/settings').expect(200)).body).toEqual({ autoApprove: false, autoReply: false, farmCode: expect.stringMatching(/^[A-Z2-9]{5}$/) });
    expect(graph.calls).toHaveLength(0);
  });

  it('connects a number only after Meta shows the token reads it and it belongs to the account', async () => {
    const farm = await t.newFarm('Connect');
    const a = metaAccount();
    const other = metaAccount();

    for (const bad of [
      { ...a, phoneNumberId: 'abc' },
      { ...a, wabaId: '123456/../oauth' },
      { ...a, accessToken: 'short' },
      { ...a, accessToken: 'has spaces in the middle of the token value' },
      { phoneNumberId: a.phoneNumberId, wabaId: a.wabaId },
    ]) await farm.post('/whatsapp/connection', bad).expect(400);
    expect(graph.calls).toHaveLength(0);

    // a token Meta does not know: honest error, with the token the fake echoed removed
    const wrong = 'EAAG-not-a-real-token-abcdefghijklmnop';
    secrets.add(wrong);
    const refused = await farm.post('/whatsapp/connection', { ...a, accessToken: wrong }).expect(400);
    expect(refused.body.message).toContain('expired or was revoked');
    expect(refused.body.message).toContain('[hidden]');
    expect(refused.body.message).not.toContain(wrong);
    // a good token, but the phone is someone else's
    await farm.post('/whatsapp/connection', { ...a, phoneNumberId: other.phoneNumberId }).expect(400);
    // a good token and phone, but another account id
    await farm.post('/whatsapp/connection', { ...a, wabaId: other.wabaId }).expect(400);
    // the token reaches both accounts, yet the phone is not in the account given
    const wide = 'EAAG-wide-token-abcdefghijklmnopqrstuv';
    secrets.add(wide);
    graph.tokens.set(wide, new Set([a.wabaId, other.wabaId]));
    expect((await farm.post('/whatsapp/connection', { phoneNumberId: a.phoneNumberId, wabaId: other.wabaId, accessToken: wide }).expect(400)).body.message).toContain('does not belong');
    // Meta refuses the subscription: not saved
    graph.failNext(/POST .*subscribed_apps/, 400, 200, 'Permissions error');
    expect((await farm.post('/whatsapp/connection', a).expect(400)).body.message).toContain('refused to send');
    expect(await model('WhatsappConnection').countDocuments({ tenantId: tid(farm) })).toBe(0);

    graph.calls.length = 0;
    const ok = (await farm.post('/whatsapp/connection', a).expect(201)).body;
    expect(ok.connection).toMatchObject({ status: 'connected', phoneNumberId: a.phoneNumberId, wabaId: a.wabaId, verifiedName: 'Test Farm', lastError: '', warning: '', canSend: true, method: 'manual' });
    expect(JSON.stringify(ok)).not.toMatch(/token(Enc)?"/i);
    expect(graph.calls.map((c) => `${c.method} ${c.path}`)).toEqual([`GET ${a.phoneNumberId}`, `GET ${a.wabaId}/phone_numbers`, `POST ${a.wabaId}/subscribed_apps`]);
    // the token travels in the header only
    expect(graph.calls.every((c) => c.auth === `Bearer ${a.accessToken}` && !JSON.stringify([c.path, c.query]).includes(a.accessToken))).toBe(true);
    // encrypted at rest, and not even read unless asked for
    const raw = await model('WhatsappConnection').collection.findOne({ tenantId: tid(farm) });
    expect(raw!.tokenEnc).toMatch(/^[\w-]+\.[\w-]+\.[\w-]+$/);
    expect(JSON.stringify(raw)).not.toContain(a.accessToken);
    expect((await model('WhatsappConnection').findOne({ tenantId: tid(farm) }).lean()).tokenEnc).toBeUndefined();
    expect((await farm.get('/whatsapp/overview').expect(200)).body.connection).toMatchObject({ mode: 'api', connected: true, receivingNumber: ok.connection.displayPhone });
    expect((await t.app.get(WhatsappSummaryService, { strict: false }).forTenant(farm.tenantId)).connected).toBe(true);
  });

  it('lets only the owner change the connection, and respects the module switch', async () => {
    const farm = await t.newFarm('ConnRoles');
    const a = metaAccount();
    const manager = await farm.member('manager');
    await manager.post('/whatsapp/connection', a).expect(403);
    await farm.post('/whatsapp/connection', a).expect(201);
    expect((await manager.get('/whatsapp/connection').expect(200)).body.connection.status).toBe('connected');
    for (const call of [
      manager.post('/whatsapp/connection/check'),
      manager.post('/whatsapp/connection/register', { pin: '123456' }),
      manager.post('/whatsapp/connection/embedded', { token: 'some-exchange-code', wabaId: a.wabaId }),
      manager.del('/whatsapp/connection'),
      manager.post('/whatsapp/templates'),
      manager.post('/whatsapp/templates/refresh'),
      manager.patch('/whatsapp/settings', { autoApprove: true }),
      manager.get('/whatsapp/team-numbers'),
      manager.del(`/whatsapp/team-numbers/${new Types.ObjectId()}`),
    ]) await call.expect(403);
    for (const role of ['operator', 'packer', 'accountant'] as const) {
      const m = await farm.member(role);
      for (const path of ['/whatsapp/connection', '/whatsapp/templates', '/whatsapp/link', '/whatsapp/settings', '/whatsapp/unmatched']) await m.get(path).expect(403);
      await m.post('/whatsapp/link/code').expect(403);
      await m.post(`/whatsapp/messages/${new Types.ObjectId()}/send`).expect(403);
    }
    // the super admin page is the super admin's alone
    await farm.get('/admin/whatsapp').expect(403);
    await farm.post('/admin/whatsapp/platform', a).expect(403);
    await farm.patch('/admin/whatsapp/platform', { helpReplies: true }).expect(403);
    await farm.del('/admin/whatsapp/platform').expect(403);
    await farm.post(`/admin/whatsapp/farms/${farm.tenantId}`, a).expect(403);
    await t.http().get('/api/admin/whatsapp').expect(401);
    await t.http().get('/api/whatsapp/connection').expect(401);

    const admin = await t.superAdmin();
    const all = (await farm.get('/auth/me')).body.tenant.modules as string[];
    await admin.patch(`/admin/tenants/${farm.tenantId}`, { modules: all.filter((m) => m !== 'whatsapp') }).expect(200);
    await farm.get('/whatsapp/connection').expect(403);
    await farm.post('/whatsapp/connection', a).expect(403);
    await farm.get('/whatsapp/unmatched').expect(403);
    await farm.get('/whatsapp/link').expect(403);
    await farm.patch('/whatsapp/settings', { autoReply: true }).expect(403);
    await farm.post(`/whatsapp/messages/${new Types.ObjectId()}/send`).expect(403);
  });

  it('never lets a farm claim another farm’s number, and the super admin can connect any farm', async () => {
    const a = await t.newFarm('OwnerA');
    const b = await t.newFarm('ClaimB');
    const acc = metaAccount();
    const bAcc = metaAccount();
    await a.post('/whatsapp/connection', acc).expect(201);

    // B knows the ids (they are not secret) but cannot prove control of the number
    await b.post('/whatsapp/connection', { ...acc, accessToken: bAcc.accessToken }).expect(400);
    await b.post('/whatsapp/connection', { phoneNumberId: acc.phoneNumberId, wabaId: bAcc.wabaId, accessToken: bAcc.accessToken }).expect(400);
    expect((await b.get('/whatsapp/connection').expect(200)).body.connection).toBeNull();
    // even with real access (the same business), the number stays with one farm at a time
    expect((await b.post('/whatsapp/connection', acc).expect(409)).body.message).toContain('already connected elsewhere');
    // nor can it become the shared number
    const admin = await t.superAdmin();
    if (!platformAccount) await admin.post('/admin/whatsapp/platform', acc).expect(409);
    expect(await model('WhatsappConnection').countDocuments({ phoneNumberId: acc.phoneNumberId })).toBe(1);
    expect(String((await model('WhatsappConnection').findOne({ phoneNumberId: acc.phoneNumberId })).tenantId)).toBe(a.tenantId);

    // after A lets go, someone who can prove control may take it
    const gone = (await a.del('/whatsapp/connection').expect(200)).body;
    expect(gone.connection).toMatchObject({ status: 'disconnected', canSend: false });
    expect((await model('WhatsappConnection').collection.findOne({ tenantId: tid(a) }))!.tokenEnc).toBe('');
    await b.post('/whatsapp/connection', acc).expect(201);
    expect((await a.get('/whatsapp/connection').expect(200)).body.connection).toBeNull();

    // super admin: for any farm, with the same proof
    await admin.post(`/admin/whatsapp/farms/${new Types.ObjectId()}`, bAcc).expect(404);
    await admin.post('/admin/whatsapp/farms/nope', bAcc).expect(404);
    await admin.post(`/admin/whatsapp/farms/${a.tenantId}`, { ...bAcc, wabaId: acc.wabaId }).expect(400);
    await admin.post(`/admin/whatsapp/farms/${a.tenantId}`, bAcc).expect(201);
    const overview = (await admin.get('/admin/whatsapp').expect(200)).body;
    expect(overview.env).toMatchObject({ TOKEN_ENC_KEY: true, WHATSAPP_GRAPH_URL: true, META_APP_ID: false, META_APP_SECRET: false });
    expect(Object.values(overview.env).every((v) => typeof v === 'boolean')).toBe(true);
    expect(overview.graph).toEqual({ version: 'v27.0', isDefault: false });
    expect(overview.farms.find((f: { tenantId: string }) => f.tenantId === a.tenantId).connection).toMatchObject({ status: 'connected', phoneNumberId: bAcc.phoneNumberId });
    await admin.post(`/admin/whatsapp/farms/${a.tenantId}/check`).expect(200);
    await admin.post(`/admin/whatsapp/farms/${a.tenantId}/register`, { pin: '111111' }).expect(200);
    await admin.del(`/admin/whatsapp/farms/${a.tenantId}`).expect(200);
    // the change is in the farm's audit log, without the token
    await new Promise((r) => setTimeout(r, 300));
    const entries = await model('AuditEntry').find({ tenantId: tid(a) }).lean();
    expect(entries.some((e) => e.route === '/admin/whatsapp/farms/:tenantId')).toBe(true);
    expect(JSON.stringify(entries)).not.toContain(bAcc.accessToken);
  });

  it('turns a revoked token into an "error" status with a clear message, and recovers', async () => {
    const farm = await t.newFarm('Revoked');
    const acc = metaAccount();
    await farm.post('/whatsapp/connection', acc).expect(201);
    // Meta unreachable says nothing about the token
    graph.failNext(new RegExp(`GET ${acc.phoneNumberId}`), 503, undefined, 'temporarily unavailable');
    let state = (await farm.post('/whatsapp/connection/check').expect(200)).body;
    expect(state.connection.status).toBe('connected');
    expect(state.connection.lastError).toBeTruthy();
    graph.tokens.delete(acc.accessToken);
    state = (await farm.post('/whatsapp/connection/check').expect(200)).body;
    expect(state.connection).toMatchObject({ status: 'error', canSend: false });
    expect(state.connection.lastError).toContain('expired or was revoked');
    expect((await farm.get('/whatsapp/overview')).body.connection).toMatchObject({ mode: 'paste', connected: false });
    await expect(t.app.get(WhatsappSender, { strict: false }).sendTemplate({ tenantId: farm.tenantId, to: '919876543210', template: 'order_confirmed', params: [] })).rejects.toThrow(/not connected/);
    graph.tokens.set(acc.accessToken, new Set([acc.wabaId]));
    expect((await farm.post('/whatsapp/connection/check').expect(200)).body.connection).toMatchObject({ status: 'connected', lastError: '' });
  });

  it('runs Embedded Signup only when configured: code exchange, subscribe, then register with the PIN', async () => {
    const farm = await t.newFarm('Embedded');
    process.env.META_APP_ID = APP_ID;
    process.env.META_APP_SECRET = SECRET;
    expect((await farm.get('/whatsapp/connection')).body.embeddedSignup.available).toBe(false); // no configuration id yet
    process.env.META_ES_CONFIG_ID = '555000111';
    const cfg = (await farm.get('/whatsapp/connection').expect(200)).body.embeddedSignup;
    expect(cfg).toEqual({ available: true, appId: APP_ID, configId: '555000111', graphVersion: 'v27.0' });
    try {
      const acc = metaAccount();
      const code = 'AQD-one-time-exchange-code-123456';
      secrets.add(code);
      await farm.post('/whatsapp/connection/embedded', { wabaId: acc.wabaId }).expect(400);
      const expired = await farm.post('/whatsapp/connection/embedded', { token: code, wabaId: acc.wabaId, phoneNumberId: acc.phoneNumberId }).expect(400);
      expect(expired.body.message).toContain('5 minutes');
      expect(expired.body.message).not.toContain(code);
      expect(expired.body.message).not.toContain(SECRET);

      graph.codes.set(code, acc.accessToken);
      graph.calls.length = 0;
      const state = (await farm.post('/whatsapp/connection/embedded', { token: code, wabaId: acc.wabaId, phoneNumberId: acc.phoneNumberId }).expect(201)).body;
      expect(graph.calls[0]).toMatchObject({ method: 'GET', path: 'oauth/access_token', query: { client_id: APP_ID, client_secret: SECRET, code } });
      expect(graph.calls.some((c) => c.method === 'POST' && c.path === `${acc.wabaId}/subscribed_apps`)).toBe(true);
      expect(graph.calls.some((c) => c.path.endsWith('/register'))).toBe(false);
      expect(state.connection).toMatchObject({ status: 'connected', method: 'embedded', needsRegistration: true, canSend: false, warning: '' });

      // the number already has a two-step PIN: only that one is accepted
      graph.pins.set(acc.phoneNumberId, '246810');
      await farm.post('/whatsapp/connection/register', { pin: '12345' }).expect(400);
      const bad = await farm.post('/whatsapp/connection/register', { pin: '000000' }).expect(400);
      expect(bad.body.message).toContain('PIN is wrong');
      const done = (await farm.post('/whatsapp/connection/register', { pin: '246810' }).expect(200)).body;
      expect(done.connection).toMatchObject({ needsRegistration: false, canSend: true });
      const reg = graph.calls.filter((c) => c.path === `${acc.phoneNumberId}/register`).pop()!;
      expect(reg.body).toEqual({ messaging_product: 'whatsapp', pin: '246810' });
      expect(JSON.stringify(await model('WhatsappConnection').collection.findOne({ tenantId: tid(farm) }))).not.toContain('246810');

      // coexistence: the number stays on the WhatsApp Business app, so it is not registered; the one number is found by itself
      const co = await t.newFarm('Coexist');
      const coAcc = metaAccount('OTHERAPP');
      graph.codes.set('AQD-second-exchange-code-987654', coAcc.accessToken);
      const coState = (await co.post('/whatsapp/connection/embedded', { token: 'AQD-second-exchange-code-987654', wabaId: coAcc.wabaId, coexistence: true }).expect(201)).body;
      expect(coState.connection).toMatchObject({ phoneNumberId: coAcc.phoneNumberId, coexistence: true, needsRegistration: false, canSend: true });
      // a token of another Meta app is pointed out: its messages would not reach us
      expect(coState.connection.warning).toContain('different Meta app');
      await co.post('/whatsapp/connection/register', { pin: '111111' }).expect(400);
    } finally {
      delete process.env.META_APP_ID;
      delete process.env.META_APP_SECRET;
      delete process.env.META_ES_CONFIG_ID;
    }
  });

  it('reads the farm code without touching ordinary text', () => {
    expect(takeFarmCode('#ORDER @ab12c Orbit Toys\nRing stand 3')).toEqual({ code: 'AB12C', text: '#ORDER Orbit Toys\nRing stand 3' });
    expect(takeFarmCode('farm: XY99Z\n#ORDER Orbit Toys\nRing stand 3')).toEqual({ code: 'XY99Z', text: '#ORDER Orbit Toys\nRing stand 3' });
    expect(takeFarmCode('please ask @priya about this')).toEqual({ code: '', text: 'please ask @priya about this' });
  });

  describe('with the webhook configured', () => {
    beforeAll(() => {
      process.env.WHATSAPP_APP_SECRET = SECRET;
    });
    afterAll(() => {
      delete process.env.WHATSAPP_APP_SECRET;
    });

    it('links a number only with the right, fresh, unused code, and limits guessing', async () => {
      const p = await platform(false);
      const farm = await t.newFarm('Link');
      const other = await t.newFarm('LinkOther');
      await seed(farm);
      const mine = phone();
      const state = (await farm.get('/whatsapp/link').expect(200)).body;
      expect(state.platform).toEqual({ available: true, displayPhone: graph.wabas.get(p.wabaId)!.phones[0].display_phone_number });

      const first = (await farm.post('/whatsapp/link/code').expect(201)).body;
      expect(first).toMatchObject({ code: expect.stringMatching(/^[A-Z2-9]{8}$/), minutes: 10, message: `LINK ${first.code}` });
      expect(first.waLink).toContain(encodeURIComponent(`LINK ${first.code}`));
      const stored = await model('WhatsappLinkCode').findOne({ tenantId: tid(farm) }).lean();
      expect(JSON.stringify(stored)).not.toContain(first.code);
      expect(stored.expiresAt.getTime() - Date.now()).toBeLessThanOrEqual(10 * 60_000);
      expect((await farm.get('/whatsapp/link')).body.codeExpiresAt).toBeTruthy();

      // a new code replaces the old one
      const second = (await farm.post('/whatsapp/link/code').expect(201)).body;
      await deliver(p.phoneNumberId, textMsg(mine, `LINK ${first.code}`));
      expect((await farm.get('/whatsapp/link')).body.link).toBeNull();
      // expired
      await model('WhatsappLinkCode').updateOne({ tenantId: tid(farm) }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
      await deliver(p.phoneNumberId, textMsg(mine, `link ${second.code}`));
      expect((await farm.get('/whatsapp/link')).body.link).toBeNull();

      // brute force: after five wrong codes this sender is not listened to, even with the right one
      const guesser = phone();
      for (let i = 0; i < 5; i++) await deliver(p.phoneNumberId, textMsg(guesser, `LINK WRONG${i}XY`));
      const third = (await farm.post('/whatsapp/link/code').expect(201)).body;
      await deliver(p.phoneNumberId, textMsg(guesser, `LINK ${third.code}`));
      expect((await farm.get('/whatsapp/link')).body.link).toBeNull();

      // single use: the owner's number takes it; the same code from another number does nothing
      const linking = textMsg(mine, `LINK ${third.code}`, { from_user_id: 'IN.111' });
      await deliver(p.phoneNumberId, linking);
      expect((await farm.get('/whatsapp/link')).body.link).toMatchObject({ phone: mine });
      await deliver(p.phoneNumberId, textMsg(phone(), `LINK ${third.code}`));
      expect(await model('WhatsappMemberLink').countDocuments({ tenantId: tid(farm) })).toBe(1);
      // Meta delivering the LINK again is a repeat, not a wrong guess
      expect(await deliver(p.phoneNumberId, linking)).toMatchObject({ repeated: 1 });

      // the owner sees team numbers; another farm sees and removes nothing
      const team = (await farm.get('/whatsapp/team-numbers').expect(200)).body;
      expect(team).toEqual([expect.objectContaining({ phone: mine, role: 'tenant_admin', canCreate: true })]);
      expect((await other.get('/whatsapp/team-numbers').expect(200)).body).toEqual([]);
      await other.del(`/whatsapp/team-numbers/${team[0].id}`).expect(404);
      await farm.del(`/whatsapp/team-numbers/${team[0].id}`).expect(200);
      await deliver(p.phoneNumberId, textMsg(mine, '#ORDER Orbit Toys\nRing stand 3'));
      expect(await draftCount(farm)).toBe(0);
      await link(farm, mine);
      await farm.del('/whatsapp/link').expect(200);
      await deliver(p.phoneNumberId, textMsg(mine, '#ORDER Orbit Toys\nRing stand 4'));
      expect(await draftCount(farm)).toBe(0);
    });

    it('creates drafts only for verified owner and manager numbers; the client comes from line one, inside that farm', async () => {
      const p = await platform(false);
      const farm = await t.newFarm('Shared');
      const rival = await t.newFarm('Rival');
      const { client } = await seed(farm);
      await seed(rival, { clientName: 'Kite Kids' });
      const owner = phone();
      await link(farm, owner, { from_user_id: 'IN.OWNER' });
      const list = '#ORDER Orbit Toys\nRing stand 30\nDesk Dragon black 4';

      // a stranger, and a spoof of the sender id with a different WhatsApp user, create nothing
      const before = [await draftCount(farm), await messageCount(farm)];
      expect(await deliver(p.phoneNumberId, textMsg(phone(), list))).toEqual({ stored: 0, repeated: 0, drafts: 0, ignored: 1 });
      expect(await deliver(p.phoneNumberId, textMsg(owner, list, { from_user_id: 'IN.SOMEONE-ELSE' }))).toMatchObject({ drafts: 0, stored: 0 });
      // the same last ten digits from another country is not the same number
      expect(await deliver(p.phoneNumberId, textMsg(`1${owner.slice(2)}`, list))).toMatchObject({ drafts: 0, stored: 0 });
      expect([await draftCount(farm), await messageCount(farm)]).toEqual(before);

      // untagged chat from a verified member puts nothing in the farm
      expect(await deliver(p.phoneNumberId, textMsg(owner, 'hello'))).toMatchObject({ stored: 0, drafts: 0 });
      expect(await messageCount(farm)).toBe(before[1]);

      // unsigned and wrongly signed calls are refused
      const body = payload(p.phoneNumberId, { messages: [textMsg(owner, list)] });
      await t.http().post('/api/whatsapp/webhook').send(body).expect(403);
      await hook(body, 'someone-elses-secret').expect(403);
      expect(await draftCount(farm)).toBe(0);

      expect((await hook(body).expect(200)).body).toEqual({ stored: 1, repeated: 0, drafts: 1, ignored: 0 });
      // replay of the very same signed call
      expect((await hook(body).expect(200)).body).toEqual({ stored: 0, repeated: 1, drafts: 0, ignored: 0 });
      const [row] = await drafts(farm);
      expect(row).toMatchObject({ client: 'Orbit Toys', clientId: client.id, via: 'webhook', lineCount: 2 });
      const stored = await model('WhatsappMessage').findOne({ tenantId: tid(farm), direction: 'in' }).lean();
      expect(stored).toMatchObject({ viaPlatform: true, fromPhone: owner, contactId: null, phoneNumberId: p.phoneNumberId });
      expect(String(stored.senderUserId)).toBe(farm.userId);
      expect(await draftCount(rival)).toBe(0);

      // the sender is never taken for the client, and another farm's client name is unknown here
      await deliver(p.phoneNumberId, textMsg(owner, '#ORDER\nRing stand 5'));
      await deliver(p.phoneNumberId, textMsg(owner, '#ORDER Kite Kids\nRing stand 6'));
      expect(await draftCount(farm)).toBe(1);
      expect(await draftCount(rival)).toBe(0);
      expect((await unmatched(farm)).map((u: { reason: string }) => u.reason)).toEqual(['unknown_client', 'unknown_client']);
      expect(await messageCount(rival)).toBe(0);

      // route A: forward the client's list, then reply to it with the tag
      const forwarded = textMsg(owner, 'Ring stand 12\nDesk Dragon white 2', { context: { forwarded: true } });
      await deliver(p.phoneNumberId, forwarded);
      expect(await draftCount(farm)).toBe(1);
      expect(await deliver(p.phoneNumberId, textMsg(owner, '#ORDER Orbit Toys', { context: { id: forwarded.id } }))).toMatchObject({ drafts: 1 });
      const newest = (await drafts(farm))[1];
      expect((await farm.get(`/whatsapp/drafts/${newest.id}`)).body).toMatchObject({ route: 'reply', quotedBody: 'Ring stand 12\nDesk Dragon white 2', client: 'Orbit Toys', lineCount: 2 });

      // a message with the phone number withheld is recognised by the WhatsApp user id
      const noPhone = { id: waId(), timestamp: now(), type: 'text', from_user_id: 'IN.OWNER', text: { body: '#ORDER Orbit Toys\nRing stand 77' } };
      expect(await deliver(p.phoneNumberId, noPhone)).toMatchObject({ drafts: 1 });
    });

    it('creates nothing for a demoted or deactivated member, a suspended farm, or a farm with WhatsApp off', async () => {
      const p = await platform(false);
      const farm = await t.newFarm('Gates');
      await seed(farm);
      const manager = await farm.member('manager');
      const managerId = (await manager.get('/auth/me')).body.user.id as string;
      const managerPhone = phone();
      await link(manager, managerPhone);
      let q = 1;
      const trySend = () => deliver(p.phoneNumberId, textMsg(managerPhone, `#ORDER Orbit Toys\nRing stand ${q++}`));
      expect(await trySend()).toMatchObject({ drafts: 1 });

      await farm.patch(`/users/${managerId}`, { role: 'operator' }).expect(200);
      expect(await trySend()).toEqual({ stored: 0, repeated: 0, drafts: 0, ignored: 1 });
      expect((await farm.get('/whatsapp/team-numbers')).body[0].canCreate).toBe(false);
      await farm.patch(`/users/${managerId}`, { role: 'manager', active: false }).expect(200);
      expect(await trySend()).toMatchObject({ drafts: 0, ignored: 1 });
      await farm.patch(`/users/${managerId}`, { active: true }).expect(200);

      const admin = await t.superAdmin();
      const all = (await farm.get('/auth/me')).body.tenant.modules as string[];
      await admin.patch(`/admin/tenants/${farm.tenantId}`, { modules: all.filter((m) => m !== 'whatsapp') }).expect(200);
      expect(await trySend()).toMatchObject({ drafts: 0, ignored: 1 });
      await admin.patch(`/admin/tenants/${farm.tenantId}`, { modules: all, status: 'suspended' }).expect(200);
      expect(await trySend()).toMatchObject({ drafts: 0, ignored: 1 });
      await admin.patch(`/admin/tenants/${farm.tenantId}`, { status: 'active' }).expect(200);
      expect(await trySend()).toMatchObject({ drafts: 1 });
      expect(await draftCount(farm)).toBe(2);
    });

    it('never guesses between two farms: the farm code is required', async () => {
      const p = await platform(true);
      const a = await t.newFarm('TwoA');
      const b = await t.newFarm('TwoB');
      await seed(a);
      await seed(b);
      const shared = phone();
      await link(a, shared);
      await link(b, shared);
      const codeA = (await a.get('/whatsapp/settings')).body.farmCode;
      const codeB = (await b.get('/whatsapp/settings')).body.farmCode;
      expect((await a.get('/whatsapp/link')).body.needsFarmCode).toBe(true);
      await flush();
      graph.calls.length = 0;
      const list = '#ORDER Orbit Toys\nRing stand 8';
      expect(await deliver(p.phoneNumberId, textMsg(shared, list))).toMatchObject({ stored: 0, drafts: 0 });
      const help = graph.sends(p.phoneNumberId);
      expect(help).toHaveLength(1);
      expect(help[0].body).toMatchObject({ to: `+${shared}`, type: 'text' });
      expect(help[0].body.text.body).toContain(codeA);
      expect(help[0].body.text.body).toContain(codeB);
      expect(await deliver(p.phoneNumberId, textMsg(shared, `#ORDER @ZZZZZ Orbit Toys\nRing stand 8`))).toMatchObject({ drafts: 0 });
      expect([await draftCount(a), await draftCount(b)]).toEqual([0, 0]);

      expect(await deliver(p.phoneNumberId, textMsg(shared, `#ORDER @${codeB} Orbit Toys\nRing stand 8`))).toMatchObject({ drafts: 1 });
      expect([await draftCount(a), await draftCount(b)]).toEqual([0, 1]);
      expect(await deliver(p.phoneNumberId, textMsg(shared, `farm: ${codeA.toLowerCase()}\n${list}`))).toMatchObject({ drafts: 1 });
      expect([await draftCount(a), await draftCount(b)]).toEqual([1, 1]);
      // a forwarded list, then the tag with the farm code as a reply: it joins that farm only
      const forwarded = textMsg(shared, 'Ring stand 19');
      await deliver(p.phoneNumberId, forwarded);
      await deliver(p.phoneNumberId, textMsg(shared, `#ORDER @${codeA} Orbit Toys`, { context: { id: forwarded.id } }));
      expect([await draftCount(a), await draftCount(b)]).toEqual([2, 1]);
      expect(await model('WhatsappMessage').countDocuments({ waMessageId: forwarded.id })).toBe(1);

      // one farm only: a code that is not theirs still creates nothing
      const single = phone();
      await link(a, single);
      expect(await deliver(p.phoneNumberId, textMsg(single, `#ORDER @${codeB} Orbit Toys\nRing stand 8`))).toMatchObject({ drafts: 0 });
    });

    it('answers strangers at most once a day, and only when help replies are switched on', async () => {
      const p = await platform(false);
      const stranger = phone();
      await flush();
      graph.calls.length = 0;
      await deliver(p.phoneNumberId, textMsg(stranger, '#ORDER Orbit Toys\nRing stand 1'));
      expect(graph.sends()).toHaveLength(0);
      await platform(true);
      graph.calls.length = 0;
      for (let i = 0; i < 4; i++) await deliver(p.phoneNumberId, textMsg(stranger, `hello ${i}`));
      await deliver(p.phoneNumberId, textMsg(stranger, 'LINK ABCDEFGH'));
      expect(graph.sends()).toHaveLength(1);
      expect(graph.sends()[0].body.text.body).toContain('Nothing was saved');
      // strangers leave no message anywhere
      expect(await model('WhatsappMessage').countDocuments({ fromPhone: stranger })).toBe(0);
      expect(await model('WhatsappPlatformText').countDocuments({ sender: stranger })).toBe(0);
      await platform(false);
    });

    it('keeps every tagged message that made no draft in the Unmatched inbox, with its actions', async () => {
      const p = await platform(false);
      const farm = await t.newFarm('Inbox');
      const other = await t.newFarm('InboxOther');
      const { client } = await seed(farm);
      const otherSeed = await seed(other, { clientName: 'Kite Kids' });
      const me = phone();
      await link(farm, me);
      const order = (await farm.post('/orders', { clientId: client.id, ref: 'PO-1', lines: [{ itemId: (await farm.get('/items')).body[1].id, qty: 2 }] }).expect(201)).body;

      const good = '#ORDER Orbit Toys\nRing stand 30';
      await deliver(p.phoneNumberId, textMsg(me, '#ORDER Orbit Toyz\nRing stand 11'));
      await deliver(p.phoneNumberId, textMsg(me, '#ORDER Orbit Toys'));
      await deliver(p.phoneNumberId, textMsg(me, good));
      await deliver(p.phoneNumberId, textMsg(me, good));
      await deliver(p.phoneNumberId, textMsg(me, '#STATUS Orbit Toys'));
      await deliver(p.phoneNumberId, textMsg(me, '#ADD Orbit Toys\nref: PO-99\nRing stand 1'));
      const list = await unmatched(farm);
      expect(list.map((u: { reason: string }) => u.reason).sort()).toEqual(['duplicate', 'no_open_order', 'nothing_to_read', 'status', 'unknown_client'].sort());
      expect(list.every((u: { detail: string; senderName: string; viaShared: boolean }) => u.detail && u.senderName.startsWith('Owner') && u.viaShared)).toBe(true);
      expect((await farm.get('/whatsapp/overview')).body.unmatched).toBe(5);
      expect((await t.app.get(WhatsappSummaryService, { strict: false }).forTenant(farm.tenantId)).unmatched).toBe(5);
      const by = (reason: string) => list.find((u: { reason: string }) => u.reason === reason);

      // another farm cannot see or act on any of it
      expect(await unmatched(other)).toEqual([]);
      await other.post(`/whatsapp/unmatched/${by('unknown_client').id}/draft`, { clientId: otherSeed.client.id }).expect(404);
      await other.post(`/whatsapp/unmatched/${by('unknown_client').id}/dismiss`).expect(404);
      await other.get(`/whatsapp/unmatched/${by('status').id}/status`).expect(404);
      await farm.post(`/whatsapp/unmatched/${by('unknown_client').id}/draft`, { clientId: otherSeed.client.id }).expect(404);
      await farm.post(`/whatsapp/unmatched/${by('unknown_client').id}/draft`, { clientId: 'x' }).expect(400);
      await farm.get('/whatsapp/unmatched?state=all').expect(400);

      // without a client it stays where it is
      expect((await farm.post(`/whatsapp/unmatched/${by('unknown_client').id}/draft`, {}).expect(201)).body).toMatchObject({ outcome: 'unknown_client', draftId: null });
      const done = (await farm.post(`/whatsapp/unmatched/${by('unknown_client').id}/draft`, { clientId: client.id }).expect(201)).body;
      expect(done).toMatchObject({ outcome: 'draft', draftId: expect.any(String) });
      expect((await farm.get(`/whatsapp/drafts/${done.draftId}`)).body).toMatchObject({ clientId: client.id, clientSource: 'picked', lineCount: 1 });
      await farm.post(`/whatsapp/unmatched/${by('unknown_client').id}/draft`, { clientId: client.id }).expect(404);
      // a duplicate and a #STATUS are not lists to turn into drafts
      await farm.post(`/whatsapp/unmatched/${by('duplicate').id}/draft`, { clientId: client.id }).expect(400);
      await farm.post(`/whatsapp/unmatched/${by('status').id}/draft`, { clientId: client.id }).expect(400);
      expect(by('duplicate').draftId).toBeTruthy();
      const status = (await farm.get(`/whatsapp/unmatched/${by('status').id}/status`).expect(200)).body;
      expect(status).toMatchObject({ outcome: 'status', share: { orderId: order.id } });
      await farm.get(`/whatsapp/unmatched/${by('duplicate').id}/status`).expect(400);

      for (const reason of ['duplicate', 'status', 'nothing_to_read', 'no_open_order']) await farm.post(`/whatsapp/unmatched/${by(reason).id}/dismiss`).expect(200);
      expect(await unmatched(farm)).toEqual([]);
      const closed = await unmatched(farm, 'closed');
      expect(closed).toHaveLength(5);
      expect(closed.every((u: { handledBy: string }) => u.handledBy.startsWith('Owner'))).toBe(true);
      expect((await farm.get('/whatsapp/overview')).body.unmatched).toBe(0);
    });

    it('auto-approves only when switched on, from a trusted sender, with nothing at all in doubt', async () => {
      await platform(false);
      const farm = await t.newFarm('Auto');
      const acc = metaAccount();
      await seed(farm);
      await farm.post('/whatsapp/connection', acc).expect(201);
      const member = phone();
      await link(farm, member);
      const p = platformAccount!;
      const viaShared = (body: string) => deliver(p.phoneNumberId, textMsg(member, body));
      const pending = async () => (await drafts(farm)).length;

      // off by default
      await viaShared('#ORDER Orbit Toys\nRing stand 1');
      expect(await pending()).toBe(1);
      expect((await farm.patch('/whatsapp/settings', { autoApprove: true }).expect(200)).body.autoApprove).toBe(true);
      await farm.patch('/whatsapp/settings', { autoApprove: 'yes' }).expect(400);

      await viaShared('#ORDER Orbit Toys\nDesk Dragon black 40\nRing stand 25');
      const [approved] = await drafts(farm, 'approved');
      expect(approved).toMatchObject({ autoApproved: true, approvedBy: '', client: 'Orbit Toys', order: { ref: expect.any(String) } });
      const detail = (await farm.get(`/whatsapp/drafts/${approved.id}`)).body;
      expect(detail).toMatchObject({ autoApproved: true, confirmation: { status: 'prepared' } });
      expect((await farm.get('/orders')).body.orders).toHaveLength(1);

      // anything in doubt stays a draft
      await viaShared('#ORDER Orbit Toys\nDesk Dragon 3'); // variant missing
      await viaShared('#ORDER Orbit Toys\nRing stan 3'); // typo
      await viaShared('#ORDER Orbit Toys\nRing stand 7 pcs\nplease hurry'); // a line that cannot be read
      await viaShared('#ORDER Orbit Toys\ndue: whenever\nRing stand 9'); // a header that cannot be read
      await viaShared('#ORDER Orbit Toys\nRing stand 2 dozen'); // dozen needs a person
      await viaShared('#ORDER Orbit Toys\nDesk Dragon black 40\nRing stand 26'); // looks like the order just made
      expect(await drafts(farm, 'approved')).toHaveLength(1);
      await viaShared('#ADD Orbit Toys\nRing stand 4'); // changing an order is a person's job
      expect(await pending()).toBe(8);

      // on the farm's own number: a stranger naming a client is never auto-approved
      const clip = (await farm.post('/items', { name: 'Cable Clip' }).expect(201)).body;
      const hub = (await farm.post('/items', { name: 'Cable Hub' }).expect(201)).body;
      const lamp = (await farm.post('/items', { name: 'Moon Lamp' }).expect(201)).body;
      expect([clip.id, hub.id, lamp.id].every(Boolean)).toBe(true);
      expect(await deliver(acc.phoneNumberId, textMsg(phone(), '#ORDER Orbit Toys\nCable clip 5', { context: { forwarded: true } }))).toMatchObject({ drafts: 1 });
      expect(await drafts(farm, 'approved')).toHaveLength(1);
      // the same last ten digits as the client's contact, but another number, is not the client
      await deliver(acc.phoneNumberId, textMsg('449876543210', '#ORDER\nCable Hub 3'));
      expect(await drafts(farm, 'approved')).toHaveLength(1);
      // the client's own contact ordering for itself
      await deliver(acc.phoneNumberId, textMsg('919876543210', '#ORDER\nMoon Lamp 2'));
      expect(await drafts(farm, 'approved')).toHaveLength(2);
      // the farm's own words in the client's chat (coexistence echo)
      const bulb = (await farm.post('/items', { name: 'Star Bulb' }).expect(201)).body;
      expect(bulb.id).toBeTruthy();
      await hook(payload(acc.phoneNumberId, { message_echoes: [{ ...textMsg('912000000000', '#ORDER\nStar Bulb 6'), to: '919876543210' }] }, 'smb_message_echoes')).expect(200);
      expect(await drafts(farm, 'approved')).toHaveLength(3);
    });

    it('sends nothing by itself unless the farm switched replies on, and never to strangers', async () => {
      await platform(false);
      const farm = await t.newFarm('Replies');
      const acc = metaAccount();
      await seed(farm);
      await farm.post('/whatsapp/connection', acc).expect(201);
      const member = phone();
      await link(farm, member);
      const p = platformAccount!;
      await flush();
      graph.calls.length = 0;
      await deliver(p.phoneNumberId, textMsg(member, '#ORDER Orbit Toys\nRing stand 1'));
      await deliver(acc.phoneNumberId, textMsg('919876543210', '#ORDER\nRing stand 2'));
      expect(graph.sends()).toHaveLength(0);

      await farm.patch('/whatsapp/settings', { autoReply: true }).expect(200);
      // Meta is answered before the reply goes out, however slow Meta is
      graph.setDelay(1500);
      const started = Date.now();
      await hook(payload(p.phoneNumberId, { messages: [textMsg(member, '#ORDER Orbit Toys\nRing stand 3')] })).expect(200);
      expect(Date.now() - started).toBeLessThan(1200);
      await flush();
      graph.setDelay(0);
      expect(graph.sends()).toHaveLength(1);
      expect(graph.sends()[0].path).toBe(`${p.phoneNumberId}/messages`);
      expect(graph.sends()[0].auth).toBe(`Bearer ${p.accessToken}`);
      expect(graph.sends()[0].body).toMatchObject({ messaging_product: 'whatsapp', to: `+${member}`, type: 'text', text: { body: expect.stringContaining('Draft received') } });
      const row = await model('WhatsappMessage').findOne({ tenantId: tid(farm), linkedType: 'auto_reply' }).lean();
      expect(row).toMatchObject({ direction: 'out', status: 'queued', waMessageId: expect.stringMatching(/^wamid\.OUT/) });
      await hook(payload(p.phoneNumberId, { statuses: [{ id: row.waMessageId, status: 'delivered', timestamp: now() }] })).expect(200);
      expect((await model('WhatsappMessage').findById(row._id)).status).toBe('delivered');

      const orbit = (await farm.get('/clients').expect(200)).body[0];
      const ring = (await farm.get('/items').expect(200)).body.find((i: { name: string }) => i.name === 'Ring Stand');
      await farm.post('/orders', { clientId: orbit.id, lines: [{ itemId: ring.id, qty: 99 }] }).expect(201);
      // error help, to a member
      graph.calls.length = 0;
      await deliver(p.phoneNumberId, textMsg(member, '#ORDER Orbit Toys'));
      expect(graph.sends()[0].body.text.body).toContain('one item per line');
      // farm's own number: an opted-in contact gets one; a stranger, an echo and #STATUS get none
      graph.calls.length = 0;
      await deliver(acc.phoneNumberId, textMsg(phone(), '#ORDER Orbit Toys\nRing stand 40'));
      await hook(payload(acc.phoneNumberId, { message_echoes: [{ ...textMsg('912000000000', '#ORDER\nRing stand 41'), to: '919876543210' }] })).expect(200);
      await deliver(p.phoneNumberId, textMsg(member, '#STATUS Orbit Toys'));
      await flush();
      expect(graph.sends()).toHaveLength(0);
      await deliver(acc.phoneNumberId, textMsg('919876543210', '#ORDER\nRing stand 42'));
      expect(graph.sends(acc.phoneNumberId)).toHaveLength(1);
      // a client who has not opted in gets nothing
      await model('Contact').updateMany({ tenantId: tid(farm) }, { $set: { whatsappOptIn: false } });
      graph.calls.length = 0;
      await deliver(acc.phoneNumberId, textMsg('919876543210', '#ORDER\nRing stand 43'));
      expect(graph.sends()).toHaveLength(0);
    });

    it('sends a confirmation only on a tap: text inside 24 hours, an approved template outside, with real statuses', async () => {
      const farm = await t.newFarm('Send');
      const other = await t.newFarm('SendOther');
      const acc = metaAccount();
      const otherAcc = metaAccount();
      const { contact } = await seed(farm);
      const manager = await farm.member('manager');
      const makeConfirmation = async (qty: number) => {
        const r = (await farm.post('/whatsapp/intake', { text: `#ORDER Orbit Toys\nRing stand ${qty}` }).expect(201)).body;
        return (await farm.post(`/whatsapp/drafts/${r.draftId}/approve`).expect(201)).body;
      };
      const first = await makeConfirmation(30);
      const id = first.confirmation.messageId as string;
      // not connected: the button is off, the wa.me link stays, and trying says so
      expect(first.confirmation).toMatchObject({ api: { available: false, mode: null }, waLink: expect.stringContaining('wa.me') });
      expect((await farm.post(`/whatsapp/messages/${id}/send`).expect(503)).body.message).toContain('not connected');
      expect((await model('WhatsappMessage').findById(id)).status).toBe('prepared');

      await farm.post('/whatsapp/connection', acc).expect(201);
      await other.post('/whatsapp/connection', otherAcc).expect(201);
      await other.post(`/whatsapp/messages/${id}/send`).expect(404);
      await farm.post('/whatsapp/messages/nope/send').expect(404);
      graph.calls.length = 0;
      const detail = async () => (await farm.get(`/whatsapp/drafts/${first.id}`).expect(200)).body.confirmation;
      expect((await detail()).api).toMatchObject({ available: false, mode: null, reason: expect.stringContaining('24 hours') });
      expect((await farm.post(`/whatsapp/messages/${id}/send`).expect(400)).body.message).toContain('template');
      expect(graph.sends()).toHaveLength(0);

      // templates: created on the account, then approved by Meta's webhook
      const missing = (await farm.get('/whatsapp/templates').expect(200)).body;
      expect(missing.templates.map((x: { name: string }) => x.name)).toEqual(TEMPLATES.map((x) => x.name));
      graph.calls.length = 0;
      const created = (await farm.post('/whatsapp/templates').expect(201)).body;
      expect(created).toMatchObject({ created: 4, failed: [] });
      expect(created.templates.every((x: { status: string }) => x.status === 'PENDING')).toBe(true);
      const posts = graph.calls.filter((c) => c.method === 'POST' && c.path === `${acc.wabaId}/message_templates`);
      expect(posts).toHaveLength(4);
      expect(posts[0].body).toEqual({ name: 'layerone_order_confirmed', language: 'en', category: 'UTILITY', components: [{ type: 'BODY', text: TEMPLATES[0].body, example: { body_text: [TEMPLATES[0].example] } }] });
      // asking again creates nothing twice
      expect((await farm.post('/whatsapp/templates').expect(201)).body.created).toBe(0);
      await hook({ object: 'whatsapp_business_account', entry: [{ id: acc.wabaId, changes: [{ field: 'message_template_status_update', value: { event: 'REJECTED', message_template_name: 'layerone_bill_ready', message_template_language: 'en', reason: 'INCORRECT_CATEGORY' } }] }] }).expect(200);
      await hook({ object: 'whatsapp_business_account', entry: [{ id: acc.wabaId, changes: [{ field: 'message_template_status_update', value: { event: 'APPROVED', message_template_name: 'layerone_order_confirmed', message_template_language: 'en', reason: 'NONE' } }] }] }).expect(200);
      const statuses = (await farm.get('/whatsapp/templates')).body.templates;
      expect(statuses.map((x: { status: string; reason: string }) => [x.status, x.reason])).toEqual([['APPROVED', ''], ['PENDING', ''], ['REJECTED', 'INCORRECT_CATEGORY'], ['PENDING', '']]);

      // outside the window: the template with the five facts
      expect((await detail()).api).toEqual({ available: true, mode: 'template', reason: '' });
      graph.calls.length = 0;
      const sent = (await manager.post(`/whatsapp/messages/${id}/send`).expect(200)).body;
      expect(sent).toMatchObject({ status: 'queued', apiKind: 'template', sentAt: null, error: '' });
      expect(graph.sends()).toHaveLength(1);
      const body = graph.sends()[0].body;
      expect(body).toMatchObject({ messaging_product: 'whatsapp', to: '+919876543210', type: 'template', template: { name: 'layerone_order_confirmed', language: { code: 'en' } } });
      const params = body.template.components[0].parameters.map((x: { text: string }) => x.text);
      expect(params).toEqual(['Priya', first.order.ref, 'Ring Stand – 30', expect.any(String), expect.any(String)]);
      // a second tap sends nothing
      await farm.post(`/whatsapp/messages/${id}/send`).expect(409);
      await farm.post(`/whatsapp/messages/${id}/mark-sent`).expect(403);
      expect(graph.sends()).toHaveLength(1);
      // accepted is not sent: the order is not marked confirmed until WhatsApp says it left
      expect((await model('Order').findById(first.order.id)).confirmedAt).toBeNull();

      const wamid = (await model('WhatsappMessage').findById(id)).waMessageId as string;
      const statusHook = (pnid: string, status: string, extra: object = {}) => hook(payload(pnid, { statuses: [{ id: wamid, status, timestamp: now(), recipient_id: '919876543210', ...extra }] })).expect(200);
      // another farm's number cannot change this farm's message
      await statusHook(otherAcc.phoneNumberId, 'read');
      expect((await model('WhatsappMessage').findById(id)).status).toBe('queued');
      await statusHook(acc.phoneNumberId, 'delivered');
      await statusHook(acc.phoneNumberId, 'sent'); // out of order: never goes back
      await statusHook(acc.phoneNumberId, 'failed', { errors: [{ code: 131000, title: 'late failure' }] });
      expect((await detail()).status).toBe('delivered');
      await statusHook(acc.phoneNumberId, 'read');
      await statusHook(acc.phoneNumberId, 'delivered');
      await statusHook(acc.phoneNumberId, 'nonsense');
      expect(await detail()).toMatchObject({ status: 'read', api: { available: false } });
      expect((await model('Order').findById(first.order.id)).confirmedAt).toBeTruthy();

      // the client writes (any kind of message): inside 24 hours free text is used
      await hook(payload(acc.phoneNumberId, { messages: [{ from: '919876543210', id: waId(), timestamp: now(), type: 'image', image: { id: 'x' } }] })).expect(200);
      const second = await makeConfirmation(31);
      const id2 = second.confirmation.messageId as string;
      expect(second.confirmation.api).toEqual({ available: true, mode: 'text', reason: '' });
      // Meta refuses: shown as failed with Meta's reason, nothing claimed as sent
      graph.failNext(/POST .*messages/, 400, 131047, 'Re-engagement message');
      expect((await farm.post(`/whatsapp/messages/${id2}/send`).expect(400)).body.message).toContain('24 hours');
      let row = await model('WhatsappMessage').findById(id2).lean();
      expect(row).toMatchObject({ status: 'failed', errorCode: '131047', waMessageId: '' });
      // no answer at all: the app says it does not know
      graph.failNext(/POST .*messages/, 500, undefined, 'oops');
      expect((await farm.post(`/whatsapp/messages/${id2}/send`).expect(502)).body.message).toContain('not known whether');
      graph.calls.length = 0;
      const ok = (await farm.post(`/whatsapp/messages/${id2}/send`).expect(200)).body;
      expect(ok).toMatchObject({ status: 'queued', apiKind: 'text', error: '' });
      expect(graph.sends()[0].body).toMatchObject({ type: 'text', text: { body: second.confirmation.text, preview_url: false } });
      // WhatsApp later reports a failure
      const wamid2 = (await model('WhatsappMessage').findById(id2)).waMessageId;
      await hook(payload(acc.phoneNumberId, { statuses: [{ id: wamid2, status: 'failed', timestamp: now(), errors: [{ code: 131042, title: 'Business eligibility payment issue', error_data: { details: 'Add a payment method' } }] }] })).expect(200);
      row = await model('WhatsappMessage').findById(id2).lean();
      expect(row).toMatchObject({ status: 'failed', errorCode: '131042' });
      expect((await farm.get('/whatsapp/connection')).body.connection.lastError).toContain('payment');
      // a failed one can still be sent by hand
      expect((await farm.post(`/whatsapp/messages/${id2}/mark-sent`).expect(201)).body.status).toBe('marked_sent');
      await farm.post(`/whatsapp/messages/${id2}/send`).expect(409);

      // a window that closed a day ago counts as closed
      await model('WhatsappChat').updateOne({ phoneNumberId: acc.phoneNumberId, phone: '919876543210' }, { $set: { lastInboundAt: new Date(Date.now() - 25 * 3_600_000) } });
      const third = await makeConfirmation(32);
      expect(third.confirmation.api.mode).toBe('template');

      // opt-in is checked again at the moment of sending
      await farm.patch(`/contacts/${contact.id}`, { whatsappOptIn: false }).expect(200);
      graph.calls.length = 0;
      expect((await farm.post(`/whatsapp/messages/${third.confirmation.messageId}/send`).expect(400)).body.message).toContain('opt-in');
      expect(graph.sends()).toHaveLength(0);
      await farm.patch(`/contacts/${contact.id}`, { whatsappOptIn: true }).expect(200);

      // an expired token turns the connection to "error"
      graph.failNext(/POST .*messages/, 401, 190, 'Error validating access token: Session has expired');
      await farm.post(`/whatsapp/messages/${third.confirmation.messageId}/send`).expect(400);
      expect((await farm.get('/whatsapp/connection')).body.connection).toMatchObject({ status: 'error', lastError: expect.stringContaining('expired') });
      await farm.post(`/whatsapp/messages/${third.confirmation.messageId}/send`).expect(503);
      await farm.post('/whatsapp/connection', acc).expect(201);

      // the method billing and delivery can call later
      const sender = t.app.get(WhatsappSender, { strict: false });
      const orbit = (await farm.get('/clients')).body.find((c: { name: string }) => c.name === 'Orbit Toys');
      await hook(payload(acc.phoneNumberId, { messages: [textMsg('919876543210', 'thanks')] })).expect(200);
      const bill = await sender.sendForClient({ tenantId: tid(farm), userId: farm.userId, clientId: new Types.ObjectId(String(orbit.id)), template: 'bill_ready', params: ['INV-1', '500', '1 Dec', 'Farm'], text: 'Your bill INV-1 is ready.', linkedType: 'bill', linkedId: new Types.ObjectId() });
      expect(bill).toMatchObject({ status: 'queued', mode: 'text' });
      await expect(sender.sendForClient({ tenantId: tid(other), userId: other.userId, clientId: new Types.ObjectId(String(orbit.id)), template: 'bill_ready', params: [], text: 'x', linkedType: 'bill', linkedId: new Types.ObjectId() })).rejects.toThrow(/Client not found/);
    });

    it('handles many entries in one call, routes shared and farm numbers apart, and ignores disconnected ones', async () => {
      await platform(false);
      const a = await t.newFarm('BatchA');
      const b = await t.newFarm('BatchB');
      const accA = metaAccount();
      const accB = metaAccount();
      await seed(a);
      await seed(b);
      await a.post('/whatsapp/connection', accA).expect(201);
      await b.post('/whatsapp/connection', accB).expect(201);
      const member = phone();
      await link(b, member);
      const change = (pnid: string, value: object) => ({ field: 'messages', value: { metadata: { phone_number_id: pnid }, ...value } });
      const batch = {
        object: 'whatsapp_business_account',
        entry: [
          { id: accA.wabaId, changes: [change(accA.phoneNumberId, { messages: [textMsg('919876543210', '#ORDER\nRing stand 1')] }), change(accB.phoneNumberId, { messages: [textMsg('919876543210', '#ORDER\nRing stand 2')] })] },
          { id: 'x', changes: [change(platformAccount!.phoneNumberId, { messages: [textMsg(member, '#ORDER Orbit Toys\nRing stand 3')] }), change('123456789', { messages: [textMsg(member, 'x')] })] },
          { id: 'y', changes: [change(accA.phoneNumberId, { errors: [{ code: 131000, title: 'Something went wrong' }] })] },
          { id: 'z' },
        ],
      };
      expect((await hook(batch).expect(200)).body).toEqual({ stored: 3, repeated: 0, drafts: 3, ignored: 1 });
      expect((await hook(batch).expect(200)).body).toEqual({ stored: 0, repeated: 3, drafts: 0, ignored: 1 });
      expect([await draftCount(a), await draftCount(b)]).toEqual([1, 2]);
      const state = (await a.get('/whatsapp/connection')).body.connection;
      expect(state.lastError).toContain('Something went wrong');
      expect(state.lastInboundAt).toBeTruthy();
      await a.del('/whatsapp/connection').expect(200);
      expect(await deliver(accA.phoneNumberId, textMsg('919876543210', '#ORDER\nRing stand 4'))).toEqual({ stored: 0, repeated: 0, drafts: 0, ignored: 1 });
      // the shared number can be disconnected too, after which it receives nothing
      const admin = await t.superAdmin();
      await admin.del('/admin/whatsapp/platform').expect(200);
      expect(await deliver(platformAccount!.phoneNumberId, textMsg(member, '#ORDER Orbit Toys\nRing stand 5'))).toMatchObject({ drafts: 0, ignored: 1 });
      await admin.post('/admin/whatsapp/platform', platformAccount!).expect(201);
      expect(await deliver(platformAccount!.phoneNumberId, textMsg(member, '#ORDER Orbit Toys\nRing stand 6'))).toMatchObject({ drafts: 1 });
    });
  });

  it('never put a token or secret in an API answer, a log line or the database in the clear', async () => {
    await new Promise((r) => setTimeout(r, 300));
    expect(secrets.size).toBeGreaterThan(10);
    expect(answers.length).toBeGreaterThan(100);
    const said = `${answers.join('\n')}\n${logs.join('\n')}`;
    const db = t.app.get<Connection>(getConnectionToken(), { strict: false }).db!;
    let stored = '';
    for (const c of await db.collections()) stored += JSON.stringify(await c.find().toArray());
    for (const secret of secrets) {
      expect(said.includes(secret), `a secret appeared in an answer or log: ${secret.slice(0, 12)}`).toBe(false);
      expect(stored.includes(secret), `a secret is stored in the clear: ${secret.slice(0, 12)}`).toBe(false);
    }
    expect(said).not.toContain('tokenEnc');
  });

  it('keeps the webhook route open to Meta only through the signature', async () => {
    await request(t.app.getHttpServer()).post('/api/whatsapp/webhook').send({ object: 'whatsapp_business_account' }).expect(403);
  });
});
