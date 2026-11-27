/* Pure billing arithmetic and text helpers: no database, no clock.
 * Money is rupees with two decimals at the edges and whole paise inside. */

export const toPaise = (rupees: number) => Math.round(rupees * 100);
export const fromPaise = (paise: number) => paise / 100;
export const round2 = (n: number) => Math.round(n * 100) / 100;

/* ---------- financial year and numbering ---------- */

/** Indian financial year (April to March) by its first calendar year. 31 Mar 2027 -> 2026, 1 Apr 2027 -> 2027. */
export function fyOf(date: Date): number {
  return date.getUTCMonth() >= 3 ? date.getUTCFullYear() : date.getUTCFullYear() - 1;
}
/** 2026 -> "26-27" */
export function fyLabel(fy: number): string {
  const two = (y: number) => String(y % 100).padStart(2, '0');
  return `${two(fy)}-${two(fy + 1)}`;
}
/** First day of the financial year, UTC midnight. */
export const fyStart = (fy: number) => new Date(Date.UTC(fy, 3, 1));
/** prefix / financial year / sequence, e.g. INV/26-27/0001 */
export function billNumber(prefix: string, fy: number, seq: number): string {
  return `${prefix.trim() || 'INV'}/${fyLabel(fy)}/${String(seq).padStart(4, '0')}`;
}

/* ---------- GST ---------- */

export const sameState = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

export interface GstSplit {
  cgst: number;
  sgst: number;
  igst: number;
}
/**
 * GST on a taxable value, in paise. Same state: CGST and SGST are each half
 * the rate, rounded to the paisa on their own so the two are always equal.
 * Another state: IGST at the full rate.
 */
export function gstSplit(taxablePaise: number, ratePct: number, intraState: boolean): GstSplit {
  const rate100 = Math.round(ratePct * 100); // 18% -> 1800, whole number
  if (intraState) {
    const half = Math.round((taxablePaise * rate100) / 20000);
    return { cgst: half, sgst: half, igst: 0 };
  }
  return { cgst: 0, sgst: 0, igst: Math.round((taxablePaise * rate100) / 10000) };
}

export interface BillTotals {
  subtotal: number;
  taxable: number;
  cgst: number;
  sgst: number;
  igst: number;
  total: number;
}
/** Line amount in paise: pieces × rate. */
export const lineAmount = (qty: number, rate: number) => Math.round(qty * toPaise(rate));

/**
 * Totals of a bill, all in paise. `intraState` null = the states are not
 * known yet, so no tax is worked out. The extra (packaging / shipping)
 * charge is part of the taxable value.
 */
export function billTotals(lineAmounts: number[], extraPaise: number, ratePct: number, intraState: boolean | null): BillTotals {
  const subtotal = lineAmounts.reduce((s, a) => s + a, 0);
  const taxable = subtotal + extraPaise;
  const tax = intraState === null ? { cgst: 0, sgst: 0, igst: 0 } : gstSplit(taxable, ratePct, intraState);
  return { subtotal, taxable, ...tax, total: taxable + tax.cgst + tax.sgst + tax.igst };
}

/* ---------- amount in words (Indian system) ---------- */

const ONES = [
  'Zero', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten', 'Eleven', 'Twelve',
  'Thirteen', 'Fourteen', 'Fifteen', 'Sixteen', 'Seventeen', 'Eighteen', 'Nineteen',
];
const TENS = ['', '', 'Twenty', 'Thirty', 'Forty', 'Fifty', 'Sixty', 'Seventy', 'Eighty', 'Ninety'];

function below100(n: number): string {
  if (n < 20) return ONES[n];
  return n % 10 ? `${TENS[Math.floor(n / 10)]} ${ONES[n % 10]}` : TENS[Math.floor(n / 10)];
}
/** A whole number in words: thousand, lakh, crore. */
export function numberInWords(n: number): string {
  if (!Number.isInteger(n) || n < 0) throw new Error('numberInWords needs a whole number, zero or more');
  if (n < 100) return below100(n);
  const parts: string[] = [];
  const crore = Math.floor(n / 10_000_000);
  const lakh = Math.floor((n % 10_000_000) / 100_000);
  const thousand = Math.floor((n % 100_000) / 1000);
  const hundred = Math.floor((n % 1000) / 100);
  const rest = n % 100;
  if (crore) parts.push(`${numberInWords(crore)} Crore`);
  if (lakh) parts.push(`${below100(lakh)} Lakh`);
  if (thousand) parts.push(`${below100(thousand)} Thousand`);
  if (hundred) parts.push(`${ONES[hundred]} Hundred`);
  if (rest) parts.push(below100(rest));
  return parts.join(' ');
}
/** 123456.78 -> "Rupees One Lakh Twenty Three Thousand Four Hundred Fifty Six and Seventy Eight Paise Only" */
export function amountInWords(rupees: number): string {
  const paise = toPaise(Math.abs(rupees));
  const whole = Math.floor(paise / 100);
  const part = paise % 100;
  return `Rupees ${numberInWords(whole)}${part ? ` and ${below100(part)} Paise` : ''} Only`;
}

