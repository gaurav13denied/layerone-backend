import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument, Schema as MSchema, Types } from 'mongoose';

const Id = MSchema.Types.ObjectId;

/* ---------- WhatsApp connections: numbers on the Cloud API.
 * kind 'tenant': a farm's own number (one per farm). kind 'platform': the one
 * shared LayerOne number, set up by the super admin; it has no tenant.
 * A phone number id exists once in this collection, so it can belong to only
 * one farm. The webhook routes by phoneNumberId. ---------- */
export const CONNECTION_STATUSES = ['connected', 'error', 'disconnected'] as const;
export type ConnectionStatus = (typeof CONNECTION_STATUSES)[number];

@Schema({ _id: false })
export class ConnectionTemplate {
  @Prop({ type: String, required: true }) name: string;
  @Prop({ type: String, required: true }) language: string;
  /** Meta's template id, when Meta gave one. */
  @Prop({ type: String, default: '' }) metaId: string;
  /** Meta's status in capitals: APPROVED, PENDING, REJECTED, PAUSED … */
  @Prop({ type: String, default: '' }) status: string;
  @Prop({ type: String, default: '' }) category: string;
  @Prop({ type: String, default: '' }) reason: string;
}
export const ConnectionTemplateSchema = SchemaFactory.createForClass(ConnectionTemplate);

@Schema({ timestamps: true, collection: 'whatsappconnections' })
export class WhatsappConnection {
  @Prop({ type: String, enum: ['tenant', 'platform'], default: 'tenant' }) kind: 'tenant' | 'platform';
  /** null only for the platform number. */
  @Prop({ type: Id, ref: 'Tenant', default: null, index: true }) tenantId: Types.ObjectId | null;
  @Prop({ type: String, required: true, unique: true }) phoneNumberId: string;
  @Prop({ type: String, default: '' }) wabaId: string;
  @Prop({ type: String, default: '' }) displayPhone: string;
  @Prop({ type: String, default: '' }) verifiedName: string;
  @Prop({ type: String, enum: CONNECTION_STATUSES, default: 'connected' }) status: ConnectionStatus;
  @Prop({ type: String, default: '' }) lastError: string;
  /** Something that works but needs attention, e.g. the token belongs to another Meta app. */
  @Prop({ type: String, default: '' }) warning: string;
  @Prop({ type: Date, default: null }) lastInboundAt: Date | null;
  /** The access token, AES-256-GCM encrypted with TOKEN_ENC_KEY. Never selected by default, never returned. */
  @Prop({ type: String, default: '', select: false }) tokenEnc: string;
  /** True while a token is stored (so views never need to read it). */
  @Prop({ type: Boolean, default: false }) hasToken: boolean;
  /** manual: ids and a token typed in. embedded: Meta's Embedded Signup. */
  @Prop({ type: String, default: '' }) method: string;
  /** The number also stays on the WhatsApp Business app. */
  @Prop({ type: Boolean, default: false }) coexistence: boolean;
  /** Embedded Signup numbers must be registered with a two-step PIN before they can send. */
  @Prop({ type: Boolean, default: false }) needsRegistration: boolean;
  @Prop({ type: Id, ref: 'User', default: null }) connectedBy: Types.ObjectId | null;
  @Prop({ type: Date, default: null }) connectedAt: Date | null;
  @Prop({ type: Date, default: null }) checkedAt: Date | null;
  @Prop({ type: [ConnectionTemplateSchema], default: [] }) templates: ConnectionTemplate[];
  @Prop({ type: Date, default: null }) templatesCheckedAt: Date | null;
  /** Platform number only: send the short help replies (unverified sender, link result, farm code needed). Off by default. */
  @Prop({ type: Boolean, default: false }) helpReplies: boolean;
  createdAt: Date;
}
export type WhatsappConnectionDocument = HydratedDocument<WhatsappConnection>;
export const WhatsappConnectionSchema = SchemaFactory.createForClass(WhatsappConnection);
// One number per farm, and only one platform number.
WhatsappConnectionSchema.index(
  { tenantId: 1, kind: 1 },
  { name: 'one_number_per_farm', unique: true, partialFilterExpression: { tenantId: { $type: 'objectId' } } },
);
WhatsappConnectionSchema.index({ kind: 1 }, { name: 'one_platform_number', unique: true, partialFilterExpression: { kind: 'platform' } });

