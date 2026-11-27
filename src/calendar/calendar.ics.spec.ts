import { buildCalendar } from './calendar.events.js';
import { buildIcs, escapeText, eventUid, foldLine, icsUtc } from './calendar.ics.js';

const ist = (s: string) => new Date(`${s}:00+05:30`);
const octets = (s: string) => new TextEncoder().encode(s).length;
/** Undo folding: a CRLF followed by one space joins lines. */
const unfold = (ics: string) => ics.replace(/\r\n /g, '');

const MAIN = { id: 'loc-main', name: 'Main', opensAt: '09:00', closesAt: '21:00', isDefault: true, active: true };
const calendar = (now: string) =>
  buildCalendar({
    printers: [
      { id: 'p1', name: 'P1S-1', location: 'Main', status: { state: 'printing', percent: 40, minutesLeft: 90, jobName: 'Ring; Stand, x12 \\ v2', updatedAt: ist('2026-11-27T14:00') } },
      { id: 'p2', name: 'P1S-2', location: 'Main', status: { state: 'harvest', percent: 100, minutesLeft: 0, jobName: 'Pen Cup', updatedAt: ist('2026-11-27T13:00') } },
      { id: 'p3', name: 'P1S-3', location: 'Main', status: { state: 'idle', updatedAt: null } },
    ],
    locations: [MAIN],
    now: ist(now),
  });

describe('ICS text rules', () => {
  it('escapes backslash, semicolon, comma and line breaks', () => {
    expect(escapeText('a;b,c\\d\ne\r\nf')).toBe('a\\;b\\,c\\\\d\\ne\\nf');
    expect(escapeText('plain: text')).toBe('plain: text'); // a colon is not escaped in TEXT
  });

  it('formats UTC date-times', () => {
    expect(icsUtc(ist('2026-11-27T15:30'))).toBe('20261127T100000Z');
  });

  it('folds at 75 octets with a leading space, and unfolds back to the original', () => {
    const line = 'DESCRIPTION:' + 'x'.repeat(200);
    const folded = foldLine(line);
    const parts = folded.split('\r\n');
    expect(parts.length).toBe(3);
    expect(octets(parts[0])).toBe(75);
    for (const p of parts) expect(octets(p)).toBeLessThanOrEqual(75);
    for (const p of parts.slice(1)) expect(p.startsWith(' ')).toBe(true);
    expect(folded.replace(/\r\n /g, '')).toBe(line);
    expect(foldLine('SHORT:line')).toBe('SHORT:line');
    expect(foldLine('x'.repeat(75))).toBe('x'.repeat(75));
  });

  it('counts octets, not characters, and never splits a multi-byte character', () => {
    const line = 'SUMMARY:' + '·×—₹'.repeat(40); // 2- and 3-byte characters
    const folded = foldLine(line);
    for (const p of folded.split('\r\n')) {
      expect(octets(p)).toBeLessThanOrEqual(75);
      expect(p).not.toContain('�');
    }
    expect(folded.replace(/\r\n /g, '')).toBe(line);
  });
});

describe('calendar feed text', () => {
  const now = '2026-11-27T14:20';
  const result = calendar(now);
  const ics = buildIcs({ events: result.events, now: ist(now), scope: 'farm1', timeZone: 'Asia/Kolkata' });
  const lines = unfold(ics).split('\r\n');

  it('is a VCALENDAR with CRLF line ends and one VEVENT per event', () => {
    expect(ics.startsWith('BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:')).toBe(true);
    expect(ics.endsWith('END:VCALENDAR\r\n')).toBe(true);
    expect(ics.replace(/\r\n/g, '')).not.toMatch(/[\r\n]/); // no bare CR or LF anywhere
    expect(result.events).toHaveLength(4); // finish, waiting, idle, evening
    expect(lines.filter((l) => l === 'BEGIN:VEVENT')).toHaveLength(4);
    expect(lines.filter((l) => l === 'END:VEVENT')).toHaveLength(4);
    expect(lines).toContain('X-WR-CALNAME:Printer finishes');
  });

  it('keeps every physical line within 75 octets', () => {
    for (const l of ics.split('\r\n')) expect(octets(l)).toBeLessThanOrEqual(75);
  });

  it('writes start and end in UTC', () => {
    // the plate finishes 15:30 India time = 10:00 UTC, for 15 minutes
    const i = lines.indexOf('UID:finish-p1@farm1.layerone');
    expect(i).toBeGreaterThan(-1);
    const event = lines.slice(i, lines.indexOf('END:VEVENT', i));
    expect(event).toContain('DTSTAMP:20261127T085000Z');
    expect(event).toContain('DTSTART:20261127T100000Z');
    expect(event).toContain('DTEND:20261127T101500Z');
    expect(event).toContain('SUMMARY:P1S-1 done · next —');
    expect(event).toContain('LOCATION:Main');
  });

  it('escapes commas, semicolons and backslashes in the description', () => {
    const d = lines.find((l) => l.startsWith('DESCRIPTION:') && l.includes('Ring'))!;
    expect(d).toContain('On the plate: Ring\\; Stand\\, x12 \\\\ v2');
    expect(d).toContain('\\n40% done\\nNext: —');
    expect(d).not.toMatch(/[^\\][;,]/); // no unescaped separator left
  });

  it('adds a reminder alarm to finishes only, at the configured minutes', () => {
    expect(lines.filter((l) => l === 'BEGIN:VALARM')).toHaveLength(1);
    expect(lines).toContain('TRIGGER:-PT10M');
    expect(lines).toContain('ACTION:DISPLAY');
    const none = buildIcs({
      events: buildCalendar({ printers: [{ id: 'p1', name: 'A', status: { state: 'printing', minutesLeft: 60, updatedAt: ist(now) } }], locations: [MAIN], settings: { reminderMinutes: 0 }, now: ist(now) }).events,
      now: ist(now),
      scope: 'farm1',
    });
    expect(none).not.toContain('VALARM');
  });

  it('keeps UIDs stable while the finish time moves', () => {
    const uids = (text: string) => unfold(text).split('\r\n').filter((l) => l.startsWith('UID:')).sort();
    const later = calendar('2026-11-27T14:50');
    const ics2 = buildIcs({ events: later.events, now: ist('2026-11-27T14:50'), scope: 'farm1' });
    expect(uids(ics2)).toEqual(uids(ics));
    expect(uids(ics)).toEqual([
      'UID:evening-2026-11-27@farm1.layerone',
      'UID:finish-p1@farm1.layerone',
      'UID:idle-p3@farm1.layerone',
      'UID:waiting-p2@farm1.layerone',
    ]);
    expect(eventUid('farm2', { id: 'finish-p1' })).toBe('finish-p1@farm2.layerone'); // unique per farm
  });

  it('leaves the location out for a single-location farm when asked', () => {
    expect(buildIcs({ events: result.events, now: ist(now), scope: 'f', showLocation: false })).not.toContain('LOCATION:');
  });
});
