import { getModelToken } from '@nestjs/mongoose';
import ExcelJS from 'exceljs';
import JSZip from 'jszip';
import type { Model } from 'mongoose';
import { bootApp } from './helpers.js';

type Harness = Awaited<ReturnType<typeof bootApp>>;
type Farm = Awaited<ReturnType<Harness['newFarm']>>;
type Caller = Pick<Farm, 'get' | 'post' | 'put' | 'patch' | 'del' | 'token'>;
interface Rec { rows: number[]; status: string; title: string; detail: string; errors: { row: number; message: string }[]; warnings: string[] }

const DAY = 864e5;
const plus = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);
const dmy = (day: string) => day.split('-').reverse().join('-');

describe('Excel and CSV import', () => {
  let t: Harness;
  let today: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const model = (name: string) => t.app.get<Model<any>>(getModelToken(name), { strict: false });

  beforeAll(async () => {
    t = await bootApp();
    today = (await (await t.newFarm('Probe')).get('/orders/meta').expect(200)).body.today;
  }, 120_000);
  afterAll(async () => { await t.close(); });

  /* ---------- helpers ---------- */

  async function xlsx(rows: unknown[][], sheetName = 'Sheet1', tweak?: (ws: ExcelJS.Worksheet, book: ExcelJS.Workbook) => void) {
    const book = new ExcelJS.Workbook();
    const ws = book.addWorksheet(sheetName);
    for (const r of rows) ws.addRow(r);
    tweak?.(ws, book);
    return Buffer.from(await book.xlsx.writeBuffer());
  }
  const send = (who: Caller, path: string, file: Buffer | string, name = 'data.xlsx', fields: Record<string, string> = {}) => {
    const req = t.http().post(`/api/import/${path}`).set('Authorization', `Bearer ${who.token}`);
    for (const [k, v] of Object.entries(fields)) req.field(k, v);
    return req.attach('file', Buffer.isBuffer(file) ? file : Buffer.from(file, 'utf8'), name);
  };
  const preview = async (who: Caller, kind: string, file: Buffer | string, name?: string) =>
    (await send(who, `${kind}/preview`, file, name).expect(201)).body;
  const commit = async (who: Caller, kind: string, file: Buffer | string, name?: string, fields?: Record<string, string>) =>
    (await send(who, `${kind}/commit`, file, name, fields).expect(201)).body;
  const counts = async (farm: Farm) => {
    const tenantId = farm.tenantId;
    const [clients, contacts, items, orders, lines] = await Promise.all(
      ['Client', 'Contact', 'Item', 'Order', 'OrderLine'].map((m) => model(m).countDocuments({ tenantId })),
    );
    return { clients, contacts, items, orders, lines };
  };
  const binary = (res: NodeJS.ReadableStream, done: (e: Error | null, b: Buffer) => void) => {
    const chunks: Buffer[] = [];
    res.on('data', (c: Buffer) => chunks.push(c));
    res.on('end', () => done(null, Buffer.concat(chunks)));
  };

  /* ---------- templates ---------- */

  it('describes the imports and hands out a template for each', async () => {
    const farm = await t.newFarm('Templates');
    const index = (await farm.get('/import').expect(200)).body;
    expect(index).toMatchObject({ maxRows: 2000, maxBytes: 2 * 1024 * 1024 });
    expect(index.kinds.map((k: { key: string; available: boolean }) => [k.key, k.available])).toEqual([['clients', true], ['items', true], ['orders', true]]);

    for (const kind of ['clients', 'items', 'orders']) {
      const res = await farm.get(`/import/${kind}/template`).buffer(true).parse(binary as never).expect(200);
      expect(res.headers['content-disposition']).toBe(`attachment; filename="layerone-${kind}-template.xlsx"`);
      const book = new ExcelJS.Workbook();
      await book.xlsx.load(res.body as never);
      expect(book.worksheets).toHaveLength(2);
      expect(book.worksheets[1].name).toBe('Notes');
      const header = (book.worksheets[0].getRow(1).values as string[]).slice(1);
      expect(header).toEqual(index.kinds.find((k: { key: string }) => k.key === kind).columns.map((c: { label: string }) => c.label));
      expect(book.worksheets[1].getColumn(1).values).toEqual(expect.arrayContaining(header));
      // the template as downloaded imports nothing: its example row is recognised
      await send(farm, `${kind}/preview`, res.body as Buffer).expect(201).expect((r) => expect(r.body).toMatchObject({ exampleSkipped: 1, totals: { rows: 0 }, records: [] }));

      const csv = await farm.get(`/import/${kind}/template?format=csv`).expect(200);
      expect(csv.headers['content-type']).toContain('text/csv');
      expect(csv.text.split('\r\n')[0]).toBe(`﻿${header.join(',')}`);
      expect((await preview(farm, kind, csv.text, 't.csv')).exampleSkipped).toBe(1);
    }
    await farm.get('/import/bills/template').expect(404);
    await farm.get('/import/clients/template?format=pdf').expect(400);
  });

  /* ---------- clients ---------- */

  it('clients: preview writes nothing, commit makes them like typed ones, and a repeat adds nothing', async () => {
    const farm = await t.newFarm('Clients');
    await farm.post('/clients', { name: 'Orbit Toys', tags: ['bulk buyer'], gstin: '27AAAAA0000A1Z5' }).expect(201);
    // columns in a different order from the template, with one the app does not know
    const file = await xlsx([
      ['Payment terms', 'NAME', 'Order type', 'Tags', 'Credit limit', 'Contact name', 'Contact phone', 'GSTIN', 'Shipping addresses'],
      [30, 'Nova Gifts', 'Bulk', 'referral; retail', 5000, 'Asha', 9876543210, '27abcde1234f1z5', 'Plot 4 | Shop 2'],
      ['', 'orbit toys', '', 'referral', '', 'Vik', '', '', ''],
      [999, 'Bad Terms', '', '', '', '', '', '', ''],
      ['', 'X', '', '', '', '', '', '', ''],
      ['', 'Nova Gifts', '', '', '', '', '', '', ''],
      ['', 'No Name Contact', 'medium', '', '', '', '12345', '', ''],
      [],
      ['', '', '', 'orphan', '', '', '', '', ''],
    ], 'Clients');

    const before = await counts(farm);
    const p = await preview(farm, 'clients', file);
    expect(await counts(farm)).toEqual(before);
    expect(p.totals).toEqual({ rows: 7, records: 7, new: 1, duplicate: 1, error: 5 });
    expect(p.ignoredColumns).toEqual(['Credit limit']);
    expect(p.canUpdate).toBe(true);
    const recs = p.records as Rec[];
    expect(recs.map((r) => [r.rows[0], r.status])).toEqual([[2, 'new'], [3, 'duplicate'], [4, 'error'], [5, 'error'], [6, 'error'], [7, 'error'], [9, 'error']]);
    expect(recs[2].errors[0].message).toMatch(/Payment terms \(days\) must not be greater than 365/);
    expect(recs[3].errors[0].message).toMatch(/Name must be longer than or equal to 2/);
    expect(recs[4].errors[0].message).toBe('The same name is already on row 2');
    expect(recs[5].errors.map((e) => e.message).join()).toMatch(/Order type must be small or bulk.*Contact name is empty/);
    expect(recs[6].errors[0].message).toBe('Name is empty');

    const done = await commit(farm, 'clients', file);
    expect(done).toMatchObject({ created: 1, updated: 0, skipped: 1, failed: 5 });
    const list = (await farm.get('/clients').expect(200)).body as Record<string, unknown>[];
    expect(list.find((c) => c.name === 'Nova Gifts')).toMatchObject({
      defaultOrderType: 'bulk', paymentTermsDays: 30, tags: ['referral', 'retail'], gstin: '27ABCDE1234F1Z5',
      shippingAddresses: ['Plot 4', 'Shop 2'], contactCount: 1, active: true,
    });
    const contact = await model('Contact').findOne({ tenantId: farm.tenantId, name: 'Asha' }).lean();
    expect(contact).toMatchObject({ phone: '9876543210', whatsappOptIn: false });

    // sending the same file again is harmless
    expect(await commit(farm, 'clients', file)).toMatchObject({ created: 0, updated: 0, skipped: 2, failed: 5 });
    expect(await counts(farm)).toEqual({ ...before, clients: 2, contacts: 1 });

    // update: filled cells are applied, lists are added to, blank cells change nothing
    const up = await commit(farm, 'clients', file, 'data.xlsx', { duplicates: 'update' });
    expect(up).toMatchObject({ created: 0, updated: 1, skipped: 1, failed: 5 });
    const orbit = ((await farm.get('/clients').expect(200)).body as Record<string, unknown>[]).find((c) => c.name === 'Orbit Toys');
    expect(orbit).toMatchObject({ tags: ['bulk buyer', 'referral'], gstin: '27AAAAA0000A1Z5', paymentTermsDays: 15, contactCount: 1 });
    expect(await commit(farm, 'clients', file, 'data.xlsx', { duplicates: 'update' })).toMatchObject({ updated: 0, skipped: 2 });
    expect((await counts(farm)).contacts).toBe(2);

    // the audit log has one line per import, not one per record, and none for previews
    const log = (await farm.get('/audit?area=import').expect(200)).body;
    expect(log.total).toBe(4);
    expect(log.entries.at(-1).summary).toMatch(/imported clients from a file: 1 added, 0 updated, 1 skipped, 5 failed$/);
    expect(JSON.stringify(log.entries)).not.toMatch(/Nova Gifts|9876543210/);
    await send(farm, 'clients/commit', file, 'data.xlsx', { duplicates: 'replace' }).expect(400);
  });

  /* ---------- items ---------- */

  it('items: variants, aliases, a client-only item, and merge on update', async () => {
    const farm = await t.newFarm('Items');
    await farm.post('/clients', { name: 'Orbit Toys' }).expect(201);
    await farm.post('/items', { name: 'Desk Dragon', variants: ['Black'] }).expect(201);
    const csv = [
      'Item name,Colours,Aliases,Only for client,HSN',
      'desk dragon,"White, black",Dragon blk,,9503',
      'Orbit Logo,,,Orbit Toys,',
      'Mystery,,,Nobody Ltd,',
      'Formula,=1+1,,,',
      'Long HSN,,,,1234567890123',
    ].join('\r\n');
    const p = await preview(farm, 'items', csv, 'items.csv');
    expect((p.records as Rec[]).map((r) => r.status)).toEqual(['duplicate', 'new', 'error', 'error', 'error']);
    expect(p.records[2].errors[0].message).toMatch(/No client is called "Nobody Ltd"/);
    expect(p.records[3].errors[0].message).toMatch(/Variants starts with "="/);
    expect(p.records[4].errors[0].message).toMatch(/HSN must be shorter than or equal to 12/);

    expect(await commit(farm, 'items', csv, 'items.csv', { duplicates: 'update' })).toMatchObject({ created: 1, updated: 1, failed: 3 });
    const items = (await farm.get('/items').expect(200)).body as Record<string, unknown>[];
    expect(items).toHaveLength(2);
    expect(items.find((i) => i.name === 'Desk Dragon')).toMatchObject({ variants: ['Black', 'White'], aliases: ['Dragon blk'], hsn: '9503' });
    expect(items.find((i) => i.name === 'Orbit Logo')).toMatchObject({ clientName: 'Orbit Toys', variants: [] });
    expect(await commit(farm, 'items', csv, 'items.csv', { duplicates: 'update' })).toMatchObject({ created: 0, updated: 0, skipped: 2 });
  });

  /* ---------- open orders ---------- */

  it('open orders: grouped by client and reference, with the rules of a typed order, never twice', async () => {
    const farm = await t.newFarm('Orders');
    const orbit = (await farm.post('/clients', { name: 'Orbit Toys', defaultOrderType: 'bulk' }).expect(201)).body;
    await farm.post('/clients', { name: 'Nova' + ' Gifts' }).expect(201);
    const archived = (await farm.post('/clients', { name: 'Old Shop' }).expect(201)).body;
    await farm.patch(`/clients/${archived.id}`, { active: false }).expect(200);
    const dragon = (await farm.post('/items', { name: 'Desk Dragon', variants: ['Black', 'White'], aliases: ['Dragon blk'] }).expect(201)).body;
    const ring = (await farm.post('/items', { name: 'Ring Stand' }).expect(201)).body;
    await farm.post('/items', { name: 'Orbit Logo', clientId: orbit.id }).expect(201);
    await farm.patch('/settings/business', { dueDateDefaultDays: 10 }).expect(200);
    await farm.post('/orders', { clientId: orbit.id, ref: 'PO-OLD', lines: [{ itemId: ring.id, qty: 1 }] }).expect(201);

    const file = await xlsx([
      ['Client', 'Reference', 'Item', 'Variant', 'Quantity', 'Pack units', 'Order date', 'Due date', 'Order type', 'Item note'],
      ['Orbit Toys', 'PO-2311', 'dragon blk', 'black', 20, 2, '', '', '', 'Matte'],
      ['orbit toys', 'po-2311', 'Ring Stand', '', 5, '', '', '', '', ''],
      ['Nova Gifts', 'N-1', 'Ring Stand', '', 7, '', dmy(plus(today, -3)), new Date(`${plus(today, 12)}T00:00:00Z`), 'small', ''],
      ['Orbit Toys', 'po-old', 'Ring Stand', '', 9, '', '', '', '', ''],
      ['Nova Gifts', 'N-BAD-VARIANT', 'Desk Dragon', 'Pink', 3, '', '', '', '', ''],
      ['Nova Gifts', 'N-BAD-VARIANT', 'Ring Stand', '', 3, '', '', '', '', ''],
      ['Nova Gifts', 'N-OTHER', 'Orbit Logo', '', 3, '', '', '', '', ''],
      ['Nova Gifts', 'N-DUE', 'Ring Stand', '', 3, '', dmy(today), dmy(plus(today, -1)), '', ''],
      ['Old Shop', 'O-1', 'Ring Stand', '', 3, '', '', '', '', ''],
      ['Ghost', 'G-1', 'Nothing', '', 0, '', '', '', '', ''],
      ['Nova Gifts', '', 'Ring Stand', '', 3, '', '', '', '', ''],
      ['Nova Gifts', 'N-QTY', 'Ring Stand', '', 0, '', '', '', '', ''],
      ['Nova Gifts', 'N-MIX', 'Ring Stand', '', 2, '', '', dmy(plus(today, 5)), '', ''],
      ['Nova Gifts', 'N-MIX', 'Ring Stand', '', 2, '', '', dmy(plus(today, 6)), '', ''],
    ], 'Open orders');

    const before = await counts(farm);
    const p = await preview(farm, 'orders', file);
    expect(await counts(farm)).toEqual(before);
    expect(p.canUpdate).toBe(false);
    const rec = (ref: string) => (p.records as Rec[]).find((r) => r.title.toLowerCase().endsWith(ref.toLowerCase()))!;
    expect(rec('PO-2311')).toMatchObject({ status: 'new', rows: [2, 3] });
    expect(rec('PO-2311').detail).toBe(`Desk Dragon (black) × 20, Ring Stand × 5 · due ${plus(today, 10)}`);
    expect(rec('N-1')).toMatchObject({ status: 'new' });
    expect(rec('po-old')).toMatchObject({ status: 'duplicate' });
    expect(rec('N-BAD-VARIANT').errors).toEqual([{ row: 6, message: 'Desk Dragon has no variant "Pink". Pick one of: Black, White' }]);
    expect(rec('N-OTHER').errors[0].message).toBe('Orbit Logo is made for another client');
    expect(rec('N-DUE').errors[0].message).toBe('Due date cannot be before the order date');
    expect(rec('O-1').errors[0].message).toMatch(/Old Shop is archived/);
    expect(rec('G-1').errors.map((e) => e.message).join()).toMatch(/No catalog item is called "Nothing".*No client is called "Ghost"/);
    expect(rec('row 12').errors[0].message).toBe('Reference is empty');
    expect(rec('N-QTY').errors[0]).toEqual({ row: 13, message: 'Quantity must not be less than 1' });
    expect(rec('N-MIX').errors[0]).toEqual({ row: 15, message: 'Due date differs from row 14 of the same order' });
    expect(p.totals).toMatchObject({ new: 2, duplicate: 1, error: 8 });

    const done = await commit(farm, 'orders', file, 'o.xlsx', { duplicates: 'update' });
    expect(done).toMatchObject({ created: 2, updated: 0, skipped: 1, failed: 8 });
    const orders = (await farm.get('/orders').expect(200)).body.orders as Record<string, unknown>[];
    const made = orders.find((o) => o.reference === 'PO-2311')!;
    expect(made).toMatchObject({ status: 'open', source: 'manual', type: 'bulk', orderDate: today, dueDate: plus(today, 10), ordered: 45, lineCount: 2 });
    expect(orders.find((o) => o.reference === 'N-1')).toMatchObject({ type: 'small', orderDate: plus(today, -3), dueDate: plus(today, 12), ordered: 7 });
    const detail = (await farm.get(`/orders/${made.id as string}`).expect(200)).body;
    expect(detail.lines[0]).toMatchObject({ itemId: dragon.id, variant: 'Black', qty: 20, packOf: 2, ordered: 40, note: 'Matte' });
    expect(await model('Order').countDocuments({ tenantId: farm.tenantId, createdBy: farm.userId, updatedBy: farm.userId })).toBe(3);

    const after = await counts(farm);
    expect(await commit(farm, 'orders', file, 'o.xlsx')).toMatchObject({ created: 0, skipped: 3, failed: 8 });
    expect(await counts(farm)).toEqual(after);

    // a cancelled order still counts: it is not brought back by an import
    await farm.post(`/orders/${made.id as string}/cancel`, { reason: 'test' }).expect(201);
    expect(await commit(farm, 'orders', file)).toMatchObject({ created: 0, skipped: 3 });
  });

  it('two commits at once cannot make the same order twice', async () => {
    const farm = await t.newFarm('Twice');
    await farm.post('/clients', { name: 'Orbit Toys' }).expect(201);
    await farm.post('/items', { name: 'Ring Stand' }).expect(201);
    const csv = ['Client,Reference,Item,Quantity', ...Array.from({ length: 15 }, (_, i) => `Orbit Toys,R-${i},Ring Stand,1`)].join('\n');
    const [a, b] = await Promise.all([send(farm, 'orders/commit', csv, 'o.csv'), send(farm, 'orders/commit', csv, 'o.csv')]);
    expect([a.status, b.status].sort()).toEqual([201, 409]);
    expect((await counts(farm)).orders).toBe(15);
    expect(await commit(farm, 'orders', csv, 'o.csv')).toMatchObject({ created: 0, skipped: 15 });
  });

  /* ---------- hostile files ---------- */

  it('reads saved formula values only, and refuses unreadable, oversized and bomb files', async () => {
    const farm = await t.newFarm('Hostile');
    const formulas = await xlsx([['Name', 'HSN']], 'Items', (ws) => {
      ws.addRow([{ formula: 'CONCATENATE("Pen"," Cup")', result: 'Pen Cup' }, '1']);
      ws.addRow([{ formula: 'HYPERLINK("http://evil.example","x")' }, '1']);
    });
    const p = await preview(farm, 'items', formulas);
    expect((p.records as Rec[]).map((r) => [r.title, r.status])).toEqual([['Pen Cup', 'new'], ['Row 3', 'error']]);
    expect(p.records[1].errors[0].message).toMatch(/formula with no saved value/);

    // merged ranges, validations and named ranges over millions of cells are dropped, not expanded
    const book = await JSZip.loadAsync(await xlsx([['Name'], ['Safe Item']], 'Items'));
    const sheet = await book.file('xl/worksheets/sheet1.xml')!.async('string');
    book.file('xl/worksheets/sheet1.xml', sheet.replace('</sheetData>',
      '</sheetData><mergeCells count="1"><mergeCell ref="B1:XFD1048576"/></mergeCells><dataValidations count="1"><dataValidation type="list" sqref="A1:XFD1048576"><formula1>"a"</formula1></dataValidation></dataValidations>'));
    const wb = await book.file('xl/workbook.xml')!.async('string');
    book.file('xl/workbook.xml', wb.replace('</sheets>', '</sheets><definedNames><definedName name="big">Items!$A$1:$XFD$1048576</definedName></definedNames>'));
    const started = Date.now();
    expect((await preview(farm, 'items', await book.generateAsync({ type: 'nodebuffer' }))).totals).toMatchObject({ rows: 1, new: 1 });
    expect(Date.now() - started).toBeLessThan(5000);

    const refuse = async (file: Buffer | string, message: RegExp, name = 'x.xlsx', status = 400) => {
      for (const step of ['preview', 'commit']) {
        const res = await send(farm, `items/${step}`, file, name);
        expect(res.status).toBe(status);
        expect(String(res.body.message)).toMatch(message);
      }
    };
    // a zip bomb: 30 MB of spaces in a few kilobytes
    const bomb = new JSZip();
    bomb.file('xl/workbook.xml', '<workbook/>');
    bomb.file('xl/sharedStrings.xml', ' '.repeat(30 * 1024 * 1024));
    const packed = await bomb.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
    expect(packed.length).toBeLessThan(200_000);
    await refuse(packed, /unpacks to more data/);
    // the same, lying about its unpacked size in the zip's table of contents
    const liar = Buffer.from(packed);
    for (let i = 0; i < liar.length - 4; i++) if (liar.readUInt32LE(i) === 0x02014b50) liar.writeUInt32LE(100, i + 24);
    await refuse(liar, /unpacks to more data/);

    const many = new JSZip();
    many.file('xl/workbook.xml', '<workbook/>');
    for (let i = 0; i < 250; i++) many.file(`junk/${i}.txt`, 'x');
    await refuse(await many.generateAsync({ type: 'nodebuffer' }), /too many parts/);
    await refuse(await xlsx([['Name'], ['a']], 'S1', (_ws, b) => { for (let i = 2; i <= 12; i++) b.addWorksheet(`S${i}`); }), /at most 10 sheets/);
    await refuse(await xlsx([['Name'], ...Array.from({ length: 2001 }, (_, i) => [`Item ${i}`])]), /at most 2000 rows/);
    await refuse(await xlsx([['Name'], ['a']], 'Items', (ws) => { ws.getCell(2, 80).value = 'far'; }), /at most 60 columns/);
    await refuse(['Name', ...Array.from({ length: 2001 }, (_, i) => `Item ${i}`)].join('\n'), /at most 2000 rows/, 'big.csv');
    await refuse(Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0, 0, 0, 0]), /old \.xls/, 'old.xls');
    await refuse(Buffer.from('PK\u0003\u0004 not really a zip'), /could not be read/);
    await refuse('just some text', /Excel \(\.xlsx\) or CSV/, 'notes.txt');
    await refuse(Buffer.from('﻿Name\n', 'utf16le'), /CSV UTF-8/, 'wide.csv');
    await refuse('Name\n', /no data rows/, 'empty.csv');
    await refuse('Colour\nRed', /missing the column Name/, 'wrong.csv');
    await refuse(Buffer.alloc(2 * 1024 * 1024 + 1, 'a'), /large/i, 'huge.csv', 413);
    await t.http().post('/api/import/items/preview').set('Authorization', `Bearer ${farm.token}`).expect(400);
    expect((await counts(farm)).items).toBe(0);
  });

  it('takes 2000 rows', async () => {
    const farm = await t.newFarm('Bulk');
    const file = await xlsx([['Name', 'HSN'], ...Array.from({ length: 2000 }, (_, i) => [`Bulk item ${i + 1}`, '9503'])], 'Items');
    expect((await preview(farm, 'items', file)).totals).toMatchObject({ rows: 2000, new: 2000 });
  }, 60_000);

  /* ---------- who ---------- */

  it('is for the owner and manager, behind each module, and stays inside the farm', async () => {
    const farm = await t.newFarm('Roles');
    const other = await t.newFarm('Neighbour');
    await farm.post('/clients', { name: 'Orbit Toys' }).expect(201);
    await farm.post('/items', { name: 'Ring Stand' }).expect(201);
    const csv = 'Client,Reference,Item,Quantity\nOrbit Toys,A-1,Ring Stand,2';

    const manager = await farm.member('manager');
    expect(await commit(manager, 'orders', csv, 'o.csv')).toMatchObject({ created: 1 });
    for (const role of ['operator', 'packer', 'accountant'] as const) {
      const who = await farm.member(role);
      await who.get('/import').expect(403);
      await who.get('/import/clients/template').expect(403);
      await send(who, 'clients/preview', 'Name\nSneaky', 'c.csv').expect(403);
      await send(who, 'clients/commit', 'Name\nSneaky', 'c.csv').expect(403);
    }
    await t.http().post('/api/import/clients/commit').attach('file', Buffer.from('Name\nAnon'), 'c.csv').expect(401);
    await send(await t.superAdmin(), 'clients/commit', 'Name\nSneaky', 'c.csv').expect(403);

    // another farm sees none of this farm's records: same names are new there, and its names are unknown
    expect((await preview(other, 'clients', 'Name\nOrbit Toys', 'c.csv')).totals).toMatchObject({ new: 1, duplicate: 0 });
    const theirs = await preview(other, 'orders', csv, 'o.csv');
    expect(theirs.records[0].errors.map((e: { message: string }) => e.message).join()).toMatch(/No catalog item.*No client|No client.*No catalog item/);
    expect(await commit(other, 'orders', csv, 'o.csv')).toMatchObject({ created: 0, failed: 1 });

    await (await t.superAdmin()).patch(`/admin/tenants/${farm.tenantId}`, { modules: ['billing'] }).expect(200);
    await send(farm, 'orders/preview', csv, 'o.csv').expect(403);
    await send(farm, 'orders/commit', csv, 'o.csv').expect(403);
    await farm.get('/import/orders/template').expect(403);
    // CRM is core: always there
    await send(farm, 'clients/preview', 'Name\nStill Fine', 'c.csv').expect(201);
    const index = (await farm.get('/import').expect(200)).body;
    expect(index.kinds.find((k: { key: string }) => k.key === 'orders').available).toBe(false);
  });
});
