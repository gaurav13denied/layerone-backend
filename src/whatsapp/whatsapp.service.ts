import { createHash } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types, isValidObjectId } from 'mongoose';
import type { AuthUser } from '../common/auth.guard.js';
import { Role } from '../common/constants.js';
import type { Client, Item } from '../crm/crm.schemas.js';
import {
  type Lean,
  type Oid,
  OrdersCore,
  addDays,
  dayOf,
  displayRef,
  escapeRegex,
  itemLabel,
  parseYmd,
  shortDate,
  today,
  weekStart,
  ymd,
} from '../orders/orders.core.js';
import { OrdersController } from '../orders/orders.js';
import { ACTIVE_STATUSES, type Order } from '../orders/orders.schemas.js';
import { SettingsService } from '../settings/settings.js';
import {
  type CatalogItem,
  type MatchResult,
  aliasToLearn,
  matchItem,
  mergeLines,
  normalise,
} from './whatsapp.matcher.js';
import { WhatsappConnections } from './whatsapp.connections.js';
import { optInContact } from './whatsapp.contacts.js';
import { DEFAULT_TAG, type ParsedLine, parseListBody, parseMessage } from './whatsapp.parser.js';
import {
  type DraftLine,
  type LineAction,
  OrderDraft,
  type OrderDraftDocument,
  REJECT_REASONS,
  type RejectReason,
  WhatsappConnection,
  WhatsappMessage,
  type WhatsappMessageDocument,
} from './whatsapp.schemas.js';
import { WhatsappSender } from './whatsapp.sender.js';
import { templateValue } from './whatsapp.templates.js';

/** The same list for the same client inside this window is "already a draft". */
export const SAME_MESSAGE_HOURS = 48;
const APPROVE_LOCK_MS = 2 * 60_000;

const REASON_TEXT: Record<string, string> = {
  unknown_item: 'Not in the catalog',
  ambiguous_item: 'More than one catalog item fits',
  typo: 'Spelled differently from the catalog: check it is the right item',
  variant_missing: 'Pick a variant',
  variant_unknown: 'The colour written is not one of this item\'s variants',
  no_quantity: 'No quantity could be read',
  bad_quantity: 'The quantity is not a usable number',
  no_name: 'No item name on this line',
  ambiguous_quantity: 'More than one number on this line: check the quantity',
  unit_unknown_size: 'Counted in sets or boxes: enter how many pieces that is',
  dozen: 'Read as dozens (12 pieces each): check',
};

export interface IntakeInput {
  tenantId: Oid;
  text: string;
  via: 'paste' | 'webhook';
  /** The person pasting; null for the webhook. */
  actor: AuthUser | null;
  /** Picked by the person (paste) or the chat's contact (webhook). */
  clientId?: Oid | null;
  clientSource?: 'picked' | 'chat';
  contactId?: Oid | null;
  /** WhatsApp id of the message this one replied to (route A). */
  quotedId?: string;
  receivedAt: Date;
  /** Webhook: without a known client no draft is made; the message waits in the Unmatched inbox. */
  requireClient?: boolean;
}

interface LineInput {
  id?: string;
  itemId?: string | null;
  variant?: string;
  qty?: number;
  packOf?: number;
  note?: string;
  action?: LineAction;
  newItemName?: string;
  newItemVariants?: string[];
}
export interface DraftEdit {
  clientId?: string;
  ref?: string;
  type?: string;
  dueDate?: string;
  lines?: LineInput[];
  removeLineIds?: string[];
}

type NewLine = Omit<DraftLine, '_id'>;
/** Everything read from one message, before anything is saved. */
export interface Reading {
  command: 'order' | 'add';
  route: 'reply' | 'own_list' | 'forward';
  client: Lean<Client> | null;
  clientSource: string;
  clientNameRaw: string;
  ref: string;
  refSource: 'message' | 'default';
  type: string;
  typeSource: 'message' | 'default';
  orderDate: Date;
  dueDate: Date;
  dueSource: 'message' | 'default';
  notes: string[];
  lines: NewLine[];
  targetOrder: Lean<Order> | null;
  quotedBody: string;
  dedupeKey: string;
}
export type ReadResult =
  | { outcome: 'no_tag' | 'nothing_to_read' | 'no_client' | 'no_open_order'; message: string }
  | { outcome: 'status'; message: string; share: unknown }
  | { outcome: 'read'; reading: Reading };

const oid = (id: string | Oid) => new Types.ObjectId(String(id));
const cleanList = (list: string[]) => [...new Set(list.map((s) => s.trim()).filter(Boolean))];

/**
 * The WhatsApp order-intake pipeline. A pasted message and a webhook message
 * both end up in `intake()`: read the tag, read the list, match items, check
 * duplicates, save a draft. Nothing here sends a WhatsApp message by itself.
 */
@Injectable()
export class WhatsappService {
  private readonly log = new Logger('WhatsApp');
  /**
   * The Orders module's own routes, called as plain methods so an approved
   * draft goes through exactly the order creation, line validation and
   * duplicate check a typed-in order does. (Orders exports OrdersCore but
   * keeps create / check on its controller, which needs only the core.)
   */
  private readonly ordersApi: OrdersController;

  constructor(
    readonly core: OrdersCore,
    private readonly settings: SettingsService,
    @InjectModel(WhatsappMessage.name) readonly messages: Model<WhatsappMessage>,
    @InjectModel(OrderDraft.name) readonly drafts: Model<OrderDraft>,
    @InjectModel(WhatsappConnection.name) readonly connections: Model<WhatsappConnection>,
    private readonly numbers: WhatsappConnections,
    private readonly sender: WhatsappSender,
  ) {
    this.ordersApi = new OrdersController(core);
  }

  /* ---------- access ---------- */

  /** Spec "Who can do what": WhatsApp drafts are for the owner and managers only. */
  async gate(me: AuthUser) {
    await this.core.gate(me, 'whatsapp', [Role.TenantAdmin, Role.Manager]);
  }

  async moduleOn(tenantId: Oid) {
    return !!(await this.core.tenants.exists({ _id: tenantId, modules: 'whatsapp', status: 'active' }));
  }

  /** Stands in for a person where the Orders routes only need to know the farm (read-only checks). */
  private system(tenantId: Oid): AuthUser {
    return { id: '', tenantId, role: Role.TenantAdmin, name: 'WhatsApp intake', email: '' };
  }

