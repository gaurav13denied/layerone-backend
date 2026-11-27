import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Injectable,
  Logger,
  NotFoundException,
  type OnModuleInit,
  Param,
  Patch,
  Post,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { googleConfigured } from '../calendar/calendar.google.api.js';
import { GoogleCalendarLink } from '../calendar/calendar.google.schemas.js';
import { Transform } from 'class-transformer';
import {
  IsBoolean,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';
import { Model, Types, isValidObjectId } from 'mongoose';
import { type AuthUser, CurrentUser, Roles } from '../common/auth.guard.js';
import { Role, TENANT_ROLES } from '../common/constants.js';
import { Connector, PrinterAccount } from '../printers/printers.schemas.js';
import { Tenant } from '../schemas/index.js';
import { WhatsappConnection } from '../whatsapp/whatsapp.platform.schemas.js';
import { BusinessSettings, Location } from './settings.schemas.js';

/** States and union territories, as printed on GST bills. */
export const INDIAN_STATES = [
  'Andhra Pradesh', 'Arunachal Pradesh', 'Assam', 'Bihar', 'Chhattisgarh', 'Goa', 'Gujarat', 'Haryana',
  'Himachal Pradesh', 'Jharkhand', 'Karnataka', 'Kerala', 'Madhya Pradesh', 'Maharashtra', 'Manipur',
  'Meghalaya', 'Mizoram', 'Nagaland', 'Odisha', 'Punjab', 'Rajasthan', 'Sikkim', 'Tamil Nadu', 'Telangana',
  'Tripura', 'Uttar Pradesh', 'Uttarakhand', 'West Bengal',
  'Andaman and Nicobar Islands', 'Chandigarh', 'Dadra and Nagar Haveli and Daman and Diu', 'Delhi',
  'Jammu and Kashmir', 'Ladakh', 'Lakshadweep', 'Puducherry',
];

/** 2-digit state code + PAN (5 letters, 4 digits, 1 letter) + entity + Z + checksum. */
export const GSTIN_RE = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;
const HHMM_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

/** A connector that reported within this window counts as connected. */
const CONNECTOR_FRESH_MS = 15 * 60 * 1000;

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);
const upper = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim().toUpperCase() : value);

class BusinessDto {
  @IsOptional() @Transform(trim) @IsString() @MaxLength(160) legalName?: string;
  @IsOptional() @Transform(trim) @IsString() @MaxLength(500) address?: string;
  @IsOptional() @Transform(upper) @IsString()
  @Matches(/^$|^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/, { message: 'GSTIN must be 15 characters, like 27ABCDE1234F1Z5' })
  gstin?: string;
  @IsOptional() @IsIn(['', ...INDIAN_STATES], { message: 'Pick a state from the list' }) state?: string;
  @IsOptional() @Transform(upper) @IsString()
  @Matches(/^[A-Z0-9][A-Z0-9/-]{0,9}$/, { message: 'Bill prefix must be 1 to 10 letters, digits, "-" or "/"' })
  billPrefix?: string;
  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) @Max(28) defaultGstRate?: number;
  @IsOptional() @Transform(trim) @IsString() @Matches(/^$|^\d{4,8}$/, { message: 'HSN code must be 4 to 8 digits' })
  hsnDefault?: string;
  @IsOptional() @Transform(trim) @IsString() @MaxLength(500) bankDetails?: string;
  @IsOptional() @Transform(trim) @IsString()
  @Matches(/^$|^[A-Za-z0-9._-]{2,256}@[A-Za-z][A-Za-z0-9]{1,63}$/, { message: 'UPI id must look like name@bank' })
  upi?: string;
  @IsOptional() @IsInt() @Min(0) @Max(180) paymentTermsDays?: number;
  @IsOptional() @IsInt() @Min(1) @Max(60) dueDateDefaultDays?: number;
  @IsOptional() @Transform(trim) @IsString()
  @Matches(/^#\S{1,19}$/, { message: 'WhatsApp tag must start with # and have no spaces (up to 20 characters)' })
  whatsappTag?: string;
  @IsOptional() @IsInt() @Min(0) @Max(30) dueSoonDays?: number;
  @IsOptional() @IsInt() @Min(5) @Max(1440) harvestWaitMinutes?: number;
  @IsOptional() @IsInt() @Min(1) @Max(90) filamentCountDays?: number;
  @IsOptional() @IsInt() @Min(0) @Max(100) filamentSafetyPct?: number;
}

