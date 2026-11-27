import { describe, expect, it } from 'vitest';
import { type PrinterInput, buildCalendar } from './calendar.events.js';
import { type SyncRecord, planSync } from './calendar.google.plan.js';

const LOCATIONS = [{ id: 'loc1', name: 'Main', opensAt: '09:00', closesAt: '21:00', isDefault: true }];
/** India time, as the farm sees it. */
const at = (hhmm: string, day = 28) => new Date(`2026-11-${day}T${hhmm}:00+05:30`);

function printer(state: string, extra: Partial<NonNullable<PrinterInput['status']>> = {}, now = at('10:00')): PrinterInput {
  return { id: 'p1', name: 'U1-1', status: { state, percent: 20, minutesLeft: 120, jobName: 'Dragon', updatedAt: now, ...extra } };
}

/** Plans one pass and returns what Google would hold afterwards. */
function pass(
  records: SyncRecord[],
  printers: PrinterInput[],
  now: Date,
  options: { nextJobs?: Record<string, { label: string }>; locations?: typeof LOCATIONS; reminderMinutes?: number } = {},
) {
  const locations = options.locations ?? LOCATIONS;
  const result = buildCalendar({
    printers,
    locations,
    now,
    nextJobs: options.nextJobs,
    settings: { reminderMinutes: options.reminderMinutes ?? 10, eventMinutes: 15, eveningReminderAt: '20:30' },
  });
  let n = records.length;
  const plan = planSync({
    records,
    events: result.events,
    states: Object.fromEntries(result.timeline.map((r) => [r.printerId, r.state])),
    now,
    eventMinutes: 15,
    timeZone: 'Asia/Kolkata',
    locationIds: locations.map((l) => l.id),
    newId: () => `id${++n}-${now.getTime()}`,
  });
  const after = [...plan.keep, ...plan.ops.flatMap((o) => (o.type === 'delete' ? [] : [o.record]))];
  const ops = plan.ops.map((o) => `${o.type}:${o.record.slot.split(':')[0]}`).sort();
  return { plan, after, ops, plate: after.find((r) => r.slot === 'plate:p1') };
}

