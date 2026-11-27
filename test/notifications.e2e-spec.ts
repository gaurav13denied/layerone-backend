import { getModelToken } from '@nestjs/mongoose';
import type { Model } from 'mongoose';
import { Types } from 'mongoose';
import { NotificationsEngine } from '../src/notifications/notifications.engine.js';
import { NOT_IMPLEMENTED, RULES } from '../src/notifications/notifications.rules.js';
import { PrintingService } from '../src/plan/plan.printing.js';
import { bootApp } from './helpers.js';

type Harness = Awaited<ReturnType<typeof bootApp>>;
type Farm = Awaited<ReturnType<Harness['newFarm']>>;

const DAY = 864e5;
const MIN = 60_000;
const plus = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);
/** Minutes since midnight in the farm's time zone. */
function farmMinute(at: Date) {
  const [h, m] = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(at).split(':').map(Number);
  return h * 60 + m;
}

interface Row { _id: Types.ObjectId; type: string; area: string; level: string; title: string; detail: string; recordType: string; recordId: string; audienceRoles: string[]; resolvedAt: Date | null; snoozedUntil: Date | null; dismissedBy: unknown }

/**
 * The notification rules engine. Fixtures go through the real API; the engine
 * is run with `runFor` (the same call the dashboard and the 15-minute job make).
 * For each rule: it opens when the condition is true, appears once, and
 * resolves itself when the cause is fixed.
 */
