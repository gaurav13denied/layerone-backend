import { Injectable } from '@nestjs/common';
import { Types } from 'mongoose';
import { WhatsappAutomation } from './whatsapp.automation.js';
import { WhatsappConnections } from './whatsapp.connections.js';
import { contactByPhone, digits, waNumber } from './whatsapp.contacts.js';
import { WhatsappLinks } from './whatsapp.links.js';
import { readTag } from './whatsapp.parser.js';
import { WhatsappPlatformIntake, sentAt } from './whatsapp.platform.js';
import type { WhatsappConnection } from './whatsapp.platform.schemas.js';
import type { WhatsappMessageDocument } from './whatsapp.schemas.js';
import { WhatsappSender } from './whatsapp.sender.js';
import { WhatsappService } from './whatsapp.service.js';

/* The parts of Meta's Cloud API webhook payload this app reads. Field names
 * checked against developers.facebook.com (November 2026): the messages and
 * statuses webhooks, smb_message_echoes (coexistence; `message_echoes`),
 * message_template_status_update, and the business-scoped user id fields
 * (from_user_id, to_user_id; `from` / `to` can be missing). It has not yet run
 * against Meta itself. */
export interface WaMessage {
  id?: string;
  from?: string;
  from_user_id?: string;
  /** Echoes only: the chat the farm wrote in. */
  to?: string;
  to_user_id?: string;
  timestamp?: string;
  type?: string;
  text?: { body?: string };
  context?: { id?: string; forwarded?: boolean; frequently_forwarded?: boolean };
}
interface WaError {
  code?: number;
  title?: string;
  message?: string;
  error_data?: { details?: string };
}
interface WaStatus {
  id?: string;
  status?: string;
  timestamp?: string;
  errors?: WaError[];
}
interface WaValue {
  metadata?: { phone_number_id?: string; display_phone_number?: string };
  messages?: WaMessage[];
  message_echoes?: WaMessage[];
  statuses?: WaStatus[];
  errors?: WaError[];
  /* message_template_status_update */
  event?: string;
  message_template_name?: string;
  message_template_language?: string;
  reason?: string | null;
}
export interface WaWebhookPayload {
  object?: string;
  entry?: { id?: string; changes?: { field?: string; value?: WaValue }[] }[];
}

export interface WebhookResult {
  /** New messages saved. */
  stored: number;
  /** Messages seen before (same WhatsApp message id): skipped. */
  repeated: number;
  drafts: number;
  /** Changes or messages that belong to no farm: unknown number, module off, unverified sender on the shared number. */
  ignored: number;
}

type Conn = WhatsappConnection & { _id: Types.ObjectId };

const list = <T>(v: T[] | undefined | null) => (Array.isArray(v) ? v : []);
const errorText = (e: WaError | undefined) => (e ? [e.title ?? e.message, e.error_data?.details, e.code ? `(code ${e.code})` : ''].filter(Boolean).join(' ').slice(0, 300) : '');
/** A later status never goes back to an earlier one, whatever order Meta delivers them in. */
const BEFORE: Record<string, string[]> = {
  sent: ['queued'],
  delivered: ['queued', 'sent'],
  read: ['queued', 'sent', 'delivered'],
  failed: ['queued', 'sent'],
};

/**
 * Handles a verified Cloud API webhook call: finds the number by
 * `phone_number_id` (a farm's own, or the shared LayerOne number), saves each
 * message once, runs tagged messages through the same intake a pasted message
 * uses, and records delivery statuses. It only writes to the database before
 * answering; replies to Meta go out afterwards.
 */
@Injectable()
export class WhatsappWebhookService {
  constructor(
    private readonly wa: WhatsappService,
    private readonly connections: WhatsappConnections,
    private readonly links: WhatsappLinks,
    private readonly sender: WhatsappSender,
    private readonly automation: WhatsappAutomation,
    private readonly platform: WhatsappPlatformIntake,
  ) {}

