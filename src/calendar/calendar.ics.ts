import type { CalendarEvent } from './calendar.events.js';

/**
 * iCalendar (RFC 5545) text for the calendar feed. Pure: the same events and
 * `now` always give the same text. Calendar apps subscribe to the feed URL
 * and re-read it on their own schedule.
 */

const CRLF = '\r\n';
const MAX_OCTETS = 75;
const encoder = new TextEncoder();

/** RFC 5545 3.3.11 TEXT: backslash, semicolon and comma are escaped; a line break becomes \n. */
export function escapeText(s: string): string {
  return s
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\r\n|\r|\n/g, '\\n');
}

/**
 * RFC 5545 3.1 folding: no line longer than 75 octets (not characters),
 * continuation lines start with one space, and a multi-byte character is
 * never split.
 */
export function foldLine(line: string): string {
  if (encoder.encode(line).length <= MAX_OCTETS) return line;
  const out: string[] = [];
  let current = '';
  let size = 0;
  for (const ch of line) {
    const w = encoder.encode(ch).length;
    if (size + w > MAX_OCTETS) {
      out.push(current);
      current = ' ';
      size = 1;
    }
    current += ch;
    size += w;
  }
  out.push(current);
  return out.join(CRLF);
}

/** UTC date-time, "YYYYMMDDTHHMMSSZ". */
export function icsUtc(d: Date): string {
  return d.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
}

/** Stable for a printer + kind in one farm, so a re-read moves the event instead of adding another. */
export const eventUid = (scope: string, e: Pick<CalendarEvent, 'id'>) => `${e.id}@${scope}.layerone`;

export function buildIcs(input: {
  events: CalendarEvent[];
  now: Date;
  /** Makes UIDs unique to one farm (its id). */
  scope: string;
  calendarName?: string;
  timeZone?: string;
  /** Print the location on each event (farms with more than one). */
  showLocation?: boolean;
}): string {
  const name = input.calendarName ?? 'Printer finishes';
  const lines: string[] = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//LayerOne//Printer calendar//EN',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    `X-WR-CALNAME:${escapeText(name)}`,
    ...(input.timeZone ? [`X-WR-TIMEZONE:${input.timeZone}`] : []),
    'REFRESH-INTERVAL;VALUE=DURATION:PT5M',
    'X-PUBLISHED-TTL:PT5M',
  ];
  const stamp = icsUtc(input.now);
  for (const e of input.events) {
    lines.push(
      'BEGIN:VEVENT',
      `UID:${eventUid(input.scope, e)}`,
      `DTSTAMP:${stamp}`,
      `DTSTART:${icsUtc(e.start)}`,
      `DTEND:${icsUtc(e.end)}`,
      `SUMMARY:${escapeText(e.title)}`,
      `DESCRIPTION:${escapeText(e.details.join('\n'))}`,
    );
    if (input.showLocation !== false && e.location) lines.push(`LOCATION:${escapeText(e.location)}`);
    lines.push(`CATEGORIES:${escapeText(e.kind)}`, 'TRANSP:TRANSPARENT');
    if (e.reminderMinutes > 0) {
      lines.push(
        'BEGIN:VALARM',
        'ACTION:DISPLAY',
        `DESCRIPTION:${escapeText(e.title)}`,
        `TRIGGER:-PT${Math.round(e.reminderMinutes)}M`,
        'END:VALARM',
      );
    }
    lines.push('END:VEVENT');
  }
  lines.push('END:VCALENDAR');
  return lines.map(foldLine).join(CRLF) + CRLF;
}
