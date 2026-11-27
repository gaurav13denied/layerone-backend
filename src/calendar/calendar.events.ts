import { addMinutes, atMinutes, dayKey, duration, hhmm, minutesOfDay, parseHHmm } from './calendar.time.js';

/**
 * The printer calendar, computed from live printer status. Pure: no database,
 * no clock. Everything depends on the `now` passed in, so it can be tested
 * with fixed times. Nothing here is stored (the events follow the printers).
 */

export const CALENDAR_DEFAULTS = { reminderMinutes: 10, eventMinutes: 15, eveningReminderAt: '20:30' } as const;
/** Spec: "Each printer with a run of 8 hours or more". */
export const LONG_RUN_MINUTES = 8 * 60;
/** Used only when a farm has no location record at all. */
const FALLBACK_HOURS = { opensAt: '09:00', closesAt: '21:00' };

export type EventKind = 'finish' | 'waiting' | 'idle' | 'failed' | 'evening';

export interface PrinterInput {
  id: string;
  name: string;
  /** Free text; may or may not be the name of a location. */
  location?: string;
  active?: boolean;
  status?: {
    state?: string;
    percent?: number;
    minutesLeft?: number;
    jobName?: string;
    updatedAt?: Date | string | null;
  } | null;
}
export interface LocationInput {
  id: string;
  name: string;
  opensAt: string;
  closesAt: string;
  isDefault?: boolean;
  active?: boolean;
}
export interface SettingsInput {
  reminderMinutes: number;
  eventMinutes: number;
  eveningReminderAt: string;
  /** Location ids to include; empty means all. */
  locations: string[];
}
/** Supplied by the weekly plan (a later sprint). Unknown is null, never invented. */
export interface NextJob {
  /** e.g. "Ring Stand ×12" */
  label: string;
  /** Print time of that job in minutes, when the plan knows it. */
  minutes?: number | null;
  orderRef?: string;
  filament?: string;
}

export interface LongRun {
  printerId: string;
  printer: string;
  /** "overnight": already printing with 8+ hours left. "start": a next job of 8+ hours to start before leaving. */
  type: 'overnight' | 'start';
  jobName: string;
  minutes: number;
  /** Only for runs already printing. */
  finishAt: Date | null;
}

export interface CalendarEvent {
  /** Stable per printer + kind, so a calendar app moves the event instead of duplicating it. */
  id: string;
  kind: EventKind;
  printerId: string | null;
  printer: string;
  /** Shown name of where the printer is. */
  location: string;
  locationId: string | null;
  title: string;
  /** Detail lines, most important first. */
  details: string[];
  /** Where the event sits in the agenda. */
  start: Date;
  end: Date;
  /** Farm-local day and clock time of `start`. */
  day: string;
  time: string;
  /** When the plate actually finishes / finished; null for idle, failed and evening. */
  finishAt: Date | null;
  afterHours: boolean;
  /** One line worth highlighting (after hours, paused, overdue, waiting). */
  note: string;
  jobName: string;
  percent: number | null;
  minutesLeft: number | null;
  minutesWaiting: number | null;
  paused: boolean;
  /** The printer's estimate has passed and it has not reported since. */
  overdue: boolean;
  needsAttention: boolean;
  nextJob: NextJob | null;
  /** Minutes before `start` to remind; 0 for none. */
  reminderMinutes: number;
  longRuns: LongRun[];
}

export interface TimelineRow {
  printerId: string;
  printer: string;
  location: string;
  state: string;
  jobName: string;
  percent: number;
  opensMin: number;
  closesMin: number;
  /** Today's bar in minutes since farm-local midnight; null when there is nothing to draw. */
  fromMin: number | null;
  toMin: number | null;
  /** The run goes on past midnight. */
  continues: boolean;
  finishAt: Date | null;
}

