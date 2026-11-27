import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument, Schema as MSchema, Types } from 'mongoose';

const Id = MSchema.Types.ObjectId;

/* Spec "WhatsApp messages and draft orders". */

/** received: came in (pasted or by webhook). prepared: written by the app, waiting for a person's tap.
 * marked_sent: a person says they sent it. queued … failed are the Cloud API's own statuses (Stage B only). */
export const MESSAGE_STATUSES = ['received', 'prepared', 'marked_sent', 'queued', 'sent', 'delivered', 'read', 'failed'] as const;
export type MessageStatus = (typeof MESSAGE_STATUSES)[number];

export const INBOX_STATES = ['', 'open', 'working', 'resolved', 'dismissed'] as const;
export type InboxState = (typeof INBOX_STATES)[number];

/* ---------- Message: every WhatsApp message in or out ---------- */
@Schema({ timestamps: true, collection: 'messages' })
export class WhatsappMessage {
  @Prop({ type: Id, ref: 'Tenant', required: true, index: true }) tenantId: Types.ObjectId;
  @Prop({ type: Id, ref: 'Client', default: null, index: true }) clientId: Types.ObjectId | null;
  @Prop({ type: Id, ref: 'Contact', default: null }) contactId: Types.ObjectId | null;
  @Prop({ type: String, enum: ['in', 'out'], required: true }) direction: string;
  @Prop({ type: String, enum: ['direct', 'group', 'forward'], default: 'direct' }) chatType: string;
  /** How it reached the app: pasted by a person, the Cloud API webhook, or written by the app. */
  @Prop({ type: String, enum: ['paste', 'webhook', 'app'], required: true }) via: string;
  /** WhatsApp's own id; empty for pasted and prepared messages. */
  @Prop({ type: String, default: '' }) waMessageId: string;
  /** The message a reply points to. */
  @Prop({ type: String, default: '' }) quotedId: string;
  /** Sender's number as WhatsApp gave it (webhook only). */
  @Prop({ type: String, default: '' }) fromPhone: string;
  @Prop({ type: String, default: '' }) body: string;
  @Prop({ type: String, default: '' }) mediaUrl: string;
  /** Template name for business-started messages (Stage B). */
  @Prop({ type: String, default: '' }) template: string;
  /** order, draft, parcel, bill or statement */
  @Prop({ type: String, default: '' }) linkedType: string;
  @Prop({ type: Id, default: null, index: true }) linkedId: Types.ObjectId | null;
  @Prop({ type: String, enum: MESSAGE_STATUSES, required: true }) status: MessageStatus;
  /** Who pasted it, or who tapped "Mark as sent". */
  @Prop({ type: Id, ref: 'User', default: null }) sentBy: Types.ObjectId | null;
  @Prop({ type: Date, default: null }) sentAt: Date | null;
  /** When the message was written in WhatsApp (webhook), or pasted. */
  @Prop({ type: Date, required: true }) receivedAt: Date;
  /** Hash of client + tidied text: the same list pasted twice is caught with it. */
  @Prop({ type: String, default: '', index: true }) dedupeKey: string;
  /** The business number it went through (a farm's own number or the shared one). */
  @Prop({ type: String, default: '' }) phoneNumberId: string;
  /** Webhook: it reached the shared LayerOne number from a verified team member. */
  @Prop({ type: Boolean, default: false }) viaPlatform: boolean;
  /** Shared number: the team member who sent it. */
  @Prop({ type: Id, ref: 'User', default: null }) senderUserId: Types.ObjectId | null;
  /** Webhook: the sender's business-scoped user id, when WhatsApp gives one. */
  @Prop({ type: String, default: '' }) fromUserId: string;
  /* ----- Unmatched inbox: a tagged webhook message that did not become a draft. ----- */
  /** '' not an inbox entry. open: waiting for a person. working: being turned into a draft. */
  @Prop({ type: String, enum: INBOX_STATES, default: '' }) inboxState: InboxState;
  @Prop({ type: String, default: '' }) inboxReason: string;
  @Prop({ type: String, default: '' }) inboxDetail: string;
  @Prop({ type: Id, ref: 'User', default: null }) inboxBy: Types.ObjectId | null;
  @Prop({ type: Date, default: null }) inboxAt: Date | null;
  /* ----- Sending through the Cloud API. ----- */
  /** Values for the template's {{1}}, {{2}} … in order, kept so it can be sent outside the 24-hour window. */
  @Prop({ type: [String], default: [] }) templateParams: string[];
  /** How the API send went out: text or template. Empty for hand-sent messages. */
  @Prop({ type: String, default: '' }) apiKind: string;
  @Prop({ type: String, default: '' }) errorCode: string;
  @Prop({ type: String, default: '' }) errorText: string;
  @Prop({ type: Date, default: null }) deliveredAt: Date | null;
  @Prop({ type: Date, default: null }) readAt: Date | null;
  createdAt: Date;
}
export type WhatsappMessageDocument = HydratedDocument<WhatsappMessage>;
export const WhatsappMessageSchema = SchemaFactory.createForClass(WhatsappMessage);
WhatsappMessageSchema.index({ tenantId: 1, inboxState: 1 });
// Status webhooks find a sent message by WhatsApp's id.
WhatsappMessageSchema.index({ waMessageId: 1 });
// Idempotency: one row per WhatsApp message id inside a farm.
WhatsappMessageSchema.index(
  { tenantId: 1, waMessageId: 1 },
  { unique: true, partialFilterExpression: { waMessageId: { $gt: '' } } },
);

