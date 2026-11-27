/**
 * What each import file holds: its columns (matched by header text, never by
 * position), how a cell is read, and the downloadable template. Pure.
 */
import { BadRequestException } from '@nestjs/common';
import ExcelJS from 'exceljs';
import { toCsv } from '../billing/billing.calc.js';
import { type Cell, MAX_DATA_ROWS, type Sheet, isBad } from './importer.sheet.js';

export const IMPORT_KINDS = ['clients', 'items', 'orders'] as const;
export type ImportKind = (typeof IMPORT_KINDS)[number];

export interface ColumnDef {
  key: string;
  label: string;
  required?: boolean;
  /** Other headings people use for the same thing. */
  also?: string[];
  note: string;
  example: string;
}
export interface KindDef {
  key: ImportKind;
  label: string;
  sheet: string;
  module: 'crm' | 'orders';
  about: string;
  columns: ColumnDef[];
}

export const KINDS: Record<ImportKind, KindDef> = {
  clients: {
    key: 'clients',
    label: 'Clients',
    sheet: 'Clients',
    module: 'crm',
    about: 'One row per business you sell to, with one contact person if you like.',
    columns: [
      { key: 'name', label: 'Name', required: true, also: ['Client', 'Client name'], note: 'The name your team uses. A client with the same name (any capitals) counts as already there.', example: 'Example Toys (delete this row)' },
      { key: 'legalName', label: 'Legal name', note: 'Printed on bills.', example: 'Example Toys Private Limited' },
      { key: 'gstin', label: 'GSTIN', note: 'Up to 15 characters.', example: '27ABCDE1234F1Z5' },
      { key: 'state', label: 'State', note: 'Decides CGST + SGST or IGST on bills.', example: 'Maharashtra' },
      { key: 'billingAddress', label: 'Billing address', also: ['Address'], note: 'One address.', example: '12 MG Road, Pune 411001' },
      { key: 'shippingAddresses', label: 'Shipping addresses', also: ['Shipping address'], note: 'Separate several addresses with | (a vertical bar).', example: 'Plot 4, Chakan | Shop 2, Camp' },
      { key: 'defaultOrderType', label: 'Order type', also: ['Default order type', 'Usual order type'], note: 'small or bulk. Empty = small.', example: 'bulk' },
      { key: 'paymentTermsDays', label: 'Payment terms (days)', also: ['Payment terms', 'Payment terms days'], note: 'Whole number of days, 0 to 365. Empty = 15.', example: '30' },
      { key: 'tags', label: 'Tags', note: 'Separate with commas.', example: 'bulk buyer, referral' },
      { key: 'source', label: 'How they found you', also: ['Source'], note: 'Free text.', example: 'Referral' },
      { key: 'notes', label: 'Notes', also: ['Note'], note: 'Internal notes; never shared with the client.', example: 'Prefers morning delivery' },
      { key: 'contactName', label: 'Contact name', also: ['Contact', 'Contact person'], note: 'Optional person at this client.', example: 'Asha Rao' },
      { key: 'contactRole', label: 'Contact role', note: 'e.g. owner, store manager.', example: 'Owner' },
      { key: 'contactPhone', label: 'Contact phone', also: ['Phone', 'Mobile'], note: 'Needs a contact name.', example: '+91 98765 43210' },
    ],
  },
  items: {
    key: 'items',
    label: 'Items',
    sheet: 'Items',
    module: 'crm',
    about: 'One row per model in your catalog. Colours are variants, not part of the name.',
    columns: [
      { key: 'name', label: 'Name', required: true, also: ['Item', 'Item name'], note: 'e.g. Desk Dragon. An item with the same name (any capitals) counts as already there.', example: 'Example Dragon (delete this row)' },
      { key: 'variants', label: 'Variants', also: ['Colours', 'Colors', 'Variant'], note: 'Separate with commas, e.g. Black, White. Empty = no variants.', example: 'Black, White' },
      { key: 'aliases', label: 'Aliases', also: ['Other names'], note: "Names your clients use for it, separated with commas.", example: 'Dragon blk' },
      { key: 'client', label: 'Only for client', also: ['Client'], note: "Fill only for one client's custom model; the client must already exist.", example: '' },
      { key: 'hsn', label: 'HSN', also: ['HSN code'], note: 'Printed on GST bills.', example: '9503' },
    ],
  },
  orders: {
    key: 'orders',
    label: 'Open orders',
    sheet: 'Open orders',
    module: 'orders',
    about: 'One row per item. Rows with the same client and reference become one order. Import clients and items first.',
    columns: [
      { key: 'client', label: 'Client', required: true, also: ['Client name'], note: 'Must already exist, spelled as in Clients.', example: 'Example Toys (delete this row)' },
      { key: 'ref', label: 'Reference', required: true, also: ['Ref', 'Order reference', 'Order ref', 'Order number'], note: 'Your name for the order, e.g. PO-2311. One order per client and reference: an order that already exists is never added again.', example: 'PO-2311' },
      { key: 'item', label: 'Item', required: true, also: ['Item name'], note: 'A catalog item name or alias.', example: 'Example Dragon' },
      { key: 'variant', label: 'Variant', also: ['Colour', 'Color'], note: 'Required when the item has variants.', example: 'Black' },
      { key: 'qty', label: 'Quantity', required: true, also: ['Qty', 'Ordered'], note: 'The quantity still to be supplied, as the client counts it. Pieces already shipped are not imported.', example: '20' },
      { key: 'packOf', label: 'Pack units', also: ['Pack of'], note: '2 for pairs. Empty = 1.', example: '2' },
      { key: 'orderDate', label: 'Order date', note: 'DD-MM-YYYY or an Excel date. Empty = today.', example: '' },
      { key: 'dueDate', label: 'Due date', note: 'DD-MM-YYYY or an Excel date. Empty = order date + your default due days.', example: '' },
      { key: 'type', label: 'Order type', note: "small or bulk. Empty = the client's usual type.", example: '' },
      { key: 'poNumber', label: 'PO number', also: ['PO'], note: 'Optional.', example: '' },
      { key: 'lineNote', label: 'Item note', also: ['Line note'], note: 'A note on this item.', example: 'Matte finish' },
      { key: 'note', label: 'Order note', also: ['Note', 'Notes'], note: 'A note on the whole order.', example: '' },
    ],
  },
};

