import { BadRequestException } from '@nestjs/common';
import { toCsv } from '../billing/billing.calc.js';

/* Pure report arithmetic: date ranges cut in the farm's time zone, averages,
 * percentages, buckets and the CSV form of a report table. No database and no
 * clock, so every rule is unit-tested in reports.calc.spec.ts. */

/** Reports are cut in Indian time, like the rest of the app. */
export const REPORT_TZ = 'Asia/Kolkata';
export const DAY_MS = 86_400_000;
/** The longest range a report accepts (a little over two financial years). */
export const MAX_RANGE_DAYS = 800;
/** Default range: the last 30 days, today included. */
export const DEFAULT_RANGE_DAYS = 30;

const YMD = /^\d{4}-\d{2}-\d{2}$/;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** "2026-11-27" -> that calendar day as UTC midnight (how order, bill and parcel dates are stored). */
export const dayUtc = (ymd: string) => new Date(`${ymd}T00:00:00.000Z`);
/** "2026-11-27" -> the first instant of that day in the farm's time zone. */
export const dayStartIst = (ymd: string) => new Date(`${ymd}T00:00:00+05:30`);
export const ymdOf = (d: Date) => d.toISOString().slice(0, 10);
export const addDaysYmd = (ymd: string, n: number) => ymdOf(new Date(dayUtc(ymd).getTime() + n * DAY_MS));
/** The farm's calendar day ("YYYY-MM-DD") that an instant falls on. */
export const farmDayOf = (at: Date) => new Intl.DateTimeFormat('en-CA', { timeZone: REPORT_TZ }).format(at);
/** Monday of the week holding the day. */
export function mondayOfYmd(ymd: string): string {
  const d = dayUtc(ymd);
  return addDaysYmd(ymd, -((d.getUTCDay() + 6) % 7));
}
/** "4 Nov 2026" */
export function longDay(ymd: string): string {
  const d = dayUtc(ymd);
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}
/** "2026-11" -> "Nov 2026" */
export const monthLabel = (month: string) => `${MONTHS[Number(month.slice(5, 7)) - 1]} ${month.slice(0, 4)}`;

function validYmd(value: string, what: string): string {
  if (!YMD.test(value) || Number.isNaN(dayUtc(value).getTime()) || ymdOf(dayUtc(value)) !== value) {
    throw new BadRequestException(`${what} must be a date like 2026-11-27`);
  }
  return value;
}

export interface Range {
  /** First and last day, both included. */
  from: string;
  to: string;
  /** The same days as UTC midnight, for calendar-day fields (order date, bill date, shipped on...). */
  fromDay: Date;
  toDay: Date;
  /** [start, end) as instants in farm time, for timestamps (harvests, jobs, stock moves, online orders). */
  start: Date;
  end: Date;
  days: number;
}

/** Builds a range from two days, both included. */
export function rangeOf(from: string, to: string): Range {
  return {
    from,
    to,
    fromDay: dayUtc(from),
    toDay: dayUtc(to),
    start: dayStartIst(from),
    end: dayStartIst(addDaysYmd(to, 1)),
    days: Math.round((dayUtc(to).getTime() - dayUtc(from).getTime()) / DAY_MS) + 1,
  };
}

/**
 * The range a report runs over. Nothing given = the last 30 days ending
 * today; only one end given = 30 days from or up to it.
 */
export function resolveRange(from: string | undefined, to: string | undefined, today: string): Range {
  const t = to ? validYmd(to, 'to') : from ? addDaysYmd(validYmd(from, 'from'), DEFAULT_RANGE_DAYS - 1) : today;
  const f = from ? validYmd(from, 'from') : addDaysYmd(t, -(DEFAULT_RANGE_DAYS - 1));
  if (f > t) throw new BadRequestException('The start date must be on or before the end date');
  const range = rangeOf(f, t);
  if (range.days > MAX_RANGE_DAYS) throw new BadRequestException(`A report covers at most ${MAX_RANGE_DAYS} days`);
  return range;
}

/** The Monday–Sunday week of the digest: `week` (any day in it) or the last completed week. */
export function resolveWeek(week: string | undefined, today: string): Range {
  const monday = week ? mondayOfYmd(validYmd(week, 'week')) : addDaysYmd(mondayOfYmd(today), -7);
  return rangeOf(monday, addDaysYmd(monday, 6));
}

