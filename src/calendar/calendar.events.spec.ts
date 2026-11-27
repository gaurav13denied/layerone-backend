import { type LocationInput, type PrinterInput, buildCalendar, hoursFor, shiftToWorkingHours } from './calendar.events.js';
import { atMinutes, dayKey, duration, hhmm, minutesOfDay, parseHHmm, startOfDay } from './calendar.time.js';

/** A farm-local (India) wall-clock time as an instant. */
const ist = (s: string) => new Date(`${s}:00+05:30`);

const MAIN: LocationInput = { id: 'loc-main', name: 'Main', opensAt: '09:00', closesAt: '21:00', isDefault: true, active: true };
const NAGPUR: LocationInput = { id: 'loc-nagpur', name: 'Nagpur', opensAt: '07:00', closesAt: '23:30', isDefault: false, active: true };

const printer = (name: string, state: string, at: string | null, extra: Partial<NonNullable<PrinterInput['status']>> = {}, location = ''): PrinterInput => ({
  id: `id-${name}`,
  name,
  location,
  status: { state, percent: 0, minutesLeft: 0, jobName: '', updatedAt: at ? ist(at) : null, ...extra },
});
const build = (printers: PrinterInput[], now: string, more: Partial<Parameters<typeof buildCalendar>[0]> = {}) =>
  buildCalendar({ printers, locations: [MAIN], now: ist(now), ...more });

describe('farm clock (Asia/Kolkata, independent of the server zone)', () => {
  it('reads day and time in India, not UTC', () => {
    const d = new Date('2026-11-27T20:00:00Z'); // 01:30 next day in India
    expect(dayKey(d)).toBe('2026-11-28');
    expect(hhmm(d)).toBe('01:30');
    expect(minutesOfDay(d)).toBe(90);
    expect(startOfDay(d).toISOString()).toBe('2026-11-27T18:30:00.000Z');
    expect(atMinutes(d, 9 * 60).toISOString()).toBe('2026-11-28T03:30:00.000Z');
    expect(atMinutes(d, 9 * 60, 1).toISOString()).toBe('2026-11-29T03:30:00.000Z');
  });
  it('parses clock times and formats durations', () => {
    expect(parseHHmm('20:30')).toBe(1230);
    expect(parseHHmm('24:00')).toBeNull();
    expect(parseHHmm('9:00')).toBeNull();
    expect(duration(560)).toBe('9h 20m');
    expect(duration(45)).toBe('45m');
    expect(duration(480)).toBe('8h 00m');
  });
});