/* ---------- headers ---------- */

const squash = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '');

export interface RawRow {
  row: number;
  /** Column key -> cell; only columns the file has. */
  values: Record<string, Cell>;
}

/** Matches the file's headings to the columns, whatever their order. */
export function mapColumns(kind: KindDef, sheet: Sheet): { rows: RawRow[]; matched: string[]; ignored: string[] } {
  const index = new Map<number, ColumnDef>();
  const used = new Set<string>();
  const ignored: string[] = [];
  const headings = sheet.header.map((h) => squash(h.replace(/\*+\s*$/, '')));
  // an exact column label wins over another column's alternative heading
  for (const exact of [true, false]) {
    headings.forEach((h, i) => {
      if (!h || index.has(i)) return;
      const hit = kind.columns.find((c) => (exact ? squash(c.label) === h : (c.also ?? []).some((a) => squash(a) === h)));
      if (!hit) return;
      if (used.has(hit.key)) {
        if (exact) throw new BadRequestException(`The column "${hit.label}" appears twice`);
        return;
      }
      used.add(hit.key);
      index.set(i, hit);
    });
  }
  sheet.header.forEach((h, i) => {
    if (h && !index.has(i)) ignored.push(h);
  });
  const missing = kind.columns.filter((c) => c.required && !used.has(c.key)).map((c) => c.label);
  if (missing.length) {
    throw new BadRequestException(`The file is missing the column${missing.length > 1 ? 's' : ''} ${missing.join(', ')}. Download the template to see the headings.`);
  }
  const rows = sheet.rows
    .map((r) => {
      const values: Record<string, Cell> = {};
      for (const [i, c] of index) values[c.key] = r.cells[i] ?? '';
      return { row: r.row, values };
    })
    .filter((r) => Object.values(r.values).some((v) => v !== ''));
  return { rows, matched: [...index.values()].map((c) => c.label), ignored };
}

/** The template's own example row, left in by mistake, is never imported. */
export function isExampleRow(kind: KindDef, values: Record<string, Cell>): boolean {
  const first = kind.columns[0];
  const v = values[first.key];
  return typeof v === 'string' && v === first.example;
}

/* ---------- values ---------- */

const pad = (n: number) => String(n).padStart(2, '0');
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

function ymdFrom(y: number, m: number, d: number): string | null {
  const date = new Date(Date.UTC(y, m - 1, d));
  if (y < 2000 || y > 2100 || date.getUTCFullYear() !== y || date.getUTCMonth() !== m - 1 || date.getUTCDate() !== d) return null;
  return `${y}-${pad(m)}-${pad(d)}`;
}

