/**
 * Reads a tagged WhatsApp message into header fields and item lines.
 *
 * Pure and deterministic: no database, no clock, no language model. A pasted
 * message and a webhook message both go through `parseMessage`. Anything this
 * parser cannot read is returned with `sure: false` and a `problem`, never
 * guessed. (The spec's "AI reads messy lists" is the `MessyListReader`
 * boundary in whatsapp.boundaries.ts, which is not implemented.)
 *
 * Spec: "A tag on line one, then one item per line".
 */

export const DEFAULT_TAG = '#ORDER';
export const ADD_TAG = '#ADD';
export const STATUS_TAG = '#STATUS';

export type Command = 'order' | 'add' | 'status';
export type LineProblem = 'no_quantity' | 'no_name' | 'bad_quantity' | 'ambiguous_quantity' | 'unit_unknown_size';

export interface ParsedLine {
  /** The line exactly as written (trimmed). */
  raw: string;
  /** What is left after the quantity is taken out: item name plus colour words. */
  name: string;
  /** Quantity as the client counted it (20 for "20 pairs"); null when none was readable. */
  qty: number | null;
  /** Pieces per counted unit: 2 for pairs, 12 for dozen, otherwise 1. */
  packOf: number;
  /** The client's own wording when it is not plain pieces, e.g. "20 pairs". Kept as the line note. */
  wording: string;
  sure: boolean;
  problem: LineProblem | null;
}

export interface ParsedHeader<T> {
  value: T;
  /** The header line as written. */
  raw: string;
}

export interface ParsedMessage {
  /** null: line one does not start with the farm's tag (or #ADD / #STATUS), so nothing happens. */
  command: Command | null;
  /** Text after the tag on line one: the client name in route C. */
  headerRest: string;
  /** `headerRest` read as an item line, for "#ORDER Ring stand - 30" written on one line. Null when it has no quantity. */
  headerAsLine: ParsedLine | null;
  ref: ParsedHeader<string> | null;
  type: ParsedHeader<'small' | 'bulk'> | null;
  /** "YYYY-MM-DD" */
  due: ParsedHeader<string> | null;
  /** Header lines that were present but unreadable (e.g. "due: soon"). */
  headerProblems: string[];
  lines: ParsedLine[];
}

export interface ParseOptions {
  /** The farm's tag; defaults to #ORDER. */
  tag?: string;
  /** "YYYY-MM-DD": the day the message arrived. Dates without a year are read against it. */
  orderDate: string;
}

/* ---------- words ---------- */

const PIECE_WORDS = new Set(['pc', 'pcs', 'piece', 'pieces', 'pis', 'nos', 'no', 'nag', 'nug', 'unit', 'units', 'qty']);
const PAIR_WORDS = new Set(['pair', 'pairs', 'pr', 'prs', 'jodi', 'jodis', 'jode', 'jodiyan']);
const DOZEN_WORDS = new Set(['dozen', 'dozens', 'doz', 'dz', 'darjan']);
/** A count whose size the catalog does not carry yet: flagged, never multiplied. */
const SET_WORDS = new Set(['set', 'sets', 'box', 'boxes', 'pack', 'packs', 'packet', 'packets']);
const SEPARATORS = new Set(['-', ':', '=', 'x', '*', '@', 'qty']);

const unitOf = (word: string): { packOf: number; kind: 'piece' | 'pair' | 'dozen' | 'set' } | null => {
  const w = word.toLowerCase().replace(/\.$/, '');
  if (PIECE_WORDS.has(w)) return { packOf: 1, kind: 'piece' };
  if (PAIR_WORDS.has(w)) return { packOf: 2, kind: 'pair' };
  if (DOZEN_WORDS.has(w)) return { packOf: 12, kind: 'dozen' };
  if (SET_WORDS.has(w)) return { packOf: 1, kind: 'set' };
  return null;
};

