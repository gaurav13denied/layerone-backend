/**
 * Plans an import (what is new, already there, or wrong) and commits it.
 *
 * Records are made by calling the same controller methods the CRM and Orders
 * screens use, after running the same request validation on the same DTO
 * classes, so an imported record follows exactly the rules of a typed one.
 * Nothing about a preview is stored: commit reads the file again and plans
 * again, which is what makes a repeated commit safe.
 */
import { ConflictException, HttpException, Injectable, Logger, ValidationPipe, type Type } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import type { AuthUser } from '../common/auth.guard.js';
import { ClientsController, ItemsController } from '../crm/crm.js';
import { OrdersController } from '../orders/orders.js';
import { OrdersCore, addDays, dayOf, parseYmd, ymd } from '../orders/orders.core.js';
import { type ColumnDef, type KindDef, KINDS, type ImportKind, type RawRow, RowReader, isExampleRow, mapColumns } from './importer.columns.js';
import { readSheet } from './importer.sheet.js';

export type DuplicateChoice = 'skip' | 'update';
export type RecordStatus = 'new' | 'duplicate' | 'error';

export interface Problem {
  row: number;
  message: string;
}
export interface PlannedRecord {
  /** The file rows this client, item or order comes from. */
  rows: number[];
  status: RecordStatus;
  title: string;
  detail: string;
  errors: Problem[];
  warnings: string[];
}
interface Planned extends PlannedRecord {
  /** Makes the record. Only on `new`. */
  create?: () => Promise<unknown>;
  /** Applies the file to the record already there; false = nothing differs. Only on a client or item duplicate. */
  update?: () => Promise<boolean>;
}

export interface ImportResultRow {
  rows: number[];
  title: string;
  outcome: 'created' | 'updated' | 'skipped' | 'failed';
  message: string;
}

const low = (s: string) => s.trim().toLowerCase();
const clean = <T extends Record<string, unknown>>(o: T) =>
  Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== '' && !(Array.isArray(v) && !v.length))) as Partial<T>;
/** The existing list with the file's new entries added (any capitals count as the same). */
const union = (have: string[], more: string[]) => [...have, ...more.filter((m) => !have.some((h) => low(h) === low(m)))];

const PRIMITIVES = new Set<unknown>([Object, String, Number, Boolean, Array, Function, undefined]);
/** The DTO class a controller method takes as its body. */
function bodyType(controller: Type<unknown>, method: string): Type<unknown> {
  const params = (Reflect.getMetadata('design:paramtypes', controller.prototype as object, method) ?? []) as Type<unknown>[];
  const dto = params.find((p) => !PRIMITIVES.has(p));
  // never import without the real validation rules
  if (!dto) throw new Error(`Cannot find the body rules of ${controller.name}.${method}`);
  return dto;
}

/** What went wrong, in words, with field names replaced by the file's column headings. */
function messagesOf(e: unknown, columns: ColumnDef[]): string[] {
  if (!(e instanceof HttpException)) return ['Something went wrong while checking this record'];
  const body = e.getResponse();
  const raw = typeof body === 'string' ? body : (body as { message?: string | string[] }).message;
  return (Array.isArray(raw) ? raw : [raw ?? e.message]).map((m) => {
    const field = /^(?:lines\.\d+\.)?([A-Za-z]+) /.exec(m);
    const column = field && columns.find((c) => c.key === field[1]);
    return column ? m.replace(field[0], `${column.label} `) : m;
  });
}

@Injectable()
export class ImporterService {
  private readonly log = new Logger('Import');
  private readonly pipe = new ValidationPipe({ whitelist: true, transform: true });
  /** Farms with a commit running: two at once could both think a record is new. */
  private readonly running = new Set<string>();

  constructor(
    private readonly moduleRef: ModuleRef,
    private readonly core: OrdersCore,
  ) {}

  private controller<T>(type: Type<T>): T {
    return this.moduleRef.get(type, { strict: false });
  }

  private async valid<T>(controller: Type<unknown>, method: string, plain: object): Promise<T> {
    return (await this.pipe.transform(plain, { type: 'body', metatype: bodyType(controller, method) })) as T;
  }

  /* ---------- reading ---------- */