/* ---------- Draft line ---------- */
export const LINE_ACTIONS = ['include', 'leave_out', 'new_item'] as const;
export type LineAction = (typeof LINE_ACTIONS)[number];

@Schema()
export class DraftLine {
  _id: Types.ObjectId;
  /** The message line(s) this came from; several when the same item was written twice. */
  @Prop({ type: String, default: '' }) raw: string;
  @Prop({ type: [String], default: [] }) raws: string[];
  /** The name as read from the message, colour words included. Empty for a line a person added. */
  @Prop({ type: String, default: '' }) name: string;
  @Prop({ type: Id, ref: 'Item', default: null }) itemId: Types.ObjectId | null;
  @Prop({ type: String, default: '' }) variant: string;
  /** As the client counted it; 0 when no quantity could be read. */
  @Prop({ type: Number, default: 0, min: 0 }) qty: number;
  /** Pieces per counted unit: 2 for pairs. */
  @Prop({ type: Number, default: 1, min: 1 }) packOf: number;
  /** PO wording, e.g. "20 pairs". Goes to the order line's note. */
  @Prop({ type: String, default: '' }) note: string;
  /** False until the app is certain, or a person has decided. */
  @Prop({ type: Boolean, default: false }) sure: boolean;
  /** Why it is not sure: unknown_item, typo, variant_missing, no_quantity … Empty once decided. */
  @Prop({ type: String, default: '' }) reason: string;
  @Prop({ type: String, default: '' }) matchedBy: string;
  @Prop({ type: [{ _id: false, itemId: String, name: String }], default: [] }) suggestions: { itemId: string; name: string }[];
  /** include: goes on the order. leave_out: not ordered, the client is told. new_item: add it to the catalog on approval. */
  @Prop({ type: String, enum: LINE_ACTIONS, default: 'include' }) action: LineAction;
  /** For new_item: the catalog name and variants to create. */
  @Prop({ type: String, default: '' }) newItemName: string;
  @Prop({ type: [String], default: [] }) newItemVariants: string[];
}
export const DraftLineSchema = SchemaFactory.createForClass(DraftLine);

export const DRAFT_STATUSES = ['pending', 'approved', 'rejected'] as const;
export type DraftStatus = (typeof DRAFT_STATUSES)[number];
export const REJECT_REASONS = ['duplicate', 'wrong_client', 'not_an_order', 'test'] as const;
export type RejectReason = (typeof REJECT_REASONS)[number];
/** Where a header value came from. */
export type Source = 'message' | 'default' | 'edited';

/* ---------- Order draft: an order read from WhatsApp, waiting for review.
 * Drafts live only here until approved, so they never count in planning. ---------- */
