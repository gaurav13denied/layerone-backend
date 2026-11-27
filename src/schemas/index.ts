import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument, Schema as MSchema, Types } from 'mongoose';
import { Role } from '../common/constants.js';

/* ---------- Tenant: one print farm ---------- */
@Schema({ _id: false })
export class Subscription {
  /** Placeholder until billing is wired up: trial | starter | growth | pro */
  @Prop({ type: String, default: 'trial' }) plan: string;
  @Prop({ type: String, default: 'trialing' }) status: string;
  @Prop({ type: Date }) trialEndsAt?: Date;
}

@Schema({ timestamps: true })
export class Tenant {
  @Prop({ type: String, required: true, trim: true }) name: string;
  @Prop({ type: String, required: true, unique: true, lowercase: true }) slug: string;
  @Prop({ type: String, enum: ['active', 'suspended'], default: 'active' }) status: string;
  /** Module keys switched on for this tenant (set by the super admin). */
  @Prop({ type: [String], default: [] }) modules: string[];
  @Prop({ type: SchemaFactory.createForClass(Subscription), default: () => ({}) })
  subscription: Subscription;
  createdAt: Date;
  updatedAt: Date;
}
export type TenantDocument = HydratedDocument<Tenant>;
export const TenantSchema = SchemaFactory.createForClass(Tenant);

/* ---------- User ---------- */
@Schema({ timestamps: true })
export class User {
  /** Empty only for super admins. Every tenant query filters on this. */
  @Prop({ type: MSchema.Types.ObjectId, ref: 'Tenant', index: true, default: null })
  tenantId: Types.ObjectId | null;
  @Prop({ type: String, required: true, trim: true }) name: string;
  @Prop({ type: String, required: true, unique: true, lowercase: true, trim: true }) email: string;
  @Prop({ type: String, trim: true }) phone?: string;
  @Prop({ type: String, required: true, select: false }) passwordHash: string;
  @Prop({ type: String, enum: Object.values(Role), required: true }) role: Role;
  @Prop({ type: Boolean, default: true }) active: boolean;
  @Prop({ type: Date }) lastLoginAt?: Date;
  /** Part of every session token. Raising it signs the person out everywhere. */
  @Prop({ type: Number, default: 0 }) tokenVersion?: number;
  /** Invited and has not chosen a password yet: cannot sign in. */
  @Prop({ type: Boolean, default: false }) invitePending?: boolean;
  /** When the person proved the email address is theirs; null = not yet. */
  @Prop({ type: Date, default: null }) emailVerifiedAt?: Date | null;
  createdAt: Date;
  updatedAt: Date;
}
export type UserDocument = HydratedDocument<User>;
export const UserSchema = SchemaFactory.createForClass(User);

/* ---------- AuthToken: one-time links (password reset, invitation, email check) ---------- */
export const AUTH_TOKEN_TYPES = ['reset', 'invite', 'verify'] as const;
export type AuthTokenType = (typeof AUTH_TOKEN_TYPES)[number];

@Schema({ timestamps: true })
export class AuthToken {
  @Prop({ type: MSchema.Types.ObjectId, ref: 'Tenant', index: true, default: null })
  tenantId: Types.ObjectId | null;
  @Prop({ type: MSchema.Types.ObjectId, ref: 'User', required: true }) userId: Types.ObjectId;
  @Prop({ type: String, enum: AUTH_TOKEN_TYPES, required: true }) type: AuthTokenType;
  /** SHA-256 of the token. The token itself is never stored. */
  @Prop({ type: String, required: true, unique: true }) tokenHash: string;
  @Prop({ type: Date, required: true }) expiresAt: Date;
  /** Sent to the person's own mailbox, so using it proves the address. */
  @Prop({ type: Boolean, default: false }) emailed: boolean;
  createdAt: Date;
}
export const AuthTokenSchema = SchemaFactory.createForClass(AuthToken);
// at most one live link of each kind per person; the database removes expired ones
AuthTokenSchema.index({ userId: 1, type: 1 }, { unique: true });
AuthTokenSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

/* ---------- Notification: one row per open condition (spec: Home and notifications) ---------- */
@Schema({ timestamps: true })
export class Notification {
  @Prop({ type: MSchema.Types.ObjectId, ref: 'Tenant', required: true, index: true })
  tenantId: Types.ObjectId;
  @Prop({ type: String, required: true }) area: string;
  @Prop({ type: String, required: true }) type: string;
  @Prop({ type: String, enum: ['urgent', 'attention', 'info'], required: true }) level: string;
  @Prop({ type: String, required: true }) title: string;
  @Prop({ type: String }) detail?: string;
  /** The record a tap opens: its kind (order, parcel, bill, printer…) and its id. */
  @Prop({ type: String, default: '' }) recordType: string;
  @Prop({ type: String, default: '' }) recordId: string;
  /** Roles that see it (the owner sees everything). Empty = every role that can see the area. */
  @Prop({ type: [String], default: [] }) audienceRoles: string[];
  /** People who see it as well as the roles above, whatever their own role (e.g. who a task is assigned to). */
  @Prop({ type: [String], default: [] }) audienceUserIds: string[];
  @Prop({ type: Date, default: null }) resolvedAt: Date | null;
  @Prop({ type: Date, default: null }) snoozedUntil: Date | null;
  @Prop({ type: MSchema.Types.ObjectId, ref: 'User', default: null }) dismissedBy: Types.ObjectId | null;
  createdAt: Date;
}
export type NotificationDocument = HydratedDocument<Notification>;
export const NotificationSchema = SchemaFactory.createForClass(Notification);
// One open row per condition: the same problem never appears twice, whatever races happen.
NotificationSchema.index(
  { tenantId: 1, type: 1, recordId: 1 },
  { name: 'one_open_per_condition', unique: true, partialFilterExpression: { resolvedAt: null } },
);
NotificationSchema.index({ tenantId: 1, resolvedAt: 1 });

/* ---------- Lead: demo requests from the marketing website ---------- */
@Schema({ timestamps: true })
export class Lead {
  @Prop({ type: String, required: true, trim: true }) name: string;
  @Prop({ type: String, required: true, trim: true }) phone: string;
  @Prop({ type: String, trim: true, lowercase: true }) email?: string;
  @Prop({ type: String, trim: true }) farmName?: string;
  @Prop({ type: String }) printers?: string;
  @Prop({ type: String }) message?: string;
  /** Ad attribution: utm_source, utm_medium, utm_campaign... */
  @Prop({ type: MSchema.Types.Mixed, default: {} }) utm: Record<string, string>;
  @Prop({ type: String, enum: ['new', 'contacted', 'won', 'lost'], default: 'new' }) status: string;
  createdAt: Date;
}
export type LeadDocument = HydratedDocument<Lead>;
export const LeadSchema = SchemaFactory.createForClass(Lead);
