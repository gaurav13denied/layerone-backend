import { Injectable, NotImplementedException } from '@nestjs/common';
import type { CalendarEvent } from './calendar.events.js';

export const GOOGLE_NOT_CONNECTED_NOTE =
  'Direct Google Calendar sync is not connected yet. Use the calendar link below to subscribe from Google Calendar or a phone.';

/**
 * UNIMPLEMENTED BOUNDARY: Google Calendar API sync.
 *
 * The spec wants an OAuth connection to the farm's Google account and one
 * shared calendar ("Printer finishes") that this app writes events into,
 * moving an event only when its finish time changes by 5 minutes or more.
 * That needs a Google Cloud project with OAuth credentials, which this
 * project does not have. Nothing here talks to Google and nothing pretends to.
 *
 * When credentials exist, implement `connect` (OAuth code exchange, store the
 * refresh token encrypted, add `googleAccount` / `calendarId` to
 * CalendarSettings) and `pushEvents` (create / move / delete by the event's
 * stable id), then call `pushEvents` when printer status changes.
 * Until then the working substitute is the iCalendar feed in calendar.ts.
 */
@Injectable()
export class GoogleCalendarSync {
  status(): { connected: false; note: string } {
    return { connected: false, note: GOOGLE_NOT_CONNECTED_NOTE };
  }

  connect(): never {
    throw new NotImplementedException('Google Calendar sync is not available yet');
  }

  pushEvents(_events: CalendarEvent[]): never {
    throw new NotImplementedException('Google Calendar sync is not available yet');
  }
}
