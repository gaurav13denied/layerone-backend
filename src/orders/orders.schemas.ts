import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument, Schema as MSchema, Types } from 'mongoose';

const Id = MSchema.Types.ObjectId;

/** Spec: "Every order has one status, set mostly by the app". */
export const ORDER_STATUSES = [
  'draft',
  'open',
  'in_production',
  'part_sent',
  'sent',
  'closed',
  'short_closed',
  'cancelled',
] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];
/** Statuses the status engine moves between on its own. */
export const ACTIVE_STATUSES: OrderStatus[] = ['open', 'in_production', 'part_sent', 'sent'];
/** Statuses only a person sets; the engine never touches these. */
export const MANUAL_STATUSES: OrderStatus[] = ['draft', 'short_closed', 'cancelled'];

export const BAD_REASONS = ['Stringing', 'Warped', 'Layer shift', 'Broke off plate', 'Other'] as const;

export const COURIERS = ['shiprocket', 'local'] as const;
export const DELIVERY_STATUSES = [
  'booked',
  'picked_up',
  'in_transit',
  'out_for_delivery',
  'delivered',
  'returned',
] as const;
export type DeliveryStatus = (typeof DELIVERY_STATUSES)[number];

/* ---------- the client's PO document. The bytes live in FilesService (ownerType 'order'). ---------- */
@Schema({ _id: false })
export class PoFile {
  @Prop({ type: String, required: true }) id: string;
  @Prop({ type: String, required: true }) name: string;
  @Prop({ type: String, required: true }) mimeType: string;
  @Prop({ type: Number, required: true }) size: number;
  @Prop({ type: Date, required: true }) uploadedAt: Date;
}
export const PoFileSchema = SchemaFactory.createForClass(PoFile);

/* ---------- Order: a client's purchase. No prices: they live in Billing. ---------- */
@Schema({ timestamps: true })
export class Order {
  @Prop({ type: Id, ref: 'Tenant', required: true, index: true }) tenantId: Types.ObjectId;
  @Prop({ type: Id, ref: 'Client', required: true, index: true }) clientId: Types.ObjectId;
  /** Running number inside the farm; shown when no reference was typed. */
  @Prop({ type: Number, required: true }) number: number;
  /** The client's own reference for the order, e.g. "WA 10 Oct". */
  @Prop({ type: String, trim: true, default: '' }) ref: string;
  @Prop({ type: String, trim: true, default: '' }) poNumber: string;
  /** Optional photo or PDF of the client's PO. Set only by the PO file routes. */
  @Prop({ type: PoFileSchema, default: null }) poFile?: PoFile | null;
  /** Calendar dates, stored as UTC midnight. */
  @Prop({ type: Date, required: true }) orderDate: Date;
  @Prop({ type: Date, required: true, index: true }) dueDate: Date;
  /** Decides which price a bill uses. */
  @Prop({ type: String, enum: ['small', 'bulk'], default: 'small' }) type: string;
  @Prop({ type: String, enum: ORDER_STATUSES, default: 'open', index: true }) status: OrderStatus;
  /** 'whatsapp' is reserved for approved WhatsApp drafts (later sprint). */
  @Prop({ type: String, enum: ['manual', 'whatsapp'], default: 'manual' }) source: string;
  @Prop({ type: Id, default: null }) draftId: Types.ObjectId | null;
  /** When the order-confirmed message was sent. */
  @Prop({ type: Date, default: null }) confirmedAt: Date | null;
  @Prop({ type: String, default: '' }) note: string;
  @Prop({ type: String, default: '' }) cancelReason: string;
  @Prop({ type: String, default: '' }) shortCloseReason: string;
  @Prop({ type: Id, ref: 'User', default: null }) createdBy: Types.ObjectId | null;
  @Prop({ type: Id, ref: 'User', default: null }) updatedBy: Types.ObjectId | null;
  createdAt: Date;
  updatedAt: Date;
}
export type OrderDocument = HydratedDocument<Order>;
export const OrderSchema = SchemaFactory.createForClass(Order);
OrderSchema.index({ tenantId: 1, number: 1 }, { unique: true });

/* ---------- Order line: one item and quantity ---------- */
@Schema({ timestamps: true })
export class OrderLine {
  @Prop({ type: Id, ref: 'Tenant', required: true, index: true }) tenantId: Types.ObjectId;
  @Prop({ type: Id, ref: 'Order', required: true, index: true }) orderId: Types.ObjectId;
  @Prop({ type: Id, ref: 'Client', required: true, index: true }) clientId: Types.ObjectId;
  @Prop({ type: Id, ref: 'Item', required: true, index: true }) itemId: Types.ObjectId;
  /** One of the item's variants, or '' when the item has none. */
  @Prop({ type: String, trim: true, default: '' }) variant: string;
  /** Quantity as the client counts it (e.g. 20 pairs). */
  @Prop({ type: Number, required: true, min: 1 }) qty: number;
  /** Pieces per unit: 2 for pairs. Ordered pieces = qty × packOf. */
  @Prop({ type: Number, default: 1, min: 1 }) packOf: number;
  @Prop({ type: String, default: '' }) note: string;
  createdAt: Date;
}
export type OrderLineDocument = HydratedDocument<OrderLine>;
export const OrderLineSchema = SchemaFactory.createForClass(OrderLine);

/* ---------- Harvest: good and bad pieces confirmed against an order line.
 * Recorded by hand here ("Record printed pieces"); the Printing sprint will
 * create the same records from printer jobs. ---------- */
