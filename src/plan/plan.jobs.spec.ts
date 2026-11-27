import { type JobEvent, type Seen, type Status, guessItem, linkKey, piecesFromName, transition } from './plan.jobs.js';

const T0 = new Date('2026-11-02T04:00:00.000Z');
const at = (min: number) => new Date(T0.getTime() + min * 60_000);
const st = (state: string, percent = 0, jobName = 'ring_x12.3mf'): Status => ({ state, percent, jobName });

/** Feeds a fixed sequence of [minute, status] through the watcher step. */
function run(steps: [number, Status][], start: Seen | null = null) {
  let seen = start;
  const events: JobEvent[] = [];
  for (const [min, status] of steps) {
    const res = transition(seen, status, at(min));
    events.push(...res.events);
    seen = res.next;
  }
  return { events, seen: seen! };
}

describe('job transitions', () => {
  it('idle → printing starts a job; printing → harvest finishes it', () => {
    const { events, seen } = run([[0, st('idle', 0, '')], [1, st('printing', 2)], [60, st('printing', 50)], [121, st('harvest', 100)]]);
    expect(events).toEqual([
      { type: 'start', at: at(1), jobName: 'ring_x12.3mf' },
      { type: 'done', at: at(121), minutes: 120 },
    ]);
    expect(seen).toMatchObject({ state: 'harvest', jobOpen: false, startedAt: null });
  });

  it('harvest → printing and failed → printing start the next job', () => {
    expect(run([[0, st('harvest', 100)], [5, st('printing', 1, 'b.3mf')]]).events).toEqual([{ type: 'start', at: at(5), jobName: 'b.3mf' }]);
    expect(run([[0, st('failed', 30)], [5, st('printing', 1, 'b.3mf')]]).events).toEqual([{ type: 'start', at: at(5), jobName: 'b.3mf' }]);
    expect(run([[0, st('offline')], [5, st('printing', 40)]]).events).toEqual([{ type: 'start', at: at(5), jobName: 'ring_x12.3mf' }]);
  });

  it('a printer first seen mid-print opens a job; one first seen idle does nothing', () => {
    expect(run([[0, st('printing', 40)]]).events).toEqual([{ type: 'start', at: at(0), jobName: 'ring_x12.3mf' }]);
    expect(run([[0, st('idle')], [1, st('idle')], [2, st('harvest', 100)]]).events).toEqual([]);
  });

  it('printing → failed records the last percent seen while printing', () => {
    const { events } = run([[0, st('printing', 1)], [30, st('printing', 37)], [31, st('failed', 0)]]);
    expect(events[1]).toEqual({ type: 'failed', at: at(31), minutes: 31, stoppedAtPct: 37 });
  });

  it('paused is part of the same job', () => {
    const { events } = run([[0, st('printing', 1)], [10, st('paused', 20)], [40, st('printing', 21)], [90, st('harvest', 100)]]);
    expect(events.map((e) => e.type)).toEqual(['start', 'done']);
    expect(events[1]).toMatchObject({ minutes: 90 });
  });

  it('a short offline gap keeps the job; it can still finish or fail', () => {
    const done = run([[0, st('printing', 10)], [10, st('offline', 0, '')], [30, st('printing', 40)], [60, st('harvest', 100)]]);
    expect(done.events.map((e) => e.type)).toEqual(['start', 'done']);
    const whileAway = run([[0, st('printing', 10)], [10, st('offline', 0, '')], [50, st('harvest', 100)]]);
    expect(whileAway.events[1]).toEqual({ type: 'done', at: at(50), minutes: 50 });
    const failed = run([[0, st('printing', 62)], [10, st('offline', 0, '')], [20, st('failed', 0)]]);
    expect(failed.events[1]).toEqual({ type: 'failed', at: at(20), minutes: 20, stoppedAtPct: 62 });
  });

  it('offline for a long time ends the job with an unknown result, at the moment it went away', () => {
    const { events, seen } = run([[0, st('printing', 55)], [10, st('offline', 0, '')], [100, st('offline', 0, '')], [131, st('offline', 0, '')]]);
    expect(events).toEqual([
      { type: 'start', at: at(0), jobName: 'ring_x12.3mf' },
      { type: 'unknown', at: at(10), minutes: 10, stoppedAtPct: 55 },
    ]);
    expect(seen.jobOpen).toBe(false);
    // nothing more is written while it stays offline
    expect(run([[200, st('offline', 0, '')]], seen).events).toEqual([]);
  });

  it('printing → idle for a long time is unknown too: no result is guessed', () => {
    const { events } = run([[0, st('printing', 99)], [5, st('idle', 0, '')], [60, st('idle', 0, '')], [126, st('idle', 0, '')]]);
    expect(events.map((e) => e.type)).toEqual(['start', 'unknown']);
    expect(events[1]).toMatchObject({ at: at(5), stoppedAtPct: 99 });
  });

  it('printing → idle → printing closes the old job as unknown and starts a new one', () => {
    const { events } = run([[0, st('printing', 80)], [5, st('idle', 0, '')], [9, st('printing', 1)]]);
    expect(events).toEqual([
      { type: 'start', at: at(0), jobName: 'ring_x12.3mf' },
      { type: 'unknown', at: at(5), minutes: 5, stoppedAtPct: 80 },
      { type: 'start', at: at(9), jobName: 'ring_x12.3mf' },
    ]);
  });

  it('a different file showing up mid-print means the old job ended unseen', () => {
    const { events } = run([[0, st('printing', 80, 'a.3mf')], [3, st('printing', 2, 'b.3mf')], [50, st('harvest', 100, 'b.3mf')]]);
    expect(events.map((e) => e.type)).toEqual(['start', 'unknown', 'start', 'done']);
    expect(events[2]).toMatchObject({ jobName: 'b.3mf', at: at(3) });
    expect(events[3]).toMatchObject({ minutes: 47 });
  });

  it('survives a restart: the open job is carried in "last seen"', () => {
    const before = run([[0, st('printing', 10)], [20, st('printing', 30)]]);
    const stored: Seen = JSON.parse(JSON.stringify(before.seen), (k, v) => ((k === 'startedAt' || k === 'awaySince') && v ? new Date(v) : v));
    const after = run([[200, st('harvest', 100)]], stored);
    expect(after.events).toEqual([{ type: 'done', at: at(200), minutes: 200 }]);
  });

  it('the unknown timeout is injectable', () => {
    const res = transition({ state: 'offline', percent: 5, jobName: 'a', jobOpen: true, startedAt: at(0), awaySince: at(10) }, st('offline', 0, ''), at(16), 5);
    expect(res.events[0]).toMatchObject({ type: 'unknown', at: at(10) });
  });
});

