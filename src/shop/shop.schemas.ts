import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument, Schema as MSchema, Types } from 'mongoose';

const OID = MSchema.Types.ObjectId;

export const CHANNEL_KINDS = ['amazon', 'flipkart', 'shopify', 'woocommerce', 'other'] as const;
export type ChannelKind = (typeof CHANNEL_KINDS)[number];
/** The farm's own website shops: their orders get a LayerOne bill (Billing sprint). */
export const WEBSITE_KINDS: string[] = ['shopify', 'woocommerce'];
export const CHANNEL_LABEL: Record<string, string> = {
  amazon: 'Amazon',
  flipkart: 'Flipkart',
  shopify: 'Shopify',
  woocommerce: 'WooCommerce',
  other: 'Other',
};
/** The tab an order sits under: Amazon, Flipkart, Website or Other. */
export const groupOf = (kind: string) => (WEBSITE_KINDS.includes(kind) ? 'website' : kind);

/**
 * `manual` = orders are typed in by a person. It is the only status the app
 * sets today, because no marketplace API is connected (see shop.adapter.ts).
 * `connected` and `error` are reserved for the day an adapter exists.
 */
export const CHANNEL_STATUSES = ['manual', 'connected', 'error'] as const;

export const ORDER_STATUSES = ['to_pack', 'packed', 'shipped', 'delivered', 'cancelled', 'returned'] as const;
export type ShopOrderStatus = (typeof ORDER_STATUSES)[number];
export const MOVE_TYPES = ['harvest', 'pack', 'count', 'return'] as const;
export type ShelfMoveType = (typeof MOVE_TYPES)[number];
export const RESTOCK_STATUSES = ['requested', 'planned', 'done'] as const;
export const OPEN_RESTOCK = ['requested', 'planned'];

/* ---------- salesChannels: one per marketplace or website account ---------- */
@Schema({ timestamps: true })
export class SalesChannel {
  @Prop({ type: OID, ref: 'Tenant', required: true, index: true }) tenantId: Types.ObjectId;
  @Prop({ type: String, enum: CHANNEL_KINDS, required: true }) kind: string;
  @Prop({ type: String, required: true, trim: true }) accountName: string;
  /** Pointer to encrypted credentials. Always empty: nothing is stored until an adapter is built. */
  @Prop({ type: String, default: '' }) credentialsRef: string;
  @Prop({ type: String, enum: CHANNEL_STATUSES, default: 'manual' }) status: string;
  /** Set only by a real sync, so it stays null today. */
  @Prop({ type: Date, default: null }) lastSyncAt: Date | null;
  @Prop({ type: Boolean, default: true }) active: boolean;
  @Prop({ type: OID, ref: 'User', default: null }) createdBy: Types.ObjectId | null;
  createdAt: Date;
}
export type SalesChannelDocument = HydratedDocument<SalesChannel>;
export const SalesChannelSchema = SchemaFactory.createForClass(SalesChannel);

/* ---------- listings: a marketplace product linked once to a catalog item ---------- */
@Schema({ timestamps: true })
export class Listing {
  @Prop({ type: OID, ref: 'Tenant', required: true, index: true }) tenantId: Types.ObjectId;
  @Prop({ type: OID, ref: 'SalesChannel', required: true }) channelId: Types.ObjectId;
  /** Amazon SKU, Flipkart SKU or website handle. */
  @Prop({ type: String, required: true, trim: true }) sku: string;
  @Prop({ type: String, trim: true, default: '' }) title: string;
  @Prop({ type: OID, ref: 'Item', required: true }) itemId: Types.ObjectId;
  @Prop({ type: String, trim: true, default: '' }) variant: string;
  /** A pack of 2 = 2 pieces off the shelf per unit sold. */
  @Prop({ type: Number, default: 1, min: 1 }) piecesPerUnit: number;
  @Prop({ type: Number, default: 0, min: 0 }) price: number;
  @Prop({ type: Boolean, default: true }) active: boolean;
  @Prop({ type: OID, ref: 'User', default: null }) createdBy: Types.ObjectId | null;
  createdAt: Date;
}
export type ListingDocument = HydratedDocument<Listing>;
export const ListingSchema = SchemaFactory.createForClass(Listing);
ListingSchema.index({ tenantId: 1, channelId: 1, sku: 1 }, { unique: true });

/* ---------- shelfItems: the minimum to keep; stock itself is Σ shelfMoves ---------- */
@Schema({ timestamps: true })
export class ShelfItem {
  @Prop({ type: OID, ref: 'Tenant', required: true, index: true }) tenantId: Types.ObjectId;
  @Prop({ type: OID, ref: 'Item', required: true }) itemId: Types.ObjectId;
  @Prop({ type: String, trim: true, default: '' }) variant: string;
  @Prop({ type: OID, ref: 'Location', required: true }) locationId: Types.ObjectId;
  /** Below it: "Low shelf stock". */
  @Prop({ type: Number, default: 0, min: 0 }) minStock: number;
  @Prop({ type: OID, ref: 'User', default: null }) createdBy: Types.ObjectId | null;
}
export type ShelfItemDocument = HydratedDocument<ShelfItem>;
export const ShelfItemSchema = SchemaFactory.createForClass(ShelfItem);
ShelfItemSchema.index({ tenantId: 1, itemId: 1, variant: 1, locationId: 1 }, { unique: true });