/** "YYYY-MM" -> the whole month. */
export function resolveMonth(month: string | undefined, today: string): Range & { month: string } {
  const m = month ?? today.slice(0, 7);
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(m)) throw new BadRequestException('month must look like 2026-11');
  const first = `${m}-01`;
  const next = new Date(Date.UTC(Number(m.slice(0, 4)), Number(m.slice(5, 7)), 1));
  return { ...rangeOf(first, ymdOf(new Date(next.getTime() - DAY_MS))), month: m };
}

/** Is a calendar day (UTC midnight) inside the range? */
export const dayIn = (r: Range, d: Date | null | undefined) => !!d && d.getTime() >= r.fromDay.getTime() && d.getTime() <= r.toDay.getTime();
/** Is an instant inside the range (farm time)? */
export const instantIn = (r: Range, at: Date | null | undefined) => !!at && at.getTime() >= r.start.getTime() && at.getTime() < r.end.getTime();

/** Every day of the range, oldest first. */
export function daysOf(r: Range): string[] {
  return Array.from({ length: r.days }, (_, i) => addDaysYmd(r.from, i));
}
/** Every month ("YYYY-MM") the range touches, oldest first. */
export function monthsOf(r: Range): string[] {
  const out: string[] = [];
  let y = Number(r.from.slice(0, 4));
  let m = Number(r.from.slice(5, 7));
  const last = r.to.slice(0, 7);
  for (;;) {
    const key = `${y}-${String(m).padStart(2, '0')}`;
    out.push(key);
    if (key >= last) return out;
    if (++m > 12) {
      m = 1;
      y++;
    }
  }
}
/** Every Monday whose week touches the range, oldest first. */
export function weeksOf(r: Range): string[] {
  const out: string[] = [];
  for (let w = mondayOfYmd(r.from); w <= r.to; w = addDaysYmd(w, 7)) out.push(w);
  return out;
}

/* ---------- numbers ---------- */

export const round1 = (n: number) => Math.round(n * 10) / 10;
export const round2 = (n: number) => Math.round(n * 100) / 100;
export const sum = (list: number[]) => list.reduce((s, n) => s + n, 0);
/** Share as a percentage with one decimal; null when there is nothing to divide by. */
export const pct = (part: number, whole: number): number | null => (whole > 0 ? round1((part / whole) * 100) : null);
/** Average with one decimal; null for an empty list. */
export const avg = (list: number[]): number | null => (list.length ? round1(sum(list) / list.length) : null);

/** Average days between consecutive dates; null with fewer than two. */
export function avgGapDays(dates: Date[]): number | null {
  if (dates.length < 2) return null;
  const sorted = dates.map((d) => d.getTime()).sort((a, b) => a - b);
  return round1((sorted[sorted.length - 1] - sorted[0]) / DAY_MS / (sorted.length - 1));
}

export type OnTime = 'on_time' | 'late' | 'pending';
/**
 * Was something that was due on a day done on or before it?
 * Done on time = on_time; done late, or not done and the day has passed = late;
 * not done and still inside its time = pending (left out of the percentage).
 */
export function onTimeOf(due: string, done: string | null, today: string): OnTime {
  if (done) return done <= due ? 'on_time' : 'late';
  return today > due ? 'late' : 'pending';
}
export function onTimeStats(list: OnTime[]) {
  const onTime = list.filter((s) => s === 'on_time').length;
  const late = list.filter((s) => s === 'late').length;
  return { onTime, late, pending: list.length - onTime - late, pct: pct(onTime, onTime + late) };
}

/**
 * Shelf stock turns: pieces sold off the shelf ÷ the average of the stock at
 * the start and at the end of the period. Null when there was no stock to turn.
 */
export function stockTurns(soldPieces: number, openingStock: number, closingStock: number): number | null {
  const average = (Math.max(0, openingStock) + Math.max(0, closingStock)) / 2;
  return average > 0 ? round2(soldPieces / average) : null;
}

/** Printer use: busy hours ÷ available hours, as a percentage. */
export const usePct = (busyHours: number, availableHours: number) => pct(busyHours, availableHours);

/* ---------- report table and CSV ---------- */

export type ColumnType = 'text' | 'number' | 'money' | 'pct' | 'date' | 'days' | 'kg' | 'hours';
export interface Column {
  key: string;
  label: string;
  type: ColumnType;
}
export type Cell = string | number | null;
export interface Table {
  columns: Column[];
  rows: Record<string, Cell>[];
}

/**
 * A report table as CSV that opens in Excel: a UTF-8 BOM, CRLF lines, quotes
 * doubled, and text that Excel would run as a formula defused (see `csvCell`).
 */
export function tableCsv(table: Table): string {
  return toCsv([table.columns.map((c) => c.label), ...table.rows.map((r) => table.columns.map((c) => r[c.key] ?? null))]);
}
