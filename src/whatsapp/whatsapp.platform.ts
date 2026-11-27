import { Injectable, Logger } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { WhatsappAutomation } from './whatsapp.automation.js';
import { WhatsappCounters } from './whatsapp.counters.js';
import { LINK_COMMAND, type Sender, WhatsappLinks } from './whatsapp.links.js';
import { readTag } from './whatsapp.parser.js';
import { type WhatsappConnection, WhatsappPlatformText } from './whatsapp.platform.schemas.js';
import { WhatsappSender } from './whatsapp.sender.js';
import { WhatsappService } from './whatsapp.service.js';
import type { WaMessage, WebhookResult } from './whatsapp.webhook.js';

const DAY = 86_400_000;
/** Meta retries a webhook for up to 7 days. */
const HANDLED_FOR = 8 * DAY;
/** How long a forwarded list can be replied to with the tag. */
const QUOTABLE_FOR = 7 * DAY;
/** The most polite replies to strangers per day, all strangers together: each reply can cost money. */
const STRANGER_REPLIES_PER_DAY = 100;
const MAX_TEXT = 8000;

type Conn = WhatsappConnection & { _id: Types.ObjectId };
const FARM_LINE = /^farm\s*[:=]\s*@?([a-z0-9]{4,10})$/i;

/**
 * Takes the farm code out of a message: a line "farm: AB12C", or "@AB12C" on
 * line one. Only members of more than one farm need it.
 */
export function takeFarmCode(text: string): { code: string; text: string } {
  let code = '';
  const rows = text.replace(/\r/g, '').split('\n').filter((row) => {
    const m = FARM_LINE.exec(row.trim());
    if (m) code = m[1].toUpperCase();
    return !m;
  });
  while (rows.length && !rows[0].trim()) rows.shift();
  if (rows.length) {
    const at = /(^|\s)@([a-z0-9]{4,10})(?=\s|$)/i.exec(rows[0]);
    // only on a tag line, so an "@name" in ordinary text is left alone
    if (at && rows[0].trim().startsWith('#')) {
      code = at[2].toUpperCase();
      rows[0] = rows[0].replace(at[0], at[1]).replace(/ {2,}/g, ' ').trimEnd();
    }
  }
  return { code, text: rows.join('\n') };
}

/**
 * The shared LayerOne number. The farm is identified only by the sender being a
 * verified team member's number. Anyone else creates nothing. The sender is
 * never taken to be the client: the client is named on the tag line and looked
 * up inside that farm alone.
 */
@Injectable()
export class WhatsappPlatformIntake {
  private readonly log = new Logger('WhatsAppShared');

  constructor(
    private readonly wa: WhatsappService,
    private readonly links: WhatsappLinks,
    private readonly sender: WhatsappSender,
    private readonly counters: WhatsappCounters,
    private readonly automation: WhatsappAutomation,
    @InjectModel(WhatsappPlatformText.name) private readonly texts: Model<WhatsappPlatformText>,
  ) {}

  async message(connection: Conn, m: WaMessage, sender: Sender, result: WebhookResult) {
    const body = m.type === 'text' ? (m.text?.body ?? '').slice(0, MAX_TEXT) : '';
    if (!m.id || !body || (!sender.phone && !sender.waUserId)) return;
    const handled = `handled:${m.id}`;
    if (!(await this.counters.first(handled, HANDLED_FOR))) {
      result.repeated += 1;
      return;
    }
    try {
      await this.handle(connection, m, m.id, body, sender, result);
    } catch (e) {
      // let Meta's retry have another go
      await this.counters.release(handled);
      throw e;
    }
  }

  /** A reply that belongs to no farm. Sent only when the platform owner has switched help replies on. */
  private async help(connection: Conn, sender: Sender, kind: 'stranger' | 'link' | 'farm', text: string) {
    if (!connection.helpReplies || !connection.hasToken || connection.status !== 'connected') return;
    const who = sender.phone || sender.waUserId;
    const limit = kind === 'stranger' ? 1 : 5;
    if ((await this.counters.hit(`help:${kind}:${who}`, DAY)) > limit) return;
    if (kind === 'stranger' && (await this.counters.hit('help:strangers', DAY)) > STRANGER_REPLIES_PER_DAY) return;
    this.automation.later(() => this.sender.reply(connection, null, sender, text));
  }

