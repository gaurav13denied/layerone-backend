import { getModelToken } from '@nestjs/mongoose';
import type { Model } from 'mongoose';
import { vi } from 'vitest';
import { AuditService } from '../src/audit/audit.service.js';
import { BambuService } from '../src/printers/bambu.js';
import { SUPER, bootApp } from './helpers.js';

type Harness = Awaited<ReturnType<typeof bootApp>>;
type Farm = Awaited<ReturnType<Harness['newFarm']>>;
type Caller = Pick<Farm, 'get' | 'post' | 'put' | 'patch' | 'del'>;
interface Entry {
  id: string; at: string; userId: string | null; userName: string; userRole: string; platformSupport: boolean; area: string;
  summary: string; method: string; route: string; recordId: string; changes: { field: string; value?: string }[];
}

describe('audit log', () => {
  let t: Harness;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const model = (name: string) => t.app.get<Model<any>>(getModelToken(name), { strict: false });
  const log = async (farm: Caller, query = '') =>
    (await farm.get(`/audit${query}`).expect(200)).body as {
      total: number; page: number; pages: number; entries: Entry[]; retentionDays: number; lastSevenDays: number;
      filters: { areas: { key: string; label: string }[]; users: { id: string; name: string }[] };
    };

  beforeAll(async () => {
    t = await bootApp();
  }, 120_000);
  afterAll(async () => { await t.close(); });

  it('records each successful change with who, what, where and a readable sentence', async () => {
    const farm = await t.newFarm('Log');
    expect((await log(farm)).total).toBe(0); // signing up is not a change by a signed-in user

    const client = (await farm.post('/clients', { name: 'Orbit Toys', paymentTermsDays: 30, notes: 'private remark' }).expect(201)).body;
    const item = (await farm.post('/items', { name: 'Ring Stand' }).expect(201)).body;
    const order = (await farm.post('/orders', { clientId: client.id, ref: 'PO-2311', lines: [{ itemId: item.id, qty: 5 }] }).expect(201)).body;
    await farm.patch(`/orders/${order.id}`, { note: 'rush' }).expect(200);
    await farm.post(`/orders/${order.id}/cancel`, { reason: 'Client called it off' }).expect(201);

    const all = await log(farm);
    expect(all.retentionDays).toBe(365);
    expect(all.total).toBe(5);
    expect(all.lastSevenDays).toBe(5);
    const owner = (await farm.get('/auth/me').expect(200)).body.user.name as string;
    expect(all.entries.map((e) => e.summary)).toEqual([
      `${owner} cancelled order PO-2311`,
      `${owner} changed order PO-2311`,
      `${owner} created order PO-2311`,
      `${owner} added item Ring Stand`,
      `${owner} added client Orbit Toys`,
    ]);
    expect(all.entries[0]).toMatchObject({
      userId: farm.userId, userName: owner, userRole: 'tenant_admin', platformSupport: false,
      area: 'orders', method: 'POST', route: '/orders/:id/cancel', recordId: order.id,
      changes: [{ field: 'reason', value: 'Client called it off' }],
    });
    expect(all.entries[1].changes).toEqual([{ field: 'note' }]);
    expect(all.entries[4]).toMatchObject({
      route: '/clients', recordId: client.id, area: 'crm',
      changes: [{ field: 'name', value: 'Orbit Toys' }, { field: 'paymentTermsDays', value: '30' }, { field: 'notes' }],
    });
    expect(JSON.stringify(all.entries)).not.toContain('private remark');
    expect(all.filters.users).toEqual([{ id: farm.userId, name: owner }]);
    expect(all.filters.areas.map((a) => a.key).sort()).toEqual(['crm', 'orders']);
  });

  it('records nothing for failed requests, reads, checks and previews', async () => {
    const farm = await t.newFarm('Quiet');
    const client = (await farm.post('/clients', { name: 'Orbit Toys' }).expect(201)).body;
    const item = (await farm.post('/items', { name: 'Ring Stand' }).expect(201)).body;
    const operator = await farm.member('operator'); // one entry: adding the member
    const before = (await log(farm)).total;
    expect(before).toBe(3);

    await farm.post('/clients', { name: 'x' }).expect(400); // validation
    await farm.post('/clients', { name: 'orbit toys' }).expect(409); // duplicate
    await operator.post('/clients', { name: 'Not allowed' }).expect(403); // role
    await farm.patch('/clients/000000000000000000000000', { name: 'Ghost' }).expect(404);
    await t.http().post('/api/clients').send({ name: 'Anon' }).expect(401);
    await farm.get('/clients').expect(200);
    await farm.post('/orders/check', { clientId: client.id, lines: [{ itemId: item.id, qty: 1 }] }).expect(201);
    await farm.post('/whatsapp/preview', { text: '#ORDER\nRing Stand 5' }).expect((r) => expect(r.status).toBeLessThan(500));
    await farm.post('/payments/preview', { clientId: client.id, amount: 100 }).expect((r) => expect(r.status).toBeLessThan(500));
    await t.http().post('/api/leads').send({ name: 'Visitor', phone: '9999999999' }).expect(201);
    expect((await log(farm)).total).toBe(before);
  });

  it('never stores passwords, tokens, keys, codes or message text', async () => {
    const farm = await t.newFarm('Secrets');
    const SECRETS = [
      'Sup3r-Secret-Passw0rd', 'An0ther-Secret-Pass', 'Third-Secret-Pass-9', 'Bambu-Account-Pass!', '918273', 'BAMBU-TOKEN-abcdef123456',
      'whisper-message-body', farm.password,
    ];

    // team: add, change a password
    const user = (await farm.post('/users', { name: 'Ravi', email: 'ravi.secret@test.local', role: 'manager', password: SECRETS[0] }).expect(201)).body;
    await farm.patch(`/users/${user.id}`, { role: 'operator', password: SECRETS[1], phone: '9876500000' }).expect(200);
    // invite: the reply carries a link with a token when no email is set up
    const invite = (await farm.post('/users/invite', { name: 'Sana', email: 'sana.secret@test.local', role: 'packer' }).expect(201)).body;

    // Bambu login and its emailed code, without calling Bambu
    const bambu = t.app.get(BambuService, { strict: false });
    const login = vi.spyOn(bambu, 'login').mockResolvedValueOnce({ needsCode: true } as never).mockResolvedValue({ token: SECRETS[5], expiresIn: 3600 } as never);
    const sendCode = vi.spyOn(bambu, 'sendCode').mockResolvedValue(undefined as never);
    const sync = vi.spyOn(bambu, 'safeSync').mockResolvedValue(0 as never);
    await farm.post('/printer-accounts/bambu/login', { email: 'bambu.secret@test.local', password: SECRETS[3] }).expect(201);
    await farm.post('/printer-accounts/bambu/login', { email: 'bambu.secret@test.local', code: SECRETS[4] }).expect(201);
    login.mockRestore();
    sendCode.mockRestore();
    sync.mockRestore();

    // connector: the key is shown once; the connector's own calls are machine calls
    const connector = (await farm.post('/connectors', { name: 'Farm PC' }).expect(201)).body;
    const account = (await farm.post('/printer-accounts', { label: 'Klipper shed', connection: 'moonraker', identifier: 'http://user:pw@192.168.1.9' }).expect(201)).body;
    const beforeSync = (await log(farm)).total;
    await t.http().post('/api/connector/sync').set('x-connector-key', connector.key)
      .send({ accountId: account.id, printers: [{ serial: 'K1', name: 'K1-1', state: 'idle' }] }).expect(201);
    expect((await log(farm)).total).toBe(beforeSync);

    // calendar subscribe link
    const feed = await farm.post('/calendar/feed-token').expect(201);

    // change my own password (this ends the old session)
    const changed = await farm.post('/auth/change-password', { currentPassword: farm.password, newPassword: SECRETS[2] });
    expect(changed.status).toBeLessThan(300);
    const again = await t.login(farm.email, SECRETS[2]);

    const entries = (await log(again, '?limit=100')).entries;
    const stored = JSON.stringify(await model('AuditEntry').find({}).lean());
    for (const secret of SECRETS) expect(stored).not.toContain(secret);
    // anything secret the server handed back is not there either
    const handedBack = [connector.key as string, ...JSON.stringify([invite, feed.body, changed.body]).match(/[A-Za-z0-9_-]{24,}/g) ?? []];
    for (const secret of handedBack.filter((s) => /\d/.test(s) && !/^[a-f0-9]{24}$/.test(s))) expect(stored).not.toContain(secret);
    expect(stored).not.toMatch(/passwordHash|tokenEnc|keyHash|currentPassword|newPassword|\$2[aby]\$|eyJ/);
    // private identifiers are named at most, never copied
    for (const value of ['ravi.secret@', 'sana.secret@', 'bambu.secret@', '192.168.1.9', '9876500000']) expect(stored).not.toContain(value);

    const by = (route: string) => entries.filter((e) => e.route === route);
    expect(by('/users')[0].changes).toEqual([{ field: 'name', value: 'Ravi' }, { field: 'email' }, { field: 'role', value: 'manager' }, { field: 'password' }]);
    expect(by('/users/:id')[0].changes.map((c) => c.field).sort()).toEqual(['password', 'phone', 'role']);
    // asking for the emailed code changed nothing; signing in did
    expect(by('/printer-accounts/bambu/login')).toHaveLength(1);
    expect(by('/printer-accounts/bambu/login')[0].changes.every((c) => c.value === undefined)).toBe(true);
    expect(by('/connectors')[0].changes).toEqual([{ field: 'name', value: 'Farm PC' }]);
    expect(by('/auth/change-password')[0]).toMatchObject({ area: 'account', changes: [{ field: 'password' }] });
    expect(by('/auth/change-password')[0].summary).toMatch(/changed their password$/);
    expect(by('/connector/sync')).toHaveLength(0);
    expect(entries.some((e) => e.route.includes('login') && e.route.startsWith('/auth'))).toBe(false);
  });

  it("shows the platform's own staff as Platform support in the farm's log", async () => {
    const farm = await t.newFarm('Supported');
    const other = await t.newFarm('Bystander');
    const admin = await t.superAdmin();
    await admin.patch(`/admin/tenants/${farm.tenantId}`, { plan: 'starter' }).expect(200);

    const mine = await log(farm);
    expect(mine.entries).toHaveLength(1);
    expect(mine.entries[0]).toMatchObject({
      platformSupport: true, userName: 'Platform support', userId: null, userRole: 'super_admin', area: 'platform',
      summary: "Platform support changed this farm's account", recordId: farm.tenantId, changes: [{ field: 'plan', value: 'starter' }],
    });
    expect(JSON.stringify(mine.entries)).not.toContain(SUPER.email);
    expect((await log(farm, '?area=support')).total).toBe(1);
    expect((await log(other)).total).toBe(0);

    // a farm set up by the platform finds that in its own log, without the password
    const made = (await admin.post('/admin/tenants', { farmName: 'Set Up Farm', name: 'New Owner', email: 'new.owner@test.local', password: 'Platform-Made-Pass1' }).expect(201)).body;
    const entry = await model('AuditEntry').findOne({ tenantId: made.id }).lean();
    await t.app.get(AuditService, { strict: false }).flush();
    expect(entry ?? (await model('AuditEntry').findOne({ tenantId: made.id }).lean())).toMatchObject({ platformSupport: true, summary: 'Platform support set up this farm' });
    expect(JSON.stringify(await model('AuditEntry').find({}).lean())).not.toContain('Platform-Made-Pass1');

    // a reset link the platform makes for a farm shows too, without the link
    const reset = await admin.post('/auth/admin/reset-link', { tenantId: farm.tenantId }).expect(201);
    const after = await log(farm);
    expect(after.entries[0]).toMatchObject({ platformSupport: true, area: 'account', summary: 'Platform support made a password reset link' });
    for (const token of JSON.stringify(reset.body).match(/[A-Za-z0-9_-]{30,}/g) ?? []) expect(JSON.stringify(after.entries)).not.toContain(token);
  });

  it('filters by person, area, date and text, in pages', async () => {
    const farm = await t.newFarm('Filters');
    const manager = await farm.member('manager');
    await manager.post('/clients', { name: 'Alpha (A+B) Labs' }).expect(201);
    await manager.post('/clients', { name: 'Beta Works' }).expect(201);
    await farm.post('/items', { name: 'Pen Cup' }).expect(201);

    const all = await log(farm);
    expect(all.total).toBe(4);
    const managerId = all.filters.users.find((u) => u.id !== farm.userId)!.id;
    expect((await log(farm, `?userId=${managerId}`)).entries.map((e) => e.summary)).toEqual([
      expect.stringContaining('added client Beta Works'),
      expect.stringContaining('added client Alpha (A+B) Labs'),
    ]);
    expect((await log(farm, '?area=team')).total).toBe(1);
    expect((await log(farm, '?area=crm')).total).toBe(3);
    // the search is plain text, not a pattern
    expect((await log(farm, `?q=${encodeURIComponent('(a+b)')}`)).total).toBe(1);
    expect((await log(farm, `?q=${encodeURIComponent('.*')}`)).total).toBe(0);
    expect((await log(farm, '?q=pen%20cup')).total).toBe(1);
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
    expect((await log(farm, `?from=${today}&to=${today}`)).total).toBe(4);
    expect((await log(farm, '?to=2020-01-01')).total).toBe(0);

    const first = await log(farm, '?limit=3');
    const second = await log(farm, '?limit=3&page=2');
    expect([first.pages, first.entries.length, second.page, second.entries.length]).toEqual([2, 3, 2, 1]);
    expect(new Set([...first.entries, ...second.entries].map((e) => e.id)).size).toBe(4);

    for (const bad of ['?limit=101', '?limit=0', '?page=0', '?from=yesterday', '?userId=abc', '?from=2026-13-01', `?q=${'x'.repeat(81)}`]) {
      await farm.get(`/audit${bad}`).expect(400);
    }
    // a repeated parameter cannot smuggle in a query object
    await farm.get('/audit?area=crm&area=team').expect(400);
    await farm.get('/audit?q[$ne]=1').expect((r) => expect(r.status === 400 || r.body.total === 4).toBe(true));
  });

  it("is the owner's alone, and each farm sees only its own", async () => {
    const farm = await t.newFarm('Mine');
    const other = await t.newFarm('Theirs');
    await farm.post('/clients', { name: 'Only Mine' }).expect(201);
    for (const role of ['manager', 'operator', 'packer', 'accountant'] as const) {
      await (await farm.member(role)).get('/audit').expect(403);
    }
    await (await t.superAdmin()).get('/audit').expect(403);
    await t.http().get('/api/audit').expect(401);
    const theirs = await log(other, `?userId=${farm.userId}`);
    expect(theirs.total).toBe(0);
    expect(JSON.stringify(await log(other))).not.toContain('Only Mine');
    // the log cannot be written to or emptied through the API
    await farm.del('/audit').expect(404);
    await farm.post('/audit', {}).expect(404);
  });

  it('never breaks the request when it cannot write, and expires old rows', async () => {
    const farm = await t.newFarm('Broken');
    const audit = t.app.get(AuditService, { strict: false });
    const failing = vi.spyOn(audit.entries, 'create').mockRejectedValue(new Error('database full') as never);
    await farm.post('/clients', { name: 'Still Saved' }).expect(201);
    failing.mockImplementation(() => { throw new Error('thrown at once'); });
    await farm.post('/clients', { name: 'Also Saved' }).expect(201);
    failing.mockRestore();
    const building = vi.spyOn(audit, 'build').mockImplementationOnce(() => { throw new Error('bad entry'); });
    await farm.post('/clients', { name: 'Saved Too' }).expect(201);
    building.mockRestore();
    expect((await farm.get('/clients').expect(200)).body).toHaveLength(3);
    expect((await log(farm)).total).toBe(0);

    await model('AuditEntry').init();
    const indexes = await model('AuditEntry').collection.indexes();
    expect(indexes.find((i) => i.expireAfterSeconds !== undefined)).toMatchObject({ key: { at: 1 }, expireAfterSeconds: 365 * 86_400 });
  });
});