  async tag(tenantId: Oid) {
    const s = await this.settings.businessFor(tenantId);
    return { tag: (s.whatsappTag || DEFAULT_TAG).trim() || DEFAULT_TAG, dueDateDefaultDays: s.dueDateDefaultDays ?? 7 };
  }

  /* ---------- catalog ---------- */

  private async catalog(tenantId: Oid): Promise<{ list: CatalogItem[]; byId: Map<string, Lean<Item>> }> {
    const items = await this.core.items.find({ tenantId, active: true }).lean();
    return {
      list: items.map((i) => ({
        id: String(i._id),
        name: i.name,
        variants: i.variants,
        aliases: i.aliases,
        clientId: i.clientId ? String(i.clientId) : null,
      })),
      byId: new Map(items.map((i) => [String(i._id), i])),
    };
  }

  private toLine(p: ParsedLine, m: MatchResult): NewLine {
    // A line is sure only when both the reading and the match are.
    const reason = p.problem ?? m.reason ?? (p.sure ? '' : 'dozen');
    return {
      raw: p.raw,
      raws: [p.raw],
      name: p.name,
      itemId: m.itemId ? oid(m.itemId) : null,
      variant: m.variant,
      qty: p.qty ?? 0,
      packOf: p.packOf,
      note: p.wording,
      sure: p.sure && m.sure,
      reason: p.sure && m.sure ? '' : reason,
      matchedBy: m.matchedBy ?? '',
      suggestions: m.suggestions,
      action: 'include',
      newItemName: '',
      newItemVariants: [],
    };
  }

  private matchLines(parsed: ParsedLine[], catalog: CatalogItem[], clientId: string | null): NewLine[] {
    const lines = parsed.map((p) =>
      this.toLine(p, p.name ? matchItem(p.name, catalog, clientId) : { itemId: null, itemName: '', variant: '', sure: false, matchedBy: null, reason: null, suggestions: [] }),
    );
    // mergeLines works on string ids
    const merged = mergeLines(
      lines.map((l) => ({
        ...l,
        itemId: l.itemId ? String(l.itemId) : null,
        qty: l.qty || null,
        keepApart: l.reason === 'variant_missing' || l.reason === 'variant_unknown',
      })),
    );
    return merged.map(({ keepApart: _keepApart, ...l }) => ({ ...l, itemId: l.itemId ? oid(l.itemId) : null, qty: l.qty ?? 0 }));
  }

  /* ---------- reading a message ---------- */

  private async findClientByName(tenantId: Oid, name: string): Promise<Lean<Client> | null> {
    const wanted = normalise(name);
    if (!wanted) return null;
    const clients = await this.core.clients.find({ tenantId, active: true }).lean();
    const hits = clients.filter((c) => normalise(c.name) === wanted || (c.legalName && normalise(c.legalName) === wanted));
    return hits.length === 1 ? hits[0] : null;
  }

  /** The client's open order named by `ref`, or their latest open one. */
  private async openOrder(tenantId: Oid, clientId: Oid, ref: string): Promise<Lean<Order> | null> {
    const open = await this.core.orders
      .find({ tenantId, clientId, status: { $in: ACTIVE_STATUSES } })
      .sort({ createdAt: -1 })
      .lean();
    if (!ref) return open[0] ?? null;
    const r = ref.trim().toLowerCase();
    return open.find((o) => [o.ref, o.poNumber, `#${o.number}`, String(o.number)].some((v) => v && v.toLowerCase() === r)) ?? null;
  }

  private dedupeKey(tenantId: Oid, client: string, text: string, quotedId: string) {
    const body = text.replace(/\r/g, '').split('\n').map((l) => l.trim().replace(/\s+/g, ' ').toLowerCase()).filter(Boolean).join('\n');
    return createHash('sha256').update(`${tenantId}|${client}|${quotedId}|${body}`).digest('hex');
  }

