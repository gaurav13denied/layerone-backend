import type { CalendarEvent } from './calendar.events.js';

/**
 * Decides what to change in the farm's Google calendar. Pure: no database, no
 * network, no clock.
 *
 * A "slot" is one thing on the calendar:
 *   plate:<printer>   the plate that is printing, then waiting to be harvested
 *                     (one Google event that changes, never two)
 *   idle:<printer>    a free printer that has work planned
 *   evening:<date>    "Start long runs before you leave"
 */

/** Spec "Rate limits": an event moves only when the time changes by 5 minutes or more. */
export const MOVE_THRESHOLD_MS = 5 * 60_000;
/** A new plate shows as the progress going backwards by more than this. */
const NEW_PLATE_DROP = 5;

export interface SyncRecord {
  slot: string;
  googleId: string;
  kind: string;
  startMs: number;
  jobName: string;
  percent: number;
  afterHours: boolean;
  /** What was last written to Google; '' means "not confirmed there yet". */
  signature: string;
}

export interface EventBody {
  summary: string;
  description: string;
  location: string;
  start: { dateTime: string; timeZone: string };
  end: { dateTime: string; timeZone: string };
  /** Free time: a printer finishing must not make a person look busy. */
  transparency: 'transparent';
  status: 'confirmed';
  reminders: { useDefault: false; overrides: { method: 'popup'; minutes: number }[] };
  colorId?: string;
}

export type SyncOp =
  | { type: 'create'; record: SyncRecord; body: EventBody }
  | { type: 'update'; record: SyncRecord; body: EventBody }
  | { type: 'delete'; record: SyncRecord };

export interface SyncPlan {
  /** Deletes come first, so a replaced plate never shows twice. */
  ops: SyncOp[];
  /** Records that stay as they are on Google (their bookkeeping may be newer). */
  keep: SyncRecord[];
}

export interface PlanInput {
  records: SyncRecord[];
  events: CalendarEvent[];
  /** printer id -> its state now. A printer that is not shown is missing. */
  states: Record<string, string>;
  now: Date;
  eventMinutes: number;
  timeZone: string;
  /** Location ids in a fixed order; colours are used only with more than one. */
  locationIds: string[];
  newId: () => string;
}

/** Google's event colour ids that stay readable. */
const COLOURS = ['9', '10', '6', '3', '7', '5', '4', '2', '1', '11', '8'];

export function slotOf(e: CalendarEvent): string | null {
  if (e.kind === 'finish' || e.kind === 'waiting') return `plate:${e.printerId}`;
  // Spec "Idle with work planned": a free printer with nothing to start is not a calendar event
  if (e.kind === 'idle') return e.nextJob ? `idle:${e.printerId}` : null;
  if (e.kind === 'evening') return `evening:${e.day}`;
  // a failed print is removed from the calendar; the failure shows in the app
  return null;
}

/** Only what is worth a write. Progress and minutes waiting change constantly and are left out. */
function signatureOf(e: CalendarEvent, eventMinutes: number, colorId: string | undefined): string {
  return JSON.stringify([
    e.kind,
    e.title,
    e.jobName,
    e.location,
    e.paused,
    e.afterHours,
    e.reminderMinutes,
    eventMinutes,
    colorId ?? '',
    e.kind === 'evening' ? e.longRuns.map((r) => `${r.printerId}|${r.type}|${r.jobName}`) : '',
  ]);
}

function bodyOf(e: CalendarEvent, startMs: number, input: PlanInput, colorId: string | undefined): EventBody {
  const at = (ms: number) => ({ dateTime: new Date(ms).toISOString(), timeZone: input.timeZone });
  // the evening reminder rings at its own time; plate finishes ring ahead of time
  const overrides =
    e.kind === 'evening'
      ? [{ method: 'popup' as const, minutes: 0 }]
      : e.reminderMinutes > 0
        ? [{ method: 'popup' as const, minutes: e.reminderMinutes }]
        : [];
  return {
    summary: e.title,
    description: e.details.join('\n'),
    location: e.location,
    start: at(startMs),
    end: at(startMs + input.eventMinutes * 60_000),
    transparency: 'transparent',
    status: 'confirmed',
    reminders: { useDefault: false, overrides },
    ...(colorId ? { colorId } : {}),
  };
}

