import {
  BadRequestException,
  Body,
  CanActivate,
  ConflictException,
  Controller,
  Delete,
  ExecutionContext,
  ForbiddenException,
  Get,
  Injectable,
  NotFoundException,
  Param,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsDateString,
  IsIn,
  IsInt,
  IsMongoId,
  IsNumber,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';
import { Model, Types, isValidObjectId } from 'mongoose';
import { type AuthUser, CurrentUser, Roles } from '../common/auth.guard.js';
import { Role } from '../common/constants.js';
import { User } from '../schemas/index.js';
import { COUNT_MISMATCH_PCT, OPEN_SPOOL_FRACTION, countCheck, openingKg, r2, r3 } from './filament.rules.js';
import { FilamentLine, StockMove, Supplier, SupplierBill } from './filament.schemas.js';
import { FARM_TZ, FilamentService, dayStart, lineName, monthStart } from './filament.service.js';

/** Spec "Who can do what", Filament row: owner, manager and operator edit; accountant views; packer has no access. */
const EDIT = [Role.TenantAdmin, Role.Manager, Role.Operator];
const VIEW = [...EDIT, Role.Accountant];
const DAY = 864e5;

/** Rejects every Filament route when the module is switched off for the farm. */
@Injectable()
export class FilamentGate implements CanActivate {
  constructor(private readonly filament: FilamentService) {}
  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const me: AuthUser | undefined = ctx.switchToHttp().getRequest().user;
    if (!me || !(await this.filament.moduleOn(me.tenantId))) {
      throw new ForbiddenException('Filament is not switched on for this farm');
    }
    return true;
  }
}

class LineDto {
  @IsString() @MinLength(1) @MaxLength(40) material: string;
  @IsOptional() @IsString() @MaxLength(60) brand?: string;
  @IsString() @MinLength(1) @MaxLength(40) colour: string;
  @IsOptional() @Matches(/^(#[0-9a-fA-F]{6})?$/, { message: 'colourHex must look like #1a2b3c' }) colourHex?: string;
  @IsOptional() @IsNumber() @Min(0.05) @Max(50) spoolKg?: number;
  @IsOptional() @IsInt() @Min(0) @Max(200) safetyPct?: number;
  /** Left out = the farm's default location. */
  @IsOptional() @IsMongoId() locationId?: string;
}
class UpdateLineDto {
  @IsOptional() @IsString() @MinLength(1) @MaxLength(40) material?: string;
  @IsOptional() @IsString() @MaxLength(60) brand?: string;
  @IsOptional() @IsString() @MinLength(1) @MaxLength(40) colour?: string;
  @IsOptional() @Matches(/^(#[0-9a-fA-F]{6})?$/, { message: 'colourHex must look like #1a2b3c' }) colourHex?: string;
  @IsOptional() @IsNumber() @Min(0.05) @Max(50) spoolKg?: number;
  @IsOptional() @IsInt() @Min(0) @Max(200) safetyPct?: number;
  @IsOptional() @IsBoolean() active?: boolean;
}
class OpeningDto {
  @IsInt() @Min(0) @Max(10000) sealedSpools: number;
  @IsOptional() @IsInt() @Min(0) @Max(1000) openFull?: number;
  @IsOptional() @IsInt() @Min(0) @Max(1000) openHalf?: number;
  @IsOptional() @IsInt() @Min(0) @Max(1000) openLow?: number;
}
class CountDto {
  @IsNumber() @Min(0) @Max(100000) countedKg: number;
  @IsOptional() @IsString() @MaxLength(200) note?: string;
}
class UsageDto {
  @IsNumber() @Min(0.001) @Max(10000) kg: number;
  @IsIn(['used', 'waste']) type: 'used' | 'waste';
  @IsOptional() @IsString() @MaxLength(200) note?: string;
  /** When it happened, if not now (never in the future). */
  @IsOptional() @IsDateString() at?: string;
}
class SupplierDto {
  @IsString() @MinLength(2) @MaxLength(120) name: string;
  @IsOptional() @IsString() @MaxLength(120) contact?: string;
  @IsOptional() @IsInt() @Min(0) @Max(120) leadTimeDays?: number;
}
class UpdateSupplierDto {
  @IsOptional() @IsString() @MinLength(2) @MaxLength(120) name?: string;
  @IsOptional() @IsString() @MaxLength(120) contact?: string;
  @IsOptional() @IsInt() @Min(0) @Max(120) leadTimeDays?: number;
  @IsOptional() @IsBoolean() active?: boolean;
}
class BillLineDto {
  @IsMongoId() lineId: string;
  @IsNumber() @Min(0.001) @Max(100000) kg: number;
  @IsNumber() @Min(0) @Max(1000000) pricePerKg: number;
}
class BillDto {
  @IsMongoId() supplierId: string;
  @IsString() @MinLength(1) @MaxLength(60) invoiceNo: string;
  @IsDateString() date: string;
  /** Left out = the farm's default location. */
  @IsOptional() @IsMongoId() locationId?: string;
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(100) @ValidateNested({ each: true }) @Type(() => BillLineDto)
  lines: BillLineDto[];
  /** GST amount in rupees. */
  @IsOptional() @IsNumber() @Min(0) @Max(100000000) gst?: number;
  /** Invoice total in rupees; left out = lines + GST. */
  @IsOptional() @IsNumber() @Min(0) @Max(1000000000) total?: number;
}
class RangeQuery {
  @IsOptional() @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'from must be YYYY-MM-DD' }) from?: string;
  @IsOptional() @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'to must be YYYY-MM-DD' }) to?: string;
}
class MovesQuery {
  @IsOptional() @IsMongoId() lineId?: string;
}

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const same = (v: string) => new RegExp(`^${escapeRegex(v.trim())}$`, 'i');
function defined<T extends object>(o: T): Partial<T> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;
}

