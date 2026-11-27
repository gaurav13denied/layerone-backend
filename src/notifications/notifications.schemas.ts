import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Schema as MSchema, Types } from 'mongoose';

/* When the rules engine last ran for a farm. One row per farm. The dashboard
 * runs the engine only when this is older than about a minute. */
@Schema({ timestamps: true })
export class NotificationRun {
  @Prop({ type: MSchema.Types.ObjectId, ref: 'Tenant', required: true, unique: true }) tenantId: Types.ObjectId;
  @Prop({ type: Date, default: null }) lastRunAt: Date | null;
  /** How the last run went, for support: rules that failed are named here. */
  @Prop({ type: [String], default: [] }) failedRules: string[];
  @Prop({ type: Number, default: 0 }) open: number;
  @Prop({ type: Number, default: 0 }) tookMs: number;
}
export const NotificationRunSchema = SchemaFactory.createForClass(NotificationRun);