/** True when the plate on the printer is no longer the one this record was made for. */
function isNewPlate(old: SyncRecord, e: CalendarEvent): boolean {
  if (old.jobName && e.jobName && old.jobName !== e.jobName) return true;
  if (e.kind !== 'finish') return false;
  if (old.kind === 'waiting') return true;
  return (e.percent ?? 0) < old.percent - NEW_PLATE_DROP;
}

function startFor(old: SyncRecord, e: CalendarEvent): number {
  const wanted = e.start.getTime();
  // these do not move: "now" would drag them along on every pass
  if (e.kind === 'idle' || e.kind === 'evening') return old.startMs;
  if (e.kind === 'waiting') {
    // once waiting, the printer keeps reporting; the finish time stays where it was
    if (old.kind === 'waiting') return old.startMs;
    // an after-hours finish stays at opening time, where the morning team will see it
    if (old.afterHours) return old.startMs;
  }
  // no news from the printer is not a longer print
  if (e.overdue) return old.startMs;
  return Math.abs(wanted - old.startMs) >= MOVE_THRESHOLD_MS ? wanted : old.startMs;
}

export function planSync(input: PlanInput): SyncPlan {
  const deletes: SyncOp[] = [];
  const writes: SyncOp[] = [];
  const keep: SyncRecord[] = [];
  const now = input.now.getTime();
  const old = new Map(input.records.map((r) => [r.slot, r]));
  const colourOf = (locationId: string | null) => {
    if (input.locationIds.length < 2 || !locationId) return undefined;
    const i = input.locationIds.indexOf(locationId);
    return i < 0 ? undefined : COLOURS[i % COLOURS.length];
  };
  /** Gone from the app: a future event is wrong now, a past one is history and stays on Google. */
  const retire = (r: SyncRecord) => {
    if (r.startMs > now) deletes.push({ type: 'delete', record: r });
  };

  for (const e of input.events) {
    const slot = slotOf(e);
    if (!slot) continue;
    const colorId = colourOf(e.locationId);
    const signature = signatureOf(e, input.eventMinutes, colorId);
    let previous = old.get(slot);
    old.delete(slot);
    if (previous && slot.startsWith('plate:') && isNewPlate(previous, e)) {
      retire(previous);
      previous = undefined;
    }

    const bookkeeping = {
      slot,
      kind: e.kind,
      jobName: e.jobName,
      percent: e.percent ?? 0,
      afterHours: e.afterHours,
    };
    if (!previous) {
      const startMs = e.start.getTime();
      writes.push({
        type: 'create',
        record: { ...bookkeeping, googleId: input.newId(), startMs, signature },
        body: bodyOf(e, startMs, input, colorId),
      });
      continue;
    }

    const startMs = startFor(previous, e);
    const record: SyncRecord = {
      ...bookkeeping,
      // the morning slot is remembered after the print has finished
      afterHours: e.kind === 'waiting' ? previous.afterHours : e.afterHours,
      jobName: e.jobName || previous.jobName,
      googleId: previous.googleId,
      startMs,
      signature,
    };
    if (startMs !== previous.startMs || signature !== previous.signature) {
      writes.push({ type: 'update', record, body: bodyOf(e, startMs, input, colorId) });
    } else {
      keep.push(record);
    }
  }

  // what is on Google but no longer in the agenda
  for (const r of old.values()) {
    const [type, id] = r.slot.split(':');
    const state = type === 'evening' ? undefined : input.states[id];
    if (state === 'offline') keep.push(r); // unknown: leave it as it is
    else if (type === 'plate' && state === 'failed') deletes.push({ type: 'delete', record: r });
    else if (type === 'idle') deletes.push({ type: 'delete', record: r });
    else retire(r);
  }

  return { ops: [...deletes, ...writes], keep };
}