/* ---------- formatting ---------- */

const INR = new Intl.NumberFormat('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
/** ₹1,23,456.78 */
export const formatInr = (rupees: number) => `${rupees < 0 ? '-' : ''}₹${INR.format(Math.abs(rupees))}`;

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** "4 Nov 2026" for a UTC-midnight calendar day. */
export const longDate = (d: Date) => `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;

/** Makes any value safe to put inside HTML text or an attribute. */
export function escapeHtml(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/* ---------- prices ---------- */

export interface PriceRowLike {
  itemId: unknown;
  variant: string;
  small: number | null;
  bulk: number | null;
}
const priceKey = (itemId: unknown, variant: string) => `${String(itemId)}|${variant.trim().toLowerCase()}`;
/**
 * Looks rates up in one client's price rows. A row for the exact variant
 * wins; the all-colours row (variant '') covers everything else.
 */
export function rateFinder(rows: PriceRowLike[]) {
  const byKey = new Map(rows.map((r) => [priceKey(r.itemId, r.variant), r]));
  return (itemId: unknown, variant: string, type: 'small' | 'bulk'): number | null => {
    const exact = variant ? byKey.get(priceKey(itemId, variant))?.[type] : undefined;
    return exact ?? byKey.get(priceKey(itemId, ''))?.[type] ?? null;
  };
}
/** Raise (+) or lower (−) a price by a percent, to the paisa. */
export const adjustByPercent = (price: number, percent: number) => fromPaise(Math.round(toPaise(price) * (1 + percent / 100)));

/* ---------- payments ---------- */

export interface OpenBill {
  id: string;
  /** Paise still owed. */
  balance: number;
}
export interface Pick {
  billId: string;
  /** Paise; empty = as much as the bill needs and the payment has left. */
  amount?: number;
}
export class AllocationError extends Error {}
/**
 * Spreads a payment (paise) over bills. With picks: those bills, in the order
 * given. Without: oldest first (`open` must already be oldest first).
 * Never more than a bill's balance; whatever is left stays unallocated.
 */
export function allocate(available: number, open: OpenBill[], picks?: Pick[]): { allocations: { billId: string; amount: number }[]; unallocated: number } {
  let left = available;
  const out: { billId: string; amount: number }[] = [];
  if (picks?.length) {
    const byId = new Map(open.map((b) => [b.id, b]));
    const seen = new Set<string>();
    for (const p of picks) {
      const bill = byId.get(p.billId);
      if (!bill) throw new AllocationError('One of the picked bills is not an open bill of this client');
      if (seen.has(p.billId)) throw new AllocationError('The same bill is picked twice');
      seen.add(p.billId);
      const amount = p.amount ?? Math.min(bill.balance, left);
      if (amount > bill.balance) throw new AllocationError(`You cannot put more on a bill than its balance of ${formatInr(fromPaise(bill.balance))}`);
      if (amount > left) throw new AllocationError('The amounts add up to more than the payment');
      if (amount > 0) out.push({ billId: bill.id, amount });
      left -= amount;
    }
  } else {
    for (const bill of open) {
      if (left <= 0) break;
      const amount = Math.min(bill.balance, left);
      if (amount > 0) out.push({ billId: bill.id, amount });
      left -= amount;
    }
  }
  return { allocations: out, unallocated: left };
}

/* ---------- CSV (opens in Excel; no xlsx dependency) ---------- */

/** One CSV cell. Text that Excel would run as a formula gets a leading apostrophe. */
export function csvCell(value: string | number | null | undefined): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'number') return String(value);
  const safe = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}
/** Rows to CSV text with a BOM, so Excel reads it as UTF-8. */
export function toCsv(rows: (string | number | null | undefined)[][]): string {
  return `﻿${rows.map((r) => r.map(csvCell).join(',')).join('\r\n')}\r\n`;
}
/** CSV text to rows of trimmed cells. Handles quotes, doubled quotes, CRLF and a BOM; skips blank rows. */
export function parseCsv(text: string): string[][] {
  const src = text.replace(/^﻿/, '');
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  const endCell = () => {
    row.push(cell.trim());
    cell = '';
  };
  const endRow = () => {
    endCell();
    if (row.some((c) => c !== '')) rows.push(row);
    row = [];
  };
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (quoted) {
      if (ch === '"' && src[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"' && cell.trim() === '') {
      cell = '';
      quoted = true;
    } else if (ch === ',') endCell();
    else if (ch === '\n') endRow();
    else if (ch !== '\r') cell += ch;
  }
  if (cell !== '' || row.length) endRow();
  return rows;
}
/** Undoes the apostrophe `csvCell` adds in front of formula-looking text. */
export const unguard = (cell: string) => (/^'[=+\-@]/.test(cell) ? cell.slice(1) : cell);