@Roles(...VIEW)
@UseGuards(FilamentGate)
@Controller('filament')
export class FilamentController {
  constructor(
    private readonly filament: FilamentService,
    @InjectModel(FilamentLine.name) private readonly lines: Model<FilamentLine>,
    @InjectModel(StockMove.name) private readonly moves: Model<StockMove>,
    @InjectModel(Supplier.name) private readonly suppliers: Model<Supplier>,
    @InjectModel(SupplierBill.name) private readonly bills: Model<SupplierBill>,
    @InjectModel(User.name) private readonly users: Model<User>,
  ) {}

  /* ---------------- helpers ---------------- */

  /** The given location if it is this farm's, else the farm's default one. */
  private async resolveLocation(me: AuthUser, locationId?: string) {
    const locations = await this.filament.locations(me.tenantId!);
    if (!locationId) return locations.find((l) => l.isDefault) ?? locations[0];
    const found = locations.find((l) => l.id === locationId);
    if (!found) throw new NotFoundException('Location not found');
    return found;
  }

  private async ownSupplier(me: AuthUser, id: string) {
    const s = isValidObjectId(id) ? await this.suppliers.findOne({ _id: id, tenantId: me.tenantId }) : null;
    if (!s) throw new NotFoundException('Supplier not found');
    return s;
  }

  private async ownBill(me: AuthUser, id: string) {
    const b = isValidObjectId(id) ? await this.bills.findOne({ _id: id, tenantId: me.tenantId }) : null;
    if (!b) throw new NotFoundException('Bill not found');
    return b;
  }

  private async boardRow(me: AuthUser, id: string) {
    const row = (await this.filament.board(me.tenantId!)).find((r) => r.id === id);
    if (!row) throw new NotFoundException('Filament line not found');
    return row;
  }

  private async assertLineFree(me: AuthUser, v: { material: string; brand: string; colour: string; locationId: Types.ObjectId }, exceptId?: Types.ObjectId) {
    const clash = await this.lines.exists({
      tenantId: me.tenantId!,
      locationId: v.locationId,
      material: same(v.material),
      brand: same(v.brand),
      colour: same(v.colour),
      ...(exceptId ? { _id: { $ne: exceptId } } : {}),
    });
    if (clash) throw new ConflictException('This filament line already exists at this location');
  }

  private supplierView(s: Supplier & { _id: unknown }) {
    return { id: String(s._id), name: s.name, contact: s.contact, leadTimeDays: s.leadTimeDays, active: s.active };
  }

