import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument, Schema as MSchema, Types } from 'mongoose';

const Id = MSchema.Types.ObjectId;

export const BILL_STATUSES = ['draft', 'ready', 'sent', 'cancelled'] as const;
export type BillStatus = (typeof BILL_STATUSES)[number];
export const PAYMENT_MODES = ['upi', 'bank', 'cash'] as const;
export type PaymentMode = (typeof PAYMENT_MODES)[number];
export const PRICE_TYPES = ['small', 'bulk'] as const;
export type PriceType = (typeof PRICE_TYPES)[number];

/* ---------- Bill: one per parcel, made when the parcel is delivered ----------
 * Money is stored in rupees with two decimals; every sum is done in paise.
 * Amount received, paid status, paid on and overdue are NOT stored: they are
 * worked out from payment allocations (spec: "Computed values"). */
@Schema({ timestamps: true })
export class Bill {
  @Prop({ type: Id, ref: 'Tenant', required: true, index: true }) tenantId: Types.ObjectId;
  @Prop({ type: Id, ref: 'Client', required: true, index: true }) clientId: Types.ObjectId;
  @Prop({ type: Id, ref: 'Parcel', required: true }) parcelId: Types.ObjectId;
  /** False once cancelled. One live bill per parcel (unique index below). */
  @Prop({ type: Boolean, default: true }) live: boolean;
  /** True only while the bill is being put together (lines, number). */
  @Prop({ type: Boolean, default: false }) building: boolean;
  /** prefix / financial year / sequence, e.g. INV/26-27/0001. Kept when cancelled. */
  @Prop({ type: String, default: '' }) number: string;
  /** Financial year by its first calendar year: 2026 = April 2026 to March 2027. */
  @Prop({ type: Number, default: null }) fy: number | null;
  @Prop({ type: Number, default: null }) seq: number | null;
  /** Bill date: a calendar day, stored as UTC midnight. */
  @Prop({ type: Date, required: true }) date: Date;
  @Prop({ type: Number, default: 0 }) subtotal: number;
  /** Optional packaging / shipping charge. */
  @Prop({ type: String, trim: true, default: '' }) extraLabel: string;
  @Prop({ type: Number, default: 0, min: 0 }) extraAmount: number;
  @Prop({ type: Number, default: 0 }) gstRate: number;
  /** intra = CGST + SGST (same state), inter = IGST, '' = not worked out yet. */
  @Prop({ type: String, enum: ['', 'intra', 'inter'], default: '' }) taxMode: string;
  @Prop({ type: Number, default: 0 }) cgst: number;
  @Prop({ type: Number, default: 0 }) sgst: number;
  @Prop({ type: Number, default: 0 }) igst: number;
  @Prop({ type: Number, default: 0 }) total: number;
  @Prop({ type: String, enum: BILL_STATUSES, default: 'draft', index: true }) status: BillStatus;
  /** Why the app is holding the bill in draft (filled by the app). */
  @Prop({ type: [String], default: [] }) holdReasons: string[];
  @Prop({ type: Date, default: null }) sentAt: Date | null;
  @Prop({ type: Id, ref: 'User', default: null }) sentBy: Types.ObjectId | null;
  /** Bill date + the client's payment terms. */
  @Prop({ type: Date, required: true }) dueOn: Date;
  @Prop({ type: String, default: '' }) cancelReason: string;
  @Prop({ type: Date, default: null }) cancelledAt: Date | null;
  @Prop({ type: Id, ref: 'User', default: null }) cancelledBy: Types.ObjectId | null;
  @Prop({ type: Id, ref: 'User', default: null }) createdBy: Types.ObjectId | null;
  createdAt: Date;
  updatedAt: Date;
}
export type BillDocument = HydratedDocument<Bill>;
export const BillSchema = SchemaFactory.createForClass(Bill);
// A parcel can never have two live bills, whatever races happen.
BillSchema.index({ parcelId: 1 }, { name: 'one_live_bill_per_parcel', unique: true, partialFilterExpression: { live: true } });
// A number is never used twice inside a farm's financial year.
BillSchema.index({ tenantId: 1, fy: 1, seq: 1 }, { name: 'bill_number_once', unique: true, partialFilterExpression: { seq: { $type: 'number' } } });

/* ---------- Bill line: quantity from the parcel, rate from the price list ---------- */
@Schema({ timestamps: true })
export class BillLine {
  @Prop({ type: Id, ref: 'Tenant', required: true, index: true }) tenantId: Types.ObjectId;
  @Prop({ type: Id, ref: 'Bill', required: true, index: true }) billId: Types.ObjectId;
  @Prop({ type: Id, ref: 'ParcelLine', default: null }) parcelLineId: Types.ObjectId | null;
  @Prop({ type: Id, ref: 'Item', required: true }) itemId: Types.ObjectId;
  /** Name and HSN as printed; frozen when the bill is sent. */
  @Prop({ type: String, default: '' }) itemName: string;
  @Prop({ type: String, default: '' }) hsn: string;
  @Prop({ type: String, default: '' }) variant: string;
  @Prop({ type: Number, required: true, min: 1 }) qty: number;
  /** Which price was used: the order's type. */
  @Prop({ type: String, enum: PRICE_TYPES, default: 'small' }) type: PriceType;
  /** null = "Price missing". Saved on the line: later price changes never alter a sent bill. */
  @Prop({ type: Number, default: null }) rate: number | null;
  @Prop({ type: Number, default: 0 }) amount: number;
  @Prop({ type: Id, ref: 'OrderLine', default: null }) orderLineId: Types.ObjectId | null;
  createdAt: Date;
}
export type BillLineDocument = HydratedDocument<BillLine>;
export const BillLineSchema = SchemaFactory.createForClass(BillLine);

