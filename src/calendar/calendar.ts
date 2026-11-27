import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  Header,
  NotFoundException,
  Patch,
  Post,
  Query,
  UnauthorizedException,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { ArrayMaxSize, ArrayUnique, IsArray, IsBoolean, IsInt, IsMongoId, IsOptional, IsString, Matches, Max, MaxLength, Min, MinLength } from 'class-validator';
import { Model, Types } from 'mongoose';
import { randomBytes } from 'node:crypto';
import { type AuthUser, CurrentUser, Public, Roles } from '../common/auth.guard.js';
import { Role } from '../common/constants.js';
import { Tenant } from '../schemas/index.js';
import { GoogleCalendarSync } from './calendar.google.js';
import { buildIcs } from './calendar.ics.js';
import { NextJobService } from './calendar.next-job.js';
import { CalendarSettings } from './calendar.schemas.js';
import { CalendarService } from './calendar.service.js';
import { OrderCalendarService } from './calendar.orders.js';
import { FARM_TIME_ZONE, dayKey } from './calendar.time.js';

/** Spec "Who can do what", Printers & capacity: owner and manager edit, operator views, packer and accountant have no access. */
const VIEW = [Role.TenantAdmin, Role.Manager, Role.Operator];
const EDIT = [Role.TenantAdmin, Role.Manager];
/** Both must be switched on: the calendar is a view of the printers. */
const MODULES_NEEDED = ['printing', 'calendar'];
const FEED_PATH = '/calendar/feed.ics';
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;

class SettingsDto {
  @IsOptional() @IsInt() @Min(0) @Max(120) reminderMinutes?: number;
  @IsOptional() @IsInt() @Min(5) @Max(120) eventMinutes?: number;
  @IsOptional() @Matches(/^([01]\d|2[0-3]):[0-5]\d$/, { message: 'Evening reminder time must be HH:mm, like 20:30' })
  eveningReminderAt?: string;
  @IsOptional() @IsBoolean() showOrders?: boolean;
  @IsOptional() @IsArray() @ArrayMaxSize(100) @ArrayUnique() @IsMongoId({ each: true }) locations?: string[];
}

class GoogleFinishDto {
  @IsString() @MinLength(1) @MaxLength(2048) code: string;
  @IsString() @MinLength(20) @MaxLength(200) state: string;
}

@Roles(...VIEW)
@Controller('calendar')
export class CalendarController {
  constructor(
    @InjectModel(Tenant.name) private readonly tenants: Model<Tenant>,
    @InjectModel(CalendarSettings.name) private readonly settings: Model<CalendarSettings>,
    private readonly calendar: CalendarService,
    private readonly google: GoogleCalendarSync,
    private readonly nextJobs: NextJobService,
    private readonly orderCalendar: OrderCalendarService,
  ) {}

  private async gate(me: AuthUser, roles?: Role[]) {
    const ok = await this.tenants.exists({ _id: me.tenantId, modules: { $all: MODULES_NEEDED } });
    if (!ok) throw new ForbiddenException('The printer calendar is not switched on for this farm');
    if (roles && !roles.includes(me.role)) throw new ForbiddenException('You do not have access to this');
  }

  private async feedView(tenantId: Types.ObjectId) {
    const doc = await this.settings.findOne({ tenantId }).select('+feedToken feedTokenCreatedAt').lean();
    return doc?.feedToken
      ? { enabled: true, path: `${FEED_PATH}?token=${doc.feedToken}`, createdAt: doc.feedTokenCreatedAt }
      : { enabled: false, path: null, createdAt: null };
  }

  /** Everything the calendar screen needs in one call. Computed from live printer status; nothing is stored. */
  @Get()
  async agenda(@CurrentUser() me: AuthUser) {
    await this.gate(me);
    const { result, settings, locations } = await this.calendar.build(me.tenantId!, new Date());
    return {
      ...result,
      timeZone: FARM_TIME_ZONE,
      settings,
      locations,
      multiLocation: locations.filter((l) => l.active !== false).length > 1,
      /** False until the weekly plan supplies next jobs; the screen then says "next —". */
      nextJobsKnown: this.nextJobs.hasProvider,
      google: await this.google.status(me.tenantId!),
      feed: await this.feedView(me.tenantId!),
    };
  }

  /** Orders received in one month, for the calendar screen. Empty unless the farm switched it on. */
  @Get('orders')
  async orderMonth(@CurrentUser() me: AuthUser, @Query('month') month?: string) {
    await this.gate(me);
    const wanted = month ?? dayKey(new Date()).slice(0, 7);
    if (typeof wanted !== 'string' || !/^20\d{2}-(0[1-9]|1[0-2])$/.test(wanted)) throw new BadRequestException('Pick a month like 2026-11');
    const { showOrders } = this.calendar.settingsView(await this.calendar.settingsFor(me.tenantId!));
    const [y, m] = wanted.split('-').map(Number);
    const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
    return {
      enabled: showOrders,
      month: wanted,
      today: dayKey(new Date()),
      /** Which kinds of order this farm has: 'order' (farm orders), 'shop' (online). */
      kinds: await this.orderCalendar.kinds(me.tenantId!),
      entries: showOrders ? await this.orderCalendar.list(me.tenantId!, `${wanted}-01`, `${wanted}-${last}`) : [],
    };
  }