/* ---------- Per-farm WhatsApp settings ---------- */
@Schema({ timestamps: true, collection: 'whatsappfarmsettings' })
export class WhatsappFarmSettings {
  @Prop({ type: Id, ref: 'Tenant', required: true, unique: true }) tenantId: Types.ObjectId;
  /** Short code a member of two farms writes in the message to say which farm it is for. */
  @Prop({ type: String, required: true, unique: true }) farmCode: string;
  /** Approve a webhook draft by itself when nothing at all is in doubt. Off by default. */
  @Prop({ type: Boolean, default: false }) autoApprove: boolean;
  /** Send the short "Draft received" and "could not read it" replies. Off by default. */
  @Prop({ type: Boolean, default: false }) autoReply: boolean;
  @Prop({ type: Id, ref: 'User', default: null }) updatedBy: Types.ObjectId | null;
}
export const WhatsappFarmSettingsSchema = SchemaFactory.createForClass(WhatsappFarmSettings);

/* ---------- A team member's verified WhatsApp number (for the shared platform number) ---------- */
@Schema({ timestamps: true, collection: 'whatsappmemberlinks' })
export class WhatsappMemberLink {
  @Prop({ type: Id, ref: 'Tenant', required: true, index: true }) tenantId: Types.ObjectId;
  @Prop({ type: Id, ref: 'User', required: true, unique: true }) userId: Types.ObjectId;
  /** Digits with country code, as WhatsApp reported the sender. Empty when WhatsApp withheld the number. */
  @Prop({ type: String, default: '', index: true }) phone: string;
  /** Business-scoped user id, when WhatsApp gave one. */
  @Prop({ type: String, default: '', index: true }) waUserId: string;
  @Prop({ type: Date, required: true }) verifiedAt: Date;
  createdAt: Date;
}
export const WhatsappMemberLinkSchema = SchemaFactory.createForClass(WhatsappMemberLink);

/* ---------- A one-time "LINK <code>" waiting to arrive. Only the hash is stored. ---------- */
@Schema({ timestamps: true, collection: 'whatsapplinkcodes' })
export class WhatsappLinkCode {
  @Prop({ type: Id, ref: 'Tenant', required: true, index: true }) tenantId: Types.ObjectId;
  /** One live code per person: asking again replaces it. */
  @Prop({ type: Id, ref: 'User', required: true, unique: true }) userId: Types.ObjectId;
  @Prop({ type: String, required: true, unique: true }) codeHash: string;
  @Prop({ type: Date, required: true }) expiresAt: Date;
}
export const WhatsappLinkCodeSchema = SchemaFactory.createForClass(WhatsappLinkCode);
WhatsappLinkCodeSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

/* ---------- When each person last wrote to each business number: the 24-hour window. ---------- */
@Schema({ collection: 'whatsappchats' })
export class WhatsappChat {
  @Prop({ type: String, required: true }) phoneNumberId: string;
  /** The other side's digits with country code. */
  @Prop({ type: String, required: true }) phone: string;
  @Prop({ type: Date, required: true }) lastInboundAt: Date;
}
export const WhatsappChatSchema = SchemaFactory.createForClass(WhatsappChat);
WhatsappChatSchema.index({ phoneNumberId: 1, phone: 1 }, { unique: true });

/* ---------- Messages on the shared number from verified members, held for a week
 * so a later "#ORDER Client" reply can point at them. Belongs to no farm. ---------- */
@Schema({ collection: 'whatsappplatformtexts' })
export class WhatsappPlatformText {
  @Prop({ type: String, required: true, unique: true }) waMessageId: string;
  /** Digits, or the business-scoped user id when there are none. */
  @Prop({ type: String, required: true }) sender: string;
  @Prop({ type: String, required: true }) body: string;
  @Prop({ type: Date, required: true }) expiresAt: Date;
}
export const WhatsappPlatformTextSchema = SchemaFactory.createForClass(WhatsappPlatformText);
WhatsappPlatformTextSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

/* ---------- Short-lived counters and once-only marks (reply limits, wrong link codes, handled message ids). ---------- */
@Schema({ collection: 'whatsappcounters' })
export class WhatsappCounter {
  @Prop({ type: String, required: true, unique: true }) key: string;
  @Prop({ type: Number, default: 0 }) count: number;
  @Prop({ type: Date, required: true }) expiresAt: Date;
}
export const WhatsappCounterSchema = SchemaFactory.createForClass(WhatsappCounter);
WhatsappCounterSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