  /**
   * INTERNAL ONLY (tests): a connection row with no token, so it receives but
   * can never send. No route calls this; real connections go through
   * WhatsappConnections.connect, which proves control of the number with Meta.
   */
  async registerConnectionInternal(input: { tenantId: Types.ObjectId | string; phoneNumberId: string; wabaId?: string; displayPhone?: string }) {
    return this.connections.upsertWithoutToken({
      tenantId: new Types.ObjectId(String(input.tenantId)),
      phoneNumberId: input.phoneNumberId,
      wabaId: input.wabaId ?? '',
      displayPhone: input.displayPhone ?? '',
    });
  }

  async handle(payload: WaWebhookPayload): Promise<WebhookResult> {
    const result: WebhookResult = { stored: 0, repeated: 0, drafts: 0, ignored: 0 };
    if (payload?.object !== 'whatsapp_business_account') return result;
    for (const entry of list(payload.entry)) {
      for (const change of list(entry?.changes)) {
        const value = change?.value;
        if (change?.field === 'message_template_status_update') {
          // No phone number here: Meta names the account in entry.id.
          if (value) await this.connections.templateStatus(String(entry.id ?? ''), value);
          continue;
        }
        const phoneNumberId = value?.metadata?.phone_number_id;
        const connection = phoneNumberId
          ? await this.connections.model.findOne({ phoneNumberId: String(phoneNumberId), status: { $ne: 'disconnected' } }).lean()
          : null;
        if (!value || !connection) {
          result.ignored += 1;
          continue;
        }
        if (connection.kind !== 'platform' && !(connection.tenantId && (await this.wa.moduleOn(connection.tenantId)))) {
          result.ignored += 1;
          continue;
        }
        await this.change(connection, value, result);
      }
    }
    return result;
  }

  private async change(connection: Conn, value: WaValue, result: WebhookResult) {
    const incoming = list(value.messages);
    // Anything a person sends, text or not, opens the 24-hour window.
    for (const m of incoming) await this.sender.noteInbound(connection.phoneNumberId, digits(m?.from), sentAt(m ?? {}));
    if (incoming.length) await this.connections.model.updateOne({ _id: connection._id }, { $max: { lastInboundAt: new Date() } });

    if (connection.kind === 'platform') {
      for (const m of incoming) {
        await this.platform.message(connection, m, { phone: digits(m.from), waUserId: String(m.from_user_id ?? '') }, result);
      }
    } else {
      for (const m of incoming) await this.message(connection, m, false, result);
      // Coexistence: what the farm itself typed in the WhatsApp Business app (routes A and B).
      for (const m of list(value.message_echoes)) await this.message(connection, m, true, result);
    }
    for (const s of list(value.statuses)) await this.status(connection, s);
    const error = errorText(list(value.errors)[0]);
    if (error) await this.connections.model.updateOne({ _id: connection._id }, { $set: { lastError: `WhatsApp reported: ${error}` } });
  }

  /** sent, delivered, read or failed for a message this app sent through that number. */
  private async status(connection: Conn, s: WaStatus) {
    const to = String(s?.status ?? '');
    if (!s?.id || !Object.hasOwn(BEFORE, to)) return;
    // A farm's number can only touch that farm's messages; the shared number only what went out through it.
    const scope = connection.kind === 'platform' ? { phoneNumberId: connection.phoneNumberId } : { tenantId: connection.tenantId! };
    const at = sentAt({ timestamp: s.timestamp });
    const failure = to === 'failed' ? list(s.errors)[0] : undefined;
    const message = await this.wa.messages
      .findOneAndUpdate(
        { ...scope, waMessageId: String(s.id), direction: 'out', via: 'app', status: { $in: BEFORE[to] as never } },
        {
          $set: {
            status: to as never,
            ...(to === 'sent' ? { sentAt: at } : {}),
            ...(to === 'delivered' ? { deliveredAt: at } : {}),
            ...(to === 'read' ? { readAt: at } : {}),
            ...(to === 'failed' ? { errorText: errorText(failure) || 'WhatsApp could not deliver the message', errorCode: failure?.code ? String(failure.code) : '' } : {}),
          },
        },
        { returnDocument: 'after' },
      )
      .lean();
    if (!message) return;
    if (failure?.code === 131042) {
      await this.connections.model.updateOne({ _id: connection._id }, { $set: { lastError: `Meta reports a payment problem: ${errorText(failure)}` } });
    }
    // Orders keeps "when the order-confirmed message was sent": only once WhatsApp says it left.
    if (to !== 'failed' && message.template === 'order_confirmed' && message.linkedType === 'order' && message.linkedId) {
      await this.wa.core.orders.updateOne({ _id: message.linkedId, tenantId: message.tenantId, confirmedAt: null }, { $set: { confirmedAt: at } });
    }
  }

