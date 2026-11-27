import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  Headers,
  Module,
  NotFoundException,
  Param,
  Patch,
  Post,
  UnauthorizedException,
} from '@nestjs/common';
import { InjectModel, MongooseModule } from '@nestjs/mongoose';
import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsMongoId,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import { Model, isValidObjectId } from 'mongoose';
import { createHash, randomBytes } from 'node:crypto';
import { type AuthUser, CurrentUser, Public, Roles } from '../common/auth.guard.js';
import { Role, TENANT_ROLES } from '../common/constants.js';
import { Tenant, TenantSchema } from '../schemas/index.js';
import { BambuController, BambuService, REFRESH_MINUTES } from './bambu.js';
import {
  ADDRESS_CONNECTIONS,
  CONNECTIONS,
  CONNECTION_KEYS,
  Connector,
  ConnectorSchema,
  PRINTER_STATES,
  Printer,
  PrinterAccount,
  PrinterAccountSchema,
  PrinterSchema,
  addressSerial,
} from './printers.schemas.js';

const WRITE = [Role.TenantAdmin, Role.Manager];
/** Operators run the printers, so they may change a manual printer's state. */
const OPERATE = [Role.TenantAdmin, Role.Manager, Role.Operator];

class AccountDto {
  @IsString() @MinLength(2) @MaxLength(80) label: string;
  @IsIn(CONNECTION_KEYS) connection: string;
  @IsOptional() @IsString() @MaxLength(200) identifier?: string;
  @IsOptional() @IsString() @MaxLength(60) location?: string;
}
const Trim = () => Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value));
/** For PATCH: a field may be left out, but not sent as null. */
const Sent = () => ValidateIf((_: object, value: unknown) => value !== undefined);

/** The connection type cannot change: add a new account for that. */
class UpdateAccountDto {
  @Sent() @Trim() @IsString() @MinLength(2) @MaxLength(80) label?: string;
  @Sent() @Trim() @IsString() @MaxLength(200) identifier?: string;
  @Sent() @Trim() @IsString() @MaxLength(60) location?: string;
}
class PrinterDto {
  @IsString() @MinLength(1) @MaxLength(60) name: string;
  @IsOptional() @IsMongoId() accountId?: string;
  @IsOptional() @IsString() @MaxLength(40) brand?: string;
  @IsOptional() @IsString() @MaxLength(60) model?: string;
  @IsOptional() @IsString() @MaxLength(80) serial?: string;
  @IsOptional() @IsBoolean() hasAMS?: boolean;
  @IsOptional() @IsString() @MaxLength(60) location?: string;
}
class UpdatePrinterDto {
  @Sent() @Trim() @IsString() @MinLength(1) @MaxLength(60) name?: string;
  @Sent() @Trim() @IsString() @MaxLength(60) model?: string;
  @Sent() @IsBoolean() hasAMS?: boolean;
  @Sent() @Trim() @IsString() @MaxLength(60) location?: string;
  @Sent() @IsBoolean() active?: boolean;
}
class StateDto {
  @IsIn(['printing', 'harvest', 'idle', 'failed']) state: string;
  @IsOptional() @IsString() @MaxLength(120) jobName?: string;
}
class ConnectorDto {
  @IsString() @MinLength(2) @MaxLength(60) name: string;
}
class SyncPrinterDto {
  @IsString() @MinLength(1) @MaxLength(80) serial: string;
  @IsString() @MinLength(1) @MaxLength(60) name: string;
  @IsOptional() @IsString() @MaxLength(60) model?: string;
  @IsOptional() @IsBoolean() hasAMS?: boolean;
  @IsOptional() @IsIn(PRINTER_STATES) state?: string;
  @IsOptional() @IsInt() @Min(0) @Max(100) percent?: number;
  @IsOptional() @IsInt() @Min(0) @Max(100000) minutesLeft?: number;
  @IsOptional() @IsString() @MaxLength(200) jobName?: string;
}
class SyncDto {
  @IsMongoId() accountId: string;
  @IsOptional() @IsString() @MaxLength(300) error?: string;
  @IsArray() @ArrayMaxSize(500) @ValidateNested({ each: true }) @Type(() => SyncPrinterDto)
  printers: SyncPrinterDto[];
}

const hashKey = (key: string) => createHash('sha256').update(key).digest('hex');

@Roles(...TENANT_ROLES)
@Controller()
export class PrintersController {
  constructor(
    @InjectModel(Tenant.name) private readonly tenants: Model<Tenant>,
    @InjectModel(PrinterAccount.name) private readonly accounts: Model<PrinterAccount>,
    @InjectModel(Printer.name) private readonly printers: Model<Printer>,
    @InjectModel(Connector.name) private readonly connectors: Model<Connector>,
  ) {}