const UNIT_PATTERN = [...PIECE_WORDS, ...PAIR_WORDS, ...DOZEN_WORDS, ...SET_WORDS].sort((a, b) => b.length - a.length).join('|');
const NUMBER = /^(?:\d{1,3}(?:,\d{2,3})+|\d+)$/;
const MAX_QTY = 1_000_000;

/* ---------- one item line ---------- */

/**
 * Reads one item line: "Desk Dragon black - 40", "Ring stand x 30",
 * "Cable clip 10", "40 piece Desk Dragon", "Stand 20 pairs", "Dragon blk 40pcs".
 */
export function parseItemLine(input: string): ParsedLine {
  const raw = input.trim();
  const base = { raw, name: '', qty: null, packOf: 1, wording: '', sure: false } as const;

  const spaced = raw
    // list bullets and "1." / "2)" numbering
    .replace(/^\s*(?:[-*•·▪◦>]+|\d{1,2}[.)])\s+/, '')
    .replace(/[–—−]/g, '-')
    .replace(/×/g, 'x')
    // "40pcs" -> "40 pcs", "x40" -> "x 40", "40x" -> "40 x"
    .replace(new RegExp(`(\\d)(${UNIT_PATTERN})\\b`, 'gi'), '$1 $2')
    .replace(/\bx(\d)/gi, 'x $1')
    .replace(/(\d)x\b/gi, '$1 x')
    // "black-40", "stand:30", "stand=30" -> a separator token of its own
    .replace(/\s*([-:=*@])\s*(?=\d)/g, ' $1 ')
    .replace(/(\d)\s*([-:=])\s*(?=\D|$)/g, '$1 $2 ')
    // trailing full stop or comma after the last token
    .replace(/[.,;]+\s*$/, '');

  const tokens = spaced.split(/\s+/).filter(Boolean);
  const isSep = (i: number) => i >= 0 && i < tokens.length && SEPARATORS.has(tokens[i].toLowerCase());
  const numeric = tokens.map((t, i) => (NUMBER.test(t) ? i : -1)).filter((i) => i >= 0);

  if (!numeric.length) {
    return { ...base, name: cleanName(tokens.join(' ')), problem: 'no_quantity' };
  }

  // Which number is the quantity? The one with a unit, a separator, or at the end of the line.
  const scored = numeric
    .map((i) => {
      const unit = i + 1 < tokens.length ? unitOf(tokens[i + 1]) : null;
      const afterUnit = i + (unit ? 2 : 1);
      let score = 0;
      if (unit) score += 3;
      if (isSep(i - 1) || isSep(afterUnit)) score += 2;
      if (afterUnit >= tokens.length) score += 2;
      else if (i === 0 || (i === 1 && isSep(0))) score += 1;
      return { i, unit, score };
    })
    .sort((a, b) => b.score - a.score || b.i - a.i);
  const best = scored[0];
  const ambiguous = scored.length > 1 && best.score - scored[1].score < 2;

  const drop = new Set<number>([best.i]);
  if (best.unit) drop.add(best.i + 1);
  if (isSep(best.i - 1)) drop.add(best.i - 1);
  const after = best.i + (best.unit ? 2 : 1);
  if (isSep(after)) drop.add(after);
  const name = cleanName(tokens.filter((_, i) => !drop.has(i)).join(' '));

  const qty = Number(tokens[best.i].replace(/,/g, ''));
  const packOf = best.unit?.packOf ?? 1;
  const wording = best.unit && best.unit.kind !== 'piece' ? `${tokens[best.i]} ${tokens[best.i + 1].toLowerCase()}` : '';

  let problem: LineProblem | null = null;
  if (!Number.isInteger(qty) || qty < 1 || qty * packOf > MAX_QTY) problem = 'bad_quantity';
  else if (!name) problem = 'no_name';
  else if (ambiguous) problem = 'ambiguous_quantity';
  else if (best.unit?.kind === 'set') problem = 'unit_unknown_size';

  return {
    raw,
    name,
    qty: problem === 'bad_quantity' ? null : qty,
    packOf,
    wording,
    // Dozen is read as 12 but is outside the spec's list, so a person confirms it.
    sure: !problem && best.unit?.kind !== 'dozen',
    problem,
  };
}

