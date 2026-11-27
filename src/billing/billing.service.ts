import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException, type OnModuleInit } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types, isValidObjectId } from 'mongoose';
import type { Client, Item } from '../crm/crm.schemas.js';
import {
  type Lean,
  type Oid,
  OrdersCore,
  type ParcelBilling,
  addDays,
  dayDiff,
  displayRef,
  shortDate,
  today,
  ymd,
  ymdOrNull,
} from '../orders/orders.core.js';
import type { Parcel } from '../orders/orders.schemas.js';
import { SettingsService } from '../settings/settings.js';
import {
  AllocationError,
  type Pick,
  adjustByPercent,
  allocate,
  billNumber,
  billTotals,
  formatInr,
  fromPaise,
  fyOf,
  fyStart,
  lineAmount,
  parseCsv,
  rateFinder,
  round2,
  sameState,
  toCsv,
  toPaise,
  unguard,
} from './billing.calc.js';
import { type PrintBill, type PrintBusiness, type PrintStatement, billHtml, statementHtml } from './billing.print.js';
import {
  Bill,
  BillCounter,
  BillLine,
  type BillStatus,
  PRICE_TYPES,
  Payment,
  type PaymentMode,
  Price,
  type PriceDocument,
  PriceHistory,
  type PriceType,
} from './billing.schemas.js';

/** Bills that count as money owed. */
const OPEN: BillStatus[] = ['ready', 'sent'];
/** Bills that still follow the price list and settings. */
const UNSENT: BillStatus[] = ['draft', 'ready'];
/** A bill left half-built for this long (a crash mid-way) is finished by the next reader. */
const STALE_MS = 30_000;
const MODE_LABEL: Record<string, string> = { upi: 'UPI', bank: 'Bank transfer', cash: 'Cash' };

const isDup = (e: unknown) => (e as { code?: number })?.code === 11000;
const toOid = (id: Oid | string) => new Types.ObjectId(String(id));
const uniq = (ids: unknown[]) => [...new Set(ids.map(String))].map((id) => new Types.ObjectId(id));

export interface Actor {
  id: string;
  name: string;
}
export type PaidStatus = 'unpaid' | 'part_paid' | 'paid';
interface Settled {
  paise: number;
  last: Date | null;
}

/** Paid status, balance and overdue of one bill, worked out from what has been settled on it. */
export function payState(bill: { status: string; total: number; dueOn: Date }, settled: Settled | undefined, now: Date) {
  const open = OPEN.includes(bill.status as BillStatus);
  const total = toPaise(bill.total);
  const got = settled?.paise ?? 0;
  const balance = open ? Math.max(0, total - got) : 0;
  const paidStatus: PaidStatus = !open ? 'unpaid' : balance === 0 ? 'paid' : got > 0 ? 'part_paid' : 'unpaid';
  const overdue = open && balance > 0 && now.getTime() > bill.dueOn.getTime();
  return {
    amountReceived: fromPaise(got),
    balance: fromPaise(balance),
    paidStatus,
    overdue,
    daysOverdue: overdue ? dayDiff(now, bill.dueOn) : 0,
    paidOn: paidStatus === 'paid' && settled?.last ? ymd(settled.last) : null,
  };
}

/**
 * Everything Billing works out and writes: bills made from delivered parcels,
 * numbering, the price list, payments and statements. Exported so the delivery
 * flow can call `ensureBillsForDeliveredParcels(tenantId)` the moment a parcel
 * is delivered.
 */
@Injectable()
export class BillingService implements OnModuleInit {
  private readonly log = new Logger('Billing');

  constructor(
    @InjectModel(Bill.name) readonly bills: Model<Bill>,
    @InjectModel(BillLine.name) readonly billLines: Model<BillLine>,
    @InjectModel(BillCounter.name) readonly counters: Model<BillCounter>,
    @InjectModel(Payment.name) readonly payments: Model<Payment>,
    @InjectModel(Price.name) readonly prices: Model<Price>,
    @InjectModel(PriceHistory.name) readonly history: Model<PriceHistory>,
    readonly core: OrdersCore,
    readonly settings: SettingsService,
  ) {}

  async onModuleInit() {
    // Orders shows Billed and Paid per parcel; from here on they come from real bills and payments.
    this.core.setParcelBilling((tenantId, parcels) => this.parcelBilling(tenantId, parcels));
    // The bill is made the moment a parcel is delivered. OrdersCore catches a failure here, so a
    // billing problem never stops a parcel being logged; the next Billing read makes the bill.
    this.core.setOnDelivered((tenantId) => this.ensureBillsForDeliveredParcels(tenantId));
    // The unique indexes are what stop double bills and reused numbers: have them built before the first request.
    try {
      await Promise.all([this.bills.init(), this.counters.init(), this.prices.init()]);
    } catch (e) {
      this.log.error(`Could not build the billing indexes: ${(e as Error).message}`);
    }
  }

  /** Billed = the parcel has a live bill; paid = that bill is fully settled. */
  async parcelBilling(tenantId: Oid, parcels: { _id: Oid; billId: Oid | null }[]): Promise<Map<string, ParcelBilling>> {
    const out = new Map<string, ParcelBilling>();
    if (!parcels.length) return out;
    const bills = await this.bills
      .find({ tenantId, parcelId: { $in: parcels.map((p) => p._id) } })
      .select('parcelId live status total dueOn')
      .lean();
    const live = bills.filter((b) => b.live);
    const settled = await this.settled(tenantId, live.map((b) => b._id));
    const liveByParcel = new Map(live.map((b) => [String(b.parcelId), b]));
    const anyByParcel = new Set(bills.map((b) => String(b.parcelId)));
    const now = today();
    for (const p of parcels) {
      const id = String(p._id);
      const bill = liveByParcel.get(id);
      if (bill) out.set(id, { billed: true, paid: payState(bill, settled.get(String(bill._id)), now).paidStatus === 'paid' });
      // Only cancelled bills: not billed. No bill record at all: trust the parcel's own billId.
      else out.set(id, { billed: anyByParcel.has(id) ? false : !!p.billId, paid: false });
    }
    return out;
  }