  /** Steps 1 to 3 of the spec: receive, read the list, match items. Saves nothing. */
  async read(input: IntakeInput): Promise<ReadResult> {
    const { tenantId } = input;
    const { tag, dueDateDefaultDays } = await this.tag(tenantId);
    const orderDate = dayOf(input.receivedAt);
    const parsed = parseMessage(input.text, { tag, orderDate: ymd(orderDate) });
    if (!parsed.command) {
      return { outcome: 'no_tag', message: `Line one must start with ${tag}. Without the tag nothing happens, so normal chat never becomes an order.` };
    }

    const notes = [...parsed.headerProblems];
    let parsedLines = [...parsed.lines];

    // Who is it for? The person's pick or the chat contact, otherwise the name on the tag line (route C).
    let client: Lean<Client> | null = null;
    let clientSource = '';
    let clientNameRaw = '';
    if (input.clientId) {
      client = await this.core.clients.findOne({ _id: input.clientId, tenantId }).lean();
      if (!client) throw new NotFoundException('Client not found');
      clientSource = input.clientSource ?? 'picked';
    }
    let named: Lean<Client> | null = null;
    if (parsed.headerRest) {
      named = await this.findClientByName(tenantId, parsed.headerRest);
      if (named) {
        clientNameRaw = parsed.headerRest;
        if (!client) {
          client = named;
          clientSource = 'message';
        } else if (String(named._id) !== String(client._id)) {
          notes.push(`The message names ${named.name}, but this draft is for ${client.name}. Check the client.`);
        }
      } else if (parsed.headerAsLine) {
        // "#ORDER Ring stand - 30": the first item was written on the tag line
        parsedLines = [parsed.headerAsLine, ...parsedLines];
      } else {
        clientNameRaw = parsed.headerRest;
        if (!client) notes.push(`No client is called "${parsed.headerRest}". Pick the client.`);
        else notes.push(`"${parsed.headerRest}" on the tag line is not a client name; the draft is for ${client.name}.`);
      }
    }

    // Route A: the tag was a reply to the client's own list.
    let ref = parsed.ref;
    let type = parsed.type;
    let due = parsed.due;
    let quotedBody = '';
    let route: Reading['route'] = clientSource === 'message' ? 'forward' : 'own_list';
    if (input.quotedId) {
      const quoted = await this.messages.findOne({ tenantId, waMessageId: input.quotedId }).lean();
      if (quoted?.body) {
        quotedBody = quoted.body;
        if (!parsedLines.length) {
          const list = parseListBody(quoted.body, ymd(orderDate));
          parsedLines = list.lines;
          ref ??= list.ref;
          type ??= list.type;
          due ??= list.due;
          notes.push(...list.headerProblems);
          route = 'reply';
        }
      }
    }

    if (parsed.command === 'status') {
      if (!client) return { outcome: 'no_client', message: '#STATUS needs a client: pick one, or write the client\'s name after the tag.' };
      const order = await this.openOrder(tenantId, client._id, ref?.value ?? '');
      if (!order) return { outcome: 'no_open_order', message: `${client.name} has no open order${ref ? ` with reference ${ref.value}` : ''}.` };
      const share = await this.ordersApi.share(this.system(tenantId), String(order._id));
      return { outcome: 'status', message: `Status of order ${displayRef(order)} for ${client.name}. Nothing was changed.`, share: { ...share, orderId: String(order._id), ref: displayRef(order) } };
    }

    if (!parsedLines.length) {
      return {
        outcome: 'nothing_to_read',
        message: `The tag is there, but there is no list under it. Put one item per line under ${tag}, for example "Ring stand - 30".`,
      };
    }

    let targetOrder: Lean<Order> | null = null;
    if (parsed.command === 'add') {
      if (!client) return { outcome: 'no_client', message: '#ADD needs a client: pick one, or write the client\'s name after the tag.' };
      targetOrder = await this.openOrder(tenantId, client._id, ref?.value ?? '');
      if (!targetOrder) {
        return {
          outcome: 'no_open_order',
          message: `${client.name} has no open order${ref ? ` with reference ${ref.value}` : ''} to add to. Use ${tag} to start a new order.`,
        };
      }
    }

    const { list } = await this.catalog(tenantId);
    const lines = this.matchLines(parsedLines, list, client ? String(client._id) : null);

    const dueDate = due ? parseYmd(due.value) : addDays(orderDate, dueDateDefaultDays);
    if (dueDate.getTime() < orderDate.getTime()) notes.push(`The due date ${shortDate(dueDate)} is before the order date. Change it before approving.`);

    return {
      outcome: 'read',
      reading: {
        command: parsed.command,
        route,
        client,
        clientSource,
        clientNameRaw,
        ref: targetOrder ? displayRef(targetOrder) : (ref?.value ?? ''),
        refSource: ref ? 'message' : 'default',
        type: targetOrder ? targetOrder.type : (type?.value ?? client?.defaultOrderType ?? 'small'),
        typeSource: type && !targetOrder ? 'message' : 'default',
        orderDate,
        dueDate: targetOrder ? targetOrder.dueDate : dueDate,
        dueSource: due && !targetOrder ? 'message' : 'default',
        notes,
        lines,
        targetOrder,
        quotedBody,
        dedupeKey: this.dedupeKey(tenantId, client ? String(client._id) : normalise(clientNameRaw), input.text, input.quotedId ?? ''),
      },
    };
  }

  /** A draft made from the same list for the same client in the last 48 hours, unless it was rejected. */
  private async sameMessageDraft(tenantId: Oid, dedupeKey: string, now: Date) {
    const since = new Date(now.getTime() - SAME_MESSAGE_HOURS * 3_600_000);
    const earlier = await this.messages.find({ tenantId, dedupeKey, receivedAt: { $gte: since } }).select('_id').lean();
    if (!earlier.length) return null;
    return this.drafts
      .findOne({ tenantId, messageId: { $in: earlier.map((m) => m._id) }, status: { $ne: 'rejected' } })
      .sort({ createdAt: -1 })
      .lean();
  }

  private alreadyText(draft: Lean<OrderDraft>) {
    return draft.status === 'approved'
      ? 'This message was already approved as an order. Nothing new was created.'
      : 'This message is already a draft. Nothing new was created.';
  }

  /** Live preview for the paste box: what would be read, with nothing saved. */
  async preview(input: IntakeInput) {
    const result = await this.read(input);
    if (result.outcome !== 'read') return result;
    const r = result.reading;
    const same = await this.sameMessageDraft(input.tenantId, r.dedupeKey, new Date());
    const names = await this.core.names(input.tenantId);
    return {
      outcome: 'preview' as const,
      already: same ? { draftId: String(same._id), status: same.status, message: this.alreadyText(same) } : null,
      command: r.command,
      client: r.client ? { id: String(r.client._id), name: r.client.name } : null,
      clientSource: r.clientSource,
      clientNameRaw: r.clientNameRaw,
      targetOrder: r.targetOrder ? { id: String(r.targetOrder._id), ref: displayRef(r.targetOrder) } : null,
      ref: r.ref,
      refSource: r.refSource,
      type: r.type,
      typeSource: r.typeSource,
      orderDate: ymd(r.orderDate),
      dueDate: ymd(r.dueDate),
      dueSource: r.dueSource,
      notes: r.notes,
      lines: r.lines.map((l) => ({
        raw: l.raw,
        name: l.name,
        itemId: l.itemId ? String(l.itemId) : null,
        item: l.itemId ? (names.item.get(String(l.itemId)) ?? '') : '',
        variant: l.variant,
        qty: l.qty,
        packOf: l.packOf,
        pieces: l.qty * l.packOf,
        note: l.note,
        sure: l.sure,
        reason: l.reason,
        reasonText: REASON_TEXT[l.reason] ?? '',
      })),
    };
  }

  /**
   * Steps 4 and 5: check for duplicates and save the draft with a link to the
   * message. `stored` is the message row when the webhook already saved it.
   */
  async intake(input: IntakeInput, stored?: WhatsappMessageDocument) {
    const result = await this.read(input);
    if (result.outcome !== 'read') return result;
    const r = result.reading;
    const { tenantId } = input;
    if (input.requireClient && !r.client) {
      const { tag } = await this.tag(tenantId);
      return {
        outcome: 'unknown_client' as const,
        message: r.clientNameRaw
          ? `No client is called "${r.clientNameRaw}". Write the client's name after ${tag} on line one, as it is in LayerOne.`
          : `It is not known which client this is for. Write the client's name after ${tag} on line one.`,
      };
    }

    const same = await this.sameMessageDraft(tenantId, r.dedupeKey, input.receivedAt);
    if (same) {
      return { outcome: 'already' as const, message: this.alreadyText(same), draftId: String(same._id), status: same.status, orderId: same.orderId ? String(same.orderId) : null };
    }

    const message =
      stored ??
      (await this.messages.create({
        tenantId,
        clientId: r.client?._id ?? null,
        contactId: input.contactId ?? null,
        direction: 'in',
        chatType: r.route === 'forward' ? 'forward' : 'direct',
        via: input.via,
        body: input.text,
        status: 'received',
        sentBy: input.actor ? oid(input.actor.id) : null,
        receivedAt: input.receivedAt,
      }));
    message.dedupeKey = r.dedupeKey;
    if (!message.clientId && r.client) message.clientId = r.client._id;

    const draft = await this.drafts.create({
      tenantId,
      messageId: message._id,
      route: r.route,
      command: r.command,
      targetOrderId: r.targetOrder?._id ?? null,
      clientId: r.client?._id ?? null,
      clientSource: r.clientSource,
      clientNameRaw: r.clientNameRaw,
      ref: r.ref,
      refSource: r.refSource,
      type: r.type,
      typeSource: r.typeSource,
      orderDate: r.orderDate,
      dueDate: r.dueDate,
      dueSource: r.dueSource,
      notes: r.notes,
      lines: r.lines,
      createdBy: input.actor ? oid(input.actor.id) : null,
    });
    message.linkedType = 'draft';
    message.linkedId = draft._id;
    await message.save();
    await this.refreshDuplicates(draft);
    return { outcome: 'draft' as const, message: 'Draft created. Review it, then approve or reject.', draftId: String(draft._id) };
  }

