import {
  BadGatewayException,
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types, isValidObjectId } from 'mongoose';
import { type Oid, OrdersCore } from '../orders/orders.core.js';
import { WhatsappConnections } from './whatsapp.connections.js';
import { optInContact, waNumber } from './whatsapp.contacts.js';
import { GraphClient, GraphError } from './whatsapp.graph.js';
import { WhatsappChat, type WhatsappConnection } from './whatsapp.platform.schemas.js';
import { WhatsappMessage } from './whatsapp.schemas.js';
import { TEMPLATE_LANGUAGE, type TemplateDef, templateDef, templateMessage, templateValue } from './whatsapp.templates.js';

/** Meta's customer service window: free text is allowed for 24 hours after the person last wrote. */
export const WINDOW_MS = 24 * 3_600_000;
/** Stop a minute early so a message sent at the edge is not refused. */
const WINDOW_MARGIN_MS = 60_000;

type Conn = WhatsappConnection & { _id: Types.ObjectId };
/** WhatsApp gives a phone number, or only a business-scoped user id for some people with a username. */
export interface Recipient {
  phone: string;
  waUserId?: string;
}
const address = (r: Recipient) => (r.phone ? { to: `+${r.phone}` } : { recipient: r.waUserId });
const textMessage = (to: Recipient, body: string) => ({ ...address(to), type: 'text', text: { preview_url: false, body } });

export interface SendOption {
  /** The "Send via API" button can be used. */
  available: boolean;
  mode: 'text' | 'template' | null;
  /** Why not, in plain words. */
  reason: string;
}

/**
 * Sending through the WhatsApp Cloud API. Nothing here runs without a person's
 * tap, except reply(), which intake uses for the short automatic replies a farm
 * has switched on. A message is only ever shown as accepted when Meta returned
 * a message id; sent, delivered, read and failed come from Meta's webhooks.
 */
@Injectable()
export class WhatsappSender {
  private readonly log = new Logger('WhatsAppSender');

  constructor(
    private readonly core: OrdersCore,
    private readonly connections: WhatsappConnections,
    private readonly graph: GraphClient,
    @InjectModel(WhatsappMessage.name) private readonly messages: Model<WhatsappMessage>,
    @InjectModel(WhatsappChat.name) private readonly chats: Model<WhatsappChat>,
  ) {}

  /** Called for every incoming message of any kind: it opens or extends the 24-hour window. */
  async noteInbound(phoneNumberId: string, phone: string, at: Date) {
    if (!phone) return;
    const lastInboundAt = new Date(Math.min(at.getTime(), Date.now()));
    for (let attempt = 0; ; attempt++) {
      try {
        await this.chats.updateOne({ phoneNumberId, phone }, { $max: { lastInboundAt } }, { upsert: true });
        return;
      } catch (e) {
        if ((e as { code?: number }).code !== 11000 || attempt >= 2) throw e;
      }
    }
  }

  async windowOpen(phoneNumberId: string, phone: string, now = new Date()) {
    const chat = await this.chats.findOne({ phoneNumberId, phone }).lean();
    return !!chat && now.getTime() - chat.lastInboundAt.getTime() < WINDOW_MS - WINDOW_MARGIN_MS;
  }

  private approved(c: Conn, def: TemplateDef) {
    return c.templates.some((t) => t.name === def.name && t.language === TEMPLATE_LANGUAGE && t.status === 'APPROVED');
  }

  /** Whether a prepared message to this number could go through the API now, and how. Calls nothing at Meta. */
  async option(tenantId: Oid, phone: string, template: string, hasParams: boolean): Promise<SendOption> {
    let c: Conn;
    try {
      c = await this.connections.usable({ kind: 'tenant', tenantId });
    } catch (e) {
      return { available: false, mode: null, reason: (e as Error).message };
    }
    if (!phone) return { available: false, mode: null, reason: 'No contact with a WhatsApp opt-in and a phone number.' };
    if (await this.windowOpen(c.phoneNumberId, phone)) return { available: true, mode: 'text', reason: '' };
    const def = templateDef(template);
    if (def && hasParams && this.approved(c, def)) return { available: true, mode: 'template', reason: '' };
    return {
      available: false,
      mode: null,
      reason: def
        ? `This person has not written to your number in the last 24 hours, so only an approved template can be sent. The "${def.title}" template is not approved yet (see WhatsApp → Connection).`
        : 'This person has not written to your number in the last 24 hours, so only an approved template can be sent, and there is none for this message.',
    };
  }

  private async deliver(c: Conn, message: Record<string, unknown>) {
    const accessToken = await this.connections.token(c._id);
    try {
      return await this.graph.send(c.phoneNumberId, accessToken, message);
    } catch (e) {
      await this.connections.noteError(c._id, e);
      throw e;
    }
  }

  /** An approved template, by name or kind. Refuses when the farm has no connected number. */
  async sendTemplate(input: { tenantId: string; to: string; template: string; params: string[] }) {
    const c = await this.connections.usable({ kind: 'tenant', tenantId: new Types.ObjectId(input.tenantId) });
    const def = templateDef(input.template);
    if (!def || !this.approved(c, def)) throw new BadRequestException('That template is not approved on this WhatsApp account');
    return { waMessageId: await this.deliver(c, { ...address({ phone: waNumber(input.to) }), type: 'template', template: templateMessage(def, input.params) }) };
  }