@Schema({ timestamps: true, collection: 'orderdrafts' })
export class OrderDraft {
  @Prop({ type: Id, ref: 'Tenant', required: true, index: true }) tenantId: Types.ObjectId;
  @Prop({ type: Id, ref: 'WhatsappMessage', required: true }) messageId: Types.ObjectId;
  /** reply: the tag was a reply to the client's list (A). own_list: tag + list in the client's chat, or pasted with the client picked (B).
   * forward: the list came with the client's name on the tag line (C). */
  @Prop({ type: String, enum: ['reply', 'own_list', 'forward'], required: true }) route: string;
  /** order: a new order. add: lines for an existing open order (#ADD). */
  @Prop({ type: String, enum: ['order', 'add'], default: 'order' }) command: string;
  /** #ADD only: the open order the lines go onto. */
  @Prop({ type: Id, ref: 'Order', default: null }) targetOrderId: Types.ObjectId | null;
  @Prop({ type: Id, ref: 'Client', default: null, index: true }) clientId: Types.ObjectId | null;
  /** message: named on the tag line. chat: the chat's contact. picked: chosen by a person. '' when not known yet. */
  @Prop({ type: String, default: '' }) clientSource: string;
  /** The client name as written on the tag line, when there was one. */
  @Prop({ type: String, default: '' }) clientNameRaw: string;
  @Prop({ type: String, default: '' }) ref: string;
  @Prop({ type: String, default: 'default' }) refSource: Source;
  @Prop({ type: String, enum: ['small', 'bulk'], default: 'small' }) type: string;
  @Prop({ type: String, default: 'default' }) typeSource: Source;
  /** Calendar dates, stored as UTC midnight. */
  @Prop({ type: Date, required: true }) orderDate: Date;
  @Prop({ type: Date, required: true }) dueDate: Date;
  @Prop({ type: String, default: 'default' }) dueSource: Source;
  /** Header lines the app could not read, shown to the reviewer. */
  @Prop({ type: [String], default: [] }) notes: string[];
  @Prop({ type: [DraftLineSchema], default: [] }) lines: DraftLine[];
  /** Open orders of the same client that already hold these pieces (from the Orders module's own check). */
  @Prop({ type: [MSchema.Types.Mixed], default: [] }) duplicates: Record<string, unknown>[];
  @Prop({ type: String, enum: DRAFT_STATUSES, default: 'pending', index: true }) status: DraftStatus;
  /** Set while an approval is running so two people cannot approve at once. */
  @Prop({ type: Date, default: null }) approvingAt: Date | null;
  @Prop({ type: Id, ref: 'User', default: null }) approvedBy: Types.ObjectId | null;
  @Prop({ type: Date, default: null }) approvedAt: Date | null;
  @Prop({ type: Id, ref: 'Order', default: null }) orderId: Types.ObjectId | null;
  /** What was left out at approval, as told to the client. */
  @Prop({ type: [String], default: [] }) leftOut: string[];
  /** The prepared "Order confirmed" message. */
  @Prop({ type: Id, ref: 'WhatsappMessage', default: null }) confirmationMessageId: Types.ObjectId | null;
  @Prop({ type: String, default: '' }) rejectReason: string;
  @Prop({ type: String, default: '' }) rejectNote: string;
  @Prop({ type: Id, ref: 'User', default: null }) rejectedBy: Types.ObjectId | null;
  @Prop({ type: Date, default: null }) rejectedAt: Date | null;
  /** Approved by the farm's auto-approve setting, with no person looking at it. */
  @Prop({ type: Boolean, default: false }) autoApproved: boolean;
  /** Who pasted the message; empty for webhook drafts. */
  @Prop({ type: Id, ref: 'User', default: null }) createdBy: Types.ObjectId | null;
  createdAt: Date;
  updatedAt: Date;
}
export type OrderDraftDocument = HydratedDocument<OrderDraft>;
export const OrderDraftSchema = SchemaFactory.createForClass(OrderDraft);

/* Connections, member links and the other Cloud API records. */
export * from './whatsapp.platform.schemas.js';