  /** The Printing module must be switched on for the farm. */
  private async gate(me: AuthUser, roles?: Role[]) {
    const ok = await this.tenants.exists({ _id: me.tenantId, modules: 'printing' });
    if (!ok) throw new ForbiddenException('Printing is not switched on for this farm');
    if (roles && !roles.includes(me.role)) throw new ForbiddenException('You do not have access to this');
  }

  private async find<T>(model: Model<T>, me: AuthUser, id: string, what: string) {
    const doc = isValidObjectId(id) ? await model.findOne({ _id: id, tenantId: me.tenantId } as never) : null;
    if (!doc) throw new NotFoundException(`${what} not found`);
    return doc;
  }

  /** A printer that has not been deleted. */
  private async findPrinter(me: AuthUser, id: string) {
    const p = await this.find(this.printers, me, id, 'Printer');
    if (p.removedAt) throw new NotFoundException('Printer not found');
    return p;
  }

  /** Everything the Printing page needs in one call. */
  @Get('printers')
  async overview(@CurrentUser() me: AuthUser) {
    await this.gate(me);
    const [accounts, printers, removed, connectors] = await Promise.all([
      this.accounts.find({ tenantId: me.tenantId }).sort({ createdAt: 1 }).lean(),
      this.printers.find({ tenantId: me.tenantId, removedAt: null }).sort({ name: 1 }).lean(),
      this.printers.find({ tenantId: me.tenantId, removedAt: { $ne: null }, accountRemoved: { $ne: true } }).sort({ removedAt: -1 }).lean(),
      this.connectors.find({ tenantId: me.tenantId }).sort({ createdAt: 1 }).lean(),
    ]);
    return {
      connections: CONNECTIONS,
      /** How often the server re-reads email-linked Bambu accounts. */
      refreshMinutes: REFRESH_MINUTES,
      accounts: accounts.map((a) => ({
        id: String(a._id),
        label: a.label,
        connection: a.connection,
        brand: CONNECTIONS.find((c) => c.key === a.connection)?.brand ?? '',
        identifier: a.identifier,
        location: a.location,
        status: a.connection === 'manual' ? 'manual' : a.status,
        lastError: a.lastError,
        lastSyncAt: a.lastSyncAt,
        linked: a.linked ?? false,
        printers: printers.filter((p) => String(p.accountId) === String(a._id)).length,
      })),
      printers: printers.map((p) => ({
        id: String(p._id),
        accountId: p.accountId ? String(p.accountId) : null,
        name: p.name,
        brand: p.brand,
        model: p.model,
        serial: p.serial,
        hasAMS: p.hasAMS,
        location: p.location,
        active: p.active,
        manual:
          !p.accountId ||
          accounts.find((a) => String(a._id) === String(p.accountId))?.connection === 'manual',
        ...p.status,
        /** When this printer's live status was last written; null if never. */
        updatedAt: p.status?.updatedAt ?? null,
      })),
      /** Deleted printers that can be restored. */
      removed: removed.map((p) => ({
        id: String(p._id),
        accountId: p.accountId ? String(p.accountId) : null,
        name: p.name,
        brand: p.brand,
        model: p.model,
        location: p.location,
        removedAt: p.removedAt,
      })),
      connectors: connectors.map((c) => ({
        id: String(c._id),
        name: c.name,
        keyPrefix: c.keyPrefix,
        lastSeenAt: c.lastSeenAt,
      })),
    };
  }

  /* ----- accounts ----- */
  @Post('printer-accounts')
  async addAccount(@CurrentUser() me: AuthUser, @Body() dto: AccountDto) {
    await this.gate(me, WRITE);
    const a = await this.accounts.create({ ...dto, tenantId: me.tenantId! });
    return { id: String(a._id) };
  }

  @Patch('printer-accounts/:id')
  async updateAccount(@CurrentUser() me: AuthUser, @Param('id') id: string, @Body() dto: UpdateAccountDto) {
    await this.gate(me, WRITE);
    const a = await this.find(this.accounts, me, id, 'Account');
    if (dto.label !== undefined) a.label = dto.label;
    if (dto.location !== undefined) a.location = dto.location;
    let rekey: { from: string; to: string } | null = null;
    if (dto.identifier !== undefined && dto.identifier !== a.identifier) {
      // the Bambu sign-in finds its account by this email
      if (a.linked) throw new BadRequestException('This account is signed in to Bambu, so its email cannot be changed. Sign in with the other email as a new account.');
      if (ADDRESS_CONNECTIONS.includes(a.connection)) {
        const from = addressSerial(a.identifier);
        const to = addressSerial(dto.identifier);
        if (!to && (from || dto.identifier)) throw new BadRequestException('Type the printer address, e.g. http://192.168.1.40');
        if (from && from !== to) rekey = { from, to };
        a.status = 'waiting';
        a.lastError = '';
      }
      a.identifier = dto.identifier;
    }
    if (rekey) {
      // The connector names the printer after its address. Move the same record (name, job history,
      // plan rows, deleted or not) to the new address instead of letting the next sync add another.
      const { from, to } = rekey;
      a.staleSerials = [...a.staleSerials.filter((s) => s !== to && s !== from), from].slice(-20);
      const taken = await this.printers.exists({ tenantId: me.tenantId, accountId: a._id, serial: to });
      if (!taken) {
        await this.printers.updateOne({ tenantId: me.tenantId, accountId: a._id, serial: from }, { $set: { serial: to } });
      }
    }
    await a.save();
    return { ok: true };
  }