  /**
   * "Send via API" on a prepared (or failed) outgoing message: free text inside
   * the 24-hour window, the approved template outside it. Goes only to a
   * contact of the client with a recorded opt-in.
   */
  async sendPrepared(tenantId: Oid, userId: string, messageId: string) {
    const m = isValidObjectId(messageId) ? await this.messages.findOne({ _id: messageId, tenantId }).lean() : null;
    if (!m) throw new NotFoundException('Message not found');
    if (m.direction !== 'out' || m.via !== 'app' || m.linkedType === 'auto_reply') throw new BadRequestException('Only a prepared message can be sent');
    if (m.status !== 'prepared' && m.status !== 'failed') {
      throw new ConflictException(m.status === 'marked_sent' ? 'This message was already marked as sent by hand' : 'This message has already been handed to WhatsApp');
    }
    const client = m.clientId ? await this.core.clients.findOne({ _id: m.clientId, tenantId }).lean() : null;
    if (!client) throw new BadRequestException('The client no longer exists');
    const contact = await optInContact(this.core, tenantId, client);
    if (!contact.phone) throw new BadRequestException(contact.reason);

    let c = await this.connections.usable({ kind: 'tenant', tenantId });
    const open = await this.windowOpen(c.phoneNumberId, contact.phone);
    const def = templateDef(m.template);
    const params = m.templateParams?.length ? [templateValue(contact.firstName || client.name), ...m.templateParams.slice(1)] : [];
    if (!open && def && params.length && !this.approved(c, def)) {
      // it may have been approved since the status was last read
      c = await this.connections.refreshTemplates({ kind: 'tenant', tenantId });
    }
    if (!open && !(def && params.length && this.approved(c, def))) {
      throw new BadRequestException((await this.option(tenantId, contact.phone, m.template, params.length > 0)).reason);
    }
    const kind = open ? 'text' : 'template';
    const payload = open
      ? textMessage({ phone: contact.phone }, m.body)
      : { ...address({ phone: contact.phone }), type: 'template', template: templateMessage(def!, params) };

    // Claim it first, so two taps (or two people) send it once.
    const claimed = await this.messages.findOneAndUpdate(
      { _id: m._id, tenantId, status: m.status },
      {
        $set: {
          status: 'queued', waMessageId: '', apiKind: kind, errorCode: '', errorText: '', phoneNumberId: c.phoneNumberId,
          contactId: contact.id, sentBy: new Types.ObjectId(userId), sentAt: null, deliveredAt: null, readAt: null,
        },
      },
    );
    if (!claimed) throw new ConflictException('Someone else is sending this message right now');

    let waMessageId: string;
    try {
      waMessageId = await this.deliver(c, payload);
    } catch (e) {
      const unknown = e instanceof GraphError && e.isUnknownOutcome;
      const text = unknown
        ? `It is not known whether WhatsApp accepted the message. Check the chat before sending it again. ${(e as Error).message}`
        : (e as Error).message;
      await this.messages.updateOne(
        { _id: m._id, tenantId },
        { $set: { status: 'failed', errorText: text, errorCode: e instanceof GraphError && e.code !== null ? String(e.code) : '' } },
      );
      if (e instanceof GraphError) throw unknown ? new BadGatewayException(text) : new BadRequestException(text);
      throw e instanceof ServiceUnavailableException ? e : new BadGatewayException('The message was not sent.');
    }
    await this.messages.updateOne({ _id: m._id, tenantId }, { $set: { waMessageId } });
    return { messageId: String(m._id), status: 'queued' as const, mode: kind };
  }

  /**
   * For other areas (billing, delivery) to call from a route a person tapped:
   * records the message for the client and sends it. `params` are the
   * template's values after the contact's name, in the order of
   * whatsapp.templates.ts; `text` is what is sent inside the 24-hour window.
   * If sending fails the message stays, marked failed, and can be sent again.
   */
  async sendForClient(input: {
    tenantId: Oid;
    userId: string;
    clientId: Oid;
    template: 'order_confirmed' | 'order_shipped' | 'bill_ready' | 'payment_reminder';
    params: string[];
    text: string;
    linkedType: 'order' | 'parcel' | 'bill' | 'statement';
    linkedId: Oid;
  }) {
    const client = await this.core.clients.findOne({ _id: input.clientId, tenantId: input.tenantId }).lean();
    if (!client) throw new NotFoundException('Client not found');
    await this.connections.usable({ kind: 'tenant', tenantId: input.tenantId });
    const message = await this.messages.create({
      tenantId: input.tenantId,
      clientId: client._id,
      direction: 'out',
      via: 'app',
      body: input.text,
      template: input.template,
      templateParams: ['', ...input.params.map((p) => templateValue(p, 600))],
      linkedType: input.linkedType,
      linkedId: input.linkedId,
      status: 'prepared',
      receivedAt: new Date(),
    });
    return this.sendPrepared(input.tenantId, input.userId, String(message._id));
  }

  /**
   * An automatic short reply to a message that has just come in (so the window
   * is open). Never throws. `tenantId` null: a reply from the shared number that
   * belongs to no farm, which is not stored.
   */
  async reply(c: Conn, tenantId: Oid | null, to: Recipient, text: string) {
    try {
      let rowId: Types.ObjectId | null = null;
      if (tenantId) {
        const row = await this.messages.create({
          tenantId, direction: 'out', via: 'app', body: text, linkedType: 'auto_reply', status: 'queued', apiKind: 'text',
          phoneNumberId: c.phoneNumberId, viaPlatform: c.kind === 'platform', receivedAt: new Date(),
        });
        rowId = row._id;
      }
      try {
        const waMessageId = await this.deliver(c, textMessage(to, text));
        if (rowId) await this.messages.updateOne({ _id: rowId, tenantId }, { $set: { waMessageId } });
      } catch (e) {
        if (rowId) await this.messages.updateOne({ _id: rowId, tenantId }, { $set: { status: 'failed', errorText: (e as Error).message } });
        this.log.warn(`Automatic reply not sent: ${(e as Error).message}`);
      }
    } catch (e) {
      this.log.warn(`Automatic reply not sent: ${(e as Error).message}`);
    }
  }
}
