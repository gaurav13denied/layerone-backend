import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument, Schema as MSchema, Types } from 'mongoose';

/** The log is kept this long, so a 512 MB database cannot be filled by it. */
export const AUDIT_RETENTION_DAYS = 365;

/** One successful change a signed-in person made (spec: "auditLog"). Rows are never edited. */
@Schema({ versionKey: false })
export class AuditEntry {
  @Prop({ type: MSchema.Types.ObjectId, ref: 'Tenant', required: true }) tenantId: Types.ObjectId;
  @Prop({ type: Date, required: true }) at: Date;
  /** Empty for the platform's own staff: the farm sees "Platform support". */
  @Prop({ type: MSchema.Types.ObjectId, ref: 'User', default: null }) userId: Types.ObjectId | null;
  @Prop({ type: String, required: true }) userName: string;
  @Prop({ type: String, required: true }) userRole: string;
  @Prop({ type: Boolean, default: false }) platformSupport: boolean;
  @Prop({ type: String, required: true }) area: string;
  /** "Meera changed order PO-2311" */
  @Prop({ type: String, required: true }) summary: string;
  @Prop({ type: String, required: true }) method: string;
  /** The route pattern ("/orders/:id"), never the address with its values. */
  @Prop({ type: String, required: true }) route: string;
  @Prop({ type: String, default: '' }) recordId: string;
  /** Safe summary of what was sent: see audit.rules.ts. */
  @Prop({ type: [{ _id: false, field: String, value: String }], default: [] }) changes: { field: string; value?: string }[];
}
export type AuditEntryDocument = HydratedDocument<AuditEntry>;
export const AuditEntrySchema = SchemaFactory.createForClass(AuditEntry);
AuditEntrySchema.index({ tenantId: 1, at: -1 });
AuditEntrySchema.index({ at: 1 }, { expireAfterSeconds: AUDIT_RETENTION_DAYS * 86_400 });