  /**
   * Removing an account removes the printers that came from it, for good: they cannot be
   * restored. Their records are kept (hidden) so past jobs and plan rows keep the name.
   */
  @Delete('printer-accounts/:id')
  async removeAccount(@CurrentUser() me: AuthUser, @Param('id') id: string) {
    await this.gate(me, WRITE);
    const a = await this.find(this.accounts, me, id, 'Account');
    await this.printers.updateMany(
      { tenantId: me.tenantId, accountId: a._id },
      { $set: { active: false, removedAt: new Date(), accountRemoved: true } },
    );
    await a.deleteOne();
    return { ok: true };
  }

  /* ----- printers ----- */
  @Post('printers')
  async addPrinter(@CurrentUser() me: AuthUser, @Body() dto: PrinterDto) {
    await this.gate(me, WRITE);
    let brand = dto.brand ?? '';
    let location = dto.location ?? '';
    if (dto.accountId) {
      const a = await this.find(this.accounts, me, dto.accountId, 'Account');
      const serial = dto.serial?.trim();
      if (serial && (await this.printers.exists({ tenantId: me.tenantId, accountId: a._id, serial, removedAt: { $ne: null } }))) {
        throw new BadRequestException('This printer was deleted. Restore it under Removed printers instead.');
      }
      brand ||= CONNECTIONS.find((c) => c.key === a.connection)?.brand ?? '';
      location ||= a.location;
    }
    const p = await this.printers.create({
      ...dto,
      brand,
      location,
      accountId: dto.accountId ?? null,
      tenantId: me.tenantId!,
      status: { state: 'idle', updatedAt: new Date() },
    });
    return { id: String(p._id) };
  }

  @Patch('printers/:id')
  async updatePrinter(@CurrentUser() me: AuthUser, @Param('id') id: string, @Body() dto: UpdatePrinterDto) {
    await this.gate(me, WRITE);
    const p = await this.findPrinter(me, id);
    // only the fields that were sent
    p.set(Object.fromEntries(Object.entries(dto).filter(([, v]) => v !== undefined)));
    await p.save();
    return { ok: true };
  }

  /** Started / Finished taps for printers with no live link. */
  @Post('printers/:id/state')
  async setState(@CurrentUser() me: AuthUser, @Param('id') id: string, @Body() dto: StateDto) {
    await this.gate(me, OPERATE);
    const p = await this.findPrinter(me, id);
    const account = p.accountId ? await this.accounts.findById(p.accountId).lean() : null;
    if (account && account.connection !== 'manual') {
      throw new BadRequestException('This printer reports its own status');
    }
    p.status = {
      state: dto.state,
      percent: dto.state === 'harvest' ? 100 : 0,
      minutesLeft: 0,
      jobName: dto.jobName ?? (dto.state === 'idle' ? '' : p.status.jobName),
      updatedAt: new Date(),
    };
    await p.save();
    return { ok: true };
  }

  /**
   * Delete: the printer leaves Printing, the weekly plan, the calendar and Home. The record
   * stays, so job history keeps its name and neither the connector nor the Bambu sync adds it again.
   */
  @Delete('printers/:id')
  async removePrinter(@CurrentUser() me: AuthUser, @Param('id') id: string) {
    await this.gate(me, WRITE);
    const p = await this.findPrinter(me, id);
    p.removedAt = new Date();
    p.active = false;
    await p.save();
    return { ok: true };
  }

  /** Brings a deleted printer back, in service. */
  @Post('printers/:id/restore')
  async restorePrinter(@CurrentUser() me: AuthUser, @Param('id') id: string) {
    await this.gate(me, WRITE);
    const p = await this.find(this.printers, me, id, 'Printer');
    if (!p.removedAt || p.accountRemoved) throw new NotFoundException('Removed printer not found');
    p.removedAt = null;
    p.active = true;
    await p.save();
    return { ok: true };
  }