/* ---------- shopOrders: one marketplace or website order ---------- */
@Schema({ _id: false })
export class ShopOrderLine {
  @Prop({ type: OID, ref: 'Listing', required: true }) listingId: Types.ObjectId;
  @Prop({ type: Number, required: true, min: 1 }) qty: number;
  /** Rupees per unit sold. */
  @Prop({ type: Number, required: true, min: 0 }) price: number;
}
const ShopOrderLineSchema = SchemaFactory.createForClass(ShopOrderLine);

@Schema({ timestamps: true })
export class ShopOrder {
  @Prop({ type: OID, ref: 'Tenant', required: true, index: true }) tenantId: Types.ObjectId;
  @Prop({ type: OID, ref: 'SalesChannel', required: true }) channelId: Types.ObjectId;
  /** The marketplace's own order number, e.g. Amazon 408-2291-7731. Unique per channel. */
  @Prop({ type: String, required: true, trim: true }) externalId: string;
  @Prop({ type: Date, required: true }) orderedAt: Date;
  @Prop({ type: Date, required: true }) dispatchBy: Date;
  @Prop({ type: String, trim: true, default: '' }) buyerCity: string;
  @Prop({ type: [ShopOrderLineSchema], default: [] }) lines: ShopOrderLine[];
  @Prop({ type: String, enum: ORDER_STATUSES, default: 'to_pack', index: true }) status: string;
  /** Where it was packed from. */
  @Prop({ type: OID, ref: 'Location', default: null }) locationId: Types.ObjectId | null;
  @Prop({ type: OID, ref: 'User', default: null }) packedBy: Types.ObjectId | null;
  @Prop({ type: Date, default: null }) packedAt: Date | null;
  @Prop({ type: Date, default: null }) shippedAt: Date | null;
  @Prop({ type: Date, default: null }) deliveredAt: Date | null;
  @Prop({ type: Date, default: null }) cancelledAt: Date | null;
  @Prop({ type: String, default: '' }) cancelReason: string;
  @Prop({ type: Date, default: null }) returnedAt: Date | null;
  /** A return reaches the shelf only after a person checks it. */
  @Prop({ type: String, enum: ['', 'pending', 'restocked', 'discarded'], default: '' }) returnCheck: string;
  @Prop({ type: OID, ref: 'User', default: null }) returnCheckedBy: Types.ObjectId | null;
  /** Website orders get a LayerOne bill (Billing sprint reads this); marketplaces bill their own. */
  @Prop({ type: Boolean, default: false }) needsBill: boolean;
  /** How the order arrived. Only `manual` exists until a channel adapter is built. */
  @Prop({ type: String, enum: ['manual', 'sync'], default: 'manual' }) source: string;
  @Prop({ type: OID, ref: 'User', default: null }) createdBy: Types.ObjectId | null;
  createdAt: Date;
}
export type ShopOrderDocument = HydratedDocument<ShopOrder>;
export const ShopOrderSchema = SchemaFactory.createForClass(ShopOrder);
ShopOrderSchema.index({ tenantId: 1, channelId: 1, externalId: 1 }, { unique: true });

/* ---------- shelfMoves: the ledger shelf stock is computed from ---------- */
@Schema({ timestamps: true })
export class ShelfMove {
  @Prop({ type: OID, ref: 'Tenant', required: true, index: true }) tenantId: Types.ObjectId;
  @Prop({ type: OID, ref: 'Item', required: true }) itemId: Types.ObjectId;
  @Prop({ type: String, trim: true, default: '' }) variant: string;
  @Prop({ type: OID, ref: 'Location', required: true }) locationId: Types.ObjectId;
  /** + harvest, − pack (+ when a packed order is cancelled), ± count, + return. */
  @Prop({ type: Number, required: true }) qty: number;
  @Prop({ type: String, enum: MOVE_TYPES, required: true }) type: string;
  /** shopOrder, printJob, restockRequest, count or manual. */
  @Prop({ type: String, default: '' }) refType: string;
  @Prop({ type: String, default: '' }) refId: string;
  @Prop({ type: String, default: '' }) note: string;
  @Prop({ type: Date, required: true }) at: Date;
  @Prop({ type: OID, ref: 'User', default: null }) by: Types.ObjectId | null;
}
export type ShelfMoveDocument = HydratedDocument<ShelfMove>;
export const ShelfMoveSchema = SchemaFactory.createForClass(ShelfMove);
ShelfMoveSchema.index({ tenantId: 1, itemId: 1, variant: 1, locationId: 1 });

/* ---------- restockRequests: "Add restock to plan", picked up by the weekly plan ---------- */
@Schema({ timestamps: true })
export class RestockRequest {
  @Prop({ type: OID, ref: 'Tenant', required: true, index: true }) tenantId: Types.ObjectId;
  @Prop({ type: OID, ref: 'Item', required: true }) itemId: Types.ObjectId;
  @Prop({ type: String, trim: true, default: '' }) variant: string;
  @Prop({ type: OID, ref: 'Location', required: true }) locationId: Types.ObjectId;
  /** Enough to reach twice the minimum when it was asked for. */
  @Prop({ type: Number, required: true, min: 1 }) pieces: number;
  @Prop({ type: String, enum: RESTOCK_STATUSES, default: 'requested' }) status: string;
  @Prop({ type: Date, default: null }) plannedAt: Date | null;
  @Prop({ type: Date, default: null }) doneAt: Date | null;
  @Prop({ type: OID, ref: 'User', default: null }) createdBy: Types.ObjectId | null;
  createdAt: Date;
}
export type RestockRequestDocument = HydratedDocument<RestockRequest>;
export const RestockRequestSchema = SchemaFactory.createForClass(RestockRequest);