describe('file names', () => {
  const catalog = [
    { id: 'ring', name: 'Ring Stand', variants: [], aliases: ['RS holder'] },
    { id: 'ringxl', name: 'Ring Stand XL', variants: [], aliases: [] },
    { id: 'dragon', name: 'Desk Dragon', variants: ['Black', 'White'], aliases: ['Dragon blk'] },
  ];

  it("guesses the item from the name with separators stripped (the spec's ringstand_new_x12)", () => {
    expect(guessItem('ringstand_new_x12', catalog)).toEqual({ itemId: 'ring', variant: '' });
    expect(guessItem('RING-STAND v3.3mf', catalog)).toEqual({ itemId: 'ring', variant: '' });
    expect(guessItem('Ring Stand XL x4.gcode', catalog)).toEqual({ itemId: 'ringxl', variant: '' }); // longest match wins
  });

  it('matches aliases and picks the variant when it is in the name', () => {
    expect(guessItem('rs_holder_plate.3mf', catalog)).toEqual({ itemId: 'ring', variant: '' });
    expect(guessItem('desk_dragon_white_x6', catalog)).toEqual({ itemId: 'dragon', variant: 'White' });
    expect(guessItem('dragonblk-final', catalog)).toEqual({ itemId: 'dragon', variant: '' });
  });

  it('gives no guess for an unknown name', () => {
    expect(guessItem('benchy.3mf', catalog)).toBeNull();
    expect(guessItem('', catalog)).toBeNull();
  });

  it('reads "x12" as pieces per plate', () => {
    expect(piecesFromName('ringstand_new_x12')).toBe(12);
    expect(piecesFromName('ringstand_X6.3mf')).toBe(6);
    expect(piecesFromName('Dragon x4 black.gcode')).toBe(4);
    expect(piecesFromName('12x_ringstand')).toBe(12);
    expect(piecesFromName('Ring Stand ×12')).toBe(12);
    expect(piecesFromName('ringstand')).toBeNull();
    expect(piecesFromName('box_x0')).toBeNull();
    expect(piecesFromName('max12_flex')).toBeNull(); // an x inside a word is not a count
    expect(piecesFromName('x1c_calibration')).toBeNull();
  });

  it('link keys ignore case and outer spaces', () => {
    expect(linkKey('  RingStand_X12.3MF ')).toBe('ringstand_x12.3mf');
  });
});