  /** Checks a bill's supplier, location and lines all belong to this farm; returns the fields to store. */
  private async billFields(me: AuthUser, dto: BillDto, exceptId?: unknown) {
    const supplier = await this.ownSupplier(me, dto.supplierId);
    const location = await this.resolveLocation(me, dto.locationId);
    const ids = dto.lines.map((l) => l.lineId);
    if (new Set(ids).size !== ids.length) throw new BadRequestException('A filament line appears twice on this bill');
    const own = await this.lines.find({ tenantId: me.tenantId, _id: { $in: ids } }).select('locationId').lean();
    if (own.length !== ids.length) throw new NotFoundException('Filament line not found');
    if (own.some((l) => String(l.locationId) !== location.id)) {
      throw new BadRequestException('Every line on a bill must belong to the bill’s location');
    }
    const invoiceNo = dto.invoiceNo.trim();
    const clash = await this.bills.exists({
      tenantId: me.tenantId!,
      supplierId: supplier._id,
      invoiceNo: same(invoiceNo),
      ...(exceptId ? { _id: { $ne: exceptId } } : {}),
    });
    if (clash) throw new ConflictException('This invoice number is already entered for this supplier');
    const lines = dto.lines.map((l) => ({ lineId: new Types.ObjectId(l.lineId), kg: r3(l.kg), pricePerKg: r2(l.pricePerKg) }));
    const subtotal = lines.reduce((s, l) => s + l.kg * l.pricePerKg, 0);
    const gst = r2(dto.gst ?? 0);
    return {
      supplierId: supplier._id,
      invoiceNo,
      date: new Date(dto.date),
      locationId: new Types.ObjectId(location.id),
      lines,
      gst,
      total: r2(dto.total ?? subtotal + gst),
    };
  }

  private async billViews(me: AuthUser, bills: (SupplierBill & { _id: unknown })[]) {
    const [suppliers, lines, locations] = await Promise.all([
      this.suppliers.find({ tenantId: me.tenantId }).select('name').lean(),
      this.lines.find({ tenantId: me.tenantId }).lean(),
      this.filament.locations(me.tenantId!),
    ]);
    const supplierName = new Map(suppliers.map((s) => [String(s._id), s.name]));
    const lineBy = new Map(lines.map((l) => [String(l._id), l]));
    const locName = new Map(locations.map((l) => [l.id, l.name]));
    return bills.map((b) => {
      const subtotal = r2(b.lines.reduce((s, l) => s + l.kg * l.pricePerKg, 0));
      return {
        id: String(b._id),
        supplierId: String(b.supplierId),
        supplierName: supplierName.get(String(b.supplierId)) ?? '',
        invoiceNo: b.invoiceNo,
        date: b.date,
        locationId: String(b.locationId),
        locationName: locName.get(String(b.locationId)) ?? '',
        lines: b.lines.map((l) => {
          const line = lineBy.get(String(l.lineId));
          return {
            lineId: String(l.lineId),
            name: line ? lineName(line) : '',
            colourHex: line?.colourHex ?? '',
            kg: l.kg,
            pricePerKg: l.pricePerKg,
            amount: r2(l.kg * l.pricePerKg),
          };
        }),
        kg: r3(b.lines.reduce((s, l) => s + l.kg, 0)),
        subtotal,
        gst: b.gst,
        total: b.total,
        pdfUrl: b.pdfUrl,
        status: b.status,
        confirmedAt: b.confirmedAt,
        createdAt: b.createdAt,
      };
    });
  }

  /* ---------------- stock board ---------------- */