  private async read(kind: KindDef, file: Parameters<typeof readSheet>[0]) {
    const mapped = mapColumns(kind, await readSheet(file, kind.sheet));
    const rows = mapped.rows.filter((r) => !isExampleRow(kind, r.values));
    return { ...mapped, rows, exampleSkipped: mapped.rows.length - rows.length };
  }

  private plan(me: AuthUser, kind: ImportKind, rows: RawRow[]): Promise<Planned[]> {
    if (kind === 'clients') return this.planClients(me, rows);
    if (kind === 'items') return this.planItems(me, rows);
    return this.planOrders(me, rows);
  }

  async preview(me: AuthUser, kind: ImportKind, file: Parameters<typeof readSheet>[0]) {
    const def = KINDS[kind];
    const { rows, matched, ignored, exampleSkipped } = await this.read(def, file);
    const planned = await this.plan(me, kind, rows);
    const count = (s: RecordStatus) => planned.filter((p) => p.status === s).length;
    return {
      kind,
      totals: { rows: rows.length, records: planned.length, new: count('new'), duplicate: count('duplicate'), error: count('error') },
      columns: matched,
      ignoredColumns: ignored,
      exampleSkipped,
      canUpdate: kind !== 'orders',
      records: planned.map(({ create: _c, update: _u, ...r }) => (void _c, void _u, r)),
    };
  }

  async commit(me: AuthUser, kind: ImportKind, file: Parameters<typeof readSheet>[0], duplicates: DuplicateChoice) {
    const farm = String(me.tenantId);
    if (this.running.has(farm)) throw new ConflictException('An import is already running for your farm. Wait for it to finish.');
    this.running.add(farm);
    try {
      const def = KINDS[kind];
      const { rows } = await this.read(def, file);
      const planned = await this.plan(me, kind, rows);
      const results: ImportResultRow[] = [];
      const done = (p: Planned, outcome: ImportResultRow['outcome'], message = '') => results.push({ rows: p.rows, title: p.title, outcome, message });
      for (const p of planned) {
        if (p.status === 'error') {
          done(p, 'failed', p.errors.map((e) => `Row ${e.row}: ${e.message}`).join('; '));
          continue;
        }
        try {
          if (p.status === 'new') {
            await p.create!();
            done(p, 'created');
          } else if (duplicates === 'update' && p.update) {
            if (await p.update()) done(p, 'updated');
            else done(p, 'skipped', 'Nothing differs from the record already there');
          } else {
            done(p, 'skipped', p.detail);
          }
        } catch (e) {
          if (!(e instanceof HttpException)) this.log.error(`Import of ${kind} row ${p.rows[0]} failed: ${(e as Error).message}`);
          done(p, 'failed', messagesOf(e, def.columns).join('; '));
        }
      }
      const n = (o: ImportResultRow['outcome']) => results.filter((r) => r.outcome === o).length;
      return { kind, created: n('created'), updated: n('updated'), skipped: n('skipped'), failed: n('failed'), results };
    } finally {
      this.running.delete(farm);
    }
  }

  /* ---------- clients ---------- */

