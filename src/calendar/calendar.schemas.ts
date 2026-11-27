import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument, Schema as MSchema, Types } from 'mongoose';
import { CALENDAR_DEFAULTS } from './calendar.events.js';

/* One per farm (spec: "calendarSettings"). The spec's `googleAccount` and
 * `calendarId` are deliberately absent: there is no Google connection yet
 * (see calendar.google.ts). Events are not stored either: they are computed
 * from live printer status on every read. */
@Schema({ timestamps: true })
export class CalendarSettings {
  @Prop({ type: MSchema.Types.ObjectId, ref: 'Tenant', required: true, unique: true }) tenantId: Types.ObjectId;
  /** Remind this many minutes before each finish; 0 for no reminder. */
  @Prop({ type: Number, default: CALENDAR_DEFAULTS.reminderMinutes }) reminderMinutes: number;
  @Prop({ type: Number, default: CALENDAR_DEFAULTS.eventMinutes }) eventMinutes: number;
  /** "HH:mm" in the farm's time zone. */
  @Prop({ type: String, default: CALENDAR_DEFAULTS.eveningReminderAt }) eveningReminderAt: string;
  /** The farm's choice: put the orders it receives on a calendar too. */
  @Prop({ type: Boolean, default: false }) showOrders: boolean;
  /** Locations to include; empty means all. */
  @Prop({ type: [{ type: MSchema.Types.ObjectId, ref: 'Location' }], default: [] }) locations: Types.ObjectId[];
  /**
   * The secret in the calendar feed link. Long and random; anyone holding the
   * link can read the agenda, so the owner can replace it at any time. Kept
   * readable so the team can copy the link again later.
   */
  @Prop({ type: String, select: false }) feedToken?: string;
  @Prop({ type: Date, default: null }) feedTokenCreatedAt: Date | null;
  createdAt: Date;
}
export type CalendarSettingsDocument = HydratedDocument<CalendarSettings>;
export const CalendarSettingsSchema = SchemaFactory.createForClass(CalendarSettings);
// only farms that created a link have a token
CalendarSettingsSchema.index({ feedToken: 1 }, { unique: true, partialFilterExpression: { feedToken: { $type: 'string' } } });