/** Drops separators left hanging at either end of a name. */
function cleanName(name: string) {
  return name
    .replace(/^[-:=*@,.\s]+/, '')
    .replace(/[-:=*@,.\s]+$/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/* ---------- dates ---------- */

const MONTHS: Record<string, number> = {
  jan: 1, january: 1, feb: 2, february: 2, mar: 3, march: 3, apr: 4, april: 4, may: 5, jun: 6, june: 6,
  jul: 7, july: 7, aug: 8, august: 8, sep: 9, sept: 9, september: 9, oct: 10, october: 10, nov: 11, november: 11,
  dec: 12, december: 12,
};
const pad = (n: number) => String(n).padStart(2, '0');

function build(y: number, m: number, d: number): string | null {
  if (m < 1 || m > 12 || d < 1 || d > 31 || y < 2000 || y > 2100) return null;
  const date = new Date(Date.UTC(y, m - 1, d));
  if (date.getUTCFullYear() !== y || date.getUTCMonth() !== m - 1 || date.getUTCDate() !== d) return null;
  return `${y}-${pad(m)}-${pad(d)}`;
}
const fullYear = (y: string) => (y.length === 2 ? 2000 + Number(y) : Number(y));
const shift = (day: string, days: number) => new Date(Date.parse(`${day}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

/**
 * "5 Nov", "5th November 2026", "Nov 5", "05/11", "5-11-2026", "05.11.26",
 * "2026-11-05", "today", "tomorrow". Numeric dates are day first (India).
 * Without a year the date is taken in the order's year, or the next year when
 * that would be more than six months back (a December order due in January).
 * Returns "YYYY-MM-DD", or null when it is not a real date.
 */
export function parseDueDate(text: string, orderDate: string): string | null {
  const s = text.trim().toLowerCase().replace(/[,]/g, ' ').replace(/\s+/g, ' ');
  if (!s) return null;
  if (s === 'today' || s === 'aaj') return orderDate;
  if (s === 'tomorrow' || s === 'kal') return shift(orderDate, 1);
  const orderYear = Number(orderDate.slice(0, 4));
  const noYear = (m: number, d: number) => {
    const sameYear = build(orderYear, m, d);
    if (!sameYear) return null;
    return sameYear < shift(orderDate, -183) ? build(orderYear + 1, m, d) : sameYear;
  };

  let m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(s);
  if (m) return build(Number(m[1]), Number(m[2]), Number(m[3]));
  m = /^(\d{1,2})[/\-.](\d{1,2})(?:[/\-.](\d{4}|\d{2}))?$/.exec(s);
  if (m) return m[3] ? build(fullYear(m[3]), Number(m[2]), Number(m[1])) : noYear(Number(m[2]), Number(m[1]));
  m = /^(\d{1,2})(?:st|nd|rd|th)?[\s\-/.]*([a-z]+)\.?(?:[\s\-/.]*(\d{4}|\d{2}))?$/.exec(s);
  if (m && MONTHS[m[2]]) return m[3] ? build(fullYear(m[3]), MONTHS[m[2]], Number(m[1])) : noYear(MONTHS[m[2]], Number(m[1]));
  m = /^([a-z]+)\.?\s*(\d{1,2})(?:st|nd|rd|th)?(?:\s+(\d{4}))?$/.exec(s);
  if (m && MONTHS[m[1]]) return m[3] ? build(Number(m[3]), MONTHS[m[1]], Number(m[2])) : noYear(MONTHS[m[1]], Number(m[2]));
  return null;
}

/* ---------- the whole message ---------- */

const HEADER = /^(ref(?:erence)?|po(?:\s*(?:no|number|#))?\.?|type|due(?:\s*date)?|deliver(?:y)?(?:\s*(?:by|date))?)\s*[:=]\s*(.*)$/i;

/** "due 5 Nov" / "type bulk" without a colon: a header only when the value is valid, otherwise an item line. */
const LOOSE = /^(type|due(?:\s*date)?)\s+(.+)$/i;
function looseHeader(row: string, orderDate: string): RegExpExecArray | null {
  const m = LOOSE.exec(row);
  if (!m) return null;
  const value = m[2].trim().toLowerCase();
  const ok = m[1].toLowerCase() === 'type' ? value === 'small' || value === 'bulk' : parseDueDate(value, orderDate) !== null;
  return ok ? m : null;
}

/** Which command line one carries, and the text after the tag. */
export function readTag(firstLine: string, tag = DEFAULT_TAG): { command: Command | null; rest: string } {
  const line = firstLine.trim();
  const tags: [string, Command][] = [
    [tag.trim() || DEFAULT_TAG, 'order'],
    [ADD_TAG, 'add'],
    [STATUS_TAG, 'status'],
  ];
  for (const [t, command] of tags) {
    if (line.toLowerCase().startsWith(t.toLowerCase())) {
      const rest = line.slice(t.length);
      // "#ORDERS" or "#ORDER123" is not the tag
      if (rest && !/^[\s:,\-]/.test(rest)) continue;
      return { command, rest: rest.replace(/^[\s:,\-]+/, '').trim() };
    }
  }
  return { command: null, rest: '' };
}

export function parseMessage(text: string, opts: ParseOptions): ParsedMessage {
  const rows = text
    .replace(/\r/g, '')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  const out: ParsedMessage = {
    command: null, headerRest: '', headerAsLine: null, ref: null, type: null, due: null, headerProblems: [], lines: [],
  };
  if (!rows.length) return out;

  const { command, rest } = readTag(rows[0], opts.tag);
  if (!command) return out;
  out.command = command;
  out.headerRest = rest;
  if (rest) {
    const asLine = parseItemLine(rest);
    if (asLine.qty !== null) out.headerAsLine = asLine;
  }
  out.lines = parseBody(rows.slice(1), opts.orderDate, out);
  return out;
}

/**
 * Reads header and item lines that carry no tag line: the quoted client
 * message in route A (the farm replies to the client's list with the tag).
 */
export function parseListBody(text: string, orderDate: string) {
  const into: Pick<ParsedMessage, 'ref' | 'type' | 'due' | 'headerProblems'> = { ref: null, type: null, due: null, headerProblems: [] };
  const rows = text.replace(/\r/g, '').split('\n').map((l) => l.trim()).filter(Boolean);
  const lines = parseBody(rows, orderDate, into);
  return { ...into, lines };
}

function parseBody(
  rows: string[],
  orderDate: string,
  into: Pick<ParsedMessage, 'ref' | 'type' | 'due' | 'headerProblems'>,
): ParsedLine[] {
  const lines: ParsedLine[] = [];
  for (const row of rows) {
    const h = HEADER.exec(row) ?? looseHeader(row, orderDate);
    if (!h) {
      lines.push(parseItemLine(row));
      continue;
    }
    const key = h[1].toLowerCase();
    const value = h[2].trim();
    if (key.startsWith('ref') || key.startsWith('po')) {
      if (value) into.ref = { value: value.slice(0, 80), raw: row };
      else into.headerProblems.push(`"${row}" has no reference after it`);
    } else if (key === 'type') {
      const v = value.toLowerCase();
      if (v === 'small' || v === 'bulk') into.type = { value: v, raw: row };
      else into.headerProblems.push(`"${row}": type must be small or bulk`);
    } else {
      const day = parseDueDate(value, orderDate);
      if (day) into.due = { value: day, raw: row };
      else into.headerProblems.push(`"${row}" is not a date this app can read (try "due: 5 Nov")`);
    }
  }
  return lines;
}
