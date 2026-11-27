import { bootApp } from './helpers.js';

/** Regression tests for the foundation: auth, roles, tenant isolation, modules, printers, CRM. */
describe('core', () => {
  let t: Awaited<ReturnType<typeof bootApp>>;
  beforeAll(async () => { t = await bootApp(); }, 120_000);
  afterAll(async () => { await t.close(); });

  it('rejects requests without a token and bad logins', async () => {
    await t.http().get('/api/dashboard').expect(401);
    await t.http().post('/api/auth/login').send({ email: 'nobody@test.local', password: 'x' }).expect(401);
    await t.http().get('/api/health').expect(200);
  });

  it('sign-up creates a farm on trial with every module', async () => {
    const farm = await t.newFarm('Signup');
    const me = await farm.get('/auth/me').expect(200);
    expect(me.body.user.role).toBe('tenant_admin');
    expect(me.body.tenant.modules).toContain('crm');
    expect(me.body.tenant.subscription.status).toBe('trialing');
    const dash = await farm.get('/dashboard').expect(200);
    expect(dash.body.hasData).toBe(false);
  });

  it('keeps tenants apart', async () => {
    const a = await t.newFarm('A');
    const b = await t.newFarm('B');
    const client = await a.post('/clients', { name: 'Orbit Toys' }).expect(201);
    const account = await a.post('/printer-accounts', { label: 'Klipper room', connection: 'moonraker' }).expect(201);
    expect((await b.get('/clients').expect(200)).body).toHaveLength(0);
    await b.get(`/clients/${client.body.id}`).expect(404);
    await b.del(`/printer-accounts/${account.body.id}`).expect(404);
    expect((await b.get('/printers').expect(200)).body.accounts).toHaveLength(0);
  });

  it('enforces roles', async () => {
    const farm = await t.newFarm('Roles');
    const operator = await farm.member('operator');
    await operator.get('/users').expect(403);
    await operator.post('/clients', { name: 'Nope' }).expect(403);
    await operator.get('/clients').expect(200);
    await farm.get('/admin/tenants').expect(403);
    // a farm can never lose its last admin
    await farm.patch(`/users/${farm.userId}`, { role: 'manager' }).expect(400);
  });

  it('super admin switches modules and suspends farms', async () => {
    const admin = await t.superAdmin();
    const farm = await t.newFarm('Mods');
    await admin.patch(`/admin/tenants/${farm.tenantId}`, { modules: ['orders'] }).expect(200);
    const me = await farm.get('/auth/me').expect(200);
    expect(me.body.tenant.modules.sort()).toEqual(['crm', 'orders']); // crm is always on
    await farm.get('/printers').expect(403); // printing was switched off
    await admin.patch(`/admin/tenants/${farm.tenantId}`, { status: 'suspended' }).expect(200);
    await farm.get('/dashboard').expect(403);
  });

  it('connector sync adds printers once and updates them after', async () => {
    const farm = await t.newFarm('Sync');
    const account = await farm.post('/printer-accounts', { label: 'Voron', connection: 'moonraker' }).expect(201);
    const connector = await farm.post('/connectors', { name: 'Office PC' }).expect(201);
    const sync = (printers: object[]) =>
      t.http().post('/api/connector/sync').set('x-connector-key', connector.body.key).send({ accountId: account.body.id, printers });
    expect((await sync([{ serial: 'V1', name: 'Voron-1', state: 'printing', percent: 10 }]).expect(201)).body.added).toBe(1);
    expect((await sync([{ serial: 'V1', name: 'renamed', state: 'printing', percent: 60 }]).expect(201)).body.added).toBe(0);
    const list = await farm.get('/printers').expect(200);
    expect(list.body.printers).toHaveLength(1);
    expect(list.body.printers[0]).toMatchObject({ name: 'Voron-1', percent: 60, state: 'printing' });
    await t.http().post('/api/connector/sync').set('x-connector-key', 'wrong').send({ accountId: account.body.id, printers: [] }).expect(401);
    // real printers show on the dashboard
    const dash = await farm.get('/dashboard').expect(200);
    expect(dash.body.printers).toHaveLength(1);
  });

  it('manual printers take Started / Finished taps', async () => {
    const farm = await t.newFarm('Manual');
    const p = await farm.post('/printers', { name: 'Ender-1', brand: 'Creality' }).expect(201);
    await farm.post(`/printers/${p.body.id}/state`, { state: 'printing' }).expect(201);
    const list = await farm.get('/printers').expect(200);
    expect(list.body.printers[0]).toMatchObject({ state: 'printing', manual: true });
  });

  it('never returns stored tokens or password hashes', async () => {
    const farm = await t.newFarm('Secrets');
    const bodies = await Promise.all([farm.get('/printers'), farm.get('/users'), farm.get('/auth/me')]);
    expect(JSON.stringify(bodies.map((b) => b.body))).not.toMatch(/passwordHash|tokenEnc|keyHash/);
  });
});
