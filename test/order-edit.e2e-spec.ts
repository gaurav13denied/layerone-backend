import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { getModelToken } from '@nestjs/mongoose';
import type { Model } from 'mongoose';
import { Types } from 'mongoose';
import { PrintingService } from '../src/plan/plan.printing.js';
import { BambuService, encrypt } from '../src/printers/bambu.js';
import { addressSerial } from '../src/printers/printers.schemas.js';
import { bootApp } from './helpers.js';

type Harness = Awaited<ReturnType<typeof bootApp>>;
type Farm = Awaited<ReturnType<Harness['newFarm']>>;
type Caller = Pick<Farm, 'token' | 'get' | 'post' | 'put' | 'patch' | 'del'>;

const plus = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 864e5).toISOString().slice(0, 10);

const PDF = Buffer.from('%PDF-1.4\n1 0 obj << >> endobj\n%%EOF');
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('not a real picture, only the signature')]);

/* eslint-disable @typescript-eslint/no-explicit-any */
type Json = any;

/** Round 2: editing an order's items, the PO file, and editing / deleting printers and accounts. */
describe('order edit, PO file, printer edit and delete', () => {
  let t: Harness;
  let today: string;
  const model = (name: string) => t.app.get<Model<any>>(getModelToken(name), { strict: false });
  const oid = (id: string) => new Types.ObjectId(id);

  beforeAll(async () => {
    t = await bootApp();
    const probe = await t.newFarm('Probe');
    today = (await probe.get('/orders/meta').expect(200)).body.today;
  }, 120_000);
  afterAll(async () => { await t.close(); });

  /* ---------- builders ---------- */

  async function seed(farm: Farm) {
    const client = (await farm.post('/clients', { name: 'Orbit Toys' }).expect(201)).body;
    const ring = (await farm.post('/items', { name: 'Ring Stand' }).expect(201)).body;
    const dragon = (await farm.post('/items', { name: 'Desk Dragon', variants: ['Black', 'White'] }).expect(201)).body;
    return { client, ring, dragon };
  }
  const mkOrder = async (farm: Caller, clientId: string, lines: object[]) =>
    (await farm.post('/orders', { clientId, dueDate: plus(today, 20), lines }).expect(201)).body;
  const getOrder = async (farm: Caller, id: string) => (await farm.get(`/orders/${id}`).expect(200)).body;
  /** The order's lines in the shape PATCH takes. */
  const asEdit = (o: Json) => o.lines.map((l: Json) => ({ id: l.id, itemId: l.itemId, variant: l.variant, qty: l.qty, packOf: l.packOf, note: l.note }));
  const edit = (farm: Caller, id: string, lines: object[]) => farm.patch(`/orders/${id}`, { lines });
  const harvest = (farm: Caller, lineId: string, good: number, extra: object = {}) =>
    farm.post(`/order-lines/${lineId}/harvests`, { good, ...extra });

  /** A courier location: a parcel from it is "sent" but not delivered yet. */
  async function courierLocation(farm: Farm) {
    await farm.get('/orders/meta').expect(200);
    const loc = await model('Location').create({
      tenantId: oid(farm.tenantId), name: 'Nagpur unit', city: 'Nagpur', courier: 'shiprocket', autoDelivered: false, deliveryDays: 3,
    });
    return String(loc._id);
  }

  /* =====================================================================
   * 1. Editing the items of an order
   * ===================================================================== */

  it('adds, changes, removes lines and recalculates the numbers and status', async () => {
    const farm = await t.newFarm('EditHappy');
    const { client, ring, dragon } = await seed(farm);
    const o = await mkOrder(farm, client.id, [{ itemId: ring.id, qty: 30 }, { itemId: dragon.id, variant: 'Black', qty: 5 }]);
    const [ringLine] = asEdit(o);

    const after = (await edit(farm, o.id, [
      { ...ringLine, qty: 10, packOf: 2, note: '10 pairs' },
      { itemId: dragon.id, variant: 'white', qty: 4, note: 'new colour' },
    ]).expect(200)).body;
    expect(after).toMatchObject({ ordered: 24, printed: 0, left: 24, status: 'open', onPlan: false });
    expect(after.lines.map((l: Json) => [l.item, l.variant, l.qty, l.packOf, l.ordered, l.note])).toEqual([
      ['Ring Stand', '', 10, 2, 20, '10 pairs'],
      ['Desk Dragon', 'White', 4, 1, 4, 'new colour'],
    ]);
    expect(after.lines.every((l: Json) => l.locked === false && l.minPieces === 0 && l.harvestRecords === 0)).toBe(true);

    // a line with no history can change its variant, and even its item
    const changed = (await edit(farm, o.id, [{ ...asEdit(after)[0], itemId: dragon.id, variant: 'Black' }, { ...asEdit(after)[1], variant: 'Black' }]).expect(200)).body;
    expect(changed.lines.map((l: Json) => `${l.item}/${l.variant}`)).toEqual(['Desk Dragon/Black', 'Desk Dragon/Black']);
    expect(changed.lines[0].id).toBe(ringLine.id);

    // a note can be cleared; leaving packOf, note and variant out keeps them
    const kept = (await edit(farm, o.id, changed.lines.map((l: Json) => ({ id: l.id, itemId: l.itemId, qty: l.qty }))).expect(200)).body;
    expect(kept.lines.map((l: Json) => [l.variant, l.packOf, l.note])).toEqual([['Black', 2, '10 pairs'], ['Black', 1, 'new colour']]);
    const cleared = (await edit(farm, o.id, kept.lines.map((l: Json) => ({ id: l.id, itemId: l.itemId, qty: l.qty, note: '' }))).expect(200)).body;
    expect(cleared.lines.map((l: Json) => l.note)).toEqual(['', '']);
  });

  it('never lets a line fall below printed or sent pieces, and a refused edit changes nothing', async () => {
    const farm = await t.newFarm('EditLimits');
    const { client, ring, dragon } = await seed(farm);
    const courier = await courierLocation(farm);
    const o = await mkOrder(farm, client.id, [{ itemId: ring.id, qty: 30 }, { itemId: dragon.id, variant: 'Black', qty: 5 }]);
    const [ringLine, dragonLine] = asEdit(o);
    await harvest(farm, ringLine.id, 12, { locationId: courier }).expect(201);
    await farm.post('/parcels', { clientId: client.id, locationId: courier, awb: 'AWB-1', lines: [{ orderLineId: ringLine.id, qty: 8 }] }).expect(201);

    const view = await getOrder(farm, o.id);
    expect(view.lines[0]).toMatchObject({ printed: 12, sent: 8, harvestRecords: 1, minPieces: 12, locked: true });
    expect(view.status).toBe('part_sent');

    // below what is in parcels
    const belowSent = await edit(farm, o.id, [{ ...ringLine, qty: 7 }, { ...dragonLine, qty: 99 }]).expect(400);
    expect(belowSent.body.message).toMatch(/Ring Stand: 8 pieces are already in parcels.*you entered 7/);
    // above sent but below the confirmed harvest
    const belowPrinted = await edit(farm, o.id, [{ ...ringLine, qty: 11 }, dragonLine]).expect(400);
    expect(belowPrinted.body.message).toMatch(/12 good pieces are already confirmed from harvests.*undo it first.*short-close/);
    // pack units count too: 5 pairs are 10 pieces
    await edit(farm, o.id, [{ ...ringLine, qty: 5, packOf: 2 }, dragonLine]).expect(400);

    const removal = await edit(farm, o.id, [dragonLine]).expect(400);
    expect(removal.body.message).toMatch(/Ring Stand cannot be removed: it has 8 pieces in parcels/);
    const swap = await edit(farm, o.id, [{ ...ringLine, itemId: dragon.id, variant: 'White' }, dragonLine]).expect(400);
    expect(swap.body.message).toMatch(/item and variant cannot change/);

    // a good change together with a bad one: nothing is written
    await edit(farm, o.id, [{ ...ringLine, qty: 40 }, { ...dragonLine, variant: 'Pink' }]).expect(400);
    await edit(farm, o.id, [{ ...ringLine, qty: 40 }, dragonLine, { itemId: dragon.id, qty: 1 }]).expect(400); // variant missing
    expect((await getOrder(farm, o.id)).lines.map((l: Json) => l.qty)).toEqual([30, 5]);

    // exactly the printed count is fine, and 6 pairs = 12 pieces
    const exact = (await edit(farm, o.id, [{ ...ringLine, qty: 6, packOf: 2 }, dragonLine]).expect(200)).body;
    expect(exact.lines[0]).toMatchObject({ ordered: 12, printed: 12, sent: 8, left: 0, minPieces: 12 });
    expect(exact.status).toBe('part_sent');

    // a harvest with only bad pieces also pins the line
    await harvest(farm, dragonLine.id, 0, { bad: 2, badReason: 'Warped', locationId: courier }).expect(201);
    const badOnly = await edit(farm, o.id, [{ ...ringLine, qty: 6, packOf: 2 }]).expect(400);
    expect(badOnly.body.message).toMatch(/Desk Dragon \(Black\) cannot be removed: it has harvest records/);
    await edit(farm, o.id, [{ ...ringLine, qty: 6, packOf: 2 }, { ...dragonLine, variant: 'White' }]).expect(400);

    // over-printing is allowed, and does not block editing the note or raising the quantity
    await harvest(farm, ringLine.id, 5, { locationId: courier }).expect(201);
    const note = (await edit(farm, o.id, [{ ...ringLine, qty: 6, packOf: 2, note: 'PO line 1' }, dragonLine]).expect(200)).body;
    expect(note.lines[0]).toMatchObject({ ordered: 12, printed: 17, note: 'PO line 1', minPieces: 12 });
    await edit(farm, o.id, [{ ...ringLine, qty: 7, packOf: 2 }, dragonLine]).expect(200);
    await edit(farm, o.id, [{ ...ringLine, qty: 5, packOf: 2 }, dragonLine]).expect(400);
  });

  it('moves the status with the lines: sent, back to part sent, and closed once all is delivered', async () => {
    const farm = await t.newFarm('EditStatus');
    const { client, ring, dragon } = await seed(farm);
    const courier = await courierLocation(farm);
    const o = await mkOrder(farm, client.id, [{ itemId: ring.id, qty: 20 }]);
    const [line] = asEdit(o);
    await harvest(farm, line.id, 10, { locationId: courier }).expect(201);
    await farm.post('/parcels', { clientId: client.id, locationId: courier, awb: 'AWB-S', lines: [{ orderLineId: line.id, qty: 10 }] }).expect(201);

    expect((await edit(farm, o.id, [{ ...line, qty: 10 }]).expect(200)).body.status).toBe('sent');
    const more = (await edit(farm, o.id, [{ ...line, qty: 10 }, { itemId: dragon.id, variant: 'White', qty: 3 }]).expect(200)).body;
    expect(more.status).toBe('part_sent');
    expect(more).toMatchObject({ ordered: 13, sent: 10 });

    // delivered locally: the order closes and no more edits are taken
    const o2 = await mkOrder(farm, client.id, [{ itemId: ring.id, qty: 4 }]);
    const [l2] = asEdit(o2);
    await harvest(farm, l2.id, 4).expect(201);
    await farm.post('/parcels', { clientId: client.id, lines: [{ orderLineId: l2.id, qty: 4 }] }).expect(201);
    expect((await getOrder(farm, o2.id)).status).toBe('closed');
    const closed = await edit(farm, o2.id, [{ ...l2, qty: 8 }]).expect(400);
    expect(closed.body.message).toMatch(/closed order cannot be edited.*delivered/);
    await farm.post(`/orders/${o2.id}/reopen`).expect(400);
  });

  it('cancelled and short-closed orders must be reopened before editing', async () => {
    const farm = await t.newFarm('EditReopen');
    const { client, ring } = await seed(farm);
    for (const action of ['cancel', 'short-close']) {
      const o = await mkOrder(farm, client.id, [{ itemId: ring.id, qty: 9 }]);
      await farm.post(`/orders/${o.id}/${action}`, { reason: 'client asked' }).expect(201);
      const refused = await edit(farm, o.id, [{ ...asEdit(o)[0], qty: 2 }]).expect(400);
      expect(refused.body.message).toMatch(/Reopen it first/);
      await farm.post(`/orders/${o.id}/reopen`).expect(201);
      expect((await edit(farm, o.id, [{ ...asEdit(o)[0], qty: 2 }]).expect(200)).body.ordered).toBe(2);
    }
  });

  it('validates input and ids; only the owner and a manager may edit; farms are isolated', async () => {
    const farm = await t.newFarm('EditRoles');
    const other = await t.newFarm('EditRolesOther');
    const { client, ring } = await seed(farm);
    const theirs = await seed(other);
    const o = await mkOrder(farm, client.id, [{ itemId: ring.id, qty: 9 }]);
    const o2 = await mkOrder(farm, client.id, [{ itemId: ring.id, qty: 2 }]);
    const [line] = asEdit(o);

    await edit(farm, o.id, []).expect(400);
    await edit(farm, o.id, [{ ...line, qty: 0 }]).expect(400);
    await edit(farm, o.id, [{ ...line, qty: 1.5 }]).expect(400);
    await edit(farm, o.id, [{ ...line, packOf: 0 }]).expect(400);
    await edit(farm, o.id, [line, line]).expect(400); // the same line twice
    await edit(farm, o.id, [asEdit(o2)[0]]).expect(404); // another order's line
    await edit(farm, o.id, [line, { itemId: theirs.ring.id, qty: 1 }]).expect(404); // another farm's item
    await edit(farm, o.id, [{ ...line, itemId: theirs.ring.id }]).expect(404);
    // another client's own model
    const otherClient = (await farm.post('/clients', { name: 'Someone else' }).expect(201)).body;
    const custom = (await farm.post('/items', { name: 'Their model', clientId: otherClient.id }).expect(201)).body;
    await edit(farm, o.id, [line, { itemId: custom.id, qty: 1 }]).expect(400);

    await edit(other, o.id, [line]).expect(404);
    await other.get(`/orders/${o.id}`).expect(404);
    await edit(farm, 'nonsense', [line]).expect(404);

    for (const role of ['operator', 'packer', 'accountant'] as const) {
      await edit(await farm.member(role), o.id, [{ ...line, qty: 1 }]).expect(403);
    }
    await edit(await farm.member('manager'), o.id, [{ ...line, qty: 11 }]).expect(200);
    expect((await getOrder(farm, o.id)).ordered).toBe(11);
  });

  it('editing an order that is on the published weekly plan keeps the plan, harvest board and Home working', async () => {
    const farm = await t.newFarm('EditPlanned');
    const { client, ring, dragon } = await seed(farm);
    for (const itemId of [ring.id, dragon.id]) {
      await farm.put('/plan/profiles', { itemId, piecesPerPlate: 12, minutesPerPlate: 60, gramsPerPiece: 20 }).expect(200);
    }
    const printerId = (await farm.post('/printers', { name: 'P1S-1', brand: 'Bambu Lab', model: 'P1S' }).expect(201)).body.id;
    const o = await mkOrder(farm, client.id, [{ itemId: ring.id, qty: 24 }]);
    const draft = (await farm.post('/plan/generate', {}).expect(201)).body;
    await farm.post(`/plan/weeks/${draft.id}/publish`).expect(201);
    expect(await getOrder(farm, o.id)).toMatchObject({ status: 'in_production' });
    expect((await farm.patch(`/orders/${o.id}`, { note: 'header only' }).expect(200)).body.onPlan).toBe(false);

    // a job for the planned item finishes and waits for its harvest
    await farm.post('/printing/job-links', { jobName: 'ring', itemId: ring.id, piecesPerPlate: 12 }).expect(201);
    const printing = t.app.get(PrintingService, { strict: false });
    await farm.post(`/printers/${printerId}/state`, { state: 'printing', jobName: 'ring' }).expect(201);
    await printing.tick(new Date(Date.now() - 3_600_000), farm.tenantId);
    await farm.post(`/printers/${printerId}/state`, { state: 'harvest' }).expect(201);
    await printing.tick(new Date(Date.now() - 60_000), farm.tenantId);

    // the planned line is replaced by a different item
    const after = (await edit(farm, o.id, [{ itemId: dragon.id, variant: 'Black', qty: 6 }]).expect(200)).body;
    expect(after).toMatchObject({ ordered: 6, status: 'in_production', onPlan: true });

    await farm.get('/plan').expect(200);
    const board = (await farm.get('/printing/harvest').expect(200)).body;
    expect(board.ready).toHaveLength(1);
    expect(board.ready[0].orderOptions).toEqual([]);
    await farm.get('/dashboard').expect(200);
    await farm.get('/calendar').expect(200);
    const again = (await farm.post('/plan/generate', {}).expect(201)).body;
    await farm.post(`/plan/weeks/${again.id}/publish`).expect(201);
    expect((await getOrder(farm, o.id)).status).toBe('in_production');
    // confirming the old plate does not fail or count toward the removed line
    await farm.post(`/printing/jobs/${board.ready[0].id}/harvest`, { good: 12 }).expect((r) => {
      if (r.status >= 500) throw new Error(`harvest crashed: ${r.status}`);
    });
    expect((await getOrder(farm, o.id)).printed).toBe(0);
  });

  /* =====================================================================
   * 2. The PO file
   * ===================================================================== */

  const upload = (who: Caller, orderId: string, bytes: Buffer, name: string) =>
    t.http().post(`/api/orders/${orderId}/po-file`).set('Authorization', `Bearer ${who.token}`).attach('file', bytes, name);
  const download = (who: Caller, orderId: string) =>
    who.get(`/orders/${orderId}/po-file`).buffer(true).parse((res, done) => {
      const parts: Buffer[] = [];
      res.on('data', (c: Buffer) => parts.push(c));
      res.on('end', () => done(null, Buffer.concat(parts)));
    });
  const storedFiles = (farm: Farm) => model('StoredFile').countDocuments({ tenantId: oid(farm.tenantId) });

  it('uploads, downloads, replaces and removes the PO file', async () => {
    const farm = await t.newFarm('Po');
    const { client, ring } = await seed(farm);
    const o = await mkOrder(farm, client.id, [{ itemId: ring.id, qty: 3 }]);
    const row = async () => (await farm.get('/orders').expect(200)).body.orders.find((x: Json) => x.id === o.id);
    expect(o.poFile).toBeNull();
    expect((await row()).hasPoFile).toBe(false);
    await download(farm, o.id).expect(404);
    await farm.del(`/orders/${o.id}/po-file`).expect(404);

    const first = (await upload(farm, o.id, PDF, 'PO 77.pdf').expect(201)).body;
    expect(first.poFile).toMatchObject({ name: 'PO 77.pdf', mimeType: 'application/pdf', size: PDF.length });
    expect(JSON.stringify(first.poFile)).not.toContain('data');
    expect((await row()).hasPoFile).toBe(true);
    const got = await download(farm, o.id).expect(200);
    expect(got.headers['content-type']).toContain('application/pdf');
    expect(got.headers['content-disposition']).toContain("attachment; filename*=UTF-8''PO%2077.pdf");
    expect((got.body as Buffer).equals(PDF)).toBe(true);

    // the type comes from the bytes, not the name
    const second = (await upload(farm, o.id, PNG, 'photo.pdf').expect(201)).body;
    expect(second.poFile).toMatchObject({ name: 'photo.pdf', mimeType: 'image/png' });
    expect(await storedFiles(farm)).toBe(1);
    expect(((await download(farm, o.id).expect(200)).body as Buffer).equals(PNG)).toBe(true);

    // refused uploads leave the current file in place
    const text = await upload(farm, o.id, Buffer.from('just text'), 'po.pdf').expect(400);
    expect(text.body.message).toMatch(/Only PDF, PNG, JPG or WEBP/);
    await upload(farm, o.id, Buffer.from('<svg onload="x()"/>'), 'po.svg').expect(400);
    await upload(farm, o.id, Buffer.concat([PDF, Buffer.alloc(5 * 1024 * 1024)]), 'big.pdf').expect(413);
    await farm.post(`/orders/${o.id}/po-file`).expect(400); // no file
    expect((await getOrder(farm, o.id)).poFile.name).toBe('photo.pdf');
    expect(await storedFiles(farm)).toBe(1);

    // a poFile typed into PATCH or POST is ignored
    await farm.patch(`/orders/${o.id}`, { poFile: null, note: 'n' }).expect(200);
    expect((await getOrder(farm, o.id)).poFile.name).toBe('photo.pdf');

    // paperwork can arrive after the order is finished
    await farm.post(`/orders/${o.id}/cancel`, { reason: 'dup' }).expect(201);
    await upload(farm, o.id, PDF, 'late.pdf').expect(201);

    const removed = (await farm.del(`/orders/${o.id}/po-file`).expect(200)).body;
    expect(removed.poFile).toBeNull();
    expect((await row()).hasPoFile).toBe(false);
    expect(await storedFiles(farm)).toBe(0);
    await download(farm, o.id).expect(404);
  });

  it('PO file: viewers download, only owner and manager change it, other farms get 404, module gate', async () => {
    const farm = await t.newFarm('PoRoles');
    const other = await t.newFarm('PoRolesOther');
    const { client, ring } = await seed(farm);
    const theirs = await seed(other);
    const o = await mkOrder(farm, client.id, [{ itemId: ring.id, qty: 3 }]);
    const theirOrder = await mkOrder(other, theirs.client.id, [{ itemId: theirs.ring.id, qty: 1 }]);
    await upload(await farm.member('manager'), o.id, PDF, 'po.pdf').expect(201);

    for (const role of ['operator', 'packer', 'accountant'] as const) {
      const who = await farm.member(role);
      await download(who, o.id).expect(200);
      await upload(who, o.id, PNG, 'x.png').expect(403);
      await who.del(`/orders/${o.id}/po-file`).expect(403);
    }

    await download(other, o.id).expect(404);
    await upload(other, o.id, PNG, 'x.png').expect(404);
    await other.del(`/orders/${o.id}/po-file`).expect(404);
    expect(await storedFiles(other)).toBe(0);
    await download(other, theirOrder.id).expect(404);
    expect((await getOrder(farm, o.id)).poFile.name).toBe('po.pdf');
    await t.http().get(`/api/orders/${o.id}/po-file`).expect(401);

    await (await t.superAdmin()).patch(`/admin/tenants/${farm.tenantId}`, { modules: ['crm'] }).expect(200);
    await download(farm, o.id).expect(403);
    await upload(farm, o.id, PNG, 'x.png').expect(403);
    await farm.del(`/orders/${o.id}/po-file`).expect(403);
    expect(await storedFiles(farm)).toBe(1);
  });

  /* =====================================================================
   * 3. Printers and printer accounts
   * ===================================================================== */

  const overview = async (farm: Caller) => (await farm.get('/printers').expect(200)).body;
  const connectorKey = async (farm: Farm) => (await farm.post('/connectors', { name: 'PC' }).expect(201)).body.key as string;
  const sync = (key: string, accountId: string, printers: object[]) =>
    t.http().post('/api/connector/sync').set('x-connector-key', key).send({ accountId, printers });
  const printerDocs = (farm: Farm) => model('Printer').countDocuments({ tenantId: oid(farm.tenantId) });

  it('edits a printer: name, model, location, AMS, in or out of service', async () => {
    const farm = await t.newFarm('PrinterEdit');
    const other = await t.newFarm('PrinterEditOther');
    const id = (await farm.post('/printers', { name: 'Ender', brand: 'Creality' }).expect(201)).body.id;
    await farm.patch(`/printers/${id}`, { name: '  Ender 2  ', model: 'V3', location: 'Pune', hasAMS: true, active: false }).expect(200);
    expect((await overview(farm)).printers[0]).toMatchObject({ name: 'Ender 2', model: 'V3', location: 'Pune', hasAMS: true, active: false, brand: 'Creality' });
    await farm.patch(`/printers/${id}`, { active: true }).expect(200);
    expect((await overview(farm)).printers[0]).toMatchObject({ name: 'Ender 2', model: 'V3', active: true });
    await farm.patch(`/printers/${id}`, { model: '', location: '' }).expect(200);
    expect((await overview(farm)).printers[0]).toMatchObject({ model: '', location: '' });

    for (const bad of [{ name: '' }, { name: '   ' }, { name: null }, { active: null }, { hasAMS: 'yes' }, { name: 'x'.repeat(61) }]) {
      await farm.patch(`/printers/${id}`, bad).expect(400);
    }
    // fields outside the form are ignored
    await farm.patch(`/printers/${id}`, { serial: 'hack', removedAt: new Date(), accountId: null, tenantId: other.tenantId }).expect(200);
    expect((await overview(farm)).printers).toHaveLength(1);

    await other.patch(`/printers/${id}`, { name: 'Mine' }).expect(404);
    await other.del(`/printers/${id}`).expect(404);
    await farm.patch('/printers/nonsense', { name: 'x' }).expect(404);
    for (const role of ['operator', 'packer', 'accountant'] as const) {
      const who = await farm.member(role);
      await who.patch(`/printers/${id}`, { name: 'No' }).expect(403);
      await who.del(`/printers/${id}`).expect(403);
      await who.post(`/printers/${id}/restore`).expect(403);
    }
    const manager = await farm.member('manager');
    await manager.patch(`/printers/${id}`, { name: 'By manager' }).expect(200);
    await manager.del(`/printers/${id}`).expect(200);
    await other.post(`/printers/${id}/restore`).expect(404);
    await manager.post(`/printers/${id}/restore`).expect(201);

    await (await t.superAdmin()).patch(`/admin/tenants/${farm.tenantId}`, { modules: ['crm'] }).expect(200);
    await farm.patch(`/printers/${id}`, { name: 'Off' }).expect(403);
    await farm.del(`/printers/${id}`).expect(403);
    await farm.post(`/printers/${id}/restore`).expect(403);
  });

  it('delete hides a printer everywhere, keeps job history and the plan, and can be restored', async () => {
    const farm = await t.newFarm('PrinterDelete');
    const { client, ring } = await seed(farm);
    await farm.put('/plan/profiles', { itemId: ring.id, piecesPerPlate: 12, minutesPerPlate: 60, gramsPerPiece: 20 }).expect(200);
    const id = (await farm.post('/printers', { name: 'P1S-old', brand: 'Bambu Lab', model: 'P1S' }).expect(201)).body.id;
    await mkOrder(farm, client.id, [{ itemId: ring.id, qty: 24 }]);
    const draft = (await farm.post('/plan/generate', {}).expect(201)).body;
    await farm.post(`/plan/weeks/${draft.id}/publish`).expect(201);
    const printing = t.app.get(PrintingService, { strict: false });
    await farm.post(`/printers/${id}/state`, { state: 'printing', jobName: 'ring' }).expect(201);
    await printing.tick(new Date(Date.now() - 3_600_000), farm.tenantId);
    await farm.post(`/printers/${id}/state`, { state: 'harvest' }).expect(201);
    await printing.tick(new Date(Date.now() - 60_000), farm.tenantId);
    expect((await farm.get('/dashboard').expect(200)).body.printers).toHaveLength(1);

    await farm.del(`/printers/${id}`).expect(200);
    const view = await overview(farm);
    expect(view.printers).toEqual([]);
    expect(view.removed).toEqual([expect.objectContaining({ id, name: 'P1S-old', model: 'P1S' })]);
    await farm.del(`/printers/${id}`).expect(404);
    await farm.patch(`/printers/${id}`, { active: true }).expect(404);
    await farm.post(`/printers/${id}/state`, { state: 'idle' }).expect(404);

    // history, plan, harvest board, reports, calendar and Home all still work
    const jobs = (await farm.get('/printing/jobs').expect(200)).body;
    expect(jobs[0]).toMatchObject({ printerId: id, printer: 'P1S-old' });
    await farm.get('/printing/harvest').expect(200);
    await farm.get('/printing/review').expect(200);
    const plan = (await farm.get('/plan').expect(200)).body;
    expect(plan.printers).toEqual([]);
    expect(plan.orphanRows.length).toBeGreaterThan(0);
    expect((await farm.get('/dashboard').expect(200)).body.printers).toEqual([]);
    await farm.get('/calendar').expect(200);
    const report = await farm.get('/reports/production');
    expect(report.status).toBeLessThan(500);
    await farm.post('/plan/generate', {}).expect(201);

    await farm.post(`/printers/${id}/restore`).expect(201);
    const back = await overview(farm);
    expect(back.removed).toEqual([]);
    expect(back.printers).toEqual([expect.objectContaining({ id, name: 'P1S-old', active: true })]);
    await farm.post(`/printers/${id}/restore`).expect(404);
  });

  it('a deleted or renamed printer stays that way through connector syncs (same API contract)', async () => {
    const farm = await t.newFarm('SyncDelete');
    const acc = (await farm.post('/printer-accounts', { label: 'Voron', connection: 'moonraker', identifier: 'http://192.168.1.40:7125' }).expect(201)).body.id;
    const key = await connectorKey(farm);
    const seen = [{ serial: '192.168.1.40:7125', name: 'Voron', state: 'printing', percent: 10 }];
    expect((await sync(key, acc, seen).expect(201)).body).toEqual({ ok: true, printers: 1, added: 1 });
    const id = (await overview(farm)).printers[0].id;

    // out of service survives a sync
    await farm.patch(`/printers/${id}`, { name: 'My Voron', active: false }).expect(200);
    await sync(key, acc, seen).expect(201);
    expect((await overview(farm)).printers).toEqual([expect.objectContaining({ id, name: 'My Voron', active: false })]);

    await farm.del(`/printers/${id}`).expect(200);
    for (const state of ['printing', 'idle', 'offline']) {
      expect((await sync(key, acc, [{ ...seen[0], state, model: 'V2.4' }]).expect(201)).body).toEqual({ ok: true, printers: 1, added: 0 });
    }
    let view = await overview(farm);
    expect(view.printers).toEqual([]);
    expect(view.removed).toHaveLength(1);
    expect(view.accounts[0].printers).toBe(0);
    expect(await printerDocs(farm)).toBe(1);
    // the connector still reads the account
    const listed = (await t.http().get('/api/connector/accounts').set('x-connector-key', key).expect(200)).body;
    expect(listed).toEqual([{ id: acc, label: 'Voron', connection: 'moonraker', identifier: 'http://192.168.1.40:7125' }]);
    await farm.post('/printers', { name: 'Again', accountId: acc, serial: '192.168.1.40:7125' }).expect(400);

    await farm.post(`/printers/${id}/restore`).expect(201);
    await sync(key, acc, seen).expect(201);
    view = await overview(farm);
    expect(view.printers).toEqual([expect.objectContaining({ id, name: 'My Voron', active: true, state: 'printing' })]);
    expect(await printerDocs(farm)).toBe(1);
  });

  it('a deleted Bambu printer is not re-created by the Bambu sync or its live feed', async () => {
    const farm = await t.newFarm('BambuDelete');
    const account = await model('PrinterAccount').create({
      tenantId: oid(farm.tenantId), label: 'Bambu', connection: 'bambu_cloud', identifier: 'owner@example.com',
      linked: true, status: 'connected', tokenEnc: encrypt('test-token'),
    });
    const bambu = t.app.get(BambuService, { strict: false }) as any;
    // Bambu's own HTTP and MQTT are never contacted: only the two outbound calls are replaced
    const call = vi.spyOn(bambu, 'call').mockImplementation(async () => ({
      status: 200,
      data: { devices: [
        { dev_id: 'SER-1', name: 'X1C one', dev_product_name: 'X1 Carbon', online: true },
        { dev_id: 'SER-2', name: 'P1S two', dev_product_name: 'P1S', online: false },
      ] },
    }));
    const connect = vi.spyOn(bambu, 'connect').mockResolvedValue(undefined);
    try {
      await farm.post(`/printer-accounts/${account.id}/sync`).expect(201);
      let view = await overview(farm);
      expect(view.printers.map((p: Json) => p.name).sort()).toEqual(['P1S two', 'X1C one']);
      const gone = view.printers.find((p: Json) => p.name === 'P1S two').id;
      await farm.del(`/printers/${gone}`).expect(200);

      await farm.post(`/printer-accounts/${account.id}/sync`).expect(201);
      expect(await bambu.safeSync(account)).toBe(2); // the 10-minute refresh uses this path
      view = await overview(farm);
      expect(view.printers.map((p: Json) => p.name)).toEqual(['X1C one']);
      expect(view.removed.map((p: Json) => p.id)).toEqual([gone]);
      expect(await printerDocs(farm)).toBe(2);
      expect(await model('Printer').findById(gone).lean()).toMatchObject({ active: false, accountRemoved: false });

      // the email of a signed-in account cannot be changed; name and location can
      const refused = await farm.patch(`/printer-accounts/${account.id}`, { identifier: 'someone@else.com' }).expect(400);
      expect(refused.body.message).toMatch(/signed in to Bambu/);
      await farm.patch(`/printer-accounts/${account.id}`, { label: 'Pune Bambu', location: 'Pune', identifier: 'owner@example.com' }).expect(200);
      expect((await overview(farm)).accounts[0]).toMatchObject({ label: 'Pune Bambu', location: 'Pune', identifier: 'owner@example.com', status: 'connected' });
    } finally {
      call.mockRestore();
      connect.mockRestore();
    }
  });

  it('derives the same serial from an address as the real connector does', async () => {
    const path = pathToFileURL(join(import.meta.dirname, '..', '..', 'connector', 'src', 'config.js')).href;
    const { printerUrl } = await import(/* @vite-ignore */ path);
    for (const address of ['192.168.1.40', 'http://192.168.1.40:7125/', 'HTTP://Voron.LOCAL:80/api', 'https://printer.example:443', ' 10.0.0.5:5000 ']) {
      expect(addressSerial(address)).toBe(new URL(printerUrl(address)).host.slice(0, 80));
    }
    expect(addressSerial('')).toBe('');
    expect(addressSerial('http://')).toBe('');
  });

  it('editing a connector address keeps the same printer, and a connector on the old address adds nothing', async () => {
    const farm = await t.newFarm('AccountAddress');
    const acc = (await farm.post('/printer-accounts', { label: 'MK4', connection: 'prusalink', identifier: '192.168.1.51' }).expect(201)).body.id;
    const key = await connectorKey(farm);
    const at = (serial: string) => [{ serial, name: 'MK4', state: 'idle' }];
    await sync(key, acc, at('192.168.1.51')).expect(201);
    const id = (await overview(farm)).printers[0].id;
    await farm.patch(`/printers/${id}`, { name: 'Prusa by the door' }).expect(200);

    await farm.patch(`/printer-accounts/${acc}`, { label: 'MK4 moved', identifier: ' http://192.168.1.99 ', location: 'Nagpur' }).expect(200);
    let view = await overview(farm);
    expect(view.accounts[0]).toMatchObject({ label: 'MK4 moved', identifier: 'http://192.168.1.99', location: 'Nagpur', status: 'waiting' });

    // the connector has not re-read the account list yet
    expect((await sync(key, acc, at('192.168.1.51')).expect(201)).body).toEqual({ ok: true, printers: 1, added: 0 });
    expect(await printerDocs(farm)).toBe(1);
    expect((await overview(farm)).accounts[0].status).toBe('waiting');

    expect((await sync(key, acc, at('192.168.1.99')).expect(201)).body.added).toBe(0);
    view = await overview(farm);
    expect(view.printers).toEqual([expect.objectContaining({ id, name: 'Prusa by the door', serial: '192.168.1.99' })]);
    expect(view.accounts[0].status).toBe('connected');

    // a deleted printer stays deleted when its address changes, back and forth
    await farm.del(`/printers/${id}`).expect(200);
    await farm.patch(`/printer-accounts/${acc}`, { identifier: '192.168.1.51' }).expect(200);
    expect((await sync(key, acc, at('192.168.1.51')).expect(201)).body.added).toBe(0);
    await sync(key, acc, at('192.168.1.99')).expect(201);
    expect((await overview(farm)).printers).toEqual([]);
    expect(await printerDocs(farm)).toBe(1);

    for (const bad of [{ identifier: '' }, { identifier: 'http://' }, { identifier: null }, { label: ' x ' }, { label: null }]) {
      await farm.patch(`/printer-accounts/${acc}`, bad).expect(400);
    }
    // the connection type is not editable
    await farm.patch(`/printer-accounts/${acc}`, { connection: 'manual' }).expect(200);
    expect((await overview(farm)).accounts[0]).toMatchObject({ connection: 'prusalink', identifier: '192.168.1.51' });
  });

  it('removing an account keeps job history names; its printers cannot be restored; roles and tenants', async () => {
    const farm = await t.newFarm('AccountRemove');
    const other = await t.newFarm('AccountRemoveOther');
    const acc = (await farm.post('/printer-accounts', { label: 'Shelf', connection: 'manual' }).expect(201)).body.id;
    const id = (await farm.post('/printers', { name: 'Old Ender', accountId: acc }).expect(201)).body.id;
    const printing = t.app.get(PrintingService, { strict: false });
    await farm.post(`/printers/${id}/state`, { state: 'printing', jobName: 'thing' }).expect(201);
    await printing.tick(new Date(Date.now() - 3_600_000), farm.tenantId);
    await farm.post(`/printers/${id}/state`, { state: 'harvest' }).expect(201);
    await printing.tick(new Date(Date.now() - 60_000), farm.tenantId);

    await other.patch(`/printer-accounts/${acc}`, { label: 'Mine now' }).expect(404);
    await other.del(`/printer-accounts/${acc}`).expect(404);
    for (const role of ['operator', 'packer', 'accountant'] as const) {
      const who = await farm.member(role);
      await who.patch(`/printer-accounts/${acc}`, { label: 'No' }).expect(403);
      await who.del(`/printer-accounts/${acc}`).expect(403);
    }

    // owner and manager, as before
    await (await farm.member('manager')).del(`/printer-accounts/${acc}`).expect(200);
    const view = await overview(farm);
    expect(view).toMatchObject({ accounts: [], printers: [], removed: [] });
    await farm.post(`/printers/${id}/restore`).expect(404);
    await farm.patch(`/printers/${id}`, { name: 'x' }).expect(404);
    expect((await farm.get('/printing/jobs').expect(200)).body[0].printer).toBe('Old Ender');
    expect((await farm.get('/dashboard').expect(200)).body.printers).toEqual([]);
  });
});
