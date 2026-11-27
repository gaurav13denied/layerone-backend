/**
 * Pure helpers for the print-job log: turning a printer's status changes into
 * job events, and guessing the catalog item from a file name. No database and
 * no clock, so every sequence is unit-tested.
 */

/** An open job whose printer has shown idle or been offline this long has ended; how is unknown. */
export const UNKNOWN_AFTER_MINUTES = 120;

export interface Seen {
  state: string;
  percent: number;
  jobName: string;
  /** A job is open: it started and no end has been seen. */
  jobOpen: boolean;
  startedAt: Date | null;
  /** Since when the printer of an open job has shown idle or offline. */
  awaySince: Date | null;
}
export interface Status {
  state: string;
  percent: number;
  jobName: string;
}
export type JobEvent =
  | { type: 'start'; at: Date; jobName: string }
  | { type: 'done'; at: Date; minutes: number }
  | { type: 'failed'; at: Date; minutes: number; stoppedAtPct: number }
  /** The job ended while nobody could see how: no result is guessed. */
  | { type: 'unknown'; at: Date; minutes: number; stoppedAtPct: number };

const RUNNING = ['printing', 'paused'];
const minutesBetween = (from: Date | null, to: Date) => (from ? Math.max(0, Math.round((to.getTime() - from.getTime()) / 60_000)) : 0);

/**
 * One step of the watcher: what was last seen + what the printer says now
 * -> the job events that happened and the new "last seen".
 *
 *  idle / harvest / failed / offline -> printing   a job started
 *  printing -> harvest                              finished (done)
 *  printing -> failed                               failed, at the last percent seen
 *  printing -> idle, or offline for a long time     ended, result unknown
 */
export function transition(
  prev: Seen | null,
  cur: Status,
  now: Date,
  unknownAfterMinutes = UNKNOWN_AFTER_MINUTES,
): { events: JobEvent[]; next: Seen } {
  const events: JobEvent[] = [];
  const running = RUNNING.includes(cur.state);
  const next: Seen = {
    state: cur.state,
    percent: cur.percent,
    jobName: cur.jobName,
    jobOpen: prev?.jobOpen ?? false,
    startedAt: prev?.startedAt ?? null,
    awaySince: prev?.awaySince ?? null,
  };
  const start = () => {
    events.push({ type: 'start', at: now, jobName: cur.jobName });
    next.jobOpen = true;
    next.startedAt = now;
    next.awaySince = null;
  };
  const close = () => {
    next.jobOpen = false;
    next.startedAt = null;
    next.awaySince = null;
  };
  const lastPct = prev?.percent ?? 0;

  if (!prev?.jobOpen) {
    if (running) start();
    return { events, next };
  }

  // a job is open
  const minutes = minutesBetween(prev.startedAt, now);
  if (running) {
    const cameBackFromIdle = prev.state === 'idle';
    const otherFile = !!cur.jobName && !!prev.jobName && cur.jobName !== prev.jobName;
    if (cameBackFromIdle || otherFile) {
      // the old job ended unseen and a new one is running
      const endedAt = prev.awaySince ?? now;
      events.push({ type: 'unknown', at: endedAt, minutes: minutesBetween(prev.startedAt, endedAt), stoppedAtPct: lastPct });
      start();
    } else {
      next.awaySince = null; // back from offline, same job
      if (!cur.jobName) next.jobName = prev.jobName;
    }
    return { events, next };
  }
  // while the printer is away its own percent is not trustworthy: keep the last one seen printing
  if (cur.state === 'harvest') {
    events.push({ type: 'done', at: now, minutes });
    close();
  } else if (cur.state === 'failed') {
    events.push({ type: 'failed', at: now, minutes, stoppedAtPct: RUNNING.includes(prev.state) ? lastPct : prev.percent });
    close();
  } else {
    // idle or offline
    const awaySince = prev.awaySince ?? now;
    next.percent = lastPct;
    next.jobName = prev.jobName || cur.jobName;
    if (minutesBetween(awaySince, now) >= unknownAfterMinutes) {
      events.push({ type: 'unknown', at: awaySince, minutes: minutesBetween(prev.startedAt, awaySince), stoppedAtPct: lastPct });
      close();
    } else {
      next.awaySince = awaySince;
    }
  }
  return { events, next };
}

/* ---------- file names ---------- */

/** Lower-case letters and digits only: "Ring Stand" and "ringstand_new" both contain "ringstand". */
export const squash = (s: string) => s.toLowerCase().replace(/\.(gcode|3mf|bgcode|gco)\b/g, '').replace(/[^a-z0-9]+/g, '');
/** How a job name is stored on a link. */
export const linkKey = (jobName: string) => jobName.trim().toLowerCase();

/** "ringstand_new_x12" -> 12; null when the name carries no count. */
export function piecesFromName(jobName: string): number | null {
  // "×12" (a multiplication sign) is read like "x12"
  const name = jobName.replace(/\.(gcode|3mf|bgcode|gco)$/i, '').replace(/×/g, ' x');
  const m = /(?:^|[^a-z0-9])x(\d{1,4})(?![a-z0-9])/i.exec(name) ?? /(?:^|[^a-z0-9])(\d{1,4})x(?![a-z0-9])/i.exec(name);
  const n = m ? Number(m[1]) : NaN;
  return Number.isInteger(n) && n > 0 ? n : null;
}

export interface CatalogItem {
  id: string;
  name: string;
  variants: string[];
  aliases: string[];
}

/**
 * Best guess of the catalog item behind a file name: the item whose name or
 * alias (separators stripped, case ignored) appears in the file name, longest
 * match first. A variant is picked when its name is in the file name too.
 */
export function guessItem(jobName: string, catalog: CatalogItem[]): { itemId: string; variant: string } | null {
  const hay = squash(jobName);
  if (!hay) return null;
  let best: { item: CatalogItem; len: number } | null = null;
  for (const item of catalog) {
    for (const label of [item.name, ...item.aliases]) {
      const needle = squash(label);
      if (needle.length >= 3 && hay.includes(needle) && (!best || needle.length > best.len)) best = { item, len: needle.length };
    }
  }
  if (!best) return null;
  const variant =
    best.item.variants
      .filter((v) => squash(v).length >= 2 && hay.includes(squash(v)))
      .sort((a, b) => b.length - a.length)[0] ?? '';
  return { itemId: best.item.id, variant };
}