  @Get('settings')
  async getSettings(@CurrentUser() me: AuthUser) {
    await this.gate(me);
    return this.calendar.settingsView(await this.calendar.settingsFor(me.tenantId!));
  }

  @Patch('settings')
  async updateSettings(@CurrentUser() me: AuthUser, @Body() dto: SettingsDto) {
    await this.gate(me, EDIT);
    const set: Record<string, unknown> = {};
    if (dto.reminderMinutes !== undefined) set.reminderMinutes = dto.reminderMinutes;
    if (dto.eventMinutes !== undefined) set.eventMinutes = dto.eventMinutes;
    if (dto.eveningReminderAt !== undefined) set.eveningReminderAt = dto.eveningReminderAt;
    if (dto.showOrders !== undefined) set.showOrders = dto.showOrders;
    if (dto.locations !== undefined) {
      // only this farm's own locations may be chosen
      const mine = new Set((await this.calendar.locationsFor(me.tenantId!)).map((l) => l.id));
      if (dto.locations.some((id) => !mine.has(id))) throw new BadRequestException('Pick locations from your own list');
      set.locations = dto.locations.map((id) => new Types.ObjectId(id));
    }
    await this.calendar.settingsFor(me.tenantId!);
    if (Object.keys(set).length) await this.settings.updateOne({ tenantId: me.tenantId }, { $set: set });
    return this.calendar.settingsView(await this.calendar.settingsFor(me.tenantId!));
  }

  /* ---------- Google Calendar (direct sync) ---------- */

  /** Sends the owner to Google. The Google account chosen there receives this farm's calendar. */
  @Post('google/start')
  async googleStart(@CurrentUser() me: AuthUser) {
    await this.gate(me, [Role.TenantAdmin]);
    return this.google.start(me.tenantId!, me.id);
  }

  @Post('google/finish')
  async googleFinish(@CurrentUser() me: AuthUser, @Body() dto: GoogleFinishDto) {
    await this.gate(me, [Role.TenantAdmin]);
    return this.google.finish(me.tenantId!, me.id, dto.code, dto.state);
  }

  @Post('google/sync')
  async googleSync(@CurrentUser() me: AuthUser) {
    await this.gate(me, EDIT);
    const result = await this.google.syncFarm(me.tenantId!);
    return { ...result, google: await this.google.status(me.tenantId!) };
  }

  @Delete('google')
  async googleDisconnect(@CurrentUser() me: AuthUser) {
    await this.gate(me, [Role.TenantAdmin]);
    return this.google.disconnect(me.tenantId!);
  }

  /* ---------- calendar link (iCalendar feed) ---------- */

  @Get('feed')
  async feed(@CurrentUser() me: AuthUser) {
    await this.gate(me);
    return this.feedView(me.tenantId!);
  }

  /** Creates the link, or replaces it: the old link stops working at once. */
  @Post('feed-token')
  async rotateFeed(@CurrentUser() me: AuthUser) {
    await this.gate(me, [Role.TenantAdmin]);
    await this.calendar.settingsFor(me.tenantId!);
    const feedToken = randomBytes(32).toString('base64url');
    await this.settings.updateOne({ tenantId: me.tenantId }, { $set: { feedToken, feedTokenCreatedAt: new Date() } });
    return this.feedView(me.tenantId!);
  }

  /** Switches the link off. */
  @Delete('feed-token')
  async removeFeed(@CurrentUser() me: AuthUser) {
    await this.gate(me, [Role.TenantAdmin]);
    await this.settings.updateOne({ tenantId: me.tenantId }, { $unset: { feedToken: 1 }, $set: { feedTokenCreatedAt: null } });
    return this.feedView(me.tenantId!);
  }

  /**
   * Read by calendar apps ("From URL" in Google Calendar, "Add subscribed
   * calendar" on a phone), which cannot sign in. The long random token in the
   * link is the only credential, and it names the farm: the tenant never
   * comes from anything else in the request.
   */
  @Public()
  @Get('feed.ics')
  @Header('Content-Type', 'text/calendar; charset=utf-8')
  @Header('Cache-Control', 'no-store')
  async ics(@Query('token') token?: string) {
    if (typeof token !== 'string' || !TOKEN_RE.test(token)) throw new UnauthorizedException('This calendar link is not valid');
    const doc = await this.settings.findOne({ feedToken: token }).select('tenantId').lean();
    const tenant = doc
      ? await this.tenants.exists({ _id: doc.tenantId, status: 'active', modules: { $all: MODULES_NEEDED } })
      : null;
    if (!doc || !tenant) throw new NotFoundException('This calendar link no longer works');
    const now = new Date();
    const { result, locations } = await this.calendar.build(doc.tenantId, now);
    return buildIcs({
      events: result.events,
      now,
      scope: String(doc.tenantId),
      timeZone: FARM_TIME_ZONE,
      showLocation: locations.filter((l) => l.active !== false).length > 1,
    });
  }
}