describe('plate finishing', () => {
  it('finish time = status.updatedAt + minutesLeft, as a 15-minute event', () => {
    const r = build([printer('P1S-1', 'printing', '2026-11-27T14:00', { minutesLeft: 90, percent: 40, jobName: 'Ring Stand x12' })], '2026-11-27T14:20');
    const e = r.events.find((x) => x.kind === 'finish')!;
    expect(e.id).toBe('finish-id-P1S-1');
    expect(e.finishAt).toEqual(ist('2026-11-27T15:30'));
    expect(e.start).toEqual(ist('2026-11-27T15:30'));
    expect(e.end).toEqual(ist('2026-11-27T15:45'));
    expect(e.day).toBe('2026-11-27');
    expect(e.time).toBe('15:30');
    expect(e.minutesLeft).toBe(70); // 90 minus the 20 minutes since the status was written
    expect(e.percent).toBe(40);
    expect(e.afterHours).toBe(false);
    expect(e.reminderMinutes).toBe(10);
    expect(e.title).toBe('P1S-1 done · next —'); // next job unknown: never invented
    expect(e.details).toEqual(['Location: Main', 'On the plate: Ring Stand x12', '40% done', 'Next: —']);
    expect(e.nextJob).toBeNull();
  });

  it('uses the event length and reminder minutes from settings', () => {
    const r = build([printer('A', 'printing', '2026-11-27T10:00', { minutesLeft: 60 })], '2026-11-27T10:00', {
      settings: { eventMinutes: 30, reminderMinutes: 5 },
    });
    const e = r.events.find((x) => x.kind === 'finish')!;
    expect(e.end.getTime() - e.start.getTime()).toBe(30 * 60_000);
    expect(e.reminderMinutes).toBe(5);
  });

  it('shows the next job when the plan supplies one', () => {
    const r = build([printer('P1S-1', 'printing', '2026-11-27T10:00', { minutesLeft: 60 }), printer('P1S-3', 'idle', '2026-11-27T09:00')], '2026-11-27T10:00', {
      nextJobs: {
        'id-P1S-1': { label: 'Ring Stand ×12', orderRef: 'ORD-41', filament: 'PLA Black' },
        'id-P1S-3': { label: 'Pen Cup ×4' },
      },
    });
    const finish = r.events.find((x) => x.kind === 'finish')!;
    expect(finish.title).toBe('P1S-1 done · next Ring Stand ×12');
    expect(finish.details).toEqual(expect.arrayContaining(['Next: Ring Stand ×12', 'For order: ORD-41', 'Filament to load: PLA Black']));
    expect(r.events.find((x) => x.kind === 'idle')!.title).toBe('P1S-3 idle · start Pen Cup ×4');
  });

  it('a run past its estimate is shown now and flagged, not in the past', () => {
    const r = build([printer('A', 'printing', '2026-11-27T10:00', { minutesLeft: 30 })], '2026-11-27T11:00');
    const e = r.events[0];
    expect(e.overdue).toBe(true);
    expect(e.start).toEqual(ist('2026-11-27T11:00'));
    expect(e.minutesLeft).toBe(0);
    expect(e.note).toBe('Was due 10:30 · waiting for the printer to report');
  });

  it('a paused print counts its time left from now and is not a dependable next finish', () => {
    const r = build([printer('A', 'paused', '2026-11-27T10:00', { minutesLeft: 30, percent: 50 })], '2026-11-27T12:00');
    const e = r.events[0];
    expect(e.kind).toBe('finish');
    expect(e.paused).toBe(true);
    expect(e.finishAt).toEqual(ist('2026-11-27T12:30'));
    expect(e.needsAttention).toBe(true);
    expect(r.kpis.nextFinish).toBeNull();
    expect(r.kpis.finishingToday).toBe(0);
  });
});

describe('finishes after hours', () => {
  it('a job finishing past midnight moves to the next opening time, with the spec note', () => {
    // 22:00 + 250 min = 02:10 the next day; Main opens 09:00
    const r = build([printer('P1S-1', 'printing', '2026-11-27T22:00', { minutesLeft: 250 })], '2026-11-27T22:00');
    const e = r.events.find((x) => x.kind === 'finish')!;
    expect(e.finishAt).toEqual(ist('2026-11-28T02:10'));
    expect(e.afterHours).toBe(true);
    expect(e.start).toEqual(ist('2026-11-28T09:00'));
    expect(e.end).toEqual(ist('2026-11-28T09:15'));
    expect(e.day).toBe('2026-11-28');
    expect(e.time).toBe('09:00');
    expect(e.note).toBe('Finishes 02:10 after hours · first thing in the morning');
    expect(e.details.at(-1)).toBe(e.note);
    expect(e.title).toBe('P1S-1 done · next —'); // "Same title"
  });

  it('a job finishing after closing the same evening moves to tomorrow morning', () => {
    const r = build([printer('A', 'printing', '2026-11-27T20:00', { minutesLeft: 150 })], '2026-11-27T20:00');
    const e = r.events.find((x) => x.kind === 'finish')!;
    expect(e.finishAt).toEqual(ist('2026-11-27T22:30'));
    expect(e.start).toEqual(ist('2026-11-28T09:00'));
    expect(e.note).toBe('Finishes 22:30 after hours · first thing in the morning');
    // it still finishes today, so it is counted as finishing today
    expect(r.kpis.finishingToday).toBe(1);
  });

  it('a job finishing before opening moves to the opening time of the same day', () => {
    const r = build([printer('A', 'printing', '2026-11-27T06:00', { minutesLeft: 105 })], '2026-11-27T06:30');
    const e = r.events.find((x) => x.kind === 'finish')!;
    expect(e.finishAt).toEqual(ist('2026-11-27T07:45'));
    expect(e.start).toEqual(ist('2026-11-27T09:00'));
    expect(e.day).toBe('2026-11-27');
    expect(e.note).toBe('Finishes 07:45 after hours · first thing in the morning');
  });

  it('opening and closing times themselves are inside working hours', () => {
    expect(shiftToWorkingHours(ist('2026-11-27T09:00'), 540, 1260)).toEqual({ at: ist('2026-11-27T09:00'), afterHours: false });
    expect(shiftToWorkingHours(ist('2026-11-27T21:00'), 540, 1260)).toEqual({ at: ist('2026-11-27T21:00'), afterHours: false });
    expect(shiftToWorkingHours(ist('2026-11-27T21:01'), 540, 1260)).toEqual({ at: ist('2026-11-28T09:00'), afterHours: true });
    expect(shiftToWorkingHours(ist('2026-11-27T08:59'), 540, 1260)).toEqual({ at: ist('2026-11-27T09:00'), afterHours: true });
  });
});

