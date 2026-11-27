import { Injectable, Logger } from '@nestjs/common';
import type { Types } from 'mongoose';
import { WhatsappCounters } from './whatsapp.counters.js';
import { WhatsappLinks } from './whatsapp.links.js';
import type { WhatsappConnection } from './whatsapp.platform.schemas.js';
import type { WhatsappMessageDocument } from './whatsapp.schemas.js';
import { type Recipient, WhatsappSender } from './whatsapp.sender.js';
import { type IntakeInput, WhatsappService } from './whatsapp.service.js';

/** The most automatic replies one person gets from one number in a day. */
const REPLIES_PER_SENDER_PER_DAY = 20;
const DAY = 86_400_000;

export interface TaggedRun {
  message: WhatsappMessageDocument;
  input: IntakeInput;
  /** The number it arrived on, which any reply goes out from. */
  connection: WhatsappConnection & { _id: Types.ObjectId };
  /** null: never reply (the farm's own message in a client's chat). */
  replyTo: Recipient | null;
  /** May this sender's list be approved without a person? Asked only when auto-approve is on. */
  trusted: (draftClientId: string | null) => Promise<boolean>;
  /** May this sender be sent a short reply? Asked only when auto-replies are on. */
  mayReply: () => Promise<boolean>;
  /** The team member who sent it, when it came through the shared number. */
  actingUserId: string | null;
}

/**
 * What happens to a tagged message that arrived by webhook: intake, the
 * Unmatched inbox, the farm's optional auto-approve and optional short reply.
 */
@Injectable()
export class WhatsappAutomation {
  private readonly log = new Logger('WhatsAppIntake');
  private readonly outbox = new Set<Promise<unknown>>();
  private readonly queues = new Map<string, Promise<unknown>>();

  constructor(
    private readonly wa: WhatsappService,
    private readonly links: WhatsappLinks,
    private readonly sender: WhatsappSender,
    private readonly counters: WhatsappCounters,
  ) {}

  /** Runs after the webhook has answered: Meta is never kept waiting on a call back to Meta. */
  later(work: () => Promise<unknown>) {
    const p: Promise<unknown> = new Promise<void>((resolve) => setImmediate(resolve))
      .then(work)
      .catch((e) => this.log.warn(`Background work failed: ${(e as Error).message}`))
      .finally(() => this.outbox.delete(p));
    this.outbox.add(p);
  }

  /** Waits for the replies still on their way (tests and shutdown). */
  async flush() {
    while (this.outbox.size) await Promise.all([...this.outbox]);
  }

  /** One list at a time per farm, so two copies arriving together cannot both become orders. */
  private serial<T>(key: string, work: () => Promise<T>): Promise<T> {
    const next = (this.queues.get(key) ?? Promise.resolve()).then(work, work);
    const settled = next.catch(() => undefined).then(() => {
      if (this.queues.get(key) === settled) this.queues.delete(key);
    });
    this.queues.set(key, settled);
    return next;
  }

  /** True when a draft was made. */
  run(args: TaggedRun): Promise<boolean> {
    return this.serial(String(args.input.tenantId), () => this.process(args));
  }

  private async process({ message, input, connection, replyTo, trusted, mayReply, actingUserId }: TaggedRun) {
    const { tenantId } = input;
    const mark = (set: Record<string, unknown>) => this.wa.messages.updateOne({ _id: message._id, tenantId }, { $set: set });
    let reply = '';
    let made = false;
    try {
      const outcome = await this.wa.intake(input, message);
      if (outcome.outcome === 'draft') {
        made = true;
        await mark({ inboxState: '', inboxReason: '', inboxDetail: '' });
        const settings = await this.links.settings(tenantId);
        const draft = await this.wa.findDraft(tenantId, outcome.draftId);
        const clientId = draft.clientId ? String(draft.clientId) : null;
        let orderRef: string | null = null;
        if (settings.autoApprove && (await trusted(clientId))) {
          orderRef = await this.wa.autoApprove(tenantId, outcome.draftId, actingUserId);
        }
        const lines = `${draft.lines.length} line${draft.lines.length === 1 ? '' : 's'}`;
        reply = orderRef !== null
          ? `Order ${orderRef} received and added (${lines}).`
          : `Draft received (${lines}). It will be checked before it is confirmed.`;
      } else {
        const reason = outcome.outcome === 'already' ? 'duplicate' : outcome.outcome;
        await mark({
          inboxState: 'open',
          inboxReason: reason,
          inboxDetail: outcome.message,
          ...(outcome.outcome === 'already' ? { linkedType: 'draft', linkedId: outcome.draftId } : {}),
        });
        // #STATUS is answered by a person: nothing about an order is sent automatically.
        reply = reason === 'status' ? '' : outcome.outcome === 'already' ? 'This list was already received. Nothing new was created.' : outcome.message;
      }
    } catch (e) {
      if (made) {
        // The draft exists and waits for a person; only what came after it went wrong.
        this.log.error(`Draft made from ${message.waMessageId}, but a later step failed: ${(e as Error).message}`);
      } else {
        // The message is saved and listed as unmatched; Meta is not asked to send the whole batch again.
        this.log.error(`Could not read tagged message ${message.waMessageId}: ${(e as Error).message}`);
        await mark({ inboxState: 'open', inboxReason: 'error', inboxDetail: 'The app could not read this message. Copy it into "Paste a WhatsApp message".' });
        reply = 'That list could not be read. It is saved and someone will look at it.';
      }
    }
    if (reply && replyTo) await this.autoReply(tenantId, connection, replyTo, reply, mayReply);
    return made;
  }

  private async autoReply(
    tenantId: IntakeInput['tenantId'],
    connection: TaggedRun['connection'],
    to: Recipient,
    text: string,
    mayReply: () => Promise<boolean>,
  ) {
    try {
      const settings = await this.links.settings(tenantId);
      if (!settings.autoReply || !connection.hasToken || connection.status !== 'connected' || connection.needsRegistration) return;
      if (!(await mayReply())) return;
      const key = `autoreply:${connection.phoneNumberId}:${to.phone || to.waUserId}`;
      if ((await this.counters.hit(key, DAY)) > REPLIES_PER_SENDER_PER_DAY) return;
      this.later(() => this.sender.reply(connection, tenantId, to, text));
    } catch (e) {
      this.log.warn(`Automatic reply skipped: ${(e as Error).message}`);
    }
  }
}
