import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { Printer } from '../printers/printers.schemas.js';
import { SettingsService } from '../settings/settings.js';
import { type CalendarResult, type LocationInput, buildCalendar } from './calendar.events.js';
import { NextJobService } from './calendar.next-job.js';
import { CalendarSettings } from './calendar.schemas.js';

export interface SettingsView {
  reminderMinutes: number;
  eventMinutes: number;
  eveningReminderAt: string;
  locations: string[];
  showOrders: boolean;
}

/** Reads printers, locations and settings for one farm and builds its calendar. Every query is tenant-scoped. */
@Injectable()
export class CalendarService {
  constructor(
    @InjectModel(CalendarSettings.name) private readonly settings: Model<CalendarSettings>,
    @InjectModel(Printer.name) private readonly printers: Model<Printer>,
    private readonly farmSettings: SettingsService,
    private readonly nextJobs: NextJobService,
  ) {}

  oid(tenantId: Types.ObjectId | string) {
    return typeof tenantId === 'string' ? new Types.ObjectId(tenantId) : tenantId;
  }

  /** The farm's calendar settings; created with the spec defaults on first read. */
  async settingsFor(tenantId: Types.ObjectId) {
    const read = () => this.settings.findOne({ tenantId }).lean();
    const found = await read();
    if (found) return found;
    try {
      // upsert so two first reads at the same moment do not create two
      await this.settings.updateOne({ tenantId }, { $setOnInsert: { tenantId } }, { upsert: true, setDefaultsOnInsert: true });
    } catch (e) {
      if ((e as { code?: number }).code !== 11000) throw e; // the other request won the race
    }
    return (await read())!;
  }

  settingsView(doc: { reminderMinutes: number; eventMinutes: number; eveningReminderAt: string; locations?: Types.ObjectId[]; showOrders?: boolean }): SettingsView {
    return {
      reminderMinutes: doc.reminderMinutes,
      eventMinutes: doc.eventMinutes,
      eveningReminderAt: doc.eveningReminderAt,
      locations: (doc.locations ?? []).map(String),
      showOrders: !!doc.showOrders,
    };
  }

  async locationsFor(tenantId: Types.ObjectId): Promise<LocationInput[]> {
    const list = await this.farmSettings.locationsFor(tenantId);
    return list.map((l) => ({
      id: String(l._id),
      name: l.name,
      opensAt: l.opensAt,
      closesAt: l.closesAt,
      isDefault: l.isDefault,
      active: l.active,
    }));
  }

  /** The whole calendar of one farm at `now`. */
  async build(tenantId: Types.ObjectId | string, now = new Date()): Promise<{ result: CalendarResult; settings: SettingsView; locations: LocationInput[] }> {
    const t = this.oid(tenantId);
    const [printers, locations, settingsDoc] = await Promise.all([
      this.printers.find({ tenantId: t, active: { $ne: false } }).lean(),
      this.locationsFor(t),
      this.settingsFor(t),
    ]);
    const settings = this.settingsView(settingsDoc);
    const nextJobs = await this.nextJobs.nextJobs(t, printers.map((p) => String(p._id)));
    const result = buildCalendar({
      printers: printers.map((p) => ({ id: String(p._id), name: p.name, location: p.location, active: p.active, status: p.status })),
      locations,
      settings,
      now,
      nextJobs,
    });
    return { result, settings, locations };
  }
}