describe('location hours', () => {
  it('matches the printer location to a location name in any letter case, else the default', () => {
    const locs = [MAIN, NAGPUR];
    expect(hoursFor('nagpur', locs)).toMatchObject({ id: 'loc-nagpur', opensMin: 420, closesMin: 1410, matched: true });
    expect(hoursFor('  NAGPUR ', locs)).toMatchObject({ id: 'loc-nagpur', matched: true });
    expect(hoursFor('Shelf by the window', locs)).toMatchObject({ id: 'loc-main', opensMin: 540, closesMin: 1260, matched: false });
    expect(hoursFor('', locs)).toMatchObject({ id: 'loc-main', matched: false });
    expect(hoursFor(undefined, [])).toMatchObject({ id: null, opensMin: 540, closesMin: 1260 });
  });

  it('applies each printer its own location hours', () => {
    // both finish at 22:30: inside Nagpur's hours (to 23:30), outside Main's (to 21:00)
    const r = buildCalendar({
      printers: [
        printer('N1', 'printing', '2026-11-27T20:00', { minutesLeft: 150 }, 'nagpur'),
        printer('M1', 'printing', '2026-11-27T20:00', { minutesLeft: 150 }, 'Back room'),
      ],
      locations: [MAIN, NAGPUR],
      now: ist('2026-11-27T20:00'),
    });
    const n1 = r.events.find((e) => e.printer === 'N1')!;
    const m1 = r.events.find((e) => e.printer === 'M1')!;
    expect(n1.afterHours).toBe(false);
    expect(n1.start).toEqual(ist('2026-11-27T22:30'));
    expect(n1.locationId).toBe('loc-nagpur');
    expect(m1.afterHours).toBe(true);
    expect(m1.start).toEqual(ist('2026-11-28T09:00'));
    expect(m1.locationId).toBe('loc-main');
    expect(m1.location).toBe('Back room'); // the farm's own words are kept
  });

  it('includes only the chosen locations; empty means all', () => {
    const printers = [printer('N1', 'idle', null, {}, 'Nagpur'), printer('M1', 'idle', null, {}, 'Main'), printer('X1', 'idle', null, {}, 'Elsewhere')];
    const all = buildCalendar({ printers, locations: [MAIN, NAGPUR], now: ist('2026-11-27T10:00') });
    expect(all.counts.printers).toBe(3);
    const only = buildCalendar({ printers, locations: [MAIN, NAGPUR], settings: { locations: ['loc-nagpur'] }, now: ist('2026-11-27T10:00') });
    expect(only.events.filter((e) => e.kind === 'idle').map((e) => e.printer)).toEqual(['N1']);
    // an unmatched location counts as the default one
    const main = buildCalendar({ printers, locations: [MAIN, NAGPUR], settings: { locations: ['loc-main'] }, now: ist('2026-11-27T10:00') });
    expect(main.events.filter((e) => e.kind === 'idle').map((e) => e.printer)).toEqual(['M1', 'X1']);
  });
});