const TIME_MSG = { message: 'Working hours must be times like 09:00' };

class LocationDto {
  @Transform(trim) @IsString() @MinLength(2) @MaxLength(60) name: string;
  @IsOptional() @Transform(trim) @IsString() @MaxLength(60) city?: string;
  @IsOptional() @IsInt() @Min(0) @Max(60) deliveryDays?: number;
  @IsOptional() @IsIn(['shiprocket', 'local']) courier?: string;
  @IsOptional() @IsBoolean() autoDelivered?: boolean;
  @IsOptional() @IsString() @Matches(HHMM_RE, TIME_MSG) opensAt?: string;
  @IsOptional() @IsString() @Matches(HHMM_RE, TIME_MSG) closesAt?: string;
  @IsOptional() @IsInt() @Min(0) @Max(30) packingBufferDays?: number;
  @IsOptional() @IsBoolean() isDefault?: boolean;
}

class UpdateLocationDto {
  @IsOptional() @Transform(trim) @IsString() @MinLength(2) @MaxLength(60) name?: string;
  @IsOptional() @Transform(trim) @IsString() @MaxLength(60) city?: string;
  @IsOptional() @IsInt() @Min(0) @Max(60) deliveryDays?: number;
  @IsOptional() @IsIn(['shiprocket', 'local']) courier?: string;
  @IsOptional() @IsBoolean() autoDelivered?: boolean;
  @IsOptional() @IsString() @Matches(HHMM_RE, TIME_MSG) opensAt?: string;
  @IsOptional() @IsString() @Matches(HHMM_RE, TIME_MSG) closesAt?: string;
  @IsOptional() @IsInt() @Min(0) @Max(30) packingBufferDays?: number;
  @IsOptional() @IsBoolean() isDefault?: boolean;
  @IsOptional() @IsBoolean() active?: boolean;
}

/** Drops undefined keys so a PATCH only touches what was sent. */
function defined<T extends object>(o: T): Partial<T> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;
}

/**
 * Models (by name) whose records carry one `locationId`, read from the other
 * areas' schemas: orders (Harvest, Parcel), filament (FilamentLine,
 * SupplierBill), plan (PrintJob, PlanRow) and online orders (ShopOrder,
 * ShelfMove, RestockRequest). ShelfItem and CalendarSettings are handled
 * separately. Printers and printer accounts hold a location NAME, not an id,
 * so they need no change.
 */
const REPOINT_MODELS = ['Harvest', 'Parcel', 'FilamentLine', 'SupplierBill', 'PrintJob', 'PlanRow', 'ShopOrder', 'ShelfMove', 'RestockRequest'];