  /** Everything the Stock board and the KPI row need in one call. */
  @Get()
  async overview(@CurrentUser() me: AuthUser) {
    const now = new Date();
    const [lines, locations, settings, month, unconfirmedBills] = await Promise.all([
      this.filament.board(me.tenantId!, now),
      this.filament.locations(me.tenantId!),
      this.filament.settings(me.tenantId!),
      this.filament.usageTotals(me.tenantId!, monthStart(now), new Date(now.getTime() + 1)),
      this.bills.countDocuments({ tenantId: me.tenantId!, status: 'uploaded' }),
    ]);
    const active = lines.filter((l) => l.active);
    return {
      locations,
      settings: { ...settings, openSpoolFraction: OPEN_SPOOL_FRACTION, countMismatchPct: COUNT_MISMATCH_PCT },
      lines,
      kpis: {
        kgOnHand: r3(active.reduce((s, l) => s + l.kgOnHand, 0)),
        lines: active.length,
        linesToBuy: active.filter((l) => l.buy).length,
        countOverdueLines: active.filter((l) => l.countOverdue).length,
        countMismatchLines: active.filter((l) => l.countMismatch).length,
        usedKgThisMonth: month.usedKg,
        wasteKgThisMonth: month.wasteKg,
        wastePctThisMonth: month.wastePct,
        spendThisMonth: month.spend,
        unconfirmedBills,
      },
    };
  }

  @Roles(...EDIT)
  @Post('lines')
  async createLine(@CurrentUser() me: AuthUser, @Body() dto: LineDto) {
    const location = await this.resolveLocation(me, dto.locationId);
    const settings = await this.filament.settings(me.tenantId!);
    const fields = {
      material: dto.material.trim(),
      brand: (dto.brand ?? '').trim(),
      colour: dto.colour.trim(),
      locationId: new Types.ObjectId(location.id),
    };
    await this.assertLineFree(me, fields);
    const line = await this.lines.create({
      ...fields,
      tenantId: me.tenantId!,
      colourHex: (dto.colourHex ?? '').toLowerCase(),
      spoolKg: dto.spoolKg ?? 1,
      safetyPct: dto.safetyPct ?? settings.safetyPct,
    });
    return this.boardRow(me, String(line._id));
  }

  @Roles(...EDIT)
  @Patch('lines/:id')
  async updateLine(@CurrentUser() me: AuthUser, @Param('id') id: string, @Body() dto: UpdateLineDto) {
    const line = await this.filament.ownLine(me.tenantId!, id);
    line.set(defined({
      material: dto.material?.trim(),
      brand: dto.brand?.trim(),
      colour: dto.colour?.trim(),
      colourHex: dto.colourHex?.toLowerCase(),
      spoolKg: dto.spoolKg,
      safetyPct: dto.safetyPct,
      active: dto.active,
    }));
    if (line.isModified('material') || line.isModified('brand') || line.isModified('colour')) {
      await this.assertLineFree(me, line, line._id);
    }
    await line.save();
    return this.boardRow(me, id);
  }

  /** Opening stock, once per line: sealed spools plus open spools as full, half or low. */
  @Roles(...EDIT)
  @Post('lines/:id/opening')
  async opening(@CurrentUser() me: AuthUser, @Param('id') id: string, @Body() dto: OpeningDto) {
    const line = await this.filament.ownLine(me.tenantId!, id);
    if (await this.moves.exists({ tenantId: me.tenantId!, lineId: line._id, type: 'opening' })) {
      throw new ConflictException('Opening stock is already entered for this line. Use a count check to correct it.');
    }
    const kg = openingKg(dto, line.spoolKg);
    if (!(kg > 0)) throw new BadRequestException('Enter at least one spool');
    const parts = [
      dto.sealedSpools && `${dto.sealedSpools} sealed`,
      dto.openFull && `${dto.openFull} open full`,
      dto.openHalf && `${dto.openHalf} open half`,
      dto.openLow && `${dto.openLow} open low`,
    ].filter(Boolean);
    await this.filament.addMove(me.tenantId!, line._id, {
      type: 'opening', kg, by: me.id, refType: 'opening', note: parts.join(', '),
    });
    return this.boardRow(me, id);
  }

  /** Count check: the difference from the ledger is logged as a count adjust. */
  @Roles(...EDIT)
  @Post('lines/:id/count')
  async count(@CurrentUser() me: AuthUser, @Param('id') id: string, @Body() dto: CountDto) {
    const line = await this.filament.ownLine(me.tenantId!, id);
    const expectedKg = await this.filament.kgOnHand(me.tenantId!, line._id);
    const result = countCheck(expectedKg, r3(dto.countedKg));
    await this.filament.addMove(me.tenantId!, line._id, {
      type: 'count_adjust', kg: result.diffKg, by: me.id, refType: 'count', expectedKg, note: dto.note?.trim(),
    });
    return { expectedKg, countedKg: r3(dto.countedKg), ...result, line: await this.boardRow(me, id) };
  }

