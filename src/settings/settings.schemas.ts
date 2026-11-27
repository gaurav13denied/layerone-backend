import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument, Schema as MSchema, Types } from 'mongoose';

/* Each site that prints and ships (spec: "locations"). A farm has one by
 * default; with only one, the UI shows no location choices anywhere. */
@Schema({ timestamps: true })
export class Location {
  @Prop({ type: MSchema.Types.ObjectId, ref: 'Tenant', required: true, index: true }) tenantId: Types.ObjectId;
  @Prop({ type: String, required: true, trim: true }) name: string;
  @Prop({ type: String, trim: true, default: '' }) city: string;
  /** Days to the main client area, e.g. Pune 1, Nagpur 8. */
  @Prop({ type: Number, default: 1, min: 0 }) deliveryDays: number;
  @Prop({ type: String, enum: ['shiprocket', 'local'], default: 'local' }) courier: string;
  /** Local parcels count as delivered when logged. */
  @Prop({ type: Boolean, default: true }) autoDelivered: boolean;
  /** Working hours as "HH:mm". */
  @Prop({ type: String, default: '09:00' }) opensAt: string;
  @Prop({ type: String, default: '21:00' }) closesAt: string;
  @Prop({ type: Number, default: 1, min: 0 }) packingBufferDays: number;
  @Prop({ type: Boolean, default: false }) isDefault: boolean;
  @Prop({ type: Boolean, default: true }) active: boolean;
  createdAt: Date;
}
export type LocationDocument = HydratedDocument<Location>;
export const LocationSchema = SchemaFactory.createForClass(Location);
// A farm has at most one default location, whatever races happen on its first read.
LocationSchema.index(
  { tenantId: 1, isDefault: 1 },
  { name: 'one_default_location', unique: true, partialFilterExpression: { isDefault: true } },
);

/* One per farm: what is printed on bills, plus farm-wide defaults
 * (spec: "businessSettings" and "Settings per farm"). */
@Schema({ timestamps: true })
export class BusinessSettings {
  @Prop({ type: MSchema.Types.ObjectId, ref: 'Tenant', required: true, unique: true }) tenantId: Types.ObjectId;
  @Prop({ type: String, default: '' }) legalName: string;
  @Prop({ type: String, default: '' }) address: string;
  @Prop({ type: String, default: '' }) gstin: string;
  @Prop({ type: String, default: '' }) state: string;
  @Prop({ type: String, default: 'INV' }) billPrefix: string;
  @Prop({ type: Number, default: 18 }) defaultGstRate: number;
  @Prop({ type: String, default: '' }) hsnDefault: string;
  @Prop({ type: String, default: '' }) bankDetails: string;
  @Prop({ type: String, default: '' }) upi: string;
  /** Default payment terms in days for new clients. */
  @Prop({ type: Number, default: 15 }) paymentTermsDays: number;
  /** New orders are due this many days after the order date. */
  @Prop({ type: Number, default: 7 }) dueDateDefaultDays: number;
  /** Tag that turns a WhatsApp message into a draft order. */
  @Prop({ type: String, default: '#ORDER' }) whatsappTag: string;
  /** Notification thresholds (spec defaults). */
  @Prop({ type: Number, default: 2 }) dueSoonDays: number;
  @Prop({ type: Number, default: 30 }) harvestWaitMinutes: number;
  @Prop({ type: Number, default: 14 }) filamentCountDays: number;
  @Prop({ type: Number, default: 20 }) filamentSafetyPct: number;
}
export type BusinessSettingsDocument = HydratedDocument<BusinessSettings>;
export const BusinessSettingsSchema = SchemaFactory.createForClass(BusinessSettings);