describe('harvest, idle, failed, offline', () => {
  const now = '2026-11-27T12:00';
  const r = build(
    [
      printer('P1S-2', 'harvest', '2026-11-27T11:18', { jobName: 'Pen Cup x4', percent: 100 }),
      printer('P1S-3', 'idle', '2026-11-27T08:00'),
      printer('P1S-4', 'failed', '2026-11-27T11:50', { jobName: 'Vase' }),
      printer('P1S-5', 'offline', '2026-11-26T08:00'),
      { ...printer('P1S-6', 'idle', null), active: false },
    ],
    now,
  );
  const of = (kind: string) => r.events.filter((e) => e.kind === kind);

  it('ready to harvest is marked waiting with the minutes since it finished', () => {
    const [e] = of('waiting');
    expect(e.id).toBe('waiting-id-P1S-2');
    expect(e.minutesWaiting).toBe(42);
    expect(e.start).toEqual(ist('2026-11-27T11:18'));
    expect(e.title).toBe('P1S-2 done · next —');
    expect(e.note).toBe('Waiting 42m to be harvested');
    expect(e.needsAttention).toBe(true);
  });
  it('an idle printer is listed now', () => {
    const [e] = of('idle');
    expect(e.title).toBe('P1S-3 idle');
    expect(e.start).toEqual(ist(now));
    expect(e.reminderMinutes).toBe(0);
  });
  it('a failed printer is shown now as needing attention, with no finish event', () => {
    const [e] = of('failed');
    expect(e.title).toBe('P1S-4 failed');
    expect(e.start).toEqual(ist(now));
    expect(e.needsAttention).toBe(true);
    expect(of('finish')).toHaveLength(0);
  });
  it('offline and switched-off printers have no event', () => {
    expect(r.events.some((e) => e.printer === 'P1S-5' || e.printer === 'P1S-6')).toBe(false);
    expect(r.counts).toEqual({ printers: 4, printing: 0, paused: 0, harvest: 1, idle: 1, failed: 1, offline: 1 });
  });
  it('orders what needs attention first among things happening now', () => {
    expect(r.events.map((e) => e.kind)).toEqual(['waiting', 'failed', 'idle', 'evening']);
  });
  it('waiting never goes negative when the status clock is ahead', () => {
    const x = build([printer('A', 'harvest', '2026-11-27T12:05')], now);
    expect(x.events[0].minutesWaiting).toBe(0);
    expect(x.events[0].start).toEqual(ist(now));
  });
});