/** An Excel date, YYYY-MM-DD, DD-MM-YYYY (day first, as in India) or "4 Nov 2026". null = not a date. */
export function readDate(cell: Cell): string | null {
  if (cell instanceof Date) return ymdFrom(cell.getUTCFullYear(), cell.getUTCMonth() + 1, cell.getUTCDate());
  if (typeof cell === 'number') {
    if (!Number.isFinite(cell) || cell < 36_526 || cell > 73_415) return null;
    const d = new Date(Date.UTC(1899, 11, 30) + Math.floor(cell) * 86_400_000);
    return ymdFrom(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate());
  }
  if (typeof cell !== 'string') return null;
  let m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(cell);
  if (m) return ymdFrom(+m[1], +m[2], +m[3]);
  m = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4}|\d{2})$/.exec(cell);
  if (m) return ymdFrom(m[3].length === 2 ? 2000 + +m[3] : +m[3], +m[2], +m[1]);
  m = /^(\d{1,2})[- ]([a-z]{3})[a-z]*[- ,]+(\d{4}|\d{2})$/i.exec(cell);
  if (m) {
    const month = MONTHS.indexOf(m[2].toLowerCase()) + 1;
    return month ? ymdFrom(m[3].length === 2 ? 2000 + +m[3] : +m[3], month, +m[1]) : null;
  }
  return null;
}

/** Reads one row's cells, collecting what is wrong with them. */
export class RowReader {
  readonly errors: string[] = [];
  constructor(
    private readonly kind: KindDef,
    private readonly values: Record<string, Cell>,
  ) {}

  private label(key: string) {
    return this.kind.columns.find((c) => c.key === key)!.label;
  }
  private cell(key: string): Cell {
    const c = this.values[key] ?? '';
    if (isBad(c)) {
      this.errors.push(`${this.label(key)} ${c.problem}`);
      return '';
    }
    return c;
  }
  /** '' when the cell is empty. */
  text(key: string, required = false): string {
    const c = this.cell(key);
    const t = c instanceof Date ? (readDate(c) ?? '') : typeof c === 'boolean' ? (c ? 'yes' : 'no') : String(c).trim();
    if (required && !t && !isBad(this.values[key] ?? '')) this.errors.push(`${this.label(key)} is empty`);
    return t;
  }
  list(key: string, separator: RegExp = /[,;\n]/): string[] {
    const seen = new Set<string>();
    return this.text(key)
      .split(separator)
      .map((s) => s.trim())
      .filter((s) => s && !seen.has(s.toLowerCase()) && !!seen.add(s.toLowerCase()));
  }
  /** undefined when empty. */
  whole(key: string): number | undefined {
    const t = this.text(key);
    if (!t) return undefined;
    const n = Number(t.replace(/,/g, ''));
    if (!Number.isInteger(n)) {
      this.errors.push(`${this.label(key)} must be a whole number, not "${t}"`);
      return undefined;
    }
    return n;
  }
  date(key: string): string | undefined {
    const c = this.cell(key);
    if (c === '') return undefined;
    const d = readDate(c);
    if (!d) this.errors.push(`${this.label(key)} is not a date. Use DD-MM-YYYY, e.g. 27-11-2026`);
    return d ?? undefined;
  }
  orderType(key: string): string | undefined {
    const t = this.text(key).toLowerCase();
    if (!t) return undefined;
    if (t !== 'small' && t !== 'bulk') {
      this.errors.push(`${this.label(key)} must be small or bulk`);
      return undefined;
    }
    return t;
  }
}

/* ---------- templates ---------- */

export const heading = (c: ColumnDef) => c.label;

/** Header and one example row. Every cell goes through the CSV formula guard. */
export function templateCsv(kind: KindDef): string {
  return toCsv([kind.columns.map(heading), kind.columns.map((c) => c.example)]);
}

/** A data sheet (header + example row) and a Notes sheet that explains each column. */
export async function templateXlsx(kind: KindDef): Promise<Buffer> {
  const book = new ExcelJS.Workbook();
  const data = book.addWorksheet(kind.sheet, { views: [{ state: 'frozen', ySplit: 1 }] });
  data.columns = kind.columns.map((c) => ({ width: Math.max(16, c.label.length + 4, Math.min(34, c.example.length + 2)) }));
  data.addRow(kind.columns.map(heading));
  data.addRow(kind.columns.map((c) => c.example));
  data.getRow(1).font = { bold: true };
  data.getRow(2).font = { italic: true };
  // plain text, so Excel keeps phone numbers and dates as typed
  kind.columns.forEach((_, i) => (data.getColumn(i + 1).numFmt = '@'));
  const notes = book.addWorksheet('Notes');
  notes.columns = [{ width: 24 }, { width: 12 }, { width: 100 }];
  notes.addRow(['Column', 'Needed', 'What to enter']).font = { bold: true };
  for (const c of kind.columns) notes.addRow([c.label, c.required ? 'Required' : 'Optional', c.note]);
  notes.addRow([]);
  for (const line of [
    kind.about,
    `Fill the "${kind.sheet}" sheet. The example row is skipped if you leave it as it is.`,
    'Columns are matched by their heading, so their order does not matter. Extra columns are ignored.',
    `At most ${MAX_DATA_ROWS} rows and 2 MB per file. Formulas are not calculated: only their saved value is read.`,
  ]) {
    notes.addRow([line]);
  }
  return Buffer.from(await book.xlsx.writeBuffer());
}
