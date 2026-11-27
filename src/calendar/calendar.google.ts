import {
  BadRequestException,
  Injectable,
  Logger,
  ServiceUnavailableException,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { createHash, randomBytes } from 'node:crypto';
import { decrypt, encrypt } from '../printers/bambu.js';
import { Tenant } from '../schemas/index.js';
import {
  GOOGLE_SCOPE,
  GoogleError,
  authorizeUrl,
  createCalendar,
  deleteEvent,
  exchangeCode,
  googleConfigured,
  googleRedirectUri,
  insertEvent,
  patchEvent,
  refreshAccess,
  revokeToken,
} from './calendar.google.api.js';
import { type SyncRecord, planSync } from './calendar.google.plan.js';
import { GoogleCalendarLink } from './calendar.google.schemas.js';
import { OrderCalendarService } from './calendar.orders.js';
import { type OrderRecord, planOrders } from './calendar.orders.plan.js';
import { CalendarService } from './calendar.service.js';
import { FARM_TIME_ZONE, dayKey } from './calendar.time.js';

export const GOOGLE_CALENDAR_NAME = 'Printer finishes';
export const GOOGLE_ORDERS_CALENDAR_NAME = 'Orders received';
/** How far back orders are put on the calendar, and kept up to date there. */
export const ORDER_DAYS_BACK = 90;
export const GOOGLE_NOT_CONNECTED_NOTE =
  'Google Calendar is not connected. Connect it to put every plate finish on a Google calendar, with a reminder.';
export const GOOGLE_NOT_SET_UP_NOTE =
  'Google Calendar is not connected: sign-in with Google has not been set up on the LayerOne server yet.';
const RECONNECT_NOTE =
  'Google no longer accepts the saved sign-in. Connect again. (While the Google app is in "Testing", a sign-in lasts only 7 days.)';

/** How often connected farms are brought up to date. Google is called only when something changed. */
export const GOOGLE_SYNC_MS = 60_000;
const STATE_LIFE_MS = 10 * 60_000;
/** The calendar needs both: it is a view of the printers. */
const MODULES_NEEDED = ['printing', 'calendar'];

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
/** Google event ids allow a-v and 0-9; hex fits. */
const newEventId = () => randomBytes(16).toString('hex');
const gone = (e: unknown) => e instanceof GoogleError && (e.status === 404 || e.status === 410);

export interface SyncResult {
  created: number;
  updated: number;
  deleted: number;
  error: string;
}
const nothing = (error = ''): SyncResult => ({ created: 0, updated: 0, deleted: 0, error });

class ReconnectNeeded extends Error {}
class CalendarGone extends Error {
  constructor(readonly which: 'printers' | 'orders') {
    super();
  }
}

/** One change to one Google event; `R` is what is remembered about it. */
type Tracked = { slot: string; googleId: string; signature: string };
type Change<R extends Tracked> = { type: 'create' | 'update'; record: R; body: object } | { type: 'delete'; record: R };

@Injectable()
export class GoogleCalendarSync implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger('GoogleCalendar');
  private timer: ReturnType<typeof setInterval> | null = null;
  /** One run per farm at a time, so two runs never create the same event twice. */
  private readonly running = new Map<string, Promise<SyncResult>>();
  private readonly access = new Map<string, { token: string; until: number }>();

  constructor(
    @InjectModel(GoogleCalendarLink.name) private readonly links: Model<GoogleCalendarLink>,
    @InjectModel(Tenant.name) private readonly tenants: Model<Tenant>,
    private readonly calendar: CalendarService,
    private readonly orderCalendar: OrderCalendarService,
  ) {}

  onModuleInit() {
    // tests call syncFarm() themselves
    if (process.env.VITEST) return;
    this.timer = setInterval(() => void this.syncAll(), GOOGLE_SYNC_MS);
    this.timer.unref?.();
  }
  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /* ---------- connection ---------- */

  async status(tenantId: Types.ObjectId) {
    const link = await this.links.findOne({ tenantId }).select('+refreshTokenEnc').lean();
    const available = googleConfigured();
    const connected = !!link?.refreshTokenEnc && link.status === 'connected';
    const needsReconnect = link?.status === 'reconnect';
    const note = !available
      ? GOOGLE_NOT_SET_UP_NOTE
      : needsReconnect
        ? RECONNECT_NOTE
        : connected
          ? `Plate finishes are written to the "${GOOGLE_CALENDAR_NAME}" calendar in the connected Google account.`
          : GOOGLE_NOT_CONNECTED_NOTE;
    return {
      available,
      connected,
      needsReconnect,
      note,
      calendarName: GOOGLE_CALENDAR_NAME,
      connectedAt: connected ? (link?.connectedAt ?? null) : null,
      lastSyncAt: connected ? (link?.lastSyncAt ?? null) : null,
      lastError: connected ? (link?.lastError ?? '') : '',
      eventCount: connected ? (link?.records?.length ?? 0) : 0,
      ordersCalendarName: GOOGLE_ORDERS_CALENDAR_NAME,
      orderEventCount: connected ? (link?.orderRecords?.length ?? 0) : 0,
    };
  }

  private requireSetUp() {
    if (!googleConfigured()) throw new ServiceUnavailableException(GOOGLE_NOT_SET_UP_NOTE);
  }

  /** Step 1: the address of Google's sign-in page, tied to this farm and this person. */
  async start(tenantId: Types.ObjectId, userId: string) {
    this.requireSetUp();
    const state = randomBytes(32).toString('base64url');
    await this.links.updateOne(
      { tenantId },
      {
        $set: { stateHash: sha(state), stateExpiresAt: new Date(Date.now() + STATE_LIFE_MS), stateUserId: new Types.ObjectId(userId) },
      },
      { upsert: true, setDefaultsOnInsert: true },
    );
    return { url: authorizeUrl(state), redirectUri: googleRedirectUri() };
  }

  /** Step 2: Google sent the same person back with a one-time code. */
  async finish(tenantId: Types.ObjectId, userId: string, code: string, state: string) {
    this.requireSetUp();
    // taken and cleared in one step: a state works once, for the farm and person who started
    const pending = await this.links.findOneAndUpdate(
      { tenantId, stateUserId: new Types.ObjectId(userId), stateHash: sha(state), stateExpiresAt: { $gt: new Date() } },
      { $unset: { stateHash: 1 }, $set: { stateExpiresAt: null, stateUserId: null } },
    );
    if (!pending) throw new BadRequestException('This Google sign-in has expired. Press Connect Google Calendar again.');

    let tokens: Awaited<ReturnType<typeof exchangeCode>>;
    try {
      tokens = await exchangeCode(code);
    } catch (e) {
      this.log.warn(`Sign-in failed: ${(e as Error).message}`);
      throw new BadRequestException('Google did not accept the sign-in. Press Connect Google Calendar again.');
    }
    // Google lets a person untick a permission and still continue
    if (!tokens.scopes.includes(GOOGLE_SCOPE)) {
      throw new BadRequestException('The calendar permission was not allowed. Connect again and keep the calendar box ticked.');
    }
    if (!tokens.refreshToken) {
      throw new BadRequestException('Google did not give a lasting sign-in. Remove LayerOne from your Google account permissions, then connect again.');
    }
    this.access.set(String(tenantId), { token: tokens.accessToken, until: Date.now() + (tokens.expiresIn - 60) * 1000 });
    await this.links.updateOne(
      { tenantId },
      {
        $set: {
          refreshTokenEnc: encrypt(tokens.refreshToken),
          status: 'connected',
          connectedAt: new Date(),
          connectedBy: new Types.ObjectId(userId),
          lastError: '',
        },
      },
    );
    await this.syncFarm(tenantId);
    return this.status(tenantId);
  }

  /** Forgets the sign-in. The calendar already in Google is left as it is. */
  async disconnect(tenantId: Types.ObjectId) {
    await this.running.get(String(tenantId))?.catch(() => undefined);
    const link = await this.links.findOne({ tenantId }).select('+refreshTokenEnc').lean();
    if (link?.refreshTokenEnc) {
      try {
        await revokeToken(decrypt(link.refreshTokenEnc));
      } catch (e) {
        this.log.warn(`Google was not told about the disconnect: ${(e as Error).message}`);
      }
    }
    this.access.delete(String(tenantId));
    await this.links.updateOne(
      { tenantId },
      { $unset: { refreshTokenEnc: 1, stateHash: 1 }, $set: { status: '', connectedAt: null, connectedBy: null, lastError: '', lastSyncAt: null } },
    );
    return this.status(tenantId);
  }

  /* ---------- sync ---------- */

  async syncAll(now = new Date()) {
    if (!googleConfigured()) return;
    try {
      const rows = await this.links.find({ status: 'connected' }).select('tenantId').lean();
      for (const r of rows) await this.syncFarm(r.tenantId, now);
    } catch (e) {
      this.log.error(`Scheduled sync failed: ${(e as Error).message}`);
    }
  }

  /** Brings one farm's Google calendar up to date. Never throws: a failure is kept on the connection. */
  syncFarm(tenantId: Types.ObjectId, now = new Date()): Promise<SyncResult> {
    const key = String(tenantId);
    let run = this.running.get(key);
    if (!run) {
      run = this.run(tenantId, now)
        .catch((e) => this.failed(tenantId, e))
        .finally(() => this.running.delete(key));
      this.running.set(key, run);
    }
    return run;
  }

  private async failed(tenantId: Types.ObjectId, e: unknown): Promise<SyncResult> {
    if (e instanceof ReconnectNeeded) {
      this.access.delete(String(tenantId));
      await this.links.updateOne({ tenantId }, { $set: { status: 'reconnect', lastError: RECONNECT_NOTE } });
      return nothing(RECONNECT_NOTE);
    }
    if (e instanceof CalendarGone) {
      // deleted in Google, or another account was connected: make a fresh one next time
      const reset = e.which === 'orders' ? { ordersCalendarId: '', orderRecords: [] } : { calendarId: '', records: [] };
      await this.links.updateOne({ tenantId }, { $set: { ...reset, lastError: '' } });
      return nothing('The Google calendar was not found. A new one will be made.');
    }
    const message = e instanceof GoogleError ? e.message : 'The calendar could not be updated';
    if (e instanceof GoogleError && e.status === 401) this.access.delete(String(tenantId));
    this.log.warn(`Sync failed for farm ${String(tenantId)}: ${(e as Error).message}`);
    await this.links.updateOne({ tenantId }, { $set: { lastError: message } });
    return nothing(message);
  }

  private async accessToken(tenantId: Types.ObjectId, refreshTokenEnc: string) {
    const key = String(tenantId);
    const cached = this.access.get(key);
    if (cached && cached.until > Date.now()) return cached.token;
    let refresh: string;
    try {
      refresh = decrypt(refreshTokenEnc);
    } catch {
      throw new ReconnectNeeded(); // TOKEN_ENC_KEY changed
    }
    try {
      const fresh = await refreshAccess(refresh);
      this.access.set(key, { token: fresh.accessToken, until: Date.now() + (fresh.expiresIn - 60) * 1000 });
      return fresh.accessToken;
    } catch (e) {
      if (e instanceof GoogleError && e.code === 'invalid_grant') throw new ReconnectNeeded();
      throw e;
    }
  }

  private async run(tenantId: Types.ObjectId, now: Date): Promise<SyncResult> {
    if (!googleConfigured()) return nothing();
    const link = await this.links.findOne({ tenantId, status: 'connected' }).select('+refreshTokenEnc').lean();
    if (!link?.refreshTokenEnc) return nothing();
    const allowed = await this.tenants.exists({ _id: tenantId, status: 'active', modules: { $all: MODULES_NEEDED } });
    if (!allowed) return nothing();

    const { result, settings, locations } = await this.calendar.build(tenantId, now);
    let calendarId = link.calendarId;
    let records: SyncRecord[] = calendarId ? (link.records ?? []) : [];
    const plan = planSync({
      records,
      events: result.events,
      states: Object.fromEntries(result.timeline.map((r) => [r.printerId, r.state])),
      now,
      eventMinutes: settings.eventMinutes,
      timeZone: FARM_TIME_ZONE,
      locationIds: locations.filter((l) => l.active !== false).map((l) => l.id),
      newId: newEventId,
    });

    const done = nothing();
    let token = '';
    if (plan.ops.length || !calendarId) {
      token = await this.accessToken(tenantId, link.refreshTokenEnc);
      if (!calendarId) {
        calendarId = await createCalendar(token, GOOGLE_CALENDAR_NAME, FARM_TIME_ZONE);
        if (!calendarId) throw new GoogleError('Google did not return the new calendar', 502);
        await this.links.updateOne({ tenantId }, { $set: { calendarId, records: [] } });
      }
    }

    // `records` is what is on Google right now; it is saved after every call, so a stop half way loses nothing
    const others = (slot: string) => records.filter((r) => r.slot !== slot);
    const save = () => this.links.updateOne({ tenantId }, { $set: { records } });
    for (const op of plan.ops) {
      await this.apply<SyncRecord>(op, token, calendarId, 'printers', {
        remember: async (r) => {
          records = [...others(r.slot), r];
          await save();
        },
        forget: async (r) => {
          records = records.filter((x) => x.googleId !== r.googleId);
          await save();
        },
        done,
      });
    }

    const kept = new Map(plan.keep.map((r) => [r.slot, r]));
    const live = new Set([...kept.keys(), ...plan.ops.filter((o) => o.type !== 'delete').map((o) => o.record.slot)]);
    // retired slots drop out here; their past events stay on Google
    records = records.filter((r) => live.has(r.slot)).map((r) => kept.get(r.slot) ?? r);
    await this.links.updateOne({ tenantId }, { $set: { records } });
    await this.runOrders(tenantId, now, { ...link, refreshTokenEnc: link.refreshTokenEnc }, settings.showOrders, done);
    await this.links.updateOne({ tenantId }, { $set: { lastSyncAt: now, lastError: '' } });
    return done;
  }

  /** The "Orders received" calendar: one all-day event per order, only if the farm asked for it. */
  private async runOrders(
    tenantId: Types.ObjectId,
    now: Date,
    link: { refreshTokenEnc: string; ordersCalendarId?: string; orderRecords?: OrderRecord[] },
    enabled: boolean,
    done: SyncResult,
  ) {
    let calendarId = link.ordersCalendarId ?? '';
    let records: OrderRecord[] = calendarId ? (link.orderRecords ?? []) : [];
    if (!enabled && !records.length) return;
    const from = dayKey(new Date(now.getTime() - ORDER_DAYS_BACK * 86_400_000));
    const ops = planOrders({
      records,
      entries: enabled ? await this.orderCalendar.list(tenantId, from) : [],
      enabled,
      from,
      newId: newEventId,
    });
    if (!ops.length) return;
    const token = await this.accessToken(tenantId, link.refreshTokenEnc);
    if (!calendarId) {
      calendarId = await createCalendar(token, GOOGLE_ORDERS_CALENDAR_NAME, FARM_TIME_ZONE);
      if (!calendarId) throw new GoogleError('Google did not return the new calendar', 502);
      await this.links.updateOne({ tenantId }, { $set: { ordersCalendarId: calendarId, orderRecords: [] } });
    }
    const save = () => this.links.updateOne({ tenantId }, { $set: { orderRecords: records } });
    for (const op of ops) {
      await this.apply<OrderRecord>(op, token, calendarId, 'orders', {
        remember: async (r) => {
          records = [...records.filter((x) => x.slot !== r.slot), r];
          await save();
        },
        forget: async (r) => {
          records = records.filter((x) => x.googleId !== r.googleId);
          await save();
        },
        done,
      });
    }
  }

  private async apply<R extends Tracked>(
    op: Change<R>,
    token: string,
    calendarId: string,
    which: 'printers' | 'orders',
    store: { remember: (r: R) => Promise<void>; forget: (r: R) => Promise<void>; done: SyncResult },
  ) {
    if (op.type === 'delete') {
      try {
        await deleteEvent(token, calendarId, op.record.googleId);
      } catch (e) {
        if (!gone(e)) throw e; // already removed by hand
      }
      store.done.deleted += 1;
      await store.forget(op.record);
      return;
    }
    if (op.type === 'update') {
      try {
        await patchEvent(token, calendarId, op.record.googleId, op.body);
        store.done.updated += 1;
        await store.remember(op.record);
        return;
      } catch (e) {
        if (!gone(e)) throw e;
      }
    }
    // new, or the event is not on Google after all
    const record = op.type === 'create' ? op.record : { ...op.record, googleId: newEventId() };
    // noted first, as unconfirmed: if the reply is lost, the next run updates this id instead of adding a second event
    await store.remember({ ...record, signature: '' });
    try {
      await insertEvent(token, calendarId, record.googleId, op.body);
    } catch (e) {
      if (gone(e)) throw new CalendarGone(which);
      throw e;
    }
    store.done.created += 1;
    await store.remember(record);
  }
}
