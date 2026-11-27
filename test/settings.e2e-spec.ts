import { getModelToken } from '@nestjs/mongoose';
import { type Model, Types } from 'mongoose';
import { bootApp } from './helpers.js';

interface Loc { id: string; name: string; isDefault: boolean; active: boolean; courier: string; autoDelivered: boolean; opensAt: string; closesAt: string; packingBufferDays: number; deliveryDays: number }
interface Conn { key: string; status: string; note: string; count: number; lastSeenAt: string | null; href: string | null }

/** Settings: business details, locations, defaults and the connections overview. */
describe('settings', () => {
  let t: Awaited<ReturnType<typeof bootApp>>;
  beforeAll(async () => { t = await bootApp(); }, 120_000);
  afterAll(async () => { await t.close(); });

  const model = (name: string) => t.app.get<Model<Record<string, unknown>>>(getModelToken(name));
  const locs = async (farm: { get: (p: string) => PromiseLike<{ body: { locations: Loc[] } }> }) => (await farm.get('/settings')).body.locations;

  it('rejects requests without a token and super admins (no farm)', async () => {
    await t.http().get('/api/settings').expect(401);
    const admin = await t.superAdmin();
    await admin.get('/settings').expect(403);
    await admin.get('/settings/connections').expect(403);
  });

  it('creates business settings and the Main location lazily, once', async () => {
    const farm = await t.newFarm('Lazy');
    expect(await model('BusinessSettings').countDocuments({ tenantId: farm.tenantId })).toBe(0);
    const res = await farm.get('/settings').expect(200);
    expect(res.body.business).toEqual({
      legalName: '', address: '', gstin: '', state: '', billPrefix: 'INV', defaultGstRate: 18, hsnDefault: '',
      bankDetails: '', upi: '', paymentTermsDays: 15, dueDateDefaultDays: 7, whatsappTag: '#ORDER',
      dueSoonDays: 2, harvestWaitMinutes: 30, filamentCountDays: 14, filamentSafetyPct: 20,
    });
    expect(res.body.multiLocation).toBe(false);
    expect(res.body.locations).toHaveLength(1);
    expect(res.body.locations[0]).toMatchObject({
      name: 'Main', courier: 'local', autoDelivered: true, isDefault: true, active: true,
      opensAt: '09:00', closesAt: '21:00', packingBufferDays: 1, deliveryDays: 1,
    });
    expect(res.body.business.tenantId).toBeUndefined();
    // reading again (also in parallel) never duplicates
    await Promise.all([farm.get('/settings').expect(200), farm.get('/settings').expect(200)]);
    expect(await model('BusinessSettings').countDocuments({ tenantId: farm.tenantId })).toBe(1);
    expect(await model('Location').countDocuments({ tenantId: farm.tenantId })).toBe(1);
  });

  it('lists the states for selects', async () => {
    const farm = await t.newFarm('States');
    const res = await farm.get('/settings/states').expect(200);
    expect(res.body).toHaveLength(36); // 28 states + 8 union territories
    expect(res.body).toContain('Maharashtra');
    expect(res.body).toContain('Ladakh');
  });

  it('saves business details and only touches what was sent', async () => {
    const farm = await t.newFarm('Biz');
    const res = await farm.patch('/settings/business', {
      legalName: '  Printhaus 3D Pvt Ltd ', address: 'Plot 4, Pune', gstin: '27abcde1234f1z5', state: 'Maharashtra',
      billPrefix: 'ph', defaultGstRate: 12, hsnDefault: '3926', bankDetails: 'HDFC 123', upi: 'printhaus@okhdfc',
      paymentTermsDays: 30,
    }).expect(200);
    expect(res.body).toMatchObject({
      legalName: 'Printhaus 3D Pvt Ltd', gstin: '27ABCDE1234F1Z5', state: 'Maharashtra', billPrefix: 'PH',
      defaultGstRate: 12, hsnDefault: '3926', upi: 'printhaus@okhdfc', paymentTermsDays: 30,
      dueDateDefaultDays: 7, whatsappTag: '#ORDER',
    });
    await farm.patch('/settings/business', { dueDateDefaultDays: 10, dueSoonDays: 3, harvestWaitMinutes: 45, filamentCountDays: 7, filamentSafetyPct: 25, whatsappTag: '#NEW' }).expect(200);
    const again = (await farm.get('/settings').expect(200)).body.business;
    expect(again).toMatchObject({
      legalName: 'Printhaus 3D Pvt Ltd', gstin: '27ABCDE1234F1Z5', paymentTermsDays: 30,
      dueDateDefaultDays: 10, dueSoonDays: 3, harvestWaitMinutes: 45, filamentCountDays: 7, filamentSafetyPct: 25, whatsappTag: '#NEW',
    });
    // empty values clear optional text fields
    const cleared = await farm.patch('/settings/business', { gstin: '', state: '', upi: '', hsnDefault: '' }).expect(200);
    expect(cleared.body).toMatchObject({ gstin: '', state: '', upi: '', hsnDefault: '' });
  });

  it('never takes the tenant from the body', async () => {
    const a = await t.newFarm('BodyA');
    const b = await t.newFarm('BodyB');
    await b.get('/settings').expect(200);
    await a.patch('/settings/business', { legalName: 'A only', tenantId: b.tenantId }).expect(200);
    expect((await b.get('/settings')).body.business.legalName).toBe('');
    const made = await a.post('/settings/locations', { name: 'Nagpur', tenantId: b.tenantId }).expect(201);
    expect((await locs(b)).some((l) => l.id === made.body.id)).toBe(false);
  });

  it('validates every business field', async () => {
    const farm = await t.newFarm('Valid');
    const bad: Record<string, unknown>[] = [
      { gstin: '27ABCDE1234F1Z' }, // 14 characters
      { gstin: '27ABCDE1234F1Z55' }, // 16 characters
      { gstin: 'AAABCDE1234F1Z5' }, // state code not digits
      { gstin: '27ABCD11234F1Z5' }, // PAN shape wrong
      { gstin: '27ABCDE1234F1X5' }, // 14th character must be Z
      { gstin: '27ABCDE1234F0Z5' }, // entity number cannot be 0
      { state: 'Atlantis' },
      { billPrefix: '' }, { billPrefix: 'TOOLONGPREFIX' }, { billPrefix: 'A B' },
      { defaultGstRate: -1 }, { defaultGstRate: 28.5 }, { defaultGstRate: '18' },
      { hsnDefault: '39' }, { hsnDefault: 'ABCD' },
      { upi: 'no-at-sign' }, { upi: 'a b@bank' },
      { paymentTermsDays: -1 }, { paymentTermsDays: 181 }, { paymentTermsDays: 1.5 },
      { dueDateDefaultDays: 0 }, { dueDateDefaultDays: 61 },
      { whatsappTag: 'ORDER' }, { whatsappTag: '#NEW ORDER' }, { whatsappTag: '#' },
      { dueSoonDays: -1 }, { dueSoonDays: 31 },
      { harvestWaitMinutes: 4 }, { harvestWaitMinutes: 1441 },
      { filamentCountDays: 0 }, { filamentCountDays: 91 },
      { filamentSafetyPct: -1 }, { filamentSafetyPct: 101 },
    ];
    for (const body of bad) {
      const res = await farm.patch('/settings/business', body);
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
    // the edges of each range are accepted
    await farm.patch('/settings/business', {
      defaultGstRate: 0, paymentTermsDays: 0, dueDateDefaultDays: 1, dueSoonDays: 0, harvestWaitMinutes: 5,
      filamentCountDays: 1, filamentSafetyPct: 0, gstin: '',
    }).expect(200);
    await farm.patch('/settings/business', {
      defaultGstRate: 28, paymentTermsDays: 180, dueDateDefaultDays: 60, dueSoonDays: 30, harvestWaitMinutes: 1440,
      filamentCountDays: 90, filamentSafetyPct: 100,
    }).expect(200);
    // nothing bad was saved along the way
    expect((await farm.get('/settings')).body.business).toMatchObject({ billPrefix: 'INV', whatsappTag: '#ORDER', state: '' });
  });

  it('other roles can read settings but cannot write or see connections', async () => {
    const farm = await t.newFarm('Roles');
    for (const role of ['manager', 'operator', 'packer', 'accountant'] as const) {
      const who = await farm.member(role);
      const res = await who.get('/settings').expect(200);
      expect(res.body.business.billPrefix).toBe('INV');
      expect(res.body.locations).toHaveLength(1);
      await who.get('/settings/states').expect(200);
      const id = res.body.locations[0].id;
      await who.patch('/settings/business', { legalName: 'Nope' }).expect(403);
      await who.post('/settings/locations', { name: 'Nope' }).expect(403);
      await who.patch(`/settings/locations/${id}`, { name: 'Nope' }).expect(403);
      await who.del(`/settings/locations/${id}`).expect(403);
      await who.get('/settings/connections').expect(403);
    }
    const after = (await farm.get('/settings')).body;
    expect(after.business.legalName).toBe('');
    expect(after.locations.map((l: Loc) => l.name)).toEqual(['Main']);
  });

  it('adds and edits locations; a second active one turns multiLocation on', async () => {
    const farm = await t.newFarm('Locs');
    // creating before any read still leaves the lazy Main as the default
    const nagpur = await farm.post('/settings/locations', {
      name: 'Nagpur', city: 'Nagpur', deliveryDays: 8, courier: 'shiprocket', autoDelivered: false,
      opensAt: '08:00', closesAt: '20:30', packingBufferDays: 2,
    }).expect(201);
    expect(nagpur.body).toMatchObject({ name: 'Nagpur', deliveryDays: 8, courier: 'shiprocket', autoDelivered: false, opensAt: '08:00', closesAt: '20:30', packingBufferDays: 2, isDefault: false, active: true });
    let all = (await farm.get('/settings').expect(200)).body;
    expect(all.multiLocation).toBe(true);
    expect(all.locations.map((l: Loc) => [l.name, l.isDefault])).toEqual([['Main', true], ['Nagpur', false]]);

    const main = all.locations[0] as Loc;
    const renamed = await farm.patch(`/settings/locations/${main.id}`, { name: 'Pune', city: 'Pune', deliveryDays: 1 }).expect(200);
    expect(renamed.body).toMatchObject({ name: 'Pune', city: 'Pune', isDefault: true });

    // switching the second one off hides location choices again
    await farm.del(`/settings/locations/${nagpur.body.id}`).expect(200);
    all = (await farm.get('/settings')).body;
    expect(all.multiLocation).toBe(false);
    expect(all.locations).toHaveLength(2); // never hard-deleted
    expect(all.locations.find((l: Loc) => l.id === nagpur.body.id).active).toBe(false);
    // and it can be switched back on
    await farm.patch(`/settings/locations/${nagpur.body.id}`, { active: true }).expect(200);
    expect((await farm.get('/settings')).body.multiLocation).toBe(true);
  });

  it('validates locations', async () => {
    const farm = await t.newFarm('LocValid');
    const bad: Record<string, unknown>[] = [
      {}, { name: 'X' },
      { name: 'Ok', courier: 'dhl' },
      { name: 'Ok', opensAt: '9:00' }, { name: 'Ok', closesAt: '24:00' }, { name: 'Ok', opensAt: '09:60' }, { name: 'Ok', opensAt: '9am' },
      { name: 'Ok', opensAt: '21:00', closesAt: '09:00' }, { name: 'Ok', opensAt: '10:00', closesAt: '10:00' },
      { name: 'Ok', deliveryDays: -1 }, { name: 'Ok', deliveryDays: 61 }, { name: 'Ok', deliveryDays: 1.5 },
      { name: 'Ok', packingBufferDays: -1 }, { name: 'Ok', packingBufferDays: 31 },
      { name: 'Ok', autoDelivered: 'yes' },
      { name: 'main' }, // same name as the existing one, any case
    ];
    for (const body of bad) {
      const res = await farm.post('/settings/locations', body);
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
    const [main] = await locs(farm);
    expect(await locs(farm)).toHaveLength(1);
    // an edit is checked against the stored hours too
    await farm.patch(`/settings/locations/${main.id}`, { closesAt: '08:00' }).expect(400);
    await farm.patch(`/settings/locations/${main.id}`, { opensAt: '07:15', closesAt: '23:59' }).expect(200);
    await farm.patch('/settings/locations/not-an-id', { name: 'Nope' }).expect(404);
    await farm.patch('/settings/locations/65f000000000000000000000', { name: 'Nope' }).expect(404);
    // renaming to its own name in another case is fine; to another location's name is not
    await farm.patch(`/settings/locations/${main.id}`, { name: 'MAIN' }).expect(200);
    const second = await farm.post('/settings/locations', { name: 'Second' }).expect(201);
    await farm.patch(`/settings/locations/${second.body.id}`, { name: 'main' }).expect(400);
  });

  it('keeps exactly one default location', async () => {
    const farm = await t.newFarm('Default');
    const [main] = await locs(farm);
    const b = await farm.post('/settings/locations', { name: 'Bee', isDefault: true }).expect(201);
    expect(b.body.isDefault).toBe(true);
    let list = await locs(farm);
    expect(list.filter((l) => l.isDefault).map((l) => l.name)).toEqual(['Bee']);

    const c = await farm.post('/settings/locations', { name: 'C1' }).expect(201);
    await farm.patch(`/settings/locations/${c.body.id}`, { isDefault: true }).expect(200);
    list = await locs(farm);
    expect(list.filter((l) => l.isDefault).map((l) => l.name)).toEqual(['C1']);

    // the default flag cannot simply be removed
    await farm.patch(`/settings/locations/${c.body.id}`, { isDefault: false }).expect(400);
    // the default cannot be switched off, by either route
    await farm.del(`/settings/locations/${c.body.id}`).expect(400);
    await farm.patch(`/settings/locations/${c.body.id}`, { active: false }).expect(400);
    // nor moved and switched off in one go, nor given to a switched-off location
    await farm.patch(`/settings/locations/${c.body.id}`, { isDefault: false, active: false }).expect(400);
    await farm.del(`/settings/locations/${main.id}`).expect(200);
    await farm.patch(`/settings/locations/${main.id}`, { isDefault: true }).expect(400);
    await farm.patch(`/settings/locations/${b.body.id}`, { isDefault: true, active: false }).expect(400);
    list = await locs(farm);
    expect(list.filter((l) => l.isDefault).map((l) => l.name)).toEqual(['C1']);
    expect(list.find((l) => l.name === 'C1')!.active).toBe(true);

    // choose another default first, then it can go
    await farm.patch(`/settings/locations/${b.body.id}`, { isDefault: true }).expect(200);
    await farm.del(`/settings/locations/${c.body.id}`).expect(200);
    list = await locs(farm);
    expect(list.filter((l) => l.isDefault).map((l) => l.name)).toEqual(['Bee']);
    // reactivating and making default in one request works
    await farm.patch(`/settings/locations/${main.id}`, { active: true, isDefault: true }).expect(200);
    list = await locs(farm);
    expect(list.filter((l) => l.isDefault).map((l) => l.name)).toEqual(['Main']);
  });

  it('cannot remove the last active location', async () => {
    const farm = await t.newFarm('Last');
    const [main] = await locs(farm);
    await farm.del(`/settings/locations/${main.id}`).expect(400);
    await farm.patch(`/settings/locations/${main.id}`, { active: false }).expect(400);
    const other = await farm.post('/settings/locations', { name: 'Other' }).expect(201);
    await farm.del(`/settings/locations/${other.body.id}`).expect(200);
    await farm.del(`/settings/locations/${other.body.id}`).expect(200); // already off: no change
    await farm.del(`/settings/locations/${main.id}`).expect(400);
    const list = await locs(farm);
    expect(list.filter((l) => l.active).map((l) => l.name)).toEqual(['Main']);
    expect(await model('Location').countDocuments({ tenantId: farm.tenantId })).toBe(2);
  });

  it('keeps farms apart', async () => {
    const a = await t.newFarm('IsoA');
    const b = await t.newFarm('IsoB');
    await a.patch('/settings/business', { legalName: 'Farm A Ltd', billPrefix: 'FA' }).expect(200);
    const aLoc = await a.post('/settings/locations', { name: 'A second' }).expect(201);
    const bSettings = (await b.get('/settings').expect(200)).body;
    expect(bSettings.business).toMatchObject({ legalName: '', billPrefix: 'INV' });
    expect(bSettings.locations.map((l: Loc) => l.name)).toEqual(['Main']);
    expect(bSettings.multiLocation).toBe(false);
    await b.patch(`/settings/locations/${aLoc.body.id}`, { name: 'Stolen' }).expect(404);
    await b.del(`/settings/locations/${aLoc.body.id}`).expect(404);
    // B making its own default does not unset A's default; same names are fine across farms
    const aDefault = (await locs(a)).find((l) => l.isDefault)!;
    await b.post('/settings/locations', { name: 'A second', isDefault: true }).expect(201);
    expect((await locs(a)).find((l) => l.isDefault)!.id).toBe(aDefault.id);
    expect((await locs(a)).find((l) => l.id === aLoc.body.id)!.name).toBe('A second');
  });

  it('is not behind a module gate', async () => {
    const admin = await t.superAdmin();
    const farm = await t.newFarm('NoMods');
    await admin.patch(`/admin/tenants/${farm.tenantId}`, { modules: [] }).expect(200);
    await farm.get('/printers').expect(403);
    await farm.get('/settings').expect(200);
    await farm.patch('/settings/business', { legalName: 'Still works' }).expect(200);
    await farm.get('/settings/connections').expect(200);
  });

  it('connections: nothing is connected without real records', async () => {
    const farm = await t.newFarm('Conn');
    const list: Conn[] = (await farm.get('/settings/connections').expect(200)).body;
    expect(list.map((c) => c.key)).toEqual(['bambu', 'connector', 'whatsapp', 'shiprocket', 'amazon', 'flipkart', 'website', 'google_calendar', 'razorpay', 'claude', 'tally']);
    expect(list.filter((c) => c.status === 'connected')).toHaveLength(0);
    const by = Object.fromEntries(list.map((c) => [c.key, c]));
    expect(by.bambu).toMatchObject({ status: 'not_connected', count: 0, href: '/app/printing' });
    expect(by.connector).toMatchObject({ status: 'not_connected', count: 0, lastSeenAt: null, href: '/app/printing' });
    expect(by.whatsapp).toMatchObject({ status: 'not_connected', count: 0, lastSeenAt: null, href: '/app/whatsapp?tab=connection' });
    // Google Calendar is built, but this server has no Google sign-in set up
    expect(by.google_calendar).toMatchObject({ status: 'not_available', count: 0 });
    expect(by.google_calendar.note).toMatch(/not set up/);
    for (const key of ['shiprocket', 'amazon', 'flipkart', 'website', 'razorpay', 'claude', 'tally']) {
      expect(by[key].status, key).toBe('not_available');
      expect(by[key].note, key).toMatch(/not built yet/);
      expect(by[key].count).toBe(0);
    }
  });

  it('connections: Bambu and the connector follow the real records', async () => {
    const farm = await t.newFarm('ConnReal');
    const other = await t.newFarm('ConnOther');
    const get = async (f: typeof farm) => Object.fromEntries(((await f.get('/settings/connections').expect(200)).body as Conn[]).map((c) => [c.key, c]));

    // a Bambu account that was added but never signed in is not a connection
    const acc = await farm.post('/printer-accounts', { label: 'Bambu Pune', connection: 'bambu_cloud' }).expect(201);
    // a Klipper account alone is not a connector either
    const klipper = await farm.post('/printer-accounts', { label: 'Voron', connection: 'moonraker' }).expect(201);
    let c = await get(farm);
    expect(c.bambu).toMatchObject({ status: 'not_connected', count: 0 });
    expect(c.connector).toMatchObject({ status: 'not_connected', count: 0 });

    // signed in (what the Bambu login stores)
    await model('PrinterAccount').updateOne({ _id: acc.body.id }, { $set: { linked: true, status: 'connected' } });
    c = await get(farm);
    expect(c.bambu).toMatchObject({ status: 'connected', count: 1 });
    expect(c.bambu.note).toBe('1 account signed in');
    // its token expired
    await model('PrinterAccount').updateOne({ _id: acc.body.id }, { $set: { status: 'error' } });
    c = await get(farm);
    expect(c.bambu).toMatchObject({ status: 'attention', count: 1 });
    expect(c.bambu.note).toMatch(/signing in again/);

    // a key exists, but no connector has ever reported
    const key = await farm.post('/connectors', { name: 'Farm PC' }).expect(201);
    c = await get(farm);
    expect(c.connector).toMatchObject({ status: 'attention', count: 1, lastSeenAt: null });
    expect(c.connector.note).toMatch(/no connector has reported yet/);
    // it reports
    await t.http().post('/api/connector/sync').set('X-Connector-Key', key.body.key)
      .send({ accountId: klipper.body.id, printers: [{ serial: 'V-1', name: 'Voron 1' }] }).expect(201);
    c = await get(farm);
    expect(c.connector).toMatchObject({ status: 'connected', count: 1 });
    expect(c.connector.lastSeenAt).toBeTruthy();
    // it went quiet an hour ago
    await model('Connector').updateMany({ tenantId: farm.tenantId }, { $set: { lastSeenAt: new Date(Date.now() - 60 * 60 * 1000) } });
    c = await get(farm);
    expect(c.connector).toMatchObject({ status: 'attention', count: 1 });

    // every other service still is not available, and the other farm sees none of it
    expect(Object.values(c).filter((x) => x.status === 'not_available')).toHaveLength(8);
    const o = await get(other);
    expect(o.bambu).toMatchObject({ status: 'not_connected', count: 0 });
    expect(o.connector).toMatchObject({ status: 'not_connected', count: 0, lastSeenAt: null });
  });

  it("connections: WhatsApp follows the farm's own connection record", async () => {
    const farm = await t.newFarm('ConnWa');
    const other = await t.newFarm('ConnWaOther');
    const wa = async (f: typeof farm) => ((await f.get('/settings/connections').expect(200)).body as Conn[]).find((c) => c.key === 'whatsapp')!;
    const numbers = model('WhatsappConnection');
    const tenantId = new Types.ObjectId(farm.tenantId);
    // the shared LayerOne number is nobody's own connection
    await numbers.create({ kind: 'platform', tenantId: null, phoneNumberId: 'PN-SHARED', status: 'connected', hasToken: true });
    expect(await wa(farm)).toMatchObject({ status: 'not_connected', count: 0 });

    const inbound = new Date('2026-11-01T10:00:00Z');
    await numbers.create({ kind: 'tenant', tenantId, phoneNumberId: 'PN-OWN', displayPhone: '+91 20000 00000', status: 'connected', hasToken: true, lastInboundAt: inbound });
    expect(await wa(farm)).toMatchObject({ status: 'connected', count: 1, note: '+91 20000 00000 is connected', lastSeenAt: inbound.toISOString() });
    expect(await wa(other)).toMatchObject({ status: 'not_connected', count: 0 });

    const set = (fields: Record<string, unknown>) => numbers.updateOne({ tenantId }, { $set: fields });
    await set({ status: 'error', lastError: 'The access token has expired' });
    expect(await wa(farm)).toMatchObject({ status: 'attention', note: '+91 20000 00000: The access token has expired' });
    await set({ status: 'connected', lastError: '', needsRegistration: true });
    expect((await wa(farm)).status).toBe('attention');
    // a row that can receive but has no token cannot send: not "connected"
    await set({ needsRegistration: false, hasToken: false });
    expect((await wa(farm)).status).toBe('attention');
    await set({ status: 'disconnected' });
    expect(await wa(farm)).toMatchObject({ status: 'not_connected', count: 0 });

    // module switched off
    await set({ status: 'connected', hasToken: true });
    await (await t.superAdmin()).patch(`/admin/tenants/${farm.tenantId}`, { modules: ['orders'] }).expect(200);
    expect(await wa(farm)).toMatchObject({ status: 'not_connected', href: null });
  });
});