  /* ----- connectors ----- */
  /** The key is shown once, here; only its hash is stored. */
  @Post('connectors')
  async addConnector(@CurrentUser() me: AuthUser, @Body() dto: ConnectorDto) {
    await this.gate(me, [Role.TenantAdmin]);
    const key = `lo_${randomBytes(24).toString('base64url')}`;
    const c = await this.connectors.create({
      tenantId: me.tenantId!,
      name: dto.name,
      keyHash: hashKey(key),
      keyPrefix: key.slice(0, 9),
    });
    return { id: String(c._id), key };
  }

  @Delete('connectors/:id')
  async removeConnector(@CurrentUser() me: AuthUser, @Param('id') id: string) {
    await this.gate(me, [Role.TenantAdmin]);
    await (await this.find(this.connectors, me, id, 'Connector')).deleteOne();
    return { ok: true };
  }

  /**
   * Called by the connector program to learn what it should read: the farm's
   * accounts that need a connector (not manual, not signed in from the app).
   * `identifier` is the printer's local address. No secrets are returned.
   */
  @Public()
  @Get('connector/accounts')
  async connectorAccounts(@Headers('x-connector-key') key: string | undefined) {
    const connector = key ? await this.connectors.findOne({ keyHash: hashKey(key) }) : null;
    if (!connector) throw new UnauthorizedException('Unknown connector key');
    connector.lastSeenAt = new Date();
    const [accounts] = await Promise.all([
      this.accounts
        // Bambu cloud accounts are read by the server itself, never by the connector
        .find({ tenantId: connector.tenantId, connection: { $nin: ['manual', 'bambu_cloud'] }, linked: { $ne: true } })
        .sort({ createdAt: 1 })
        .lean(),
      connector.save(),
    ]);
    return accounts.map((a) => ({
      id: String(a._id),
      label: a.label,
      connection: a.connection,
      identifier: a.identifier,
    }));
  }

  /**
   * Called by the connector program, not by a person. It sends the full
   * printer list of one account; new printers are added, known ones updated.
   * The tenant comes from the key, never from the request body.
   */
  @Public()
  @Post('connector/sync')
  async sync(@Headers('x-connector-key') key: string | undefined, @Body() dto: SyncDto) {
    const connector = key ? await this.connectors.findOne({ keyHash: hashKey(key) }) : null;
    if (!connector) throw new UnauthorizedException('Unknown connector key');
    const tenantId = connector.tenantId;
    const account = await this.accounts.findOne({ _id: dto.accountId, tenantId });
    if (!account) throw new NotFoundException('Account not found');
    if (account.connection === 'manual') throw new BadRequestException('Manual accounts are not synced');
    if (account.linked) throw new BadRequestException('This account is signed in from the app and is not synced by the connector');

    const now = new Date();
    connector.lastSeenAt = now;
    account.lastSyncAt = now;
    account.status = dto.error ? 'error' : 'connected';
    account.lastError = dto.error ?? '';
    const brand = CONNECTIONS.find((c) => c.key === account.connection)?.brand ?? '';

    // A connector that has not re-read an edited address yet: take nothing from the old one.
    const current = dto.printers.filter((p) => !account.staleSerials?.includes(p.serial));
    if (dto.printers.length && !current.length) {
      await connector.save();
      return { ok: true, printers: dto.printers.length, added: 0 };
    }

    let added = 0;
    for (const p of current) {
      const status = {
        'status.state': p.state ?? 'idle',
        'status.percent': p.percent ?? 0,
        'status.minutesLeft': p.minutesLeft ?? 0,
        'status.jobName': p.jobName ?? '',
        'status.updatedAt': now,
      };
      const res = await this.printers.updateOne(
        { tenantId, accountId: account._id, serial: p.serial },
        {
          $set: { ...status, ...(p.model ? { model: p.model } : {}), ...(p.hasAMS !== undefined ? { hasAMS: p.hasAMS } : {}) },
          // name and location are set once, then stay as the farm renamed them. A deleted or
          // out-of-service printer matches here too, so it stays as the farm left it.
          $setOnInsert: { name: p.name, brand, location: account.location, active: true },
        },
        { upsert: true },
      );
      if (res.upsertedCount) added++;
    }
    await Promise.all([connector.save(), account.save()]);
    return { ok: true, printers: dto.printers.length, added };
  }
}

@Module({
  imports: [
    MongooseModule.forFeature([
      { name: Tenant.name, schema: TenantSchema },
      { name: PrinterAccount.name, schema: PrinterAccountSchema },
      { name: Printer.name, schema: PrinterSchema },
      { name: Connector.name, schema: ConnectorSchema },
    ]),
  ],
  controllers: [BambuController, PrintersController],
  providers: [BambuService],
  exports: [MongooseModule],
})
export class PrintersModule {}
