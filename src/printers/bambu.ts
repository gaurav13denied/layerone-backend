import {
  BadGatewayException,
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  OnApplicationBootstrap,
  OnModuleDestroy,
  Param,
  Post,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { IsEmail, IsOptional, IsString, MaxLength, MinLength } from 'class-validator';
import { Model, isValidObjectId } from 'mongoose';
import mqtt, { type MqttClient } from 'mqtt';
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { type AuthUser, CurrentUser, Roles } from '../common/auth.guard.js';
import { Role } from '../common/constants.js';
import { Tenant } from '../schemas/index.js';
import { Printer, PrinterAccount, type PrinterAccountDocument } from './printers.schemas.js';

/*
 * Bambu Lab cloud link: the farm signs in with its Bambu account and every
 * printer on that account is listed and kept live.
 *
 *  - HTTP (api.bambulab.com) gives the list of printers on the account.
 *    Its job fields describe the LAST job, not what is happening now, so
 *    they are never used for status.
 *  - Live status (state, percent, minutes left, file name) comes from
 *    Bambu's cloud MQTT feed, the same one Bambu Handy uses.
 *
 * These are Bambu's own endpoints as documented by the community
 * (github.com/Doridian/OpenBambuAPI), NOT an official third-party API:
 * Bambu can change or block them. The password is passed straight to Bambu
 * and never stored or logged; only the access token is kept, encrypted.
 * We only read. The single message we publish is "pushall", which asks a
 * printer to report its full status.
 */
const API = 'https://api.bambulab.com';
const MQTT_URL = 'mqtts://us.mqtt.bambulab.com:8883';
/** The refresh job: every this many minutes each linked account is re-read in turn. */
export const REFRESH_MINUTES = 10;
const LIST_POLL_MS = REFRESH_MINUTES * 60_000;
const PUSHALL_MS = 5 * 60_000; // docs: do not ask more often than this
const WRITE_GAP_MS = 4_000; // at most one database write per printer in this time
const STALE_MS = 3 * 60_000; // no live message for this long = status unknown

class BambuLoginDto {
  @IsEmail() email: string;
  /** Either the password (first step) or the emailed code (second step). */
  @IsOptional() @IsString() @MinLength(1) @MaxLength(200) password?: string;
  @IsOptional() @IsString() @MinLength(4) @MaxLength(12) code?: string;
  @IsOptional() @IsString() @MaxLength(80) label?: string;
  @IsOptional() @IsString() @MaxLength(60) location?: string;
}

/* ----- token encryption (AES-256-GCM, key from TOKEN_ENC_KEY) ----- */
function key() {
  const secret = process.env.TOKEN_ENC_KEY;
  if (!secret) throw new Error('TOKEN_ENC_KEY is required to link printer accounts (see .env.example)');
  return createHash('sha256').update(secret).digest();
}
export function encrypt(text: string) {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key(), iv);
  const body = Buffer.concat([c.update(text, 'utf8'), c.final()]);
  return [iv, c.getAuthTag(), body].map((b) => b.toString('base64url')).join('.');
}
export function decrypt(payload: string) {
  const [iv, tag, body] = payload.split('.').map((p) => Buffer.from(p, 'base64url'));
  const d = createDecipheriv('aes-256-gcm', key(), iv);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(body), d.final()]).toString('utf8');
}

export interface LiveStatus {
  state: string;
  percent: number;
  minutesLeft: number;
  jobName: string;
}

/**
 * Turns a printer's merged MQTT "print" report into our status.
 * gcode_state values seen from Bambu printers: IDLE, PREPARE, SLICING,
 * RUNNING, PAUSE, FINISH, FAILED.
 */