export interface CalendarResult {
  now: Date;
  today: string;
  tomorrow: string;
  nowMin: number;
  events: CalendarEvent[];
  timeline: TimelineRow[];
  counts: { printers: number; printing: number; paused: number; harvest: number; idle: number; failed: number; offline: number };
  kpis: {
    finishingToday: number;
    readyToHarvest: number;
    idleNow: number;
    failedNow: number;
    nextFinish: { printerId: string; printer: string; at: Date; inMinutes: number } | null;
  };
}

interface Hours { id: string | null; name: string; opensMin: number; closesMin: number; matched: boolean }

/** A printer's working hours: its own location by name (any letter case), else the farm's default location. */
export function hoursFor(printerLocation: string | undefined, locations: LocationInput[]): Hours {
  const wanted = (printerLocation ?? '').trim().toLowerCase();
  const match = wanted ? locations.find((l) => l.name.trim().toLowerCase() === wanted) : undefined;
  const loc = match ?? locations.find((l) => l.isDefault) ?? locations[0];
  const opens = parseHHmm(loc?.opensAt) ?? parseHHmm(FALLBACK_HOURS.opensAt)!;
  const closes = parseHHmm(loc?.closesAt) ?? parseHHmm(FALLBACK_HOURS.closesAt)!;
  return { id: loc?.id ?? null, name: loc?.name ?? '', opensMin: opens, closesMin: closes, matched: !!match };
}

/**
 * Where a finish belongs in the agenda. Inside working hours: at the finish.
 * Outside: at the next opening time (the same morning when it finishes before
 * opening, the next morning when it finishes after closing).
 */
export function shiftToWorkingHours(finishAt: Date, opensMin: number, closesMin: number): { at: Date; afterHours: boolean } {
  // hours that do not form a day window (same or reversed times) mean "always staffed"
  if (opensMin >= closesMin) return { at: finishAt, afterHours: false };
  const m = minutesOfDay(finishAt);
  if (m >= opensMin && m <= closesMin) return { at: finishAt, afterHours: false };
  return { at: atMinutes(finishAt, opensMin, m < opensMin ? 0 : 1), afterHours: true };
}

const toDate = (v: Date | string | null | undefined): Date | null => {
  if (!v) return null;
  const d = v instanceof Date ? v : new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
};
const wholeMinutes = (ms: number) => Math.max(0, Math.floor(ms / 60_000));
const nextText = (n: NextJob | null) => (n ? n.label : '—');

