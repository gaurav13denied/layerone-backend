import { BadRequestException, Body, Controller, Delete, Get, Header, NotFoundException, Param, Patch, Post, Put, Query } from '@nestjs/common';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsIn,
  IsMongoId,
  IsNumber,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
  NotEquals,
  ValidateNested,
} from 'class-validator';
import { Types, isValidObjectId } from 'mongoose';
import { type AuthUser, CurrentUser, Roles } from '../common/auth.guard.js';
import { Role } from '../common/constants.js';
import { type Oid, parseYmd, today, ymd } from '../orders/orders.core.js';
import { round2 } from './billing.calc.js';
import { BILL_STATUSES, type BillStatus, PAYMENT_MODES, type PaymentMode } from './billing.schemas.js';
import { type Actor, BillingService } from './billing.service.js';

/** Spec "Who can do what": owner and accountant edit; manager views; operator and packer have no access. */
const VIEW = [Role.TenantAdmin, Role.Manager, Role.Accountant];
const EDIT = [Role.TenantAdmin, Role.Accountant];

const YMD = /^\d{4}-\d{2}-\d{2}$/;
const MAX_MONEY = 10_000_000;
const PAID_FILTERS = ['unpaid', 'part_paid', 'paid', 'overdue', 'open'];

class ExtraDto {
  @IsString() @MaxLength(60) extraLabel: string;
  @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) @Max(MAX_MONEY) extraAmount: number;
}
class ReasonDto {
  @IsString() @MinLength(2) @MaxLength(300) reason: string;
}
class MissingPriceDto {
  @IsMongoId() lineId: string;
  @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) @Max(MAX_MONEY) rate: number;
}
class MissingPricesDto {
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(200) @ValidateNested({ each: true }) @Type(() => MissingPriceDto)
  prices: MissingPriceDto[];
}
class PriceDto {
  @IsMongoId() clientId: string;
  @IsMongoId() itemId: string;
  @IsOptional() @IsString() @MaxLength(40) variant?: string;
  /** Leave out = unchanged; null = clear the price. */
  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) @Max(MAX_MONEY) small?: number | null;
  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) @Max(MAX_MONEY) bulk?: number | null;
}
class PricePatchDto {
  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) @Max(MAX_MONEY) small?: number | null;
  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) @Max(MAX_MONEY) bulk?: number | null;
}
class AdjustDto {
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(2000) @IsMongoId({ each: true }) ids: string[];
  /** +5 raises by 5%, −5 lowers by 5%. */
  @IsNumber({ maxDecimalPlaces: 2 }) @Min(-90) @Max(500) @NotEquals(0) percent: number;
  @IsOptional() @IsIn(['small', 'bulk', 'both']) field?: 'small' | 'bulk' | 'both';
}
class ImportDto {
  @IsString() @MinLength(1) @MaxLength(2_000_000) csv: string;
}
class PickDto {
  @IsMongoId() billId: string;
  /** Leave out = as much as the bill needs. */
  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) @Max(MAX_MONEY) amount?: number;
}
class PaymentPreviewDto {
  @IsMongoId() clientId: string;
  @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) @Max(MAX_MONEY) amount: number;
  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) @Max(MAX_MONEY) tdsDeducted?: number;
  /** The bills the client named; leave out for oldest first. */
  @IsOptional() @IsArray() @ArrayMaxSize(200) @ValidateNested({ each: true }) @Type(() => PickDto)
  allocations?: PickDto[];
}
class PaymentDto extends PaymentPreviewDto {
  @IsOptional() @Matches(YMD) date?: string;
  @IsIn(PAYMENT_MODES) mode: PaymentMode;
  @IsOptional() @IsString() @MaxLength(80) reference?: string;
  @IsOptional() @IsString() @MaxLength(500) note?: string;
}

function dateOf(value: string, what: string): Date {
  const d = parseYmd(value);
  if (!YMD.test(value) || Number.isNaN(d.getTime()) || ymd(d) !== value) {
    throw new BadRequestException(`${what} must be a date like 2026-11-27`);
  }
  return d;
}
const actor = (me: AuthUser): Actor => ({ id: me.id, name: me.name });