describe('notification rules engine', () => {
  let t: Harness;
  let engine: NotificationsEngine;
  let printing: PrintingService;
  let today: string;
  let week: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const model = (name: string) => t.app.get<Model<any>>(getModelToken(name), { strict: false });
  const oid = (id: string) => new Types.ObjectId(id);

  beforeAll(async () => {
    t = await bootApp();
    engine = t.app.get(NotificationsEngine, { strict: false });
    printing = t.app.get(PrintingService, { strict: false });
    const probe = await t.newFarm('Probe');
    today = (await probe.get('/orders/meta').expect(200)).body.today;
    week = (await probe.get('/plan').expect(200)).body.week;
  }, 120_000);
  afterAll(async () => { await t.close(); });

  /* ---------- helpers ---------- */
  const run = (farm: Farm, now?: Date) => engine.runFor(farm.tenantId, now);
  /** Open notifications of a farm, straight from the collection. */
  const open = async (farm: Farm, type?: string): Promise<Row[]> =>
    model('Notification').find({ tenantId: oid(farm.tenantId), resolvedAt: null, ...(type ? { type } : {}) }).sort({ createdAt: 1 }).lean();
  /** Runs the rules twice (the second run must change nothing) and returns the open rows of one type. */
  async function check(farm: Farm, type: string, now?: Date): Promise<Row[]> {
    const first = await run(farm, now);
    expect(first.failed).toEqual([]);
    const before = await open(farm);
    const second = await run(farm, now);
    expect(second).toMatchObject({ opened: 0, resolved: 0, failed: [] });
    const after = await open(farm);
    expect(after.map((n) => String(n._id))).toEqual(before.map((n) => String(n._id))); // appears once
    return after.filter((n) => n.type === type);
  }
  /** What a signed-in person sees. */
  const seen = async (who: Pick<Farm, 'get'>): Promise<{ id: string; type: string; area: string; level: string; title: string; detail: string; href: string }[]> =>
    (await who.get('/dashboard').expect(200)).body.notifications;

  /** A farm with its state set, one client with GST details and one item. */
  async function base(name: string, clientExtra: object = {}) {
    const farm = await t.newFarm(name);
    await farm.patch('/settings/business', { state: 'Maharashtra' }).expect(200);
    const main = (await farm.get('/settings').expect(200)).body.locations[0];
    const client = (await farm.post('/clients', { name: 'Orbit Toys', gstin: '27AAACO1234A1Z9', state: 'Maharashtra', ...clientExtra }).expect(201)).body;
    const ring = (await farm.post('/items', { name: 'Ring Stand' }).expect(201)).body;
    return { farm, main, client, ring };
  }
  const mkOrder = async (farm: Farm, clientId: string, itemId: string, qty: number, extra: object = {}) =>
    (await farm.post('/orders', { clientId, dueDate: plus(today, 20), lines: [{ itemId, qty }], ...extra }).expect(201)).body;
  const harvest = (farm: Farm, lineId: string, body: object) => farm.post(`/order-lines/${lineId}/harvests`, body).expect(201);
  const setModules = async (farm: Farm, modules: string[]) => {
    const admin = await t.superAdmin();
    await admin.patch(`/admin/tenants/${farm.tenantId}`, { modules }).expect(200);
  };
  const ALL = ['crm', 'orders', 'whatsapp', 'online_orders', 'plan', 'printing', 'calendar', 'filament', 'delivery', 'billing', 'reports'];

  /* ====================== the catalogue ====================== */

  it('has one rule for every row of the catalogue', () => {
    expect(RULES.map((r) => `${r.area}/${r.type}/${r.level}`).sort()).toEqual([
      'billing/bill_overdue/attention',
      'billing/bill_part_paid/attention',
      'billing/bill_ready/attention',
      'billing/price_missing/urgent',
      'crm/billing_details_missing/attention',
      'crm/follow_up_due/info',
      'delivery/awb_missing/attention',
      'delivery/parcel_late/attention',
      'delivery/parcel_returned/urgent',
      'delivery/tracking_not_sent/attention',
      'filament/buy_now/urgent',
      'filament/count_mismatch/attention',
      'filament/count_overdue/attention',
      'filament/plan_short/attention',
      'filament/supplier_bill_not_confirmed/info',
      'orders/due_soon/attention',
      'orders/item_not_recognised/attention',
      'orders/overdue/urgent',
      'orders/whatsapp_draft/info',
      'plan/doesnt_fit/attention',
      'plan/order_at_risk/urgent',
      'plan/order_not_on_plan/urgent',
      'plan/plan_not_published/attention',
      'printing/harvest_not_confirmed/attention',
      'printing/print_failed/urgent',
      'printing/printer_offline/attention',
      'printing/ready_to_harvest/attention',
      'printing/unknown_file_name/attention',
      'printing/weekly_review_pending/info',
      'reports/weekly_digest/info',
      'shop/dispatch_today/attention',
      'shop/low_shelf_stock/attention',
      'whatsapp/whatsapp_connection_error/urgent',
      'whatsapp/whatsapp_unmatched/attention',
    ]);
    expect(new Set(RULES.map((r) => r.type)).size).toBe(RULES.length);
    for (const r of RULES) {
      expect(r.audienceRoles).toContain('tenant_admin');
      expect(r.modules.length).toBeGreaterThan(0);
      // CRM rows open the client page; every other screen takes the record as a query string
      expect(r.href('abc')).toMatch(r.area === 'crm' ? /^\/app\/crm\/abc$/ : /^\/app\/[a-z-]+\?/);
    }
    expect(NOT_IMPLEMENTED).toEqual([]);
  });

  it('keeps one open row per condition with a unique index', async () => {
    const indexes = await model('Notification').collection.indexes();
    const unique = indexes.find((i) => i.name === 'one_open_per_condition');
    expect(unique).toMatchObject({ key: { tenantId: 1, type: 1, recordId: 1 }, unique: true, partialFilterExpression: { resolvedAt: null } });
  });

  /* ====================== Orders ====================== */

  it('orders: due soon and overdue open, follow the threshold in Settings, and resolve', async () => {
    const { farm, client, ring } = await base('Orders');
    const soon = await mkOrder(farm, client.id, ring.id, 10, { ref: 'SOON', dueDate: plus(today, 2) });
    const later = await mkOrder(farm, client.id, ring.id, 10, { ref: 'LATER', dueDate: plus(today, 4) });
    const late = await mkOrder(farm, client.id, ring.id, 6, { ref: 'LATE', orderDate: plus(today, -6), dueDate: plus(today, -3) });

    let due = await check(farm, 'due_soon');
    expect(due.map((n) => n.recordId)).toEqual([soon.id]);
    expect(due[0]).toMatchObject({ area: 'orders', level: 'attention', recordType: 'order', title: 'Orbit Toys SOON is due in 2 days', detail: '0 of 10 pieces printed' });
    let over = await check(farm, 'overdue');
    expect(over.map((n) => n.recordId)).toEqual([late.id]);
    expect(over[0]).toMatchObject({ area: 'orders', level: 'urgent', title: 'Orbit Toys LATE is 3 days overdue' });
    expect(over[0].detail).toContain('0 of 6 pieces delivered');

    // the wording follows the record, on the same row
    await harvest(farm, soon.lines[0].id, { good: 4 });
    const updated = await check(farm, 'due_soon');
    expect(updated).toHaveLength(1);
    expect(String(updated[0]._id)).toBe(String(due[0]._id));
    expect(updated[0].detail).toBe('4 of 10 pieces printed');

    // the threshold is the farm's own setting
    await farm.patch('/settings/business', { dueSoonDays: 5 }).expect(200);
    due = await check(farm, 'due_soon');
    expect(due.map((n) => n.recordId).sort()).toEqual([soon.id, later.id].sort());
    await farm.patch('/settings/business', { dueSoonDays: 2 }).expect(200);
    expect((await check(farm, 'due_soon')).map((n) => n.recordId)).toEqual([soon.id]);

    // fixed: fully printed is no longer "due soon"; a new due date is no longer overdue
    await harvest(farm, soon.lines[0].id, { good: 6 });
    expect(await check(farm, 'due_soon')).toEqual([]);
    await farm.patch(`/orders/${late.id}`, { dueDate: plus(today, 9) }).expect(200);
    over = await check(farm, 'overdue');
    expect(over).toEqual([]);
    const closed = await model('Notification').find({ tenantId: oid(farm.tenantId), type: { $in: ['due_soon', 'overdue'] } }).lean();
    expect(closed.every((n: Row) => n.resolvedAt !== null)).toBe(true);
  });

  it('orders: a WhatsApp draft waiting, and an item the catalog does not know', async () => {
    const { farm, client } = await base('Drafts');
    const clean = (await farm.post('/whatsapp/intake', { text: '#ORDER\nRing Stand 12', clientId: client.id }).expect(201)).body;
    const messy = (await farm.post('/whatsapp/intake', { text: '#ORDER\nRing Stand 5\nKeychain 20', clientId: client.id }).expect(201)).body;
    expect([clean.outcome, messy.outcome]).toEqual(['draft', 'draft']);

    const waiting = await check(farm, 'whatsapp_draft');
    expect(waiting.map((n) => n.recordId).sort()).toEqual([clean.draftId, messy.draftId].sort());
    expect(waiting[0]).toMatchObject({ area: 'orders', level: 'info', recordType: 'draft', title: 'WhatsApp draft waiting' });
    expect(waiting.find((n) => n.recordId === clean.draftId)!.detail).toBe('Orbit Toys · 1 line read from the message');
    const unknown = await check(farm, 'item_not_recognised');
    expect(unknown.map((n) => n.recordId)).toEqual([messy.draftId]);
    expect(unknown[0]).toMatchObject({ level: 'attention', title: '1 item not recognised in the draft from Orbit Toys', detail: 'Keychain' });

    await farm.post(`/whatsapp/drafts/${messy.draftId}/reject`, { reason: 'test' }).expect(201);
    expect(await check(farm, 'item_not_recognised')).toEqual([]);
    expect((await check(farm, 'whatsapp_draft')).map((n) => n.recordId)).toEqual([clean.draftId]);
    await farm.post(`/whatsapp/drafts/${clean.draftId}/reject`, { reason: 'test' }).expect(201);
    expect(await check(farm, 'whatsapp_draft')).toEqual([]);
  });

  /* ====================== CRM ====================== */

  it('crm: billing details missing once a parcel is delivered', async () => {
    const { farm, ring } = await base('Crm');
    const kala = (await farm.post('/clients', { name: 'Kala Gifts', state: 'Maharashtra' }).expect(201)).body; // no GSTIN
    const order = await mkOrder(farm, kala.id, ring.id, 5);
    expect(await check(farm, 'billing_details_missing')).toEqual([]); // nothing delivered yet
    await harvest(farm, order.lines[0].id, { good: 5 });
    await farm.post('/parcels', { clientId: kala.id, lines: [{ orderLineId: order.lines[0].id, qty: 5 }] }).expect(201); // local: delivered when logged

    const missing = await check(farm, 'billing_details_missing');
    expect(missing).toHaveLength(1);
    expect(missing[0]).toMatchObject({ area: 'crm', level: 'attention', recordType: 'client', recordId: kala.id, title: 'Kala Gifts has no GSTIN on file' });
    expect((await seen(farm)).find((n) => n.type === 'billing_details_missing')!.href).toBe(`/app/crm/${kala.id}`);

    await farm.patch(`/clients/${kala.id}`, { gstin: '27AAACK1234A1Z9' }).expect(200);
    expect(await check(farm, 'billing_details_missing')).toEqual([]);
  });

  /* ====================== Online orders ====================== */

  it('online orders: dispatch today and low shelf stock', async () => {
    const { farm, ring } = await base('Shop');
    const amazon = (await farm.post('/shop/channels', { kind: 'amazon', accountName: 'Main seller account' }).expect(201)).body;
    const listing = (await farm.post('/shop/listings', { channelId: amazon.id, sku: 'RING-1', itemId: ring.id, price: 249 }).expect(201)).body;
    const mk = async (externalId: string, dispatchBy: Date) =>
      (await farm.post('/shop/orders', { channelId: amazon.id, externalId, dispatchBy: dispatchBy.toISOString(), lines: [{ listingId: listing.id, qty: 2 }] }).expect(201)).body;
    const due = await mk('408-TODAY', new Date());
    const past = await mk('408-PAST', new Date(Date.now() - 2 * DAY));
    await mk('408-LATER', new Date(Date.now() + 3 * DAY));

    let dispatch = await check(farm, 'dispatch_today');
    expect(dispatch.map((n) => n.recordId).sort()).toEqual([due.id, past.id].sort());
    expect(dispatch.find((n) => n.recordId === due.id)).toMatchObject({ area: 'shop', level: 'attention', recordType: 'shopOrder', title: 'Amazon order 408-TODAY must dispatch today', detail: 'Not packed yet · 2 units' });
    expect(dispatch.find((n) => n.recordId === past.id)!.title).toBe('Amazon order 408-PAST is past its dispatch date');

    // shelf: minimum 10, 4 counted -> low; packing needs stock, so count first
    await farm.post('/shop/shelf/minimum', { itemId: ring.id, minStock: 10 }).expect(201);
    await farm.post('/shop/shelf/count', { itemId: ring.id, counted: 4 }).expect(201);
    const low = await check(farm, 'low_shelf_stock');
    expect(low).toHaveLength(1);
    expect(low[0]).toMatchObject({ area: 'shop', level: 'attention', recordType: 'shelf', title: 'Ring Stand is below its shelf minimum' });
    expect(low[0].recordId.startsWith(`${ring.id}||`)).toBe(true);
    expect(low[0].detail).toContain('4 on the shelf at Main · minimum 10');

    // packed orders are no longer waiting
    await farm.post(`/shop/orders/${due.id}/pack`, {}).expect(201);
    await farm.post(`/shop/orders/${past.id}/pack`, {}).expect(201);
    dispatch = await check(farm, 'dispatch_today');
    expect(dispatch).toEqual([]);
    // "no restock is planned": asking for a restock clears it, although the shelf is still low (now 0)
    expect(await check(farm, 'low_shelf_stock')).toHaveLength(1);
    await farm.post('/shop/shelf/restock', { itemId: ring.id }).expect(201);
    expect(await check(farm, 'low_shelf_stock')).toEqual([]);
  });

  /* ====================== Weekly plan ====================== */

  it('weekly plan: order not on the plan, plan not published, order at risk and work that does not fit', async () => {
    const { farm, client, ring } = await base('Plan');
    const cup = (await farm.post('/items', { name: 'Pen Cup' }).expect(201)).body; // no print profile
    await farm.put('/plan/profiles', { itemId: ring.id, piecesPerPlate: 12, minutesPerPlate: 60, gramsPerPiece: 20, filamentLine: { material: 'PLA', brand: 'PolyMax', colour: 'Black' } }).expect(200);
    const wednesday = new Date(Date.parse(`${plus(week, 2)}T08:00:00Z`)); // 13:30 farm time
    const mondayMorning = new Date(Date.parse(`${week}T03:30:00Z`)); // 09:00 farm time

    const order = await mkOrder(farm, client.id, ring.id, 24, { ref: 'PO-1' });
    // no printer yet: nothing could be planned, so "plan not published" stays quiet
    expect(await check(farm, 'plan_not_published', wednesday)).toEqual([]);
    await farm.post('/printers', { name: 'P1S-1', brand: 'Bambu Lab', model: 'P1S' }).expect(201);

    const missing = await check(farm, 'order_not_on_plan');
    expect(missing).toHaveLength(1);
    expect(missing[0]).toMatchObject({ area: 'plan', level: 'urgent', recordType: 'order', recordId: order.id, title: 'Orbit Toys PO-1 is not on the plan' });
    expect(missing[0].detail).toContain('24 pieces left to print');

    // Monday 09:00: too early. From Monday 12:00: open.
    expect(await check(farm, 'plan_not_published', mondayMorning)).toEqual([]);
    let unpublished = await check(farm, 'plan_not_published', wednesday);
    expect(unpublished).toHaveLength(1);
    expect(unpublished[0]).toMatchObject({ area: 'plan', level: 'attention', recordType: 'plan', recordId: week, title: "This week's plan is not published", detail: '1 open order waiting to be planned' });

    // a draft is still not a published plan
    const draft = (await farm.post('/plan/generate', {}).expect(201)).body;
    unpublished = await check(farm, 'plan_not_published', wednesday);
    expect(unpublished).toHaveLength(1);
    expect(unpublished[0].title).toBe("This week's plan is still a draft");
    expect(await check(farm, 'order_not_on_plan')).toHaveLength(1);

    await farm.post(`/plan/weeks/${draft.id}/publish`).expect(201);
    expect(await check(farm, 'plan_not_published', wednesday)).toEqual([]);
    expect(await check(farm, 'order_not_on_plan')).toEqual([]);
    expect(await check(farm, 'doesnt_fit')).toEqual([]);

    // an item with no print profile cannot be placed: it is left over, and its order is not on the plan
    const cups = await mkOrder(farm, client.id, cup.id, 8, { ref: 'PO-2' });
    const second = (await farm.post('/plan/generate', {}).expect(201)).body;
    expect(second.notFit).toBe(1);
    // a re-plan left as a draft
    const replan = await check(farm, 'plan_not_published', mondayMorning);
    expect(replan).toHaveLength(1);
    expect(replan[0].title).toBe('A re-plan is waiting as a draft');
    await farm.post(`/plan/weeks/${second.id}/publish`).expect(201);
    const left = await check(farm, 'doesnt_fit');
    expect(left).toHaveLength(1);
    expect(left[0]).toMatchObject({ area: 'plan', level: 'attention', recordType: 'plan', recordId: week, title: "1 item did not fit this week's plan" });
    expect(left[0].detail).toContain('Pen Cup ×8');
    expect((await check(farm, 'order_not_on_plan')).map((n) => n.recordId)).toEqual([cups.id]);

    // fixed: the profile is added and the plan made again
    await farm.put('/plan/profiles', { itemId: cup.id, piecesPerPlate: 4, minutesPerPlate: 60 }).expect(200);
    const third = (await farm.post('/plan/generate', {}).expect(201)).body;
    await farm.post(`/plan/weeks/${third.id}/publish`).expect(201);
    expect(await check(farm, 'doesnt_fit')).toEqual([]);
    expect(await check(farm, 'order_not_on_plan')).toEqual([]);

    // an order the plan cannot finish in time is at risk; cancelling it clears the notification
    const rush = await mkOrder(farm, client.id, ring.id, 6000, { ref: 'RUSH', dueDate: today });
    const fourth = (await farm.post('/plan/generate', {}).expect(201)).body;
    expect(fourth.atRisk).toBeGreaterThan(0);
    await farm.post(`/plan/weeks/${fourth.id}/publish`).expect(201);
    const risk = await check(farm, 'order_at_risk');
    expect(risk.map((n) => n.recordId)).toContain(rush.id);
    expect(risk.find((n) => n.recordId === rush.id)).toMatchObject({ area: 'plan', level: 'urgent', recordType: 'order' });
    expect((await seen(farm)).find((n) => n.type === 'order_at_risk' && n.href === `/app/orders?order=${rush.id}`)).toBeTruthy();
    await farm.post(`/orders/${rush.id}/cancel`, { reason: 'Client changed their mind' }).expect(201);
    expect((await check(farm, 'order_at_risk')).map((n) => n.recordId)).not.toContain(rush.id);
  });

  /* ====================== Printing ====================== */

  it('printing: failed, offline, ready to harvest (wait and working hours)', async () => {
    const { farm, main } = await base('Printing');
    const p1 = (await farm.post('/printers', { name: 'Ender-1', brand: 'Creality' }).expect(201)).body;

    // failed
    await farm.post(`/printers/${p1.id}/state`, { state: 'failed', jobName: 'dragon.3mf' }).expect(201);
    const failed = await check(farm, 'print_failed');
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({ area: 'printing', level: 'urgent', recordType: 'printer', recordId: p1.id, title: 'Ender-1 failed', detail: 'dragon.3mf' });
    await farm.post(`/printers/${p1.id}/state`, { state: 'idle' }).expect(201);
    expect(await check(farm, 'print_failed')).toEqual([]);

    // offline: reported by the connector
    const account = (await farm.post('/printer-accounts', { label: 'Voron', connection: 'moonraker' }).expect(201)).body;
    const connector = (await farm.post('/connectors', { name: 'Office PC' }).expect(201)).body;
    const sync = (state: string) => t.http().post('/api/connector/sync').set('x-connector-key', connector.key)
      .send({ accountId: account.id, printers: [{ serial: 'V1', name: 'Voron-1', state }] }).expect(201);
    await sync('offline');
    const offline = await check(farm, 'printer_offline');
    expect(offline).toHaveLength(1);
    expect(offline[0]).toMatchObject({ area: 'printing', level: 'attention', recordType: 'printer', title: 'Voron-1 is offline' });
    await sync('idle');
    expect(await check(farm, 'printer_offline')).toEqual([]);

    // ready to harvest: only after the wait, and only in the location's working hours
    await farm.patch(`/settings/locations/${main.id}`, { opensAt: '00:00', closesAt: '23:59' }).expect(200);
    await farm.post(`/printers/${p1.id}/state`, { state: 'harvest', jobName: 'ring.3mf' }).expect(201);
    const in20 = new Date(Date.now() + 20 * MIN);
    const in45 = new Date(Date.now() + 45 * MIN);
    const awake = (at: Date) => farmMinute(at) < 23 * 60 + 59; // the one minute a day the test location is shut
    expect(await check(farm, 'ready_to_harvest', in20)).toEqual([]); // 20 minutes < the default 30
    const ready = await check(farm, 'ready_to_harvest', in45);
    if (awake(in45)) {
      expect(ready).toHaveLength(1);
      expect(ready[0]).toMatchObject({ area: 'printing', level: 'attention', recordType: 'printer', recordId: p1.id, detail: 'ring.3mf' });
      expect(ready[0].title).toMatch(/^Ender-1 has been ready to harvest for 4[45] min$/);
    }
    // the wait is the farm's own setting
    await farm.patch('/settings/business', { harvestWaitMinutes: 10 }).expect(200);
    if (awake(in20)) expect(await check(farm, 'ready_to_harvest', in20)).toHaveLength(1);
    // outside working hours nobody is there to harvest
    const minute = farmMinute(in20);
    await farm.patch(`/settings/locations/${main.id}`, minute < 12 * 60 ? { opensAt: '13:00', closesAt: '21:00' } : { opensAt: '01:00', closesAt: '11:00' }).expect(200);
    expect(await check(farm, 'ready_to_harvest', in20)).toEqual([]);
    await farm.patch(`/settings/locations/${main.id}`, { opensAt: '00:00', closesAt: '23:59' }).expect(200);
    if (awake(in20)) expect(await check(farm, 'ready_to_harvest', in20)).toHaveLength(1);
    // fixed: the plate is cleared
    await farm.post(`/printers/${p1.id}/state`, { state: 'idle' }).expect(201);
    expect(await check(farm, 'ready_to_harvest', in20)).toEqual([]);
  });

  it('printing: harvest not confirmed, a new file name and the weekly review', async () => {
    const { farm, client, ring } = await base('Jobs');
    const p1 = (await farm.post('/printers', { name: 'Ender-1', brand: 'Creality' }).expect(201)).body;
    await mkOrder(farm, client.id, ring.id, 50);

    // a job that ran last week (the watcher is driven by hand, as in production it ticks every 30 s)
    const lastWeek = Date.parse(`${plus(week, -3)}T06:00:00Z`);
    await farm.post(`/printers/${p1.id}/state`, { state: 'printing', jobName: 'mystery_plate.3mf' }).expect(201);
    await printing.tick(new Date(lastWeek), farm.tenantId);
    await farm.post(`/printers/${p1.id}/state`, { state: 'harvest' }).expect(201);
    await printing.tick(new Date(lastWeek + 60 * MIN), farm.tenantId);
    const [job] = (await farm.get(`/printing/jobs?printerId=${p1.id}`).expect(200)).body;
    expect(job).toMatchObject({ result: 'done' });

    // while the plate is still on the printer it is "ready to harvest", not an unconfirmed harvest
    expect(await check(farm, 'harvest_not_confirmed')).toEqual([]);

    // the file name is new
    const names = await check(farm, 'unknown_file_name');
    expect(names).toHaveLength(1);
    expect(names[0]).toMatchObject({ area: 'printing', level: 'attention', recordType: 'fileName', recordId: 'mystery_plate.3mf', title: 'New file name: mystery_plate.3mf' });

    // last week printed something and nobody has done the review
    const review = await check(farm, 'weekly_review_pending');
    expect(review).toHaveLength(1);
    expect(review[0]).toMatchObject({ area: 'printing', level: 'info', recordType: 'review', recordId: week, title: 'Weekly review is pending' });

    // the plate is cleared without a count: now the harvest is unconfirmed
    await farm.post(`/printers/${p1.id}/state`, { state: 'idle' }).expect(201);
    await printing.tick(new Date(), farm.tenantId);
    const unconfirmed = await check(farm, 'harvest_not_confirmed');
    expect(unconfirmed).toHaveLength(1);
    expect(unconfirmed[0]).toMatchObject({ area: 'printing', level: 'attention', recordType: 'printJob', recordId: job.id, title: 'Harvest not confirmed on Ender-1' });
    expect(unconfirmed[0].detail).toContain('mystery_plate.3mf');

    // fixed one by one: link the file name, confirm the good pieces, mark the review done
    await farm.post('/printing/job-links', { jobName: 'mystery_plate.3mf', itemId: ring.id, piecesPerPlate: 12 }).expect(201);
    expect(await check(farm, 'unknown_file_name')).toEqual([]);
    expect(await check(farm, 'harvest_not_confirmed')).toHaveLength(1);
    await farm.post(`/printing/jobs/${job.id}/harvest`, { good: 12 }).expect(201);
    expect(await check(farm, 'harvest_not_confirmed')).toEqual([]);
    expect(await check(farm, 'weekly_review_pending')).toHaveLength(1);
    await farm.post('/printing/review/done').expect(201);
    expect(await check(farm, 'weekly_review_pending')).toEqual([]);
  });

  /* ====================== Filament ====================== */

  it('filament: buy now, count overdue, count mismatch and a supplier bill not confirmed', async () => {
    const { farm } = await base('Filament');
    const line = (await farm.post('/filament/lines', { material: 'PLA', brand: 'PolyMax', colour: 'Black', spoolKg: 1, safetyPct: 20 }).expect(201)).body;
    await farm.post(`/filament/lines/${line.id}/opening`, { sealedSpools: 2 }).expect(201);
    expect(await check(farm, 'buy_now')).toEqual([]); // 2 kg, nothing used

    // 1.8 kg used: 0.2 kg left. A week of use is 1.8 / 4 = 0.45 kg; with 20% safety the buy point is 0.54 kg.
    await farm.post(`/filament/lines/${line.id}/usage`, { kg: 1.8, type: 'used' }).expect(201);
    const buy = await check(farm, 'buy_now');
    expect(buy).toHaveLength(1);
    expect(buy[0]).toMatchObject({ area: 'filament', level: 'urgent', recordType: 'filamentLine', recordId: line.id, title: 'PolyMax PLA Black is below its buy point' });
    expect(buy[0].detail).toBe('0.2 kg left at Main · about 3 days · buy 1 kg');

    // a supplier bill waits for a person
    const supplier = (await farm.post('/filament/suppliers', { name: 'PolyMax Filaments' }).expect(201)).body;
    const bill = (await farm.post('/filament/bills', { supplierId: supplier.id, invoiceNo: 'PMX/1', date: today, lines: [{ lineId: line.id, kg: 5, pricePerKg: 950 }], gst: 855 }).expect(201)).body;
    const waiting = await check(farm, 'supplier_bill_not_confirmed');
    expect(waiting).toHaveLength(1);
    expect(waiting[0]).toMatchObject({ area: 'filament', level: 'info', recordType: 'supplierBill', recordId: bill.id, title: 'Supplier bill PMX/1 is not confirmed' });
    expect(waiting[0].detail).toContain('PolyMax Filaments · 5 kg · ₹5,605');
    expect(await check(farm, 'buy_now')).toHaveLength(1); // unconfirmed: stock has not changed

    // confirmed: the purchase is in stock, nothing to buy, nothing to confirm
    await farm.post(`/filament/bills/${bill.id}/confirm`).expect(201);
    expect(await check(farm, 'supplier_bill_not_confirmed')).toEqual([]);
    expect(await check(farm, 'buy_now')).toEqual([]);

    // count overdue: no count 15 days after stock was entered (default 14); 20 days allowed -> quiet
    const in15 = new Date(Date.now() + 15 * DAY);
    const in10 = new Date(Date.now() + 10 * DAY);
    expect(await check(farm, 'count_overdue')).toEqual([]);
    const overdue = await check(farm, 'count_overdue', in15);
    expect(overdue).toHaveLength(1);
    expect(overdue[0]).toMatchObject({ area: 'filament', level: 'attention', recordId: line.id, title: 'PolyMax PLA Black has not been counted in 14 days', detail: 'Main · never counted' });
    await farm.patch('/settings/business', { filamentCountDays: 20 }).expect(200);
    expect(await check(farm, 'count_overdue', in15)).toEqual([]);
    await farm.patch('/settings/business', { filamentCountDays: 14 }).expect(200);
    expect(await check(farm, 'count_overdue', in15)).toHaveLength(1);

    // a count that is far off: ledger says 5.2 kg, 2.6 kg counted (50% off)
    const count = (await farm.post(`/filament/lines/${line.id}/count`, { countedKg: 2.6 }).expect(201)).body;
    expect(count).toMatchObject({ expectedKg: 5.2, mismatch: true });
    expect(await check(farm, 'count_overdue', in10)).toEqual([]); // counted today
    const mismatch = await check(farm, 'count_mismatch');
    expect(mismatch).toHaveLength(1);
    expect(mismatch[0]).toMatchObject({ area: 'filament', level: 'attention', recordId: line.id, title: 'PolyMax PLA Black count was off by more than 10%', detail: 'Main · the count differed by 2.6 kg' });
    // counted again and it agrees
    await farm.post(`/filament/lines/${line.id}/count`, { countedKg: 2.6 }).expect(201);
    expect(await check(farm, 'count_mismatch')).toEqual([]);
  });

  it('filament: the plan needs more than a location has', async () => {
    const { farm, client, ring, main } = await base('Short');
    await farm.put('/plan/profiles', { itemId: ring.id, piecesPerPlate: 12, minutesPerPlate: 60, gramsPerPiece: 20, filamentLine: { material: 'PLA', brand: 'PolyMax', colour: 'Black' } }).expect(200);
    await farm.post('/printers', { name: 'P1S-1', brand: 'Bambu Lab', model: 'P1S' }).expect(201);
    await mkOrder(farm, client.id, ring.id, 24);
    expect(await check(farm, 'plan_short')).toEqual([]); // no plan, no need
    const draft = (await farm.post('/plan/generate', {}).expect(201)).body;
    await farm.post(`/plan/weeks/${draft.id}/publish`).expect(201);

    // 24 pieces × 20 g = 0.48 kg of a filament the farm has no line for
    let short = await check(farm, 'plan_short');
    expect(short).toHaveLength(1);
    expect(short[0]).toMatchObject({ area: 'filament', level: 'attention', recordType: 'filamentLine', title: 'The plan needs 0.48 kg of PolyMax PLA Black at Main', detail: 'This filament line does not exist in Filament yet' });
    expect(short[0].recordId).toBe(`none|${main.id}|pla|polymax|black`);

    // the line exists now but holds 0.1 kg
    const line = (await farm.post('/filament/lines', { material: 'PLA', brand: 'PolyMax', colour: 'Black', spoolKg: 0.1 }).expect(201)).body;
    await farm.post(`/filament/lines/${line.id}/opening`, { sealedSpools: 1 }).expect(201);
    short = await check(farm, 'plan_short');
    expect(short).toHaveLength(1);
    expect(short[0]).toMatchObject({ recordId: line.id, detail: '0.1 kg on hand · short by 0.38 kg' });

    // a confirmed purchase covers it
    const supplier = (await farm.post('/filament/suppliers', { name: 'PolyMax Filaments' }).expect(201)).body;
    const bill = (await farm.post('/filament/bills', { supplierId: supplier.id, invoiceNo: 'PMX/2', date: today, lines: [{ lineId: line.id, kg: 2, pricePerKg: 950 }] }).expect(201)).body;
    await farm.post(`/filament/bills/${bill.id}/confirm`).expect(201);
    expect(await check(farm, 'plan_short')).toEqual([]);
  });

  /* ====================== Delivery ====================== */

  it('delivery: tracking not sent, late, returned and a missing AWB', async () => {
    const { farm, client, ring } = await base('Delivery');
    const nagpur = (await farm.post('/settings/locations', { name: 'Nagpur', courier: 'shiprocket', autoDelivered: false, deliveryDays: 8 }).expect(201)).body;
    const order = await mkOrder(farm, client.id, ring.id, 30, { orderDate: plus(today, -15) });
    await harvest(farm, order.lines[0].id, { good: 30, locationId: nagpur.id });
    const ship = async (awb: string, daysAgo: number, qty = 5) =>
      (await farm.post('/parcels', { clientId: client.id, locationId: nagpur.id, awb, shippedOn: plus(today, -daysAgo), lines: [{ orderLineId: order.lines[0].id, qty }] }).expect(201)).body;

    const old = await ship('AWB-OLD', 10); // expected 8 days later: 2 days ago
    const fresh = await ship('AWB-NEW', 1);

    const unsent = await check(farm, 'tracking_not_sent');
    expect(unsent.map((n) => n.recordId).sort()).toEqual([old.id, fresh.id].sort());
    expect(unsent.find((n) => n.recordId === fresh.id)).toMatchObject({ area: 'delivery', level: 'attention', recordType: 'parcel', title: 'Tracking not sent to Orbit Toys' });
    expect(unsent.find((n) => n.recordId === fresh.id)!.detail).toContain('AWB AWB-NEW');
    const late = await check(farm, 'parcel_late');
    expect(late.map((n) => n.recordId)).toEqual([old.id]);
    expect(late[0]).toMatchObject({ area: 'delivery', level: 'attention', title: 'Parcel to Orbit Toys is 2 days late' });
    expect((await seen(farm)).find((n) => n.type === 'parcel_late')!.href).toBe(`/app/delivery?parcel=${old.id}`);

    // fixed: the shipped message is marked sent; the late parcel arrives
    await farm.post(`/parcels/${fresh.id}/message-sent`).expect(201);
    expect((await check(farm, 'tracking_not_sent')).map((n) => n.recordId)).toEqual([old.id]);
    await farm.post(`/parcels/${old.id}/status`, { status: 'delivered' }).expect(201);
    expect(await check(farm, 'parcel_late')).toEqual([]);
    expect(await check(farm, 'tracking_not_sent')).toEqual([]);

    // returned to sender: urgent until the parcel is dealt with
    await farm.post(`/parcels/${fresh.id}/status`, { status: 'returned' }).expect(201);
    const returned = await check(farm, 'parcel_returned');
    expect(returned).toHaveLength(1);
    expect(returned[0]).toMatchObject({ area: 'delivery', level: 'urgent', recordId: fresh.id, title: 'Parcel to Orbit Toys was returned' });
    await farm.del(`/parcels/${fresh.id}`).expect(200); // its pieces go back into printed stock
    expect(await check(farm, 'parcel_returned')).toEqual([]);

    // AWB missing. The API refuses a courier parcel without an AWB, so this state cannot be reached
    // through it today; the rule is checked against a record changed directly.
    await farm.post('/parcels', { clientId: client.id, locationId: nagpur.id, lines: [{ orderLineId: order.lines[0].id, qty: 5 }] }).expect(400);
    const third = await ship('AWB-3', 0);
    await farm.patch(`/parcels/${third.id}`, { awb: '' }).expect(400);
    expect(await check(farm, 'awb_missing')).toEqual([]);
    await model('Parcel').updateOne({ _id: third.id, tenantId: oid(farm.tenantId) }, { $set: { awb: '' } });
    const noAwb = await check(farm, 'awb_missing');
    expect(noAwb).toHaveLength(1);
    expect(noAwb[0]).toMatchObject({ area: 'delivery', level: 'attention', recordId: third.id, title: 'Parcel to Orbit Toys has no tracking number' });
    expect(await check(farm, 'tracking_not_sent')).toEqual([]); // nothing to send without a number
    await farm.patch(`/parcels/${third.id}`, { awb: 'AWB-3B' }).expect(200);
    expect(await check(farm, 'awb_missing')).toEqual([]);
  });

  /* ====================== Billing ====================== */

  it('billing: price missing, bill ready to send, part paid and overdue', async () => {
    const { farm, client, ring } = await base('Billing', { paymentTermsDays: 0 });
    const order = await mkOrder(farm, client.id, ring.id, 10, { type: 'small' });
    await harvest(farm, order.lines[0].id, { good: 10 });
    await farm.post('/parcels', { clientId: client.id, lines: [{ orderLineId: order.lines[0].id, qty: 10 }] }).expect(201);

    // delivered with no price: the bill is on hold
    const missing = await check(farm, 'price_missing');
    expect(missing).toHaveLength(1);
    expect(missing[0]).toMatchObject({ area: 'billing', level: 'urgent', recordType: 'price', recordId: `${client.id}|${ring.id}|`, title: 'No small price for Ring Stand' });
    expect((await seen(farm)).find((n) => n.type === 'price_missing')!.href).toBe(`/app/billing?tab=prices&client=${client.id}&item=${ring.id}`);
    expect(await check(farm, 'bill_ready')).toEqual([]);

    // priced: 10 × ₹100 + 18% = ₹1,180, ready to send
    await farm.put('/prices', { clientId: client.id, itemId: ring.id, small: 100 }).expect(200);
    expect(await check(farm, 'price_missing')).toEqual([]);
    const ready = await check(farm, 'bill_ready');
    expect(ready).toHaveLength(1);
    expect(ready[0]).toMatchObject({ area: 'billing', level: 'attention', recordType: 'bill', title: 'Bill ready to send to Orbit Toys' });
    expect(ready[0].detail).toMatch(/· ₹1,180$/);
    const billId = ready[0].recordId;

    await farm.post(`/bills/${billId}/sent`).expect(201);
    expect(await check(farm, 'bill_ready')).toEqual([]);
    expect(await check(farm, 'bill_part_paid')).toEqual([]);
    expect(await check(farm, 'bill_overdue')).toEqual([]); // due today: not overdue yet

    // ₹500 received: a balance is left
    await farm.post('/payments', { clientId: client.id, amount: 500, mode: 'upi' }).expect(201);
    const part = await check(farm, 'bill_part_paid');
    expect(part).toHaveLength(1);
    expect(part[0]).toMatchObject({ area: 'billing', level: 'attention', recordId: billId });
    expect(part[0].title).toMatch(/^Orbit Toys has ₹680 left to pay on /);
    expect(part[0].detail).toContain('₹500 of ₹1,180 received');

    // two days on, past the terms: overdue (and no longer only "part paid")
    const in2 = new Date(Date.now() + 2 * DAY);
    const overdue = await check(farm, 'bill_overdue', in2);
    expect(overdue).toHaveLength(1);
    expect(overdue[0]).toMatchObject({ area: 'billing', level: 'attention', recordId: billId });
    expect(overdue[0].title).toMatch(/is 2 days overdue$/);
    expect(overdue[0].detail).toContain('₹680 unpaid');
    expect(await check(farm, 'bill_part_paid', in2)).toEqual([]);

    // paid in full: nothing left
    await farm.post('/payments', { clientId: client.id, amount: 680, mode: 'bank' }).expect(201);
    expect(await check(farm, 'bill_overdue', in2)).toEqual([]);
    expect(await check(farm, 'bill_part_paid')).toEqual([]);
  });

  /* ====================== Reports ====================== */

  it('reports: the weekly digest is ready once last week has something to show', async () => {
    const { farm, client, ring } = await base('Digest');
    expect(await check(farm, 'weekly_digest')).toEqual([]); // a farm with no history has no digest
    // an order that was due last week gives last week's digest something to say
    const lastWeek = plus(week, -7);
    await mkOrder(farm, client.id, ring.id, 5, { orderDate: plus(week, -12), dueDate: plus(week, -4) });
    const digest = await check(farm, 'weekly_digest');
    expect(digest).toHaveLength(1);
    expect(digest[0]).toMatchObject({ area: 'reports', level: 'info', recordType: 'digest', recordId: lastWeek, title: 'Weekly digest is ready' });
    expect(digest[0].detail).toContain('0% of orders due were delivered on time');
    const shown = (await seen(farm)).find((n) => n.type === 'weekly_digest')!;
    expect(shown.href).toBe(`/app/reports?report=digest&week=${lastWeek}`);
    // manager and accountant read reports; operator and packer do not get this one
    expect((await seen(await farm.member('accountant'))).map((n) => n.type)).toContain('weekly_digest');
    expect((await seen(await farm.member('packer'))).map((n) => n.type)).not.toContain('weekly_digest');
    // Info: it can be dismissed, and it closes by itself when Reports is switched off
    await farm.post(`/notifications/${shown.id}/dismiss`).expect(201);
    expect((await seen(farm)).map((n) => n.type)).not.toContain('weekly_digest');
    expect(await check(farm, 'weekly_digest')).toHaveLength(1); // still the one row underneath
    await setModules(farm, ALL.filter((m) => m !== 'reports'));
    expect(await check(farm, 'weekly_digest')).toEqual([]);
  });

  /* ====================== how notifications behave ====================== */

  it('appears once, snoozes at any level, dismisses only Info, and opens fresh when a cause comes back', async () => {
    const { farm, client, ring } = await base('Behaviour');
    const stranger = await t.newFarm('Stranger');
    const order = await mkOrder(farm, client.id, ring.id, 10, { ref: 'SOON', dueDate: plus(today, 1) });
    const line = (await farm.post('/filament/lines', { material: 'PLA', colour: 'Black' }).expect(201)).body;
    const supplier = (await farm.post('/filament/suppliers', { name: 'PolyMax Filaments' }).expect(201)).body;
    await farm.post('/filament/bills', { supplierId: supplier.id, invoiceNo: 'PMX/9', date: today, lines: [{ lineId: line.id, kg: 1, pricePerKg: 900 }] }).expect(201);
    await setModules(farm, ['orders', 'filament']); // keeps this farm's list to the two under test

    // many runs at once and one after another: still one row each
    await Promise.all(Array.from({ length: 8 }, () => run(farm)));
    await run(farm);
    let rows = await open(farm);
    expect(rows.map((n) => n.type).sort()).toEqual(['due_soon', 'supplier_bill_not_confirmed']);
    // the index refuses a second open row for the same condition
    const dup = rows.find((n) => n.type === 'due_soon')!;
    await expect(model('Notification').create({ tenantId: oid(farm.tenantId), area: 'orders', type: 'due_soon', level: 'attention', title: 'again', recordId: dup.recordId }))
      .rejects.toMatchObject({ code: 11000 });

    let list = await seen(farm);
    const due = list.find((n) => n.type === 'due_soon')!;
    const info = list.find((n) => n.type === 'supplier_bill_not_confirmed')!;
    expect(list).toHaveLength(2);
    expect(list[0].level).toBe('attention'); // most urgent first

    // another farm cannot touch them
    await stranger.post(`/notifications/${due.id}/snooze`, { hours: 4 }).expect(404);
    await stranger.post(`/notifications/${info.id}/dismiss`).expect(404);
    await farm.post('/notifications/not-an-id/snooze', { hours: 4 }).expect(404);
    await farm.post(`/notifications/${due.id}/snooze`, { hours: 0 }).expect(400);
    await farm.post(`/notifications/${due.id}/snooze`, {}).expect(400);

    // only Info can be dismissed
    await farm.post(`/notifications/${due.id}/dismiss`).expect(400);
    // snooze (any level): hidden, not gone, and the rules do not open it again
    await farm.post(`/notifications/${due.id}/snooze`, { hours: 4 }).expect(201);
    expect((await seen(farm)).map((n) => n.type)).toEqual(['supplier_bill_not_confirmed']);
    await run(farm);
    expect((await seen(farm)).map((n) => n.type)).toEqual(['supplier_bill_not_confirmed']);
    rows = await open(farm, 'due_soon');
    expect(rows).toHaveLength(1);
    expect(rows[0].snoozedUntil!.getTime()).toBeGreaterThan(Date.now() + 3.9 * 3_600_000);
    // a snooze that has run out shows again
    await model('Notification').updateOne({ _id: rows[0]._id, tenantId: oid(farm.tenantId) }, { $set: { snoozedUntil: new Date(Date.now() - 1000) } });
    expect((await seen(farm)).map((n) => n.type).sort()).toEqual(['due_soon', 'supplier_bill_not_confirmed']);
    await farm.post(`/notifications/${due.id}/snooze`, { hours: 4 }).expect(201);

    // dismiss Info: hidden and not opened again while the cause stays
    await farm.post(`/notifications/${info.id}/dismiss`).expect(201);
    expect(await seen(farm)).toEqual([]);
    await run(farm);
    expect(await seen(farm)).toEqual([]);
    expect(await open(farm)).toHaveLength(2); // both still open underneath: snoozed and dismissed

    // the snoozed cause is fixed, then comes back: a fresh notification, not the snoozed one
    await farm.patch(`/orders/${order.id}`, { dueDate: plus(today, 15) }).expect(200);
    await run(farm);
    expect(await open(farm, 'due_soon')).toEqual([]);
    await farm.post(`/notifications/${due.id}/snooze`, { hours: 4 }).expect(404); // resolved: nothing to snooze
    await farm.patch(`/orders/${order.id}`, { dueDate: plus(today, 1) }).expect(200);
    await run(farm);
    list = await seen(farm);
    expect(list.map((n) => n.type)).toEqual(['due_soon']);
    expect(list[0].id).not.toBe(due.id);

    // the dismissed cause goes away (its module is switched off) and comes back: fresh as well
    await setModules(farm, ['orders']);
    await run(farm);
    expect(await open(farm, 'supplier_bill_not_confirmed')).toEqual([]);
    await setModules(farm, ['orders', 'filament']);
    await run(farm);
    list = await seen(farm);
    expect(list.map((n) => n.type).sort()).toEqual(['due_soon', 'supplier_bill_not_confirmed']);
    expect(list.find((n) => n.type === 'supplier_bill_not_confirmed')!.id).not.toBe(info.id);

    // history is kept: the old rows are resolved, never deleted
    const all = await model('Notification').find({ tenantId: oid(farm.tenantId) }).lean();
    expect(all).toHaveLength(4);
    expect(all.filter((n: Row) => n.resolvedAt).length).toBe(2);
    // the stranger's farm has none of it
    await run(stranger);
    expect(await open(stranger)).toEqual([]);
  });

  it('the dashboard runs the rules when the last run is over a minute old, and not before', async () => {
    const { farm, client, ring } = await base('Stale');
    const tid = oid(farm.tenantId);
    await setModules(farm, ['orders']);
    expect(await seen(farm)).toEqual([]); // first read: runs, nothing to say
    const firstRun = await model('NotificationRun').findOne({ tenantId: tid }).lean();
    expect(firstRun.lastRunAt).toBeInstanceOf(Date);

    await mkOrder(farm, client.id, ring.id, 5, { orderDate: plus(today, -5), dueDate: plus(today, -1) });
    // inside the minute: the read does not run the rules again
    expect(await seen(farm)).toEqual([]);
    expect((await model('NotificationRun').findOne({ tenantId: tid }).lean()).lastRunAt.getTime()).toBe(firstRun.lastRunAt.getTime());
    // the last run is now two minutes old: the next read runs them
    await model('NotificationRun').updateOne({ tenantId: tid }, { $set: { lastRunAt: new Date(Date.now() - 2 * MIN) } });
    expect((await seen(farm)).map((n) => n.type)).toEqual(['overdue']);
    expect((await model('NotificationRun').findOne({ tenantId: tid }).lean()).lastRunAt.getTime()).toBeGreaterThan(firstRun.lastRunAt.getTime());
    // the scheduled job covers every active farm
    expect(await engine.runAll()).toBeGreaterThan(1);
  });

  /* ====================== WhatsApp ====================== */

  it('whatsapp: unmatched messages and a broken connection open for the right people and resolve themselves', async () => {
    const { farm, client } = await base('WaAlerts');
    const manager = await farm.member('manager');
    const packer = await farm.member('packer');
    const tid = oid(farm.tenantId);
    const message = await model('WhatsappMessage').create({
      tenantId: tid, direction: 'in', via: 'webhook', status: 'received', fromPhone: '919876543210', body: '#ORDER\nsomething unclear',
      receivedAt: new Date(), clientId: oid(client.id), inboxState: 'open', inboxReason: 'unreadable', inboxDetail: 'No line could be read',
    });

    let rows = await check(farm, 'whatsapp_unmatched');
    expect(rows).toMatchObject([{
      area: 'whatsapp', level: 'attention', title: 'WhatsApp message needs attention', detail: 'Orbit Toys · No line could be read',
      recordType: 'whatsappMessage', recordId: String(message._id), audienceRoles: ['tenant_admin', 'manager'],
    }]);
    for (const who of [farm, manager]) {
      expect((await seen(who)).find((n) => n.type === 'whatsapp_unmatched')).toMatchObject({ href: `/app/whatsapp?tab=unmatched&message=${String(message._id)}` });
    }
    expect((await seen(packer)).filter((n) => n.area === 'whatsapp')).toEqual([]);
    const tile = (await farm.get('/dashboard').expect(200)).body.tiles.find((x: { key: string }) => x.key === 'whatsapp');
    expect(tile.level).toBe('attention');

    await farm.post(`/whatsapp/unmatched/${String(message._id)}/dismiss`).expect(200);
    expect(await check(farm, 'whatsapp_unmatched')).toEqual([]);

    // the farm's own number in error; a healthy one and the shared number raise nothing
    await model('WhatsappConnection').create({ kind: 'platform', tenantId: null, phoneNumberId: 'PN-SHARED-N', status: 'error', lastError: 'shared' });
    await model('WhatsappConnection').create({ kind: 'tenant', tenantId: tid, phoneNumberId: 'PN-ALERT', displayPhone: '+91 20000 00001', status: 'connected', hasToken: true });
    expect(await check(farm, 'whatsapp_connection_error')).toEqual([]);
    await model('WhatsappConnection').updateOne({ tenantId: tid }, { $set: { status: 'error', lastError: 'The access token has expired' } });
    rows = await check(farm, 'whatsapp_connection_error');
    expect(rows).toMatchObject([{
      area: 'whatsapp', level: 'urgent', title: 'WhatsApp connection error', detail: '+91 20000 00001 · The access token has expired', audienceRoles: ['tenant_admin'],
    }]);
    expect((await seen(farm)).find((n) => n.type === 'whatsapp_connection_error')!.href).toContain('/app/whatsapp?tab=connection');
    expect((await seen(manager)).filter((n) => n.type === 'whatsapp_connection_error')).toEqual([]);
    // another farm is told nothing
    const other = await t.newFarm('WaAlertsOther');
    expect(await check(other, 'whatsapp_connection_error')).toEqual([]);

    await model('WhatsappConnection').updateOne({ tenantId: tid }, { $set: { status: 'connected', lastError: '' } });
    expect(await check(farm, 'whatsapp_connection_error')).toEqual([]);

    // module off: nothing is produced and what was open closes
    await model('WhatsappConnection').updateOne({ tenantId: tid }, { $set: { status: 'error' } });
    expect(await check(farm, 'whatsapp_connection_error')).toHaveLength(1);
    await setModules(farm, ['orders']);
    expect(await check(farm, 'whatsapp_connection_error')).toEqual([]);
  });

  /* ====================== who sees what, and module switches ====================== */

  it('each role sees only the areas it works in, and switched-off modules produce nothing', async () => {
    const { farm, ring } = await base('Audience');
    const tid = oid(farm.tenantId);
    const nagpur = (await farm.post('/settings/locations', { name: 'Nagpur', courier: 'shiprocket', autoDelivered: false, deliveryDays: 8 }).expect(201)).body;
    const kala = (await farm.post('/clients', { name: 'Kala Gifts', state: 'Maharashtra' }).expect(201)).body;
    // orders (overdue) + plan (not on the plan)
    const order = await mkOrder(farm, kala.id, ring.id, 20, { orderDate: plus(today, -6), dueDate: plus(today, -1) });
    // crm + billing: a delivered parcel for a client with no GSTIN and no price
    await harvest(farm, order.lines[0].id, { good: 10 });
    await farm.post('/parcels', { clientId: kala.id, lines: [{ orderLineId: order.lines[0].id, qty: 4 }] }).expect(201);
    // delivery: a courier parcel whose tracking was not sent
    await harvest(farm, order.lines[0].id, { good: 3, locationId: nagpur.id });
    await farm.post('/parcels', { clientId: kala.id, locationId: nagpur.id, awb: 'AWB-7', lines: [{ orderLineId: order.lines[0].id, qty: 3 }] }).expect(201);
    // printing
    const p1 = (await farm.post('/printers', { name: 'Ender-1' }).expect(201)).body;
    await farm.post(`/printers/${p1.id}/state`, { state: 'failed' }).expect(201);
    // filament
    const line = (await farm.post('/filament/lines', { material: 'PLA', colour: 'Black' }).expect(201)).body;
    const supplier = (await farm.post('/filament/suppliers', { name: 'PolyMax Filaments' }).expect(201)).body;
    await farm.post('/filament/bills', { supplierId: supplier.id, invoiceNo: 'PMX/5', date: today, lines: [{ lineId: line.id, kg: 1, pricePerKg: 900 }] }).expect(201);
    // online orders
    const amazon = (await farm.post('/shop/channels', { kind: 'amazon', accountName: 'Main seller account' }).expect(201)).body;
    const listing = (await farm.post('/shop/listings', { channelId: amazon.id, sku: 'RING-1', itemId: ring.id, price: 249 }).expect(201)).body;
    await farm.post('/shop/orders', { channelId: amazon.id, externalId: '408-1', dispatchBy: new Date().toISOString(), lines: [{ listingId: listing.id, qty: 1 }] }).expect(201);
    // whatsapp
    await farm.post('/whatsapp/intake', { text: '#ORDER\nRing Stand 12', clientId: kala.id }).expect(201);

    await run(farm);
    const areasOf = (list: { area: string }[]) => [...new Set(list.map((n) => n.area))].sort();
    const typesOf = (list: { type: string }[]) => [...new Set(list.map((n) => n.type))].sort();
    const owner = await seen(farm);
    expect(areasOf(owner)).toEqual(['billing', 'crm', 'delivery', 'filament', 'orders', 'plan', 'printing', 'shop']);
    for (const must of ['overdue', 'whatsapp_draft', 'order_not_on_plan', 'billing_details_missing', 'price_missing', 'tracking_not_sent', 'print_failed', 'supplier_bill_not_confirmed', 'dispatch_today']) {
      expect(typesOf(owner)).toContain(must);
    }

    // spec "Who can do what": the roles that work in (edit) each area
    const expected: Record<'manager' | 'operator' | 'packer' | 'accountant', string[]> = {
      manager: ['crm', 'delivery', 'filament', 'orders', 'plan', 'printing', 'shop'],
      operator: ['filament', 'printing'],
      packer: ['delivery', 'shop'],
      accountant: ['billing', 'crm'],
    };
    for (const role of ['manager', 'operator', 'packer', 'accountant'] as const) {
      const who = await farm.member(role);
      const list = await seen(who);
      expect([role, areasOf(list)]).toEqual([role, expected[role]]);
      // and exactly the rows whose audience names the role
      const rows = (await open(farm)).filter((n) => n.audienceRoles.includes(role));
      expect(list.map((n) => n.id).sort()).toEqual(rows.map((n) => String(n._id)).sort());
      // the counts and tile stripes follow what the person sees
      const d = (await who.get('/dashboard').expect(200)).body;
      expect(d.counts.urgent + d.counts.attention + d.counts.info).toBe(list.length);
    }
    // every stored row carries its rule's audience
    for (const n of await open(farm)) {
      expect(n.audienceRoles).toEqual(RULES.find((r) => r.type === n.type)!.audienceRoles);
    }

    /* module switches */
    await setModules(farm, ['orders', 'printing']);
    await run(farm);
    let rows = await open(farm);
    // crm is always on; whatsapp is off, so its draft notifications close although their area is Orders
    expect(areasOf(rows)).toEqual(['crm', 'orders', 'printing']);
    expect(typesOf(rows)).toEqual(['billing_details_missing', 'overdue', 'print_failed']);
    expect(areasOf(await seen(farm))).toEqual(['crm', 'orders', 'printing']);
    const closed = await model('Notification').find({ tenantId: tid, resolvedAt: { $ne: null } }).lean();
    expect(typesOf(closed)).toEqual(expect.arrayContaining(['whatsapp_draft', 'order_not_on_plan', 'price_missing', 'tracking_not_sent', 'supplier_bill_not_confirmed', 'dispatch_today']));

    // even a row left open by mistake is not shown for a switched-off area
    await model('Notification').create({ tenantId: tid, area: 'billing', type: 'manual_test', level: 'urgent', title: 'x', recordId: '1' });
    expect(areasOf(await seen(farm))).toEqual(['crm', 'orders', 'printing']);
    await run(farm); // a type with no rule is closed by the next run
    expect(await open(farm, 'manual_test')).toEqual([]);

    // switched back on: they return
    await setModules(farm, ALL);
    await run(farm);
    rows = await open(farm);
    expect(areasOf(rows)).toEqual(['billing', 'crm', 'delivery', 'filament', 'orders', 'plan', 'printing', 'shop']);
  });
});
