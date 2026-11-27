import {
  BadRequestException,
  Body,
  Controller,
  Get,
  NotFoundException,
  Param,
  Post,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { IsInt, Max, Min } from 'class-validator';
import { Model, isValidObjectId } from 'mongoose';
import { BillingSummaryService } from '../billing/billing.summary.js';
import { CalendarSummaryService } from '../calendar/calendar.summary.js';
import { type AuthUser, CurrentUser, Roles } from '../common/auth.guard.js';
import { AREA_LABEL, AREA_MODULE, MODULES, Role, TENANT_ROLES } from '../common/constants.js';
import { Client, Item } from '../crm/crm.schemas.js';
import { FilamentSummaryService } from '../filament/filament.summary.js';
import { NotificationsEngine } from '../notifications/notifications.engine.js';
import { hrefFor } from '../notifications/notifications.rules.js';
import { OrdersCore, dayOf, ymd } from '../orders/orders.core.js';
import { OrdersSummaryService } from '../orders/orders.summary.js';
import { PlanSummaryService } from '../plan/plan.summary.js';
import { Printer } from '../printers/printers.schemas.js';
import { Notification, Tenant, User } from '../schemas/index.js';
import { SettingsService } from '../settings/settings.js';
import { ShopService } from '../shop/shop.service.js';
import { shopSummary } from '../shop/shop.summary.js';
import { WhatsappSummaryService } from '../whatsapp/whatsapp.summary.js';

class SnoozeDto {
  @IsInt() @Min(1) @Max(168) hours: number;
}

const LEVEL_RANK: Record<string, number> = { urgent: 0, attention: 1, info: 2 };

const DRAFT_TYPES = ['whatsapp_draft', 'item_not_recognised'];

/**
 * Home tile per module: which open notifications colour its stripe. Most
 * tiles take their whole area; WhatsApp drafts and Orders share the Orders
 * area, and the calendar tile shows plates waiting to be harvested.
 */
const TILE_MATCH: Record<string, (n: { area: string; type: string }) => boolean> = {
  whatsapp: (n) => DRAFT_TYPES.includes(n.type) || n.area === 'whatsapp',
  orders: (n) => n.area === 'orders' && !DRAFT_TYPES.includes(n.type),
  online_orders: (n) => n.area === 'shop',
  plan: (n) => n.area === 'plan',
  printing: (n) => n.area === 'printing',
  calendar: (n) => n.type === 'ready_to_harvest',
  filament: (n) => n.area === 'filament',
  delivery: (n) => n.area === 'delivery',
  billing: (n) => n.area === 'billing',
  reports: (n) => n.area === 'reports',
  crm: (n) => n.area === 'crm',
};

const TILE_ORDER = [
  'whatsapp', 'orders', 'online_orders', 'plan', 'printing', 'filament',
  'delivery', 'billing', 'reports', 'crm', 'calendar',
];

const STATUS_LABEL: Record<string, string> = {
  open: 'Open',
  in_production: 'In production',
  part_sent: 'Part sent',
  sent: 'Sent',
};

/** Open orders listed on Home; the counts cover every open order. */
const ORDERS_SHOWN = 6;

const plural = (n: number, one: string, many = `${one}s`) => (n === 1 ? one : many);
const rupees = (n: number) => `₹${Math.round(n).toLocaleString('en-IN')}`;

/**
 * Home: it holds no data of its own. Every tile, figure, chart and list is
 * worked out on each read from the other areas' summary services and models,
 * and the notification list comes from the rules engine.
 */
@Roles(...TENANT_ROLES)
@Controller()
export class DashboardController {
  constructor(
    @InjectModel(Tenant.name) private readonly tenants: Model<Tenant>,
    @InjectModel(User.name) private readonly users: Model<User>,
    @InjectModel(Notification.name) private readonly notifications: Model<Notification>,
    @InjectModel(Printer.name) private readonly printerModel: Model<Printer>,
    @InjectModel(Client.name) private readonly clients: Model<Client>,
    @InjectModel(Item.name) private readonly items: Model<Item>,
    private readonly core: OrdersCore,
    private readonly settings: SettingsService,
    private readonly engine: NotificationsEngine,
    private readonly ordersSummary: OrdersSummaryService,
    private readonly billingSummary: BillingSummaryService,
    private readonly planSummary: PlanSummaryService,
    private readonly filamentSummary: FilamentSummaryService,
    private readonly calendarSummary: CalendarSummaryService,
    private readonly whatsappSummary: WhatsappSummaryService,
    private readonly shop: ShopService,
  ) {}

  /** Open notifications this user should see, most urgent first. */
  private async openNotifications(me: AuthUser, modules: string[]) {
    const areas = Object.keys(AREA_MODULE).filter((a) => modules.includes(AREA_MODULE[a]));
    const now = new Date();
    const rows = await this.notifications
      .find({
        tenantId: me.tenantId,
        area: { $in: areas },
        resolvedAt: null,
        dismissedBy: null,
        $or: [{ snoozedUntil: null }, { snoozedUntil: { $lte: now } }],
        // each role sees only the areas it works in; the owner sees everything
        ...(me.role === Role.TenantAdmin
          ? {}
          : { $and: [{ $or: [{ audienceRoles: { $size: 0 } }, { audienceRoles: me.role }, { audienceUserIds: me.id }] }] }),
      })
      .sort({ createdAt: -1 })
      .limit(500)
      .lean();
    return rows
      .map((n) => ({
        id: String(n._id),
        area: n.area,
        areaLabel: AREA_LABEL[n.area] ?? n.area,
        type: n.type,
        level: n.level,
        title: n.title,
        detail: n.detail ?? '',
        recordType: n.recordType ?? '',
        recordId: n.recordId ?? '',
        /** The screen a tap opens, with the record id as a query string. */
        href: hrefFor(n.type, n.recordId),
        createdAt: n.createdAt,
      }))
      .sort((a, b) => LEVEL_RANK[a.level] - LEVEL_RANK[b.level]);
  }

  @Get('dashboard')
  async dashboard(@CurrentUser() me: AuthUser) {
    const tenantId = me.tenantId!;
    const tenant = await this.tenants.findById(tenantId).lean();
    if (!tenant) throw new NotFoundException();
    const modules = tenant.modules;
    const has = (key: string) => modules.includes(key);
    const now = new Date();

    // The farm's default location exists before the areas below read locations side by side.
    await this.settings.locationsFor(tenantId);

    // One round of reads, all in parallel. An area that is switched off is not read at all.
    const [, teamSize, printerDocs, clientCount, itemCount, orderCount, orders, billing, plan, filament, shop, calendar, whatsapp] = await Promise.all([
      this.engine.runIfStale(tenantId, now),
      this.users.countDocuments({ tenantId, active: true }),
      this.printerModel.find({ tenantId, active: true }).sort({ name: 1 }).lean(),
      this.clients.countDocuments({ tenantId, active: true }),
      this.items.countDocuments({ tenantId, active: true }),
      this.core.orders.countDocuments({ tenantId }),
      has('orders') || has('delivery') ? this.ordersSummary.forTenant(tenantId, Number.MAX_SAFE_INTEGER) : null,
      has('billing') ? this.billingSummary.forTenant(tenantId) : null,
      has('plan') || has('printing') || has('reports') ? this.planSummary.forTenant(tenantId, now) : null,
      has('filament') ? this.filamentSummary.filamentSummary(tenantId, now) : null,
      has('online_orders') ? shopSummary(this.shop, tenantId, now) : null,
      has('calendar') ? this.calendarSummary.calendarSummary(tenantId, now) : null,
      has('whatsapp') ? this.whatsappSummary.forTenant(tenantId) : null,
    ]);
    // after the engine, so the list is what the rules say right now
    const notifications = await this.openNotifications(me, modules);

    const printers = (has('printing') ? printerDocs : []).map((p) => ({
      id: String(p._id),
      name: p.name,
      model: [p.brand, p.model].filter(Boolean).join(' '),
      location: p.location,
      state: p.status?.state ?? 'idle',
      percent: p.status?.percent ?? 0,
      job: p.status?.jobName || (p.status?.state === 'idle' ? 'Nothing running' : ''),
      minutesLeft: p.status?.minutesLeft ?? 0,
    }));
    const printingNow = printers.filter((p) => p.state === 'printing').length;

    const tileData: Record<string, { value: string | number; label: string }> = {
      whatsapp: { value: whatsapp?.pendingDrafts ?? 0, label: `${plural(whatsapp?.pendingDrafts ?? 0, 'draft')} to review` },
      orders: { value: orders?.openOrders ?? 0, label: `open ${plural(orders?.openOrders ?? 0, 'order')}` },
      online_orders: { value: shop?.toPack ?? 0, label: `${plural(shop?.toPack ?? 0, 'order')} to pack` },
      plan: { value: `${plan?.capacityUsedPct ?? 0}%`, label: plan?.planPublished ? 'of capacity used' : 'no plan published this week' },
      printing: { value: `${printingNow}/${printers.length}`, label: `${plural(printers.length, 'printer')} printing` },
      filament: { value: filament?.linesToBuy ?? 0, label: `${plural(filament?.linesToBuy ?? 0, 'line')} to buy` },
      delivery: {
        value: orders?.piecesReady ?? 0,
        label: `${plural(orders?.piecesReady ?? 0, 'piece')} ready · ${orders?.parcelsInTransit ?? 0} ${plural(orders?.parcelsInTransit ?? 0, 'parcel')} in transit`,
      },
      billing: { value: rupees(billing?.owed ?? 0), label: 'owed to you' },
      reports: { value: plan?.printedToday ?? 0, label: `${plural(plan?.printedToday ?? 0, 'piece')} printed today` },
      crm: { value: clientCount, label: `active ${plural(clientCount, 'client')}` },
      calendar: { value: calendar?.finishingToday ?? 0, label: `${plural(calendar?.finishingToday ?? 0, 'plate')} finishing today` },
    };

    const tileLevel = (key: string) => notifications.find(TILE_MATCH[key])?.level ?? null; // already sorted by urgency
    const tiles = TILE_ORDER.filter(has).map((key) => ({
      key,
      name: MODULES.find((m) => m.key === key)!.name,
      value: tileData[key].value,
      label: tileData[key].label,
      level: tileLevel(key),
    }));

    const count = (level: string) => notifications.filter((n) => n.level === level).length;
    // Spec: an order past its due date and not delivered is overdue, also once every piece has been sent.
    const todayYmd = ymd(dayOf(now));
    const allOrders = (has('orders') ? (orders?.orders ?? []) : []).map((o) => ({ ...o, risk: o.dueAt < todayYmd ? ('urgent' as const) : o.risk }));

    return {
      generatedAt: now,
      /** True once the farm has any printers, orders or clients. */
      hasData: printerDocs.length > 0 || orderCount > 0 || clientCount > 0,
      /** The setup checklist, from real records. */
      setup: {
        printers: printerDocs.length > 0,
        clients: clientCount > 0,
        items: itemCount > 0,
        team: teamSize > 1,
        firstOrder: orderCount > 0,
      },
      counts: { urgent: count('urgent'), attention: count('attention'), info: count('info') },
      tiles,
      notifications,
      teamSize,
      production: has('printing') || has('plan') ? (plan?.production ?? []) : [],
      printedToday: plan?.printedToday ?? 0,
      planPublished: plan?.planPublished ?? false,
      printers,
      orders: allOrders.slice(0, ORDERS_SHOWN).map((o) => ({
        id: o.id,
        ref: o.ref,
        client: o.client,
        type: o.type === 'bulk' ? 'Bulk' : 'Small',
        dueAt: o.dueAt,
        status: STATUS_LABEL[o.status] ?? o.status,
        risk: o.risk,
        ordered: o.ordered,
        printed: o.printed,
        sent: o.sent,
        delivered: o.delivered,
        billed: o.billed,
        paid: o.paid,
      })),
      /** Across every open order, not only the ones listed. null when Orders is switched off. */
      orderTotals: has('orders') && orders
        ? { open: orders.openOrders, atRisk: allOrders.filter((o) => o.risk).length, pieces: allOrders.reduce((s, o) => s + o.ordered, 0) }
        : null,
      money: billing
        ? { owed: billing.owed, overdue: billing.overdue, billedThisMonth: billing.billedThisMonth, receivedThisMonth: billing.receivedThisMonth }
        : null,
    };
  }

  private async ownNotification(me: AuthUser, id: string) {
    const n = isValidObjectId(id)
      ? await this.notifications.findOne({ _id: id, tenantId: me.tenantId, resolvedAt: null })
      : null;
    if (!n) throw new NotFoundException('Notification not found');
    return n;
  }

  @Post('notifications/:id/snooze')
  async snooze(@CurrentUser() me: AuthUser, @Param('id') id: string, @Body() dto: SnoozeDto) {
    const n = await this.ownNotification(me, id);
    n.snoozedUntil = new Date(Date.now() + dto.hours * 36e5);
    await n.save();
    return { ok: true };
  }

  /** Spec rule: only Info notifications can be dismissed; the rest clear when fixed. */
  @Post('notifications/:id/dismiss')
  async dismiss(@CurrentUser() me: AuthUser, @Param('id') id: string) {
    const n = await this.ownNotification(me, id);
    if (n.level !== 'info') {
      throw new BadRequestException('Only info notifications can be dismissed');
    }
    n.set('dismissedBy', me.id);
    await n.save();
    return { ok: true };
  }
}