describe('Google calendar sync plan', () => {
  const first = () => pass([], [printer('printing')], at('10:00'));

  it('creates the finish with a popup reminder, and the evening reminder at its own time', () => {
    const { plan, ops, plate } = first();
    expect(ops).toEqual(['create:evening', 'create:plate']);
    expect(plate!.startMs).toBe(at('12:00').getTime());
    const bodies = plan.ops.flatMap((o) => (o.type === 'create' ? [o.body] : []));
    const finish = bodies.find((b) => b.summary.startsWith('U1-1'))!;
    expect(finish.reminders).toEqual({ useDefault: false, overrides: [{ method: 'popup', minutes: 10 }] });
    expect(finish.start).toEqual({ dateTime: at('12:00').toISOString(), timeZone: 'Asia/Kolkata' });
    expect(finish.end.dateTime).toBe(at('12:15').toISOString());
    expect(finish.transparency).toBe('transparent');
    expect(finish.colorId).toBeUndefined(); // one location: no colours
    const evening = bodies.find((b) => b.summary.startsWith('Start long runs'))!;
    expect(evening.reminders.overrides).toEqual([{ method: 'popup', minutes: 0 }]);
  });

  it('writes no reminder when the farm switched reminders off', () => {
    const { plan } = pass([], [printer('printing')], at('10:00'), { reminderMinutes: 0 });
    const finish = plan.ops.flatMap((o) => (o.type === 'create' && o.record.kind === 'finish' ? [o.body] : []))[0];
    expect(finish.reminders).toEqual({ useDefault: false, overrides: [] });
  });

  it('does nothing when only the progress changed, or the time moved under 5 minutes', () => {
    const { after } = first();
    const later = pass(after, [printer('printing', { percent: 40, minutesLeft: 94 }, at('10:30'))], at('10:30'));
    expect(later.ops).toEqual([]);
    expect(later.plate).toMatchObject({ startMs: at('12:00').getTime(), percent: 40 });
  });

  it('moves the same event when the finish moves 5 minutes or more', () => {
    const { after, plate } = first();
    const later = pass(after, [printer('printing', { percent: 40, minutesLeft: 95 }, at('10:30'))], at('10:30'));
    expect(later.ops).toEqual(['update:plate']);
    expect(later.plate).toMatchObject({ googleId: plate!.googleId, startMs: at('12:05').getTime() });
  });

  it('does not drag an overdue finish along while the printer is silent', () => {
    const { after } = first();
    const silent = pass(after, [printer('printing', {}, at('10:00'))], at('12:40'));
    expect(silent.plate!.startMs).toBe(at('12:00').getTime());
    expect(silent.plan.ops.filter((o) => o.record.slot === 'plate:p1')).toEqual([]);
  });

  it('turns the finish into "waiting" on the same event, which then stays put', () => {
    const { after, plate } = first();
    const done = pass(after, [printer('harvest', { percent: 100 }, at('12:01'))], at('12:01'));
    expect(done.ops).toEqual(['update:plate']);
    expect(done.plate).toMatchObject({ googleId: plate!.googleId, kind: 'waiting', startMs: at('12:00').getTime() });
    // the connector keeps reporting, which moves updatedAt
    const still = pass(done.after, [printer('harvest', { percent: 100 }, at('13:30'))], at('13:30'));
    expect(still.ops).toEqual([]);
    expect(still.plate!.startMs).toBe(at('12:00').getTime());
  });

  it('keeps an after-hours finish at opening time even after it has printed', () => {
    const night = pass([], [printer('printing', { minutesLeft: 240 }, at('22:00'))], at('22:00'));
    expect(night.plate).toMatchObject({ startMs: at('09:00', 29).getTime(), afterHours: true });
    const printed = pass(night.after, [printer('harvest', { percent: 100 }, at('02:00', 29))], at('02:00', 29));
    expect(printed.plate!.startMs).toBe(at('09:00', 29).getTime());
  });

  it('keeps the finished plate as history and makes a new event for the next one', () => {
    const { after, plate } = first();
    const done = pass(after, [printer('harvest', { percent: 100 }, at('12:01'))], at('12:01'));
    // same file again, which is normal for a farm
    const next = pass(done.after, [printer('printing', { percent: 1, minutesLeft: 120 }, at('12:30'))], at('12:30'));
    expect(next.ops).toEqual(['create:plate']); // nothing deleted: the old one is in the past
    expect(next.plate!.googleId).not.toBe(plate!.googleId);
  });

  it('spots a new plate when the "harvest" state was never seen', () => {
    const { after } = pass([], [printer('printing', { percent: 90, minutesLeft: 10 })], at('10:00'));
    const next = pass(after, [printer('printing', { percent: 2 }, at('10:20'))], at('10:20'));
    expect(next.ops).toEqual(['create:plate']);
  });

  it('removes the future event when the job on the printer is replaced', () => {
    const { after } = first();
    const swapped = pass(after, [printer('printing', { jobName: 'Pen Cup', percent: 0, minutesLeft: 60 }, at('10:30'))], at('10:30'));
    expect(swapped.ops).toEqual(['create:plate', 'delete:plate']);
    expect(swapped.plan.ops[0].type).toBe('delete');
  });

  it('removes the event when the print fails, even if its time has passed', () => {
    const { after } = first();
    expect(pass(after, [printer('failed', {}, at('10:30'))], at('10:30')).ops).toContain('delete:plate');
    expect(pass(after, [printer('failed', {}, at('12:30'))], at('12:30')).ops).toContain('delete:plate');
  });

  it('removes a cancelled print that had not finished, and keeps one whose time has passed', () => {
    const { after } = first();
    expect(pass(after, [printer('idle', { jobName: '' }, at('10:30'))], at('10:30')).ops).toContain('delete:plate');
    expect(pass(after, [printer('idle', { jobName: '' }, at('12:30'))], at('12:30')).ops).not.toContain('delete:plate');
  });

  it('leaves everything alone while a printer is offline', () => {
    const { after, plate } = first();
    const off = pass(after, [printer('offline', {}, at('10:30'))], at('10:30'));
    expect(off.plan.ops.filter((o) => o.record.slot === 'plate:p1')).toEqual([]);
    expect(off.plate).toEqual(plate);
  });

  it('removes the future event of a printer that was removed', () => {
    const { after } = first();
    expect(pass(after, [], at('10:30')).ops).toEqual(['delete:evening', 'delete:plate']);
  });

  it('shows an idle printer only when work is planned, and removes it when it starts', () => {
    expect(pass([], [printer('idle', { jobName: '' })], at('10:00')).ops).toEqual(['create:evening']);
    const planned = { nextJobs: { p1: { label: 'Pen Cup x4' } } };
    const idle = pass([], [printer('idle', { jobName: '' })], at('10:00'), planned);
    expect(idle.ops).toEqual(['create:evening', 'create:idle']);
    const stays = pass(idle.after, [printer('idle', { jobName: '' }, at('11:00'))], at('11:00'), planned);
    expect(stays.ops).toEqual([]); // "now" moved, the event did not
    const started = pass(stays.after, [printer('printing', { jobName: 'Pen Cup' }, at('11:10'))], at('11:10'), planned);
    expect(started.ops).toContain('delete:idle');
  });

  it('rewrites an event that Google never confirmed', () => {
    const { after } = first();
    const unconfirmed = after.map((r) => (r.slot === 'plate:p1' ? { ...r, signature: '' } : r));
    expect(pass(unconfirmed, [printer('printing')], at('10:00')).ops).toEqual(['update:plate']);
  });

  it('colours events by location when the farm has more than one', () => {
    const locations = [...LOCATIONS, { id: 'loc2', name: 'Shed', opensAt: '09:00', closesAt: '21:00', isDefault: false }];
    const { plan } = pass([], [printer('printing'), { ...printer('printing'), id: 'p2', name: 'U1-2', location: 'Shed' }], at('10:00'), { locations });
    const colours = plan.ops.flatMap((o) => (o.type === 'create' && o.record.kind === 'finish' ? [o.body.colorId] : []));
    expect(new Set(colours).size).toBe(2);
    expect(colours.every(Boolean)).toBe(true);
  });
});
