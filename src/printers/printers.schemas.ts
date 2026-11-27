import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument, Schema as MSchema, Types } from 'mongoose';

/** How a group of printers is reached. One farm can mix several of these. */
export const CONNECTIONS = [
  { key: 'bambu_cloud', brand: 'Bambu Lab', label: 'Bambu Lab account (email login)', via: 'login', identifier: 'Bambu account email', help: 'Sign in with your Bambu account. Every printer on it is listed automatically.' },
  { key: 'bambu_lan', brand: 'Bambu Lab', label: 'Bambu Lab (LAN mode)', via: 'connector', identifier: 'Printer IP address', help: 'For printers kept off the cloud. Needs the access code on the connector PC.' },
  { key: 'moonraker', brand: 'Klipper', label: 'Klipper (Moonraker)', via: 'connector', identifier: 'Moonraker URL, e.g. http://192.168.1.40:7125', help: 'Voron, Creality K1, Sovol, Elegoo and other Klipper printers.' },
  { key: 'prusalink', brand: 'Prusa', label: 'Prusa (PrusaLink)', via: 'connector', identifier: 'PrusaLink URL', help: 'MK4, XL, MINI and Core One.' },
  { key: 'octoprint', brand: 'OctoPrint', label: 'OctoPrint', via: 'connector', identifier: 'OctoPrint URL', help: 'Any printer driven by an OctoPrint server.' },
  { key: 'manual', brand: 'Other', label: 'Manual (any brand)', via: 'manual', identifier: 'Brand or note', help: 'No live link. The team taps Started and Finished.' },
] as const;
export const CONNECTION_KEYS = CONNECTIONS.map((c) => c.key) as string[];

/** Connector types with exactly one printer per account; the connector uses the address as its serial. */
export const ADDRESS_CONNECTIONS = ['moonraker', 'prusalink', 'octoprint'];

/** The serial the connector derives from a printer address (connector/src/config.js printerUrl). '' when it is not an address. */
export function addressSerial(identifier: string): string {
  let s = identifier.trim();
  if (!s) return '';
  if (!/^https?:\/\//i.test(s)) s = `http://${s}`;
  try {
    const u = new URL(s);
    return new URL(`${u.protocol}//${u.host}`.toLowerCase()).host.slice(0, 80);
  } catch {
    return '';
  }
}

export const PRINTER_STATES =['printing', 'paused', 'harvest', 'idle', 'failed', 'offline'];

/* One login / endpoint that brings in one or more printers. No passwords are
 * stored here: brand credentials stay on the farm's connector PC (spec:
 * "Secure credentials"). `identifier` is the non-secret handle. */
@Schema({ timestamps: true })
export class PrinterAccount {
  @Prop({ type: MSchema.Types.ObjectId, ref: 'Tenant', required: true, index: true }) tenantId: Types.ObjectId;
  @Prop({ type: String, required: true, trim: true }) label: string;
  @Prop({ type: String, enum: CONNECTION_KEYS, required: true }) connection: string;
  @Prop({ type: String, trim: true, default: '' }) identifier: string;
  @Prop({ type: String, trim: true, default: '' }) location: string;
  @Prop({ type: String, enum: ['waiting', 'connected', 'error'], default: 'waiting' }) status: string;
  @Prop({ type: String, default: '' }) lastError: string;
  @Prop({ type: Date, default: null }) lastSyncAt: Date | null;
  /** True when the farm signed in to the brand from our app (Bambu email link). */
  @Prop({ type: Boolean, default: false }) linked: boolean;
  /** Brand access token, AES-256-GCM encrypted. Never returned by the API. */
  @Prop({ type: String, select: false }) tokenEnc?: string;
  @Prop({ type: Date, default: null }) tokenExpiresAt: Date | null;
  /** Old connector addresses (as serials). A connector still posting one is ignored, so no duplicate printer appears. */
  @Prop({ type: [String], default: [] }) staleSerials: string[];
  createdAt: Date;
}
export type PrinterAccountDocument = HydratedDocument<PrinterAccount>;
export const PrinterAccountSchema = SchemaFactory.createForClass(PrinterAccount);

@Schema({ _id: false })
export class LiveStatus {
  @Prop({ type: String, enum: PRINTER_STATES, default: 'idle' }) state: string;
  @Prop({ type: Number, default: 0 }) percent: number;
  @Prop({ type: Number, default: 0 }) minutesLeft: number;
  @Prop({ type: String, default: '' }) jobName: string;
  @Prop({ type: Date, default: null }) updatedAt: Date | null;
}

@Schema({ timestamps: true })
export class Printer {
  @Prop({ type: MSchema.Types.ObjectId, ref: 'Tenant', required: true, index: true }) tenantId: Types.ObjectId;
  /** Empty for a printer added by hand outside any account. */
  @Prop({ type: MSchema.Types.ObjectId, ref: 'PrinterAccount', default: null }) accountId: Types.ObjectId | null;
  @Prop({ type: String, required: true, trim: true }) name: string;
  @Prop({ type: String, trim: true, default: '' }) brand: string;
  @Prop({ type: String, trim: true, default: '' }) model: string;
  /** Unique per account; how a synced printer is recognised next time. */
  @Prop({ type: String, trim: true, default: '' }) serial: string;
  @Prop({ type: Boolean, default: false }) hasAMS: boolean;
  @Prop({ type: String, trim: true, default: '' }) location: string;
  /** false = out of service (or deleted). The plan, calendar, Home and job log only look at active printers. */
  @Prop({ type: Boolean, default: true }) active: boolean;
  /* "Delete" keeps the record: past jobs and plan rows still find its name, and a
   * sync matches it by account + serial instead of adding it again. Always with active = false. */
  @Prop({ type: Date, default: null }) removedAt: Date | null;
  /** Deleted together with its account: it cannot be restored. */
  @Prop({ type: Boolean, default: false }) accountRemoved: boolean;
  @Prop({ type: SchemaFactory.createForClass(LiveStatus), default: () => ({}) }) status: LiveStatus;
  createdAt: Date;
}
export type PrinterDocument = HydratedDocument<Printer>;
export const PrinterSchema = SchemaFactory.createForClass(Printer);
PrinterSchema.index({ tenantId: 1, accountId: 1, serial: 1 });

/* The small program on the farm's always-on PC. It signs in to each brand
 * and posts printer lists and status here with its key. */
@Schema({ timestamps: true })
export class Connector {
  @Prop({ type: MSchema.Types.ObjectId, ref: 'Tenant', required: true, index: true }) tenantId: Types.ObjectId;
  @Prop({ type: String, required: true, trim: true }) name: string;
  @Prop({ type: String, required: true, unique: true }) keyHash: string;
  @Prop({ type: String, required: true }) keyPrefix: string;
  @Prop({ type: Date, default: null }) lastSeenAt: Date | null;
  createdAt: Date;
}
export const ConnectorSchema = SchemaFactory.createForClass(Connector);
