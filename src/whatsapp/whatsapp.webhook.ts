import { Injectable, Logger } from '@nestjs/common';
import { Types } from 'mongoose';
import { readTag } from './whatsapp.parser.js';
import { WhatsappService } from './whatsapp.service.js';
import type { WhatsappMessageDocument } from './whatsapp.schemas.js';

/* The parts of Meta's Cloud API webhook payload this app reads.
 * https://developers.facebook.com/docs/whatsapp/cloud-api/webhooks/payload-examples
 * Written from the documented shape; it has never run against Meta because
 * LayerOne has no Meta app yet. Re-check the field names (above all
 * `smb_message_echoes`, used with coexistence) when Stage B starts. */
interface WaMessage {
  id?: string;
  from?: string;
  /** Echoes only: the chat the farm wrote in. */
  to?: string;
  timestamp?: string;
  type?: string;
  text?: { body?: string };
  context?: { id?: string; forwarded?: boolean; frequently_forwarded?: boolean };
}
interface WaStatus {
  id?: string;
  status?: string;
}
interface WaValue {
  metadata?: { phone_number_id?: string; display_phone_number?: string };
  messages?: WaMessage[];
  message_echoes?: WaMessage[];
  statuses?: WaStatus[];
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
  /** Changes for a phone number no farm has connected, or a farm without the module. */
  ignored: number;
}

const digits = (s: string | undefined) => (s ?? '').replace(/\D/g, '');
const API_STATUSES = ['sent', 'delivered', 'read', 'failed'];

/**
 * Handles a verified Cloud API webhook call: finds the farm by
 * `phone_number_id`, saves each message once, and runs tagged messages
 * through the same intake a pasted message uses.
 */
@Injectable()
export class WhatsappWebhookService {
  private readonly log = new Logger('WhatsAppWebhook');
  constructor(private readonly wa: WhatsappService) {}

  /**
   * INTERNAL ONLY. No route or screen calls this. A farm's number can only be
   * connected through Meta's Embedded Signup, which needs Tech Provider
   * approval LayerOne does not have yet (PROJECT_OVERVIEW.md section 5). The
   * future connect flow, and the tests, create the connection row here.
   */
  async registerConnectionInternal(input: { tenantId: Types.ObjectId | string; phoneNumberId: string; wabaId?: string; displayPhone?: string }) {
    return this.wa.connections.findOneAndUpdate(
      { phoneNumberId: input.phoneNumberId },
      {
        $set: {
          tenantId: new Types.ObjectId(String(input.tenantId)),
          wabaId: input.wabaId ?? '',
          displayPhone: input.displayPhone ?? '',
          status: 'connected',
        },
      },
      { upsert: true, returnDocument: 'after' },
    );
  }

  async handle(payload: WaWebhookPayload): Promise<WebhookResult> {
    const result: WebhookResult = { stored: 0, repeated: 0, drafts: 0, ignored: 0 };
    if (payload?.object !== 'whatsapp_business_account') return result;
    for (const entry of payload.entry ?? []) {
      for (const change of entry.changes ?? []) {
        const value = change.value;
        const phoneNumberId = value?.metadata?.phone_number_id;
        const connection = phoneNumberId
          ? await this.wa.connections.findOne({ phoneNumberId: String(phoneNumberId), status: 'connected' }).lean()
          : null;
        if (!value || !connection || !(await this.wa.moduleOn(connection.tenantId))) {
          result.ignored += 1;
          continue;
        }
        const tenantId = connection.tenantId;
        for (const m of value.messages ?? []) await this.message(tenantId, m, false, result);
        // Coexistence: what the farm itself typed in the WhatsApp Business app (routes A and B).
        for (const m of value.message_echoes ?? []) await this.message(tenantId, m, true, result);
        for (const s of value.statuses ?? []) {
          if (!s.id || !API_STATUSES.includes(s.status ?? '')) continue;
          // Only for messages sent through the API, which this app cannot do yet.
          await this.wa.messages.updateOne(
            { tenantId, waMessageId: s.id, direction: 'out', via: 'app' },
            { $set: { status: s.status } },
          );
        }
      }
    }
    return result;
  }

  private async message(tenantId: Types.ObjectId, m: WaMessage, echo: boolean, result: WebhookResult) {
    const body = m.type === 'text' ? (m.text?.body ?? '') : '';
    if (!m.id || !body) return; // media and reactions carry no list
    const seconds = Number(m.timestamp);
    const receivedAt = Number.isFinite(seconds) && seconds > 0 ? new Date(seconds * 1000) : new Date();

    // The client is the other side of the chat.
    const partner = digits(echo ? m.to : m.from);
    const contact = partner.length >= 10 ? await this.contactByPhone(tenantId, partner) : null;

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
        body,
        status: echo ? 'sent' : 'received',
        receivedAt,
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

    const { tag } = await this.wa.tag(tenantId);
    if (!readTag(body.split('\n')[0] ?? '', tag).command) return; // no tag, no action
    try {
      const outcome = await this.wa.intake(
        {
          tenantId,
          text: body,
          via: 'webhook',
          actor: null,
          clientId: contact?.clientId ?? null,
          clientSource: 'chat',
          contactId: contact?._id ?? null,
          quotedId: m.context?.id ?? '',
          receivedAt,
        },
        stored,
      );
      if (outcome.outcome === 'draft') result.drafts += 1;
      // Any other outcome (nothing to read, already a draft, #STATUS) needs a reply
      // to the sender, which the app cannot send without the API: it is only logged.
      else this.log.log(`Tagged message ${m.id} made no draft: ${outcome.outcome}`);
    } catch (e) {
      // The message is saved; never make Meta retry the whole batch for one bad list.
      this.log.error(`Could not read tagged message ${m.id}: ${(e as Error).message}`);
    }
  }

  /** The farm's contact whose number ends in the same ten digits. */
  private async contactByPhone(tenantId: Types.ObjectId, phone: string) {
    const last10 = phone.slice(-10);
    const contacts = await this.wa.core.contacts.find({ tenantId, phone: { $ne: '' } }).select('phone clientId').lean();
    const hits = contacts.filter((c) => digits(c.phone).slice(-10) === last10);
    // Two clients sharing a number: nobody is guessed.
    return new Set(hits.map((c) => String(c.clientId))).size === 1 ? hits[0] : null;
  }
}