@Roles(...VIEW)
@Controller()
export class BillingController {
  constructor(private readonly billing: BillingService) {}

  private gate(me: AuthUser) {
    return this.billing.core.gate(me, 'billing');
  }
  private async client(tid: Oid, id: string) {
    const client = isValidObjectId(id) ? await this.billing.core.clients.findOne({ _id: id, tenantId: tid }).lean() : null;
    if (!client) throw new NotFoundException('Client not found');
    return client;
  }
  private async detail(tid: Oid, id: Oid | string) {
    const bill = await this.billing.bills.findOne({ _id: id, tenantId: tid }).lean();
    if (!bill) throw new NotFoundException('Bill not found');
    return this.billing.billDetail(tid, bill);
  }

  /* ---------- summary ---------- */

  @Get('billing/summary')
  async summary(@CurrentUser() me: AuthUser) {
    await this.gate(me);
    return { ...(await this.billing.summary(me.tenantId!)), today: ymd(today()) };
  }

  /* ---------- bills ---------- */

  @Get('bills')
  async list(
    @CurrentUser() me: AuthUser,
    @Query('status') status?: string,
    @Query('paid') paid?: string,
    @Query('clientId') clientId?: string,
    @Query('q') q?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    await this.gate(me);
    const tid = me.tenantId!;
    if (status && !(BILL_STATUSES as readonly string[]).includes(status)) throw new BadRequestException(`Status must be one of: ${BILL_STATUSES.join(', ')}`);
    if (paid && !PAID_FILTERS.includes(paid)) throw new BadRequestException(`Paid must be one of: ${PAID_FILTERS.join(', ')}`);
    if (clientId && !isValidObjectId(clientId)) throw new BadRequestException('Client is not valid');
    await this.billing.ensureBillsForDeliveredParcels(tid, me.id);
    const date = { ...(from ? { $gte: dateOf(from, 'From') } : {}), ...(to ? { $lte: dateOf(to, 'To') } : {}) };
    const bills = await this.billing.bills
      .find({
        tenantId: tid,
        building: { $ne: true },
        ...(status ? { status: status as BillStatus } : {}),
        ...(clientId ? { clientId: new Types.ObjectId(clientId) } : {}),
        ...(from || to ? { date } : {}),
      })
      .sort({ date: -1, fy: -1, seq: -1 })
      .lean();
    let rows = await this.billing.billViews(tid, bills);
    if (paid) {
      const owed = (r: (typeof rows)[number]) => r.status === 'ready' || r.status === 'sent';
      rows = rows.filter((r) =>
        !owed(r) ? false
        : paid === 'overdue' ? r.overdue
        : paid === 'open' ? r.balance > 0
        : r.paidStatus === paid);
    }
    const needle = q?.trim().toLowerCase();
    if (needle) {
      rows = rows.filter((r) =>
        [r.number, r.client, ...r.orderRefs, ...r.lines.map((l) => l.item)].some((v) => v.toLowerCase().includes(needle)));
    }
    return rows;
  }

  /** "Make bill" for one delivered parcel. Answers with the parcel's bill whether it was just made or already there. */
  @Roles(...EDIT)
  @Post('bills/for-parcel/:parcelId')
  async make(@CurrentUser() me: AuthUser, @Param('parcelId') parcelId: string) {
    await this.gate(me);
    const id = await this.billing.makeBill(me.tenantId!, parcelId, me.id);
    return this.detail(me.tenantId!, id);
  }

  @Get('bills/:id')
  async one(@CurrentUser() me: AuthUser, @Param('id') id: string) {
    await this.gate(me);
    const bill = await this.billing.findBill(me.tenantId, id);
    await this.billing.recalcBills(me.tenantId!, [bill.toObject()]);
    return this.detail(me.tenantId!, bill._id);
  }

  /** The bill as a print-ready page (A4). The browser's Print / Save as PDF makes the PDF. */
  @Get('bills/:id/print')
  @Header('Content-Type', 'text/html; charset=utf-8')
  @Header('Cache-Control', 'no-store')
  async print(@CurrentUser() me: AuthUser, @Param('id') id: string) {
    await this.gate(me);
    const bill = await this.billing.findBill(me.tenantId, id);
    await this.billing.recalcBills(me.tenantId!, [bill.toObject()]);
    const fresh = await this.billing.findBill(me.tenantId, id);
    return this.billing.billPrint(me.tenantId!, fresh.toObject());
  }