export function buildCalendar(input: {
  printers: PrinterInput[];
  locations: LocationInput[];
  settings?: Partial<SettingsInput>;
  now: Date;
  /** printerId -> next job. Missing or null means unknown. */
  nextJobs?: Record<string, NextJob | null | undefined>;
}): CalendarResult {
  const { now, locations } = input;
  const settings: SettingsInput = {
    reminderMinutes: input.settings?.reminderMinutes ?? CALENDAR_DEFAULTS.reminderMinutes,
    eventMinutes: input.settings?.eventMinutes ?? CALENDAR_DEFAULTS.eventMinutes,
    eveningReminderAt: input.settings?.eveningReminderAt ?? CALENDAR_DEFAULTS.eveningReminderAt,
    locations: input.settings?.locations ?? [],
  };
  const len = settings.eventMinutes;
  const only = new Set(settings.locations);

  const events: CalendarEvent[] = [];
  const timeline: TimelineRow[] = [];
  const longRuns: LongRun[] = [];
  const counts = { printers: 0, printing: 0, paused: 0, harvest: 0, idle: 0, failed: 0, offline: 0 };
  const today = dayKey(now);
  const nowMin = minutesOfDay(now);

  const printers = input.printers
    .filter((p) => p.active !== false)
    .map((p) => ({ p, hours: hoursFor(p.location, locations) }))
    .filter(({ hours }) => !only.size || (hours.id !== null && only.has(hours.id)))
    .sort((a, b) => a.p.name.localeCompare(b.p.name, 'en', { numeric: true }));

  for (const { p, hours } of printers) {
    const state = p.status?.state ?? 'idle';
    const updatedAt = toDate(p.status?.updatedAt);
    const jobName = (p.status?.jobName ?? '').trim();
    const percent = Math.round(p.status?.percent ?? 0);
    const next = input.nextJobs?.[p.id] ?? null;
    const place = (p.location ?? '').trim() || hours.name;
    counts.printers++;
    if (state in counts) counts[state as 'printing']++;

    const base = {
      printerId: p.id, printer: p.name, location: place, locationId: hours.id, jobName,
      afterHours: false, note: '', percent: null as number | null, minutesLeft: null as number | null,
      minutesWaiting: null as number | null, paused: false, overdue: false, needsAttention: false,
      nextJob: next, reminderMinutes: 0, longRuns: [] as LongRun[], finishAt: null as Date | null,
    };
    const nextLines = () => {
      const lines = [`Next: ${nextText(next)}`];
      if (next?.orderRef) lines.push(`For order: ${next.orderRef}`);
      if (next?.filament) lines.push(`Filament to load: ${next.filament}`);
      return lines;
    };
    const placeLine = place ? [`Location: ${place}`] : [];
    const row: TimelineRow = {
      printerId: p.id, printer: p.name, location: place, state, jobName, percent,
      opensMin: hours.opensMin, closesMin: hours.closesMin, fromMin: null, toMin: null, continues: false, finishAt: null,
    };

    if (state === 'printing' || state === 'paused') {
      const paused = state === 'paused';
      const left = Math.max(0, p.status?.minutesLeft ?? 0);
      // a paused print is not counting down: its time left starts from now
      const estimate = addMinutes(paused ? now : updatedAt ?? now, left);
      const overdue = !paused && estimate.getTime() < now.getTime();
      const finishAt = overdue ? now : estimate;
      const remaining = wholeMinutes(finishAt.getTime() - now.getTime());
      const shown = shiftToWorkingHours(finishAt, hours.opensMin, hours.closesMin);
      const note = shown.afterHours
        ? `Finishes ${hhmm(finishAt)} after hours · first thing in the morning`
        : paused
          ? 'Paused · the finish time moves when it resumes'
          : overdue
            ? `Was due ${hhmm(estimate)} · waiting for the printer to report`
            : '';
      events.push({
        ...base,
        id: `finish-${p.id}`,
        kind: 'finish',
        title: `${p.name} done · next ${nextText(next)}`,
        details: [
          ...placeLine,
          `On the plate: ${jobName || 'not reported'}`,
          `${percent}% done${paused ? ' (paused)' : ''}`,
          ...nextLines(),
          ...(note ? [note] : []),
        ],
        start: shown.at,
        end: addMinutes(shown.at, len),
        day: dayKey(shown.at),
        time: hhmm(shown.at),
        finishAt,
        afterHours: shown.afterHours,
        note,
        percent,
        minutesLeft: remaining,
        paused,
        overdue,
        needsAttention: paused || overdue,
        reminderMinutes: settings.reminderMinutes,
      });
      row.fromMin = nowMin;
      row.continues = dayKey(finishAt) !== today;
      row.toMin = row.continues ? 1440 : minutesOfDay(finishAt);
      row.finishAt = finishAt;
      if (!paused && remaining >= LONG_RUN_MINUTES) {
        longRuns.push({ printerId: p.id, printer: p.name, type: 'overnight', jobName, minutes: remaining, finishAt });
      }
    } else if (state === 'harvest') {
      const finishedAt = updatedAt && updatedAt.getTime() <= now.getTime() ? updatedAt : now;
      const waiting = wholeMinutes(now.getTime() - finishedAt.getTime());
      const note = `Waiting ${duration(waiting)} to be harvested`;
      events.push({
        ...base,
        id: `waiting-${p.id}`,
        kind: 'waiting',
        title: `${p.name} done · next ${nextText(next)}`,
        details: [...placeLine, `On the plate: ${jobName || 'not reported'}`, note, ...nextLines()],
        start: finishedAt,
        end: addMinutes(finishedAt, len),
        day: dayKey(finishedAt),
        time: hhmm(finishedAt),
        finishAt: finishedAt,
        note,
        percent: 100,
        minutesWaiting: waiting,
        needsAttention: true,
      });
      row.fromMin = dayKey(finishedAt) === today ? minutesOfDay(finishedAt) : 0;
      row.toMin = nowMin;
      row.finishAt = finishedAt;
    } else if (state === 'idle') {
      events.push({
        ...base,
        id: `idle-${p.id}`,
        kind: 'idle',
        jobName: '',
        title: next ? `${p.name} idle · start ${next.label}` : `${p.name} idle`,
        details: [...placeLine, 'Free printer, nothing running', ...nextLines()],
        start: now,
        end: addMinutes(now, len),
        day: today,
        time: hhmm(now),
      });
    } else if (state === 'failed') {
      const note = 'Print failed · check the printer and clear the plate';
      events.push({
        ...base,
        id: `failed-${p.id}`,
        kind: 'failed',
        title: `${p.name} failed`,
        details: [...placeLine, ...(jobName ? [`On the plate: ${jobName}`] : []), note, ...nextLines()],
        start: now,
        end: addMinutes(now, len),
        day: today,
        time: hhmm(now),
        note,
        needsAttention: true,
      });
    }
    // offline printers report nothing, so they have no event; they are counted above

    if (next && (next.minutes ?? 0) >= LONG_RUN_MINUTES && state !== 'offline') {
      longRuns.push({ printerId: p.id, printer: p.name, type: 'start', jobName: next.label, minutes: Math.round(next.minutes!), finishAt: null });
    }
    timeline.push(row);
  }

  // Evening reminder: today's until it is over, then tomorrow's. Only for a farm with printers.
  const eveningMin = parseHHmm(settings.eveningReminderAt) ?? parseHHmm(CALENDAR_DEFAULTS.eveningReminderAt)!;
  if (counts.printers) {
    let start = atMinutes(now, eveningMin);
    if (addMinutes(start, len).getTime() <= now.getTime()) start = atMinutes(now, eveningMin, 1);
    const lines = longRuns.map((r) =>
      r.type === 'overnight'
        ? `${r.printer} · ${r.jobName || 'current job'} · ${duration(r.minutes)} left · runs overnight, finishes ${hhmm(r.finishAt!)}`
        : `${r.printer} · start ${r.jobName} · ${duration(r.minutes)}`,
    );
    events.push({
      id: `evening-${dayKey(start)}`,
      kind: 'evening',
      printerId: null,
      printer: '',
      location: '',
      locationId: null,
      title: 'Start long runs before you leave',
      details: lines.length ? lines : ['No runs of 8 hours or more are known right now.'],
      start,
      end: addMinutes(start, len),
      day: dayKey(start),
      time: hhmm(start),
      finishAt: null,
      afterHours: false,
      note: '',
      jobName: '',
      percent: null,
      minutesLeft: null,
      minutesWaiting: null,
      paused: false,
      overdue: false,
      needsAttention: false,
      nextJob: null,
      reminderMinutes: 0,
      longRuns,
    });
  }

  const order: Record<EventKind, number> = { failed: 0, waiting: 1, idle: 2, finish: 3, evening: 4 };
  events.sort(
    (a, b) => a.start.getTime() - b.start.getTime() || order[a.kind] - order[b.kind] || a.printer.localeCompare(b.printer, 'en', { numeric: true }),
  );

  // Running prints only: a paused print has no dependable finish time.
  const running = events
    .filter((e) => e.kind === 'finish' && !e.paused && e.finishAt)
    .sort((a, b) => a.finishAt!.getTime() - b.finishAt!.getTime());
  const first = running[0];

  return {
    now,
    today,
    tomorrow: dayKey(atMinutes(now, 0, 1)),
    nowMin,
    events,
    timeline,
    counts,
    kpis: {
      finishingToday: running.filter((e) => dayKey(e.finishAt!) === today).length,
      readyToHarvest: counts.harvest,
      idleNow: counts.idle,
      failedNow: counts.failed,
      nextFinish: first
        ? { printerId: first.printerId!, printer: first.printer, at: first.finishAt!, inMinutes: first.minutesLeft ?? 0 }
        : null,
    },
  };
}