/* ---------- Bill counter: the last sequence used per farm and financial year ---------- */
@Schema()
export class BillCounter {
  @Prop({ type: Id, ref: 'Tenant', required: true }) tenantId: Types.ObjectId;
  @Prop({ type: Number, required: true }) fy: number;
  /** No default: the first $inc on the upsert creates it. */
  @Prop({ type: Number }) seq: number;
}
export const BillCounterSchema = SchemaFactory.createForClass(BillCounter);
BillCounterSchema.index({ tenantId: 1, fy: 1 }, { unique: true });

/* ---------- Payment: one receipt that can settle several bills ---------- */
@Schema({ _id: false })
export class Allocation {
  @Prop({ type: Id, ref: 'Bill', required: true }) billId: Types.ObjectId;
  /** Rupees settled on that bill by this payment (money received plus TDS). */
  @Prop({ type: Number, required: true, min: 0 }) amount: number;
}
const AllocationSchema = SchemaFactory.createForClass(Allocation);

@Schema({ timestamps: true })
export class Payment {
  @Prop({ type: Id, ref: 'Tenant', required: true, index: true }) tenantId: Types.ObjectId;
  @Prop({ type: Id, ref: 'Client', required: true, index: true }) clientId: Types.ObjectId;
  /** Calendar day, UTC midnight. */
  @Prop({ type: Date, required: true }) date: Date;
  /** Money that reached the farm. */
  @Prop({ type: Number, required: true, min: 0 }) amount: number;
  @Prop({ type: String, enum: PAYMENT_MODES, required: true }) mode: PaymentMode;
  @Prop({ type: String, trim: true, default: '' }) reference: string;
  /** Tax the client held back; it settles bills like money does. */
  @Prop({ type: Number, default: 0, min: 0 }) tdsDeducted: number;
  @Prop({ type: [AllocationSchema], default: [] }) allocations: Allocation[];
  @Prop({ type: String, default: '' }) note: string;
  @Prop({ type: Id, ref: 'User', default: null }) createdBy: Types.ObjectId | null;
  /** A removed payment is kept for the record but counts nowhere. */
  @Prop({ type: Date, default: null }) removedAt: Date | null;
  @Prop({ type: Id, ref: 'User', default: null }) removedBy: Types.ObjectId | null;
  createdAt: Date;
}
export type PaymentDocument = HydratedDocument<Payment>;
export const PaymentSchema = SchemaFactory.createForClass(Payment);
PaymentSchema.index({ tenantId: 1, 'allocations.billId': 1 });

/* ---------- Price: one row per client and item, a Small and a Bulk price ---------- */
@Schema({ timestamps: true })
export class Price {
  @Prop({ type: Id, ref: 'Tenant', required: true, index: true }) tenantId: Types.ObjectId;
  @Prop({ type: Id, ref: 'Client', required: true, index: true }) clientId: Types.ObjectId;
  @Prop({ type: Id, ref: 'Item', required: true }) itemId: Types.ObjectId;
  /** '' = all colours. A row for one variant wins over the all-colours row. */
  @Prop({ type: String, trim: true, default: '' }) variant: string;
  @Prop({ type: Number, default: null, min: 0 }) small: number | null;
  @Prop({ type: Number, default: null, min: 0 }) bulk: number | null;
  @Prop({ type: Id, ref: 'User', default: null }) updatedBy: Types.ObjectId | null;
  @Prop({ type: String, default: '' }) updatedByName: string;
  createdAt: Date;
  updatedAt: Date;
}
export type PriceDocument = HydratedDocument<Price>;
export const PriceSchema = SchemaFactory.createForClass(Price);
PriceSchema.index({ tenantId: 1, clientId: 1, itemId: 1, variant: 1 }, { unique: true });

/* ---------- Price history: every change, old and new ---------- */
@Schema()
export class PriceHistory {
  @Prop({ type: Id, ref: 'Tenant', required: true, index: true }) tenantId: Types.ObjectId;
  @Prop({ type: Id, ref: 'Price', required: true, index: true }) priceId: Types.ObjectId;
  @Prop({ type: Id, ref: 'Client', required: true }) clientId: Types.ObjectId;
  @Prop({ type: Id, ref: 'Item', required: true }) itemId: Types.ObjectId;
  @Prop({ type: String, default: '' }) variant: string;
  @Prop({ type: String, enum: PRICE_TYPES, required: true }) field: PriceType;
  @Prop({ type: Number, default: null }) old: number | null;
  @Prop({ type: Number, default: null }) new: number | null;
  @Prop({ type: Date, required: true }) at: Date;
  @Prop({ type: Id, ref: 'User', default: null }) by: Types.ObjectId | null;
  @Prop({ type: String, default: '' }) byName: string;
  /** edit = typed in the grid, percent = raise / lower, import = CSV, bill = asked for on a bill. */
  @Prop({ type: String, enum: ['edit', 'percent', 'import', 'bill'], default: 'edit' }) source: string;
}
export type PriceHistoryDocument = HydratedDocument<PriceHistory>;
export const PriceHistorySchema = SchemaFactory.createForClass(PriceHistory);