  /* ---------- duplicates ---------- */

  /** Lines complete enough to become order lines. */
  private orderable(draft: { lines: DraftLine[] }, items: Map<string, Lean<Item>>) {
    return draft.lines.filter((l) => {
      if (l.action !== 'include' || !l.itemId || l.qty < 1) return false;
      const item = items.get(String(l.itemId));
      return !!item && (item.variants.length ? item.variants.includes(l.variant) : !l.variant);
    });
  }

  /**
   * Spec step 4: pieces already on an open order for the same client. Uses the
   * Orders module's own duplicate check so both screens warn about the same things.
   */
  async refreshDuplicates(draft: OrderDraftDocument): Promise<boolean> {
    let warnings: Record<string, unknown>[] = [];
    /** False when the check could not be run, which is not the same as "no duplicates". */
    let checked = false;
    if (draft.status === 'pending' && draft.clientId) {
      checked = true;
      const { byId } = await this.catalog(draft.tenantId);
      const lines = this.orderable(draft, byId);
      if (lines.length) {
        try {
          const res = await this.ordersApi.check(this.system(draft.tenantId), {
            clientId: String(draft.clientId),
            lines: lines.map((l) => ({ itemId: String(l.itemId), variant: l.variant, qty: l.qty, packOf: l.packOf })),
          });
          warnings = res.warnings.filter((w) => w.orderId !== String(draft.targetOrderId ?? ''));
        } catch (e) {
          checked = false;
          // Orders switched off for the farm, or an item changed under the draft: no check, no block.
          this.log.debug(`Duplicate check skipped for draft ${draft._id}: ${(e as Error).message}`);
        }
      }
    }
    draft.duplicates = warnings;
    await draft.save();
    return checked;
  }

  /* ---------- views ---------- */

  private needsDecision(l: DraftLine, items: Map<string, Lean<Item>>): string {
    if (l.action === 'leave_out') return '';
    if (l.qty < 1) return REASON_TEXT.no_quantity;
    if (l.action === 'new_item') {
      if (l.newItemName.trim().length < 2) return 'Give the new item a name';
      if (l.newItemVariants.length && !l.newItemVariants.includes(l.variant)) return 'Pick a variant';
      return '';
    }
    if (!l.itemId) return REASON_TEXT[l.reason] ?? REASON_TEXT.unknown_item;
    const item = items.get(String(l.itemId));
    if (!item) return 'This item is no longer in the catalog';
    if (item.variants.length ? !item.variants.includes(l.variant) : !!l.variant) return REASON_TEXT.variant_missing;
    if (!l.sure) return REASON_TEXT[l.reason] ?? 'Check this line';
    return '';
  }

  private blockers(draft: Lean<OrderDraft> | OrderDraft, items: Map<string, Lean<Item>>): string[] {
    const out: string[] = [];
    if (!draft.clientId) out.push('Pick the client');
    const open = draft.lines.filter((l) => this.needsDecision(l, items)).length;
    if (open) out.push(`${open} line${open === 1 ? ' needs' : 's need'} a decision`);
    if (!draft.lines.some((l) => l.action !== 'leave_out')) out.push('Every line is left out: reject the draft instead');
    if (draft.command === 'order' && draft.dueDate.getTime() < draft.orderDate.getTime()) out.push('The due date is before the order date');
    return out;
  }

  private messageView(m: Lean<WhatsappMessage> | null | undefined) {
    if (!m) return null;
    return {
      id: String(m._id),
      direction: m.direction,
      chatType: m.chatType,
      via: m.via,
      body: m.body,
      status: m.status,
      receivedAt: m.receivedAt,
      sentAt: m.sentAt,
    };
  }

  async rows(tenantId: Oid, drafts: Lean<OrderDraft>[]) {
    const [names, { byId }, messages, orders, people] = await Promise.all([
      this.core.names(tenantId),
      this.catalog(tenantId),
      this.messages.find({ tenantId, _id: { $in: drafts.map((d) => d.messageId) } }).select('body via receivedAt').lean(),
      this.core.orders.find({ tenantId, _id: { $in: drafts.flatMap((d) => [d.orderId, d.targetOrderId]).filter(Boolean) } }).select('ref number').lean(),
      this.core.users.find({ tenantId, _id: { $in: drafts.flatMap((d) => [d.approvedBy, d.rejectedBy, d.createdBy]).filter(Boolean) } }).select('name').lean(),
    ]);
    const msg = new Map(messages.map((m) => [String(m._id), m]));
    const order = new Map(orders.map((o) => [String(o._id), o]));
    const person = new Map(people.map((u) => [String(u._id), u.name]));
    return drafts.map((d) => {
      const m = msg.get(String(d.messageId));
      const o = d.orderId ? order.get(String(d.orderId)) : null;
      const target = d.targetOrderId ? order.get(String(d.targetOrderId)) : null;
      const counted = d.lines.filter((l) => l.action !== 'leave_out');
      return {
        id: String(d._id),
        status: d.status,
        command: d.command,
        route: d.route,
        via: m?.via ?? 'paste',
        clientId: d.clientId ? String(d.clientId) : null,
        client: d.clientId ? (names.client.get(String(d.clientId)) ?? '') : '',
        clientNameRaw: d.clientNameRaw,
        ref: d.ref,
        type: d.type,
        orderDate: ymd(d.orderDate),
        dueDate: ymd(d.dueDate),
        lineCount: d.lines.length,
        pieces: counted.reduce((sum, l) => sum + l.qty * l.packOf, 0),
        needDecision: d.status === 'pending' ? d.lines.filter((l) => this.needsDecision(l, byId)).length : 0,
        unknownItems: d.lines.filter((l) => l.action === 'include' && !l.itemId).length,
        duplicates: d.duplicates.length,
        /** First lines of the message, for the list. */
        excerpt: (m?.body ?? '').split('\n').slice(0, 3).join(' · ').slice(0, 140),
        receivedAt: m?.receivedAt ?? d.createdAt,
        createdBy: d.createdBy ? (person.get(String(d.createdBy)) ?? '') : '',
        order: o ? { id: String(o._id), ref: displayRef(o) } : null,
        targetOrder: target ? { id: String(target._id), ref: displayRef(target) } : null,
        approvedAt: d.approvedAt,
        autoApproved: !!d.autoApproved,
        approvedBy: d.approvedBy ? (person.get(String(d.approvedBy)) ?? '') : '',
        rejectReason: d.rejectReason,
        rejectNote: d.rejectNote,
        rejectedAt: d.rejectedAt,
        rejectedBy: d.rejectedBy ? (person.get(String(d.rejectedBy)) ?? '') : '',
      };
    });
  }

