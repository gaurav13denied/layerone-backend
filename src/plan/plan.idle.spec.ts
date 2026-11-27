import {
  type Cursor,
  type Look,
  type WatchMode,
  dayIn,
  idleFigures,
  instantAt,
  modeOf,
  observe,
  secondsOf,
  workingSpans,
} from './plan.idle.js';

const TZ = 'Asia/Kolkata';
const at = (day: string, time: string) => new Date(`${day}T${time}:00+05:30`);
const D = '2026-11-24';
const shop = { opensAt: '09:00', closesAt: '21:00' };
const look = (extra: Partial<Look> = {}): Look => ({ state: 'idle', manual: true, statusAt: null, workPlanned: false, plateCleared: false, ...extra });
const hm = (d: Date) => new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(d);
const spans = (from: Date, to: Date, hours = shop) => workingSpans(from, to, hours, TZ).map((s) => `${s.day} ${hm(s.from)}-${hm(s.to)}`);

describe('what a printer is doing', () => {
  const now = at(D, '10:00');
  it('splits idle time into the three kinds', () => {
    expect(modeOf(look({ state: 'harvest' }), now)).toBe('harvest_wait');
    expect(modeOf(look(), now)).toBe('idle_unplanned');
    expect(modeOf(look({ workPlanned: true }), now)).toBe('idle_planned');
    // waiting to be harvested stays that, whatever the plan says
    expect(modeOf(look({ state: 'harvest', workPlanned: true }), now)).toBe('harvest_wait');
  });
  it('a plate already confirmed is not waiting, even if the printer still says finished', () => {
    expect(modeOf(look({ state: 'harvest', plateCleared: true, workPlanned: true }), now)).toBe('idle_planned');
    expect(modeOf(look({ state: 'harvest', plateCleared: true }), now)).toBe('idle_unplanned');
  });
  it('printing, paused, failed and offline are not idle', () => {
    expect(['printing', 'paused', 'failed', 'offline'].map((state) => modeOf(look({ state }), now))).toEqual(['busy', 'busy', 'failed', 'offline']);
  });
  it('a live printer that has stopped reporting is unknown, not idle', () => {
    const live = (minutesOld: number, state = 'idle') => modeOf(look({ manual: false, state, statusAt: new Date(now.getTime() - minutesOld * 60_000) }), now);
    expect(live(15)).toBe('idle_unplanned');
    expect(live(16)).toBe('unknown');
    expect(live(600, 'offline')).toBe('offline');
    expect(modeOf(look({ manual: false, statusAt: null }), now)).toBe('unknown');
    // a manual printer's last tap stands
    expect(modeOf(look({ statusAt: at('2026-11-01', '10:00') }), now)).toBe('idle_unplanned');
  });
});

describe('one look after another', () => {
  const prev = (time: string, mode: WatchMode = 'idle_unplanned'): Cursor => ({ observedAt: at(D, time), mode });

  it('the time between two looks belongs to what the earlier one saw', () => {
    const step = observe(prev('10:00'), 'busy', at(D, '10:01'));
    expect(step).toEqual({ save: true, observed: { from: at(D, '10:00'), to: at(D, '10:01'), mode: 'idle_unplanned' } });
  });
  it('while nothing changes it saves every two minutes, losing nothing', () => {
    expect(observe(prev('10:00'), 'idle_unplanned', at(D, '10:01'))).toEqual({ save: false, observed: null });
    expect(observe(prev('10:00'), 'idle_unplanned', at(D, '10:02')).observed).toMatchObject({ from: at(D, '10:00'), to: at(D, '10:02') });
  });
  it('a gap of more than five minutes is never filled in', () => {
    expect(observe(prev('10:00'), 'idle_unplanned', at(D, '10:05')).observed).not.toBeNull();
    expect(observe(prev('10:00'), 'idle_unplanned', at(D, '10:06'))).toEqual({ save: true, observed: null });
    // the server slept all night
    expect(observe(prev('20:00'), 'idle_unplanned', at('2026-11-25', '10:00'))).toEqual({ save: true, observed: null });
  });
  it('the first look, an unknown stretch and a clock going backwards record nothing', () => {
    expect(observe(null, 'idle_unplanned', at(D, '10:00'))).toEqual({ save: true, observed: null });
    expect(observe(prev('10:00', 'unknown'), 'idle_unplanned', at(D, '10:03'))).toEqual({ save: true, observed: null });
    expect(observe(prev('10:00'), 'busy', at(D, '09:59'))).toEqual({ save: true, observed: null });
  });
});

describe('working hours', () => {
  it('farm days and clock times are read in the farm time zone', () => {
    expect(instantAt(D, 9 * 60, TZ).toISOString()).toBe('2026-11-24T03:30:00.000Z');
    expect(dayIn(new Date('2026-11-24T19:00:00Z'), TZ)).toBe('2026-11-25');
  });
  it('only time inside opening hours is kept', () => {
    expect(spans(at(D, '08:00'), at(D, '09:30'))).toEqual([`${D} 09:00-09:30`]);
    expect(spans(at(D, '20:58'), at(D, '21:03'))).toEqual([`${D} 20:58-21:00`]);
    expect(spans(at(D, '22:00'), at(D, '23:00'))).toEqual([]);
    expect(spans(at(D, '10:00'), at(D, '10:00'))).toEqual([]);
  });
  it('a stretch over several days gives one piece a day', () => {
    expect(spans(at(D, '20:00'), at('2026-11-26', '10:00'))).toEqual([`${D} 20:00-21:00`, '2026-11-25 09:00-21:00', '2026-11-26 09:00-10:00']);
    expect(secondsOf(workingSpans(at(D, '00:00'), at('2026-11-26', '00:00'), shop, TZ))).toBe(24 * 3600);
  });
  it('round-the-clock and overnight shifts, cut at midnight', () => {
    const all = { opensAt: '00:00', closesAt: '00:00' };
    expect(secondsOf(workingSpans(at(D, '00:00'), at('2026-11-25', '00:00'), all, TZ))).toBe(24 * 3600);
    expect(spans(at(D, '23:58'), at('2026-11-25', '00:02'), all)).toEqual([`${D} 23:58-00:00`, '2026-11-25 00:00-00:02']);
    const night = { opensAt: '18:00', closesAt: '02:00' };
    expect(spans(at(D, '12:00'), at('2026-11-25', '03:00'), night)).toEqual([`${D} 18:00-00:00`, '2026-11-25 00:00-02:00']);
  });
});

describe('adding up', () => {
  it('shows what was observed and how much of the working time that is', () => {
    expect(
      idleFigures([{ busySec: 6 * 3600, harvestWaitSec: 3600, idlePlannedSec: 1800, idleUnplannedSec: 5400, failedSec: 0, offlineSec: 3600 }], 24 * 3600),
    ).toEqual({
      idleHours: 3, waitingToHarvestHours: 1, idleWorkPlannedHours: 0.5, idleNothingPlannedHours: 1.5,
      observedHours: 9, offlineHours: 1, workingHours: 24, observedPct: 37.5,
    });
  });
  it('nothing observed is "no figure", not zero idle', () => {
    expect(idleFigures([{ offlineSec: 600 }], 3600)).toMatchObject({ idleHours: null, idleNothingPlannedHours: null, observedHours: 0, observedPct: 0 });
    expect(idleFigures([], 0)).toMatchObject({ idleHours: null, observedPct: null });
    // observed and never idle is a real zero
    expect(idleFigures([{ busySec: 3600 }], 3600)).toMatchObject({ idleHours: 0, observedPct: 100 });
  });
});
