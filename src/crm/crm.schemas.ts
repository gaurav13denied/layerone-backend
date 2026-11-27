import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument, Schema as MSchema, Types } from 'mongoose';

/* ---------- Client: one business the farm sells to ---------- */
@Schema({ timestamps: true })
export class Client {
  @Prop({ type: MSchema.Types.ObjectId, ref: 'Tenant', required: true, index: true })
  tenantId: Types.ObjectId;
  @Prop({ type: String, required: true, trim: true }) name: string;
  /** Printed on bills. */
  @Prop({ type: String, trim: true, default: '' }) legalName: string;
  @Prop({ type: String, trim: true, uppercase: true, default: '' }) gstin: string;
  /** Decides CGST + SGST or IGST. */
  @Prop({ type: String, trim: true, default: '' }) state: string;
  @Prop({ type: String, default: '' }) billingAddress: string;
  @Prop({ type: [String], default: [] }) shippingAddresses: string[];
  @Prop({ type: String, enum: ['small', 'bulk'], default: 'small' }) defaultOrderType: string;
  /** Drives Overdue. */
  @Prop({ type: Number, default: 15, min: 0 }) paymentTermsDays: number;
  @Prop({ type: [String], default: [] }) tags: string[];
  @Prop({ type: String, trim: true, default: '' }) source: string;
  @Prop({ type: String, default: '' }) notes: string;
  @Prop({ type: Boolean, default: true }) active: boolean;
  createdAt: Date;
  updatedAt: Date;
}
export type ClientDocument = HydratedDocument<Client>;
export const ClientSchema = SchemaFactory.createForClass(Client);

/* ---------- Contact: a person at a client ---------- */
@Schema({ timestamps: true })
export class Contact {
  @Prop({ type: MSchema.Types.ObjectId, ref: 'Tenant', required: true, index: true })
  tenantId: Types.ObjectId;
  @Prop({ type: MSchema.Types.ObjectId, ref: 'Client', required: true, index: true })
  clientId: Types.ObjectId;
  @Prop({ type: String, required: true, trim: true }) name: string;
  /** e.g. owner, store manager */
  @Prop({ type: String, trim: true, default: '' }) role: string;
  @Prop({ type: String, trim: true, default: '' }) phone: string;
  /** Required before any WhatsApp message is sent. */
  @Prop({ type: Boolean, default: false }) whatsappOptIn: boolean;
  @Prop({ type: Boolean, default: true }) receivesUpdates: boolean;
  @Prop({ type: Boolean, default: false }) receivesBills: boolean;
  createdAt: Date;
}
export type ContactDocument = HydratedDocument<Contact>;
export const ContactSchema = SchemaFactory.createForClass(Contact);

/* ---------- Item: one master catalog of models the farm sells ---------- */
@Schema({ timestamps: true })
export class Item {
  @Prop({ type: MSchema.Types.ObjectId, ref: 'Tenant', required: true, index: true })
  tenantId: Types.ObjectId;
  @Prop({ type: String, required: true, trim: true }) name: string;
  /** e.g. Black, White; colour is a variant, not part of the name. */
  @Prop({ type: [String], default: [] }) variants: string[];
  /** Clients' own names for the item, e.g. "Dragon blk". */
  @Prop({ type: [String], default: [] }) aliases: string[];
  /** Set for one client's custom model; empty for shared items. */
  @Prop({ type: MSchema.Types.ObjectId, ref: 'Client', default: null })
  clientId: Types.ObjectId | null;
  @Prop({ type: String, trim: true, default: '' }) hsn: string;
  @Prop({ type: Boolean, default: true }) active: boolean;
  createdAt: Date;
}
export type ItemDocument = HydratedDocument<Item>;
export const ItemSchema = SchemaFactory.createForClass(Item);