  async detail(tenantId: Oid, draft: Lean<OrderDraft>) {
    const [[row], { byId }, message, confirmation] = await Promise.all([
      this.rows(tenantId, [draft]),
      this.catalog(tenantId),
      this.messages.findOne({ tenantId, _id: draft.messageId }).lean(),
      draft.confirmationMessageId ? this.messages.findOne({ tenantId, _id: draft.confirmationMessageId }).lean() : null,
    ]);
    // Items may have been archived since: label them anyway.
    const names = await this.core.names(tenantId);
    const quoted = message?.quotedId ? await this.messages.findOne({ tenantId, waMessageId: message.quotedId }).select('body').lean() : null;
    return {
      ...row,
      clientSource: draft.clientSource,
      refSource: draft.refSource,
      typeSource: draft.typeSource,
      dueSource: draft.dueSource,
      notes: draft.notes,
      message: this.messageView(message),
      /** Route A: the client's own message that the tag replied to. */
      quotedBody: quoted?.body ?? '',
      lines: draft.lines.map((l) => {
        const item = l.itemId ? byId.get(String(l.itemId)) : null;
        const open = draft.status === 'pending' ? this.needsDecision(l, byId) : '';
        return {
          id: String(l._id),
          raw: l.raw,
          raws: l.raws,
          name: l.name,
          itemId: l.itemId ? String(l.itemId) : null,
          item: l.itemId ? (item?.name ?? names.item.get(String(l.itemId)) ?? 'Item') : '',
          variants: item?.variants ?? [],
          variant: l.variant,
          qty: l.qty,
          packOf: l.packOf,
          pieces: l.qty * l.packOf,
          note: l.note,
          sure: l.sure,
          reason: l.reason,
          matchedBy: l.matchedBy,
          /** Empty when the line is ready; otherwise what a person must decide. */
          needs: open,
          suggestions: l.suggestions,
          action: l.action,
          newItemName: l.newItemName,
          newItemVariants: l.newItemVariants,
        };
      }),
      duplicateWarnings: draft.duplicates,
      blockers: draft.status === 'pending' ? this.blockers(draft, byId) : [],
      leftOut: draft.leftOut,
      confirmation: confirmation ? await this.confirmationView(tenantId, confirmation) : null,
    };
  }

  async findDraft(tenantId: Oid, id: string) {
    const draft = isValidObjectId(id) ? await this.drafts.findOne({ _id: id, tenantId }) : null;
    if (!draft) throw new NotFoundException('Draft not found');
    return draft;
  }

  async overview(tenantId: Oid) {
    const monday = weekStart(today());
    const [{ tag, dueDateDefaultDays }, pending, approved, rejected, { byId }, connection, unmatched] = await Promise.all([
      this.tag(tenantId),
      this.drafts.find({ tenantId, status: 'pending' }).select('lines').lean(),
      // a day of slack for the farm's time zone, then counted by the farm's calendar day
      this.drafts.find({ tenantId, status: 'approved', approvedAt: { $gte: addDays(monday, -1) } }).select('approvedAt').lean(),
      this.drafts.countDocuments({ tenantId, status: 'rejected' }),
      this.catalog(tenantId),
      this.numbers.get({ kind: 'tenant', tenantId: oid(tenantId) }).lean(),
      this.messages.countDocuments({ tenantId, inboxState: 'open' }),
    ]);
    const canSend = !!connection && connection.status === 'connected' && connection.hasToken && !connection.needsRegistration;
    return {
      today: ymd(today()),
      tag,
      dueDateDefaultDays,
      rejectReasons: REJECT_REASONS,
      kpis: {
        pending: pending.length,
        linesNeedingDecision: pending.reduce((sum, d) => sum + d.lines.filter((l) => this.needsDecision(l, byId)).length, 0),
        approvedThisWeek: approved.filter((d) => d.approvedAt && dayOf(d.approvedAt).getTime() >= monday.getTime()).length,
        rejected,
      },
      /** Tagged messages waiting in the Unmatched inbox. */
      unmatched,
      connection: {
        /** api: the farm's own number can send through the Cloud API. paste: messages are pasted and sent by hand. */
        mode: canSend ? ('api' as const) : ('paste' as const),
        connected: canSend,
        /** The farm's own number whose incoming messages reach the webhook. */
        receivingNumber: connection && connection.status !== 'disconnected' ? connection.displayPhone : null,
        /** Whether the server has the two values the webhook needs. Says nothing about Meta approval. */
        webhookConfigured: !!(process.env.WHATSAPP_VERIFY_TOKEN && process.env.WHATSAPP_APP_SECRET),
      },
    };
  }

  /* ---------- edit ---------- */

