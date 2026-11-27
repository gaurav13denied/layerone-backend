import { type INestApplication, ValidationPipe } from '@nestjs/common';
import { getModelToken } from '@nestjs/mongoose';
import { Test } from '@nestjs/testing';
import type { Model } from 'mongoose';
import { Types } from 'mongoose';
import request from 'supertest';
import { WhatsappSender } from '../src/whatsapp/whatsapp.boundaries.js';
import { signBody } from '../src/whatsapp/whatsapp.signature.js';
import { WhatsappSummaryService } from '../src/whatsapp/whatsapp.summary.js';
import { WhatsappWebhookService } from '../src/whatsapp/whatsapp.webhook.js';
import { bootApp } from './helpers.js';

type Harness = Awaited<ReturnType<typeof bootApp>>;
type Farm = Awaited<ReturnType<Harness['newFarm']>>;

const plus = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 864e5).toISOString().slice(0, 10);
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const short = (day: string) => `${Number(day.slice(8))} ${MONTHS[Number(day.slice(5, 7)) - 1]}`;

/** Sprint 8 (Stage A): tagged WhatsApp messages become draft orders. */
describe('WhatsApp order intake: messages, drafts, approval and the inert webhook', () => {
  let t: Harness;
  /** A second app on the same database, created with `rawBody: true` as main.ts must be for the webhook. */
  let raw: INestApplication;
  let today: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const model = (name: string) => t.app.get<Model<any>>(getModelToken(name), { strict: false });

  beforeAll(async () => {
    delete process.env.WHATSAPP_VERIFY_TOKEN;
    delete process.env.WHATSAPP_APP_SECRET;
    t = await bootApp();
    const { AppModule } = await import('../src/app.module.js');
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    raw = moduleRef.createNestApplication({ rawBody: true });
    raw.setGlobalPrefix('api');
    raw.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
    await raw.init();
    const probe = await t.newFarm('Probe');
    today = (await probe.get('/whatsapp/overview').expect(200)).body.today;
  }, 180_000);
  afterAll(async () => {
    delete process.env.WHATSAPP_VERIFY_TOKEN;
    delete process.env.WHATSAPP_APP_SECRET;
    await raw.close();
    await t.close();
  });

  /** Orbit Toys with an opted-in contact, plus the spec's catalog. */
  async function seed(farm: Farm, opts: { optIn?: boolean; clientName?: string } = {}) {
    const client = (await farm.post('/clients', { name: opts.clientName ?? 'Orbit Toys', defaultOrderType: 'small' }).expect(201)).body;
    await farm.post(`/clients/${client.id}/contacts`, { name: 'Priya Shah', phone: '98765 43210', whatsappOptIn: opts.optIn ?? true }).expect(201);
    const dragon = (await farm.post('/items', { name: 'Desk Dragon', variants: ['Black', 'White'] }).expect(201)).body;
    const ring = (await farm.post('/items', { name: 'Ring Stand' }).expect(201)).body;
    const clip = (await farm.post('/items', { name: 'Cable Clip' }).expect(201)).body;
    return { client, dragon, ring, clip };
  }
  const paste = async (farm: Farm, text: string, clientId?: string) => (await farm.post('/whatsapp/intake', { text, clientId }).expect(201)).body;
  const draftOf = async (farm: Farm, id: string) => (await farm.get(`/whatsapp/drafts/${id}`).expect(200)).body;
  const pasteDraft = async (farm: Farm, text: string, clientId?: string) => {
    const res = await paste(farm, text, clientId);
    expect(res.outcome).toBe('draft');
    return draftOf(farm, res.draftId);
  };
  type Line = { id: string; raw: string; raws: string[]; name: string; itemId: string | null; item: string; variant: string; qty: number; packOf: number; pieces: number; note: string; sure: boolean; reason: string; needs: string; action: string };
  const brief = (l: Line) => [l.item, l.variant, l.qty, l.sure];

  /* ---------------------------------------------------------------- */

  it("turns the spec's example message into a draft with exactly the expected lines", async () => {
    const farm = await t.newFarm('Spec');
    const { client, dragon, ring, clip } = await seed(farm);
    const due = plus(today, 9);
    const text = ['#ORDER Orbit Toys', 'ref: PO-2311', 'type: bulk', `due: ${short(due)}`, 'Desk Dragon black - 40', 'Desk Dragon white - 40', 'Ring stand x 30', 'Cable clip 10'].join('\n');

    // the live preview reads the same thing and saves nothing
    const preview = (await farm.post('/whatsapp/preview', { text }).expect(200)).body;
    expect(preview).toMatchObject({ outcome: 'preview', already: null, client: { id: client.id, name: 'Orbit Toys' }, clientSource: 'message', ref: 'PO-2311', type: 'bulk', dueDate: due });
    expect(preview.lines).toHaveLength(4);
    expect((await farm.get('/whatsapp/drafts').expect(200)).body).toEqual([]);

    const d = await pasteDraft(farm, text);
    expect(d).toMatchObject({
      status: 'pending', command: 'order', route: 'forward', via: 'paste',
      clientId: client.id, client: 'Orbit Toys', clientSource: 'message',
      ref: 'PO-2311', refSource: 'message', type: 'bulk', typeSource: 'message',
      orderDate: today, dueDate: due, dueSource: 'message',
      lineCount: 4, pieces: 120, needDecision: 0, unknownItems: 0, blockers: [], notes: [],
    });
    expect(d.message).toMatchObject({ direction: 'in', via: 'paste', status: 'received', body: text, chatType: 'forward' });
    expect(d.lines.map((l: Line) => ({ raw: l.raw, itemId: l.itemId, item: l.item, variant: l.variant, qty: l.qty, packOf: l.packOf, sure: l.sure, needs: l.needs }))).toEqual([
      { raw: 'Desk Dragon black - 40', itemId: dragon.id, item: 'Desk Dragon', variant: 'Black', qty: 40, packOf: 1, sure: true, needs: '' },
      { raw: 'Desk Dragon white - 40', itemId: dragon.id, item: 'Desk Dragon', variant: 'White', qty: 40, packOf: 1, sure: true, needs: '' },
      { raw: 'Ring stand x 30', itemId: ring.id, item: 'Ring Stand', variant: '', qty: 30, packOf: 1, sure: true, needs: '' },
      { raw: 'Cable clip 10', itemId: clip.id, item: 'Cable Clip', variant: '', qty: 10, packOf: 1, sure: true, needs: '' },
    ]);

    // Drafts never count in planning: nothing exists in Orders until Approve.
    expect((await farm.get('/orders?status=all').expect(200)).body.orders).toEqual([]);
    expect(await model('Order').countDocuments({ tenantId: new Types.ObjectId(farm.tenantId) })).toBe(0);
  });

  it('approve creates the real order with source whatsapp and prepares the confirmation', async () => {
    const farm = await t.newFarm('Approve');
    const { client, dragon, ring } = await seed(farm);
    const due = plus(today, 9);
    const d = await pasteDraft(farm, `#ORDER Orbit Toys\nref: PO-2311\ntype: bulk\ndue: ${short(due)}\nDesk Dragon black - 40\nDesk Dragon white - 40\nRing stand x 30\nCable clip 10`);

    const done = (await farm.post(`/whatsapp/drafts/${d.id}/approve`).expect(201)).body;
    expect(done).toMatchObject({ status: 'approved', approvedBy: expect.any(String), leftOut: [], blockers: [] });
    expect(done.order).toMatchObject({ id: expect.any(String), ref: 'PO-2311' });

    // the order is a normal order, visible through the Orders API
    const list = (await farm.get('/orders').expect(200)).body;
    expect(list.orders).toHaveLength(1);
    expect(list.orders[0]).toMatchObject({ id: done.order.id, ref: 'PO-2311', client: 'Orbit Toys', source: 'whatsapp', status: 'open', type: 'bulk', orderDate: today, dueDate: due, ordered: 120, lineCount: 4 });
    const order = (await farm.get(`/orders/${done.order.id}`).expect(200)).body;
    expect(order.lines.map((l: { itemId: string; variant: string; qty: number; packOf: number }) => [l.itemId, l.variant, l.qty, l.packOf])).toEqual([
      [dragon.id, 'Black', 40, 1], [dragon.id, 'White', 40, 1], [ring.id, '', 30, 1], [expect.any(String), '', 10, 1],
    ]);
    const stored = await model('Order').findById(done.order.id).lean();
    expect(String(stored.draftId)).toBe(d.id);
    expect(stored.source).toBe('whatsapp');
    expect(stored.confirmedAt).toBeNull();

    // the prepared "Order confirmed" message: items, quantities, due date; wa.me link to the opted-in contact
    const c = done.confirmation;
    expect(c.text).toBe(
      ['Hi Priya, your order PO-2311 is confirmed.', '• Desk Dragon (Black) – 40', '• Desk Dragon (White) – 40', '• Ring Stand – 30', '• Cable Clip – 10', `Due ${short(due)}.`, `– ${(await farm.get('/orders/meta')).body.farmName}`].join('\n'),
    );
    expect(c).toMatchObject({ status: 'prepared', contactName: 'Priya Shah', phone: '919876543210', whatsappOptIn: true, reason: '', sentAt: null });
    expect(c.waLink).toBe(`https://wa.me/919876543210?text=${encodeURIComponent(c.text)}`);
    const msg = await model('WhatsappMessage').findById(c.messageId).lean();
    expect(msg).toMatchObject({ direction: 'out', via: 'app', status: 'prepared', linkedType: 'order', template: 'order_confirmed', sentAt: null, sentBy: null });
    expect(String(msg.linkedId)).toBe(done.order.id);
    expect(String(msg.clientId)).toBe(client.id);

    // never marked as sent on its own: only by the person's tap
    const sent = (await farm.post(`/whatsapp/messages/${c.messageId}/mark-sent`).expect(201)).body;
    expect(sent).toMatchObject({ status: 'marked_sent', sentBy: expect.stringContaining('Owner') });
    expect(sent.sentAt).toBeTruthy();
    expect((await model('Order').findById(done.order.id).lean()).confirmedAt).toBeTruthy();
    // tapping again changes nothing; an incoming message cannot be marked
    const again = (await farm.post(`/whatsapp/messages/${c.messageId}/mark-sent`).expect(201)).body;
    expect(again.sentAt).toBe(sent.sentAt);
    const incoming = await model('WhatsappMessage').findOne({ tenantId: new Types.ObjectId(farm.tenantId), direction: 'in' }).lean();
    await farm.post(`/whatsapp/messages/${incoming._id}/mark-sent`).expect(400);
    await farm.post('/whatsapp/messages/nope/mark-sent').expect(404);

    // an approved draft is final
    await farm.post(`/whatsapp/drafts/${d.id}/approve`).expect(400);
    await farm.post(`/whatsapp/drafts/${d.id}/reject`, { reason: 'test' }).expect(400);
    await farm.patch(`/whatsapp/drafts/${d.id}`, { ref: 'X' }).expect(400);
    expect((await farm.get('/whatsapp/drafts?status=approved').expect(200)).body.map((r: { id: string }) => r.id)).toEqual([d.id]);
    expect((await farm.get('/whatsapp/drafts').expect(200)).body).toEqual([]);
    expect((await farm.get('/whatsapp/overview').expect(200)).body.kpis).toMatchObject({ pending: 0, approvedThisWeek: 1 });
  });

  it('gives feedback and creates nothing without a tag, with an empty list, or for the same message twice', async () => {
    const farm = await t.newFarm('Feedback');
    const { client } = await seed(farm);
    const count = () => Promise.all([
      model('OrderDraft').countDocuments({ tenantId: new Types.ObjectId(farm.tenantId) }),
      model('WhatsappMessage').countDocuments({ tenantId: new Types.ObjectId(farm.tenantId) }),
    ]);

    const noTag = await paste(farm, 'Desk Dragon black - 40\nRing stand x 30', client.id);
    expect(noTag.outcome).toBe('no_tag');
    expect(noTag.message).toContain('#ORDER');
    const empty = await paste(farm, '#ORDER Orbit Toys');
    expect(empty.outcome).toBe('nothing_to_read');
    expect(empty.message).toContain('one item per line');
    expect((await paste(farm, '#ORDER', client.id)).outcome).toBe('nothing_to_read');
    expect(await count()).toEqual([0, 0]);

    const text = '#ORDER Orbit Toys\nRing stand x 30';
    const first = await paste(farm, text);
    expect(first.outcome).toBe('draft');
    // the same message again, also with different spacing and case, and with the client picked instead of named
    for (const [body, picked] of [[text, undefined], ['#order   orbit toys\n\n  ring STAND x 30  ', undefined], [text, client.id]] as const) {
      const second = await paste(farm, body, picked);
      expect(second).toMatchObject({ outcome: 'already', draftId: first.draftId, status: 'pending' });
      expect(second.message).toContain('already a draft');
    }
    expect((await farm.post('/whatsapp/preview', { text }).expect(200)).body.already).toMatchObject({ draftId: first.draftId });
    expect(await count()).toEqual([1, 1]);

    // a different list is a different message
    expect((await paste(farm, '#ORDER Orbit Toys\nRing stand x 31')).outcome).toBe('draft');
    // once approved it still says so
    await farm.post(`/whatsapp/drafts/${first.draftId}/approve`).expect(201);
    const third = await paste(farm, text);
    expect(third).toMatchObject({ outcome: 'already', status: 'approved' });
    expect(third.orderId).toBeTruthy();
    expect(third.message).toContain('already approved');

    // validation
    await farm.post('/whatsapp/intake', {}).expect(400);
    await farm.post('/whatsapp/intake', { text: '' }).expect(400);
    await farm.post('/whatsapp/intake', { text, clientId: 'nope' }).expect(400);
    await farm.post('/whatsapp/intake', { text, clientId: String(new Types.ObjectId()) }).expect(404);
  });

  it('a rejected draft does not block the same message, and reject needs one of the four reasons', async () => {
    const farm = await t.newFarm('Reject');
    await seed(farm);
    const text = '#ORDER Orbit Toys\nRing stand x 30';
    const reasons = ['duplicate', 'wrong_client', 'not_an_order', 'test'];
    expect((await farm.get('/whatsapp/overview').expect(200)).body.rejectReasons).toEqual(reasons);
    for (const reason of reasons) {
      const res = await paste(farm, text);
      expect(res.outcome).toBe('draft');
      await farm.post(`/whatsapp/drafts/${res.draftId}/reject`, {}).expect(400);
      await farm.post(`/whatsapp/drafts/${res.draftId}/reject`, { reason: 'bored' }).expect(400);
      const rejected = (await farm.post(`/whatsapp/drafts/${res.draftId}/reject`, { reason, note: 'checked with Priya' }).expect(201)).body;
      expect(rejected).toMatchObject({ status: 'rejected', rejectReason: reason, rejectNote: 'checked with Priya', rejectedBy: expect.stringContaining('Owner'), order: null });
      await farm.post(`/whatsapp/drafts/${res.draftId}/approve`).expect(400);
      await farm.post(`/whatsapp/drafts/${res.draftId}/reject`, { reason }).expect(400);
    }
    expect((await farm.get('/whatsapp/drafts?status=rejected').expect(200)).body).toHaveLength(4);
    expect((await farm.get('/whatsapp/drafts').expect(200)).body).toHaveLength(0);
    expect((await farm.get('/orders?status=all').expect(200)).body.orders).toEqual([]);
    await farm.get('/whatsapp/drafts?status=everything').expect(400);
  });

  it('reads short forms, pairs as pieces, and merges the same item written twice', async () => {
    const farm = await t.newFarm('Forms');
    const { client, dragon, ring } = await seed(farm);
    const d = await pasteDraft(farm, ['#ORDER', 'Desk Dragon blk 40 pcs', 'desk dragon wht - 40 piece', 'Ring stand 20 pairs', 'Cable clip 40 nag', '10 Desk Dragon black', 'Cable clips x 5'].join('\n'), client.id);
    expect(d).toMatchObject({ route: 'own_list', clientSource: 'picked', refSource: 'default', ref: '', typeSource: 'default', type: 'small', dueSource: 'default', dueDate: plus(today, 7) });
    expect(d.lines.map(brief)).toEqual([
      ['Desk Dragon', 'Black', 50, true],
      ['Desk Dragon', 'White', 40, true],
      ['Ring Stand', '', 20, true],
      ['Cable Clip', '', 45, true],
    ]);
    // both raw lines are kept on a merged line
    expect(d.lines[0].raws).toEqual(['Desk Dragon blk 40 pcs', '10 Desk Dragon black']);
    expect(d.lines[0].raw).toBe('Desk Dragon blk 40 pcs\n10 Desk Dragon black');
    expect(d.lines[3].raws).toEqual(['Cable clip 40 nag', 'Cable clips x 5']);
    // 20 pairs = 40 pieces, with the PO wording kept
    expect(d.lines[2]).toMatchObject({ qty: 20, packOf: 2, pieces: 40, note: '20 pairs' });
    expect(d.pieces).toBe(50 + 40 + 40 + 45);

    const done = (await farm.post(`/whatsapp/drafts/${d.id}/approve`).expect(201)).body;
    const order = (await farm.get(`/orders/${done.order.id}`).expect(200)).body;
    expect(order.ordered).toBe(175);
    const pairs = order.lines.find((l: { itemId: string }) => l.itemId === ring.id);
    expect(pairs).toMatchObject({ qty: 20, packOf: 2, ordered: 40, note: '20 pairs' });
    expect(order.lines.find((l: { itemId: string; variant: string }) => l.itemId === dragon.id && l.variant === 'Black')).toMatchObject({ qty: 50 });
    expect(done.confirmation.text).toContain('• Ring Stand – 40 (20 pairs)');
  });

  it('flags every line it cannot read as not sure, and blocks approval until a person decides', async () => {
    const farm = await t.newFarm('Unsure');
    const { client, dragon, ring } = await seed(farm);
    const d = await pasteDraft(farm, ['#ORDER', 'Desk Dragon - 12', 'Ring stan 6', 'Moon lamp 4', 'Ring stand do darjan', 'please send fast', 'Desk Dragon red 3'].join('\n'), client.id);
    expect(d.lines.map((l: Line) => [l.raw, l.itemId, l.qty, l.sure, l.reason])).toEqual([
      ['Desk Dragon - 12', dragon.id, 12, false, 'variant_missing'],
      ['Ring stan 6', ring.id, 6, false, 'typo'],
      ['Moon lamp 4', null, 4, false, 'unknown_item'],
      ['Ring stand do darjan', null, 0, false, 'no_quantity'],
      ['please send fast', null, 0, false, 'no_quantity'],
      ['Desk Dragon red 3', dragon.id, 3, false, 'variant_unknown'],
    ]);
    expect(d.lines.every((l: Line) => l.needs)).toBe(true);
    expect(d).toMatchObject({ needDecision: 6, unknownItems: 3 });
    expect(d.blockers).toEqual(['6 lines need a decision']);
    const refused = await farm.post(`/whatsapp/drafts/${d.id}/approve`).expect(400);
    expect(refused.body.message).toContain('6 lines need a decision');
    expect((await farm.get('/whatsapp/overview').expect(200)).body.kpis).toMatchObject({ pending: 1, linesNeedingDecision: 6 });

    const [noVariant, typo, moon, darjan, chatter, red] = d.lines as Line[];
    // a variant the item does not have is refused
    await farm.patch(`/whatsapp/drafts/${d.id}`, { lines: [{ id: noVariant.id, variant: 'Purple' }] }).expect(400);
    await farm.patch(`/whatsapp/drafts/${d.id}`, { lines: [{ id: String(new Types.ObjectId()), qty: 2 }] }).expect(404);
    await farm.patch(`/whatsapp/drafts/${d.id}`, { lines: [{ id: moon.id, itemId: String(new Types.ObjectId()) }] }).expect(404);
    await farm.patch(`/whatsapp/drafts/${d.id}`, { lines: [{ id: moon.id, qty: -1 }] }).expect(400);
    // a line read from the message is never deleted, only left out
    await farm.patch(`/whatsapp/drafts/${d.id}`, { removeLineIds: [chatter.id] }).expect(400);

    const edited = (await farm.patch(`/whatsapp/drafts/${d.id}`, {
      lines: [
        { id: noVariant.id, variant: 'white' },           // pick the variant
        { id: typo.id },                                   // confirm the near match as it is
        { id: moon.id, action: 'leave_out' },             // unknown item: leave it out
        { id: darjan.id, itemId: ring.id, qty: 24 },      // read by a person
        { id: chatter.id, action: 'leave_out' },
        { id: red.id, action: 'leave_out' },
      ],
    }).expect(200)).body;
    expect(edited).toMatchObject({ needDecision: 0, blockers: [] });
    expect(edited.lines.map((l: Line) => [l.item, l.variant, l.qty, l.sure, l.action])).toEqual([
      ['Desk Dragon', 'White', 12, true, 'include'],
      ['Ring Stand', '', 6, true, 'include'],
      ['', '', 4, false, 'leave_out'],
      ['Ring Stand', '', 24, true, 'include'],
      ['', '', 0, false, 'leave_out'],
      ['Desk Dragon', '', 3, false, 'leave_out'],
    ]);

    const done = (await farm.post(`/whatsapp/drafts/${d.id}/approve`).expect(201)).body;
    // items left out are told to the client; chatter that was never an item is not
    expect(done.leftOut).toEqual(['Moon lamp – 4', 'Desk Dragon – 3']);
    expect(done.confirmation.text).toContain('Not included in this order: Moon lamp – 4, Desk Dragon – 3. We will get back to you about these.');
    expect(done.confirmation.text).not.toContain('please send fast');
    const order = (await farm.get(`/orders/${done.order.id}`).expect(200)).body;
    expect(order.lines.map((l: { item: string; variant: string; qty: number }) => [l.item, l.variant, l.qty])).toEqual([
      ['Desk Dragon', 'White', 12], ['Ring Stand', '', 6], ['Ring Stand', '', 24],
    ]);
  });

  it('"Add new item" creates the catalog item, and corrected matches teach aliases', async () => {
    const farm = await t.newFarm('Learn');
    const { client, dragon } = await seed(farm);
    const d = await pasteDraft(farm, '#ORDER\nMoon lamp wht 4\nDrgn blk - 5\nKey tag 9', client.id);
    expect(d.lines.map((l: Line) => [l.itemId, l.reason])).toEqual([[null, 'unknown_item'], [null, 'unknown_item'], [null, 'unknown_item']]);
    const [moon, drgn, tag] = d.lines as Line[];

    // a new item needs a name, and its variant must be one it is created with
    let e = (await farm.patch(`/whatsapp/drafts/${d.id}`, { lines: [{ id: moon.id, action: 'new_item', newItemName: 'Moon Lamp', newItemVariants: ['White', 'Warm'] }] }).expect(200)).body;
    expect(e.lines[0]).toMatchObject({ action: 'new_item', newItemName: 'Moon Lamp', needs: 'Pick a variant' });
    e = (await farm.patch(`/whatsapp/drafts/${d.id}`, {
      lines: [
        { id: moon.id, variant: 'white' },
        { id: drgn.id, itemId: dragon.id, variant: 'Black' },   // the person corrects the match
        { id: tag.id, action: 'new_item' },                     // name defaults to the client's wording
      ],
    }).expect(200)).body;
    expect(e.lines.map((l: Line & { newItemName: string }) => [l.action, l.newItemName, l.variant, l.needs])).toEqual([
      ['new_item', 'Moon Lamp', 'White', ''], ['include', '', 'Black', ''], ['new_item', 'Key tag', '', ''],
    ]);
    expect(e.blockers).toEqual([]);

    const done = (await farm.post(`/whatsapp/drafts/${d.id}/approve`).expect(201)).body;
    const items = (await farm.get('/items').expect(200)).body as { id: string; name: string; variants: string[]; aliases: string[]; clientId: string | null }[];
    const lamp = items.find((i) => i.name === 'Moon Lamp')!;
    expect(lamp).toMatchObject({ variants: ['White', 'Warm'], clientId: null });
    expect(items.find((i) => i.name === 'Key tag')).toMatchObject({ variants: [], aliases: [] });
    // the client's own wording is learned, without the colour word
    expect(items.find((i) => i.id === dragon.id)!.aliases).toEqual(['drgn']);
    const order = (await farm.get(`/orders/${done.order.id}`).expect(200)).body;
    expect(order.lines.map((l: { item: string; variant: string; qty: number }) => [l.item, l.variant, l.qty])).toEqual([
      ['Moon Lamp', 'White', 4], ['Desk Dragon', 'Black', 5], ['Key tag', '', 9],
    ]);

    // next time the same wording matches by itself, for any colour
    const next = await pasteDraft(farm, '#ORDER\nDrgn wht 7\nmoon lamps warm 2\nKey tags 3', client.id);
    expect(next.lines.map((l: Line) => [l.item, l.variant, l.qty, l.sure])).toEqual([
      ['Desk Dragon', 'White', 7, true], ['Moon Lamp', 'Warm', 2, true], ['Key tag', '', 3, true],
    ]);

    // a new item cannot reuse a catalog name
    const clash = await pasteDraft(farm, '#ORDER\nGlow orb 2', client.id);
    await farm.patch(`/whatsapp/drafts/${clash.id}`, { lines: [{ id: clash.lines[0].id, action: 'new_item', newItemName: 'desk dragon' }] }).expect(200);
    await farm.post(`/whatsapp/drafts/${clash.id}/approve`).expect(409);
    // the failed approval left the draft pending and unlocked
    expect((await draftOf(farm, clash.id)).status).toBe('pending');
    await farm.patch(`/whatsapp/drafts/${clash.id}`, { lines: [{ id: clash.lines[0].id, newItemName: 'Glow Orb' }] }).expect(200);
    await farm.post(`/whatsapp/drafts/${clash.id}/approve`).expect(201);
  });

  it('flags pieces already on an open order for the same client', async () => {
    const farm = await t.newFarm('Dupes');
    const { client, ring, clip } = await seed(farm);
    const other = (await farm.post('/clients', { name: 'Kite Kids' }).expect(201)).body;
    const existing = (await farm.post('/orders', { clientId: client.id, ref: 'WA 10 Oct', lines: [{ itemId: ring.id, qty: 30 }] }).expect(201)).body;
    // make it an older open order, so the "pieces already on an open order" rule applies rather than the 48-hour one
    await model('Order').collection.updateOne({ _id: new Types.ObjectId(existing.id) }, { $set: { createdAt: new Date(Date.now() - 5 * 864e5) } });

    const d = await pasteDraft(farm, '#ORDER Orbit Toys\nRing stand x 30\nCable clip 10');
    expect(d.duplicates).toBe(1);
    expect(d.duplicateWarnings).toHaveLength(1);
    expect(d.duplicateWarnings[0]).toMatchObject({ type: 'open_order', orderId: existing.id, ref: 'WA 10 Oct', items: ['Ring Stand – 30'] });
    // a warning, never a block
    expect(d.blockers).toEqual([]);

    // another client ordering the same item is not a duplicate
    const clean = await pasteDraft(farm, '#ORDER Kite Kids\nRing stand x 30');
    expect(clean.clientId).toBe(other.id);
    expect(clean.duplicateWarnings).toEqual([]);

    // leaving the line out clears the warning; so does an edit to another item
    const edited = (await farm.patch(`/whatsapp/drafts/${d.id}`, { lines: [{ id: d.lines[0].id, action: 'leave_out' }] }).expect(200)).body;
    expect(edited.duplicateWarnings).toEqual([]);
    const back = (await farm.patch(`/whatsapp/drafts/${d.id}`, { lines: [{ id: d.lines[0].id, action: 'include', itemId: clip.id }] }).expect(200)).body;
    expect(back.lines[0]).toMatchObject({ item: 'Cable Clip', sure: true });
    expect(back.duplicateWarnings).toEqual([]);
  });

  it('edits header fields, tracks where each value came from, and adds or removes hand-made lines', async () => {
    const farm = await t.newFarm('Edit');
    const { client, ring } = await seed(farm);
    const bulk = (await farm.post('/clients', { name: 'Kite Kids', defaultOrderType: 'bulk' }).expect(201)).body;
    const own = (await farm.post('/items', { name: 'Kite Spool', clientId: bulk.id }).expect(201)).body;

    // nobody named and nobody picked: the draft waits for a client
    const d = await pasteDraft(farm, '#ORDER Orbit Toyz\nRing stand x 30\nKite spool 5');
    expect(d).toMatchObject({ clientId: null, client: '', clientNameRaw: 'Orbit Toyz', clientSource: '' });
    expect(d.notes[0]).toContain('No client is called "Orbit Toyz"');
    expect(d.blockers).toContain('Pick the client');
    expect(d.lines.map(brief)).toEqual([['Ring Stand', '', 30, true], ['', '', 5, false]]);
    await farm.post(`/whatsapp/drafts/${d.id}/approve`).expect(400);

    await farm.patch(`/whatsapp/drafts/${d.id}`, { clientId: String(new Types.ObjectId()) }).expect(404);
    // picking the client matches that client's own model and takes its default type
    let e = (await farm.patch(`/whatsapp/drafts/${d.id}`, { clientId: bulk.id }).expect(200)).body;
    expect(e).toMatchObject({ clientId: bulk.id, client: 'Kite Kids', clientSource: 'picked', type: 'bulk', typeSource: 'default' });
    expect(e.lines.map(brief)).toEqual([['Ring Stand', '', 30, true], ['Kite Spool', '', 5, true]]);
    // back to a client that may not have that model: the line is open again
    e = (await farm.patch(`/whatsapp/drafts/${d.id}`, { clientId: client.id }).expect(200)).body;
    expect(e.lines.map(brief)).toEqual([['Ring Stand', '', 30, true], ['', '', 5, false]]);
    await farm.patch(`/whatsapp/drafts/${d.id}`, { lines: [{ id: e.lines[1].id, itemId: own.id }] }).expect(400);

    const due = plus(today, 3);
    e = (await farm.patch(`/whatsapp/drafts/${d.id}`, { ref: ' PO-9 ', type: 'bulk', dueDate: due, lines: [{ id: e.lines[1].id, action: 'leave_out' }, { itemId: ring.id, qty: 6, note: 'added on call' }] }).expect(200)).body;
    expect(e).toMatchObject({ ref: 'PO-9', refSource: 'edited', type: 'bulk', typeSource: 'edited', dueDate: due, dueSource: 'edited', lineCount: 3 });
    expect(e.lines[2]).toMatchObject({ raw: '', item: 'Ring Stand', qty: 6, sure: true, note: 'added on call' });
    // a hand-made line can be removed again
    e = (await farm.patch(`/whatsapp/drafts/${d.id}`, { removeLineIds: [e.lines[2].id] }).expect(200)).body;
    expect(e.lineCount).toBe(2);

    await farm.patch(`/whatsapp/drafts/${d.id}`, { dueDate: plus(today, -1) }).expect(400);
    await farm.patch(`/whatsapp/drafts/${d.id}`, { dueDate: '2026-02-31' }).expect(400);
    await farm.patch(`/whatsapp/drafts/${d.id}`, { dueDate: 'soon' }).expect(400);
    await farm.patch(`/whatsapp/drafts/${d.id}`, { type: 'huge' }).expect(400);
    await farm.patch('/whatsapp/drafts/nope', { ref: 'x' }).expect(404);

    const done = (await farm.post(`/whatsapp/drafts/${d.id}/approve`).expect(201)).body;
    expect((await farm.get(`/orders/${done.order.id}`).expect(200)).body).toMatchObject({ ref: 'PO-9', client: 'Orbit Toys', type: 'bulk', dueDate: due, ordered: 30 });
  });

  it("uses the farm's own tag and default due days, and notes a due date in the past", async () => {
    const farm = await t.newFarm('Settings');
    const { client } = await seed(farm);
    await farm.patch('/settings/business', { whatsappTag: '#PO', dueDateDefaultDays: 10 }).expect(200);
    expect((await farm.get('/whatsapp/overview').expect(200)).body).toMatchObject({ tag: '#PO', dueDateDefaultDays: 10 });

    const old = await paste(farm, '#ORDER\nRing stand x 30', client.id);
    expect(old.outcome).toBe('no_tag');
    expect(old.message).toContain('#PO');
    const d = await pasteDraft(farm, '#po\nRing stand x 30', client.id);
    expect(d).toMatchObject({ dueDate: plus(today, 10), dueSource: 'default' });

    const past = await pasteDraft(farm, `#PO\ndue: ${short(plus(today, -3))}\nRing stand x 31`, client.id);
    expect(past).toMatchObject({ dueDate: plus(today, -3), dueSource: 'message' });
    expect(past.notes.join(' ')).toContain('before the order date');
    expect(past.blockers).toEqual(['The due date is before the order date']);
    await farm.post(`/whatsapp/drafts/${past.id}/approve`).expect(400);
    const fixed = (await farm.patch(`/whatsapp/drafts/${past.id}`, { dueDate: plus(today, 2) }).expect(200)).body;
    expect(fixed).toMatchObject({ blockers: [], notes: [] });

    // a header the app cannot read is reported, and the default is used
    const odd = await pasteDraft(farm, '#PO\ndue: soon\ntype: wholesale\nRing stand x 32', client.id);
    expect(odd).toMatchObject({ dueDate: plus(today, 10), dueSource: 'default', typeSource: 'default' });
    expect(odd.notes).toHaveLength(2);
  });

  it('prepares the text without a send link when no contact has opted in', async () => {
    const farm = await t.newFarm('OptIn');
    const { client } = await seed(farm, { optIn: false });
    const d = await pasteDraft(farm, '#ORDER\nRing stand x 30', client.id);
    const done = (await farm.post(`/whatsapp/drafts/${d.id}/approve`).expect(201)).body;
    expect(done.confirmation).toMatchObject({ waLink: null, phone: '', whatsappOptIn: false, status: 'prepared' });
    expect(done.confirmation.reason).toContain('opt-in');
    expect(done.confirmation.text.startsWith('Hi Orbit Toys, your order #1 is confirmed.')).toBe(true);

    // a client with no contact at all
    const bare = (await farm.post('/clients', { name: 'Kite Kids' }).expect(201)).body;
    const d2 = await pasteDraft(farm, '#ORDER\nRing stand x 3', bare.id);
    const done2 = (await farm.post(`/whatsapp/drafts/${d2.id}/approve`).expect(201)).body;
    expect(done2.confirmation.waLink).toBeNull();
    expect(done2.confirmation.reason).toContain('has no contact yet');

    // nothing calls the API sender, and it refuses if anything did
    await expect(t.app.get(WhatsappSender).sendTemplate({ tenantId: farm.tenantId, to: '919876543210', template: 'order_confirmed', params: [] })).rejects.toThrow(/not connected/);
  });

  it('#ADD adds lines to an open order of the client; #STATUS returns the status text and changes nothing', async () => {
    const farm = await t.newFarm('Commands');
    const { client, ring, clip } = await seed(farm);
    const noOrder = await paste(farm, '#ADD Orbit Toys\nCable clip 10');
    expect(noOrder.outcome).toBe('no_open_order');
    expect((await paste(farm, '#ADD\nCable clip 10')).outcome).toBe('no_client');
    expect((await paste(farm, '#STATUS')).outcome).toBe('no_client');
    expect((await paste(farm, '#STATUS Orbit Toys')).outcome).toBe('no_open_order');

    const first = (await farm.post('/orders', { clientId: client.id, ref: 'PO-1', lines: [{ itemId: ring.id, qty: 30 }] }).expect(201)).body;
    const second = (await farm.post('/orders', { clientId: client.id, ref: 'PO-2', lines: [{ itemId: ring.id, qty: 5 }] }).expect(201)).body;

    // #STATUS: read-only, the Orders module's own share text
    const status = await paste(farm, '#STATUS Orbit Toys\nref: PO-1');
    expect(status.outcome).toBe('status');
    expect(status.share).toMatchObject({ orderId: first.id, ref: 'PO-1', contactName: 'Priya Shah' });
    expect(status.share.text).toBe((await farm.get(`/orders/${first.id}/share`).expect(200)).body.text);
    expect((await paste(farm, '#STATUS', client.id)).share.orderId).toBe(second.id); // the latest open order
    expect((await farm.get('/whatsapp/drafts').expect(200)).body).toEqual([]);
    expect((await paste(farm, '#ADD Orbit Toys\nref: PO-77\nCable clip 10')).outcome).toBe('no_open_order');

    // #ADD by reference
    const res = await paste(farm, '#ADD Orbit Toys\nref: PO-1\nCable clip 10\nRing stand 2');
    expect(res.outcome).toBe('draft');
    const d = await draftOf(farm, res.draftId);
    expect(d).toMatchObject({ command: 'add', ref: 'PO-1', targetOrder: { id: first.id, ref: 'PO-1' }, dueDate: first.dueDate });
    // the order's own pieces are not reported as a duplicate of themselves
    expect(d.duplicateWarnings.every((w: { orderId: string }) => w.orderId !== first.id)).toBe(true);
    await farm.patch(`/whatsapp/drafts/${d.id}`, { ref: 'PO-2' }).expect(400);
    const other = (await farm.post('/clients', { name: 'Kite Kids' }).expect(201)).body;
    await farm.patch(`/whatsapp/drafts/${d.id}`, { clientId: other.id }).expect(400);

    const done = (await farm.post(`/whatsapp/drafts/${d.id}/approve`).expect(201)).body;
    expect(done.order).toMatchObject({ id: first.id, ref: 'PO-1' });
    expect(done.confirmation.text).toContain('we have added these to your order PO-1:');
    const order = (await farm.get(`/orders/${first.id}`).expect(200)).body;
    expect(order.lines.map((l: { itemId: string; qty: number }) => [l.itemId, l.qty])).toEqual([[ring.id, 30], [clip.id, 10], [ring.id, 2]]);
    expect(order).toMatchObject({ ordered: 42, source: 'manual' });
    // no new order was made
    expect((await farm.get('/orders').expect(200)).body.orders).toHaveLength(2);
  });

  it('only the owner and managers may see or use WhatsApp drafts', async () => {
    const farm = await t.newFarm('Roles');
    const { client } = await seed(farm);
    const manager = await farm.member('manager');
    const d = await pasteDraft(farm, '#ORDER\nRing stand x 30\nMoon lamp 2', client.id);

    for (const role of ['operator', 'packer', 'accountant'] as const) {
      const m = await farm.member(role);
      await m.get('/whatsapp/overview').expect(403);
      await m.get('/whatsapp/drafts').expect(403);
      await m.get(`/whatsapp/drafts/${d.id}`).expect(403);
      await m.post('/whatsapp/preview', { text: '#ORDER\nRing stand x 1', clientId: client.id }).expect(403);
      await m.post('/whatsapp/intake', { text: '#ORDER\nRing stand x 1', clientId: client.id }).expect(403);
      await m.patch(`/whatsapp/drafts/${d.id}`, { ref: 'x' }).expect(403);
      await m.post(`/whatsapp/drafts/${d.id}/approve`).expect(403);
      await m.post(`/whatsapp/drafts/${d.id}/reject`, { reason: 'test' }).expect(403);
      await m.post(`/whatsapp/messages/${d.message.id}/mark-sent`).expect(403);
    }
    await t.http().get('/api/whatsapp/drafts').expect(401);
    await (await t.superAdmin()).get('/whatsapp/drafts').expect(403);

    // a manager can do everything
    await manager.get('/whatsapp/overview').expect(200);
    expect((await manager.get('/whatsapp/drafts').expect(200)).body).toHaveLength(1);
    await manager.post('/whatsapp/preview', { text: '#ORDER\nRing stand x 1', clientId: client.id }).expect(200);
    const mine = (await manager.post('/whatsapp/intake', { text: '#ORDER\nRing stand x 1', clientId: client.id }).expect(201)).body;
    await manager.post(`/whatsapp/drafts/${mine.draftId}/reject`, { reason: 'test' }).expect(201);
    await manager.patch(`/whatsapp/drafts/${d.id}`, { lines: [{ id: d.lines[1].id, action: 'leave_out' }] }).expect(200);
    const done = (await manager.post(`/whatsapp/drafts/${d.id}/approve`).expect(201)).body;
    expect(done.approvedBy).toContain('manager');
    await manager.post(`/whatsapp/messages/${done.confirmation.messageId}/mark-sent`).expect(201);
  });

  it('is refused when the module is switched off, and approval needs Orders', async () => {
    const farm = await t.newFarm('Gate');
    const { client } = await seed(farm);
    const d = await pasteDraft(farm, '#ORDER\nRing stand x 30', client.id);
    const admin = await t.superAdmin();
    const all = (await farm.get('/auth/me')).body.tenant.modules as string[];

    await admin.patch(`/admin/tenants/${farm.tenantId}`, { modules: all.filter((m) => m !== 'whatsapp') }).expect(200);
    await farm.get('/whatsapp/overview').expect(403);
    await farm.get('/whatsapp/drafts').expect(403);
    await farm.get(`/whatsapp/drafts/${d.id}`).expect(403);
    await farm.post('/whatsapp/preview', { text: '#ORDER\nRing stand x 1', clientId: client.id }).expect(403);
    await farm.post('/whatsapp/intake', { text: '#ORDER\nRing stand x 1', clientId: client.id }).expect(403);
    await farm.patch(`/whatsapp/drafts/${d.id}`, { ref: 'x' }).expect(403);
    await farm.post(`/whatsapp/drafts/${d.id}/approve`).expect(403);
    await farm.post(`/whatsapp/drafts/${d.id}/reject`, { reason: 'test' }).expect(403);

    // WhatsApp on, Orders off: drafts can be read, but an order cannot be made
    await admin.patch(`/admin/tenants/${farm.tenantId}`, { modules: all.filter((m) => m !== 'orders') }).expect(200);
    await farm.get(`/whatsapp/drafts/${d.id}`).expect(200);
    await farm.post(`/whatsapp/drafts/${d.id}/approve`).expect(403);
    expect((await draftOf(farm, d.id)).status).toBe('pending');

    await admin.patch(`/admin/tenants/${farm.tenantId}`, { modules: all }).expect(200);
    await farm.post(`/whatsapp/drafts/${d.id}/approve`).expect(201);
  });

  it("keeps one farm's drafts, messages, clients and items away from another", async () => {
    const a = await t.newFarm('A');
    const b = await t.newFarm('B');
    const sa = await seed(a);
    await b.post('/items', { name: 'Ring Stand' }).expect(201);
    const d = await pasteDraft(a, '#ORDER Orbit Toys\nRing stand x 30\nMoon lamp 2');

    expect((await b.get('/whatsapp/drafts').expect(200)).body).toEqual([]);
    expect((await b.get('/whatsapp/overview').expect(200)).body.kpis).toMatchObject({ pending: 0, linesNeedingDecision: 0 });
    await b.get(`/whatsapp/drafts/${d.id}`).expect(404);
    await b.patch(`/whatsapp/drafts/${d.id}`, { ref: 'x' }).expect(404);
    await b.post(`/whatsapp/drafts/${d.id}/approve`).expect(404);
    await b.post(`/whatsapp/drafts/${d.id}/reject`, { reason: 'test' }).expect(404);
    await b.post(`/whatsapp/messages/${d.message.id}/mark-sent`).expect(404);
    // A's client is unknown to B: by id and by name
    await b.post('/whatsapp/intake', { text: '#ORDER\nRing stand x 1', clientId: sa.client.id }).expect(404);
    const named = await paste(b, '#ORDER Orbit Toys\nRing stand x 30\nMoon lamp 2');
    expect(named.outcome).toBe('draft'); // not "already": the other farm's message does not count
    const bd = await draftOf(b, named.draftId);
    expect(bd).toMatchObject({ clientId: null, clientNameRaw: 'Orbit Toys' });
    // A's items cannot be put on B's draft, nor B's draft given A's client
    await b.patch(`/whatsapp/drafts/${bd.id}`, { lines: [{ id: bd.lines[1].id, itemId: sa.ring.id }] }).expect(404);
    await b.patch(`/whatsapp/drafts/${bd.id}`, { clientId: sa.client.id }).expect(404);
    // A is untouched
    expect((await a.get('/whatsapp/drafts').expect(200)).body.map((r: { id: string }) => r.id)).toEqual([d.id]);
    expect((await draftOf(a, d.id)).status).toBe('pending');
  });

  it('gives the dashboard its numbers', async () => {
    const farm = await t.newFarm('Summary');
    const { client } = await seed(farm);
    const summary = t.app.get(WhatsappSummaryService, { strict: false });
    expect(await summary.forTenant(farm.tenantId)).toEqual({ pendingDrafts: 0, unknownItemDrafts: 0, unmatched: 0, connected: false });

    const clean = await pasteDraft(farm, '#ORDER\nRing stand x 30', client.id);
    const unknown = await pasteDraft(farm, '#ORDER\nMoon lamp 2\nGlow orb 3', client.id);
    await pasteDraft(farm, '#ORDER\nStar map 1', client.id);
    expect(await summary.forTenant(farm.tenantId)).toEqual({ pendingDrafts: 3, unknownItemDrafts: 2, unmatched: 0, connected: false });
    expect(await summary.forTenant(new Types.ObjectId(farm.tenantId))).toEqual({ pendingDrafts: 3, unknownItemDrafts: 2, unmatched: 0, connected: false });

    // leaving the unknown lines out, approving and rejecting all move the numbers
    await farm.patch(`/whatsapp/drafts/${unknown.id}`, { lines: [{ id: unknown.lines[0].id, action: 'leave_out' }] }).expect(200);
    expect((await summary.forTenant(farm.tenantId)).unknownItemDrafts).toBe(2);
    await farm.patch(`/whatsapp/drafts/${unknown.id}`, { lines: [{ id: unknown.lines[1].id, action: 'new_item' }] }).expect(200);
    expect(await summary.forTenant(farm.tenantId)).toEqual({ pendingDrafts: 3, unknownItemDrafts: 1, unmatched: 0, connected: false });
    await farm.post(`/whatsapp/drafts/${clean.id}/approve`).expect(201);
    await farm.post(`/whatsapp/drafts/${unknown.id}/reject`, { reason: 'not_an_order' }).expect(201);
    expect(await summary.forTenant(farm.tenantId)).toEqual({ pendingDrafts: 1, unknownItemDrafts: 1, unmatched: 0, connected: false });

    const o = (await farm.get('/whatsapp/overview').expect(200)).body;
    expect(o.kpis).toEqual({ pending: 1, linesNeedingDecision: 1, approvedThisWeek: 1, rejected: 1 });
    expect(o.connection).toEqual({ mode: 'paste', connected: false, receivingNumber: null, webhookConfigured: false });
  });

  /* ---------------------------------------------------------------- */
  /* The Cloud API webhook: fully built, inert until configured.       */
  /* ---------------------------------------------------------------- */

  describe('webhook', () => {
    const SECRET = 'meta-app-secret-for-tests';
    const TOKEN = 'verify-token-for-tests';
    let seqId = 0;
    const waId = () => `wamid.TEST${Date.now()}${++seqId}`;
    const hook = () => request(raw.getHttpServer());
    const payload = (phoneNumberId: string, value: object) => ({
      object: 'whatsapp_business_account',
      entry: [{ id: 'WABA-1', changes: [{ field: 'messages', value: { messaging_product: 'whatsapp', metadata: { display_phone_number: '912000000000', phone_number_id: phoneNumberId }, ...value } }] }],
    });
    const text = (id: string, from: string, body: string, context?: object) => ({ from, id, timestamp: String(Math.floor(Date.now() / 1000)), type: 'text', text: { body }, ...(context ? { context } : {}) });
    /** Posts the exact bytes that were signed, as Meta does. */
    const send = (body: object, secret = SECRET) => {
      const bytes = JSON.stringify(body);
      return hook().post('/api/whatsapp/webhook').set('Content-Type', 'application/json').set('X-Hub-Signature-256', signBody(bytes, secret)).send(bytes);
    };
    const connect = (farm: Farm, phoneNumberId: string) =>
      t.app.get(WhatsappWebhookService, { strict: false }).registerConnectionInternal({ tenantId: farm.tenantId, phoneNumberId, wabaId: 'WABA-1', displayPhone: '+91 20000 00000' });

    afterEach(() => {
      delete process.env.WHATSAPP_VERIFY_TOKEN;
      delete process.env.WHATSAPP_APP_SECRET;
    });

    it('answers the verification challenge only with the configured token', async () => {
      const q = (token: string, mode = 'subscribe') => hook().get('/api/whatsapp/webhook').query({ 'hub.mode': mode, 'hub.verify_token': token, 'hub.challenge': '1158201444' });
      // not configured: refused whatever is sent
      await q(TOKEN).expect(403);
      await q('').expect(403);
      await q('undefined').expect(403);
      process.env.WHATSAPP_VERIFY_TOKEN = TOKEN;
      const ok = await q(TOKEN).expect(200);
      expect(ok.text).toBe('1158201444');
      await q('wrong-token').expect(403);
      await q(TOKEN, 'unsubscribe').expect(403);
      await hook().get('/api/whatsapp/webhook').expect(403);
      // a public route: no bearer token involved, and the same on the app without rawBody
      const plain = await t.http().get('/api/whatsapp/webhook').query({ 'hub.mode': 'subscribe', 'hub.verify_token': TOKEN, 'hub.challenge': 'abc' }).expect(200);
      expect(plain.text).toBe('abc');
    });

    it('refuses every POST without the app secret, a valid signature, or the raw body', async () => {
      const farm = await t.newFarm('Hook0');
      await seed(farm);
      await connect(farm, 'PN-UNSIGNED');
      const body = payload('PN-UNSIGNED', { messages: [text(waId(), '919876543210', '#ORDER\nRing stand x 30')] });
      const drafts = () => model('OrderDraft').countDocuments({ tenantId: new Types.ObjectId(farm.tenantId) });

      // secret not set: inert, even with a signature made from an empty secret
      await send(body).expect(403);
      await send(body, '').expect(403);
      process.env.WHATSAPP_APP_SECRET = SECRET;
      // no header, a wrong secret, a tampered body
      await hook().post('/api/whatsapp/webhook').send(body).expect(403);
      await send(body, 'someone-elses-secret').expect(403);
      const bytes = JSON.stringify(body);
      await hook().post('/api/whatsapp/webhook').set('Content-Type', 'application/json').set('X-Hub-Signature-256', signBody(bytes, SECRET)).send(bytes.replace('x 30', 'x 99')).expect(403);
      expect(await drafts()).toBe(0);
      expect(await model('WhatsappMessage').countDocuments({ tenantId: new Types.ObjectId(farm.tenantId) })).toBe(0);

      // the same bytes, properly signed, go through
      const ok = await send(body).expect(200);
      expect(ok.body).toEqual({ stored: 1, repeated: 0, drafts: 1, ignored: 0 });
      expect(await drafts()).toBe(1);
    });

    it('takes a signed webhook body up to 3 MB, and keeps the small limit on every other route', async () => {
      process.env.WHATSAPP_APP_SECRET = SECRET;
      const farm = await t.newFarm('HookBig');
      await seed(farm);
      await connect(farm, 'PN-BIG');
      // the harness app (t) is set up the way main.ts sets up production
      const post = (bytes: string, signed = bytes) =>
        t.http().post('/api/whatsapp/webhook').set('Content-Type', 'application/json').set('X-Hub-Signature-256', signBody(signed, SECRET)).send(bytes);
      /** About `size` bytes, with characters whose exact bytes matter to the signature. */
      const sized = (size: number) =>
        JSON.stringify({ ...payload('PN-BIG', { messages: [text(waId(), '919876543210', '#ORDER\nRing stand x 30')] }), padding: 'é/'.repeat(size / 3) });

      const big = sized(1_500_000);
      expect(Buffer.byteLength(big)).toBeGreaterThan(1_400_000);
      expect((await post(big).expect(200)).body).toEqual({ stored: 1, repeated: 0, drafts: 1, ignored: 0 });
      // the signature is still checked against the exact bytes
      await post(big, `${big} `).expect(403);
      // over 3 MB is refused
      await post(sized(3_300_000)).expect(413);
      // elsewhere the default limit stands, signed in or not
      await farm.post('/whatsapp/preview', { text: '#ORDER', padding: 'x'.repeat(150_000) }).expect(413);
      await t.http().post('/api/auth/login').send({ email: 'a@test.local', password: 'x'.repeat(150_000) }).expect(413);
    });

    it('routes by phone number id, saves each message once, and drafts only tagged messages', async () => {
      process.env.WHATSAPP_APP_SECRET = SECRET;
      const a = await t.newFarm('HookA');
      const b = await t.newFarm('HookB');
      const sa = await seed(a);
      await seed(b);
      await connect(a, 'PN-A');
      await connect(b, 'PN-B');
      const tid = (f: Farm) => new Types.ObjectId(f.tenantId);

      // plain chat from the client: saved, no draft (no tag, no action)
      const chatId = waId();
      const list = 'Desk Dragon blk 40 pcs\nRing stand 30\ndue: ' + short(plus(today, 6));
      expect((await send(payload('PN-A', { contacts: [{ profile: { name: 'Priya' }, wa_id: '919876543210' }], messages: [text(chatId, '919876543210', list)] })).expect(200)).body)
        .toEqual({ stored: 1, repeated: 0, drafts: 0, ignored: 0 });
      expect(await model('OrderDraft').countDocuments({ tenantId: tid(a) })).toBe(0);
      const saved = await model('WhatsappMessage').findOne({ tenantId: tid(a), waMessageId: chatId }).lean();
      expect(saved).toMatchObject({ direction: 'in', via: 'webhook', status: 'received', body: list, fromPhone: '919876543210', chatType: 'direct' });
      expect(String(saved.clientId)).toBe(sa.client.id); // the chat contact's client

      // route A: the farm replies to that list with just the tag (an echo from the WhatsApp Business app)
      const replyId = waId();
      const reply = payload('PN-A', { message_echoes: [{ ...text(replyId, '912000000000', '#ORDER', { from: '919876543210', id: chatId }), to: '919876543210' }] });
      expect((await send(reply).expect(200)).body).toEqual({ stored: 1, repeated: 0, drafts: 1, ignored: 0 });
      const [row] = (await a.get('/whatsapp/drafts').expect(200)).body;
      const d = await draftOf(a, row.id);
      expect(d).toMatchObject({ route: 'reply', via: 'webhook', clientId: sa.client.id, clientSource: 'chat', dueDate: plus(today, 6), dueSource: 'message', quotedBody: list });
      expect(d.message).toMatchObject({ body: '#ORDER', direction: 'out', via: 'webhook' });
      expect(d.lines.map(brief)).toEqual([['Desk Dragon', 'Black', 40, true], ['Ring Stand', '', 30, true]]);

      // Meta delivers the same call again: nothing new
      expect((await send(reply).expect(200)).body).toEqual({ stored: 0, repeated: 1, drafts: 0, ignored: 0 });
      // the farm tags the same client message a second time: already a draft, nothing new
      const reply2 = payload('PN-A', { message_echoes: [{ ...text(waId(), '912000000000', '#ORDER', { from: '919876543210', id: chatId }), to: '919876543210' }] });
      expect((await send(reply2).expect(200)).body).toEqual({ stored: 1, repeated: 0, drafts: 0, ignored: 0 });
      expect(await model('OrderDraft').countDocuments({ tenantId: tid(a) })).toBe(1);

      // route C: anyone forwards a list with the tag and the client's name
      const fwd = payload('PN-A', { messages: [text(waId(), '919000000001', '#ORDER Orbit Toys\nCable clip 10', { forwarded: true })] });
      expect((await send(fwd).expect(200)).body).toMatchObject({ stored: 1, drafts: 1 });
      const rows = (await a.get('/whatsapp/drafts').expect(200)).body;
      expect(rows).toHaveLength(2);
      expect(rows[1]).toMatchObject({ route: 'forward', client: 'Orbit Toys', via: 'webhook', createdBy: '' });

      // farm B got none of it, and A's message id can be reused under B's number without clashing
      expect((await b.get('/whatsapp/drafts').expect(200)).body).toEqual([]);
      expect(await model('WhatsappMessage').countDocuments({ tenantId: tid(b) })).toBe(0);
      expect((await send(payload('PN-B', { messages: [text(chatId, '919876543210', '#ORDER\nRing stand x 3')] })).expect(200)).body).toEqual({ stored: 1, repeated: 0, drafts: 1, ignored: 0 });
      expect((await b.get('/whatsapp/drafts').expect(200)).body).toHaveLength(1);
      expect(await model('OrderDraft').countDocuments({ tenantId: tid(a) })).toBe(2);

      // a number nobody connected, a farm with the module off, another kind of object, media: all ignored
      expect((await send(payload('PN-NOBODY', { messages: [text(waId(), '919876543210', '#ORDER\nRing stand x 3')] })).expect(200)).body).toEqual({ stored: 0, repeated: 0, drafts: 0, ignored: 1 });
      expect((await send({ object: 'page', entry: [] }).expect(200)).body).toEqual({ stored: 0, repeated: 0, drafts: 0, ignored: 0 });
      expect((await send(payload('PN-A', { messages: [{ from: '919876543210', id: waId(), timestamp: '1', type: 'image', image: { id: 'x' } }] })).expect(200)).body).toEqual({ stored: 0, repeated: 0, drafts: 0, ignored: 0 });
      const admin = await t.superAdmin();
      const all = (await b.get('/auth/me')).body.tenant.modules as string[];
      await admin.patch(`/admin/tenants/${b.tenantId}`, { modules: all.filter((m) => m !== 'whatsapp') }).expect(200);
      expect((await send(payload('PN-B', { messages: [text(waId(), '919876543210', '#ORDER\nRing stand x 4')] })).expect(200)).body).toEqual({ stored: 0, repeated: 0, drafts: 0, ignored: 1 });

      // a webhook draft is approved like any other
      const done = (await a.post(`/whatsapp/drafts/${d.id}/approve`).expect(201)).body;
      expect((await a.get('/orders').expect(200)).body.orders[0]).toMatchObject({ id: done.order.id, source: 'whatsapp', ordered: 70 });
      // a connected number still does not make the app able to send
      expect((await a.get('/whatsapp/overview').expect(200)).body.connection).toMatchObject({ mode: 'paste', connected: false, receivingNumber: '+91 20000 00000' });
    });
  });
});