export function liveStatus(print: Record<string, unknown>): LiveStatus | null {
  const g = String(print.gcode_state ?? '').toUpperCase();
  if (!g) return null; // no state reported yet: say nothing rather than guess
  const state =
    g === 'RUNNING' || g === 'PREPARE' || g === 'SLICING' ? 'printing'
    : g === 'PAUSE' ? 'paused'
    : g === 'FINISH' ? 'harvest'
    : g === 'FAILED' ? 'failed'
    : 'idle';
  const active = state === 'printing' || state === 'paused';
  const pct = Math.max(0, Math.min(100, Math.round(Number(print.mc_percent) || 0)));
  const file = String(print.subtask_name || print.gcode_file || '').replace(/\.(gcode|3mf)(\.3mf)?$/i, '');
  return {
    state,
    percent: state === 'harvest' ? 100 : state === 'idle' ? 0 : pct,
    minutesLeft: active ? Math.max(0, Math.round(Number(print.mc_remaining_time) || 0)) : 0,
    jobName: state === 'idle' ? '' : file,
  };
}

class SignInAgain extends Error {}

interface Session {
  client: MqttClient;
  token: string;
  tenantId: unknown;
  /** dev_id -> merged "print" object (P1 / A1 printers send only what changed) */
  reports: Map<string, Record<string, unknown>>;
  lastSeen: Map<string, number>;
  lastWrite: Map<string, number>;
  pending: Map<string, NodeJS.Timeout>;
  devices: Set<string>;
  pushTimer?: NodeJS.Timeout;
}