  async edit(me: AuthUser, id: string, dto: DraftEdit) {
    const tenantId = me.tenantId!;
    const draft = await this.findDraft(tenantId, id);
    if (draft.status !== 'pending') throw new BadRequestException(`This draft is already ${draft.status}`);
    const { list, byId } = await this.catalog(tenantId);

    if (dto.clientId !== undefined && dto.clientId !== String(draft.clientId ?? '')) {
      if (draft.command === 'add') throw new BadRequestException('An #ADD draft belongs to its order\'s client');
      const client = await this.core.find(this.core.clients, tenantId, dto.clientId, 'Client');
      if (!client.active) throw new BadRequestException(`${client.name} is archived. Restore the client first.`);
      draft.clientId = client._id;
      draft.clientSource = 'picked';
      if (draft.typeSource === 'default') draft.type = client.defaultOrderType;
      // Lines the app could not place, or that point at another client's own model, are matched again for this client.
      for (const l of draft.lines) {
        const item = l.itemId ? byId.get(String(l.itemId)) : null;
        const foreign = !!item?.clientId && String(item.clientId) !== String(client._id);
        if (l.action !== 'include' || !l.name || (l.itemId && !foreign)) continue;
        const m = matchItem(l.name, list, String(client._id));
        l.itemId = m.itemId ? oid(m.itemId) : null;
        l.variant = m.variant;
        l.matchedBy = m.matchedBy ?? '';
        l.suggestions = m.suggestions;
        l.sure = m.sure && l.qty >= 1;
        l.reason = l.sure ? '' : (m.reason ?? (l.qty < 1 ? 'no_quantity' : ''));
      }
    }
    if (dto.ref !== undefined && dto.ref.trim() !== draft.ref) {
      if (draft.command === 'add') throw new BadRequestException('An #ADD draft keeps its order\'s reference');
      draft.ref = dto.ref.trim();
      draft.refSource = 'edited';
    }
    if (dto.type !== undefined && dto.type !== draft.type) {
      draft.type = dto.type;
      draft.typeSource = 'edited';
    }
    if (dto.dueDate !== undefined && dto.dueDate !== ymd(draft.dueDate)) {
      const d = parseYmd(dto.dueDate);
      if (Number.isNaN(d.getTime()) || ymd(d) !== dto.dueDate) throw new BadRequestException('Due date must be a date like 2026-11-27');
      if (d.getTime() < draft.orderDate.getTime()) throw new BadRequestException('Due date cannot be before the order date');
      draft.dueDate = d;
      draft.dueSource = 'edited';
      draft.notes = draft.notes.filter((n) => !n.includes('is before the order date'));
    }

    for (const lineId of dto.removeLineIds ?? []) {
      const line = draft.lines.find((l) => String(l._id) === lineId);
      if (!line) throw new NotFoundException('Draft line not found');
      // What the client wrote stays on the draft: leave it out instead.
      if (line.raw) throw new BadRequestException('A line read from the message cannot be removed. Leave it out instead.');
      draft.lines = draft.lines.filter((l) => String(l._id) !== lineId);
    }

    for (const input of dto.lines ?? []) {
      let line: DraftLine | undefined;
      if (input.id) {
        line = draft.lines.find((l) => String(l._id) === input.id);
        if (!line) throw new NotFoundException('Draft line not found');
      } else {
        draft.lines.push({ raw: '', raws: [], name: '', itemId: null, variant: '', qty: 0, packOf: 1, note: '', sure: false, reason: '', matchedBy: '', suggestions: [], action: 'include', newItemName: '', newItemVariants: [] } as never);
        line = draft.lines[draft.lines.length - 1];
      }
      if (input.action !== undefined) line.action = input.action;
      if (input.qty !== undefined) line.qty = input.qty;
      if (input.packOf !== undefined) line.packOf = input.packOf;
      if (input.note !== undefined) line.note = input.note.trim();
      if (input.newItemName !== undefined) line.newItemName = input.newItemName.trim();
      if (input.newItemVariants !== undefined) line.newItemVariants = cleanList(input.newItemVariants);
      if (input.itemId !== undefined) {
        if (input.itemId === null || input.itemId === '') {
          line.itemId = null;
          line.variant = '';
        } else {
          const item = byId.get(input.itemId) ?? (await this.archivedItem(tenantId, input.itemId));
          if (item.clientId && String(item.clientId) !== String(draft.clientId ?? '')) {
            throw new BadRequestException(`${item.name} is made for another client`);
          }
          if (String(line.itemId ?? '') !== input.itemId) {
            line.matchedBy = 'person';
            // an item sold in one variant needs no choice
            line.variant = item.variants.length === 1 ? item.variants[0] : '';
          }
          line.itemId = item._id;
        }
      }
      if (input.variant !== undefined) line.variant = input.variant.trim();

      if (line.action === 'new_item') {
        line.itemId = null;
        if (!line.newItemName) line.newItemName = line.name.slice(0, 120);
        if (line.newItemVariants.length) {
          const v = line.newItemVariants.find((x) => x.toLowerCase() === line!.variant.toLowerCase());
          line.variant = v ?? '';
        } else {
          line.variant = '';
        }
      } else if (line.itemId) {
        const item = byId.get(String(line.itemId));
        if (item) {
          const v = item.variants.find((x) => x.toLowerCase() === line!.variant.toLowerCase());
          if (line.variant && !v) {
            throw new BadRequestException(
              item.variants.length ? `${item.name} has no variant "${line.variant}". Pick one of: ${item.variants.join(', ')}` : `${item.name} has no variants`,
            );
          }
          line.variant = v ?? '';
        }
      }
      // A person looked at this line: once it is complete it is decided.
      const item = line.itemId ? byId.get(String(line.itemId)) : null;
      const complete =
        line.action === 'include' && !!item && line.qty >= 1 && (item.variants.length ? item.variants.includes(line.variant) : !line.variant);
      if (complete) {
        line.sure = true;
        line.reason = '';
      } else if (line.action === 'include') {
        line.sure = false;
        if (!line.itemId) line.reason = line.name ? 'unknown_item' : '';
        else if (line.qty < 1) line.reason = 'no_quantity';
        else line.reason = 'variant_missing';
      }
    }

    await this.refreshDuplicates(draft);
    return this.detail(tenantId, draft.toObject());
  }

  private async archivedItem(tenantId: Oid, id: string): Promise<Lean<Item>> {
    const item = isValidObjectId(id) ? await this.core.items.findOne({ _id: id, tenantId }).lean() : null;
    if (!item) throw new NotFoundException('Item not found');
    if (!item.active) throw new BadRequestException(`${item.name} is archived. Restore it in the catalog first.`);
    return item;
  }

  /* ---------- approve ---------- */