@Schema({ timestamps: true })
export class Harvest {
  @Prop({ type: Id, ref: 'Tenant', required: true, index: true }) tenantId: Types.ObjectId;
  @Prop({ type: Id, ref: 'OrderLine', required: true, index: true }) orderLineId: Types.ObjectId;
  @Prop({ type: Id, ref: 'Order', required: true, index: true }) orderId: Types.ObjectId;
  @Prop({ type: Id, ref: 'Item', required: true }) itemId: Types.ObjectId;
  @Prop({ type: String, default: '' }) variant: string;
  /** Whose printed stock the good pieces go into. */
  @Prop({ type: Id, ref: 'Location', required: true, index: true }) locationId: Types.ObjectId;
  @Prop({ type: Number, required: true, min: 0 }) good: number;
  @Prop({ type: Number, default: 0, min: 0 }) bad: number;
  /** Required when bad > 0. */
  @Prop({ type: String, default: '' }) badReason: string;
  @Prop({ type: Id, ref: 'User', default: null }) harvestedBy: Types.ObjectId | null;
  @Prop({ type: Date, required: true }) harvestedAt: Date;
  @Prop({ type: Id, default: null }) printerId: Types.ObjectId | null;
  @Prop({ type: Id, default: null }) printJobId: Types.ObjectId | null;
  createdAt: Date;
}
export type HarvestDocument = HydratedDocument<Harvest>;
export const HarvestSchema = SchemaFactory.createForClass(Harvest);

/* ---------- Parcel: one shipment to one client ---------- */
@Schema({ timestamps: true })
export class Parcel {
  @Prop({ type: Id, ref: 'Tenant', required: true, index: true }) tenantId: Types.ObjectId;
  @Prop({ type: Id, ref: 'Client', required: true, index: true }) clientId: Types.ObjectId;
  /** Ships-from location; it decides the courier type. */
  @Prop({ type: Id, ref: 'Location', required: true, index: true }) locationId: Types.ObjectId;
  @Prop({ type: Date, required: true }) shippedOn: Date;
  @Prop({ type: String, enum: COURIERS, required: true }) courier: string;
  @Prop({ type: String, trim: true, default: '' }) awb: string;
  /** When the shipped message was sent. */
  @Prop({ type: Date, default: null }) trackingSentAt: Date | null;
  @Prop({ type: String, enum: DELIVERY_STATUSES, default: 'booked', index: true }) deliveryStatus: DeliveryStatus;
  @Prop({ type: Date, default: null }) deliveredOn: Date | null;
  /** Filled by the app: shipped on + the location's delivery days. */
  @Prop({ type: Date, required: true }) expectedBy: Date;
  /** Set by Billing when the parcel's bill is made. */
  @Prop({ type: Id, default: null }) billId: Types.ObjectId | null;
  @Prop({ type: String, default: '' }) note: string;
  @Prop({ type: Id, ref: 'User', default: null }) createdBy: Types.ObjectId | null;
  createdAt: Date;
  updatedAt: Date;
}
export type ParcelDocument = HydratedDocument<Parcel>;
export const ParcelSchema = SchemaFactory.createForClass(Parcel);

/* ---------- Parcel line: items in the parcel ---------- */
@Schema({ timestamps: true })
export class ParcelLine {
  @Prop({ type: Id, ref: 'Tenant', required: true, index: true }) tenantId: Types.ObjectId;
  @Prop({ type: Id, ref: 'Parcel', required: true, index: true }) parcelId: Types.ObjectId;
  @Prop({ type: Id, ref: 'Client', required: true }) clientId: Types.ObjectId;
  @Prop({ type: Id, ref: 'Item', required: true }) itemId: Types.ObjectId;
  @Prop({ type: String, default: '' }) variant: string;
  /** Pieces. */
  @Prop({ type: Number, required: true, min: 1 }) qty: number;
  /** Which order line it fills; empty for extras. */
  @Prop({ type: Id, ref: 'OrderLine', default: null, index: true }) orderLineId: Types.ObjectId | null;
  /** True when the item is on no open order. */
  @Prop({ type: Boolean, default: false }) extra: boolean;
  createdAt: Date;
}
export type ParcelLineDocument = HydratedDocument<ParcelLine>;
export const ParcelLineSchema = SchemaFactory.createForClass(ParcelLine);

/* ---------- Tracking event: one status change of a parcel ---------- */
@Schema({ timestamps: true })
export class TrackingEvent {
  @Prop({ type: Id, ref: 'Tenant', required: true, index: true }) tenantId: Types.ObjectId;
  @Prop({ type: Id, ref: 'Parcel', required: true, index: true }) parcelId: Types.ObjectId;
  @Prop({ type: String, enum: DELIVERY_STATUSES, required: true }) status: DeliveryStatus;
  @Prop({ type: String, trim: true, default: '' }) location: string;
  @Prop({ type: Date, required: true }) at: Date;
  /** 'manual' = a person updated it; 'webhook' / 'check' are for the courier API. */
  @Prop({ type: String, enum: ['manual', 'webhook', 'check'], default: 'manual' }) source: string;
  @Prop({ type: Id, ref: 'User', default: null }) by: Types.ObjectId | null;
  createdAt: Date;
}
export type TrackingEventDocument = HydratedDocument<TrackingEvent>;
export const TrackingEventSchema = SchemaFactory.createForClass(TrackingEvent);
