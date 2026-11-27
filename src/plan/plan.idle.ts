/**
 * Printer idle time, worked out from what the job watcher actually saw. Pure:
 * no database and no clock, so every rule is unit-tested.
 *
 * The rules:
 *  - Only time inside the location's working hours counts.
 *  - The time between two looks belongs to what the earlier look saw.
 *  - If the two looks are further apart than MAX_GAP_SECONDS (the server was
 *    asleep or restarting), nothing is recorded: time nobody watched is never
 *    invented. The same for a live printer whose status has gone stale.
 *  - Offline time is not idle, and does not count as observed.
 */

/** Two looks further apart than this say nothing about the time between them. */
export const MAX_GAP_SECONDS = 5 * 60;
/** While nothing changes, the watcher saves this often (not at every look), to spare the database. */
export const FLUSH_SECONDS = 2 * 60;
/** A live printer's status older than this is no longer believed (the app shows it as stale too). */
export const STALE_STATUS_MINUTES = 15;

/** The three kinds of idle time, which are also saved as periods. */
export const IDLE_KINDS = ['harvest_wait', 'idle_planned', 'idle_unplanned'] as const;
export type IdleKind = (typeof IDLE_KINDS)[number];

/** What a printer was doing. `unknown` = not observed. */
export type WatchMode = IdleKind | 'busy' | 'failed' | 'offline' | 'unknown';

export interface Look {
  state: string;
  /** True for a printer whose state is tapped by hand: it stays true until the next tap. */
  manual: boolean;
  statusAt: Date | null;
  /** The published plan for this week still has work for this printer. */
  workPlanned: boolean;
  /** The last finished plate has been confirmed in the app, even if the printer still says "finished". */
  plateCleared: boolean;
}

export function modeOf(look: Look, now: Date): WatchMode {
  const { state } = look;
  if (!look.manual && (!look.statusAt || now.getTime() - look.statusAt.getTime() > STALE_STATUS_MINUTES * 60_000)) {
    return state === 'offline' ? 'offline' : 'unknown';
  }
  if (state === 'printing' || state === 'paused') return 'busy';
  if (state === 'offline') return 'offline';
  if (state === 'failed') return 'failed';
  const free: WatchMode = look.workPlanned ? 'idle_planned' : 'idle_unplanned';
  // A finished Bambu print keeps saying "finished" after the plate is cleared: then the printer is simply free.
  if (state === 'harvest') return look.plateCleared ? free : 'harvest_wait';
  if (state === 'idle') return free;
  return 'unknown';
}

export interface Cursor {
  observedAt: Date;
  mode: WatchMode;
}
export interface Span {
  from: Date;
  to: Date;
}
export interface Step {
  /** False = nothing to save yet: keep the old cursor. */
  save: boolean;
  /** The stretch that was observed, with what the printer was doing in it; null if none. */
  observed: (Span & { mode: Exclude<WatchMode, 'unknown'> }) | null;
}

/** One look at one printer, after the previous saved one. */
export function observe(prev: Cursor | null, mode: WatchMode, now: Date, maxGap = MAX_GAP_SECONDS, flush = FLUSH_SECONDS): Step {
  if (!prev) return { save: true, observed: null };
  const seconds = (now.getTime() - prev.observedAt.getTime()) / 1000;
  // time running backwards, or a hole too long to vouch for: start again from here
  if (seconds <= 0 || seconds > maxGap) return { save: true, observed: null };
  if (mode === prev.mode && seconds < flush) return { save: false, observed: null };
  if (prev.mode === 'unknown') return { save: true, observed: null };
  return { save: true, observed: { from: prev.observedAt, to: now, mode: prev.mode } };
}

/* ---------- working hours ---------- */