  private async handle(connection: Conn, m: WaMessage, waMessageId: string, body: string, sender: Sender, result: WebhookResult) {
    const link = LINK_COMMAND.exec(body);
    if (link) {
      const r = await this.links.redeem(link[1], sender);
      if (r.outcome === 'linked') {
        await this.help(connection, sender, 'link', `This WhatsApp number is now linked to ${r.name} at ${r.farmName}. If that is not you, tell them to unlink it in LayerOne.`);
      } else if (r.outcome === 'bad_code') {
        const known = (await this.links.forSender(sender)).length > 0;
        await this.help(connection, sender, known ? 'link' : 'stranger', 'That code is wrong or has expired. In LayerOne open WhatsApp → Connection and make a new one.');
      } else {
        this.log.warn('LINK ignored: too many wrong codes from one sender');
      }
      return;
    }

    const memberships = await this.links.forSender(sender);
    if (!memberships.length) {
      result.ignored += 1;
      await this.help(connection, sender, 'stranger', 'This number takes order lists from farm team members who have linked their WhatsApp in LayerOne (WhatsApp → Connection → Link my WhatsApp number). Nothing was saved.');
      return;
    }

    const who = sender.phone || sender.waUserId;
    const { code, text } = takeFarmCode(body);
    await this.texts.updateOne(
      { waMessageId },
      { $setOnInsert: { sender: who, body: text || body, expiresAt: new Date(Date.now() + QUOTABLE_FOR) } },
      { upsert: true },
    );

    // Which farm? One membership: that farm. More than one: the message must say. Never guessed.
    const firstLine = text.split('\n')[0] ?? '';
    let chosen = memberships.length === 1 ? memberships[0] : null;
    if (memberships.length > 1 || code) {
      const choices = await this.links.farmChoices(memberships);
      const pick = code ? choices.find((c) => c.farmCode === code) : undefined;
      chosen = pick ? (memberships.find((l) => String(l.tenantId) === String(pick.tenantId)) ?? null) : null;
      if (!chosen) {
        const tags = await Promise.all(choices.map(async (c) => (await this.wa.tag(c.tenantId)).tag));
        const tagged = !!code || tags.some((tag) => readTag(firstLine, tag).command);
        if (tagged) {
          result.ignored += 1;
          await this.help(
            connection, sender, 'farm',
            `${code ? `"${code}" is not the code of a farm this number is linked to.` : 'This number is linked to more than one farm, so nothing was created.'} Send it again with a line "farm: CODE". Your codes: ${choices.map((c) => `${c.farmCode} = ${c.name}`).join(', ')}.`,
          );
        }
        return;
      }
    }
    const membership = chosen!;
    const tenantId = membership.tenantId;
    const user = await this.links.eligible(membership);
    if (!user) {
      // not an owner or manager any more, deactivated, or the farm is suspended or has WhatsApp off
      result.ignored += 1;
      return;
    }
    const { tag } = await this.wa.tag(tenantId);
    if (!readTag(firstLine, tag).command) return; // no tag, no action: nothing goes into the farm

    const quotedId = m.context?.id ?? '';
    if (quotedId) await this.keepQuoted(connection, tenantId, quotedId, who, sender, String(membership.userId));

    const receivedAt = sentAt(m);
    let stored;
    try {
      stored = await this.wa.messages.create({
        tenantId, direction: 'in', chatType: 'forward', via: 'webhook', waMessageId, quotedId, fromPhone: sender.phone,
        fromUserId: sender.waUserId, body: text, status: 'received', receivedAt, phoneNumberId: connection.phoneNumberId,
        viaPlatform: true, senderUserId: membership.userId, inboxState: 'open', inboxReason: 'processing',
      });
    } catch (e) {
      if ((e as { code?: number }).code === 11000) {
        result.repeated += 1;
        return;
      }
      throw e;
    }
    result.stored += 1;
    const made = await this.automation.run({
      message: stored,
      input: { tenantId, text, via: 'webhook', actor: null, clientId: null, quotedId, receivedAt, requireClient: true },
      connection,
      replyTo: sender,
      // verified, still an owner or manager: the same person could approve it in the app
      trusted: async () => !!(await this.links.eligible(membership)),
      mayReply: async () => true,
      actingUserId: String(membership.userId),
    });
    if (made) result.drafts += 1;
  }

  /** Route A: the tag replies to a list this same sender forwarded earlier. That message joins the farm now. */
  private async keepQuoted(connection: Conn, tenantId: Types.ObjectId, quotedId: string, who: string, sender: Sender, userId: string) {
    const held = await this.texts.findOne({ waMessageId: quotedId, sender: who, expiresAt: { $gt: new Date() } }).lean();
    if (!held) return;
    await this.wa.messages
      .updateOne(
        { tenantId, waMessageId: quotedId },
        {
          $setOnInsert: {
            direction: 'in', chatType: 'forward', via: 'webhook', fromPhone: sender.phone, body: held.body, status: 'received',
            receivedAt: new Date(), phoneNumberId: connection.phoneNumberId, viaPlatform: true, senderUserId: new Types.ObjectId(userId),
          },
        },
        { upsert: true },
      )
      .catch((e) => {
        if ((e as { code?: number }).code !== 11000) throw e;
      });
  }
}

export function sentAt(m: WaMessage) {
  const seconds = Number(m.timestamp);
  return Number.isFinite(seconds) && seconds > 0 ? new Date(Math.min(seconds * 1000, Date.now())) : new Date();
}
