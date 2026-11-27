import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument, Schema as MSchema, Types } from 'mongoose';

/* ---------- Filament line: one material, brand and colour at one location ----------
 * kgOnHand, pricePerKgLatest and lastCountAt are NOT stored here: they are
 * worked out from stock moves and confirmed supplier bills (spec: "Computed values"). */
@Schema({ timestamps: true })
export class FilamentLine {
  @Prop({ type: MSchema.Types.ObjectId, ref: 'Tenant', required: true, index: true })
  tenantId: Types.ObjectId;
  @Prop({ type: MSchema.Types.ObjectId, ref: 'Location', required: true, index: true })
  locationId: Types.ObjectId;
  /** e.g. PLA */
  @Prop({ type: String, required: true, trim: true }) material: string;
  /** e.g. PolyMax */
  @Prop({ type: String, trim: true, default: '' }) brand: string;
  /** e.g. Black */
  @Prop({ type: String, required: true, trim: true }) colour: string;
  /** "#rrggbb" for the swatch; empty when not set. */
  @Prop({ type: String, trim: true, default: '' }) colourHex: string;
  @Prop({ type: Number, default: 1, min: 0.05 }) spoolKg: number;
  @Prop({ type: Number, default: 20, min: 0 }) safetyPct: number;
  @Prop({ type: Boolean, default: true }) active: boolean;
  createdAt: Date;
  updatedAt: Date;
}
export type FilamentLineDocument = HydratedDocument<FilamentLine>;
export const FilamentLineSchema = SchemaFactory.createForClass(FilamentLine);

export const MOVE_TYPES = ['opening', 'purchase', 'used', 'waste', 'count_adjust'] as const;
export type MoveType = (typeof MOVE_TYPES)[number];

/* ---------- Stock move: every change to filament stock (the ledger) ----------
 * kg is signed: opening and purchase are +, used and waste are −, count adjust is ±. */
@Schema({ timestamps: true })
export class StockMove {
  @Prop({ type: MSchema.Types.ObjectId, ref: 'Tenant', required: true, index: true })
  tenantId: Types.ObjectId;
  @Prop({ type: MSchema.Types.ObjectId, ref: 'FilamentLine', required: true, index: true })
  lineId: Types.ObjectId;
  @Prop({ type: String, enum: MOVE_TYPES, required: true }) type: MoveType;
  @Prop({ type: Number, required: true }) kg: number;
  @Prop({ type: Date, required: true, index: true }) at: Date;
  /** The person behind it; empty when the app logged it from a print job. */
  @Prop({ type: MSchema.Types.ObjectId, ref: 'User', default: null }) by: Types.ObjectId | null;
  /** The bill, job, harvest or count behind it: supplierBill | printJob | harvest | count | opening | manual. */
  @Prop({ type: String, default: '' }) refType: string;
  @Prop({ type: String, default: '' }) refId: string;
  @Prop({ type: String, trim: true, default: '' }) note: string;
  /** Count adjust only: what the ledger said before the count, so the % off can be shown. */
  @Prop({ type: Number, default: null }) expectedKg: number | null;
  createdAt: Date;
}
export type StockMoveDocument = HydratedDocument<StockMove>;
export const StockMoveSchema = SchemaFactory.createForClass(StockMove);
StockMoveSchema.index({ tenantId: 1, lineId: 1, at: -1 });

/* ---------- Supplier ---------- */
@Schema({ timestamps: true })
export class Supplier {
  @Prop({ type: MSchema.Types.ObjectId, ref: 'Tenant', required: true, index: true })
  tenantId: Types.ObjectId;
  @Prop({ type: String, required: true, trim: true }) name: string;
  /** Phone, WhatsApp number or email. */
  @Prop({ type: String, trim: true, default: '' }) contact: string;
  @Prop({ type: Number, default: 7, min: 0 }) leadTimeDays: number;
  @Prop({ type: Boolean, default: true }) active: boolean;
  createdAt: Date;
}
export type SupplierDocument = HydratedDocument<Supplier>;
export const SupplierSchema = SchemaFactory.createForClass(Supplier);

@Schema({ _id: false })
export class SupplierBillLine {
  @Prop({ type: MSchema.Types.ObjectId, ref: 'FilamentLine', required: true }) lineId: Types.ObjectId;
  @Prop({ type: Number, required: true, min: 0 }) kg: number;
  @Prop({ type: Number, required: true, min: 0 }) pricePerKg: number;
}

/* ---------- Supplier bill: a purchase. Confirming it creates the purchase stock moves. ---------- */
@Schema({ timestamps: true })
export class SupplierBill {
  @Prop({ type: MSchema.Types.ObjectId, ref: 'Tenant', required: true, index: true })
  tenantId: Types.ObjectId;
  @Prop({ type: MSchema.Types.ObjectId, ref: 'Supplier', required: true }) supplierId: Types.ObjectId;
  @Prop({ type: String, required: true, trim: true }) invoiceNo: string;
  @Prop({ type: Date, required: true }) date: Date;
  @Prop({ type: MSchema.Types.ObjectId, ref: 'Location', required: true }) locationId: Types.ObjectId;
  @Prop({ type: [SchemaFactory.createForClass(SupplierBillLine)], default: [] }) lines: SupplierBillLine[];
  /** GST amount in rupees, as printed on the invoice. */
  @Prop({ type: Number, default: 0, min: 0 }) gst: number;
  /** Invoice total in rupees, as printed on the invoice. */
  @Prop({ type: Number, default: 0, min: 0 }) total: number;
  /** Empty until file upload and PDF reading are built. */
  @Prop({ type: String, default: '' }) pdfUrl: string;
  @Prop({ type: String, enum: ['uploaded', 'confirmed'], default: 'uploaded' }) status: string;
  @Prop({ type: Date, default: null }) confirmedAt: Date | null;
  @Prop({ type: MSchema.Types.ObjectId, ref: 'User', default: null }) confirmedBy: Types.ObjectId | null;
  @Prop({ type: MSchema.Types.ObjectId, ref: 'User', default: null }) createdBy: Types.ObjectId | null;
  createdAt: Date;
}
export type SupplierBillDocument = HydratedDocument<SupplierBill>;
export const SupplierBillSchema = SchemaFactory.createForClass(SupplierBill);