  private async planClients(me: AuthUser, rows: RawRow[]): Promise<Planned[]> {
    const def = KINDS.clients;
    const [existing, contacts] = await Promise.all([
      this.core.clients.find({ tenantId: me.tenantId! }).lean(),
      this.core.contacts.find({ tenantId: me.tenantId! }).select('clientId name').lean(),
    ]);
    const byName = new Map(existing.map((c) => [low(c.name), c]));
    const firstRow = new Map<string, number>();
    const out: Planned[] = [];
    for (const r of rows) {
      const read = new RowReader(def, r.values);
      const name = read.text('name', true);
      const dto = clean({
        legalName: read.text('legalName'),
        gstin: read.text('gstin'),
        state: read.text('state'),
        billingAddress: read.text('billingAddress'),
        shippingAddresses: read.list('shippingAddresses', /[|\n]/),
        defaultOrderType: read.orderType('defaultOrderType'),
        paymentTermsDays: read.whole('paymentTermsDays'),
        tags: read.list('tags'),
        source: read.text('source'),
        notes: read.text('notes'),
      });
      const contactName = read.text('contactName');
      const contact = clean({ name: contactName, role: read.text('contactRole'), phone: read.text('contactPhone') });
      const hasContact = !!(contact.role || contact.phone || contact.name);
      const errors = [...read.errors];
      if (hasContact && !contactName) errors.push('Contact name is empty, so the contact role or phone has nobody to belong to');
      if (!errors.length) {
        for (const [method, plain] of [['create', { ...dto, name }], ...(hasContact ? [['addContact', contact] as const] : [])] as const) {
          try {
            await this.valid(ClientsController, method, plain);
          } catch (e) {
            errors.push(...messagesOf(e, def.columns).map((m) => (method === 'addContact' ? `Contact: ${m}` : m)));
          }
        }
      }
      const key = low(name);
      const earlier = key ? firstRow.get(key) : undefined;
      if (earlier !== undefined) errors.push(`The same name is already on row ${earlier}`);
      else if (key) firstRow.set(key, r.row);

      const have = byName.get(key);
      const record: Planned = {
        rows: [r.row],
        status: errors.length ? 'error' : have ? 'duplicate' : 'new',
        title: name || `Row ${r.row}`,
        detail: have ? 'A client with this name already exists' : [dto.state, contactName && `contact ${contactName}`].filter(Boolean).join(' · '),
        errors: errors.map((message) => ({ row: r.row, message })),
        warnings: [],
      };
      const clients = () => this.controller(ClientsController);
      const addContact = async (clientId: string) => {
        await clients().addContact(me, clientId, await this.valid(ClientsController, 'addContact', contact));
      };
      if (record.status === 'new') {
        record.create = async () => {
          const made = await clients().create(me, await this.valid(ClientsController, 'create', { ...dto, name }));
          if (!hasContact) return;
          try {
            await addContact(made.id);
          } catch (e) {
            this.log.error(`Contact of an imported client was not added: ${(e as Error).message}`);
            throw new ConflictException('The client was added but its contact was not. Import again and choose "Update" to add it.');
          }
        };
      } else if (record.status === 'duplicate') {
        const old = have!;
        record.update = async () => {
          // only filled cells change anything; lists are added to, never cut
          const next: Record<string, unknown> = {
            ...dto,
            ...(dto.tags ? { tags: union(old.tags, dto.tags) } : {}),
            ...(dto.shippingAddresses ? { shippingAddresses: union(old.shippingAddresses, dto.shippingAddresses) } : {}),
            ...(dto.gstin ? { gstin: dto.gstin.toUpperCase() } : {}),
          };
          const changed = clean(
            Object.fromEntries(
              Object.entries(next).filter(([k, v]) => JSON.stringify(v) !== JSON.stringify((old as unknown as Record<string, unknown>)[k])),
            ),
          );
          let did = false;
          if (Object.keys(changed).length) {
            await clients().update(me, String(old._id), await this.valid(ClientsController, 'update', changed));
            did = true;
          }
          if (hasContact && !contacts.some((c) => String(c.clientId) === String(old._id) && low(c.name) === low(contactName))) {
            await addContact(String(old._id));
            did = true;
          }
          return did;
        };
      }
      out.push(record);
    }
    return out;
  }

  /* ---------- items ---------- */