const DAY = 86_400_000;
const formats = new Map<string, Intl.DateTimeFormat>();
function partsIn(at: Date, tz: string) {
  let f = formats.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
    });
    formats.set(tz, f);
  }
  const p: Record<string, number> = {};
  for (const part of f.formatToParts(at)) if (part.type !== 'literal') p[part.type] = Number(part.value);
  return p;
}
/** "YYYY-MM-DD" of an instant in the zone. */
export function dayIn(at: Date, tz: string): string {
  const p = partsIn(at, tz);
  return `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
}
/** The instant at which the zone's clock shows `day` + `minutes` after midnight. */
export function instantAt(day: string, minutes: number, tz: string): Date {
  const wall = Date.parse(`${day}T00:00:00Z`) + minutes * 60_000;
  const offset = (at: number) => {
    const p = partsIn(new Date(at), tz);
    return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(at / 1000) * 1000;
  };
  const first = wall - offset(wall);
  return new Date(wall - offset(first));
}
const nextDay = (day: string, n = 1) => new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);

const minutesOf = (hhmm: string, fallback: number) => {
  const m = /^(\d{1,2}):(\d{2})$/.exec(hhmm ?? '');
  const n = m ? Number(m[1]) * 60 + Number(m[2]) : NaN;
  return Number.isFinite(n) && n >= 0 && n <= 24 * 60 ? n : fallback;
};

export interface Hours {
  opensAt: string;
  closesAt: string;
}
/** The farm's default when a printer has no location (the Location schema's own defaults). */
export const DEFAULT_HOURS: Hours = { opensAt: '09:00', closesAt: '21:00' };

export interface DaySpan extends Span {
  /** The calendar day, in the farm's zone, this piece belongs to. */
  day: string;
}

/**
 * The parts of [from, to] that fall inside working hours, cut at midnight.
 * Same opening and closing time = open all day; closing before opening = a
 * shift that runs past midnight.
 */
export function workingSpans(from: Date, to: Date, hours: Hours, tz: string): DaySpan[] {
  if (!(to.getTime() > from.getTime())) return [];
  const opens = minutesOf(hours.opensAt, 9 * 60);
  const closes = minutesOf(hours.closesAt, 21 * 60);
  const windows: [number, number][] =
    opens === closes ? [[0, 1440]] : closes > opens ? [[opens, closes]] : [[0, closes], [opens, 1440]];
  const out: DaySpan[] = [];
  const last = dayIn(to, tz);
  for (let day = dayIn(from, tz); day <= last; day = nextDay(day)) {
    for (const [a, b] of windows) {
      const start = Math.max(from.getTime(), instantAt(day, a, tz).getTime());
      const end = Math.min(to.getTime(), instantAt(day, b, tz).getTime());
      if (end > start) out.push({ day, from: new Date(start), to: new Date(end) });
    }
  }
  return out;
}

export const secondsOf = (spans: Span[]) => spans.reduce((s, x) => s + (x.to.getTime() - x.from.getTime()) / 1000, 0);

/* ---------- what a day adds up to ---------- */

/** Seconds inside working hours, per printer and day. */
export interface DayCounters {
  busySec: number;
  harvestWaitSec: number;
  idlePlannedSec: number;
  idleUnplannedSec: number;
  failedSec: number;
  offlineSec: number;
}
export const COUNTER: Record<Exclude<WatchMode, 'unknown'>, keyof DayCounters> = {
  busy: 'busySec',
  harvest_wait: 'harvestWaitSec',
  idle_planned: 'idlePlannedSec',
  idle_unplanned: 'idleUnplannedSec',
  failed: 'failedSec',
  offline: 'offlineSec',
};

export interface IdleFigures {
  /** All idle time: waiting to be harvested + free with work planned + free with nothing planned. */
  idleHours: number | null;
  waitingToHarvestHours: number | null;
  idleWorkPlannedHours: number | null;
  idleNothingPlannedHours: number | null;
  /** Working hours in which the printer's state was known (offline is not). */
  observedHours: number;
  offlineHours: number;
  /** Working hours there were in the period, up to now. */
  workingHours: number;
  /** observed ÷ working; null when there were no working hours. */
  observedPct: number | null;
}

const h = (seconds: number) => Math.round(seconds / 360) / 10;

/**
 * Adds up day counters. With nothing observed the idle figures are null, not
 * zero: "no idle time" and "nobody was watching" are different answers.
 */
export function idleFigures(days: Partial<DayCounters>[], workingSec: number): IdleFigures {
  const t = (k: keyof DayCounters) => days.reduce((s, d) => s + (d[k] ?? 0), 0);
  const wait = t('harvestWaitSec');
  const planned = t('idlePlannedSec');
  const unplanned = t('idleUnplannedSec');
  const observed = t('busySec') + wait + planned + unplanned + t('failedSec');
  const seen = observed > 0;
  return {
    idleHours: seen ? h(wait + planned + unplanned) : null,
    waitingToHarvestHours: seen ? h(wait) : null,
    idleWorkPlannedHours: seen ? h(planned) : null,
    idleNothingPlannedHours: seen ? h(unplanned) : null,
    observedHours: h(observed),
    offlineHours: h(t('offlineSec')),
    workingHours: h(workingSec),
    observedPct: workingSec > 0 ? Math.min(100, Math.round((observed / workingSec) * 1000) / 10) : null,
  };
}