  /* ====================================================================== */
  /* Making bills                                                           */
  /* ====================================================================== */

  /**
   * Makes the missing bill for every delivered parcel that has none, then
   * brings every unsent bill up to date with the price list. Safe to call
   * any number of times and from several requests at once: the unique index
   * on the parcel means a parcel is never billed twice. Does nothing for a
   * farm without the Billing module. Returns how many bills were made.
   */
  async ensureBillsForDeliveredParcels(tenantId: Oid | string, by: string | null = null): Promise<number> {
    const tid = toOid(tenantId);
    if (!(await this.core.tenants.exists({ _id: tid, modules: 'billing' }))) return 0;
    const parcels = await this.core.parcels
      .find({ tenantId: tid, deliveryStatus: 'delivered', billId: null })
      .sort({ deliveredOn: 1, createdAt: 1, _id: 1 })
      .lean();
    let made = 0;
    if (parcels.length) {
      const have = new Set(
        (await this.bills.distinct('parcelId', { tenantId: tid, parcelId: { $in: parcels.map((p) => p._id) } })).map(String),
      );
      for (const p of parcels) {
        if (!have.has(String(p._id)) && (await this.createBill(tid, p, by))) made++;
      }
    }
    const stale = await this.bills
      .find({ tenantId: tid, building: true, createdAt: { $lt: new Date(Date.now() - STALE_MS) } })
      .lean();
    for (const b of stale) await this.finishBill(tid, b);
    await this.recalcUnsent(tid);
    return made;
  }

  /** "Make bill" for one parcel. Returns the id of the parcel's live bill, making it if needed. */
  async makeBill(tenantId: Oid, parcelId: string, by: string | null): Promise<Oid> {
    const parcel = isValidObjectId(parcelId) ? await this.core.parcels.findOne({ _id: parcelId, tenantId }).lean() : null;
    if (!parcel) throw new NotFoundException('Parcel not found');
    if (parcel.deliveryStatus !== 'delivered') throw new BadRequestException('A bill is made once the parcel is delivered');
    const live = () => this.bills.findOne({ tenantId, parcelId: parcel._id, live: true }).select('_id').lean();
    const existing = await live();
    if (existing) return existing._id;
    const made = await this.createBill(tenantId, parcel, by);
    if (made) return made;
    const other = await live(); // another request made it a moment ago
    if (!other) throw new ConflictException('This parcel is being billed right now, try again');
    return other._id;
  }

  /** Claims the parcel (unique index), then fills the bill in. null = the parcel already has a live bill. */
  private async createBill(tid: Oid, parcel: Lean<Parcel>, by: string | null): Promise<Oid | null> {
    const client = await this.core.clients.findOne({ _id: parcel.clientId, tenantId: tid }).select('paymentTermsDays').lean();
    const date = today();
    let bill;
    try {
      bill = await this.bills.create({
        tenantId: tid,
        clientId: parcel.clientId,
        parcelId: parcel._id,
        live: true,
        building: true,
        date,
        dueOn: addDays(date, client?.paymentTermsDays ?? 0),
        status: 'draft',
        createdBy: by ? toOid(by) : null,
      });
    } catch (e) {
      if (isDup(e)) return null;
      throw e;
    }
    await this.finishBill(tid, bill.toObject());
    return bill._id;
  }

  /** Lines from the parcel, the number, the link on the parcel, then the first calculation. */
  private async finishBill(tid: Oid, bill: Lean<Bill>) {
    const pLines = await this.core.parcelLines.find({ tenantId: tid, parcelId: bill.parcelId }).sort({ createdAt: 1, _id: 1 }).lean();
    await this.billLines.deleteMany({ tenantId: tid, billId: bill._id });
    await this.billLines.insertMany(
      pLines.map((l) => ({
        tenantId: tid,
        billId: bill._id,
        parcelLineId: l._id,
        itemId: l.itemId,
        variant: l.variant,
        qty: l.qty,
        orderLineId: l.orderLineId,
        type: 'small' as PriceType,
        rate: null,
        amount: 0,
      })),
    );
    if (bill.seq === null || bill.seq === undefined) {
      const business = await this.settings.businessFor(tid);
      const fy = fyOf(bill.date);
      const seq = await this.nextSeq(tid, fy);
      await this.bills.updateOne(
        { _id: bill._id, tenantId: tid, seq: null },
        { $set: { fy, seq, number: billNumber(business.billPrefix, fy, seq) } },
      );
    }
    await this.core.parcels.updateOne({ _id: bill.parcelId, tenantId: tid }, { $set: { billId: bill._id } });
    const fresh = await this.bills
      .findOneAndUpdate({ _id: bill._id, tenantId: tid }, { $set: { building: false } }, { returnDocument: 'after' })
      .lean();
    if (fresh) await this.recalcBills(tid, [fresh]);
  }