  private async planItems(me: AuthUser, rows: RawRow[]): Promise<Planned[]> {
    const def = KINDS.items;
    const [existing, clients] = await Promise.all([
      this.core.items.find({ tenantId: me.tenantId! }).lean(),
      this.core.clients.find({ tenantId: me.tenantId! }).select('name').lean(),
    ]);
    const byName = new Map(existing.map((i) => [low(i.name), i]));
    const clientByName = new Map(clients.map((c) => [low(c.name), String(c._id)]));
    const firstRow = new Map<string, number>();
    const out: Planned[] = [];
    for (const r of rows) {
      const read = new RowReader(def, r.values);
      const name = read.text('name', true);
      const owner = read.text('client');
      const clientId = owner ? clientByName.get(low(owner)) : undefined;
      const dto = clean({ variants: read.list('variants'), aliases: read.list('aliases'), hsn: read.text('hsn'), clientId });
      const errors = [...read.errors];
      if (owner && !clientId) errors.push(`No client is called "${owner}". Import or add the client first.`);
      if (!errors.length) {
        try {
          await this.valid(ItemsController, 'create', { ...dto, name });
        } catch (e) {
          errors.push(...messagesOf(e, def.columns));
        }
      }
      const key = low(name);
      const earlier = key ? firstRow.get(key) : undefined;
      if (earlier !== undefined) errors.push(`The same name is already on row ${earlier}`);
      else if (key) firstRow.set(key, r.row);

      const have = byName.get(key);
      const record: Planned = {
        rows: [r.row],
        status: errors.length ? 'error' : have ? 'duplicate' : 'new',
        title: name || `Row ${r.row}`,
        detail: have ? 'An item with this name already exists' : [dto.variants?.join(', '), owner && `only for ${owner}`].filter(Boolean).join(' · '),
        errors: errors.map((message) => ({ row: r.row, message })),
        warnings: [],
      };
      const items = () => this.controller(ItemsController);
      if (record.status === 'new') {
        record.create = async () => items().create(me, await this.valid(ItemsController, 'create', { ...dto, name }));
      } else if (record.status === 'duplicate') {
        const old = have!;
        record.update = async () => {
          const variants = union(old.variants, dto.variants ?? []);
          const aliases = union(old.aliases, dto.aliases ?? []);
          const changed = clean({
            variants: variants.length > old.variants.length ? variants : undefined,
            aliases: aliases.length > old.aliases.length ? aliases : undefined,
            hsn: dto.hsn && dto.hsn !== old.hsn ? dto.hsn : undefined,
            clientId: clientId && clientId !== String(old.clientId ?? '') ? clientId : undefined,
          });
          if (!Object.keys(changed).length) return false;
          await items().update(me, String(old._id), await this.valid(ItemsController, 'update', changed));
          return true;
        };
      }
      out.push(record);
    }
    return out;
  }

  /* ---------- open orders ---------- */