  async approve(me: AuthUser, id: string, opts: { auto?: boolean } = {}) {
    const tenantId = me.tenantId!;
    const found = await this.findDraft(tenantId, id);
    if (found.status !== 'pending') throw new BadRequestException(`This draft is already ${found.status}`);
    // An approved draft becomes an order through the Orders module, so that module must be on.
    await this.core.gate(me, 'orders');
    let { byId } = await this.catalog(tenantId);
    const blockers = this.blockers(found, byId);
    if (blockers.length) throw new BadRequestException(`Not ready to approve: ${blockers.join('; ')}`);

    // One approval at a time.
    const now = new Date();
    const draft = await this.drafts.findOneAndUpdate(
      { _id: found._id, tenantId, status: 'pending', $or: [{ approvingAt: null }, { approvingAt: { $lt: new Date(now.getTime() - APPROVE_LOCK_MS) } }] },
      { $set: { approvingAt: now } },
      { returnDocument: 'after' },
    );
    if (!draft) throw new ConflictException('Someone else is approving this draft right now');

    try {
      const client = (await this.core.find(this.core.clients, tenantId, String(draft.clientId), 'Client')).toObject();

      // "Add new item": the catalog item is created, and the client's wording is remembered as its alias.
      for (const line of draft.lines.filter((l) => l.action === 'new_item')) {
        const name = line.newItemName.trim();
        const clash = await this.core.items.exists({ tenantId, name: new RegExp(`^${escapeRegex(name)}$`, 'i') });
        if (clash) throw new ConflictException(`An item called "${name}" already exists. Pick it from the catalog instead.`);
        const alias = line.name && normalise(line.name) !== normalise(name) ? aliasToLearn(line.name, { name, aliases: [], variants: line.newItemVariants }, line.variant) : '';
        const item = await this.core.items.create({
          tenantId,
          name,
          variants: line.newItemVariants,
          aliases: alias ? [alias] : [],
          clientId: null,
        });
        line.itemId = item._id;
        line.action = 'include';
        line.sure = true;
        line.reason = '';
        line.matchedBy = 'new_item';
      }
      // Saved now so a failure further down does not create the items twice on the next try.
      await draft.save();
      ({ byId } = await this.catalog(tenantId));

      const included = draft.lines.filter((l) => l.action === 'include');
      const newLines = included.map((l) => ({
        itemId: String(l.itemId),
        variant: l.variant || undefined,
        qty: l.qty,
        packOf: l.packOf,
        note: l.note || undefined,
      }));

      let orderId: string;
      let orderRef: string;
      if (draft.command === 'add') {
        const target = await this.core.orders.findOne({ _id: draft.targetOrderId, tenantId }).lean();
        if (!target) throw new NotFoundException('The order these lines were for no longer exists');
        const existing = await this.core.lines.find({ tenantId, orderId: target._id }).lean();
        const updated = await this.ordersApi.update(me, String(target._id), {
          lines: [
            ...existing.map((l) => ({ id: String(l._id), itemId: String(l.itemId), variant: l.variant || undefined, qty: l.qty, packOf: l.packOf, note: l.note })),
            ...newLines,
          ],
        });
        orderId = updated.id;
        orderRef = updated.ref;
      } else {
        const created = await this.ordersApi.create(me, {
          clientId: String(client._id),
          orderDate: ymd(draft.orderDate),
          dueDate: ymd(draft.dueDate),
          type: draft.type,
          ref: draft.ref || undefined,
          lines: newLines,
        });
        orderId = created.id;
        orderRef = created.ref;
        await this.core.orders.updateOne({ _id: orderId, tenantId }, { $set: { source: 'whatsapp', draftId: draft._id } });
      }

      // Learn the client's own wording for next time.
      for (const l of included) {
        const item = byId.get(String(l.itemId));
        if (!item || !l.name || l.matchedBy === 'new_item') continue;
        const alias = aliasToLearn(l.name, item, l.variant);
        if (!alias) continue;
        await this.core.items.updateOne({ _id: item._id, tenantId }, { $addToSet: { aliases: alias } }).catch(() => undefined);
        item.aliases = [...item.aliases, alias];
      }

      const names = await this.core.names(tenantId);
      const label = (l: DraftLine) => (l.itemId ? itemLabel(names.item.get(String(l.itemId)) ?? 'Item', l.variant) : l.name || l.raw);
      const withQty = (l: DraftLine) => {
        if (l.qty < 1) return label(l);
        return `${label(l)} – ${l.qty * l.packOf}${l.packOf > 1 && l.note ? ` (${l.note})` : ''}`;
      };
      // Tell the client about every item left out; chatter that was never an item is not listed.
      const leftOut = draft.lines.filter((l) => l.action === 'leave_out' && (l.qty >= 1 || l.itemId)).map(withQty);

      const order = (await this.core.orders.findOne({ _id: orderId, tenantId }).lean())!;
      const contact = await optInContact(this.core, tenantId, client);
      const farm = await this.core.farmName(tenantId);
      const text = [
        draft.command === 'add'
          ? `Hi ${contact.firstName || client.name}, we have added these to your order ${orderRef}:`
          : `Hi ${contact.firstName || client.name}, your order ${orderRef} is confirmed.`,
        ...included.map((l) => `• ${withQty(l)}`),
        `Due ${shortDate(order.dueDate)}.`,
        ...(leftOut.length ? [`Not included in this order: ${leftOut.join(', ')}. We will get back to you about ${leftOut.length === 1 ? 'it' : 'these'}.`] : []),
        `– ${farm}`,
      ].join('\n');

      const prepared = await this.messages.create({
        tenantId,
        clientId: client._id,
        contactId: contact.id,
        direction: 'out',
        chatType: 'direct',
        via: 'app',
        body: text,
        template: 'order_confirmed',
        // The same facts as the template's {{1}} to {{5}}, for sending outside the 24-hour window.
        templateParams: [
          templateValue(contact.firstName || client.name),
          templateValue(orderRef),
          templateValue(
            [
              `${draft.command === 'add' ? 'added: ' : ''}${included.map(withQty).join(', ')}`,
              ...(leftOut.length ? [`not included: ${leftOut.join(', ')}`] : []),
            ].join('; '),
            600,
          ),
          templateValue(shortDate(order.dueDate)),
          templateValue(farm),
        ],
        linkedType: 'order',
        linkedId: order._id,
        // Prepared only. It becomes marked_sent when a person says they sent it.
        status: 'prepared',
        receivedAt: new Date(),
      });

      draft.status = 'approved';
      // An automatic approval names nobody: no person looked at it.
      draft.approvedBy = opts.auto ? null : oid(me.id);
      draft.autoApproved = !!opts.auto;
      draft.approvedAt = new Date();
      draft.orderId = order._id;
      draft.leftOut = leftOut;
      draft.confirmationMessageId = prepared._id;
      draft.duplicates = [];
      draft.approvingAt = null;
      await draft.save();
      return this.detail(tenantId, draft.toObject());
    } catch (e) {
      await this.drafts.updateOne({ _id: found._id, tenantId }, { $set: { approvingAt: null } });
      throw e;
    }
  }

