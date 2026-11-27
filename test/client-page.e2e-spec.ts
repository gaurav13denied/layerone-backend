import { getModelToken } from '@nestjs/mongoose';
import type { Model } from 'mongoose';
import { Types } from 'mongoose';
import { NotificationsEngine } from '../src/notifications/notifications.engine.js';
import { bootApp } from './helpers.js';

type Harness = Awaited<ReturnType<typeof bootApp>>;
type Farm = Awaited<ReturnType<Harness['newFarm']>>;
type Caller = Pick<Farm, 'get' | 'post' | 'patch' | 'del' | 'put' | 'token'>;
/* eslint-disable @typescript-eslint/no-explicit-any */

const DAY = 864e5;
const plus = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);
const midnight = (day: string) => new Date(`${day}T00:00:00.000Z`);
const ALL = ['crm', 'orders', 'whatsapp', 'online_orders', 'plan', 'printing', 'calendar', 'filament', 'delivery', 'billing', 'reports'];
const PDF = Buffer.from('%PDF-1.4\n1 0 obj << >> endobj\ntrailer << >>\n%%EOF\n');
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);

/** The client page: at a glance, follow-ups, notes, activity timeline, documents and "Follow-up due". */
describe('client page', () => {
  let t: Harness;
  let engine: NotificationsEngine;
  let today: string;
  const model = (name: string) => t.app.get<Model<any>>(getModelToken(name), { strict: false });
  const oid = (id: string) => new Types.ObjectId(id);

  let farm: Farm;
  let other: Farm;
  let manager: Caller;
  let operator: Caller;
  let packer: Caller;
  let accountant: Caller;
  let ids: Record<'owner' | 'manager' | 'operator' | 'packer' | 'accountant', string>;
  let client: any;
  let quiet: any;
  let ring: any;

  const NOTE = 'SECRET-NOTE they always haggle on the second reminder';

  beforeAll(async () => {
    t = await bootApp();
    engine = t.app.get(NotificationsEngine, { strict: false });
    farm = await t.newFarm('Page');
    other = await t.newFarm('Other');
    today = (await farm.get('/orders/meta').expect(200)).body.today;
    manager = await farm.member('manager');
    operator = await farm.member('operator');
    packer = await farm.member('packer');
    accountant = await farm.member('accountant');
    const team = (await farm.get('/crm/team').expect(200)).body as { id: string; role: string }[];
    const idOf = (role: string) => team.find((u) => u.role === role)!.id;
    ids = { owner: idOf('tenant_admin'), manager: idOf('manager'), operator: idOf('operator'), packer: idOf('packer'), accountant: idOf('accountant') };

    await farm.patch('/settings/business', {
      legalName: 'Printhaus 3D LLP', address: '12 Maker Lane\nPune 411001', gstin: '27ABCDE1234F1Z5', state: 'Maharashtra',
      bankDetails: 'HDFC Bank · A/c 50100123456789 · IFSC HDFC0001234', upi: 'printhaus@okhdfc', hsnDefault: '3926',
    }).expect(200);
    client = (await farm.post('/clients', {
      name: 'Orbit Toys', gstin: '27AAACO1234A1Z9', state: 'Maharashtra', billingAddress: '4 MG Road', defaultOrderType: 'small',
    }).expect(201)).body;
    quiet = (await farm.post('/clients', { name: 'Quiet Gifts' }).expect(201)).body;
    await farm.post(`/clients/${client.id}/contacts`, { name: 'Priya Shah', phone: '98765 43210', whatsappOptIn: true, receivesBills: true }).expect(201);
    ring = (await farm.post('/items', { name: 'Ring Stand' }).expect(201)).body;
    await farm.put('/prices', { clientId: client.id, itemId: ring.id, small: 10 }).expect(200);
  }, 180_000);
  afterAll(async () => { await t?.close(); });

  const overview = async (who: Caller, id = client.id) => (await who.get(`/clients/${id}/overview`).expect(200)).body;
  const timeline = async (who: Caller, query = '?limit=100', id = client.id) => (await who.get(`/clients/${id}/timeline${query}`).expect(200)).body;
  const typesOf = (rows: { type: string }[]) => [...new Set(rows.map((r) => r.type))].sort();
  const setModules = async (modules: string[]) => (await t.superAdmin()).patch(`/admin/tenants/${farm.tenantId}`, { modules }).expect(200);
  const upload = (who: Caller, clientId: string, bytes: Buffer, name: string) =>
    t.http().post(`/api/clients/${clientId}/documents`).set('Authorization', `Bearer ${who.token}`).attach('file', bytes, name);
  const followUp = async (who: Caller, body: object, id = client.id) => (await who.post(`/clients/${id}/follow-ups`, body).expect(201)).body;

  it('shows honest empty numbers for a client with nothing yet', async () => {
    expect(await overview(farm, quiet.id)).toMatchObject({
      today,
      can: { edit: true, orders: true, parcels: true, billing: true, messages: true },
      orders: { openOrders: 0, piecesLeftToSend: 0 },
      billing: { owed: 0, overdue: 0, avgDaysToPay: null, billsPaid: 0 },
      followUps: { open: 0, due: 0 },
    });
    expect(await timeline(farm, '', quiet.id)).toMatchObject({ items: [], total: 0, page: 1, limit: 25, hasMore: false });
    for (const path of ['follow-ups', 'notes', 'documents']) expect((await farm.get(`/clients/${quiet.id}/${path}`).expect(200)).body).toEqual([]);
  });

  it('works out the numbers at a glance from real orders, parcels, bills and payments', async () => {
    /** Order -> printed -> one local parcel (delivered when logged, so billed at once). */
    const order = async (qty: number, printed: number, sent: number, extra: object = {}) => {
      const o = (await farm.post('/orders', { clientId: client.id, lines: [{ itemId: ring.id, qty }], ...extra }).expect(201)).body;
      if (printed) await farm.post(`/order-lines/${o.lines[0].id}/harvests`, { good: printed }).expect(201);
      const parcel = sent ? (await farm.post('/parcels', { clientId: client.id, lines: [{ orderLineId: o.lines[0].id, qty: sent }] }).expect(201)).body : null;
      return { o, parcel };
    };
    const a = await order(30, 30, 20, { ref: 'A' }); // part sent: 10 left to send
    await order(10, 4, 0, { ref: 'B', orderDate: plus(today, -6), dueDate: plus(today, 6) }); // 10 left to send
    const c = await order(5, 5, 5, { ref: 'C' }); // closed
    const e = await order(10, 10, 10, { ref: 'E' }); // closed
    const d = await order(100, 0, 0, { ref: 'D' });
    await farm.post(`/orders/${d.o.id}/cancel`, { reason: 'Client changed their mind' }).expect(201);

    const bills = (await farm.get(`/bills?clientId=${client.id}`).expect(200)).body as { id: string; parcelId: string; total: number }[];
    const billOf = (p: any) => bills.find((b) => b.parcelId === p.id)!;
    // ₹10 a piece + 18% GST
    expect([billOf(a.parcel).total, billOf(c.parcel).total, billOf(e.parcel).total]).toEqual([236, 59, 118]);
    // C was billed 10 days ago and E 4 days ago; A 16 days ago, so on 15-day terms it fell due yesterday
    await model('Bill').updateOne({ _id: oid(billOf(c.parcel).id) }, { $set: { date: midnight(plus(today, -10)) } });
    await model('Bill').updateOne({ _id: oid(billOf(e.parcel).id) }, { $set: { date: midnight(plus(today, -4)) } });
    await model('Bill').updateOne({ _id: oid(billOf(a.parcel).id) }, { $set: { date: midnight(plus(today, -16)), dueOn: midnight(plus(today, -1)) } });
    await farm.post('/payments', { clientId: client.id, amount: 177, mode: 'upi', reference: 'UPI-1', allocations: [{ billId: billOf(c.parcel).id }, { billId: billOf(e.parcel).id }] }).expect(201);
    await farm.post('/payments', { clientId: client.id, amount: 100, mode: 'bank', allocations: [{ billId: billOf(a.parcel).id }] }).expect(201);

    const o = await overview(farm);
    expect(o.orders).toEqual({ openOrders: 2, piecesLeftToSend: 20 }); // A and B; cancelled D and the closed ones do not count
    // owed 236 − 100 = 136, all of it past due; days to pay (10 + 4) / 2 = 7
    expect(o.billing).toEqual({ owed: 136, overdue: 136, avgDaysToPay: 7, billsPaid: 2 });

    // billing numbers follow the roles table: manager and accountant view, operator and packer have no access
    for (const who of [manager, accountant]) expect((await overview(who)).billing).toMatchObject({ owed: 136, avgDaysToPay: 7 });
    for (const who of [operator, packer]) {
      const mine = await overview(who);
      expect(mine.billing).toBeNull();
      expect(mine.can).toMatchObject({ edit: false, billing: false, messages: false, orders: true });
      expect(mine.orders).toEqual({ openOrders: 2, piecesLeftToSend: 20 });
      expect(JSON.stringify(mine)).not.toContain('136');
    }
    expect((await overview(accountant)).can).toMatchObject({ edit: false, billing: true, messages: false });
  });

  it('follow-ups: owner and manager manage them, the assigned person marks their own done', async () => {
    const url = `/clients/${client.id}/follow-ups`;
    const good = { title: '  Ask about the Diwali order  ', ownerId: ids.operator, dueDate: plus(today, 3) };
    for (const who of [operator, packer, accountant]) await who.post(url, good).expect(403);
    for (const bad of [
      { ...good, title: ' ' }, { ...good, ownerId: 'nope' }, { ...good, dueDate: '3 Dec' }, { ...good, dueDate: '2026-02-30' }, { title: 'No owner', dueDate: today },
    ]) await farm.post(url, bad).expect(400);
    // an owner from another farm does not exist here
    await farm.post(url, { ...good, ownerId: other.userId }).expect(404);

    const mine = await followUp(farm, good);
    expect(mine).toMatchObject({ title: 'Ask about the Diwali order', ownerId: ids.operator, dueDate: plus(today, 3), done: false, overdue: false, dueToday: false, client: 'Orbit Toys' });
    const late = await followUp(manager, { title: 'Collect the balance', ownerId: ids.manager, dueDate: plus(today, -2) });
    expect(late).toMatchObject({ overdue: true, dueToday: false });

    // everyone with CRM sees them, soonest first; canComplete is per person
    const seen = (await operator.get(url).expect(200)).body;
    expect(seen.map((f: any) => [f.id, f.canComplete])).toEqual([[late.id, false], [mine.id, true]]);

    // edit, reopen and delete are for owner and manager
    await operator.patch(`/follow-ups/${mine.id}`, { title: 'Changed' }).expect(403);
    await operator.del(`/follow-ups/${mine.id}`).expect(403);
    await operator.post(`/follow-ups/${late.id}/done`).expect(403); // not theirs
    await packer.post(`/follow-ups/${mine.id}/done`).expect(403);
    const done = (await operator.post(`/follow-ups/${mine.id}/done`).expect(201)).body;
    expect(done).toMatchObject({ done: true, overdue: false });
    expect(done.doneBy).toMatch(/^operator/);
    // a second tap by someone else keeps who really did it
    expect((await farm.post(`/follow-ups/${mine.id}/done`).expect(201)).body.doneBy).toBe(done.doneBy);
    await operator.post(`/follow-ups/${mine.id}/reopen`).expect(403);
    expect((await manager.post(`/follow-ups/${mine.id}/reopen`).expect(201)).body).toMatchObject({ done: false, doneBy: '', doneAt: null });

    const edited = (await manager.patch(`/follow-ups/${mine.id}`, { title: 'Ask about January', ownerId: ids.packer, dueDate: today }).expect(200)).body;
    expect(edited).toMatchObject({ title: 'Ask about January', ownerId: ids.packer, dueDate: today, dueToday: true });
    await manager.patch(`/follow-ups/${mine.id}`, { ownerId: other.userId }).expect(404);
    await manager.patch(`/follow-ups/${mine.id}`, { dueDate: 'soon' }).expect(400);

    // "my follow-ups due": due today or overdue, only mine; later ones are only counted
    await followUp(farm, { title: 'Next month', ownerId: ids.packer, dueDate: plus(today, 30) });
    const packers = (await packer.get('/follow-ups/mine').expect(200)).body;
    expect(packers).toMatchObject({ upcoming: 1, due: [{ id: mine.id, client: 'Orbit Toys', clientId: client.id, canComplete: true }] });
    expect((await operator.get('/follow-ups/mine').expect(200)).body).toMatchObject({ due: [], upcoming: 0 });
    expect((await overview(farm)).followUps).toEqual({ open: 3, due: 2 });

    const gone = await followUp(farm, { title: 'Typed by mistake', ownerId: ids.owner, dueDate: today });
    await manager.del(`/follow-ups/${gone.id}`).expect(200);
    await manager.del(`/follow-ups/${gone.id}`).expect(404);
    await farm.post('/follow-ups/not-an-id/done').expect(404);

    // a switched-off team member cannot be given work
    const extra = (await farm.post('/users', { name: 'Left Us', email: `left-${Date.now()}@test.local`, role: 'operator', password: 'farm-test-pass' }).expect(201)).body;
    await farm.patch(`/users/${extra.id}`, { active: false }).expect(200);
    await farm.post(url, { ...good, ownerId: extra.id }).expect(400);
    expect((await farm.get('/crm/team').expect(200)).body.map((u: any) => u.id)).not.toContain(extra.id);
    await operator.get('/crm/team').expect(403);

    await farm.post(`/follow-ups/${mine.id}/done`).expect(201); // for the timeline
  });

  it('notes: pinned first; a writer changes their own, the owner changes any; never shared with the client', async () => {
    const url = `/clients/${client.id}/notes`;
    for (const who of [operator, packer, accountant]) await who.post(url, { text: 'No' }).expect(403);
    await farm.post(url, { text: '   ' }).expect(400);
    await farm.post(url, { text: 'x'.repeat(4001) }).expect(400);
    await farm.post(url, { text: 'Fine', pinned: 'yes' }).expect(400);

    const ownerNote = (await farm.post(url, { text: NOTE }).expect(201)).body;
    const managerNote = (await manager.post(url, { text: 'Prefers black', pinned: true }).expect(201)).body;
    const newest = (await manager.post(url, { text: 'Pays by UPI' }).expect(201)).body;
    const list = (await operator.get(url).expect(200)).body;
    expect(list.map((n: any) => n.id)).toEqual([managerNote.id, newest.id, ownerNote.id]);
    expect(list.every((n: any) => n.canChange === false)).toBe(true);
    expect((await manager.get(url).expect(200)).body.map((n: any) => n.canChange)).toEqual([true, true, false]);

    await manager.patch(`/client-notes/${ownerNote.id}`, { text: 'Not mine' }).expect(403);
    await manager.del(`/client-notes/${ownerNote.id}`).expect(403);
    await operator.patch(`/client-notes/${newest.id}`, { pinned: true }).expect(403);
    await operator.del(`/client-notes/${newest.id}`).expect(403);

    // pinning is not an edit of the text
    expect((await manager.patch(`/client-notes/${newest.id}`, { pinned: true }).expect(200)).body).toMatchObject({ pinned: true, editedAt: null });
    const changed = (await manager.patch(`/client-notes/${newest.id}`, { text: 'Pays by bank transfer' }).expect(200)).body;
    expect(changed.text).toBe('Pays by bank transfer');
    expect(changed.editedAt).toBeTruthy();
    expect((await farm.patch(`/client-notes/${managerNote.id}`, { pinned: false }).expect(200)).body.pinned).toBe(false);
    await farm.del(`/client-notes/${newest.id}`).expect(200);
    await farm.del(`/client-notes/${newest.id}`).expect(404);

    // nothing a client is sent carries a note or a follow-up
    const items = (await farm.get(`/clients/${client.id}/items-status?scope=all`).expect(200)).body;
    const statement = (await farm.get(`/clients/${client.id}/statement`).expect(200)).body;
    const printed = (await farm.get(`/clients/${client.id}/statement/print`).expect(200)).text;
    for (const shared of [items.share.text, statement.message.text, printed]) {
      expect(shared).not.toContain('SECRET-NOTE');
      expect(shared).not.toContain('Collect the balance');
    }
    // and the item table shared from the page has no prices
    expect(items.share.text).not.toMatch(/₹|price/i);
    expect(items.share).toMatchObject({ whatsappOptIn: true, phone: '919876543210' });
  });

  it('documents: type and size are checked, owner and manager manage, every role downloads', async () => {
    for (const who of [operator, packer, accountant]) await upload(who, client.id, PDF, 'po.pdf').expect(403);
    await upload(farm, client.id, Buffer.from('<html><script>alert(1)</script></html>'), 'fake.pdf').expect(400)
      .expect((r) => expect(r.body.message).toContain('Only PDF, PNG, JPG or WEBP'));
    await upload(farm, client.id, Buffer.concat([PDF, Buffer.alloc(5 * 1024 * 1024)]), 'big.pdf').expect(413);
    await farm.post(`/clients/${client.id}/documents`, {}).expect(400);

    const po = (await upload(farm, client.id, PDF, 'PO 42.pdf').expect(201)).body;
    expect(po).toMatchObject({ name: 'PO 42.pdf', mimeType: 'application/pdf', size: PDF.length });
    // the type comes from the bytes, not from the file name
    const photo = (await upload(manager, client.id, PNG, 'photo.pdf').expect(201)).body;
    expect(photo.mimeType).toBe('image/png');
    const listed = (await accountant.get(`/clients/${client.id}/documents`).expect(200)).body;
    expect(listed.map((f: any) => f.id).sort()).toEqual([po.id, photo.id].sort());
    expect(listed.find((f: any) => f.id === po.id).uploadedBy).toMatch(/^Owner/);
    expect(listed.every((f: any) => !('data' in f))).toBe(true);

    for (const who of [farm, manager, operator, packer, accountant]) {
      const res = await who.get(`/clients/${client.id}/documents/${po.id}`).expect(200);
      expect(res.headers['content-type']).toContain('application/pdf');
      expect(res.headers['content-disposition']).toContain('attachment');
    }
    // a document only opens under its own client, and never from another farm
    await farm.get(`/clients/${quiet.id}/documents/${po.id}`).expect(404);
    await other.get(`/clients/${client.id}/documents/${po.id}`).expect(404);
    const theirs = (await other.post('/clients', { name: 'Their Client' }).expect(201)).body;
    await other.get(`/clients/${theirs.id}/documents/${po.id}`).expect(404);
    await other.del(`/clients/${theirs.id}/documents/${po.id}`).expect(404);
    await farm.get(`/clients/${client.id}/documents/not-an-id`).expect(404);

    await operator.del(`/clients/${client.id}/documents/${photo.id}`).expect(403);
    await manager.del(`/clients/${client.id}/documents/${photo.id}`).expect(200);
    await farm.get(`/clients/${client.id}/documents/${photo.id}`).expect(404);
    expect((await farm.get(`/clients/${client.id}/documents`).expect(200)).body).toHaveLength(1);
  });

  it('timeline: one feed, newest first, built from the records and cut to what the viewer may see', async () => {
    await farm.post('/whatsapp/intake', { text: '#ORDER\nRing Stand 12', clientId: client.id }).expect(201);

    const owner = await timeline(farm);
    const count = (type: string) => owner.items.filter((e: any) => e.type === type).length;
    // 5 orders (the cancelled one too), 3 parcels (local ones are one event each), 3 bills, 2 payments,
    // 2 notes left, 1 follow-up done, 1 document left, and the pasted message
    expect({
      order: count('order'), parcel: count('parcel'), delivery: count('delivery'), bill: count('bill'), payment: count('payment'),
      note: count('note'), followup: count('followup'), document: count('document'),
    }).toEqual({ order: 5, parcel: 3, delivery: 0, bill: 3, payment: 2, note: 2, followup: 1, document: 1 });
    expect(count('message')).toBeGreaterThanOrEqual(1);
    expect(owner.total).toBe(owner.items.length);
    const times = owner.items.map((e: any) => Date.parse(e.at));
    expect(times).toEqual([...times].sort((a, b) => b - a));
    // back-dated records sit on their own day: the bills moved back 16, 10 and 4 days, order B back 6
    const old = owner.items.filter((e: any) => e.at.slice(0, 10) < today).map((e: any) => [e.type, e.at.slice(0, 10)]);
    expect(old).toEqual([['bill', plus(today, -4)], ['order', plus(today, -6)], ['bill', plus(today, -10)], ['bill', plus(today, -16)]]);
    expect(owner.items.slice(-4).map((e: any) => e.type)).toEqual(['bill', 'order', 'bill', 'bill']);
    expect(owner.items.find((e: any) => e.title === 'Order D added').detail).toBe('1 line · 100 pieces · Cancelled: Client changed their mind');
    expect(owner.items.filter((e: any) => e.type === 'payment').map((e: any) => e.amount).sort()).toEqual([100, 177]);
    expect(owner.items.find((e: any) => e.type === 'document')).toMatchObject({ detail: 'PO 42.pdf' });
    expect(owner.items.find((e: any) => e.type === 'followup')).toMatchObject({ title: 'Follow-up done: Ask about January' });
    expect(owner.items.find((e: any) => e.type === 'followup').by).toMatch(/^Owner/);

    // pages do not overlap and add up to the whole feed
    const seen: string[] = [];
    for (let page = 1; ; page++) {
      const p = await timeline(farm, `?limit=4&page=${page}`);
      expect(p).toMatchObject({ total: owner.total, page, limit: 4 });
      seen.push(...p.items.map((e: any) => e.id));
      if (!p.hasMore) break;
    }
    expect(seen).toEqual(owner.items.map((e: any) => e.id));
    expect((await timeline(farm, '?page=99')).items).toEqual([]);
    for (const q of ['?limit=0', '?limit=101', '?page=0', '?page=two']) await farm.get(`/clients/${client.id}/timeline${q}`).expect(400);

    const all = ['bill', 'document', 'followup', 'message', 'note', 'order', 'parcel', 'payment'];
    expect(typesOf(owner.items)).toEqual(all);
    expect(typesOf((await timeline(manager)).items)).toEqual(all);
    // WhatsApp drafts are for owner and manager only
    expect(typesOf((await timeline(accountant)).items)).toEqual(all.filter((x) => x !== 'message'));
    // operator and packer have no billing access: no bills, no payments, no rupee anywhere
    for (const who of [operator, packer]) {
      const feed = await timeline(who);
      expect(typesOf(feed.items)).toEqual(['document', 'followup', 'note', 'order', 'parcel']);
      expect(feed.items.every((e: any) => e.amount === null && !(e.href ?? '').includes('billing'))).toBe(true);
      expect(JSON.stringify(feed)).not.toContain('₹');
      expect(JSON.stringify(feed)).not.toContain('INV/');
    }
  });

  it('timeline and numbers leave out switched-off modules', async () => {
    await setModules(ALL.filter((m) => m !== 'billing' && m !== 'whatsapp'));
    expect(typesOf((await timeline(farm)).items)).toEqual(['document', 'followup', 'note', 'order', 'parcel']);
    expect(await overview(farm)).toMatchObject({ billing: null, can: { billing: false, messages: false } });
    await setModules(ALL.filter((m) => m !== 'delivery'));
    expect(typesOf((await timeline(farm)).items)).not.toContain('parcel');
    await setModules(['crm']);
    expect(typesOf((await timeline(farm)).items)).toEqual(['document', 'followup', 'note']);
    expect(await overview(farm)).toMatchObject({ orders: null, billing: null });
    await setModules(ALL);
  });

  it('CRM switched off closes every client page route', async () => {
    const note = (await farm.post(`/clients/${quiet.id}/notes`, { text: 'Gate' }).expect(201)).body;
    const task = await followUp(farm, { title: 'Gate', ownerId: ids.owner, dueDate: plus(today, 9) }, quiet.id);
    const before = (await model('Tenant').findById(farm.tenantId).lean() as any).modules;
    // CRM is a core module the admin screen cannot switch off, so the flag is taken out directly
    await model('Tenant').updateOne({ _id: oid(farm.tenantId) }, { $set: { modules: before.filter((m: string) => m !== 'crm') } });
    for (const path of ['overview', 'timeline', 'follow-ups', 'notes', 'documents']) await farm.get(`/clients/${client.id}/${path}`).expect(403);
    await farm.get('/follow-ups/mine').expect(403);
    await farm.get('/crm/team').expect(403);
    await farm.post(`/follow-ups/${task.id}/done`).expect(403);
    await farm.del(`/client-notes/${note.id}`).expect(403);
    await upload(farm, client.id, PDF, 'po.pdf').expect(403);
    await model('Tenant').updateOne({ _id: oid(farm.tenantId) }, { $set: { modules: before } });
    await farm.del(`/client-notes/${note.id}`).expect(200);
    await farm.del(`/follow-ups/${task.id}`).expect(200);
  });

  it('keeps another farm out of every route', async () => {
    const task = (await farm.get(`/clients/${client.id}/follow-ups`).expect(200)).body[0];
    const note = (await farm.get(`/clients/${client.id}/notes`).expect(200)).body[0];
    for (const path of ['overview', 'timeline', 'follow-ups', 'notes', 'documents']) await other.get(`/clients/${client.id}/${path}`).expect(404);
    await other.post(`/clients/${client.id}/follow-ups`, { title: 'Intrude', ownerId: other.userId, dueDate: today }).expect(404);
    await other.post(`/clients/${client.id}/notes`, { text: 'Intrude' }).expect(404);
    await upload(other, client.id, PDF, 'x.pdf').expect(404);
    await other.patch(`/follow-ups/${task.id}`, { title: 'Intrude' }).expect(404);
    await other.post(`/follow-ups/${task.id}/done`).expect(404);
    await other.post(`/follow-ups/${task.id}/reopen`).expect(404);
    await other.del(`/follow-ups/${task.id}`).expect(404);
    await other.patch(`/client-notes/${note.id}`, { text: 'Intrude' }).expect(404);
    await other.del(`/client-notes/${note.id}`).expect(404);
    expect((await other.get('/follow-ups/mine').expect(200)).body).toMatchObject({ due: [], upcoming: 0 });
    expect((await other.get('/crm/team').expect(200)).body.map((u: any) => u.id)).toEqual([other.userId]);
    await t.http().get(`/api/clients/${client.id}/overview`).expect(401);
  });

  it('"Follow-up due" opens when due or overdue, reaches the assigned person and resolves itself', async () => {
    const f = await t.newFarm('Reminders');
    const op = await f.member('operator');
    const acc = await f.member('accountant');
    const manager = await f.member('manager');
    const team = (await f.get('/crm/team').expect(200)).body as { id: string; role: string; name: string }[];
    const opUser = team.find((u) => u.role === 'operator')!;
    // a second operator, added after the first was picked
    const otherOp = await f.member('operator');
    const c = (await f.post('/clients', { name: 'Kala Gifts' }).expect(201)).body;
    const run = async () => expect((await engine.runFor(f.tenantId)).failed).toEqual([]);
    const open = async () => {
      await run();
      return model('Notification').find({ tenantId: oid(f.tenantId), type: 'follow_up_due', resolvedAt: null }).sort({ createdAt: 1 }).lean() as Promise<any[]>;
    };
    const seen = async (who: Caller) => ((await who.get('/dashboard').expect(200)).body.notifications as any[]).filter((n) => n.type === 'follow_up_due');

    const task = await followUp(f, { title: 'Send samples', ownerId: opUser.id, dueDate: plus(today, 1) }, c.id);
    expect(await open()).toEqual([]); // tomorrow is not due yet

    await f.patch(`/follow-ups/${task.id}`, { dueDate: today }).expect(200);
    let rows = await open();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      area: 'crm', level: 'info', recordType: 'followup', recordId: `${c.id}|${task.id}`,
      title: 'Follow up with Kala Gifts: Send samples', detail: `Due today · assigned to ${opUser.name}`,
    });
    // owner, manager, and the assigned person alone: not everyone with their role
    expect(rows[0].audienceRoles).toEqual(['tenant_admin', 'manager']);
    expect(rows[0].audienceUserIds).toEqual([opUser.id]);
    for (const who of [f, manager, op]) expect(await seen(who)).toMatchObject([{ href: `/app/crm/${c.id}`, level: 'info', area: 'crm' }]);
    for (const who of [acc, otherOp]) expect(await seen(who)).toEqual([]);
    // a row saved before the people list existed gets it on the next run
    await model('Notification').collection.updateOne({ _id: rows[0]._id }, { $unset: { audienceUserIds: '' } });
    expect((await open())[0].audienceUserIds).toEqual([opUser.id]);
    expect(await open()).toHaveLength(1); // appears once

    // done resolves it; reopening opens a fresh one
    await op.post(`/follow-ups/${task.id}/done`).expect(201);
    expect(await open()).toEqual([]);
    await f.post(`/follow-ups/${task.id}/reopen`).expect(201);
    expect(await open()).toHaveLength(1);

    // overdue wording and a new assignee, on the same row
    await f.patch(`/follow-ups/${task.id}`, { dueDate: plus(today, -3), ownerId: f.userId }).expect(200);
    rows = await open();
    expect(rows[0].detail).toContain('3 days overdue');
    expect(rows[0].audienceRoles).toEqual(['tenant_admin', 'manager']);
    expect(rows[0].audienceUserIds).toEqual([f.userId]);
    expect(await seen(op)).toEqual([]);

    // two tasks are two notifications; moving one into the future or deleting it resolves it
    const second = await followUp(f, { title: 'Call back', ownerId: f.userId, dueDate: today }, c.id);
    expect(await open()).toHaveLength(2);
    await f.patch(`/follow-ups/${task.id}`, { dueDate: plus(today, 5) }).expect(200);
    expect((await open()).map((n) => n.recordId)).toEqual([`${c.id}|${second.id}`]);
    await f.del(`/follow-ups/${second.id}`).expect(200);
    expect(await open()).toEqual([]);
  });
});