describe('evening reminder', () => {
  const printers = [
    printer('P1S-1', 'printing', '2026-11-27T18:00', { minutesLeft: 620, jobName: 'Lamp Shade' }), // 9h 20m left at 19:00
    printer('P1S-2', 'printing', '2026-11-27T18:00', { minutesLeft: 539, jobName: 'Short' }), // 7h 59m left at 19:00
    printer('P1S-3', 'printing', '2026-11-27T19:00', { minutesLeft: 480, jobName: 'Exactly eight' }),
    printer('P1S-4', 'idle', null),
  ];

  it('sits at 20:30 farm time and lists runs with 8 hours or more left', () => {
    const r = build(printers, '2026-11-27T19:00');
    const e = r.events.find((x) => x.kind === 'evening')!;
    expect(e.title).toBe('Start long runs before you leave');
    expect(e.start).toEqual(ist('2026-11-27T20:30'));
    expect(e.start.toISOString()).toBe('2026-11-27T15:00:00.000Z');
    expect(e.end).toEqual(ist('2026-11-27T20:45'));
    expect(e.id).toBe('evening-2026-11-27');
    expect(e.details).toEqual([
      'P1S-1 · Lamp Shade · 9h 20m left · runs overnight, finishes 04:20',
      'P1S-3 · Exactly eight · 8h 00m left · runs overnight, finishes 03:00',
    ]);
    expect(e.longRuns.map((l) => [l.printer, l.type, l.minutes])).toEqual([['P1S-1', 'overnight', 560], ['P1S-3', 'overnight', 480]]);
  });

  it('uses the configured time, and moves to tomorrow once today’s is over', () => {
    const early = build(printers, '2026-11-27T19:00', { settings: { eveningReminderAt: '18:45' } });
    expect(early.events.find((x) => x.kind === 'evening')!.start).toEqual(ist('2026-11-28T18:45'));
    const during = build(printers, '2026-11-27T20:40');
    expect(during.events.find((x) => x.kind === 'evening')!.start).toEqual(ist('2026-11-27T20:30'));
    const after = build(printers, '2026-11-27T20:45');
    const e = after.events.find((x) => x.kind === 'evening')!;
    expect(e.start).toEqual(ist('2026-11-28T20:30'));
    expect(e.id).toBe('evening-2026-11-28');
  });

  it('lists a next job of 8 hours or more to start before leaving, when the plan supplies it', () => {
    const r = build(printers, '2026-11-27T19:00', {
      nextJobs: { 'id-P1S-4': { label: 'Planter ×2', minutes: 600 }, 'id-P1S-2': { label: 'Clip ×40', minutes: 120 } },
    });
    const e = r.events.find((x) => x.kind === 'evening')!;
    expect(e.details).toContain('P1S-4 · start Planter ×2 · 10h 00m');
    expect(e.details.some((l) => l.includes('Clip'))).toBe(false);
  });

  it('says so honestly when no long run is known, and is absent for a farm with no printers', () => {
    const r = build([printer('A', 'idle', null)], '2026-11-27T10:00');
    expect(r.events.find((x) => x.kind === 'evening')!.details).toEqual(['No runs of 8 hours or more are known right now.']);
    expect(build([], '2026-11-27T10:00').events).toEqual([]);
  });
});

describe('figures', () => {
  it('counts finishes today, harvest, idle, and finds the next finish', () => {
    const r = build(
      [
        printer('A', 'printing', '2026-11-27T10:00', { minutesLeft: 240 }), // 14:00 today
        printer('B', 'printing', '2026-11-27T10:00', { minutesLeft: 90 }), // 11:30 today
        printer('C', 'printing', '2026-11-27T10:00', { minutesLeft: 900 }), // 01:00 tomorrow
        printer('D', 'harvest', '2026-11-27T09:00'),
        printer('E', 'idle', null),
        printer('F', 'idle', null),
      ],
      '2026-11-27T10:30',
    );
    expect(r.today).toBe('2026-11-27');
    expect(r.tomorrow).toBe('2026-11-28');
    expect(r.nowMin).toBe(630);
    expect(r.kpis).toEqual({
      finishingToday: 2,
      readyToHarvest: 1,
      idleNow: 2,
      failedNow: 0,
      nextFinish: { printerId: 'id-B', printer: 'B', at: ist('2026-11-27T11:30'), inMinutes: 60 },
    });
  });

  it('draws today’s bar per printer in farm minutes', () => {
    const r = build(
      [
        printer('A', 'printing', '2026-11-27T10:00', { minutesLeft: 240 }),
        printer('C', 'printing', '2026-11-27T10:00', { minutesLeft: 900 }),
        printer('D', 'harvest', '2026-11-27T09:00'),
        printer('E', 'idle', null),
      ],
      '2026-11-27T10:30',
    );
    const row = (n: string) => r.timeline.find((t) => t.printer === n)!;
    expect(row('A')).toMatchObject({ fromMin: 630, toMin: 840, continues: false, opensMin: 540, closesMin: 1260 });
    expect(row('C')).toMatchObject({ fromMin: 630, toMin: 1440, continues: true });
    expect(row('D')).toMatchObject({ fromMin: 540, toMin: 630 });
    expect(row('E')).toMatchObject({ fromMin: null, toMin: null });
  });
});
