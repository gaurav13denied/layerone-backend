/**
 * Farm clock. Working hours and the evening reminder are read in the farm's
 * zone, never the server's. India has one zone and no daylight saving, so a
 * fixed offset is exact for Asia/Kolkata.
 */
export const FARM_TIME_ZONE = 'Asia/Kolkata';
export const FARM_UTC_OFFSET_MINUTES = 330;

const MIN = 60_000;
const DAY_MIN = 1440;
const pad = (n: number) => String(n).padStart(2, '0');

/** A Date whose UTC fields read as the farm's wall clock. Only for reading fields. */
const wall = (d: Date) => new Date(d.getTime() + FARM_UTC_OFFSET_MINUTES * MIN);

/** Farm-local calendar day, "YYYY-MM-DD". */
export function dayKey(d: Date): string {
  const w = wall(d);
  return `${w.getUTCFullYear()}-${pad(w.getUTCMonth() + 1)}-${pad(w.getUTCDate())}`;
}

/** Minutes since farm-local midnight, 0..1439. */
export function minutesOfDay(d: Date): number {
  const w = wall(d);
  return w.getUTCHours() * 60 + w.getUTCMinutes();
}

/** Farm-local clock time, "HH:mm". */
export function hhmm(d: Date): string {
  const m = minutesOfDay(d);
  return `${pad(Math.floor(m / 60))}:${pad(m % 60)}`;
}

/** The instant of farm-local midnight on the day `d` falls in. */
export function startOfDay(d: Date): Date {
  const w = wall(d);
  return new Date(Date.UTC(w.getUTCFullYear(), w.getUTCMonth(), w.getUTCDate()) - FARM_UTC_OFFSET_MINUTES * MIN);
}

/** The instant `minutes` after farm-local midnight, `plusDays` days after the day of `d`. */
export function atMinutes(d: Date, minutes: number, plusDays = 0): Date {
  return new Date(startOfDay(d).getTime() + (plusDays * DAY_MIN + minutes) * MIN);
}

export const addMinutes = (d: Date, minutes: number) => new Date(d.getTime() + minutes * MIN);

/** "HH:mm" -> minutes since midnight; null when it is not a clock time. */
export function parseHHmm(s: string | undefined | null): number | null {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(s ?? '');
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}

/** 560 -> "9h 20m", 45 -> "45m". */
export function duration(minutes: number): string {
  const m = Math.max(0, Math.round(minutes));
  return m >= 60 ? `${Math.floor(m / 60)}h ${pad(m % 60)}m` : `${m}m`;
}