const escapeRegex =(s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

type Lean<T> = T & { _id: Types.ObjectId };

function businessView(b: Lean<BusinessSettings>) {
  return {
    legalName: b.legalName,
    address: b.address,
    gstin: b.gstin,
    state: b.state,
    billPrefix: b.billPrefix,
    defaultGstRate: b.defaultGstRate,
    hsnDefault: b.hsnDefault,
    bankDetails: b.bankDetails,
    upi: b.upi,
    paymentTermsDays: b.paymentTermsDays,
    dueDateDefaultDays: b.dueDateDefaultDays,
    whatsappTag: b.whatsappTag,
    dueSoonDays: b.dueSoonDays,
    harvestWaitMinutes: b.harvestWaitMinutes,
    filamentCountDays: b.filamentCountDays,
    filamentSafetyPct: b.filamentSafetyPct,
  };
}

function locationView(l: Lean<Location>) {
  return {
    id: String(l._id),
    name: l.name,
    city: l.city,
    deliveryDays: l.deliveryDays,
    courier: l.courier,
    autoDelivered: l.autoDelivered,
    opensAt: l.opensAt,
    closesAt: l.closesAt,
    packingBufferDays: l.packingBufferDays,
    isDefault: l.isDefault,
    active: l.active,
  };
}

/**
 * Reads a farm's settings and locations, creating the defaults on first use.
 * Other areas can inject this (SettingsModule exports it) instead of
 * repeating the lazy-create logic.
 */
@Injectable()
export class SettingsService implements OnModuleInit {
  private readonly log = new Logger('Settings');

  constructor(
    @InjectModel(BusinessSettings.name) private readonly business: Model<BusinessSettings>,
    @InjectModel(Location.name) private readonly locations: Model<Location>,
  ) {}

  /**
   * Merges default locations that an old race left doubled, then builds the
   * unique index that stops it happening again (the index cannot be built
   * while duplicates exist). Both steps are safe to repeat on every start.
   */
  async onModuleInit() {
    try {
      const doubled = await this.locations.aggregate<{ _id: Types.ObjectId }>([
        { $match: { isDefault: true } },
        { $group: { _id: '$tenantId', n: { $sum: 1 } } },
        { $match: { n: { $gt: 1 } } },
      ]);
      for (const t of doubled) {
        const r = await this.repairDefaultLocations(t._id);
        this.log.warn(
          `Farm ${String(t._id)} had ${r.merged.length + 1} default locations: kept ${r.kept}, merged ${r.merged.join(', ')}; ` +
            `re-pointed ${JSON.stringify(r.repointed)}` +
            (r.notes.length ? `; check by hand: ${r.notes.join(' | ')}` : ''),
        );
      }
      // createIndexes (not init, which only ever runs once): the first automatic build fails while duplicates exist
      await this.locations.createIndexes();
    } catch (e) {
      this.log.error(`Could not repair or index default locations: ${(e as Error).message}`);
    }
  }

  /**
   * One-off repair for a farm with more than one default location: the oldest
   * stays the default, the others are switched off and no longer default, and
   * every record that pointed at one of them is moved to the one kept.
   * Records are found through the models registered on the connection, so
   * this file needs no import from the areas that own them. Idempotent: a
   * farm with one default is left alone.
   */
  async repairDefaultLocations(tenantId: Types.ObjectId | string) {
    const tid = new Types.ObjectId(String(tenantId));
    const defaults = await this.locations.find({ tenantId: tid, isDefault: true }).sort({ createdAt: 1, _id: 1 }).lean();
    const result = { kept: null as string | null, merged: [] as string[], repointed: {} as Record<string, number>, notes: [] as string[] };
    if (!defaults.length) return result;
    const keep = defaults[0]._id;
    result.kept = String(keep);
    const dups = defaults.slice(1).map((l) => l._id);
    if (!dups.length) return result;
    const models = this.locations.db.models as Record<string, Model<any> | undefined>;
    const count = (name: string, n: number) => {
      if (n) result.repointed[name] = (result.repointed[name] ?? 0) + n;
    };

    // Plain references: one `locationId` per record.
    for (const name of REPOINT_MODELS) {
      const model = models[name];
      if (!model) continue;
      const r = await model.updateMany({ tenantId: tid, locationId: { $in: dups } }, { $set: { locationId: keep } });
      count(name, r.modifiedCount);
    }

    // Shelf minimums are unique per item, variant and location: move each one, or fold it into the keeper's row.
    const shelfItems = models.ShelfItem;
    if (shelfItems) {
      for (const row of await shelfItems.find({ tenantId: tid, locationId: { $in: dups } }).lean()) {
        const twin = await shelfItems.findOne({ tenantId: tid, itemId: row.itemId, variant: row.variant, locationId: keep });
        if (twin) {
          if ((row.minStock ?? 0) > (twin.minStock ?? 0)) await shelfItems.updateOne({ _id: twin._id, tenantId: tid }, { $set: { minStock: row.minStock } });
          await shelfItems.deleteOne({ _id: row._id, tenantId: tid });
          result.notes.push(`shelf minimum for item ${String(row.itemId)} "${row.variant ?? ''}" existed at both locations: kept the higher one`);
        } else {
          await shelfItems.updateOne({ _id: row._id, tenantId: tid }, { $set: { locationId: keep } });
        }
        count('ShelfItem', 1);
      }
    }

    // The calendar keeps a list of locations to show.
    const calendar = models.CalendarSettings;
    if (calendar) {
      const cal = await calendar.findOne({ tenantId: tid, locations: { $in: dups } }).select('locations').lean();
      if (cal) {
        const gone = new Set(dups.map(String));
        const next = [...new Set((cal.locations as Types.ObjectId[]).map((l) => (gone.has(String(l)) ? String(keep) : String(l))))];
        await calendar.updateOne({ _id: cal._id, tenantId: tid }, { $set: { locations: next.map((l) => new Types.ObjectId(l)) } });
        count('CalendarSettings', 1);
      }
    }

    // Two filament lines of the same material, brand and colour can now sit at one location. Their
    // stock ledgers are separate records, so they are left as two lines for a person to merge.
    const filament = models.FilamentLine;
    if (filament && result.repointed.FilamentLine) {
      const same = await filament.aggregate<{ _id: unknown; n: number }>([
        { $match: { tenantId: tid, locationId: keep } },
        { $group: { _id: { m: '$material', b: '$brand', c: '$colour' }, n: { $sum: 1 } } },
        { $match: { n: { $gt: 1 } } },
      ]);
      if (same.length) result.notes.push(`${same.length} filament line(s) now exist twice at the kept location and were not merged`);
    }

    await this.locations.updateMany({ tenantId: tid, _id: { $in: dups } }, { $set: { isDefault: false, active: false } });
    result.merged = dups.map(String);
    return result;
  }

  /** The farm's business settings; created with the spec defaults on first read. */
  async businessFor(tenantId: Types.ObjectId): Promise<Lean<BusinessSettings>> {
    const doc = await this.business
      .findOneAndUpdate({ tenantId }, { $setOnInsert: { tenantId } }, { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true })
      .lean();
    return doc as Lean<BusinessSettings>;
  }

  /** Every location of the farm (default first); creates "Main" if the farm has none. */
  async locationsFor(tenantId: Types.ObjectId): Promise<Lean<Location>[]> {
    if (!(await this.locations.exists({ tenantId }))) {
      // Two first reads at the same moment both get here. The unique index on
      // { tenantId, isDefault: true } lets only one insert through; the other
      // gets a duplicate-key error, which simply means "Main" now exists.
      try {
        await this.locations.updateOne(
          { tenantId, isDefault: true },
          { $setOnInsert: { tenantId, name: 'Main', courier: 'local', autoDelivered: true, isDefault: true, active: true } },
          { upsert: true, setDefaultsOnInsert: true },
        );
      } catch (e) {
        if ((e as { code?: number })?.code !== 11000) throw e;
      }
    }
    const list = await this.locations.find({ tenantId }).sort({ isDefault: -1, active: -1, createdAt: 1 }).lean();
    return list as Lean<Location>[];
  }
}

@Roles(...TENANT_ROLES)
@Controller('settings')
export class SettingsController {
  constructor(
    private readonly settings: SettingsService,
    @InjectModel(BusinessSettings.name) private readonly business: Model<BusinessSettings>,
    @InjectModel(Location.name) private readonly locations: Model<Location>,
    @InjectModel(PrinterAccount.name) private readonly accounts: Model<PrinterAccount>,
    @InjectModel(Connector.name) private readonly connectors: Model<Connector>,
    @InjectModel(WhatsappConnection.name) private readonly whatsappNumbers: Model<WhatsappConnection>,
    @InjectModel(Tenant.name) private readonly tenants: Model<Tenant>,
    @InjectModel(GoogleCalendarLink.name) private readonly googleLinks: Model<GoogleCalendarLink>,
  ) {}

  /** WhatsApp as the farm's own connection record says. The shared LayerOne number is not the farm's connection. */
  private async whatsappConnection(tenantId: Types.ObjectId) {
    const [on, c] = await Promise.all([
      this.tenants.exists({ _id: tenantId, modules: 'whatsapp' }),
      this.whatsappNumbers.findOne({ tenantId, kind: 'tenant' }).lean(),
    ]);
    const row = {
      key: 'whatsapp',
      name: 'WhatsApp Business',
      usedFor: 'Order intake and client messages',
      count: 0,
      lastSeenAt: null as Date | null,
      href: (on ? '/app/whatsapp?tab=connection' : null) as string | null,
    };
    if (!on) return { ...row, status: 'not_connected', note: 'WhatsApp drafts is switched off for your farm.' };
    if (!c || c.status === 'disconnected') {
      return { ...row, status: 'not_connected', note: 'No WhatsApp number of your own is connected. Connect one under WhatsApp, or keep pasting messages and sending replies by hand.' };
    }
    const number = c.displayPhone || 'Your number';
    const problem =
      c.status === 'error'
        ? c.lastError || 'The connection has an error'
        : !c.hasToken
          ? 'No access token is stored, so nothing can be sent. Connect again.'
          : c.needsRegistration
            ? 'Register the number with its two-step PIN to finish connecting.'
            : c.lastError || c.warning;
    return {
      ...row,
      status: problem ? 'attention' : 'connected',
      note: problem ? `${number}: ${problem}` : `${number} is connected`,
      count: 1,
      lastSeenAt: c.lastInboundAt,
    };
  }

  /** Read by every screen that needs the farm's defaults, so any tenant role may call it. */
  @Get()
  async overview(@CurrentUser() me: AuthUser) {
    const [business, locations] = await Promise.all([
      this.settings.businessFor(me.tenantId!),
      this.settings.locationsFor(me.tenantId!),
    ]);
    return {
      business: businessView(business),
      locations: locations.map(locationView),
      multiLocation: locations.filter((l) => l.active).length > 1,
    };
  }

  /** The list behind every "State" select, so bills and clients spell states the same way. */
  @Get('states')
  states() {
    return INDIAN_STATES;
  }

  @Roles(Role.TenantAdmin)
  @Patch('business')
  async updateBusiness(@CurrentUser() me: AuthUser, @Body() dto: BusinessDto) {
    await this.settings.businessFor(me.tenantId!);
    const doc = await this.business
      .findOneAndUpdate({ tenantId: me.tenantId }, { $set: defined({ ...dto }) }, { returnDocument: 'after', runValidators: true })
      .lean();
    return businessView(doc as Lean<BusinessSettings>);
  }

  /* ---------- locations ---------- */

  private async findLocation(me: AuthUser, id: string) {
    const doc = isValidObjectId(id) ? await this.locations.findOne({ _id: id, tenantId: me.tenantId }) : null;
    if (!doc) throw new NotFoundException('Location not found');
    return doc;
  }

  private async assertNameFree(me: AuthUser, name: string, exceptId?: Types.ObjectId) {
    const clash = await this.locations.exists({
      tenantId: me.tenantId,
      name: new RegExp(`^${escapeRegex(name)}$`, 'i'),
      ...(exceptId ? { _id: { $ne: exceptId } } : {}),
    });
    if (clash) throw new BadRequestException(`You already have a location called "${name}"`);
  }

  private assertHours(opensAt: string, closesAt: string) {
    if (closesAt <= opensAt) throw new BadRequestException('Closing time must be after opening time');
  }

  /** Makes `id` the farm's only default location. */
  private async makeDefault(me: AuthUser, id: Types.ObjectId) {
    await this.locations.updateMany({ tenantId: me.tenantId, _id: { $ne: id }, isDefault: true }, { $set: { isDefault: false } });
  }

  /**
   * Saves a location. A farm can hold only one default (unique index), so when
   * this one is the default the old default steps down first; if the save then
   * fails, the old default is put back.
   */
  private async saveLocation(me: AuthUser, doc: { _id: Types.ObjectId; isDefault: boolean; save(): Promise<unknown> }) {
    if (!doc.isDefault) return doc.save();
    const before = await this.locations.find({ tenantId: me.tenantId, _id: { $ne: doc._id }, isDefault: true }).select('_id').lean();
    await this.makeDefault(me, doc._id);
    try {
      return await doc.save();
    } catch (e) {
      if (before.length) await this.locations.updateOne({ _id: before[0]._id, tenantId: me.tenantId }, { $set: { isDefault: true } }).catch(() => null);
      throw e;
    }
  }

  @Roles(Role.TenantAdmin)
  @Post('locations')
  async createLocation(@CurrentUser() me: AuthUser, @Body() dto: LocationDto) {
    await this.settings.locationsFor(me.tenantId!); // the lazy "Main" exists before a second one is added
    await this.assertNameFree(me, dto.name);
    const doc = new this.locations({ ...defined({ ...dto }), tenantId: me.tenantId!, active: true });
    this.assertHours(doc.opensAt, doc.closesAt);
    await this.saveLocation(me, doc);
    return locationView(doc.toObject() as Lean<Location>);
  }

  @Roles(Role.TenantAdmin)
  @Patch('locations/:id')
  async updateLocation(@CurrentUser() me: AuthUser, @Param('id') id: string, @Body() dto: UpdateLocationDto) {
    const doc = await this.findLocation(me, id);
    if (dto.name !== undefined && dto.name.toLowerCase() !== doc.name.toLowerCase()) await this.assertNameFree(me, dto.name, doc._id);

    const active = dto.active ?? doc.active;
    const isDefault = dto.isDefault ?? doc.isDefault;
    if (doc.isDefault && dto.isDefault === false) {
      throw new BadRequestException('A farm always has one default location. Make another location the default instead.');
    }
    if (doc.active && !active) await this.assertCanDeactivate(me, doc);
    if (isDefault && !active) throw new BadRequestException('A switched-off location cannot be the default. Switch it on first.');

    Object.assign(doc, defined({ ...dto }));
    this.assertHours(doc.opensAt, doc.closesAt);
    await this.saveLocation(me, doc);
    return locationView(doc.toObject() as Lean<Location>);
  }

  private async assertCanDeactivate(me: AuthUser, doc: { _id: Types.ObjectId; isDefault: boolean }) {
    const others = await this.locations.countDocuments({ tenantId: me.tenantId, active: true, _id: { $ne: doc._id } });
    if (!others) throw new BadRequestException('This is your only active location. A farm needs at least one.');
    if (doc.isDefault) throw new BadRequestException('This is the default location. Make another location the default first.');
  }

  /** Locations are never deleted (printers, stock and parcels point at them): this switches one off. */
  @Roles(Role.TenantAdmin)
  @Delete('locations/:id')
  async deactivateLocation(@CurrentUser() me: AuthUser, @Param('id') id: string) {
    const doc = await this.findLocation(me, id);
    if (doc.active) {
      await this.assertCanDeactivate(me, doc);
      doc.active = false;
      await doc.save();
    }
    return locationView(doc.toObject() as Lean<Location>);
  }

  /* ---------- connections ---------- */

  /**
   * Honest status of every outside service in the spec. The two printer links
   * and WhatsApp read real records. The rest have no integration yet: each is an
   * unimplemented adapter boundary and always reports `not_available`.
   * When an adapter is built, compute its status from its own stored
   * account records here; never hard-code "connected".
   */
  @Roles(Role.TenantAdmin)
  @Get('connections')
  async connections(@CurrentUser() me: AuthUser) {
    const tenantId = me.tenantId;
    const [whatsapp, bambuLinked, bambuError, connectorCount, latest] = await Promise.all([
      this.whatsappConnection(tenantId!),
      this.accounts.countDocuments({ tenantId, connection: 'bambu_cloud', linked: true }),
      this.accounts.countDocuments({ tenantId, connection: 'bambu_cloud', linked: true, status: 'error' }),
      this.connectors.countDocuments({ tenantId }),
      this.connectors.findOne({ tenantId, lastSeenAt: { $ne: null } }).sort({ lastSeenAt: -1 }).select('lastSeenAt').lean(),
    ]);
    const lastSeenAt = latest?.lastSeenAt ?? null;
    const fresh = !!lastSeenAt && Date.now() - new Date(lastSeenAt).getTime() <= CONNECTOR_FRESH_MS;
    const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

    const bambu = {
      key: 'bambu',
      name: 'Bambu Lab',
      usedFor: 'Printer status',
      status: !bambuLinked ? 'not_connected' : bambuError === bambuLinked ? 'attention' : 'connected',
      note: !bambuLinked
        ? 'No Bambu Lab account is signed in. Add one under Printing.'
        : `${plural(bambuLinked, 'account')} signed in` + (bambuError ? `; ${bambuError} need${bambuError === 1 ? 's' : ''} signing in again` : ''),
      count: bambuLinked,
      lastSeenAt: null as Date | null,
      href: '/app/printing',
    };
    const connector = {
      key: 'connector',
      name: 'Klipper, Prusa and OctoPrint',
      usedFor: 'Printer status through the connector on a farm PC',
      status: !connectorCount ? 'not_connected' : fresh ? 'connected' : 'attention',
      note: !connectorCount
        ? 'No connector key yet. Create one under Printing.'
        : !lastSeenAt
          ? `${plural(connectorCount, 'connector key')} created, but no connector has reported yet`
          : fresh
            ? `${plural(connectorCount, 'connector')}; reporting now`
            : `${plural(connectorCount, 'connector')}; none has reported in the last 15 minutes`,
      count: connectorCount,
      lastSeenAt,
      href: '/app/printing',
    };
    const notBuilt = (key: string, name: string, usedFor: string, note: string) => ({
      key, name, usedFor, status: 'not_available', note, count: 0, lastSeenAt: null as Date | null, href: null as string | null,
    });

    const link = await this.googleLinks.findOne({ tenantId: me.tenantId }).select('status lastError lastSyncAt').lean();
    const googleReady = googleConfigured();
    const googleOn = googleReady && link?.status === 'connected';
    const google = {
      key: 'google_calendar',
      name: 'Google Calendar',
      usedFor: 'Plate finishes as calendar events',
      status: !googleReady
        ? 'not_available'
        : link?.status === 'reconnect' || (googleOn && link?.lastError)
          ? 'attention'
          : googleOn
            ? 'connected'
            : 'not_connected',
      note: !googleReady
        ? 'Sign-in with Google is not set up on the LayerOne server yet. You can subscribe to the calendar link under Settings → Calendar.'
        : link?.status === 'reconnect'
          ? 'Google no longer accepts the saved sign-in. Connect again under Settings → Calendar.'
          : googleOn
            ? link?.lastError || 'Connected to this farm\'s Google account'
            : 'Not connected. The owner can connect it under Settings → Calendar.',
      count: googleOn ? 1 : 0,
      lastSeenAt: googleOn ? (link?.lastSyncAt ?? null) : null,
      href: '/app/settings?tab=calendar' as string | null,
    };

    return [
      bambu,
      connector,
      whatsapp,
      notBuilt('shiprocket', 'Shiprocket', 'Delivery tracking', 'Needs a Shiprocket account and API access; not built yet'),
      notBuilt('amazon', 'Amazon', 'Online orders', 'Needs Selling Partner API developer registration and approval; not built yet'),
      notBuilt('flipkart', 'Flipkart', 'Online orders', 'Needs Flipkart Seller API access; not built yet'),
      notBuilt('website', 'Shopify / WooCommerce', 'Website orders', 'Needs your store address and an API key or webhook; not built yet'),
      google,
      notBuilt('razorpay', 'Razorpay', 'Paying for your LayerOne subscription', 'Needs a Razorpay subscriptions account on the LayerOne side; not built yet'),
      notBuilt('claude', 'Claude API', 'Reading orders and supplier bills', 'Needs an Anthropic API key on the LayerOne side; not built yet'),
      notBuilt('tally', 'Tally / Excel', 'Accounting export', 'Reports and the price list already download as CSV files that open in Excel. A Tally export is not built yet.'),
    ];
  }
}
