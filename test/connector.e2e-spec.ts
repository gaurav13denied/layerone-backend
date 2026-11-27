import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { getModelToken } from '@nestjs/mongoose';
import type { Model } from 'mongoose';
import { PrinterAccount } from '../src/printers/printers.schemas.js';
import { bootApp } from './helpers.js';

/** The connector's own endpoints, and the real connector program run against this API. */
describe('connector', () => {
  let t: Awaited<ReturnType<typeof bootApp>>;
  const servers: Server[] = [];
  beforeAll(async () => { t = await bootApp(); }, 120_000);
  afterAll(async () => {
    for (const s of servers) { s.closeAllConnections(); s.close(); }
    await t.close();
  });

  const accountsFor = (key?: string) => {
    const req = t.http().get('/api/connector/accounts');
    return key === undefined ? req : req.set('x-connector-key', key);
  };

  it('lists only this farm\'s accounts that need the connector', async () => {
    const a = await t.newFarm('ConnA');
    const b = await t.newFarm('ConnB');
    const klipper = await a.post('/printer-accounts', { label: 'Voron room', connection: 'moonraker', identifier: 'http://192.168.1.40:7125' }).expect(201);
    const prusa = await a.post('/printer-accounts', { label: 'MK4', connection: 'prusalink', identifier: 'http://192.168.1.51' }).expect(201);
    await a.post('/printer-accounts', { label: 'Old Ender', connection: 'manual' }).expect(201);
    await a.post('/printer-accounts', { label: 'Bambu', connection: 'bambu_cloud', identifier: 'owner@example.com' }).expect(201);
    const other = await b.post('/printer-accounts', { label: 'B octo', connection: 'octoprint', identifier: 'http://10.0.0.5' }).expect(201);
    const keyA = (await a.post('/connectors', { name: 'Office PC' }).expect(201)).body.key as string;
    const keyB = (await b.post('/connectors', { name: 'Pi' }).expect(201)).body.key as string;

    const listA = await accountsFor(keyA).expect(200);
    expect(listA.body).toEqual([
      { id: klipper.body.id, label: 'Voron room', connection: 'moonraker', identifier: 'http://192.168.1.40:7125' },
      { id: prusa.body.id, label: 'MK4', connection: 'prusalink', identifier: 'http://192.168.1.51' },
    ]);
    const listB = await accountsFor(keyB).expect(200);
    expect(listB.body.map((x: { id: string }) => x.id)).toEqual([other.body.id]);
    expect(JSON.stringify(listA.body)).not.toContain(other.body.id);
    expect(JSON.stringify([listA.body, listB.body])).not.toMatch(/tenantId|tokenEnc|keyHash/);

    // asking for the list counts as the connector being alive
    const seen = (await a.get('/printers').expect(200)).body.connectors[0];
    expect(seen.lastSeenAt).toBeTruthy();
  });

  it('rejects a missing, wrong or revoked key', async () => {
    const farm = await t.newFarm('ConnKey');
    await farm.post('/printer-accounts', { label: 'Voron', connection: 'moonraker', identifier: 'http://192.168.1.40' }).expect(201);
    await accountsFor().expect(401);
    await accountsFor('lo_wrong').expect(401);
    const c = await farm.post('/connectors', { name: 'PC' }).expect(201);
    await accountsFor(c.body.key).expect(200);
    await farm.del(`/connectors/${c.body.id}`).expect(200);
    await accountsFor(c.body.key).expect(401);
  });

  it('a key cannot sync into another farm\'s account', async () => {
    const a = await t.newFarm('ConnX');
    const b = await t.newFarm('ConnY');
    const accB = await b.post('/printer-accounts', { label: 'B klipper', connection: 'moonraker', identifier: 'http://10.0.0.9' }).expect(201);
    const keyA = (await a.post('/connectors', { name: 'PC' }).expect(201)).body.key as string;
    await t.http().post('/api/connector/sync').set('x-connector-key', keyA)
      .send({ accountId: accB.body.id, printers: [{ serial: 'x', name: 'x', state: 'printing' }] }).expect(404);
    expect((await b.get('/printers').expect(200)).body.printers).toHaveLength(0);
  });

  it('accounts signed in from the app are hidden from the connector and cannot be synced by it', async () => {
    const farm = await t.newFarm('ConnLinked');
    const acc = await farm.post('/printer-accounts', { label: 'Bambu', connection: 'bambu_cloud', identifier: 'owner@example.com' }).expect(201);
    const lan = await farm.post('/printer-accounts', { label: 'Bambu LAN', connection: 'bambu_lan', identifier: '192.168.1.70' }).expect(201);
    const key = (await farm.post('/connectors', { name: 'PC' }).expect(201)).body.key as string;
    const sync = (accountId: string) =>
      t.http().post('/api/connector/sync').set('x-connector-key', key).send({ accountId, printers: [{ serial: 'S1', name: 'P1', state: 'printing' }] });

    // what the Bambu sign-in does to an account, without calling Bambu
    const accounts = t.app.get<Model<PrinterAccount>>(getModelToken(PrinterAccount.name));
    await accounts.updateOne({ _id: lan.body.id }, { linked: true });

    expect((await accountsFor(key).expect(200)).body).toEqual([]);
    const refused = await sync(lan.body.id).expect(400);
    expect(refused.body.message).toMatch(/signed in from the app/);
    expect((await farm.get('/printers').expect(200)).body.printers).toHaveLength(0);

    // unlinked, a connector-type account syncs again; a Bambu email account is never listed
    await accounts.updateOne({ _id: lan.body.id }, { linked: false });
    expect(acc.body.id).toBeTruthy();
    expect((await accountsFor(key).expect(200)).body.map((x: { id: string }) => x.id)).toEqual([lan.body.id]);
    await sync(lan.body.id).expect(201);
  });

  it('the real connector reads a (fake) Moonraker printer and it shows up in the app', async () => {
    // a Moonraker stand-in answering as the official docs describe
    const seen: string[] = [];
    let klipperState = 'printing';
    const moonraker = createServer((req, res) => {
      seen.push(`${req.method} ${req.url}`);
      const path = (req.url ?? '').split('?')[0];
      const body =
        path === '/printer/info' ? { result: { state: 'ready', hostname: 'voron-1' } }
        : path === '/printer/objects/query' ? { result: { eventtime: 1, status: {
            print_stats: { filename: 'ring_stand_x12.gcode', print_duration: 600, total_duration: 660, state: klipperState },
            display_status: { progress: 0.25, message: '' },
            virtual_sdcard: { progress: 0.25, is_active: true },
          } } }
        : path === '/server/files/metadata' ? { result: { estimated_time: 3000 } }
        : null;
      res.writeHead(body && req.method === 'GET' ? 200 : 404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body ?? { error: 'not found' }));
    });
    servers.push(moonraker);
    await new Promise<void>((r) => moonraker.listen(0, '127.0.0.1', r));
    const printerHost = `127.0.0.1:${(moonraker.address() as AddressInfo).port}`;

    // the booted Nest app on a real port, as the connector would reach it
    await t.app.listen(0, '127.0.0.1');
    const serverUrl = `http://127.0.0.1:${(t.app.getHttpServer().address() as AddressInfo).port}`;

    const farm = await t.newFarm('ConnReal');
    const other = await t.newFarm('ConnOther');
    const acc = await farm.post('/printer-accounts', { label: 'Voron 2.4', connection: 'moonraker', identifier: `http://${printerHost}`, location: 'Pune' }).expect(201);
    const off = await farm.post('/printer-accounts', { label: 'Switched off', connection: 'moonraker', identifier: 'http://127.0.0.1:9' }).expect(201);
    const needsKey = await farm.post('/printer-accounts', { label: 'MK4', connection: 'prusalink', identifier: `http://${printerHost}` }).expect(201);
    const key = (await farm.post('/connectors', { name: 'Office PC' }).expect(201)).body.key as string;

    // plain ESM JavaScript outside this project: loaded by path so tsc does not look for types
    const corePath = pathToFileURL(join(import.meta.dirname, '..', '..', 'connector', 'src', 'core.js')).href;
    const { createConnector } = await import(/* @vite-ignore */ corePath);
    const connector = createConnector({ serverUrl, connectorKey: key, timeoutSeconds: 3 }, { log: () => undefined });

    const results = await connector.pollOnce();
    expect(results).toHaveLength(3);
    expect(results.every((r: { accepted: boolean }) => r.accepted)).toBe(true);

    let view = (await farm.get('/printers').expect(200)).body;
    const voron = view.printers.find((p: { accountId: string }) => p.accountId === acc.body.id);
    expect(voron).toMatchObject({
      name: 'Voron 2.4', brand: 'Klipper', location: 'Pune', serial: printerHost, manual: false,
      state: 'printing', percent: 25, minutesLeft: 40, jobName: 'ring_stand_x12',
    });
    expect(view.printers.find((p: { accountId: string }) => p.accountId === off.body.id)).toMatchObject({ state: 'offline' });
    const byId = (id: string) => view.accounts.find((a: { id: string }) => a.id === id);
    expect(byId(acc.body.id)).toMatchObject({ status: 'connected', lastError: '', printers: 1 });
    expect(byId(off.body.id)).toMatchObject({ status: 'connected' });
    // the PrusaLink key lives only on the connector PC; without it the account shows why
    expect(byId(needsKey.body.id).status).toBe('error');
    expect(byId(needsKey.body.id).lastError).toMatch(/No PrusaLink API key/);
    expect(view.connectors[0].lastSeenAt).toBeTruthy();
    // freshness data for the Printing page
    expect(view.refreshMinutes).toBe(10);
    expect(Date.now() - new Date(voron.updatedAt).getTime()).toBeLessThan(60_000);
    expect(new Date(byId(acc.body.id).lastSyncAt).getTime()).toBeGreaterThan(0);
    const manual = await farm.post('/printers', { name: 'Ender-1', brand: 'Creality' }).expect(201);
    const fresh = (await farm.get('/printers').expect(200)).body.printers.find((p: { id: string }) => p.id === manual.body.id);
    expect(fresh).toHaveProperty('updatedAt');

    // next round: the print finished; the same printer is updated, not added again
    klipperState = 'complete';
    await connector.pollOnce();
    view = (await farm.get('/printers').expect(200)).body;
    expect(view.printers.filter((p: { accountId: string }) => p.accountId === acc.body.id)).toHaveLength(1);
    expect(view.printers.find((p: { accountId: string }) => p.accountId === acc.body.id)).toMatchObject({ state: 'harvest', percent: 100, minutesLeft: 0 });

    // read-only towards the printer, and nothing leaked to another farm
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((line) => line.startsWith('GET '))).toBe(true);
    expect((await other.get('/printers').expect(200)).body.printers).toHaveLength(0);
  }, 60_000);
});