  /** A message on a farm's own number. */
  private async message(connection: Conn, m: WaMessage, echo: boolean, result: WebhookResult) {
    const tenantId = connection.tenantId!;
    const body = m?.type === 'text' ? (m.text?.body ?? '') : '';
    if (!m?.id || !body) return; // media and reactions carry no list
    const receivedAt = sentAt(m);

    // The client is the other side of the chat.
    const partner = digits(echo ? m.to : m.from);
    const contact = await contactByPhone(this.wa.core, tenantId, partner);
    const { tag } = await this.wa.tag(tenantId);
    const tagged = !!readTag(body.split('\n')[0] ?? '', tag).command;

    let stored: WhatsappMessageDocument;
    try {
      stored = await this.wa.messages.create({
        tenantId,
        clientId: contact?.clientId ?? null,
        contactId: contact?._id ?? null,
        direction: echo ? 'out' : 'in',
        chatType: m.context?.forwarded || m.context?.frequently_forwarded ? 'forward' : 'direct',
        via: 'webhook',
        waMessageId: m.id,
        quotedId: m.context?.id ?? '',
        fromPhone: digits(m.from),
        fromUserId: String(m.from_user_id ?? ''),
        phoneNumberId: connection.phoneNumberId,
        body,
        status: echo ? 'sent' : 'received',
        receivedAt,
        // listed as unmatched from the start, so a crash half way through leaves it visible
        ...(tagged ? { inboxState: 'open', inboxReason: 'processing' } : {}),
      });
    } catch (e) {
      // Meta delivers at least once: the unique index on (tenantId, waMessageId) makes a repeat a no-op.
      if ((e as { code?: number }).code === 11000) {
        result.repeated += 1;
        return;
      }
      throw e;
    }
    result.stored += 1;
    if (!tagged) return; // no tag, no action

    const sender = { phone: digits(m.from), waUserId: String(m.from_user_id ?? '') };
    /** The contact's own number, in full: matching the last ten digits is enough to suggest a client, not to trust one. */
    const exactContact = !!contact && waNumber(contact.phone) === sender.phone;
    const made = await this.automation.run({
      message: stored,
      input: {
        tenantId,
        text: body,
        via: 'webhook',
        actor: null,
        clientId: contact?.clientId ?? null,
        clientSource: 'chat',
        contactId: contact?._id ?? null,
        quotedId: m.context?.id ?? '',
        receivedAt,
        requireClient: true,
      },
      connection,
      // An echo is the farm writing in a client's chat: a reply there would go to the client.
      replyTo: echo ? null : sender,
      // Auto-approve: the farm itself, the client ordering for itself, or a verified team member. Never a stranger.
      trusted: async (draftClientId) =>
        echo || (exactContact && String(contact!.clientId) === draftClientId) || (await this.links.isMember(tenantId, sender)),
      // Replies go to team members, and to client contacts who agreed to messages. Never to strangers.
      mayReply: async () => (exactContact && !!contact!.whatsappOptIn) || (await this.links.isMember(tenantId, sender)),
      actingUserId: null,
    });
    if (made) result.drafts += 1;
  }
}