  /** Packaging / shipping charge. Only while the bill has not been sent. */
  @Roles(...EDIT)
  @Patch('bills/:id')
  async setExtra(@CurrentUser() me: AuthUser, @Param('id') id: string, @Body() dto: ExtraDto) {
    await this.gate(me);
    const bill = await this.billing.findBill(me.tenantId, id);
    if (bill.status === 'sent' || bill.status === 'cancelled') throw new BadRequestException(`This bill is ${bill.status} and can no longer be changed`);
    const label = dto.extraLabel.trim();
    if (dto.extraAmount > 0 && !label) throw new BadRequestException('Give the charge a label, such as "Packaging and shipping"');
    bill.extraLabel = dto.extraAmount > 0 ? label : '';
    bill.extraAmount = round2(dto.extraAmount);
    await bill.save();
    await this.billing.recalcBills(me.tenantId!, [bill.toObject()]);
    return this.detail(me.tenantId!, bill._id);
  }

  /**
   * "Price missing": the person types the rate once. It is saved to the price
   * list (the client's all-colours row for that item) and the bill recalculates.
   */
  @Roles(...EDIT)
  @Post('bills/:id/missing-prices')
  async missingPrices(@CurrentUser() me: AuthUser, @Param('id') id: string, @Body() dto: MissingPricesDto) {
    await this.gate(me);
    const tid = me.tenantId!;
    const bill = await this.billing.findBill(tid, id);
    if (bill.status !== 'draft') throw new BadRequestException('This bill has no missing prices');
    const lines = await this.billing.billLines.find({ tenantId: tid, billId: bill._id }).lean();
    for (const p of dto.prices) {
      const line = lines.find((l) => String(l._id) === p.lineId);
      if (!line) throw new NotFoundException('Bill line not found');
      if (line.rate !== null) throw new BadRequestException(`${line.itemName || 'This item'} already has a price. Change it in the price list.`);
      await this.billing.savePrice(tid, actor(me), { clientId: bill.clientId, itemId: line.itemId, variant: '' }, { [line.type]: p.rate }, 'bill');
    }
    await this.billing.recalcUnsent(tid, bill.clientId);
    return this.detail(tid, bill._id);
  }

  /** "Mark as sent": the person confirms the bill went to the client. From here on it never changes. */
  @Roles(...EDIT)
  @Post('bills/:id/sent')
  async markSent(@CurrentUser() me: AuthUser, @Param('id') id: string) {
    await this.gate(me);
    const tid = me.tenantId!;
    const bill = await this.billing.findBill(tid, id);
    if (bill.status === 'sent') return this.detail(tid, bill._id);
    await this.billing.recalcBills(tid, [bill.toObject()]);
    const sent = await this.billing.bills.findOneAndUpdate(
      { _id: bill._id, tenantId: tid, status: 'ready' },
      { $set: { status: 'sent', sentAt: new Date(), sentBy: new Types.ObjectId(me.id) } },
    );
    if (!sent) {
      const now = await this.billing.findBill(tid, id);
      throw new BadRequestException(
        now.status === 'cancelled' ? 'This bill is cancelled' : `This bill is not ready to send: ${now.holdReasons.join(' ') || 'it is still a draft'}`,
      );
    }
    return this.detail(tid, bill._id);
  }

  /** Cancels a bill with a reason. The number stays used; it is never given to another bill. */
  @Roles(...EDIT)
  @Post('bills/:id/cancel')
  async cancel(@CurrentUser() me: AuthUser, @Param('id') id: string, @Body() dto: ReasonDto) {
    await this.gate(me);
    const tid = me.tenantId!;
    const bill = await this.billing.findBill(tid, id);
    if (bill.status === 'cancelled') throw new BadRequestException('This bill is already cancelled');
    const paid = (await this.billing.settled(tid, [bill._id])).get(String(bill._id))?.paise ?? 0;
    if (paid > 0) throw new BadRequestException('A payment is recorded against this bill. Remove the payment first, then cancel the bill.');
    bill.status = 'cancelled';
    bill.live = false;
    bill.cancelReason = dto.reason.trim();
    bill.cancelledAt = new Date();
    bill.cancelledBy = new Types.ObjectId(me.id);
    await bill.save();
    return this.detail(tid, bill._id);
  }