  /**
   * The farm's optional auto-approve. Only a brand-new order whose client is
   * known, with every line a sure exact match (the catalog name or a learned
   * alias), no note, no blocker, and a duplicate check that really ran and found
   * nothing. Anything else stays a draft. The caller has already checked that
   * the setting is on and that the sender may be trusted.
   * Returns the order's reference when it was approved.
   */
  async autoApprove(tenantId: Oid, draftId: string, actingUserId: string | null): Promise<string | null> {
    const draft = await this.findDraft(tenantId, draftId);
    if (draft.status !== 'pending' || draft.command !== 'order' || !draft.clientId || draft.notes.length) return null;
    const exact = (l: DraftLine) => l.action === 'include' && l.sure && !l.reason && l.qty >= 1 && (l.matchedBy === 'name' || l.matchedBy === 'alias');
    if (!draft.lines.length || !draft.lines.every(exact)) return null;
    const { byId } = await this.catalog(tenantId);
    if (this.blockers(draft, byId).length) return null;
    if (!(await this.core.clients.exists({ _id: draft.clientId, tenantId, active: true }))) return null;
    if (!(await this.refreshDuplicates(draft)) || draft.duplicates.length) return null;
    // The order is made in the name of the member who sent it, otherwise the farm's owner.
    const user = actingUserId
      ? await this.core.users.findOne({ _id: actingUserId, tenantId, active: true }).select('name email').lean()
      : await this.core.users.findOne({ tenantId, role: Role.TenantAdmin, active: true }).sort({ createdAt: 1 }).select('name email').lean();
    if (!user) return null;
    try {
      const done = await this.approve(
        { id: String(user._id), tenantId: oid(tenantId), role: Role.TenantAdmin, name: user.name, email: user.email },
        draftId,
        { auto: true },
      );
      return done.order?.ref ?? '';
    } catch (e) {
      this.log.warn(`Auto-approve left draft ${draftId} for a person: ${(e as Error).message}`);
      return null;
    }
  }

  /* ---------- reject ---------- */

  async reject(me: AuthUser, id: string, reason: RejectReason, note: string) {
    const draft = await this.findDraft(me.tenantId!, id);
    if (draft.status !== 'pending') throw new BadRequestException(`This draft is already ${draft.status}`);
    draft.status = 'rejected';
    draft.rejectReason = reason;
    draft.rejectNote = note.trim();
    draft.rejectedBy = oid(me.id);
    draft.rejectedAt = new Date();
    draft.duplicates = [];
    await draft.save();
    return this.detail(me.tenantId!, draft.toObject());
  }

  /* ---------- prepared messages: wa.me by hand, or the Cloud API ---------- */

  private async confirmationView(tenantId: Oid, m: Lean<WhatsappMessage>) {
    const client = m.clientId ? await this.core.clients.findOne({ _id: m.clientId, tenantId }).lean() : null;
    // Read again each time: an opt-in recorded after approval makes the link appear.
    const contact = client ? await optInContact(this.core, tenantId, client) : { id: null, name: '', firstName: '', phone: '', reason: 'The client no longer exists.' };
    const api =
      m.status === 'prepared' || m.status === 'failed'
        ? await this.sender.option(tenantId, contact.phone, m.template, !!m.templateParams?.length)
        : { available: false, mode: null, reason: '' };
    const [by] = m.sentBy ? await this.core.users.find({ tenantId, _id: m.sentBy }).select('name').lean() : [];
    return {
      messageId: String(m._id),
      text: m.body,
      status: m.status,
      sentAt: m.sentAt,
      sentBy: by?.name ?? '',
      contactName: contact.name,
      phone: contact.phone,
      whatsappOptIn: !!contact.phone,
      /** Opens WhatsApp with the text filled in. A person taps Send there. */
      waLink: contact.phone ? `https://wa.me/${contact.phone}?text=${encodeURIComponent(m.body)}` : null,
      /** Why there is no link, when there is none. */
      reason: contact.reason,
      /** Whether "Send via API" can be used now, and how (free text or template). */
      api,
      /** How it went out through the API; '' when it did not. */
      apiKind: m.apiKind ?? '',
      error: m.errorText ?? '',
      deliveredAt: m.deliveredAt ?? null,
      readAt: m.readAt ?? null,
    };
  }

  /** "Send via API": a person's tap. Returns the confirmation card as it now stands. */
  async sendViaApi(me: AuthUser, id: string) {
    await this.sender.sendPrepared(me.tenantId!, me.id, id);
    const m = await this.messages.findOne({ _id: id, tenantId: me.tenantId! }).lean();
    return this.confirmationView(me.tenantId!, m!);
  }

  /** The person's tap: "I sent it". The app never marks a message as sent by itself. */
  async markSent(me: AuthUser, id: string) {
    const tenantId = me.tenantId!;
    const m = isValidObjectId(id) ? await this.messages.findOne({ _id: id, tenantId }) : null;
    if (!m) throw new NotFoundException('Message not found');
    if (m.direction !== 'out') throw new BadRequestException('Only a prepared outgoing message can be marked as sent');
    // A failed API send can still be sent by hand.
    if (m.status === 'prepared' || m.status === 'failed') {
      m.status = 'marked_sent';
      m.sentBy = oid(me.id);
      m.sentAt = new Date();
      await m.save();
      if (m.linkedType === 'order' && m.template === 'order_confirmed' && m.linkedId) {
        // Orders keeps "when the order-confirmed message was sent".
        await this.core.orders.updateOne({ _id: m.linkedId, tenantId, confirmedAt: null }, { $set: { confirmedAt: m.sentAt } });
      }
    } else if (m.status !== 'marked_sent') {
      throw new ForbiddenException('This message is handled by the WhatsApp API');
    }
    return this.confirmationView(tenantId, m.toObject());
  }
}
