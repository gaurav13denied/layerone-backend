import { Injectable } from '@nestjs/common';
import type { Types } from 'mongoose';
import { CalendarService } from './calendar.service.js';

export interface CalendarSummary {
  /** Running prints whose plate finishes today (farm time). */
  finishingToday: number;
  /** Plates finished and waiting to be cleared. */
  readyToHarvest: number;
  /** The soonest finish among running prints. */
  nextFinish: { printer: string; at: Date } | null;
}

/**
 * Calendar figures for the Home dashboard. CalendarModule exports this
 * provider, so any module that imports CalendarModule can inject it and call
 * `calendarSummary(tenantId)`. It does not check the module switches: the
 * caller decides whether the farm has the calendar.
 */
@Injectable()
export class CalendarSummaryService {
  constructor(private readonly calendar: CalendarService) {}

  async calendarSummary(tenantId: Types.ObjectId | string, now = new Date()): Promise<CalendarSummary> {
    const { result } = await this.calendar.build(tenantId, now);
    const next = result.kpis.nextFinish;
    return {
      finishingToday: result.kpis.finishingToday,
      readyToHarvest: result.kpis.readyToHarvest,
      nextFinish: next ? { printer: next.printer, at: next.at } : null,
    };
  }
}
