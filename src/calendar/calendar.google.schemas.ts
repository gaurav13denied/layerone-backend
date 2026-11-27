import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument, Schema as MSchema, Types } from 'mongoose';
import type { SyncRecord } from './calendar.google.plan.js';
import type { OrderRecord } from './calendar.orders.plan.js';

/**
 * One per farm: its Google Calendar connection and what has been written
 * there. A row without a refresh token is a sign-in that is under way, or a
 * disconnected farm whose calendar id is remembered so that connecting again
 * does not make a second "Printer finishes" calendar.
 */
@Schema({ timestamps: true })
export class GoogleCalendarLink {
  @Prop({ type: MSchema.Types.ObjectId, ref: 'Tenant', required: true, unique: true }) tenantId: Types.ObjectId;

  /** AES-256-GCM encrypted with TOKEN_ENC_KEY. Never selected by default, never returned. */
  @Prop({ type: String, select: false }) refreshTokenEnc?: string;
  /** 'connected' | 'reconnect' (Google refused the stored sign-in) | '' */
  @Prop({ type: String, default: '' }) status: string;
  @Prop({ type: Date, default: null }) connectedAt: Date | null;
  @Prop({ type: MSchema.Types.ObjectId, ref: 'User', default: null }) connectedBy: Types.ObjectId | null;

  @Prop({ type: String, default: '' }) calendarId: string;
  @Prop({ type: MSchema.Types.Mixed, default: [] }) records: SyncRecord[];
  /** The second calendar, "Orders received", made only when the farm asks for orders. */
  @Prop({ type: String, default: '' }) ordersCalendarId: string;
  @Prop({ type: MSchema.Types.Mixed, default: [] }) orderRecords: OrderRecord[];
  @Prop({ type: Date, default: null }) lastSyncAt: Date | null;
  @Prop({ type: String, default: '' }) lastError: string;

  /** A sign-in in progress: only the hash of the one-time state, for one person, briefly. */
  @Prop({ type: String, select: false }) stateHash?: string;
  @Prop({ type: Date, default: null }) stateExpiresAt: Date | null;
  @Prop({ type: MSchema.Types.ObjectId, ref: 'User', default: null }) stateUserId: Types.ObjectId | null;
}
export type GoogleCalendarLinkDocument = HydratedDocument<GoogleCalendarLink>;
export const GoogleCalendarLinkSchema = SchemaFactory.createForClass(GoogleCalendarLink);