@Injectable()
export class BambuService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly log = new Logger('Bambu');
  private timer?: NodeJS.Timeout;
  private running = false;
  /** accountId -> live MQTT session */
  private readonly sessions = new Map<string, Session>();

  constructor(
    @InjectModel(PrinterAccount.name) private readonly accounts: Model<PrinterAccount>,
    @InjectModel(Printer.name) private readonly printers: Model<Printer>,
  ) {}

  onApplicationBootstrap() {
    this.timer = setInterval(() => void this.pollAll(), LIST_POLL_MS);
    void this.pollAll(); // reconnect every linked account after a restart
  }

  onModuleDestroy() {
    clearInterval(this.timer);
    for (const id of [...this.sessions.keys()]) this.disconnect(id);
  }

  /* ---------------- HTTP ---------------- */

  private async call(path: string, init: { token?: string; body?: unknown } = {}) {
    let res: Response;
    try {
      res = await fetch(`${API}${path}`, {
        method: init.body ? 'POST' : 'GET',
        headers: {
          'Content-Type': 'application/json',
          ...(init.token ? { Authorization: `Bearer ${init.token}` } : {}),
        },
        body: init.body ? JSON.stringify(init.body) : undefined,
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      throw new BadGatewayException('Could not reach Bambu Lab. Try again in a minute.');
    }
    const data = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    return { status: res.status, data };
  }

  /** Step 1 (password) or step 2 (emailed code). */
  async login(email: string, secret: { password?: string; code?: string }) {
    const { status, data } = await this.call('/v1/user-service/user/login', {
      body: { account: email, ...(secret.code ? { code: secret.code } : { password: secret.password }) },
    });
    if (data?.accessToken) {
      return { token: String(data.accessToken), expiresIn: Number(data.expiresIn) || 7776000 };
    }
    if (data?.loginType === 'verifyCode') return { needsCode: true as const };
    if (data?.tfaKey || data?.loginType === 'tfa') {
      throw new BadRequestException(
        'This Bambu account uses two-step login (authenticator app), which is not supported yet.',
      );
    }
    if (status === 400 || status === 401 || status === 403) {
      throw new BadRequestException(secret.code ? 'That code was not accepted.' : 'Bambu did not accept this email and password.');
    }
    throw new BadGatewayException(`Bambu Lab sign-in failed (${status}). Try again later.`);
  }

  /** Asks Bambu to email a login code. Endpoint is not in the community docs; best effort. */
  async sendCode(email: string) {
    await this.call('/v1/user-service/user/sendemail/code', { body: { email, type: 'codeLogin' } });
  }

  /**
   * Reads the account's printer list, adds new printers, marks offline
   * ones, and makes sure the live feed is connected. Status itself is
   * written only from live MQTT messages.
   */
  async sync(account: PrinterAccountDocument) {
    const withToken = await this.accounts.findById(account._id).select('+tokenEnc');
    if (!withToken?.tokenEnc) throw new SignInAgain();
    const token = decrypt(withToken.tokenEnc);

    const bind = await this.call('/v1/iot-service/api/user/bind', { token });
    if (bind.status === 401 || bind.status === 403) throw new SignInAgain();
    const devices = bind.data?.devices;
    if (!Array.isArray(devices)) throw new Error(`Unexpected reply from Bambu (${bind.status})`);

    const now = new Date();
    const ids: string[] = [];
    for (const d of devices as Record<string, unknown>[]) {
      const serial = String(d.dev_id ?? '');
      if (!serial) continue;
      ids.push(serial);
      const offline = d.online === false;
      await this.printers.updateOne(
        { tenantId: account.tenantId, accountId: account._id, serial },
        {
          $set: {
            model: String(d.dev_product_name ?? d.dev_model_name ?? ''),
            ...(offline
              ? { 'status.state': 'offline', 'status.percent': 0, 'status.minutesLeft': 0, 'status.jobName': '', 'status.updatedAt': now }
              : {}),
          },
          $setOnInsert: {
            name: String(d.name ?? serial),
            brand: 'Bambu Lab',
            location: account.location,
            active: true,
            hasAMS: false,
            // unknown until the printer reports: shown as offline, never guessed
            ...(offline ? {} : { status: { state: 'offline', percent: 0, minutesLeft: 0, jobName: '', updatedAt: null } }),
          },
        },
        { upsert: true },
      );
    }

    await this.connect(String(account._id), account.tenantId, token, ids);
    // ask every printer for its full, current status (not just changes)
    const session = this.sessions.get(String(account._id));
    if (session) for (const id of session.devices) this.pushAll(session, id);
    await this.accounts.updateOne({ _id: account._id }, { status: 'connected', lastError: '', lastSyncAt: now });
    return ids.length;
  }

  /** Sync that never throws: records the problem on the account instead. */
  async safeSync(account: PrinterAccountDocument) {
    try {
      return await this.sync(account);
    } catch (e) {
      const expired = e instanceof SignInAgain;
      if (expired) this.disconnect(String(account._id));
      await this.accounts.updateOne(
        { _id: account._id },
        {
          status: 'error',
          lastError: expired ? 'Bambu sign-in expired. Sign in again.' : `Sync failed: ${(e as Error).message}`.slice(0, 200),
        },
      );
      return -1;
    }
  }

  /**
   * The refresh job. Runs every REFRESH_MINUTES and once at start-up: goes
   * through every linked account one after another (a simple queue, so one
   * slow or broken account never blocks or overlaps the others), re-reads
   * its printer list and asks each printer for its full current status.
   * Between runs, printers keep pushing changes live over MQTT.
   */
  private async pollAll() {
    if (this.running) return;
    this.running = true;
    try {
      const linked = await this.accounts.find({ connection: 'bambu_cloud', linked: true });
      const alive = new Set(linked.map((a) => String(a._id)));
      for (const id of [...this.sessions.keys()]) if (!alive.has(id)) this.disconnect(id); // account was removed
      for (const a of linked) {
        // an expired sign-in stays in error until the person signs in again
        if (a.status === 'error' && a.lastError.includes('Sign in again')) continue;
        await this.safeSync(a);
        await this.markStale(String(a._id));
      }
    } catch (e) {
      this.log.warn(`Poll failed: ${(e as Error).message}`);
    } finally {
      this.running = false;
    }
  }

  /* ---------------- live feed (MQTT) ---------------- */

  private async connect(accountId: string, tenantId: unknown, token: string, deviceIds: string[]) {
    const existing = this.sessions.get(accountId);
    if (existing && existing.token === token) {
      // same sign-in: just pick up printers added to the account since
      for (const id of deviceIds) if (!existing.devices.has(id)) this.watch(existing, id);
      return;
    }
    if (existing) this.disconnect(accountId);

    const pref = await this.call('/v1/design-user-service/my/preference', { token });
    if (pref.status === 401 || pref.status === 403) throw new SignInAgain();
    const uid = pref.data?.uid;
    if (!uid) throw new Error('Bambu did not return a user id for the live feed');

    const client = mqtt.connect(MQTT_URL, {
      username: `u_${uid}`,
      password: token,
      clientId: `layerone_${randomBytes(8).toString('hex')}`,
      reconnectPeriod: 30_000,
      connectTimeout: 20_000,
      keepalive: 60,
      clean: true,
    });
    const session: Session = {
      client, token, tenantId,
      reports: new Map(), lastSeen: new Map(), lastWrite: new Map(), pending: new Map(),
      devices: new Set(),
    };
    this.sessions.set(accountId, session);

    client.on('connect', () => {
      for (const id of deviceIds) this.watch(session, id);
      for (const id of session.devices) this.watch(session, id);
    });
    client.on('message', (topic, payload) => {
      const dev = topic.split('/')[1];
      try {
        const msg = JSON.parse(payload.toString()) as { print?: Record<string, unknown> };
        if (msg.print) this.onReport(accountId, session, dev, msg.print);
      } catch {
        /* not JSON: ignore */
      }
    });
    client.on('error', (err) => {
      const text = String(err?.message ?? err);
      this.log.warn(`Live feed error for account ${accountId}: ${text}`);
      if (/not authori[sz]ed|bad user ?name|password/i.test(text)) {
        this.disconnect(accountId);
        void this.accounts.updateOne(
          { _id: accountId },
          { status: 'error', lastError: 'Bambu sign-in expired. Sign in again.' },
        );
      }
    });
    session.pushTimer = setInterval(() => {
      for (const id of session.devices) this.pushAll(session, id);
    }, PUSHALL_MS);
  }

  private watch(session: Session, dev: string) {
    session.devices.add(dev);
    if (!session.client.connected) return;
    session.client.subscribe(`device/${dev}/report`);
    this.pushAll(session, dev);
  }

  /** Asks a printer for its full status. This is the only thing we ever publish. */
  private pushAll(session: Session, dev: string) {
    if (!session.client.connected) return;
    session.client.publish(
      `device/${dev}/request`,
      JSON.stringify({ pushing: { sequence_id: '0', command: 'pushall', version: 1, push_target: 1 } }),
    );
  }

  private onReport(accountId: string, session: Session, dev: string, print: Record<string, unknown>) {
    session.reports.set(dev, { ...(session.reports.get(dev) ?? {}), ...print });
    session.lastSeen.set(dev, Date.now());
    if (session.pending.has(dev)) return; // a write is already queued
    const wait = Math.max(0, WRITE_GAP_MS - (Date.now() - (session.lastWrite.get(dev) ?? 0)));
    session.pending.set(
      dev,
      setTimeout(() => {
        session.pending.delete(dev);
        session.lastWrite.set(dev, Date.now());
        const status = liveStatus(session.reports.get(dev) ?? {});
        if (!status) return;
        void this.printers
          .updateOne(
            { tenantId: session.tenantId as never, accountId: accountId as never, serial: dev },
            {
              $set: {
                'status.state': status.state,
                'status.percent': status.percent,
                'status.minutesLeft': status.minutesLeft,
                'status.jobName': status.jobName,
                'status.updatedAt': new Date(),
              },
            },
          )
          .catch((e) => this.log.warn(`Could not save status: ${(e as Error).message}`));
      }, wait),
    );
  }

  /** A printer that has gone quiet is shown as offline, not with old numbers. */
  private async markStale(accountId: string) {
    const session = this.sessions.get(accountId);
    if (!session) return;
    const cutoff = Date.now() - STALE_MS;
    const quiet = [...session.devices].filter((d) => (session.lastSeen.get(d) ?? 0) < cutoff);
    if (!quiet.length) return;
    await this.printers.updateMany(
      { tenantId: session.tenantId as never, accountId: accountId as never, serial: { $in: quiet }, 'status.state': { $ne: 'offline' }, 'status.updatedAt': { $lt: new Date(cutoff) } },
      { $set: { 'status.state': 'offline', 'status.minutesLeft': 0 } },
    );
    for (const d of quiet) this.pushAll(session, d);
  }

  disconnect(accountId: string) {
    const s = this.sessions.get(accountId);
    if (!s) return;
    clearInterval(s.pushTimer);
    for (const t of s.pending.values()) clearTimeout(t);
    s.client.end(true);
    this.sessions.delete(accountId);
  }

  /** For the UI: how many of an account's printers are reporting live right now. */
  liveCount(accountId: string) {
    const s = this.sessions.get(accountId);
    if (!s) return 0;
    const cutoff = Date.now() - STALE_MS;
    return [...s.devices].filter((d) => (s.lastSeen.get(d) ?? 0) >= cutoff).length;
  }
}

@Roles(Role.TenantAdmin, Role.Manager)
@Controller('printer-accounts')
export class BambuController {
  constructor(
    private readonly bambu: BambuService,
    @InjectModel(Tenant.name) private readonly tenants: Model<Tenant>,
    @InjectModel(PrinterAccount.name) private readonly accounts: Model<PrinterAccount>,
  ) {}

  private async gate(me: AuthUser) {
    const ok = await this.tenants.exists({ _id: me.tenantId, modules: 'printing' });
    if (!ok) throw new ForbiddenException('Printing is not switched on for this farm');
  }

  /**
   * Sign in to Bambu. First call sends the password; if Bambu asks for the
   * emailed code the reply is { step: 'code' } and the second call sends it.
   */
  @Post('bambu/login')
  async login(@CurrentUser() me: AuthUser, @Body() dto: BambuLoginDto) {
    await this.gate(me);
    if (!dto.password && !dto.code) throw new BadRequestException('Enter your Bambu password');
    const email = dto.email.toLowerCase().trim();
    const result = await this.bambu.login(email, { password: dto.password, code: dto.code });
    if ('needsCode' in result) {
      await this.bambu.sendCode(email).catch(() => undefined);
      return { step: 'code' as const };
    }

    const account = await this.accounts.findOneAndUpdate(
      { tenantId: me.tenantId!, connection: 'bambu_cloud', identifier: email },
      {
        $set: {
          linked: true,
          tokenEnc: encrypt(result.token),
          tokenExpiresAt: new Date(Date.now() + result.expiresIn * 1000),
          status: 'connected',
          lastError: '',
          ...(dto.location ? { location: dto.location } : {}),
        },
        $setOnInsert: { label: dto.label?.trim() || `Bambu · ${email}` },
      },
      { upsert: true, returnDocument: 'after' },
    );
    const printers = await this.bambu.safeSync(account);
    return { step: 'done' as const, id: String(account._id), printers };
  }

  @Post(':id/sync')
  async syncNow(@CurrentUser() me: AuthUser, @Param('id') id: string) {
    await this.gate(me);
    const account = isValidObjectId(id)
      ? await this.accounts.findOne({ _id: id, tenantId: me.tenantId!, linked: true })
      : null;
    if (!account) throw new NotFoundException('Linked account not found');
    const printers = await this.bambu.safeSync(account);
    if (printers < 0) {
      const fresh = await this.accounts.findById(account._id).lean();
      throw new BadRequestException(fresh?.lastError || 'Sync failed');
    }
    return { ok: true, printers, live: this.bambu.liveCount(String(account._id)) };
  }
}
