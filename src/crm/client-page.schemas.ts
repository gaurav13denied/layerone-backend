import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Schema as MSchema, Types } from 'mongoose';

const Id = MSchema.Types.ObjectId;

/* ---------- Follow-up: a task about a client, with an owner and a due date ---------- */
@Schema({ timestamps: true, collection: 'followups' })
export class FollowUp {
  @Prop({ type: Id, ref: 'Tenant', required: true, index: true }) tenantId: Types.ObjectId;
  @Prop({ type: Id, ref: 'Client', required: true }) clientId: Types.ObjectId;
  @Prop({ type: String, required: true, trim: true }) title: string;
  /** The team member who has to do it. */
  @Prop({ type: Id, ref: 'User', required: true }) ownerId: Types.ObjectId;
  /** Calendar day, stored as UTC midnight. */
  @Prop({ type: Date, required: true }) dueDate: Date;
  /** null = still to do. "Overdue" is worked out from the due date, never stored. */
  @Prop({ type: Date, default: null }) doneAt: Date | null;
  @Prop({ type: Id, ref: 'User', default: null }) doneBy: Types.ObjectId | null;
  @Prop({ type: Id, ref: 'User', default: null }) createdBy: Types.ObjectId | null;
  createdAt: Date;
  updatedAt: Date;
}
export const FollowUpSchema = SchemaFactory.createForClass(FollowUp);
FollowUpSchema.index({ tenantId: 1, clientId: 1, doneAt: 1 });
FollowUpSchema.index({ tenantId: 1, doneAt: 1, dueDate: 1 });

/* ---------- Client note: for the team only. Never part of anything shared with a client. ---------- */
@Schema({ timestamps: true, collection: 'clientnotes' })
export class ClientNote {
  @Prop({ type: Id, ref: 'Tenant', required: true, index: true }) tenantId: Types.ObjectId;
  @Prop({ type: Id, ref: 'Client', required: true }) clientId: Types.ObjectId;
  @Prop({ type: String, required: true }) text: string;
  @Prop({ type: Boolean, default: false }) pinned: boolean;
  @Prop({ type: Id, ref: 'User', required: true }) authorId: Types.ObjectId;
  /** When the text was last changed; pinning does not count. */
  @Prop({ type: Date, default: null }) editedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}
export const ClientNoteSchema = SchemaFactory.createForClass(ClientNote);
ClientNoteSchema.index({ tenantId: 1, clientId: 1, createdAt: -1 });
