import { ShopService, addShelfHarvest, markRestockPlanned, openRestockRequests } from '../src/shop/shop.service.js';
import { shopSummary } from '../src/shop/shop.summary.js';
import { bootApp } from './helpers.js';

type Boot = Awaited<ReturnType<typeof bootApp>>;
type Farm = Awaited<ReturnType<Boot['newFarm']>>;
type Api = Pick<Farm, 'get' | 'post' | 'patch'>;
const DAY = 864e5;
const inDays = (n: number) => new Date(Date.now() + n * DAY).toISOString();

describe('online orders', () => {
  let t: Boot;
  let shop: ShopService;
  beforeAll(async () => {
    t = await bootApp();
    shop = t.app.get(ShopService);
  }, 120_000);
  afterAll(async () => { await t.close(); });

  let n = 0;
  /** A farm with a Dragon (Black / White), an Amazon channel, a single listing (₹299) and a pack-of-2 listing (₹499). */
  async function setup(name: string) {
    const farm = await t.newFarm(name);
    const dragon = (await farm.post('/items', { name: 'Desk Dragon', variants: ['Black', 'White'] }).expect(201)).body;
    const amazon = (await farm.post('/shop/channels', { kind: 'amazon', accountName: 'Main seller account' }).expect(201)).body;
    const single = (await farm.post('/shop/listings', { channelId: amazon.id, sku: 'DRG-BLK-1', itemId: dragon.id, variant: 'Black', price: 299 }).expect(201)).body;
    const pack2 = (await farm.post('/shop/listings', { channelId: amazon.id, sku: 'DRG-BLK-2', title: 'Dragon pack of 2', itemId: dragon.id, variant: 'Black', piecesPerUnit: 2, price: 499 }).expect(201)).body;
    const key = { itemId: dragon.id, variant: 'Black' };
    return { farm, dragon, amazon, single, pack2, key };
  }
  const order = async (who: Api, channelId: string, lines: object[], extra: object = {}) =>
    (await who.post('/shop/orders', { channelId, externalId: `408-${++n}`, dispatchBy: inDays(2), buyerCity: 'Pune', lines, ...extra }).expect(201)).body;
  const overview = async (who: Api) => (await who.get('/shop').expect(200)).body;
  const shelfRow = async (who: Api, itemId: string, variant = 'Black') =>
    (await overview(who)).shelf.find((r: { itemId: string; variant: string }) => r.itemId === itemId && r.variant === variant);
  const orders = async (who: Api) => (await who.get('/shop/orders').expect(200)).body;

  it('a brand-new farm sees an empty, honest page', async () => {
    const farm = await t.newFarm('Fresh');
    // the page asks for both at once: the lazy default location must still be created once
    await Promise.all([farm.get('/shop').expect(200), farm.get('/shop/orders').expect(200), farm.get('/shop').expect(200)]);
    const o = await overview(farm);
    expect(o.kpis).toEqual({ toPack: 0, dispatchToday: 0, lowShelf: 0, soldThisWeek: 0, channels: 0 });
    expect(o).toMatchObject({ channels: [], listings: [], shelf: [], items: [], restocks: [], multiLocation: false });
    expect(o.locations).toHaveLength(1);
    expect(o.channelKinds.map((k: { key: string }) => k.key)).toEqual(['amazon', 'flipkart', 'shopify', 'woocommerce', 'other']);
    expect(await orders(farm)).toEqual([]);
  });

  it('channels are manual entry only: no credentials, no fake sync', async () => {
    const farm = await t.newFarm('Channels');
    const made = (await farm.post('/shop/channels', { kind: 'flipkart', accountName: ' Seller Hub ', status: 'connected', credentialsRef: 'secret', lastSyncAt: inDays(0) }).expect(201)).body;
    expect(made).toMatchObject({ kind: 'flipkart', group: 'flipkart', label: 'Flipkart', accountName: 'Seller Hub', status: 'manual', apiConnected: false, lastSyncAt: null, active: true });
    expect(JSON.stringify(made)).not.toMatch(/credential|secret/);
    await farm.post('/shop/channels', { kind: 'flipkart', accountName: 'seller hub' }).expect(409);
    await farm.post('/shop/channels', { kind: 'ebay', accountName: 'Nope' }).expect(400);
    await farm.post('/shop/channels', { kind: 'amazon' }).expect(400);
    const shopify = (await farm.post('/shop/channels', { kind: 'shopify', accountName: 'layerone.store' }).expect(201)).body;
    expect(shopify.group).toBe('website');
    const renamed = (await farm.patch(`/shop/channels/${made.id}`, { accountName: 'Hub 2', active: false, status: 'connected' }).expect(200)).body;
    expect(renamed).toMatchObject({ accountName: 'Hub 2', active: false, status: 'manual' });
    await farm.patch('/shop/channels/not-an-id', { accountName: 'Xx' }).expect(404);
    const o = await overview(farm);
    expect(o.channels).toHaveLength(2);
    expect(o.kpis.channels).toBe(1); // the switched-off one is not counted
  });

  it('listings link a SKU once to a catalog item and variant', async () => {
    const { farm, dragon, amazon, pack2 } = await setup('Listings');
    expect(pack2).toMatchObject({ sku: 'DRG-BLK-2', itemName: 'Desk Dragon', variant: 'Black', piecesPerUnit: 2, price: 499, channelKind: 'amazon', active: true });
    // an unknown SKU cannot be saved without an item
    await farm.post('/shop/listings', { channelId: amazon.id, sku: 'MYSTERY-1' }).expect(400);
    await farm.post('/shop/listings', { channelId: amazon.id, sku: 'MYSTERY-1', itemId: farm.userId }).expect(404);
    // the variant must be one of the item's
    await farm.post('/shop/listings', { channelId: amazon.id, sku: 'DRG-RED', itemId: dragon.id, variant: 'Red' }).expect(400);
    await farm.post('/shop/listings', { channelId: amazon.id, sku: 'DRG-ANY', itemId: dragon.id }).expect(400);
    // linked once per channel, whatever the letter case
    await farm.post('/shop/listings', { channelId: amazon.id, sku: 'drg-blk-2', itemId: dragon.id, variant: 'White' }).expect(409);
    await farm.post('/shop/listings', { channelId: amazon.id, sku: 'X', itemId: dragon.id, variant: 'Black', piecesPerUnit: 0 }).expect(400);
    await farm.post('/shop/listings', { channelId: amazon.id, sku: 'X', itemId: dragon.id, variant: 'Black', price: -1 }).expect(400);
    await farm.post('/shop/listings', { channelId: farm.userId, sku: 'X', itemId: dragon.id, variant: 'Black' }).expect(404);
    // the same SKU may exist on another channel
    const flipkart = (await farm.post('/shop/channels', { kind: 'flipkart', accountName: 'Hub' }).expect(201)).body;
    await farm.post('/shop/listings', { channelId: flipkart.id, sku: 'DRG-BLK-2', itemId: dragon.id, variant: 'black' }).expect(201);

    const edited = (await farm.patch(`/shop/listings/${pack2.id}`, { variant: 'White', price: 549, piecesPerUnit: 3 }).expect(200)).body;
    expect(edited).toMatchObject({ variant: 'White', price: 549, piecesPerUnit: 3 });
    await farm.patch(`/shop/listings/${pack2.id}`, { sku: 'DRG-BLK-1' }).expect(409);
    await farm.patch(`/shop/listings/${pack2.id}`, { variant: 'Purple' }).expect(400);
    expect((await farm.patch(`/shop/listings/${pack2.id}`, { active: false }).expect(200)).body.active).toBe(false);

    const row = await shelfRow(farm, dragon.id);
    // Black sells on Amazon (single) and Flipkart; the switched-off White listing is not shown
    expect(row.channels.map((c: { kind: string }) => c.kind).sort()).toEqual(['amazon', 'flipkart']);
    expect(await shelfRow(farm, dragon.id, 'White')).toBeUndefined();
  });

  it('entering an order validates it, and the same external id never makes a second order', async () => {
    const { farm, amazon, single, pack2 } = await setup('Entry');
    const body = { channelId: amazon.id, externalId: '408-2291-7731', dispatchBy: inDays(1), buyerCity: 'Nagpur', lines: [{ listingId: pack2.id, qty: 3 }, { listingId: single.id, qty: 1, price: 250 }] };
    const first = (await farm.post('/shop/orders', body).expect(201)).body;
    // 3 × 499 (listing price) + 1 × 250 = 1747; pieces 3 × 2 + 1 = 7
    expect(first).toMatchObject({ externalId: '408-2291-7731', status: 'to_pack', value: 1747, pieces: 7, buyerCity: 'Nagpur', channelLabel: 'Amazon', group: 'amazon', needsBill: false, source: 'manual', alreadyEntered: false });
    const again = (await farm.post('/shop/orders', { ...body, buyerCity: 'Elsewhere', lines: [{ listingId: single.id, qty: 9 }] }).expect(201)).body;
    expect(again).toMatchObject({ id: first.id, alreadyEntered: true, value: 1747, buyerCity: 'Nagpur' });
    expect(await orders(farm)).toHaveLength(1);

    const flipkart = (await farm.post('/shop/channels', { kind: 'flipkart', accountName: 'Hub' }).expect(201)).body;
    // the same number on another channel is a different order, but its listing must belong to that channel
    await farm.post('/shop/orders', { ...body, channelId: flipkart.id }).expect(400);
    await farm.post('/shop/orders', { ...body, externalId: 'A1', lines: [] }).expect(400);
    await farm.post('/shop/orders', { ...body, externalId: 'A1', lines: [{ listingId: single.id, qty: 0 }] }).expect(400);
    await farm.post('/shop/orders', { ...body, externalId: 'A1', lines: [{ listingId: single.id, qty: 1.5 }] }).expect(400);
    await farm.post('/shop/orders', { ...body, externalId: 'A1', lines: [{ listingId: single.id, qty: 1 }, { listingId: single.id, qty: 2 }] }).expect(400);
    await farm.post('/shop/orders', { ...body, externalId: 'A1', lines: [{ listingId: farm.userId, qty: 1 }] }).expect(404);
    await farm.post('/shop/orders', { ...body, externalId: 'A1', dispatchBy: undefined }).expect(400);
    await farm.post('/shop/orders', { ...body, externalId: '' }).expect(400);
    await farm.post('/shop/orders', { ...body, externalId: 'A1', channelId: farm.userId }).expect(404);
    expect(await orders(farm)).toHaveLength(1);

    // corrections are allowed until it is packed
    const fixed = (await farm.patch(`/shop/orders/${first.id}`, { buyerCity: 'Pune', lines: [{ listingId: single.id, qty: 2 }] }).expect(200)).body;
    expect(fixed).toMatchObject({ buyerCity: 'Pune', value: 598, pieces: 2 });
  });

  it('website orders are marked for a LayerOne bill; marketplace orders are not', async () => {
    const { farm, dragon, amazon, single } = await setup('Bills');
    const site = (await farm.post('/shop/channels', { kind: 'woocommerce', accountName: 'shop.example' }).expect(201)).body;
    const siteListing = (await farm.post('/shop/listings', { channelId: site.id, sku: 'desk-dragon-white', itemId: dragon.id, variant: 'White', price: 350 }).expect(201)).body;
    expect((await order(farm, site.id, [{ listingId: siteListing.id, qty: 1 }])).needsBill).toBe(true);
    expect((await order(farm, amazon.id, [{ listingId: single.id, qty: 1 }])).needsBill).toBe(false);
  });

  it('shelf stock is the sum of harvest, pack, count and return moves', async () => {
    const { farm, dragon, amazon, single, pack2, key } = await setup('Ledger');
    const onShelf = async () => (await shelfRow(farm, dragon.id)).onShelf;
    expect(await onShelf()).toBe(0);
    await farm.post('/shop/shelf/harvest', { ...key, pieces: 0 }).expect(400);
    await farm.post('/shop/shelf/harvest', { ...key, pieces: 2.5 }).expect(400);
    await farm.post('/shop/shelf/harvest', { itemId: dragon.id, variant: 'Red', pieces: 5 }).expect(400);
    await farm.post('/shop/shelf/harvest', { itemId: farm.userId, pieces: 5 }).expect(404);
    expect((await farm.post('/shop/shelf/harvest', { ...key, pieces: 24 }).expect(201)).body.onShelf).toBe(24);

    // A: 3 packs of 2 = 6 pieces. 24 − 6 = 18
    const a = await order(farm, amazon.id, [{ listingId: pack2.id, qty: 3 }]);
    expect(a.notOnShelf).toBe(false);
    const packedA = (await farm.post(`/shop/orders/${a.id}/pack`).expect(201)).body;
    expect(packedA).toMatchObject({ status: 'packed', locationName: 'Main' });
    expect(packedA.packedByName).toBeTruthy();
    expect(await onShelf()).toBe(18);
    await farm.post(`/shop/orders/${a.id}/pack`).expect(409); // never taken off twice
    expect(await onShelf()).toBe(18);

    // a count finds 15, so the ledger gets −3
    expect((await farm.post('/shop/shelf/count', { ...key, counted: 15, note: 'Three chipped' }).expect(201)).body).toMatchObject({ before: 18, diff: -3, onShelf: 15 });
    await farm.post('/shop/shelf/count', { ...key, counted: -1 }).expect(400);
    await farm.post('/shop/shelf/count', { ...key }).expect(400);

    // B: 4 singles + 2 packs of 2 = 8 pieces. 15 − 8 = 7
    const b = await order(farm, amazon.id, [{ listingId: single.id, qty: 4 }, { listingId: pack2.id, qty: 2 }]);
    await farm.post(`/shop/orders/${b.id}/pack`).expect(201);
    expect(await onShelf()).toBe(7);

    // C needs 8 packs of 2 = 16, only 7 there: refused, nothing moves, and the list flags it
    const c = await order(farm, amazon.id, [{ listingId: pack2.id, qty: 8 }]);
    expect(c.notOnShelf).toBe(true);
    const refused = (await farm.post(`/shop/orders/${c.id}/pack`).expect(409)).body;
    expect(refused.code).toBe('not_on_shelf');
    expect(refused.message).toBe('Not on shelf: Desk Dragon (Black) needs 16, 7 on the shelf');
    expect(refused.short).toEqual([{ itemId: dragon.id, variant: 'Black', label: 'Desk Dragon (Black)', needed: 16, onShelf: 7 }]);
    expect(await onShelf()).toBe(7);
    expect((await orders(farm)).find((o: { id: string }) => o.id === c.id)).toMatchObject({ status: 'to_pack', notOnShelf: true, canPackAt: [] });

    // cancelling the packed order A puts its 6 pieces back: 7 + 6 = 13
    await farm.post(`/shop/orders/${a.id}/cancel`, {}).expect(400);
    expect((await farm.post(`/shop/orders/${a.id}/cancel`, { reason: 'Buyer cancelled' }).expect(201)).body).toMatchObject({ status: 'cancelled', cancelReason: 'Buyer cancelled' });
    expect(await onShelf()).toBe(13);

    // the ledger shows every move, newest first: +6 unpack, −8, −3, −6, +24
    const moves = (await farm.get(`/shop/shelf/moves?itemId=${dragon.id}&variant=Black`).expect(200)).body;
    expect(moves.map((m: { qty: number }) => m.qty)).toEqual([6, -8, -3, -6, 24]);
    expect(moves.map((m: { type: string }) => m.type)).toEqual(['pack', 'pack', 'count', 'pack', 'harvest']);
    expect(moves.reduce((s: number, m: { qty: number }) => s + m.qty, 0)).toBe(13);
    // a typed stock figure is ignored: only the minimum is stored
    await farm.post('/shop/shelf/minimum', { ...key, minStock: 5, onHand: 999 }).expect(201);
    expect((await (await farm.get('/shop')).body.shelf[0]).onShelf).toBe(13);
  });

  it('orders move to pack → packed → shipped → delivered, and a return restocks only after the check', async () => {
    const { farm, dragon, amazon, pack2, key } = await setup('Flow');
    const onShelf = async () => (await shelfRow(farm, dragon.id)).onShelf;
    await farm.post('/shop/shelf/harvest', { ...key, pieces: 10 }).expect(201);
    const o = await order(farm, amazon.id, [{ listingId: pack2.id, qty: 2 }]); // 4 pieces
    await farm.post(`/shop/orders/${o.id}/ship`).expect(409); // not packed yet
    await farm.post(`/shop/orders/${o.id}/deliver`).expect(409);
    await farm.post(`/shop/orders/${o.id}/return`).expect(409);
    await farm.post(`/shop/orders/${o.id}/pack`).expect(201);
    await farm.patch(`/shop/orders/${o.id}`, { buyerCity: 'Late' }).expect(409);
    expect((await farm.post(`/shop/orders/${o.id}/ship`).expect(201)).body).toMatchObject({ status: 'shipped' });
    await farm.post(`/shop/orders/${o.id}/cancel`, { reason: 'Too late' }).expect(409);
    const delivered = (await farm.post(`/shop/orders/${o.id}/deliver`).expect(201)).body;
    expect(delivered.status).toBe('delivered');
    expect(delivered.shippedAt && delivered.deliveredAt).toBeTruthy();
    expect(await onShelf()).toBe(6);

    // marked returned: still 6 until a person checks it
    await farm.post(`/shop/orders/${o.id}/return-check`, { result: 'restock' }).expect(409);
    expect((await farm.post(`/shop/orders/${o.id}/return`).expect(201)).body).toMatchObject({ status: 'returned', returnCheck: 'pending' });
    expect(await onShelf()).toBe(6);
    await farm.post(`/shop/orders/${o.id}/return-check`, { result: 'maybe' }).expect(400);
    expect((await farm.post(`/shop/orders/${o.id}/return-check`, { result: 'restock' }).expect(201)).body.returnCheck).toBe('restocked');
    expect(await onShelf()).toBe(10); // 6 + the 4 that came back
    await farm.post(`/shop/orders/${o.id}/return-check`, { result: 'restock' }).expect(409); // only once
    expect(await onShelf()).toBe(10);

    // a damaged return is written off: nothing goes back
    const d = await order(farm, amazon.id, [{ listingId: pack2.id, qty: 1 }]); // 2 pieces
    await farm.post(`/shop/orders/${d.id}/pack`).expect(201);
    await farm.post(`/shop/orders/${d.id}/ship`).expect(201);
    await farm.post(`/shop/orders/${d.id}/return`).expect(201);
    expect((await farm.post(`/shop/orders/${d.id}/return-check`, { result: 'discard' }).expect(201)).body.returnCheck).toBe('discarded');
    expect(await onShelf()).toBe(8);
    await farm.post('/shop/orders/not-an-id/pack').expect(404);
  });

  it('restock asks for enough to reach twice the minimum, once', async () => {
    const { farm, dragon, key } = await setup('Restock');
    await farm.post('/shop/shelf/restock', key).expect(400); // no minimum yet
    await farm.post('/shop/shelf/harvest', { ...key, pieces: 3 }).expect(201);
    await farm.post('/shop/shelf/minimum', { ...key, minStock: -1 }).expect(400);
    await farm.post('/shop/shelf/minimum', { ...key, minStock: 10 }).expect(201);
    let row = await shelfRow(farm, dragon.id);
    expect(row).toMatchObject({ onShelf: 3, minStock: 10, low: true, needsRestock: true });
    expect(row.locations[0]).toMatchObject({ onShelf: 3, minStock: 10, low: true, restockPieces: 17, restock: null });
    expect((await overview(farm)).kpis.lowShelf).toBe(1);

    // twice the minimum is 20; 3 are there, so 17 are asked for
    const req = (await farm.post('/shop/shelf/restock', key).expect(201)).body;
    expect(req).toMatchObject({ pieces: 17, status: 'requested', createdBy: farm.userId, variant: 'Black' });
    await farm.post('/shop/shelf/restock', key).expect(409); // one open request at a time
    row = await shelfRow(farm, dragon.id);
    expect(row.locations[0].restock).toEqual({ id: req.id, pieces: 17, status: 'requested' });
    expect(row.needsRestock).toBe(false);
    const o = await overview(farm);
    expect(o.kpis.lowShelf).toBe(0); // low, but a restock is asked for
    expect(o.restocks).toHaveLength(1);

    // the plan sprint's functions
    const open = await openRestockRequests(shop, farm.tenantId);
    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({ id: req.id, itemName: 'Desk Dragon', variant: 'Black', locationName: 'Main', pieces: 17, status: 'requested' });
    expect(await markRestockPlanned(shop, farm.tenantId, 'nope')).toBeNull();
    expect(await markRestockPlanned(shop, farm.tenantId, req.id)).toMatchObject({ status: 'planned', pieces: 17 });
    expect(await markRestockPlanned(shop, farm.tenantId, req.id)).toBeNull(); // already planned
    expect((await shelfRow(farm, dragon.id)).locations[0].restock.status).toBe('planned');
    await farm.post('/shop/shelf/restock', key).expect(409);

    // part of the restock is harvested: 3 + 10 = 13, the request stays open
    await addShelfHarvest(shop, farm.tenantId, { ...key, pieces: 10, refType: 'printJob', refId: 'job-1' });
    expect((await shelfRow(farm, dragon.id)).locations[0]).toMatchObject({ onShelf: 13, restock: { status: 'planned' } });
    // the rest: 13 + 7 = 20 = twice the minimum, and the request is done
    expect((await addShelfHarvest(shop, farm.tenantId, { ...key, pieces: 7 })).onShelf).toBe(20);
    row = await shelfRow(farm, dragon.id);
    expect(row).toMatchObject({ onShelf: 20, low: false, needsRestock: false });
    expect(row.locations[0].restock).toBeNull();
    expect(await openRestockRequests(shop, farm.tenantId)).toEqual([]);
    await farm.post('/shop/shelf/restock', key).expect(400); // not below minimum any more
    await expect(addShelfHarvest(shop, farm.tenantId, { ...key, pieces: 0 })).rejects.toThrow();
  });

  it('dispatch today counts unpacked orders due today or earlier', async () => {
    const { farm, amazon, single, key } = await setup('Dispatch');
    await farm.post('/shop/shelf/harvest', { ...key, pieces: 5 }).expect(201);
    const late = await order(farm, amazon.id, [{ listingId: single.id, qty: 1 }], { dispatchBy: inDays(-2) });
    const today = await order(farm, amazon.id, [{ listingId: single.id, qty: 1 }], { dispatchBy: new Date().toISOString() });
    const later = await order(farm, amazon.id, [{ listingId: single.id, qty: 1 }], { dispatchBy: inDays(3) });
    expect([late.dispatchDue, today.dispatchDue, later.dispatchDue]).toEqual(['late', 'today', null]);
    expect((await overview(farm)).kpis).toMatchObject({ toPack: 3, dispatchToday: 2 });
    // the list puts the most urgent first
    expect((await orders(farm)).map((o: { id: string }) => o.id)).toEqual([late.id, today.id, later.id]);
    // packing clears it
    await farm.post(`/shop/orders/${today.id}/pack`).expect(201);
    expect((await overview(farm)).kpis).toMatchObject({ toPack: 2, dispatchToday: 1 });
    expect((await orders(farm)).find((o: { id: string }) => o.id === today.id).dispatchDue).toBeNull();
    await farm.post(`/shop/orders/${late.id}/cancel`, { reason: 'Out of time' }).expect(201);
    expect((await overview(farm)).kpis).toMatchObject({ toPack: 1, dispatchToday: 0 });
  });

  it('the dashboard summary adds up from records', async () => {
    const { farm, dragon, amazon, single, pack2, key } = await setup('Summary');
    expect(await shopSummary(shop, farm.tenantId)).toEqual({ toPack: 0, dispatchToday: 0, lowShelf: 0, soldThisWeek: 0, channels: 1 });
    await farm.post('/shop/shelf/harvest', { ...key, pieces: 6 }).expect(201);
    await farm.post('/shop/shelf/minimum', { ...key, minStock: 8 }).expect(201);
    await farm.post('/shop/shelf/minimum', { itemId: dragon.id, variant: 'White', minStock: 4 }).expect(201);
    await farm.post('/shop/shelf/minimum', { itemId: dragon.id, variant: 'White', minStock: 5 }).expect(201); // an edit, not a second row
    // sold this week: 2 × 499 + 1 × 299 = 1297, then 3 × 299 = 897 → 2194
    const a = await order(farm, amazon.id, [{ listingId: pack2.id, qty: 2 }, { listingId: single.id, qty: 1 }], { dispatchBy: inDays(-1) });
    await order(farm, amazon.id, [{ listingId: single.id, qty: 3 }], { dispatchBy: inDays(4) });
    // not counted: ordered ten days ago, and one cancelled
    await order(farm, amazon.id, [{ listingId: single.id, qty: 50 }], { orderedAt: inDays(-10), dispatchBy: inDays(4) });
    const gone = await order(farm, amazon.id, [{ listingId: single.id, qty: 7 }]);
    await farm.post(`/shop/orders/${gone.id}/cancel`, { reason: 'Duplicate' }).expect(201);
    // Black 6 < 8 and White 0 < 5 are low, nothing requested
    expect(await shopSummary(shop, farm.tenantId)).toEqual({ toPack: 3, dispatchToday: 1, lowShelf: 2, soldThisWeek: 2194, channels: 1 });
    expect((await overview(farm)).kpis).toEqual({ toPack: 3, dispatchToday: 1, lowShelf: 2, soldThisWeek: 2194, channels: 1 });

    await farm.post('/shop/shelf/restock', key).expect(201);
    await farm.post(`/shop/orders/${a.id}/pack`).expect(201); // 5 pieces off: 6 − 5 = 1
    // a returned order stops counting as sold: 2194 − 1297 = 897
    await farm.post(`/shop/orders/${a.id}/ship`).expect(201);
    await farm.post(`/shop/orders/${a.id}/return`).expect(201);
    expect(await shopSummary(shop, farm.tenantId)).toEqual({ toPack: 2, dispatchToday: 0, lowShelf: 1, soldThisWeek: 897, channels: 1 });
    expect((await shelfRow(farm, dragon.id)).onShelf).toBe(1);
  });

  it('with two locations, stock is kept and packed per location', async () => {
    const { farm, dragon, amazon, single, key } = await setup('Sites');
    const nagpur = (await farm.post('/settings/locations', { name: 'Nagpur' }).expect(201)).body;
    const o = await overview(farm);
    expect(o.multiLocation).toBe(true);
    const main = o.locations.find((l: { isDefault: boolean }) => l.isDefault);
    await farm.post('/shop/shelf/harvest', { ...key, pieces: 2 }).expect(201); // Main
    await farm.post('/shop/shelf/harvest', { ...key, locationId: nagpur.id, pieces: 9 }).expect(201);
    await farm.post('/shop/shelf/harvest', { ...key, locationId: farm.userId, pieces: 1 }).expect(404);
    await farm.post('/shop/shelf/minimum', { ...key, locationId: nagpur.id, minStock: 4 }).expect(201);
    const row = await shelfRow(farm, dragon.id);
    expect(row).toMatchObject({ onShelf: 11, minStock: 4, low: false });
    expect(row.locations.map((l: { locationName: string; onShelf: number; minStock: number }) => [l.locationName, l.onShelf, l.minStock])).toEqual([['Main', 2, 0], ['Nagpur', 9, 4]]);

    const ord = await order(farm, amazon.id, [{ listingId: single.id, qty: 5 }]);
    expect(ord).toMatchObject({ notOnShelf: false, canPackAt: [nagpur.id] });
    // Main only has 2
    const refused = (await farm.post(`/shop/orders/${ord.id}/pack`, { locationId: main.id }).expect(409)).body;
    expect(refused.message).toBe('Not on shelf: Desk Dragon (Black) needs 5, 2 on the shelf at Main');
    // with no location named it packs from the one that has the pieces
    expect((await farm.post(`/shop/orders/${ord.id}/pack`).expect(201)).body).toMatchObject({ status: 'packed', locationId: nagpur.id, locationName: 'Nagpur' });
    const after = await shelfRow(farm, dragon.id);
    expect(after.locations.map((l: { onShelf: number }) => l.onShelf)).toEqual([2, 4]);
    // the return goes back to where it was packed
    await farm.post(`/shop/orders/${ord.id}/ship`).expect(201);
    await farm.post(`/shop/orders/${ord.id}/return`).expect(201);
    await farm.post(`/shop/orders/${ord.id}/return-check`, { result: 'restock' }).expect(201);
    expect((await shelfRow(farm, dragon.id)).locations.map((l: { onShelf: number }) => l.onShelf)).toEqual([2, 9]);
  });

  it('owner, manager and packer edit; operator and accountant only view', async () => {
    const { farm, dragon, amazon, single, key } = await setup('Roles');
    await farm.post('/shop/shelf/harvest', { ...key, pieces: 20 }).expect(201);
    await farm.post('/shop/shelf/minimum', { ...key, minStock: 30 }).expect(201);
    const first = await order(farm, amazon.id, [{ listingId: single.id, qty: 1 }]);

    for (const role of ['operator', 'accountant'] as const) {
      const who = await farm.member(role);
      expect((await overview(who)).channels).toHaveLength(1);
      expect(await orders(who)).toHaveLength(1);
      await who.get(`/shop/shelf/moves?itemId=${dragon.id}&variant=Black`).expect(200);
      await who.post('/shop/channels', { kind: 'flipkart', accountName: 'Nope' }).expect(403);
      await who.patch(`/shop/channels/${amazon.id}`, { active: false }).expect(403);
      await who.post('/shop/listings', { channelId: amazon.id, sku: 'N', itemId: dragon.id, variant: 'White' }).expect(403);
      await who.patch(`/shop/listings/${single.id}`, { price: 1 }).expect(403);
      await who.post('/shop/orders', { channelId: amazon.id, externalId: 'N-1', dispatchBy: inDays(1), lines: [{ listingId: single.id, qty: 1 }] }).expect(403);
      await who.patch(`/shop/orders/${first.id}`, { buyerCity: 'X' }).expect(403);
      for (const action of ['pack', 'ship', 'deliver', 'cancel', 'return', 'return-check']) {
        await who.post(`/shop/orders/${first.id}/${action}`, { reason: 'Nope', result: 'restock' }).expect(403);
      }
      await who.post('/shop/shelf/minimum', { ...key, minStock: 1 }).expect(403);
      await who.post('/shop/shelf/count', { ...key, counted: 1 }).expect(403);
      await who.post('/shop/shelf/harvest', { ...key, pieces: 1 }).expect(403);
      await who.post('/shop/shelf/restock', key).expect(403);
    }

    for (const role of ['manager', 'packer'] as const) {
      const who = await farm.member(role);
      await who.post('/shop/channels', { kind: 'other', accountName: `Meesho ${role}` }).expect(201);
      await who.post('/shop/listings', { channelId: amazon.id, sku: `W-${role}`, itemId: dragon.id, variant: 'White' }).expect(201);
      const mine = await order(who, amazon.id, [{ listingId: single.id, qty: 2 }]);
      await who.post(`/shop/orders/${mine.id}/pack`).expect(201);
      await who.post(`/shop/orders/${mine.id}/ship`).expect(201);
      await who.post(`/shop/orders/${mine.id}/deliver`).expect(201);
      await who.post('/shop/shelf/count', { ...key, counted: 20 }).expect(201);
      await who.post('/shop/shelf/harvest', { ...key, pieces: 1 }).expect(201);
    }
    const packer = await farm.member('packer');
    await packer.post('/shop/shelf/restock', key).expect(201);
    await t.http().get('/api/shop').expect(401);
    // a super admin has no farm, so no shop
    await (await t.superAdmin()).get('/shop').expect(403);
  });

  it('is switched off with the module', async () => {
    const { farm, amazon, single } = await setup('Gate');
    const admin = await t.superAdmin();
    await admin.patch(`/admin/tenants/${farm.tenantId}`, { modules: ['orders', 'crm'] }).expect(200);
    await farm.get('/shop').expect(403);
    await farm.get('/shop/orders').expect(403);
    await farm.post('/shop/channels', { kind: 'flipkart', accountName: 'Hub' }).expect(403);
    await farm.post('/shop/orders', { channelId: amazon.id, externalId: 'G-1', dispatchBy: inDays(1), lines: [{ listingId: single.id, qty: 1 }] }).expect(403);
    await admin.patch(`/admin/tenants/${farm.tenantId}`, { modules: ['online_orders'] }).expect(200);
    await farm.get('/shop').expect(200);
  });

  it('keeps farms apart', async () => {
    const a = await setup('Mine');
    const b = await setup('Theirs');
    await a.farm.post('/shop/shelf/harvest', { ...a.key, pieces: 12 }).expect(201);
    await a.farm.post('/shop/shelf/minimum', { ...a.key, minStock: 20 }).expect(201);
    const mine = await order(a.farm, a.amazon.id, [{ listingId: a.single.id, qty: 2 }], { externalId: 'SAME-1' });

    // B sees only its own records
    const ob = await overview(b.farm);
    expect(ob.channels.map((c: { id: string }) => c.id)).toEqual([b.amazon.id]);
    expect(ob.listings.map((l: { id: string }) => l.id).sort()).toEqual([b.single.id, b.pack2.id].sort());
    expect(ob.shelf.every((r: { onShelf: number; minStock: number }) => r.onShelf === 0 && r.minStock === 0)).toBe(true);
    expect(ob.kpis).toMatchObject({ toPack: 0, lowShelf: 0, soldThisWeek: 0 });
    expect(await orders(b.farm)).toEqual([]);
    expect(await openRestockRequests(shop, b.farm.tenantId)).toEqual([]);

    // B cannot touch or build on A's records
    await b.farm.patch(`/shop/channels/${a.amazon.id}`, { active: false }).expect(404);
    await b.farm.patch(`/shop/listings/${a.single.id}`, { price: 1 }).expect(404);
    await b.farm.post('/shop/listings', { channelId: a.amazon.id, sku: 'Z', itemId: b.dragon.id, variant: 'Black' }).expect(404);
    await b.farm.post('/shop/listings', { channelId: b.amazon.id, sku: 'Z', itemId: a.dragon.id, variant: 'Black' }).expect(404);
    await b.farm.post('/shop/orders', { channelId: b.amazon.id, externalId: 'Z-1', dispatchBy: inDays(1), lines: [{ listingId: a.single.id, qty: 1 }] }).expect(404);
    await b.farm.post('/shop/orders', { channelId: a.amazon.id, externalId: 'Z-1', dispatchBy: inDays(1), lines: [{ listingId: a.single.id, qty: 1 }] }).expect(404);
    await b.farm.patch(`/shop/orders/${mine.id}`, { buyerCity: 'X' }).expect(404);
    for (const action of ['pack', 'ship', 'deliver', 'return']) await b.farm.post(`/shop/orders/${mine.id}/${action}`).expect(404);
    await b.farm.post(`/shop/orders/${mine.id}/cancel`, { reason: 'Not mine' }).expect(404);
    await b.farm.post(`/shop/orders/${mine.id}/return-check`, { result: 'restock' }).expect(404);
    await b.farm.post('/shop/shelf/harvest', { itemId: a.dragon.id, variant: 'Black', pieces: 5 }).expect(404);
    await b.farm.post('/shop/shelf/count', { itemId: a.dragon.id, variant: 'Black', counted: 0 }).expect(404);
    await b.farm.post('/shop/shelf/minimum', { itemId: a.dragon.id, variant: 'Black', minStock: 0 }).expect(404);
    await b.farm.post('/shop/shelf/restock', { itemId: a.dragon.id, variant: 'Black' }).expect(404);
    await b.farm.get(`/shop/shelf/moves?itemId=${a.dragon.id}&variant=Black`).expect(404);
    const aLoc = (await overview(a.farm)).locations[0].id;
    await b.farm.post('/shop/shelf/harvest', { ...b.key, locationId: aLoc, pieces: 5 }).expect(404);
    // the tenant never comes from the body
    const sneaky = (await b.farm.post('/shop/channels', { kind: 'other', accountName: 'Sneaky', tenantId: a.farm.tenantId }).expect(201)).body;
    expect((await overview(a.farm)).channels.some((c: { id: string }) => c.id === sneaky.id)).toBe(false);
    // the same external id on B's own channel is B's own order
    const theirs = (await b.farm.post('/shop/orders', { channelId: b.amazon.id, externalId: 'SAME-1', dispatchBy: inDays(1), lines: [{ listingId: b.single.id, qty: 1 }] }).expect(201)).body;
    expect(theirs).toMatchObject({ alreadyEntered: false });
    expect(theirs.id).not.toBe(mine.id);
    expect(await markRestockPlanned(shop, b.farm.tenantId, (await a.farm.post('/shop/shelf/restock', a.key).expect(201)).body.id)).toBeNull();

    // A is untouched
    const row = await shelfRow(a.farm, a.dragon.id);
    expect(row).toMatchObject({ onShelf: 12, minStock: 20 });
    expect(await orders(a.farm)).toHaveLength(1);
  });
});
