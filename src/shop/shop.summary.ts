import { ShopService, type Tid, farmDay, farmWeekStart } from './shop.service.js';

export interface ShopSummary {
  /** Online orders waiting to be packed. */
  toPack: number;
  /** Not packed, and the dispatch-by day is today or already past ("Dispatch today"). */
  dispatchToday: number;
  /** Item + variant + location below its minimum with no open restock request ("Low shelf stock"). */
  lowShelf: number;
  /** Rupees of orders placed since Monday (farm time), without cancelled and returned ones. */
  soldThisWeek: number;
  /** Active sales channels. */
  channels: number;
}

/**
 * The Online orders part of the Home dashboard and of the notification rules,
 * worked out from records. ShopModule exports ShopService, so any module that
 * imports ShopModule can inject it and call `shopSummary(shop, tenantId)`.
 */
export async function shopSummary(shop: ShopService, tenantId: Tid, now = new Date()): Promise<ShopSummary> {
  const t = shop.oid(tenantId);
  const today = farmDay(now);
  const monday = farmWeekStart(now);
  const [toPack, recent, board, channels] = await Promise.all([
    shop.orders.find({ tenantId: t, status: 'to_pack' }).select('dispatchBy').lean(),
    // one extra day each side of the week so the farm's time zone never cuts an order off
    shop.orders
      .find({ tenantId: t, status: { $nin: ['cancelled', 'returned'] }, orderedAt: { $gte: new Date(now.getTime() - 9 * 86_400_000) } })
      .select('orderedAt lines')
      .lean(),
    shop.shelfBoard(t),
    shop.channels.countDocuments({ tenantId: t, active: true }),
  ]);
  return {
    toPack: toPack.length,
    dispatchToday: toPack.filter((o) => farmDay(o.dispatchBy) <= today).length,
    lowShelf: board.reduce((n, row) => n + row.locations.filter((l) => l.low && !l.restock).length, 0),
    soldThisWeek: recent
      .filter((o) => farmDay(o.orderedAt) >= monday && farmDay(o.orderedAt) <= today)
      .reduce((sum, o) => sum + o.lines.reduce((s, l) => s + l.qty * l.price, 0), 0),
    channels,
  };
}
