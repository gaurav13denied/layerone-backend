/**
 * NOT IMPLEMENTED. The boundary where marketplace and website APIs will plug in.
 *
 * LayerOne has no Amazon Selling Partner API, Flipkart Seller API, Shopify or
 * WooCommerce access yet (each needs registration and approval), so there is
 * no class that implements this interface and nothing in the app calls it.
 * Until one exists every channel's status is `manual`: a person types orders
 * in under Online orders, and the unique (channel, externalId) index makes
 * re-entry idempotent exactly as a sync would be.
 *
 * When access is granted, write one adapter per `SalesChannel.kind`, store its
 * credentials encrypted (SalesChannel.credentialsRef), call `fetchNewOrders`
 * every 5 minutes or from a webhook, and save each result through
 * `ShopService.createOrder` (which today always records `source: 'manual'`;
 * add a `sync` source there at the same time).
 */
export interface FetchedShopOrder {
  externalId: string;
  orderedAt: Date;
  dispatchBy: Date;
  buyerCity: string;
  lines: { sku: string; title: string; qty: number; price: number }[];
}

export interface ChannelAdapter {
  /** The `SalesChannel.kind` this adapter serves. */
  readonly kind: string;
  /** New orders since `since`. Must be safe to call twice for the same period. */
  fetchNewOrders(channelId: string, since: Date | null): Promise<FetchedShopOrder[]>;
  /** Tell the marketplace the parcel was handed to the courier. */
  markShipped(channelId: string, externalId: string): Promise<void>;
}
