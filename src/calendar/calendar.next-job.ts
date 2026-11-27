import { Injectable } from '@nestjs/common';
import type { Types } from 'mongoose';
import type { NextJob } from './calendar.events.js';

/** Given a farm and its printer ids, returns printerId -> next job (leave out or null when unknown). */
export type NextJobProvider = (
  tenantId: Types.ObjectId,
  printerIds: string[],
) => Promise<Record<string, NextJob | null | undefined>> | Record<string, NextJob | null | undefined>;

/**
 * Where the calendar learns "what to print next". The weekly plan (a later
 * sprint) owns that answer: it should import CalendarModule, inject this
 * service and call `setProvider(...)` from its `onModuleInit`. Until then
 * every next job is unknown and the calendar says "next —". Nothing is made up.
 */
@Injectable()
export class NextJobService {
  private provider: NextJobProvider | null = null;

  setProvider(fn: NextJobProvider | null) {
    this.provider = fn;
  }

  get hasProvider() {
    return this.provider !== null;
  }

  async nextJobs(tenantId: Types.ObjectId, printerIds: string[]): Promise<Record<string, NextJob | null | undefined>> {
    if (!this.provider || !printerIds.length) return {};
    return (await this.provider(tenantId, printerIds)) ?? {};
  }
}