  /** Hand-typed used or waste entry. Print jobs and harvests will log these themselves. */
  @Roles(...EDIT)
  @Post('lines/:id/usage')
  async usageEntry(@CurrentUser() me: AuthUser, @Param('id') id: string, @Body() dto: UsageDto) {
    const at = dto.at ? new Date(dto.at) : new Date();
    if (at.getTime() > Date.now() + 60_000) throw new BadRequestException('The date cannot be in the future');
    await this.filament.recordUsage(me.tenantId!, {
      lineId: id, kg: dto.kg, type: dto.type, refType: 'manual', by: me.id, at, note: dto.note?.trim(),
    });
    return this.boardRow(me, id);
  }

  /** The stock log, newest first; one line's or the whole farm's. */
  @Get('moves')
  async moveLog(@CurrentUser() me: AuthUser, @Query() q: MovesQuery) {
    const moves = await this.moves
      .find({ tenantId: me.tenantId, ...(q.lineId ? { lineId: q.lineId } : {}) })
      .sort({ at: -1, _id: -1 })
      .limit(200)
      .lean();
    const [lines, users] = await Promise.all([
      this.lines.find({ tenantId: me.tenantId }).lean(),
      this.users.find({ tenantId: me.tenantId, _id: { $in: moves.map((m) => m.by).filter(Boolean) } }).select('name').lean(),
    ]);
    const lineBy = new Map(lines.map((l) => [String(l._id), l]));
    const userName = new Map(users.map((u) => [String(u._id), u.name]));
    return moves.map((m) => {
      const line = lineBy.get(String(m.lineId));
      return {
        id: String(m._id),
        lineId: String(m.lineId),
        lineName: line ? lineName(line) : '',
        type: m.type,
        kg: m.kg,
        at: m.at,
        by: m.by ? String(m.by) : null,
        byName: m.by ? (userName.get(String(m.by)) ?? '') : '',
        refType: m.refType,
        refId: m.refId,
        note: m.note,
        expectedKg: m.expectedKg,
      };
    });
  }

  @Get('buy-list')
  async buyList(@CurrentUser() me: AuthUser) {
    return this.filament.buyList(me.tenantId!);
  }