  /* ---------- price list ---------- */

  @Get('prices')
  async prices(@CurrentUser() me: AuthUser, @Query('clientId') clientId?: string) {
    await this.gate(me);
    if (clientId && !isValidObjectId(clientId)) throw new BadRequestException('Client is not valid');
    const rows = await this.billing.prices
      .find({ tenantId: me.tenantId, ...(clientId ? { clientId: new Types.ObjectId(clientId) } : {}) })
      .lean();
    return this.billing.priceViews(me.tenantId!, rows);
  }

  /** The whole list (or one client's) as CSV, which Excel opens directly. */
  @Get('prices/export')
  @Header('Content-Type', 'text/csv; charset=utf-8')
  @Header('Content-Disposition', 'attachment; filename="price-list.csv"')
  async exportPrices(@CurrentUser() me: AuthUser, @Query('clientId') clientId?: string) {
    await this.gate(me);
    if (clientId && !isValidObjectId(clientId)) throw new BadRequestException('Client is not valid');
    return this.billing.exportPrices(me.tenantId!, clientId ? new Types.ObjectId(clientId) : undefined);
  }

  /** Every change: old, new, date, who. Newest first. */
  @Get('prices/history')
  async priceHistory(@CurrentUser() me: AuthUser, @Query('priceId') priceId?: string, @Query('clientId') clientId?: string) {
    await this.gate(me);
    if ((priceId && !isValidObjectId(priceId)) || (clientId && !isValidObjectId(clientId))) throw new BadRequestException('Filter is not valid');
    const tid = me.tenantId!;
    const [rows, names] = await Promise.all([
      this.billing.history
        .find({
          tenantId: tid,
          ...(priceId ? { priceId: new Types.ObjectId(priceId) } : {}),
          ...(clientId ? { clientId: new Types.ObjectId(clientId) } : {}),
        })
        .sort({ at: -1, _id: -1 })
        .limit(300)
        .lean(),
      this.billing.core.names(tid),
    ]);
    return rows.map((h) => ({
      id: String(h._id),
      priceId: String(h.priceId),
      client: names.client.get(String(h.clientId)) ?? '',
      item: names.item.get(String(h.itemId)) ?? '',
      variant: h.variant,
      field: h.field,
      old: h.old,
      new: h.new,
      at: h.at,
      by: h.byName,
      source: h.source,
    }));
  }

  /** Sets a price by client + item (+ variant), making the row when it does not exist yet. */
  @Roles(...EDIT)
  @Put('prices')
  async putPrice(@CurrentUser() me: AuthUser, @Body() dto: PriceDto) {
    await this.gate(me);
    const tid = me.tenantId!;
    const target = await this.billing.priceTarget(tid, dto.clientId, dto.itemId, dto.variant);
    const { doc } = await this.billing.savePrice(
      tid, actor(me), { clientId: target.client._id, itemId: target.item._id, variant: target.variant }, { small: dto.small, bulk: dto.bulk }, 'edit',
    );
    await this.billing.recalcUnsent(tid, target.client._id);
    return (await this.billing.priceViews(tid, [doc.toObject()]))[0];
  }

  @Roles(...EDIT)
  @Post('prices/adjust')
  async adjust(@CurrentUser() me: AuthUser, @Body() dto: AdjustDto) {
    await this.gate(me);
    return this.billing.adjustPrices(me.tenantId!, actor(me), dto.ids, dto.percent, dto.field ?? 'both');
  }

  @Roles(...EDIT)
  @Post('prices/import')
  async importPrices(@CurrentUser() me: AuthUser, @Body() dto: ImportDto) {
    await this.gate(me);
    return this.billing.importPrices(me.tenantId!, actor(me), dto.csv);
  }

