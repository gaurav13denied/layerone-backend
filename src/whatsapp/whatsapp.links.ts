import { createHmac, randomInt } from 'node:crypto';
import { BadRequestException, Injectable, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types, isValidObjectId } from 'mongoose';
import type { AuthUser } from '../common/auth.guard.js';
import { Role } from '../common/constants.js';
import { type Oid, OrdersCore } from '../orders/orders.core.js';
import { WhatsappConnections } from './whatsapp.connections.js';
import { WhatsappCounters } from './whatsapp.counters.js';
import { WhatsappFarmSettings, WhatsappLinkCode, WhatsappMemberLink } from './whatsapp.platform.schemas.js';

export const CODE_MINUTES = 10;
/** Wrong codes one sender may try in an hour; after that LINK is ignored from them until the hour is over. */
export const LINK_TRIES_PER_HOUR = 5;
const HOUR = 3_600_000;
/** No 0/O, 1/I/L: the code is typed by hand now and then. */
const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const randomCode = (length: number) => Array.from({ length }, () => ALPHABET[randomInt(ALPHABET.length)]).join('');
/** Who may turn a message into a draft: the same people who may in the app. */
export const DRAFT_ROLES: string[] = [Role.TenantAdmin, Role.Manager];

export const LINK_COMMAND = /^\s*link[\s:]+([a-z0-9]{4,16})\s*$/i;

export interface Sender {
  /** Digits as WhatsApp gave them; empty when WhatsApp withheld the number. */
  phone: string;
  waUserId: string;
}
type Link = WhatsappMemberLink & { _id: Types.ObjectId };

/** Team members' verified WhatsApp numbers, and the farm's WhatsApp settings. */
@Injectable()
export class WhatsappLinks {
  constructor(
    private readonly core: OrdersCore,
    private readonly connections: WhatsappConnections,
    private readonly counters: WhatsappCounters,
    @InjectModel(WhatsappMemberLink.name) readonly links: Model<WhatsappMemberLink>,
    @InjectModel(WhatsappLinkCode.name) private readonly codes: Model<WhatsappLinkCode>,
    @InjectModel(WhatsappFarmSettings.name) private readonly farm: Model<WhatsappFarmSettings>,
  ) {}

  /* ---------- farm settings ---------- */

  /** The farm's settings, made with a new farm code on first use. */
  async settings(tenantId: Oid) {
    for (let attempt = 0; ; attempt++) {
      try {
        const s = await this.farm.findOneAndUpdate(
          { tenantId },
          { $setOnInsert: { farmCode: randomCode(5) } },
          { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true },
        );
        return s!;
      } catch (e) {
        if ((e as { code?: number }).code !== 11000 || attempt >= 4) throw e;
      }
    }
  }

  async settingsView(tenantId: Oid) {
    const s = await this.settings(tenantId);
    return { autoApprove: s.autoApprove, autoReply: s.autoReply, farmCode: s.farmCode };
  }

  async updateSettings(me: AuthUser, input: { autoApprove?: boolean; autoReply?: boolean }) {
    const s = await this.settings(me.tenantId!);
    if (input.autoApprove !== undefined) s.autoApprove = input.autoApprove;
    if (input.autoReply !== undefined) s.autoReply = input.autoReply;
    s.updatedBy = new Types.ObjectId(me.id);
    await s.save();
    return this.settingsView(me.tenantId!);
  }

  /* ---------- link codes ---------- */

  private hash(code: string) {
    return createHmac('sha256', process.env.TOKEN_ENC_KEY || process.env.JWT_SECRET || 'layerone').update(`wa-link:${code.toUpperCase()}`).digest('hex');
  }

  async myLink(me: AuthUser) {
    const tenantId = me.tenantId!;
    const [link, pending, platform, settings] = await Promise.all([
      this.links.findOne({ tenantId, userId: me.id }).lean(),
      this.codes.findOne({ tenantId, userId: me.id, expiresAt: { $gt: new Date() } }).lean(),
      this.connections.platform(),
      this.settings(tenantId),
    ]);
    const elsewhere = link ? await this.links.exists({ ...this.same(link), tenantId: { $ne: tenantId } }) : null;
    return {
      platform: {
        available: !!platform && platform.status !== 'disconnected',
        displayPhone: platform && platform.status !== 'disconnected' ? platform.displayPhone : '',
      },
      link: link ? { phone: link.phone, verifiedAt: link.verifiedAt } : null,
      /** A code is waiting to arrive until then. The code itself is shown once, when it is made. */
      codeExpiresAt: pending?.expiresAt ?? null,
      farmCode: settings.farmCode,
      /** True when this number is linked in another farm too, so messages must carry the farm code. */
      needsFarmCode: !!elsewhere,
    };
  }

  /** A new one-time code for the signed-in person; the old one stops working. */
  async createCode(me: AuthUser) {
    const platform = await this.connections.platform();
    if (!platform || platform.status === 'disconnected') {
      throw new ServiceUnavailableException('The shared LayerOne WhatsApp number is not set up yet.');
    }
    const code = randomCode(8);
    const expiresAt = new Date(Date.now() + CODE_MINUTES * 60_000);
    await this.codes.updateOne({ userId: me.id }, { $set: { tenantId: me.tenantId!, codeHash: this.hash(code), expiresAt } }, { upsert: true });
    const message = `LINK ${code}`;
    const number = platform.displayPhone.replace(/\D/g, '');
    return {
      code,
      message,
      expiresAt,
      minutes: CODE_MINUTES,
      displayPhone: platform.displayPhone,
      waLink: number ? `https://wa.me/${number}?text=${encodeURIComponent(message)}` : null,
    };
  }