  /** Usage report between two days (inclusive, farm time). Default: the last 30 days. */
  @Get('usage')
  async usage(@CurrentUser() me: AuthUser, @Query() q: RangeQuery) {
    // whole days in farm time, so the day-by-day series lines up with the totals
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: FARM_TZ }).format(new Date());
    const to = new Date(dayStart(q.to ?? today).getTime() + DAY);
    const from = q.from ? dayStart(q.from) : new Date(to.getTime() - 30 * DAY);
    if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) throw new BadRequestException('Dates must be real days');
    if (from >= to) throw new BadRequestException('"from" must be on or before "to"');
    if (to.getTime() - from.getTime() > 367 * DAY) throw new BadRequestException('Pick a range of one year or less');
    return this.filament.usage(me.tenantId!, from, to);
  }

  /* ---------------- suppliers ---------------- */

  @Get('suppliers')
  async listSuppliers(@CurrentUser() me: AuthUser) {
    const list = await this.suppliers.find({ tenantId: me.tenantId }).sort({ name: 1 }).lean();
    return list.map((s) => this.supplierView(s));
  }

  @Roles(...EDIT)
  @Post('suppliers')
  async createSupplier(@CurrentUser() me: AuthUser, @Body() dto: SupplierDto) {
    if (await this.suppliers.exists({ tenantId: me.tenantId!, name: same(dto.name) })) {
      throw new ConflictException('A supplier with this name already exists');
    }
    const s = await this.suppliers.create({
      tenantId: me.tenantId!,
      name: dto.name.trim(),
      contact: (dto.contact ?? '').trim(),
      leadTimeDays: dto.leadTimeDays ?? 7,
    });
    return this.supplierView(s.toObject());
  }

  @Roles(...EDIT)
  @Patch('suppliers/:id')
  async updateSupplier(@CurrentUser() me: AuthUser, @Param('id') id: string, @Body() dto: UpdateSupplierDto) {
    const s = await this.ownSupplier(me, id);
    if (dto.name && dto.name.trim().toLowerCase() !== s.name.toLowerCase()) {
      if (await this.suppliers.exists({ tenantId: me.tenantId!, name: same(dto.name), _id: { $ne: s._id } })) {
        throw new ConflictException('A supplier with this name already exists');
      }
    }
    s.set(defined({ name: dto.name?.trim(), contact: dto.contact?.trim(), leadTimeDays: dto.leadTimeDays, active: dto.active }));
    await s.save();
    return this.supplierView(s.toObject());
  }

  /* ---------------- supplier bills (purchases) ---------------- */

  @Get('bills')
  async listBills(@CurrentUser() me: AuthUser) {
    const bills = await this.bills.find({ tenantId: me.tenantId }).sort({ date: -1, createdAt: -1 }).limit(500).lean();
    return this.billViews(me, bills);
  }

  @Get('bills/:id')
  async oneBill(@CurrentUser() me: AuthUser, @Param('id') id: string) {
    const bill = await this.ownBill(me, id);
    return (await this.billViews(me, [bill.toObject()]))[0];
  }

  /** Manual entry of a supplier bill. It changes no stock until it is confirmed. */
  @Roles(...EDIT)
  @Post('bills')
  async createBill(@CurrentUser() me: AuthUser, @Body() dto: BillDto) {
    const fields = await this.billFields(me, dto);
    const bill = await this.bills.create({ ...fields, tenantId: me.tenantId!, status: 'uploaded', createdBy: me.id });
    return (await this.billViews(me, [bill.toObject()]))[0];
  }

  @Roles(...EDIT)
  @Patch('bills/:id')
  async updateBill(@CurrentUser() me: AuthUser, @Param('id') id: string, @Body() dto: BillDto) {
    const bill = await this.ownBill(me, id);
    if (bill.status !== 'uploaded') throw new ConflictException('A confirmed bill cannot be edited');
    const fields = await this.billFields(me, dto, bill._id);
    // the status filter stops an edit landing after someone else confirmed it
    const saved = await this.bills.findOneAndUpdate(
      { _id: bill._id, tenantId: me.tenantId!, status: 'uploaded' },
      { $set: fields },
      { returnDocument: 'after' },
    ).lean();
    if (!saved) throw new ConflictException('A confirmed bill cannot be edited');
    return (await this.billViews(me, [saved]))[0];
  }

  /** Confirming creates one purchase stock move per line; the bill's price becomes the line's latest price. */
  @Roles(...EDIT)
  @Post('bills/:id/confirm')
  async confirmBill(@CurrentUser() me: AuthUser, @Param('id') id: string) {
    const bill = await this.ownBill(me, id);
    const now = new Date();
    // flip the status first, atomically, so two taps can never add the stock twice
    const confirmed = await this.bills.findOneAndUpdate(
      { _id: bill._id, tenantId: me.tenantId!, status: 'uploaded' },
      { $set: { status: 'confirmed', confirmedAt: now, confirmedBy: me.id } },
      { returnDocument: 'after' },
    ).lean();
    if (!confirmed) throw new ConflictException('This bill is already confirmed');
    for (const l of confirmed.lines) {
      await this.filament.addMove(me.tenantId!, l.lineId, {
        type: 'purchase', kg: l.kg, by: me.id, refType: 'supplierBill', refId: String(confirmed._id), at: now,
        note: `Invoice ${confirmed.invoiceNo}`,
      });
    }
    return (await this.billViews(me, [confirmed]))[0];
  }

  /** Only a bill that was never confirmed can be removed; a confirmed one is part of the stock ledger. */
  @Roles(...EDIT)
  @Delete('bills/:id')
  async removeBill(@CurrentUser() me: AuthUser, @Param('id') id: string) {
    const bill = await this.ownBill(me, id);
    const gone = await this.bills.deleteOne({ _id: bill._id, tenantId: me.tenantId!, status: 'uploaded' });
    if (!gone.deletedCount) throw new ConflictException('A confirmed bill cannot be removed');
    return { ok: true };
  }
}
