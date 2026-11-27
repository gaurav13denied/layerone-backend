import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { Types, isValidObjectId } from 'mongoose';
import type { AuthUser } from '../common/auth.guard.js';
import type { Lean, Oid } from '../orders/orders.core.js';
import type { WhatsappMessage } from './whatsapp.schemas.js';
import { type IntakeInput, WhatsappService } from './whatsapp.service.js';

/** A claim older than this was left by a crash and may be taken again. */
const STALE_MS = 2 * 60_000;
const MAX_ROWS = 200;

/** Reasons where picking the client and reading the message again can help. */
const CAN_DRAFT = ['unknown_client', 'no_client', 'no_open_order', 'nothing_to_read', 'error', 'processing'];

/**
 * The Unmatched inbox: every tagged message that arrived by WhatsApp and did
 * not become a draft, with the reason, and what a person can do about it.
 */
@Injectable()
export class WhatsappInbox {
  constructor(private readonly wa: WhatsappService) {}

  async list(tenantId: Oid, state: 'open' | 'closed') {
    const rows = await this.wa.messages
      .find({ tenantId, inboxState: { $in: state === 'open' ? ['open', 'working'] : ['resolved', 'dismissed'] } })
      .sort(state === 'open' ? { receivedAt: -1 } : { inboxAt: -1 })
      .limit(MAX_ROWS)
      .lean();
    return this.views(tenantId, rows);
  }

  private async views(tenantId: Oid, rows: Lean<WhatsappMessage>[]) {
    const people = rows.flatMap((r) => [r.senderUserId, r.inboxBy]).filter(Boolean);
    const [names, users, contacts, quoted] = await Promise.all([
      this.wa.core.names(tenantId),
      this.wa.core.users.find({ tenantId, _id: { $in: people } }).select('name').lean(),
      this.wa.core.contacts.find({ tenantId, _id: { $in: rows.map((r) => r.contactId).filter(Boolean) } }).select('name').lean(),
      this.wa.messages.find({ tenantId, waMessageId: { $in: rows.map((r) => r.quotedId).filter(Boolean) } }).select('waMessageId body').lean(),
    ]);
    const person = new Map(users.map((u) => [String(u._id), u.name]));
    const contact = new Map(contacts.map((c) => [String(c._id), c.name]));
    const quote = new Map(quoted.map((q) => [q.waMessageId, q.body]));
    return rows.map((r) => ({
      id: String(r._id),
      state: r.inboxState === 'working' ? 'open' : r.inboxState,
      reason: r.inboxReason,
      detail: r.inboxReason === 'processing' ? 'The app did not finish reading this message.' : r.inboxDetail,
      text: r.body,
      quotedText: quote.get(r.quotedId) ?? '',
      receivedAt: r.receivedAt,
      viaShared: !!r.viaPlatform,
      /** Who sent it: a team member (shared number), a client contact, or just the number. */
      senderName: (r.senderUserId ? person.get(String(r.senderUserId)) : r.contactId ? contact.get(String(r.contactId)) : '') ?? '',
      senderPhone: r.fromPhone,
      clientId: r.clientId ? String(r.clientId) : null,
      client: r.clientId ? (names.client.get(String(r.clientId)) ?? '') : '',
      draftId: r.linkedType === 'draft' && r.linkedId ? String(r.linkedId) : null,
      canDraft: CAN_DRAFT.includes(r.inboxReason),
      handledBy: r.inboxBy ? (person.get(String(r.inboxBy)) ?? '') : '',
      handledAt: r.inboxAt,
    }));
  }

  private async entry(tenantId: Oid, id: string) {
    const m = isValidObjectId(id) ? await this.wa.messages.findOne({ _id: id, tenantId, inboxState: { $in: ['open', 'working'] } }) : null;
    if (!m) throw new NotFoundException('Unmatched message not found');
    return m;
  }

  private input(me: AuthUser, m: WhatsappMessage, clientId: string | undefined): IntakeInput {
    const picked = clientId ?? (m.clientId ? String(m.clientId) : '');
    return {
      tenantId: me.tenantId!,
      text: m.body,
      via: 'webhook',
      actor: me,
      clientId: picked ? new Types.ObjectId(picked) : null,
      clientSource: clientId ? 'picked' : 'chat',
      contactId: m.contactId,
      quotedId: m.quotedId,
      receivedAt: m.receivedAt,
      requireClient: true,
    };
  }

  /** "Pick the client and turn it into a draft". */
  async toDraft(me: AuthUser, id: string, clientId?: string) {
    const tenantId = me.tenantId!;
    const found = await this.entry(tenantId, id);
    if (!CAN_DRAFT.includes(found.inboxReason)) {
      throw new BadRequestException(found.inboxReason === 'duplicate' ? 'This list is already a draft. Open it, or dismiss this message.' : 'This message is not a list to order. Dismiss it when you are done.');
    }
    const now = new Date();
    const claimed = await this.wa.messages.findOneAndUpdate(
      { _id: found._id, tenantId, $or: [{ inboxState: 'open' }, { inboxState: 'working', inboxAt: { $lt: new Date(now.getTime() - STALE_MS) } }] },
      { $set: { inboxState: 'working', inboxAt: now } },
      { returnDocument: 'after' },
    );
    if (!claimed) throw new ConflictException('Someone else is working on this message right now');
    const done = (set: Record<string, unknown>) => this.wa.messages.updateOne({ _id: found._id, tenantId }, { $set: set });
    try {
      const outcome = await this.wa.intake(this.input(me, claimed, clientId), claimed);
      if (outcome.outcome === 'draft' || outcome.outcome === 'already') {
        await done({ inboxState: 'resolved', inboxBy: new Types.ObjectId(me.id), inboxAt: new Date(), linkedType: 'draft', linkedId: new Types.ObjectId(outcome.draftId) });
        return { outcome: outcome.outcome, message: outcome.message, draftId: outcome.draftId };
      }
      await done({ inboxState: 'open', inboxReason: outcome.outcome, inboxDetail: outcome.message, inboxAt: null });
      return { outcome: outcome.outcome, message: outcome.message, draftId: null };
    } catch (e) {
      await done({ inboxState: 'open', inboxAt: null });
      throw e;
    }
  }

  async dismiss(me: AuthUser, id: string) {
    const m = await this.entry(me.tenantId!, id);
    await this.wa.messages.updateOne(
      { _id: m._id, tenantId: me.tenantId! },
      { $set: { inboxState: 'dismissed', inboxBy: new Types.ObjectId(me.id), inboxAt: new Date() } },
    );
    return { ok: true };
  }

  /** For a #STATUS message: the status text a person can copy or send. Changes nothing. */
  async status(me: AuthUser, id: string, clientId?: string) {
    const m = await this.entry(me.tenantId!, id);
    if (m.inboxReason !== 'status' && m.inboxReason !== 'no_client') throw new BadRequestException('This is not a #STATUS message');
    return this.wa.read(this.input(me, m, clientId));
  }
}