  /** Edit one row in place. */
  @Roles(...EDIT)
  @Patch('prices/:id')
  async patchPrice(@CurrentUser() me: AuthUser, @Param('id') id: string, @Body() dto: PricePatchDto) {
    await this.gate(me);
    const tid = me.tenantId!;
    const doc = isValidObjectId(id) ? await this.billing.prices.findOne({ _id: id, tenantId: tid }) : null;
    if (!doc) throw new NotFoundException('Price not found');
    await this.billing.applyPrice(doc, { small: dto.small, bulk: dto.bulk }, actor(me), 'edit');
    await this.billing.recalcUnsent(tid, doc.clientId);
    return (await this.billing.priceViews(tid, [doc.toObject()]))[0];
  }

  /* ---------- payments ---------- */

  @Get('payments')
  async payments(@CurrentUser() me: AuthUser, @Query('clientId') clientId?: string) {
    await this.gate(me);
    if (clientId && !isValidObjectId(clientId)) throw new BadRequestException('Client is not valid');
    const pays = await this.billing.payments
      .find({ tenantId: me.tenantId, removedAt: null, ...(clientId ? { clientId: new Types.ObjectId(clientId) } : {}) })
      .sort({ date: -1, createdAt: -1 })
      .lean();
    return this.billing.paymentViews(me.tenantId!, pays);
  }

  /** Where the payment would go, shown before saving. Saves nothing. */
  @Roles(...EDIT)
  @Post('payments/preview')
  async preview(@CurrentUser() me: AuthUser, @Body() dto: PaymentPreviewDto) {
    await this.gate(me);
    const client = await this.client(me.tenantId!, dto.clientId);
    await this.billing.ensureBillsForDeliveredParcels(me.tenantId!, me.id);
    return this.billing.planPayment(me.tenantId!, client._id, dto.amount, dto.tdsDeducted ?? 0, dto.allocations);
  }

  @Roles(...EDIT)
  @Post('payments')
  async record(@CurrentUser() me: AuthUser, @Body() dto: PaymentDto) {
    await this.gate(me);
    const tid = me.tenantId!;
    const client = await this.client(tid, dto.clientId);
    const now = today();
    const date = dto.date ? dateOf(dto.date, 'Payment date') : now;
    if (date.getTime() > now.getTime()) throw new BadRequestException('The payment date cannot be in the future');
    const payment = await this.billing.recordPayment(tid, actor(me), {
      clientId: client._id,
      date,
      amount: dto.amount,
      tds: dto.tdsDeducted ?? 0,
      mode: dto.mode,
      reference: dto.reference?.trim() ?? '',
      note: dto.note?.trim() ?? '',
      picks: dto.allocations,
    });
    return (await this.billing.paymentViews(tid, [payment]))[0];
  }

  /** Takes a payment back: its allocations stop counting and every bill's paid status is worked out again. */
  @Roles(...EDIT)
  @Delete('payments/:id')
  async removePayment(@CurrentUser() me: AuthUser, @Param('id') id: string) {
    await this.gate(me);
    const res = isValidObjectId(id)
      ? await this.billing.payments.updateOne(
          { _id: id, tenantId: me.tenantId, removedAt: null },
          { $set: { removedAt: new Date(), removedBy: new Types.ObjectId(me.id) } },
        )
      : null;
    if (!res?.matchedCount) throw new NotFoundException('Payment not found');
    return { ok: true };
  }

  /* ---------- statements ---------- */

  private async statementFor(me: AuthUser, id: string, from?: string, to?: string) {
    await this.gate(me);
    const client = await this.client(me.tenantId!, id);
    return this.billing.statement(me.tenantId!, client, from ? dateOf(from, 'From') : undefined, to ? dateOf(to, 'To') : undefined);
  }

  /** Bills, payments and running balance. Default range: this financial year to today. */
  @Get('clients/:id/statement')
  async statement(@CurrentUser() me: AuthUser, @Param('id') id: string, @Query('from') from?: string, @Query('to') to?: string) {
    return (await this.statementFor(me, id, from, to)).view;
  }

  @Get('clients/:id/statement/print')
  @Header('Content-Type', 'text/html; charset=utf-8')
  @Header('Cache-Control', 'no-store')
  async statementPrint(@CurrentUser() me: AuthUser, @Param('id') id: string, @Query('from') from?: string, @Query('to') to?: string) {
    return (await this.statementFor(me, id, from, to)).html();
  }
}