  private async planOrders(me: AuthUser, rows: RawRow[]): Promise<Planned[]> {
    const def = KINDS.orders;
    const tenantId = me.tenantId!;
    const [clients, items, existing, settings] = await Promise.all([
      this.core.clients.find({ tenantId }).select('name active').lean(),
      this.core.items.find({ tenantId }).select('name aliases active').lean(),
      this.core.orders.find({ tenantId }).select('clientId ref poNumber').lean(),
      this.core.settings(tenantId),
    ]);
    const clientByName = new Map(clients.map((c) => [low(c.name), c]));
    const itemByName = new Map(items.map((i) => [low(i.name), i]));
    const taken = new Set(
      existing.flatMap((o) => [o.ref, o.poNumber].filter(Boolean).map((ref) => `${String(o.clientId)}|${low(ref)}`)),
    );
    const matchItem = (typed: string) => {
      const exact = itemByName.get(low(typed));
      if (exact) return [exact];
      return items.filter((i) => i.aliases.some((a) => low(a) === low(typed)));
    };

    interface LinePlan {
      row: number;
      line: Record<string, unknown>;
      label: string;
    }
    interface Group {
      rows: number[];
      client: string;
      ref: string;
      lines: LinePlan[];
      /** Order-level fields: column key -> the first value seen and its row. */
      head: Map<string, { value: string; row: number }>;
      errors: Problem[];
      warnings: string[];
    }
    const groups = new Map<string, Group>();
    for (const r of rows) {
      const read = new RowReader(def, r.values);
      const client = read.text('client', true);
      const ref = read.text('ref', true);
      const typedItem = read.text('item', true);
      const variant = read.text('variant');
      const qty = read.whole('qty');
      const packOf = read.whole('packOf');
      const lineNote = read.text('lineNote');
      const head = {
        orderDate: read.date('orderDate'),
        dueDate: read.date('dueDate'),
        type: read.orderType('type'),
        poNumber: read.text('poNumber') || undefined,
        note: read.text('note') || undefined,
      };
      const errors = [...read.errors];
      if (qty === undefined && !read.errors.some((e) => e.startsWith('Quantity'))) errors.push('Quantity is empty');
      const found = typedItem ? matchItem(typedItem) : [];
      if (typedItem && !found.length) errors.push(`No catalog item is called "${typedItem}". Import or add the item first.`);
      if (found.length > 1) errors.push(`"${typedItem}" is an alias of several items (${found.map((i) => i.name).join(', ')}): use the item's own name`);

      // rows without a client or reference cannot be grouped: each is its own broken record
      const key = client && ref ? `${low(client)}|${low(ref)}` : `row ${r.row}`;
      const g: Group = groups.get(key) ?? { rows: [], client, ref, lines: [], head: new Map(), errors: [], warnings: [] };
      groups.set(key, g);
      g.rows.push(r.row);
      for (const [field, value] of Object.entries(head)) {
        if (!value) continue;
        const first = g.head.get(field);
        if (!first) g.head.set(field, { value, row: r.row });
        else if (first.value !== value) {
          const label = def.columns.find((c) => c.key === field)!.label;
          errors.push(`${label} differs from row ${first.row} of the same order`);
        }
      }
      if (found.length === 1) {
        const item = found[0];
        if (!item.active) g.warnings.push(`${item.name} is hidden in the catalog`);
        g.lines.push({
          row: r.row,
          label: `${item.name}${variant ? ` (${variant})` : ''} × ${qty ?? '?'}`,
          line: clean({ itemId: String(item._id), variant, qty, packOf, note: lineNote }),
        });
      }
      g.errors.push(...errors.map((message) => ({ row: r.row, message })));
    }

    const today = dayOf(new Date());
    const out: Planned[] = [];
    for (const g of groups.values()) {
      const at = g.rows[0];
      const client = clientByName.get(low(g.client));
      const fail = (message: string, row = at) => g.errors.push({ row, message });
      if (g.client && !client) fail(`No client is called "${g.client}". Import or add the client first.`);
      const duplicate = !!client && !!g.ref && taken.has(`${String(client._id)}|${low(g.ref)}`);
      const title = `${g.client || '?'} · ${g.ref || `row ${at}`}`;
      let detail = g.lines.map((l) => l.label).join(', ');
      let body: Record<string, unknown> | null = null;

      if (!duplicate && client && !g.errors.length) {
        if (!client.active) fail(`${client.name} is archived. Restore the client first.`);
        const head = Object.fromEntries([...g.head].map(([k, v]) => [k, v.value])) as Record<string, string>;
        body = clean({ clientId: String(client._id), ref: g.ref, ...head, lines: g.lines.map((l) => l.line) });
        try {
          await this.valid(OrdersController, 'create', body);
        } catch (e) {
          for (const m of messagesOf(e, def.columns)) {
            const line = /^lines\.(\d+)\./.exec(m);
            fail(m.replace(/^lines\.\d+\./, ''), line ? g.lines[Number(line[1])]?.row : at);
          }
        }
        const orderDate = head.orderDate ? parseYmd(head.orderDate) : today;
        const due = head.dueDate ? parseYmd(head.dueDate) : addDays(orderDate, settings.dueDateDefaultDays);
        if (due.getTime() < orderDate.getTime()) fail('Due date cannot be before the order date');
        else if (due.getTime() < today.getTime()) g.warnings.push(`Already overdue: due ${ymd(due)}`);
        detail = `${detail} · due ${ymd(due)}`;

        // the Orders screen's own checks: variants, items made for another client, likely duplicates
        if (!g.errors.length) {
          const check = async (lines: Record<string, unknown>[]) =>
            this.controller(OrdersController).check(me, await this.valid(OrdersController, 'check', { clientId: String(client._id), lines }));
          try {
            const { warnings } = await check(g.lines.map((l) => l.line));
            g.warnings.push(...warnings.map((w) => w.message));
          } catch (whole) {
            let named = false;
            for (const l of g.lines) {
              try {
                await check([l.line]);
              } catch (e) {
                named = true;
                messagesOf(e, def.columns).forEach((m) => fail(m, l.row));
              }
            }
            if (!named) messagesOf(whole, def.columns).forEach((m) => fail(m));
          }
        }
      }

      const status: RecordStatus = duplicate ? 'duplicate' : g.errors.length ? 'error' : 'new';
      const record: Planned = {
        rows: g.rows,
        status,
        title,
        detail: duplicate ? 'This client already has an order with this reference: it is not added again' : detail,
        errors: status === 'error' ? g.errors : [],
        warnings: [...new Set(g.warnings)],
      };
      if (status === 'new') {
        const plain = body!;
        record.create = async () => this.controller(OrdersController).create(me, await this.valid(OrdersController, 'create', plain));
      }
      out.push(record);
    }
    return out;
  }
}