  async unlink(me: AuthUser) {
    await Promise.all([
      this.links.deleteOne({ tenantId: me.tenantId!, userId: me.id }),
      this.codes.deleteOne({ tenantId: me.tenantId!, userId: me.id }),
    ]);
    return { ok: true };
  }

  async team(tenantId: Oid) {
    const links = await this.links.find({ tenantId }).sort({ verifiedAt: -1 }).lean();
    const users = await this.core.users.find({ tenantId, _id: { $in: links.map((l) => l.userId) } }).select('name role active').lean();
    const byId = new Map(users.map((u) => [String(u._id), u]));
    return links.map((l) => {
      const u = byId.get(String(l.userId));
      return {
        id: String(l._id),
        name: u?.name ?? 'Removed person',
        role: u?.role ?? '',
        phone: l.phone,
        verifiedAt: l.verifiedAt,
        /** Their messages can create drafts right now. */
        canCreate: !!u?.active && DRAFT_ROLES.includes(u.role),
      };
    });
  }

  async removeTeamNumber(tenantId: Oid, id: string) {
    const res = isValidObjectId(id) ? await this.links.deleteOne({ _id: id, tenantId }) : null;
    if (!res?.deletedCount) throw new NotFoundException('Linked number not found');
    return { ok: true };
  }

  /* ---------- what the webhook asks ---------- */

  private same(s: Sender) {
    const or = [...(s.phone ? [{ phone: s.phone }] : []), ...(s.waUserId ? [{ waUserId: s.waUserId }] : [])];
    return or.length ? { $or: or } : { _id: null };
  }

  /** Every farm membership this WhatsApp sender has proved. */
  async forSender(sender: Sender): Promise<Link[]> {
    if (!sender.phone && !sender.waUserId) return [];
    const found = await this.links.find(this.same(sender)).lean();
    // A phone number now carrying a different WhatsApp user id has changed hands: that link no longer counts.
    return found.filter((l) => !(l.waUserId && sender.waUserId && l.waUserId !== sender.waUserId));
  }

  /** The person behind a link, only while they may create drafts in a farm that is active with WhatsApp on. */
  async eligible(link: Link) {
    const user = await this.core.users.findOne({ _id: link.userId, tenantId: link.tenantId, active: true }).select('name role email').lean();
    if (!user || !DRAFT_ROLES.includes(user.role)) return null;
    const farm = await this.core.tenants.exists({ _id: link.tenantId, status: 'active', modules: 'whatsapp' });
    return farm ? user : null;
  }

  /** The sender is a verified owner or manager of this farm. */
  async isMember(tenantId: Oid, sender: Sender) {
    for (const link of await this.forSender(sender)) {
      if (String(link.tenantId) === String(tenantId) && (await this.eligible(link))) return true;
    }
    return false;
  }

  /**
   * "LINK <code>" arrived from a WhatsApp number: binds that number to the
   * person who made the code. The code works once and for ten minutes.
   * 'locked': this sender has guessed too often; nothing is even looked up.
   */
  async redeem(code: string, sender: Sender): Promise<{ outcome: 'linked'; farmName: string; name: string; tenantId: Types.ObjectId } | { outcome: 'bad_code' | 'locked' }> {
    const failKey = `linkfail:${sender.phone || sender.waUserId}`;
    if ((await this.counters.count(failKey)) >= LINK_TRIES_PER_HOUR) return { outcome: 'locked' };
    // Atomic: the code is gone the moment it is found.
    const found = await this.codes.findOneAndDelete({ codeHash: this.hash(code), expiresAt: { $gt: new Date() } });
    const user = found ? await this.core.users.findOne({ _id: found.userId, tenantId: found.tenantId }).select('name role active').lean() : null;
    const tenant = found ? await this.core.tenants.findOne({ _id: found.tenantId, status: 'active', modules: 'whatsapp' }).select('name').lean() : null;
    if (!found || !user?.active || !DRAFT_ROLES.includes(user.role) || !tenant) {
      await this.counters.hit(failKey, HOUR);
      return { outcome: 'bad_code' };
    }
    // One person per number inside a farm, and one number per person.
    await this.links.deleteMany({ tenantId: found.tenantId, ...this.same(sender), userId: { $ne: found.userId } });
    await this.links.updateOne(
      { userId: found.userId },
      { $set: { tenantId: found.tenantId, phone: sender.phone, waUserId: sender.waUserId, verifiedAt: new Date() } },
      { upsert: true },
    );
    return { outcome: 'linked', farmName: tenant.name, name: user.name, tenantId: found.tenantId };
  }

  /** Names and codes of the farms a number is linked to, for the "which farm?" reply. */
  async farmChoices(links: Link[]) {
    const out: { tenantId: Types.ObjectId; name: string; farmCode: string }[] = [];
    for (const l of links) {
      if (out.some((o) => String(o.tenantId) === String(l.tenantId))) continue;
      const [t, s] = await Promise.all([this.core.tenants.findById(l.tenantId).select('name').lean(), this.settings(l.tenantId)]);
      out.push({ tenantId: l.tenantId, name: t?.name ?? 'Farm', farmCode: s.farmCode });
    }
    return out;
  }

  assertDraftRole(me: AuthUser) {
    if (!DRAFT_ROLES.includes(me.role)) throw new BadRequestException('Only the owner and managers can link a number');
  }
}
