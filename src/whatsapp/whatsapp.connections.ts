import {
  BadGatewayException,
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { decrypt, encrypt } from '../printers/bambu.js';
import { GraphClient, GraphError, META_ID, graphVersion, type PhoneInfo } from './whatsapp.graph.js';
import { type ConnectionTemplate, WhatsappConnection, type WhatsappConnectionDocument } from './whatsapp.platform.schemas.js';
import { TEMPLATES, TEMPLATE_LANGUAGE, templateRequest } from './whatsapp.templates.js';

/** Whose number it is: a farm's own, or the shared LayerOne number. */
export type Owner = { kind: 'tenant'; tenantId: Types.ObjectId } | { kind: 'platform' };

type Conn = WhatsappConnection & { _id: Types.ObjectId };

const ownerFilter = (o: Owner) => (o.kind === 'platform' ? { kind: 'platform' as const } : { tenantId: o.tenantId });

/** What may leave the server about a connection. Built field by field: the token is never among them. */
export function connectionView(c: Conn | null) {
  if (!c) return null;
  return {
    status: c.status,
    phoneNumberId: c.phoneNumberId,
    wabaId: c.wabaId,
    displayPhone: c.displayPhone,
    verifiedName: c.verifiedName,
    lastError: c.lastError,
    warning: c.warning,
    lastInboundAt: c.lastInboundAt,
    method: c.method,
    coexistence: c.coexistence,
    needsRegistration: c.needsRegistration,
    /** A token is stored, so the app can try to send. */
    canSend: c.status === 'connected' && c.hasToken && !c.needsRegistration,
    connectedAt: c.connectedAt,
    checkedAt: c.checkedAt,
    helpReplies: c.helpReplies,
  };
}

/** Meta's three Embedded Signup settings; the button works only when all are set. */
export function embeddedSignupConfig() {
  const appId = process.env.META_APP_ID?.trim() ?? '';
  const configId = process.env.META_ES_CONFIG_ID?.trim() ?? '';
  const available = !!(appId && configId && process.env.META_APP_SECRET && process.env.TOKEN_ENC_KEY);
  // The app id and configuration id are public values the Facebook SDK needs. The secret never leaves the server.
  return { available, appId: available ? appId : '', configId: available ? configId : '', graphVersion: graphVersion() };
}

/** Which server settings are present, never their values. */
export function envStatus() {
  const set = (name: string) => !!process.env[name]?.trim();
  return {
    WHATSAPP_VERIFY_TOKEN: set('WHATSAPP_VERIFY_TOKEN'),
    WHATSAPP_APP_SECRET: set('WHATSAPP_APP_SECRET'),
    TOKEN_ENC_KEY: set('TOKEN_ENC_KEY'),
    META_APP_ID: set('META_APP_ID'),
    META_APP_SECRET: set('META_APP_SECRET'),
    META_ES_CONFIG_ID: set('META_ES_CONFIG_ID'),
    WHATSAPP_GRAPH_URL: set('WHATSAPP_GRAPH_URL'),
  };
}

const asHttp = (e: unknown) => {
  if (!(e instanceof GraphError)) return e;
  return e.isUnknownOutcome ? new BadGatewayException(e.message) : new BadRequestException(e.message);
};

/**
 * Connecting, checking and disconnecting numbers. A number is saved only after
 * Meta itself, asked with the given token, shows that the token can read the
 * phone number AND that the number belongs to the given WhatsApp Business
 * Account. That is the proof of control: nothing typed in is trusted.
 */
@Injectable()
export class WhatsappConnections {
  constructor(
    @InjectModel(WhatsappConnection.name) readonly model: Model<WhatsappConnection>,
    private readonly graph: GraphClient,
  ) {}

  get(owner: Owner) {
    return this.model.findOne(ownerFilter(owner));
  }

  platform() {
    return this.model.findOne({ kind: 'platform' }).lean();
  }

  private requireEncryption() {
    if (!process.env.TOKEN_ENC_KEY) {
      throw new ServiceUnavailableException('The server cannot store access tokens yet: TOKEN_ENC_KEY is not set.');
    }
  }

  /** The decrypted token, for a call to Meta. Never returned by any route. */
  async token(connectionId: Types.ObjectId): Promise<string> {
    const doc = await this.model.findById(connectionId).select('+tokenEnc').lean();
    if (!doc?.tokenEnc) throw new ServiceUnavailableException('WhatsApp is not connected: messages are sent by hand from the prepared text');
    try {
      return decrypt(doc.tokenEnc);
    } catch {
      const text = 'The stored access token cannot be read (the server’s TOKEN_ENC_KEY changed). Connect again.';
      await this.model.updateOne({ _id: connectionId }, { $set: { status: 'error', lastError: text } });
      throw new ServiceUnavailableException(text);
    }
  }

  /** A connection the app can send through, or a clear reason why not. */
  async usable(owner: Owner) {
    const c = await this.get(owner).lean();
    if (!c || c.status === 'disconnected' || !c.hasToken) {
      throw new ServiceUnavailableException('WhatsApp is not connected: messages are sent by hand from the prepared text');
    }
    if (c.status === 'error') {
      throw new ServiceUnavailableException(`WhatsApp is not connected right now: ${c.lastError || 'check the connection'}`);
    }
    if (c.needsRegistration) {
      throw new ServiceUnavailableException('Finish connecting: register the number with its two-step PIN under WhatsApp → Connection.');
    }
    return c;
  }

  /** Records what a failed call means for the connection. An expired or revoked token turns it to "error". */
  async noteError(connectionId: Types.ObjectId, e: unknown) {
    if (!(e instanceof GraphError)) return;
    if (e.isAuth) await this.model.updateOne({ _id: connectionId, status: { $ne: 'disconnected' } }, { $set: { status: 'error', lastError: e.message } });
    else if (e.code === 131031 || e.code === 131042 || e.code === 133010) await this.model.updateOne({ _id: connectionId }, { $set: { lastError: e.message } });
  }

  /** Reads the number and its account with the token. Throws unless both agree. */
  private async verify(phoneNumberId: string, wabaId: string, accessToken: string) {
    let phone: PhoneInfo;
    let numbers: PhoneInfo[];
    try {
      phone = await this.graph.phone(phoneNumberId, accessToken);
    } catch (e) {
      throw this.explain('Meta did not let this token read the Phone Number ID.', e);
    }
    if (String(phone.id) !== phoneNumberId || !phone.display_phone_number) {
      throw new BadRequestException('That id is not a WhatsApp phone number. Copy the "Phone number ID" from Meta.');
    }
    try {
      numbers = await this.graph.wabaPhones(wabaId, accessToken);
    } catch (e) {
      throw this.explain('Meta did not let this token read the WhatsApp Business Account ID.', e);
    }
    if (!numbers.some((n) => String(n.id) === phoneNumberId)) {
      throw new BadRequestException('That phone number does not belong to that WhatsApp Business Account. Check both ids.');
    }
    return phone;
  }

  private explain(lead: string, e: unknown) {
    if (!(e instanceof GraphError)) return e;
    const text = `${lead} ${e.message}`;
    return e.isUnknownOutcome ? new BadGatewayException(text) : new BadRequestException(text);
  }

  /** Subscribes our app to the account's webhooks and says if the token belongs to a different Meta app. */
  private async subscribe(wabaId: string, accessToken: string) {
    try {
      await this.graph.subscribeApp(wabaId, accessToken);
    } catch (e) {
      throw this.explain('The ids are right, but Meta refused to send this account’s messages to the app.', e);
    }
    const ourApp = process.env.META_APP_ID?.trim();
    if (!ourApp) return '';
    try {
      const apps = await this.graph.subscribedAppIds(wabaId, accessToken);
      return apps.length && !apps.includes(ourApp)
        ? 'This token belongs to a different Meta app, so incoming messages will not reach LayerOne. Make the token with LayerOne’s Meta app.'
        : '';
    } catch {
      return ''; // the subscription itself was confirmed
    }
  }

  /** Verifies, subscribes and stores. */
  async connect(
    owner: Owner,
    input: { phoneNumberId: string; wabaId: string; accessToken: string },
    extra: { method: 'manual' | 'embedded'; coexistence?: boolean; needsRegistration?: boolean; userId: string | null },
  ) {
    this.requireEncryption();
    const { phoneNumberId, wabaId, accessToken } = input;
    if (!META_ID.test(phoneNumberId) || !META_ID.test(wabaId)) throw new BadRequestException('The ids from Meta are numbers only.');
    const phone = await this.verify(phoneNumberId, wabaId, accessToken);

    // Only someone who has just proved control of the number learns whether it is taken.
    const holder = await this.model.findOne({ phoneNumberId }).lean();
    const mine = holder && (owner.kind === 'platform' ? holder.kind === 'platform' : String(holder.tenantId) === String(owner.tenantId));
    if (holder && !mine) {
      if (holder.status !== 'disconnected') {
        throw new ConflictException('This number is already connected elsewhere in LayerOne. Disconnect it there first, or ask LayerOne support.');
      }
    }
    const warning = await this.subscribe(wabaId, accessToken);
    // a disconnected leftover of another owner gives the number up
    if (holder && !mine) await this.model.deleteOne({ _id: holder._id, status: 'disconnected' });

    const before = await this.get(owner).lean();
    const now = new Date();
    const set = {
      kind: owner.kind,
      tenantId: owner.kind === 'platform' ? null : owner.tenantId,
      phoneNumberId,
      wabaId,
      displayPhone: phone.display_phone_number ?? '',
      verifiedName: phone.verified_name ?? '',
      status: 'connected' as const,
      lastError: '',
      warning,
      tokenEnc: encrypt(accessToken),
      hasToken: true,
      method: extra.method,
      coexistence: !!extra.coexistence,
      needsRegistration: !!extra.needsRegistration,
      connectedBy: extra.userId ? new Types.ObjectId(extra.userId) : null,
      connectedAt: now,
      checkedAt: now,
      ...(before && before.wabaId === wabaId ? {} : { templates: [], templatesCheckedAt: null }),
      ...(before && before.phoneNumberId === phoneNumberId ? {} : { lastInboundAt: null }),
    };
    try {
      await this.model.updateOne(ownerFilter(owner), { $set: set }, { upsert: true });
    } catch (e) {
      if ((e as { code?: number }).code === 11000) {
        throw new ConflictException('This number is already connected elsewhere in LayerOne. Disconnect it there first, or ask LayerOne support.');
      }
      throw e;
    }
    return (await this.get(owner).lean())!;
  }

  /** Embedded Signup: code -> business token -> verify -> subscribe. Registration with the PIN is a separate step. */
  async connectEmbedded(
    owner: Owner,
    input: { code: string; wabaId: string; phoneNumberId?: string; coexistence?: boolean },
    userId: string | null,
  ) {
    if (!embeddedSignupConfig().available) {
      throw new ServiceUnavailableException('Embedded Signup is not set up on this server yet.');
    }
    if (!META_ID.test(input.wabaId)) throw new BadRequestException('Meta did not return a usable WhatsApp Business Account id.');
    let accessToken: string;
    try {
      accessToken = await this.graph.exchangeCode(process.env.META_APP_ID!.trim(), process.env.META_APP_SECRET!, input.code);
    } catch (e) {
      throw this.explain('Meta did not accept the sign-up code. It lasts 5 minutes and works once: start Connect WhatsApp again.', e);
    }
    let phoneNumberId = input.phoneNumberId ?? '';
    if (!phoneNumberId) {
      let numbers: PhoneInfo[];
      try {
        numbers = await this.graph.wabaPhones(input.wabaId, accessToken);
      } catch (e) {
        throw this.explain('The numbers of the account could not be read.', e);
      }
      if (numbers.length !== 1) throw new BadRequestException('Meta did not say which phone number was connected. Start Connect WhatsApp again.');
      phoneNumberId = String(numbers[0].id);
    }
    return this.connect(owner, { phoneNumberId, wabaId: input.wabaId, accessToken }, {
      method: 'embedded',
      coexistence: input.coexistence,
      // A WhatsApp Business app number is already registered (Meta: skip registration).
      needsRegistration: !input.coexistence,
      userId,
    });
  }

  private async existing(owner: Owner) {
    const c = await this.get(owner).lean();
    if (!c || c.status === 'disconnected' || !c.hasToken) throw new NotFoundException('No WhatsApp number is connected');
    return c;
  }

  /** POST /<PHONE_NUMBER_ID>/register. The PIN is passed through and not kept. */
  async register(owner: Owner, pin: string) {
    const c = await this.existing(owner);
    if (c.coexistence) throw new BadRequestException('A number that stays on the WhatsApp Business app is already registered.');
    const accessToken = await this.token(c._id);
    try {
      await this.graph.register(c.phoneNumberId, accessToken, pin);
    } catch (e) {
      await this.noteError(c._id, e);
      throw asHttp(e);
    }
    await this.model.updateOne({ _id: c._id }, { $set: { needsRegistration: false, status: 'connected', lastError: '' } });
    return (await this.get(owner).lean())!;
  }

  /** "Check connection": reads the number again and updates the status honestly. */
  async check(owner: Owner) {
    const c = await this.existing(owner);
    try {
      const accessToken = await this.token(c._id);
      const phone = await this.verify(c.phoneNumberId, c.wabaId, accessToken);
      await this.model.updateOne(
        { _id: c._id },
        { $set: { status: 'connected', lastError: '', checkedAt: new Date(), displayPhone: phone.display_phone_number ?? c.displayPhone, verifiedName: phone.verified_name ?? c.verifiedName } },
      );
    } catch (e) {
      const message = (e as Error).message;
      // No answer from Meta says nothing about the token: keep the status and show the message.
      const unreachable = e instanceof BadGatewayException;
      await this.model.updateOne({ _id: c._id }, { $set: { ...(unreachable ? {} : { status: 'error' }), lastError: message, checkedAt: new Date() } });
    }
    return (await this.get(owner).lean())!;
  }

  /** Forgets the token. Incoming messages for the number are ignored from now on. */
  async disconnect(owner: Owner) {
    const c = await this.get(owner).lean();
    if (!c || c.status === 'disconnected') throw new NotFoundException('No WhatsApp number is connected');
    await this.model.updateOne(
      { _id: c._id },
      { $set: { status: 'disconnected', tokenEnc: '', hasToken: false, lastError: '', warning: '', needsRegistration: false, templates: [], templatesCheckedAt: null } },
    );
    return (await this.get(owner).lean())!;
  }

  /* ---------- templates ---------- */

  templateView(c: Conn | null) {
    return TEMPLATES.map((def) => {
      const t = c?.templates.find((x) => x.name === def.name && x.language === TEMPLATE_LANGUAGE);
      return {
        kind: def.kind,
        name: def.name,
        title: def.title,
        body: def.body,
        language: TEMPLATE_LANGUAGE,
        /** '' not looked up yet; MISSING not on the account; otherwise Meta's status. */
        status: t?.status ?? (c?.templatesCheckedAt ? 'MISSING' : ''),
        category: t?.category ?? '',
        reason: t?.reason ?? '',
      };
    });
  }

  /** Reads the approval status of our templates from Meta. */
  async refreshTemplates(owner: Owner) {
    const c = await this.existing(owner);
    const accessToken = await this.token(c._id);
    let list;
    try {
      list = await this.graph.templates(c.wabaId, accessToken);
    } catch (e) {
      await this.noteError(c._id, e);
      throw asHttp(e);
    }
    const templates: ConnectionTemplate[] = [];
    for (const def of TEMPLATES) {
      const found = list.find((t) => t.name === def.name && t.language === TEMPLATE_LANGUAGE);
      if (!found) continue;
      const old = c.templates.find((t) => t.name === def.name);
      const status = String(found.status ?? '').toUpperCase();
      templates.push({
        name: def.name,
        language: TEMPLATE_LANGUAGE,
        metaId: String(found.id ?? ''),
        status,
        category: String(found.category ?? ''),
        reason: status === 'REJECTED' ? (old?.reason ?? '') : '',
      });
    }
    await this.model.updateOne({ _id: c._id }, { $set: { templates, templatesCheckedAt: new Date() } });
    return (await this.get(owner).lean())!;
  }

  /** Creates the templates the account does not have yet. Meta then reviews each one. */
  async createTemplates(owner: Owner) {
    let c = await this.refreshTemplates(owner);
    const accessToken = await this.token(c._id);
    const failed: { name: string; message: string }[] = [];
    let created = 0;
    for (const def of TEMPLATES) {
      if (c.templates.some((t) => t.name === def.name)) continue;
      try {
        const res = await this.graph.createTemplate(c.wabaId, accessToken, templateRequest(def));
        created += 1;
        await this.model.updateOne(
          { _id: c._id, 'templates.name': { $ne: def.name } },
          {
            $push: {
              templates: { name: def.name, language: TEMPLATE_LANGUAGE, metaId: String(res.id ?? ''), status: String(res.status ?? 'PENDING').toUpperCase(), category: String(res.category ?? 'UTILITY'), reason: '' },
            },
          },
        );
      } catch (e) {
        await this.noteError(c._id, e);
        failed.push({ name: def.name, message: (e as Error).message });
        if (e instanceof GraphError && e.isAuth) break;
      }
    }
    c = (await this.get(owner).lean())!;
    return { created, failed, connection: c };
  }

  /** The message_template_status_update webhook, routed by the account id. */
  async templateStatus(wabaId: string, value: { event?: string; message_template_name?: string; message_template_language?: string; reason?: string | null }) {
    const event = String(value.event ?? '').toUpperCase();
    // FLAGGED, LOCKED and UNARCHIVED do not change whether it can be sent; a refresh reads the real status.
    const status = event === 'REINSTATED' ? 'APPROVED' : ['APPROVED', 'PENDING', 'REJECTED', 'PAUSED', 'DISABLED', 'IN_APPEAL', 'PENDING_DELETION', 'DELETED', 'ARCHIVED', 'LIMIT_EXCEEDED'].includes(event) ? event : '';
    if (!status || !wabaId || !value.message_template_name) return 0;
    const reason = value.reason && value.reason !== 'NONE' ? String(value.reason).slice(0, 200) : '';
    const res = await this.model.updateMany(
      { wabaId, templates: { $elemMatch: { name: value.message_template_name, language: value.message_template_language ?? TEMPLATE_LANGUAGE } } },
      { $set: { 'templates.$.status': status, 'templates.$.reason': reason } },
    );
    return res.matchedCount;
  }

  /** Test and migration helper: see WhatsappWebhookService.registerConnectionInternal. */
  upsertWithoutToken(input: { tenantId: Types.ObjectId; phoneNumberId: string; wabaId: string; displayPhone: string }): Promise<WhatsappConnectionDocument | null> {
    return this.model.findOneAndUpdate(
      { phoneNumberId: input.phoneNumberId },
      { $set: { kind: 'tenant', tenantId: input.tenantId, wabaId: input.wabaId, displayPhone: input.displayPhone, status: 'connected' } },
      { upsert: true, returnDocument: 'after' },
    ) as never;
  }
}