  /**
   * The next bill sequence of a farm's financial year. One atomic $inc on the
   * counter document, so parallel requests can never get the same number. It
   * is only called after the bill row exists, so no number is ever wasted.
   */
  private async nextSeq(tid: Oid, fy: number): Promise<number> {
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        const c = await this.counters
          .findOneAndUpdate({ tenantId: tid, fy }, { $inc: { seq: 1 } }, { upsert: true, returnDocument: 'after' })
          .lean();
        if (c) return c.seq;
      } catch (e) {
        if (!isDup(e)) throw e; // two first bills of the year raced on the upsert: try again
      }
    }
    throw new ConflictException('Could not give the bill a number, try again');
  }

  /* ====================================================================== */
  /* Calculation                                                            */
  /* ====================================================================== */

  async recalcUnsent(tid: Oid, clientId?: Oid) {
    const bills = await this.bills
      .find({ tenantId: tid, status: { $in: UNSENT }, building: { $ne: true }, ...(clientId ? { clientId } : {}) })
      .lean();
    await this.recalcBills(tid, bills);
  }

  /**
   * Re-reads rates, GST and the due date for unsent bills and moves each
   * between draft and ready. Sent and cancelled bills are never touched:
   * their lines keep the rate they were sent with.
   */
  async recalcBills(tid: Oid, bills: Lean<Bill>[]) {
    const open = bills.filter((b) => UNSENT.includes(b.status) && !b.building);
    if (!open.length) return;
    const clientIds = uniq(open.map((b) => b.clientId));
    const [business, lines, clients, prices] = await Promise.all([
      this.settings.businessFor(tid),
      this.billLines.find({ tenantId: tid, billId: { $in: open.map((b) => b._id) } }).sort({ createdAt: 1, _id: 1 }).lean(),
      this.core.clients.find({ tenantId: tid, _id: { $in: clientIds } }).select('state defaultOrderType paymentTermsDays').lean(),
      this.prices.find({ tenantId: tid, clientId: { $in: clientIds } }).lean(),
    ]);
    const orderLineIds = uniq(lines.map((l) => l.orderLineId).filter(Boolean));
    const [items, orderLines] = await Promise.all([
      this.core.items.find({ tenantId: tid, _id: { $in: uniq(lines.map((l) => l.itemId)) } }).select('name hsn').lean(),
      orderLineIds.length ? this.core.lines.find({ tenantId: tid, _id: { $in: orderLineIds } }).select('orderId').lean() : [],
    ]);
    const orders = orderLines.length
      ? await this.core.orders.find({ tenantId: tid, _id: { $in: uniq(orderLines.map((l) => l.orderId)) } }).select('type').lean()
      : [];
    const clientById = new Map(clients.map((c) => [String(c._id), c]));
    const itemById = new Map(items.map((i) => [String(i._id), i]));
    const orderOfLine = new Map(orderLines.map((l) => [String(l._id), String(l.orderId)]));
    const typeOfOrder = new Map(orders.map((o) => [String(o._id), o.type]));
    const writes: Promise<unknown>[] = [];

    for (const bill of open) {
      const client = clientById.get(String(bill.clientId));
      const rate = rateFinder(prices.filter((p) => String(p.clientId) === String(bill.clientId)));
      const amounts: number[] = [];
      let missing = 0;
      for (const line of lines.filter((l) => String(l.billId) === String(bill._id))) {
        // The order's type picks the price; an extra line with no order uses the client's usual type.
        const orderType = line.orderLineId ? typeOfOrder.get(orderOfLine.get(String(line.orderLineId)) ?? '') : undefined;
        const type = (orderType ?? client?.defaultOrderType ?? 'small') as PriceType;
        const item = itemById.get(String(line.itemId));
        const r = rate(line.itemId, line.variant, type);
        const amountP = r === null ? 0 : lineAmount(line.qty, r);
        if (r === null) missing++;
        amounts.push(amountP);
        const next = {
          type,
          rate: r,
          amount: fromPaise(amountP),
          itemName: item?.name ?? line.itemName,
          hsn: item?.hsn || business.hsnDefault || '',
        };
        if ((Object.keys(next) as (keyof typeof next)[]).some((k) => next[k] !== line[k])) {
          writes.push(this.billLines.updateOne({ _id: line._id, tenantId: tid }, { $set: next }));
        }
      }
      const holdReasons: string[] = [];
      if (missing) holdReasons.push(`Price missing for ${missing} ${missing === 1 ? 'item' : 'items'}`);
      if (!business.state) holdReasons.push('Your business state is not set. Add it under Settings so GST can be worked out.');
      if (!client?.state) holdReasons.push('This client has no state. Add it under Clients & CRM so GST can be worked out.');
      const intra = business.state && client?.state ? sameState(business.state, client.state) : null;
      const t = billTotals(amounts, toPaise(bill.extraAmount), business.defaultGstRate, intra);
      const next = {
        subtotal: fromPaise(t.subtotal),
        gstRate: business.defaultGstRate,
        taxMode: intra === null ? '' : intra ? 'intra' : 'inter',
        cgst: fromPaise(t.cgst),
        sgst: fromPaise(t.sgst),
        igst: fromPaise(t.igst),
        total: fromPaise(t.total),
        status: (holdReasons.length ? 'draft' : 'ready') as BillStatus,
        dueOn: addDays(bill.date, client?.paymentTermsDays ?? 0),
      };
      const changed =
        (Object.keys(next) as (keyof typeof next)[]).some((k) => (k === 'dueOn' ? next.dueOn.getTime() !== bill.dueOn.getTime() : next[k] !== bill[k])) ||
        holdReasons.join('|') !== bill.holdReasons.join('|');
      if (changed) {
        // The status filter means a bill sent a moment ago is left alone.
        writes.push(this.bills.updateOne({ _id: bill._id, tenantId: tid, status: { $in: UNSENT } }, { $set: { ...next, holdReasons } }));
      }
    }
    await Promise.all(writes);
  }

  /* ====================================================================== */
  /* Reading bills                                                          */
  /* ====================================================================== */

  /** What has been settled (money + TDS) on each bill, in paise, and when the last payment came. */
  async settled(tid: Oid, billIds: Oid[]): Promise<Map<string, Settled>> {
    const out = new Map<string, Settled>();
    if (!billIds.length) return out;
    const wanted = new Set(billIds.map(String));
    const pays = await this.payments
      .find({ tenantId: tid, removedAt: null, 'allocations.billId': { $in: billIds } })
      .select('date allocations')
      .lean();
    for (const p of pays) {
      for (const a of p.allocations) {
        const id = String(a.billId);
        if (!wanted.has(id)) continue;
        const s = out.get(id) ?? { paise: 0, last: null };
        s.paise += toPaise(a.amount);
        if (!s.last || p.date.getTime() > s.last.getTime()) s.last = p.date;
        out.set(id, s);
      }
    }
    return out;
  }

  async findBill(tid: Oid | null, id: string) {
    const bill = isValidObjectId(id) ? await this.bills.findOne({ _id: id, tenantId: tid }) : null;
    if (!bill) throw new NotFoundException('Bill not found');
    return bill;
  }

  /** Order references per bill line's order line. */
  private async orderRefs(tid: Oid, orderLineIds: unknown[]) {
    const ids = uniq(orderLineIds.filter(Boolean));
    const out = new Map<string, string>();
    if (!ids.length) return out;
    const orderLines = await this.core.lines.find({ tenantId: tid, _id: { $in: ids } }).select('orderId').lean();
    const orders = await this.core.orders
      .find({ tenantId: tid, _id: { $in: uniq(orderLines.map((l) => l.orderId)) } })
      .select('ref number')
      .lean();
    const byId = new Map(orders.map((o) => [String(o._id), displayRef(o)]));
    for (const l of orderLines) {
      const ref = byId.get(String(l.orderId));
      if (ref) out.set(String(l._id), ref);
    }
    return out;
  }

  /** Bills as the list shows them, with everything worked out. */
  async billViews(tid: Oid, bills: Lean<Bill>[]) {
    if (!bills.length) return [];
    const ids = bills.map((b) => b._id);
    const [lines, settled, names] = await Promise.all([
      this.billLines.find({ tenantId: tid, billId: { $in: ids } }).sort({ createdAt: 1, _id: 1 }).lean(),
      this.settled(tid, ids),
      this.core.names(tid),
    ]);
    const refs = await this.orderRefs(tid, lines.map((l) => l.orderLineId));
    const now = today();
    return bills.map((b) => {
      const mine = lines.filter((l) => String(l.billId) === String(b._id));
      return {
        id: String(b._id),
        number: b.number,
        clientId: String(b.clientId),
        client: names.client.get(String(b.clientId)) ?? '',
        parcelId: String(b.parcelId),
        date: ymd(b.date),
        dueOn: ymd(b.dueOn),
        status: b.status,
        holdReasons: b.status === 'draft' ? b.holdReasons : [],
        subtotal: b.subtotal,
        extraLabel: b.extraLabel,
        extraAmount: b.extraAmount,
        gstRate: b.gstRate,
        taxMode: b.taxMode,
        cgst: b.cgst,
        sgst: b.sgst,
        igst: b.igst,
        total: b.total,
        ...payState(b, settled.get(String(b._id)), now),
        sentAt: b.sentAt,
        cancelReason: b.cancelReason,
        cancelledAt: b.cancelledAt,
        priceMissing: mine.filter((l) => l.rate === null).length,
        pieces: mine.reduce((s, l) => s + l.qty, 0),
        orderRefs: [...new Set(mine.map((l) => refs.get(String(l.orderLineId))).filter((r): r is string => !!r))],
        lines: mine.map((l) => ({
          id: String(l._id),
          itemId: String(l.itemId),
          item: l.itemName || names.item.get(String(l.itemId)) || 'Item',
          variant: l.variant,
          hsn: l.hsn,
          qty: l.qty,
          type: l.type,
          rate: l.rate,
          amount: l.amount,
          priceMissing: l.rate === null,
          orderRef: refs.get(String(l.orderLineId)) ?? null,
        })),
      };
    });
  }

  private async business(tid: Oid): Promise<PrintBusiness & { gstRate: number }> {
    const [b, farm] = await Promise.all([this.settings.businessFor(tid), this.core.farmName(tid)]);
    return {
      name: b.legalName || farm,
      address: b.address,
      gstin: b.gstin,
      state: b.state,
      bankDetails: b.bankDetails,
      upi: b.upi,
      gstRate: b.defaultGstRate,
    };
  }

  /** One bill with its lines, shipment, payments and the prepared messages. */
  async billDetail(tid: Oid, bill: Lean<Bill>) {
    const [[view], parcel, client, pays, business, contact, farm] = await Promise.all([
      this.billViews(tid, [bill]),
      this.core.parcels.findOne({ _id: bill.parcelId, tenantId: tid }).lean(),
      this.core.clients.findOne({ _id: bill.clientId, tenantId: tid }).lean(),
      this.payments.find({ tenantId: tid, removedAt: null, 'allocations.billId': bill._id }).sort({ date: 1, createdAt: 1 }).lean(),
      this.business(tid),
      this.billingContact(tid, bill.clientId),
      this.core.farmName(tid),
    ]);
    const liveForParcel = bill.live ? true : !!(await this.bills.exists({ tenantId: tid, parcelId: bill.parcelId, live: true }));
    const greet = contact.firstName || view.client;
    const sign = `– ${farm || business.name}`;
    const open = OPEN.includes(bill.status);
    const refs = view.orderRefs;
    const what =
      refs.length === 0 ? 'your parcel was'
      : refs.length === 1 ? `your order ${refs[0]} was`
      : `your orders ${refs.slice(0, -1).join(', ')} and ${refs[refs.length - 1]} were`;
    const payLines = [
      ...(business.upi ? [`Pay by UPI: ${business.upi}`] : []),
      ...(!business.upi && business.bankDetails ? [`Bank details: ${business.bankDetails}`] : []),
    ];
    // "Delivered + bill": prepared here, a person taps Send.
    const messageText = open
      ? [
          `Hi ${greet}, ${what} delivered${parcel?.deliveredOn ? ` on ${shortDate(parcel.deliveredOn)}` : ''}.`,
          `Bill ${bill.number}: ${formatInr(bill.total)}, due by ${shortDate(bill.dueOn)}.`,
          ...payLines,
          sign,
        ].join('\n')
      : null;
    // "Payment reminder": only once the bill is due or overdue and money is still owed.
    const now = today();
    const dueIn = dayDiff(bill.dueOn, now);
    const reminderText =
      open && view.balance > 0 && dueIn <= 0
        ? [
            `Hi ${greet}, a reminder about bill ${bill.number} dated ${shortDate(bill.date)}.`,
            dueIn === 0
              ? `${formatInr(view.balance)} is due today.`
              : `${formatInr(view.balance)} was due on ${shortDate(bill.dueOn)} (${-dueIn} ${dueIn === -1 ? 'day' : 'days'} ago).`,
            ...payLines,
            sign,
          ].join('\n')
        : null;
    return {
      ...view,
      clientDetails: {
        legalName: client?.legalName ?? '',
        gstin: client?.gstin ?? '',
        state: client?.state ?? '',
        billingAddress: client?.billingAddress ?? '',
        paymentTermsDays: client?.paymentTermsDays ?? 0,
      },
      parcel: parcel
        ? { shippedOn: ymd(parcel.shippedOn), deliveredOn: ymdOrNull(parcel.deliveredOn), courier: parcel.courier, awb: parcel.awb }
        : null,
      payments: pays.map((p) => ({
        id: String(p._id),
        date: ymd(p.date),
        mode: p.mode,
        reference: p.reference,
        amount: p.allocations.filter((a) => String(a.billId) === String(bill._id)).reduce((s, a) => s + a.amount, 0),
      })),
      /** A cancelled bill whose parcel has no live bill can be replaced with "Make bill". */
      canReplace: !bill.live && !liveForParcel,
      message: messageText ? this.share(contact, messageText) : null,
      reminder: reminderText ? this.share(contact, reminderText) : null,
    };
  }

  /**
   * Who gets bills at the client: a contact marked "receives bills" with a
   * phone and WhatsApp opt-in. Without one the text is still prepared, but no
   * WhatsApp link is offered.
   */
  async billingContact(tid: Oid, clientId: Oid) {
    const contacts = await this.core.contacts.find({ tenantId: tid, clientId, receivesBills: true }).sort({ createdAt: 1 }).lean();
    const digitsOf = (phone: string) => {
      const d = phone.replace(/\D/g, '');
      return d.length === 10 ? `91${d}` : d; // a bare Indian mobile number needs the country code
    };
    const pick = contacts.find((c) => c.whatsappOptIn && digitsOf(c.phone));
    if (pick) return { name: pick.name, firstName: pick.name.split(/\s+/)[0], phone: digitsOf(pick.phone), reason: '' };
    const named = contacts[0];
    return {
      name: named?.name ?? '',
      firstName: named?.name.split(/\s+/)[0] ?? '',
      phone: '',
      reason: !contacts.length
        ? 'No contact at this client is marked to receive bills. Mark one under Clients & CRM, or copy the text.'
        : 'The billing contact has no phone number with WhatsApp opt-in. Record it under Clients & CRM, or copy the text.',
    };
  }

  private share(contact: { name: string; phone: string; reason: string }, text: string) {
    return {
      text,
      contactName: contact.name,
      phone: contact.phone,
      whatsappOptIn: !!contact.phone,
      waLink: contact.phone ? `https://wa.me/${contact.phone}?text=${encodeURIComponent(text)}` : null,
      reason: contact.reason,
    };
  }

  async billPrint(tid: Oid, bill: Lean<Bill>): Promise<string> {
    const [detail, business] = await Promise.all([this.billDetail(tid, bill), this.business(tid)]);
    const data: PrintBill = {
      number: bill.number,
      status: bill.status,
      date: bill.date,
      dueOn: bill.dueOn,
      business,
      client: { name: detail.client, ...detail.clientDetails },
      shipment: {
        shippedOn: detail.parcel ? new Date(`${detail.parcel.shippedOn}T00:00:00.000Z`) : null,
        deliveredOn: detail.parcel?.deliveredOn ? new Date(`${detail.parcel.deliveredOn}T00:00:00.000Z`) : null,
        courier: detail.parcel?.courier ?? '',
        awb: detail.parcel?.awb ?? '',
        orderRefs: detail.orderRefs,
      },
      lines: detail.lines.map((l) => ({ item: l.item, variant: l.variant, hsn: l.hsn, qty: l.qty, rate: l.rate, amount: l.amount })),
      subtotal: bill.subtotal,
      extraLabel: bill.extraLabel,
      extraAmount: bill.extraAmount,
      gstRate: bill.gstRate,
      taxMode: bill.taxMode,
      cgst: bill.cgst,
      sgst: bill.sgst,
      igst: bill.igst,
      total: bill.total,
      amountReceived: detail.amountReceived,
      balance: detail.balance,
      cancelReason: bill.cancelReason,
    };
    return billHtml(data);
  }

  /* ====================================================================== */
  /* Price list                                                             */
  /* ====================================================================== */

  /** Checks the client, the item and the variant belong together; returns the variant as the catalog spells it. */
  async priceTarget(tid: Oid, clientId: string, itemId: string, variant?: string) {
    const client = isValidObjectId(clientId) ? await this.core.clients.findOne({ _id: clientId, tenantId: tid }).lean() : null;
    if (!client) throw new NotFoundException('Client not found');
    const item = isValidObjectId(itemId) ? await this.core.items.findOne({ _id: itemId, tenantId: tid }).lean() : null;
    if (!item) throw new NotFoundException('Item not found');
    return { client, item, variant: this.checkVariant(client, item, variant) };
  }

  private checkVariant(client: Lean<Client>, item: Lean<Item>, variant?: string): string {
    if (item.clientId && String(item.clientId) !== String(client._id)) {
      throw new BadRequestException(`${item.name} is made for another client`);
    }
    const typed = (variant ?? '').trim();
    if (!typed) return '';
    const found = item.variants.find((v) => v.toLowerCase() === typed.toLowerCase());
    if (!found) {
      throw new BadRequestException(
        item.variants.length ? `${item.name} has no variant "${typed}". Use one of: ${item.variants.join(', ')}` : `${item.name} has no variants`,
      );
    }
    return found;
  }

  /** Finds or makes the price row, applies the changes and writes history. Returns whether anything changed. */
  async savePrice(
    tid: Oid,
    actor: Actor,
    target: { clientId: Oid; itemId: Oid; variant: string },
    changes: Partial<Record<PriceType, number | null>>,
    source: 'edit' | 'percent' | 'import' | 'bill',
  ) {
    const key = { tenantId: tid, clientId: target.clientId, itemId: target.itemId, variant: target.variant };
    let doc = await this.prices.findOne(key);
    let created = false;
    if (!doc) {
      try {
        doc = await this.prices.create({ ...key, small: null, bulk: null });
        created = true;
      } catch (e) {
        if (!isDup(e)) throw e;
        doc = await this.prices.findOne(key);
      }
    }
    if (!doc) throw new ConflictException('This price is being changed by someone else, try again');
    const changed = await this.applyPrice(doc, changes, actor, source);
    return { doc, changed, created };
  }

  async applyPrice(doc: PriceDocument, changes: Partial<Record<PriceType, number | null>>, actor: Actor, source: string) {
    const at = new Date();
    const hist: object[] = [];
    for (const field of PRICE_TYPES) {
      const raw = changes[field];
      if (raw === undefined) continue;
      const next = raw === null ? null : round2(raw);
      if (next === doc[field]) continue;
      hist.push({
        tenantId: doc.tenantId, priceId: doc._id, clientId: doc.clientId, itemId: doc.itemId, variant: doc.variant,
        field, old: doc[field], new: next, at, by: toOid(actor.id), byName: actor.name, source,
      });
      doc[field] = next;
    }
    if (!hist.length) return false;
    doc.updatedBy = toOid(actor.id);
    doc.updatedByName = actor.name;
    await doc.save();
    await this.history.insertMany(hist);
    return true;
  }

  async priceViews(tid: Oid, rows: Lean<Price>[]) {
    const names = await this.core.names(tid);
    return rows
      .map((p) => ({
        id: String(p._id),
        clientId: String(p.clientId),
        client: names.client.get(String(p.clientId)) ?? '',
        itemId: String(p.itemId),
        item: names.item.get(String(p.itemId)) ?? '',
        variant: p.variant,
        small: p.small,
        bulk: p.bulk,
        updatedAt: p.updatedAt,
        updatedBy: p.updatedByName,
      }))
      .sort((a, b) => a.client.localeCompare(b.client) || a.item.localeCompare(b.item) || a.variant.localeCompare(b.variant));
  }

  /** Raise or lower the ticked rows by a percent. */
  async adjustPrices(tid: Oid, actor: Actor, ids: string[], percent: number, field: 'small' | 'bulk' | 'both') {
    if (ids.some((id) => !isValidObjectId(id))) throw new NotFoundException('Price not found');
    const docs = await this.prices.find({ tenantId: tid, _id: { $in: ids } });
    if (docs.length !== new Set(ids).size) throw new NotFoundException('Price not found');
    let changed = 0;
    for (const doc of docs) {
      const changes: Partial<Record<PriceType, number | null>> = {};
      for (const f of PRICE_TYPES) {
        const now = doc[f];
        if ((field === 'both' || field === f) && now !== null) changes[f] = adjustByPercent(now, percent);
      }
      if (await this.applyPrice(doc, changes, actor, 'percent')) changed++;
    }
    await this.recalcUnsent(tid);
    return { changed };
  }

  async exportPrices(tid: Oid, clientId?: Oid): Promise<string> {
    const rows = await this.priceViews(tid, await this.prices.find({ tenantId: tid, ...(clientId ? { clientId } : {}) }).lean());
    return toCsv([['Client', 'Item', 'Variant', 'Small', 'Bulk'], ...rows.map((r) => [r.client, r.item, r.variant, r.small, r.bulk])]);
  }

  /**
   * Reads a price list back in. Columns: Client, Item, Variant, Small, Bulk
   * (any order, matched by header). Clients and items are matched by name.
   * An empty price cell leaves that price as it is. Good rows are saved even
   * when other rows have mistakes; the mistakes are listed with their row.
   */
  async importPrices(tid: Oid, actor: Actor, csv: string) {
    const rows = parseCsv(csv);
    if (rows.length < 2) throw new BadRequestException('The file has no rows. It needs a header row and at least one price.');
    if (rows.length > 5001) throw new BadRequestException('Import up to 5,000 rows at a time');
    const header = rows[0].map((h) => h.toLowerCase());
    const col = (name: string) => header.indexOf(name);
    const [cClient, cItem, cVariant, cSmall, cBulk] = ['client', 'item', 'variant', 'small', 'bulk'].map(col);
    if (cClient < 0 || cItem < 0 || (cSmall < 0 && cBulk < 0)) {
      throw new BadRequestException('The first row must name the columns: Client, Item, Variant, Small, Bulk');
    }
    const [clients, items] = await Promise.all([
      this.core.clients.find({ tenantId: tid }).lean(),
      this.core.items.find({ tenantId: tid }).lean(),
    ]);
    const clientByName = new Map(clients.map((c) => [c.name.trim().toLowerCase(), c]));
    const itemByName = new Map(items.map((i) => [i.name.trim().toLowerCase(), i]));
    const result = { created: 0, updated: 0, unchanged: 0, errors: [] as { row: number; message: string }[] };
    const price = (cell: string | undefined, what: string): number | undefined => {
      const text = (cell ?? '').replace(/[₹,\s]/g, '');
      if (!text) return undefined;
      const n = Number(text);
      if (!Number.isFinite(n) || n < 0 || n > 10_000_000) throw new Error(`${what} price "${cell}" is not a valid amount`);
      return round2(n);
    };
    for (let i = 1; i < rows.length; i++) {
      const r = rows[i];
      try {
        const clientName = unguard(r[cClient] ?? '');
        const itemName = unguard(r[cItem] ?? '');
        const client = clientByName.get(clientName.toLowerCase());
        if (!client) throw new Error(clientName ? `Client "${clientName}" is not in your client list` : 'Client is empty');
        const item = itemByName.get(itemName.toLowerCase());
        if (!item) throw new Error(itemName ? `Item "${itemName}" is not in your catalog` : 'Item is empty');
        const variant = this.checkVariant(client, item, cVariant >= 0 ? unguard(r[cVariant] ?? '') : '');
        const changes = { small: cSmall >= 0 ? price(r[cSmall], 'Small') : undefined, bulk: cBulk >= 0 ? price(r[cBulk], 'Bulk') : undefined };
        if (changes.small === undefined && changes.bulk === undefined) throw new Error('Both prices are empty');
        const saved = await this.savePrice(tid, actor, { clientId: client._id, itemId: item._id, variant }, changes, 'import');
        if (!saved.changed) result.unchanged++;
        else if (saved.created) result.created++;
        else result.updated++;
      } catch (e) {
        result.errors.push({ row: i + 1, message: (e as Error).message });
      }
    }
    await this.recalcUnsent(tid);
    return result;
  }

  /* ====================================================================== */
  /* Payments                                                               */
  /* ====================================================================== */

  /** A client's bills that still have a balance, oldest first. */
  async openBills(tid: Oid, clientId: Oid) {
    const bills = await this.bills
      .find({ tenantId: tid, clientId, status: { $in: OPEN }, building: { $ne: true } })
      .sort({ date: 1, fy: 1, seq: 1 })
      .lean();
    const settled = await this.settled(tid, bills.map((b) => b._id));
    const now = today();
    return bills
      .map((b) => ({ bill: b, ...payState(b, settled.get(String(b._id)), now) }))
      .filter((b) => b.balance > 0);
  }

  /** Works out where a payment would go, without saving anything. */
  async planPayment(tid: Oid, clientId: Oid, amount: number, tds: number, picks?: { billId: string; amount?: number }[]) {
    const available = toPaise(amount) + toPaise(tds);
    if (available <= 0) throw new BadRequestException('Enter the amount received');
    const open = await this.openBills(tid, clientId);
    let plan;
    try {
      plan = allocate(
        available,
        open.map((b) => ({ id: String(b.bill._id), balance: toPaise(b.balance) })),
        picks?.map((p): Pick => ({ billId: p.billId, amount: p.amount === undefined || p.amount === null ? undefined : toPaise(p.amount) })),
      );
    } catch (e) {
      if (e instanceof AllocationError) throw new BadRequestException(e.message);
      throw e;
    }
    const byId = new Map(open.map((b) => [String(b.bill._id), b]));
    const put = new Map(plan.allocations.map((a) => [a.billId, a.amount]));
    return {
      total: fromPaise(available),
      allocations: plan.allocations.map((a) => {
        const b = byId.get(a.billId)!;
        const after = toPaise(b.balance) - a.amount;
        return {
          billId: a.billId,
          number: b.bill.number,
          date: ymd(b.bill.date),
          billTotal: b.bill.total,
          balanceBefore: b.balance,
          amount: fromPaise(a.amount),
          balanceAfter: fromPaise(after),
          paidStatusAfter: (after === 0 ? 'paid' : 'part_paid') as PaidStatus,
        };
      }),
      unallocated: fromPaise(plan.unallocated),
      openBills: open.map((b) => ({
        id: String(b.bill._id),
        number: b.bill.number,
        date: ymd(b.bill.date),
        dueOn: ymd(b.bill.dueOn),
        total: b.bill.total,
        balance: b.balance,
        overdue: b.overdue,
        allocated: fromPaise(put.get(String(b.bill._id)) ?? 0),
      })),
    };
  }

  async recordPayment(
    tid: Oid,
    actor: Actor,
    input: { clientId: Oid; date: Date; amount: number; tds: number; mode: PaymentMode; reference: string; note: string; picks?: { billId: string; amount?: number }[] },
  ) {
    const plan = await this.planPayment(tid, input.clientId, input.amount, input.tds, input.picks);
    const payment = await this.payments.create({
      tenantId: tid,
      clientId: input.clientId,
      date: input.date,
      amount: round2(input.amount),
      mode: input.mode,
      reference: input.reference,
      tdsDeducted: round2(input.tds),
      allocations: plan.allocations.map((a) => ({ billId: toOid(a.billId), amount: a.amount })),
      note: input.note,
      createdBy: toOid(actor.id),
    });
    // Two payments saved at the same moment could both fill the same bill: check, and take this one back if so.
    const ids = plan.allocations.map((a) => toOid(a.billId));
    const [bills, settled] = await Promise.all([
      this.bills.find({ tenantId: tid, _id: { $in: ids } }).select('total status').lean(),
      this.settled(tid, ids),
    ]);
    const over = bills.some((b) => !OPEN.includes(b.status) || (settled.get(String(b._id))?.paise ?? 0) > toPaise(b.total));
    if (over) {
      await this.payments.updateOne({ _id: payment._id, tenantId: tid }, { $set: { removedAt: new Date(), removedBy: toOid(actor.id) } });
      throw new ConflictException('These bills changed while you were saving. Check the balances and record the payment again.');
    }
    return payment.toObject();
  }

  async paymentViews(tid: Oid, pays: Lean<Payment>[]) {
    if (!pays.length) return [];
    const [names, bills] = await Promise.all([
      this.core.names(tid),
      this.bills.find({ tenantId: tid, _id: { $in: uniq(pays.flatMap((p) => p.allocations.map((a) => a.billId))) } }).select('number').lean(),
    ]);
    const numberOf = new Map(bills.map((b) => [String(b._id), b.number]));
    return pays.map((p) => {
      const allocated = p.allocations.reduce((s, a) => s + toPaise(a.amount), 0);
      return {
        id: String(p._id),
        clientId: String(p.clientId),
        client: names.client.get(String(p.clientId)) ?? '',
        date: ymd(p.date),
        amount: p.amount,
        mode: p.mode,
        reference: p.reference,
        tdsDeducted: p.tdsDeducted,
        note: p.note,
        allocations: p.allocations.map((a) => ({ billId: String(a.billId), number: numberOf.get(String(a.billId)) ?? '', amount: a.amount })),
        unallocated: fromPaise(toPaise(p.amount) + toPaise(p.tdsDeducted) - allocated),
        createdAt: p.createdAt,
      };
    });
  }

  /* ====================================================================== */
  /* Statement                                                              */
  /* ====================================================================== */

  /** Bills, payments and the running balance of one client between two days (both included). */
  async statement(tid: Oid, client: Lean<Client>, fromDay?: Date, toDay?: Date) {
    const to = toDay ?? today();
    const from = fromDay ?? fyStart(fyOf(to));
    if (from.getTime() > to.getTime()) throw new BadRequestException('The start date must be on or before the end date');
    const [bills, pays, business, contact, farm] = await Promise.all([
      this.bills
        .find({ tenantId: tid, clientId: client._id, status: { $in: OPEN }, building: { $ne: true }, date: { $lte: to } })
        .sort({ date: 1, fy: 1, seq: 1 })
        .lean(),
      this.payments.find({ tenantId: tid, clientId: client._id, removedAt: null, date: { $lte: to } }).sort({ date: 1, createdAt: 1 }).lean(),
      this.business(tid),
      this.billingContact(tid, client._id),
      this.core.farmName(tid),
    ]);
    const before = (d: Date) => d.getTime() < from.getTime();
    let balance =
      bills.filter((b) => before(b.date)).reduce((s, b) => s + toPaise(b.total), 0) -
      pays.filter((p) => before(p.date)).reduce((s, p) => s + toPaise(p.amount) + toPaise(p.tdsDeducted), 0);
    const opening = balance;
    type Entry = { at: Date; order: number; kind: 'bill' | 'payment'; id: string; ref: string; detail: string; debit: number; credit: number; tds: number };
    const entries: Entry[] = [
      ...bills.filter((b) => !before(b.date)).map((b): Entry => ({
        at: b.date, order: 0, kind: 'bill', id: String(b._id), ref: b.number, detail: `due ${shortDate(b.dueOn)}`, debit: toPaise(b.total), credit: 0, tds: 0,
      })),
      ...pays.filter((p) => !before(p.date)).map((p): Entry => ({
        at: p.date, order: 1, kind: 'payment', id: String(p._id), ref: MODE_LABEL[p.mode] ?? p.mode,
        detail: [p.reference, p.tdsDeducted > 0 ? `incl. TDS ${formatInr(p.tdsDeducted)}` : ''].filter(Boolean).join(' · '),
        debit: 0, credit: toPaise(p.amount) + toPaise(p.tdsDeducted), tds: toPaise(p.tdsDeducted),
      })),
    ].sort((a, b) => a.at.getTime() - b.at.getTime() || a.order - b.order);
    const rows = entries.map((e) => {
      balance += e.debit - e.credit;
      return { ...e, balance };
    });
    const billed = rows.reduce((s, r) => s + r.debit, 0);
    const tds = rows.reduce((s, r) => s + r.tds, 0);
    const received = rows.reduce((s, r) => s + r.credit, 0) - tds;
    const closing = balance;
    const text = [
      `Hi ${contact.firstName || client.name}, here is your statement from ${shortDate(from)} to ${shortDate(to)}.`,
      `Billed: ${formatInr(fromPaise(billed))}`,
      `Received: ${formatInr(fromPaise(received))}${tds ? ` (plus TDS ${formatInr(fromPaise(tds))})` : ''}`,
      closing < 0 ? `Advance with us: ${formatInr(fromPaise(-closing))}` : `Balance due: ${formatInr(fromPaise(closing))}`,
      ...(closing > 0 && business.upi ? [`Pay by UPI: ${business.upi}`] : []),
      `– ${farm || business.name}`,
    ].join('\n');
    const print: PrintStatement = {
      business,
      client: { name: client.name, legalName: client.legalName, gstin: client.gstin, state: client.state, billingAddress: client.billingAddress },
      from,
      to,
      opening: fromPaise(opening),
      rows: rows.map((r) => ({
        date: r.at, kind: r.kind, ref: r.ref, detail: r.detail, debit: fromPaise(r.debit), credit: fromPaise(r.credit), balance: fromPaise(r.balance),
      })),
      billed: fromPaise(billed),
      received: fromPaise(received),
      tds: fromPaise(tds),
      closing: fromPaise(closing),
    };
    return {
      view: {
        clientId: String(client._id),
        client: client.name,
        from: ymd(from),
        to: ymd(to),
        opening: fromPaise(opening),
        rows: rows.map((r) => ({
          date: ymd(r.at), kind: r.kind, id: r.id, ref: r.ref, detail: r.detail,
          debit: fromPaise(r.debit), credit: fromPaise(r.credit), tds: fromPaise(r.tds), balance: fromPaise(r.balance),
        })),
        billed: fromPaise(billed),
        received: fromPaise(received),
        tds: fromPaise(tds),
        closing: fromPaise(closing),
        message: this.share(contact, text),
      },
      html: () => statementHtml(print),
    };
  }

  /* ====================================================================== */
  /* Summary                                                                */
  /* ====================================================================== */

  /** The figures on top of the Billing screen and on the Home dashboard. */
  async summary(tenantId: Oid | string) {
    const tid = toOid(tenantId);
    await this.ensureBillsForDeliveredParcels(tid);
    const now = today();
    const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    const [open, drafts, monthPays] = await Promise.all([
      this.bills.find({ tenantId: tid, status: { $in: OPEN }, building: { $ne: true } }).select('total dueOn date status').lean(),
      this.bills.find({ tenantId: tid, status: 'draft', building: { $ne: true } }).select('_id').lean(),
      this.payments.find({ tenantId: tid, removedAt: null, date: { $gte: monthStart } }).select('amount').lean(),
    ]);
    const [settled, missingBills] = await Promise.all([
      this.settled(tid, open.map((b) => b._id)),
      drafts.length ? this.billLines.distinct('billId', { tenantId: tid, billId: { $in: drafts.map((b) => b._id) }, rate: null }) : [],
    ]);
    let owed = 0;
    let overdue = 0;
    let overdueBills = 0;
    let billed = 0;
    for (const b of open) {
      const s = payState(b, settled.get(String(b._id)), now);
      owed += toPaise(s.balance);
      if (s.overdue) {
        overdue += toPaise(s.balance);
        overdueBills++;
      }
      if (b.date.getTime() >= monthStart.getTime()) billed += toPaise(b.total);
    }
    return {
      owed: fromPaise(owed),
      overdue: fromPaise(overdue),
      billedThisMonth: fromPaise(billed),
      receivedThisMonth: fromPaise(monthPays.reduce((s, p) => s + toPaise(p.amount), 0)),
      billsReadyToSend: open.filter((b) => b.status === 'ready').length,
      priceMissingBills: missingBills.length,
      overdueBills,
      draftBills: drafts.length,
    };
  }
}
