import { payState } from '../billing/billing.service.js';
import { Role } from '../common/constants.js';
import { FARM_TZ, dayDiff, dayOf, shortDate, ymd } from '../orders/orders.core.js';
import { locationOfPrinter } from '../plan/plan.service.js';
import { CHANNEL_LABEL } from '../shop/shop.schemas.js';
import { farmDay } from '../shop/shop.service.js';
import type { RuleContext } from './notifications.data.js';

export type Level = 'urgent' | 'attention' | 'info';

/** One open condition: the record it is about and the two lines shown in the panel. */
export interface Condition {
  recordType: string;
  recordId: string;
  title: string;
  detail: string;
  /** People who see this record's notification besides the rule's roles, e.g. the person a task is assigned to. */
  audienceUserIds?: string[];
}

/**
 * One row of the spec's notification catalogue. Adding a notification type
 * means adding one of these: its condition, level, area, target page and the
 * roles that see it.
 */
export interface Rule {
  type: string;
  /** Notification area: orders, crm, shop, plan, printing, filament, delivery, billing, reports, whatsapp. */
  area: string;
  level: Level;
  /** Roles that work in the area (spec "Who can do what": the roles that edit it). The owner sees everything. */
  audienceRoles: Role[];
  /** Module keys that must all be switched on for the farm; otherwise the rule produces nothing. */
  modules: string[];
  /** Where a tap goes: the screen, with the record id as a query string. */
  href(recordId: string): string;
  /** Every record for which the condition is true right now. */
  find(ctx: RuleContext): Promise<Condition[]>;
}

/* ---------- who sees what (spec "Who can do what", Edit columns) ---------- */
const OWNER = Role.TenantAdmin;
const SELL = [OWNER, Role.Manager];
const SHOP = [OWNER, Role.Manager, Role.Packer];
const PLAN = [OWNER, Role.Manager];
const PRINT = [OWNER, Role.Manager, Role.Operator];
const FILAMENT = [OWNER, Role.Manager, Role.Operator];
const DELIVERY = [OWNER, Role.Manager, Role.Packer];
const BILLING = [OWNER, Role.Accountant];

/** "Plan not published" starts at Monday 12:00, farm time (spec default; not yet a setting). */
export const PLAN_PUBLISH_MINUTES = 12 * 60;

const q = (path: string, params: Record<string, string>) => `${path}?${new URLSearchParams(params).toString()}`;
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const rupees = (n: number) => `₹${Math.round(n).toLocaleString('en-IN')}`;
const kg = (n: number) => `${Math.round(n * 100) / 100} kg`;
const same = (a: string | undefined | null, b: string | undefined | null) => (a ?? '').trim().toLowerCase() === (b ?? '').trim().toLowerCase();

/** Minutes since midnight in the farm's time zone. */
export function farmMinutes(at: Date): number {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: FARM_TZ, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(at);
  const n = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  return n('hour') * 60 + n('minute');
}
const hhmmMinutes = (s: string) => {
  const [h, m] = s.split(':').map(Number);
  return (h || 0) * 60 + (m || 0);
};
function duration(minutes: number) {
  if (minutes < 60) return `${minutes} min`;
  const h = Math.floor(minutes / 60);
  return h < 24 ? `${h} h ${minutes % 60} min` : plural(Math.floor(h / 24), 'day');
}

export const RULES: Rule[] = [
  /* ====================== Orders ====================== */
  {
    type: 'whatsapp_draft',
    area: 'orders',
    level: 'info',
    audienceRoles: SELL,
    modules: ['orders', 'whatsapp'],
    href: (id) => q('/app/whatsapp', { draft: id }),
    async find(ctx) {
      const [drafts, names] = await Promise.all([
        ctx.src.whatsapp.drafts.find({ tenantId: ctx.tenantId, status: 'pending' }).select('clientId clientNameRaw lines').lean(),
        ctx.names(),
      ]);
      return drafts.map((d) => ({
        recordType: 'draft',
        recordId: String(d._id),
        title: 'WhatsApp draft waiting',
        detail: `${(d.clientId && names.client.get(String(d.clientId))) || d.clientNameRaw || 'Client not known'} · ${plural(d.lines.length, 'line')} read from the message`,
      }));
    },
  },
  {
    type: 'item_not_recognised',
    area: 'orders',
    level: 'attention',
    audienceRoles: SELL,
    modules: ['orders', 'whatsapp'],
    href: (id) => q('/app/whatsapp', { draft: id }),
    async find(ctx) {
      const [drafts, names] = await Promise.all([
        ctx.src.whatsapp.drafts
          .find({ tenantId: ctx.tenantId, status: 'pending', lines: { $elemMatch: { action: 'include', itemId: null } } })
          .select('clientId clientNameRaw lines')
          .lean(),
        ctx.names(),
      ]);
      return drafts.map((d) => {
        const unknown = d.lines.filter((l) => l.action === 'include' && !l.itemId);
        const who = (d.clientId && names.client.get(String(d.clientId))) || d.clientNameRaw || 'a client';
        return {
          recordType: 'draft',
          recordId: String(d._id),
          title: `${plural(unknown.length, 'item')} not recognised in the draft from ${who}`,
          detail: unknown.map((l) => l.name || l.raw).filter(Boolean).slice(0, 3).join(', '),
        };
      });
    },
  },
  {
    type: 'due_soon',
    area: 'orders',
    level: 'attention',
    audienceRoles: SELL,
    modules: ['orders'],
    href: (id) => q('/app/orders', { order: id }),
    async find(ctx) {
      const out: Condition[] = [];
      for (const o of await ctx.orders()) {
        const days = dayDiff(o.dueDate, ctx.today);
        if (days < 0 || days > ctx.settings.dueSoonDays || o.m.printed >= o.m.ordered) continue;
        out.push({
          recordType: 'order',
          recordId: o.id,
          title: `${o.client} ${o.ref} is due ${days === 0 ? 'today' : days === 1 ? 'tomorrow' : `in ${days} days`}`,
          detail: `${o.m.printed} of ${plural(o.m.ordered, 'piece')} printed`,
        });
      }
      return out;
    },
  },
  {
    type: 'overdue',
    area: 'orders',
    level: 'urgent',
    audienceRoles: SELL,
    modules: ['orders'],
    href: (id) => q('/app/orders', { order: id }),
    async find(ctx) {
      const out: Condition[] = [];
      // spec: "past due date and not delivered"; a fully delivered order is closed and not in this list
      for (const o of await ctx.orders()) {
        const late = -dayDiff(o.dueDate, ctx.today);
        if (late <= 0) continue;
        out.push({
          recordType: 'order',
          recordId: o.id,
          title: `${o.client} ${o.ref} is ${plural(late, 'day')} overdue`,
          detail: `Due ${shortDate(o.dueDate)} · ${o.m.delivered} of ${plural(o.m.ordered, 'piece')} delivered`,
        });
      }
      return out;
    },
  },

  /* ====================== WhatsApp ====================== */
  {
    type: 'whatsapp_unmatched',
    area: 'whatsapp',
    level: 'attention',
    audienceRoles: SELL,
    modules: ['whatsapp'],
    href: (id) => q('/app/whatsapp', { tab: 'unmatched', message: id }),
    async find(ctx) {
      // the same messages the Unmatched inbox lists as open
      const [messages, names] = await Promise.all([
        ctx.src.whatsapp.messages
          .find({ tenantId: ctx.tenantId, inboxState: { $in: ['open', 'working'] } })
          .select('clientId fromPhone body inboxDetail')
          .sort({ receivedAt: -1 })
          .lean(),
        ctx.names(),
      ]);
      return messages.map((m) => {
        const who = (m.clientId && names.client.get(String(m.clientId))) || (m.fromPhone ? `+${m.fromPhone}` : 'Sender not known');
        const text = m.inboxDetail || m.body.replace(/s+/g, ' ').trim();
        return {
          recordType: 'whatsappMessage',
          recordId: String(m._id),
          title: 'WhatsApp message needs attention',
          detail: `${who} · ${text.length > 120 ? `${text.slice(0, 117)}...` : text}`,
        };
      });
    },
  },
  {
    type: 'whatsapp_connection_error',
    area: 'whatsapp',
    level: 'urgent',
    audienceRoles: [OWNER],
    modules: ['whatsapp'],
    href: (id) => q('/app/whatsapp', { tab: 'connection', number: id }),
    async find(ctx) {
      // the farm's own number only: the shared LayerOne number belongs to no farm
      const broken = await ctx.src.whatsapp.connections
        .find({ tenantId: ctx.tenantId, kind: 'tenant', status: 'error' })
        .select('displayPhone lastError')
        .lean();
      return broken.map((c) => ({
        recordType: 'whatsappConnection',
        recordId: String(c._id),
        title: 'WhatsApp connection error',
        detail: [c.displayPhone, c.lastError || 'Check the connection'].filter(Boolean).join(' · '),
      }));
    },
  },

  /* ====================== CRM ====================== */
  {
    type: 'follow_up_due',
    area: 'crm',
    level: 'info',
    // the roles that edit CRM; the assigned person (not their whole role) is added per task below
    audienceRoles: SELL,
    modules: ['crm'],
    // one per task, "clientId|followUpId": the tap opens the client page
    href: (id) => `/app/crm/${encodeURIComponent(id.split('|')[0])}`,
    async find(ctx) {
      // due today or earlier, on the farm's calendar, and not done
      const tasks = await ctx.src.followUps
        .find({ tenantId: ctx.tenantId, doneAt: null, dueDate: { $lte: ctx.today } })
        .select('clientId title ownerId dueDate')
        .sort({ dueDate: 1 })
        .lean();
      if (!tasks.length) return [];
      const [people, names] = await Promise.all([
        ctx.src.core.users.find({ tenantId: ctx.tenantId, _id: { $in: tasks.map((f) => f.ownerId) } }).select('name role active').lean(),
        ctx.names(),
      ]);
      const person = new Map(people.map((u) => [String(u._id), u]));
      return tasks.map((f) => {
        const owner = person.get(String(f.ownerId));
        const late = dayDiff(ctx.today, f.dueDate);
        return {
          recordType: 'followup',
          recordId: `${String(f.clientId)}|${String(f._id)}`,
          title: `Follow up with ${names.client.get(String(f.clientId)) ?? 'a client'}: ${f.title}`,
          detail: `${late > 0 ? `${plural(late, 'day')} overdue` : 'Due today'} · ${owner ? `assigned to ${owner.name}` : 'assigned to a former team member'}`,
          audienceUserIds: owner?.active ? [String(f.ownerId)] : [],
        };
      });
    },
  },
  {
    type: 'billing_details_missing',
    area: 'crm',
    level: 'attention',
    audienceRoles: [OWNER, Role.Manager, Role.Accountant],
    modules: ['crm'],
    href: (id) => `/app/crm/${encodeURIComponent(id)}`,
    async find(ctx) {
      const { core } = ctx.src;
      const delivered = await core.parcels.distinct('clientId', { tenantId: ctx.tenantId, deliveryStatus: 'delivered' });
      if (!delivered.length) return [];
      const clients = await core.clients
        .find({ tenantId: ctx.tenantId, _id: { $in: delivered }, active: true, $or: [{ gstin: '' }, { state: '' }] })
        .select('name gstin state')
        .lean();
      return clients.map((c) => ({
        recordType: 'client',
        recordId: String(c._id),
        title: `${c.name} has no ${!c.gstin && !c.state ? 'GSTIN or state' : !c.gstin ? 'GSTIN' : 'state'} on file`,
        detail: 'A parcel has been delivered. Add the GST details so the bill is right.',
      }));
    },
  },

  /* ====================== Online orders ====================== */
  {
    type: 'dispatch_today',
    area: 'shop',
    level: 'attention',
    audienceRoles: SHOP,
    modules: ['online_orders'],
    href: (id) => q('/app/online-orders', { order: id }),
    async find(ctx) {
      const { shop } = ctx.src;
      const today = farmDay(ctx.now);
      const [orders, channels] = await Promise.all([
        shop.orders.find({ tenantId: ctx.tenantId, status: 'to_pack' }).select('channelId externalId dispatchBy lines').sort({ dispatchBy: 1 }).lean(),
        shop.channels.find({ tenantId: ctx.tenantId }).select('kind accountName').lean(),
      ]);
      const label = new Map(channels.map((c) => [String(c._id), CHANNEL_LABEL[c.kind] ?? c.kind]));
      return orders
        .filter((o) => farmDay(o.dispatchBy) <= today)
        .map((o) => {
          const late = farmDay(o.dispatchBy) < today;
          return {
            recordType: 'shopOrder',
            recordId: String(o._id),
            title: `${label.get(String(o.channelId)) ?? 'Online'} order ${o.externalId} ${late ? 'is past its dispatch date' : 'must dispatch today'}`,
            detail: `Not packed yet · ${plural(o.lines.reduce((s, l) => s + l.qty, 0), 'unit')}`,
          };
        });
    },
  },
  {
    type: 'low_shelf_stock',
    area: 'shop',
    level: 'attention',
    audienceRoles: SHOP,
    modules: ['online_orders'],
    href: (id) => q('/app/online-orders', { tab: 'shelf', item: id.split('|')[0] }),
    async find(ctx) {
      const out: Condition[] = [];
      for (const row of await ctx.shelfBoard()) {
        if (row.archived) continue;
        for (const l of row.locations) {
          // "no restock is planned": an open restock request clears it
          if (!l.low || l.restock) continue;
          out.push({
            recordType: 'shelf',
            recordId: `${row.itemId}|${row.variant}|${l.locationId}`,
            title: `${row.label} is below its shelf minimum`,
            detail: `${l.onShelf} on the shelf at ${l.locationName} · minimum ${l.minStock} · no restock planned`,
          });
        }
      }
      return out;
    },
  },

  /* ====================== Weekly plan ====================== */
  {
    type: 'order_not_on_plan',
    area: 'plan',
    level: 'urgent',
    audienceRoles: PLAN,
    modules: ['plan', 'orders'],
    href: (id) => q('/app/plan', { order: id }),
    async find(ctx) {
      const [demand, plans] = await Promise.all([ctx.demand(), ctx.plans()]);
      const onPlan = new Set(plans.rows.flatMap((r) => r.allocations.map((a) => String(a.orderId ?? ''))));
      const byOrder = new Map<string, { ref: string; client: string; pieces: number; due: Date | null }>();
      for (const d of demand) {
        if (!d.orderId || onPlan.has(d.orderId)) continue;
        const o = byOrder.get(d.orderId) ?? { ref: d.orderRef ?? '', client: d.client ?? '', pieces: 0, due: d.dueDate ?? null };
        o.pieces += d.pieces;
        byOrder.set(d.orderId, o);
      }
      return [...byOrder].map(([id, o]) => ({
        recordType: 'order',
        recordId: id,
        title: `${o.client} ${o.ref} is not on the plan`,
        detail: `${plural(o.pieces, 'piece')} left to print${o.due ? ` · due ${shortDate(o.due)}` : ''}`,
      }));
    },
  },
  {
    type: 'plan_not_published',
    area: 'plan',
    level: 'attention',
    audienceRoles: PLAN,
    modules: ['plan'],
    href: (id) => q('/app/plan', { week: id }),
    async find(ctx) {
      const plans = await ctx.plans();
      const week = ymd(plans.week);
      if (plans.draft) {
        return [{
          recordType: 'plan',
          recordId: week,
          title: plans.published ? 'A re-plan is waiting as a draft' : "This week's plan is still a draft",
          detail: 'Publish it so every printer gets its work',
        }];
      }
      if (plans.published) return [];
      const afterNoon = ctx.today.getTime() > plans.week.getTime() || farmMinutes(ctx.now) >= PLAN_PUBLISH_MINUTES;
      if (!afterNoon) return [];
      // nothing to plan is not a missing plan: it needs pieces left to print and a printer to print them
      const [demand, printers] = await Promise.all([ctx.demand(), ctx.activePrinters()]);
      if (!demand.length || !printers.length) return [];
      return [{
        recordType: 'plan',
        recordId: week,
        title: "This week's plan is not published",
        detail: `${plural(new Set(demand.map((d) => d.orderId)).size, 'open order')} waiting to be planned`,
      }];
    },
  },
  {
    type: 'order_at_risk',
    area: 'plan',
    level: 'urgent',
    audienceRoles: PLAN,
    modules: ['plan', 'orders'],
    href: (id) => q('/app/orders', { order: id }),
    async find(ctx) {
      const plans = await ctx.plans();
      const risks = (plans.published?.atRisk ?? []) as { orderId?: string; orderRef?: string; client?: string; text?: string; reason?: string }[];
      if (!risks.length) return [];
      // the plan's list is as old as the plan: an order that has since been closed or cancelled is not at risk
      const live = new Set((await ctx.orders()).map((o) => o.id));
      return risks
        .filter((r) => r.orderId && live.has(String(r.orderId)))
        .map((r) => ({
          recordType: 'order',
          recordId: String(r.orderId),
          title: `${r.client ?? ''} ${r.orderRef ?? ''}: ${r.text || "won't make its due date"}`.trim(),
          detail: r.reason ?? '',
        }));
    },
  },
  {
    type: 'doesnt_fit',
    area: 'plan',
    level: 'attention',
    audienceRoles: PLAN,
    modules: ['plan'],
    href: (id) => q('/app/plan', { week: id, view: 'not-fit' }),
    async find(ctx) {
      const plans = await ctx.plans();
      const left = (plans.published?.notFit ?? []) as { itemName?: string; qty?: number; reason?: string }[];
      if (!left.length) return [];
      return [{
        recordType: 'plan',
        recordId: ymd(plans.week),
        title: `${plural(left.length, 'item')} did not fit this week's plan`,
        detail: left.slice(0, 2).map((n) => `${n.itemName ?? 'Item'} ×${n.qty ?? 0}: ${n.reason ?? ''}`).join(' · '),
      }];
    },
  },

  /* ====================== Printing ====================== */
  {
    type: 'ready_to_harvest',
    area: 'printing',
    level: 'attention',
    audienceRoles: PRINT,
    modules: ['printing'],
    href: (id) => q('/app/printing', { printer: id }),
    async find(ctx) {
      const [printers, jobs] = await Promise.all([ctx.activePrinters(), ctx.waitingJobs()]);
      // the newest finished job of a printer is the plate on it now; without a job row the status time is used
      const endedAt = new Map<string, Date>();
      for (const j of jobs) if (j.endedAt) endedAt.set(String(j.printerId), j.endedAt);
      const minute = farmMinutes(ctx.now);
      const out: Condition[] = [];
      for (const p of printers) {
        if (p.status?.state !== 'harvest') continue;
        const since = endedAt.get(String(p._id)) ?? (p.status.updatedAt ? new Date(p.status.updatedAt) : null);
        if (!since) continue;
        const waited = Math.floor((ctx.now.getTime() - since.getTime()) / 60_000);
        if (waited < ctx.settings.harvestWaitMinutes) continue;
        // only inside the working hours of the printer's location
        const loc = locationOfPrinter(p, ctx.locations);
        if (loc && (minute < hhmmMinutes(loc.opensAt) || minute >= hhmmMinutes(loc.closesAt))) continue;
        out.push({
          recordType: 'printer',
          recordId: String(p._id),
          title: `${p.name} has been ready to harvest for ${duration(waited)}`,
          detail: [p.status.jobName, p.location].filter(Boolean).join(' · '),
        });
      }
      return out;
    },
  },
  {
    type: 'harvest_not_confirmed',
    area: 'printing',
    level: 'attention',
    audienceRoles: PRINT,
    modules: ['printing'],
    href: (id) => q('/app/printing', { tab: 'harvest', job: id }),
    async find(ctx) {
      const [printers, jobs] = await Promise.all([ctx.activePrinters(), ctx.waitingJobs()]);
      const byId = new Map(printers.map((p) => [String(p._id), p]));
      const newest = new Map<string, string>();
      for (const j of jobs) newest.set(String(j.printerId), String(j._id));
      return jobs
        // the plate still on the printer is "Ready to harvest"; the ones behind it were cleared without a count
        .filter((j) => !(byId.get(String(j.printerId))?.status?.state === 'harvest' && newest.get(String(j.printerId)) === String(j._id)))
        .map((j) => ({
          recordType: 'printJob',
          recordId: String(j._id),
          title: `Harvest not confirmed on ${byId.get(String(j.printerId))?.name ?? 'a printer'}`,
          detail: [j.jobName || 'Unnamed job', j.endedAt ? `finished ${shortDate(dayOf(j.endedAt))}` : '', j.countedPieces ? `${plural(j.countedPieces, 'piece')} counted` : '']
            .filter(Boolean)
            .join(' · '),
        }));
    },
  },
  {
    type: 'print_failed',
    area: 'printing',
    level: 'urgent',
    audienceRoles: PRINT,
    modules: ['printing'],
    href: (id) => q('/app/printing', { printer: id }),
    async find(ctx) {
      return (await ctx.activePrinters())
        .filter((p) => p.status?.state === 'failed')
        .map((p) => ({
          recordType: 'printer',
          recordId: String(p._id),
          title: p.status.percent ? `${p.name} stopped at ${p.status.percent}%` : `${p.name} failed`,
          detail: [p.status.jobName, p.location].filter(Boolean).join(' · '),
        }));
    },
  },
  {
    type: 'printer_offline',
    area: 'printing',
    level: 'attention',
    audienceRoles: PRINT,
    modules: ['printing'],
    href: (id) => q('/app/printing', { printer: id }),
    async find(ctx) {
      return (await ctx.activePrinters())
        .filter((p) => p.status?.state === 'offline')
        .map((p) => ({
          recordType: 'printer',
          recordId: String(p._id),
          title: `${p.name} is offline`,
          detail: [[p.brand, p.model].filter(Boolean).join(' '), p.location].filter(Boolean).join(' · '),
        }));
    },
  },
  {
    type: 'unknown_file_name',
    area: 'printing',
    level: 'attention',
    audienceRoles: PRINT,
    modules: ['printing'],
    href: (id) => q('/app/printing', { tab: 'files', name: id }),
    async find(ctx) {
      const names = (await ctx.src.printing.jobs.distinct('jobName', { tenantId: ctx.tenantId, itemId: null, jobName: { $ne: '' } })) as string[];
      const seen = new Map<string, string>();
      for (const n of names) {
        const key = String(n).trim().toLowerCase();
        if (key && !seen.has(key)) seen.set(key, String(n).trim());
      }
      return [...seen].map(([key, name]) => ({
        recordType: 'fileName',
        recordId: key,
        title: `New file name: ${name}`,
        detail: 'Link it to a catalog item so its pieces are counted',
      }));
    },
  },
  {
    type: 'weekly_review_pending',
    area: 'printing',
    level: 'info',
    audienceRoles: PRINT,
    modules: ['printing'],
    href: (id) => q('/app/printing', { tab: 'review', week: id }),
    async find(ctx) {
      const { printing, plan } = ctx.src;
      const week = plan.currentWeek(ctx.now);
      const lastWeek = new Date(week.getTime() - 7 * 86_400_000);
      const [done, jobs] = await Promise.all([
        printing.reviews.exists({ tenantId: ctx.tenantId, weekStart: week }),
        // a review is due only when last week printed something
        printing.jobs.countDocuments({ tenantId: ctx.tenantId, startedAt: { $gte: lastWeek, $lt: week }, result: { $ne: 'printing' } }),
      ]);
      if (done || !jobs) return [];
      return [{
        recordType: 'review',
        recordId: ymd(week),
        title: 'Weekly review is pending',
        detail: `Check last week's counts: ${plural(jobs, 'job')} to look over`,
      }];
    },
  },

  /* ====================== Filament ====================== */
  {
    type: 'buy_now',
    area: 'filament',
    level: 'urgent',
    audienceRoles: FILAMENT,
    modules: ['filament'],
    href: (id) => q('/app/filament', { tab: 'buy', line: id }),
    async find(ctx) {
      return (await ctx.filamentBoard())
        .filter((r) => r.active && r.buy)
        .map((r) => ({
          recordType: 'filamentLine',
          recordId: r.id,
          title: `${r.name} is below its buy point`,
          detail: [`${kg(r.kgOnHand)} left at ${r.locationName}`, r.daysLeft !== null ? `about ${plural(Math.round(r.daysLeft), 'day')}` : '', `buy ${kg(r.buyKg)}`]
            .filter(Boolean)
            .join(' · '),
        }));
    },
  },
  {
    type: 'plan_short',
    area: 'filament',
    level: 'attention',
    audienceRoles: FILAMENT,
    modules: ['filament', 'plan'],
    href: (id) => q('/app/filament', { tab: 'next-week', line: id }),
    async find(ctx) {
      const [need, board, names] = await Promise.all([ctx.filamentNeed(), ctx.filamentBoard(), ctx.names()]);
      const out: Condition[] = [];
      for (const n of need) {
        const line = board.find((r) => r.locationId === n.locationId && same(r.material, n.material) && same(r.brand, n.brand) && same(r.colour, n.colour));
        const onHand = line?.kgOnHand ?? 0;
        if (n.kg <= onHand) continue;
        const name = line?.name ?? [n.brand, n.material, n.colour].filter(Boolean).join(' ');
        const where = line?.locationName || names.location.get(n.locationId) || 'the location';
        out.push({
          recordType: 'filamentLine',
          recordId: line?.id ?? ['none', n.locationId, n.material, n.brand, n.colour].join('|').toLowerCase(),
          title: `The plan needs ${kg(n.kg)} of ${name} at ${where}`,
          detail: line ? `${kg(onHand)} on hand · short by ${kg(n.kg - onHand)}` : 'This filament line does not exist in Filament yet',
        });
      }
      return out;
    },
  },
  {
    type: 'count_overdue',
    area: 'filament',
    level: 'attention',
    audienceRoles: FILAMENT,
    modules: ['filament'],
    href: (id) => q('/app/filament', { tab: 'stock', line: id }),
    async find(ctx) {
      return (await ctx.filamentBoard())
        .filter((r) => r.active && r.countOverdue)
        .map((r) => ({
          recordType: 'filamentLine',
          recordId: r.id,
          title: `${r.name} has not been counted in ${plural(ctx.settings.filamentCountDays, 'day')}`,
          detail: `${r.locationName} · ${r.lastCountAt ? `last counted ${shortDate(dayOf(r.lastCountAt))}` : 'never counted'}`,
        }));
    },
  },
  {
    type: 'count_mismatch',
    area: 'filament',
    level: 'attention',
    audienceRoles: FILAMENT,
    modules: ['filament'],
    href: (id) => q('/app/filament', { tab: 'stock', line: id }),
    async find(ctx) {
      return (await ctx.filamentBoard())
        .filter((r) => r.active && r.countMismatch)
        .map((r) => ({
          recordType: 'filamentLine',
          recordId: r.id,
          title: `${r.name} count was off by more than 10%`,
          detail: `${r.locationName} · the count differed by ${kg(Math.abs(r.lastCountDiffKg ?? 0))}`,
        }));
    },
  },
  {
    type: 'supplier_bill_not_confirmed',
    area: 'filament',
    level: 'info',
    audienceRoles: FILAMENT,
    modules: ['filament'],
    href: (id) => q('/app/filament', { tab: 'bills', bill: id }),
    async find(ctx) {
      const bills = await ctx.src.supplierBills.find({ tenantId: ctx.tenantId, status: 'uploaded' }).select('supplierId invoiceNo total lines').lean();
      if (!bills.length) return [];
      const suppliers = await ctx.src.suppliers.find({ tenantId: ctx.tenantId, _id: { $in: bills.map((b) => b.supplierId) } }).select('name').lean();
      const name = new Map(suppliers.map((s) => [String(s._id), s.name]));
      return bills.map((b) => ({
        recordType: 'supplierBill',
        recordId: String(b._id),
        title: `Supplier bill ${b.invoiceNo} is not confirmed`,
        detail: `${name.get(String(b.supplierId)) ?? 'Supplier'} · ${kg(b.lines.reduce((s, l) => s + l.kg, 0))}${b.total ? ` · ${rupees(b.total)}` : ''} · stock changes when it is confirmed`,
      }));
    },
  },

  /* ====================== Delivery ====================== */
  {
    type: 'awb_missing',
    area: 'delivery',
    level: 'attention',
    audienceRoles: DELIVERY,
    modules: ['delivery'],
    href: (id) => q('/app/delivery', { parcel: id }),
    async find(ctx) {
      const [parcels, names] = await Promise.all([ctx.parcels(), ctx.names()]);
      return parcels
        .filter((p) => p.courier === 'shiprocket' && p.deliveryStatus !== 'returned' && !p.awb)
        .map((p) => ({
          recordType: 'parcel',
          recordId: String(p._id),
          title: `Parcel to ${names.client.get(String(p.clientId)) ?? 'a client'} has no tracking number`,
          detail: `Shipped ${shortDate(p.shippedOn)} from ${names.location.get(String(p.locationId)) ?? ''} · paste the AWB`,
        }));
    },
  },
  {
    type: 'tracking_not_sent',
    area: 'delivery',
    level: 'attention',
    audienceRoles: DELIVERY,
    modules: ['delivery'],
    href: (id) => q('/app/delivery', { parcel: id }),
    async find(ctx) {
      const [parcels, names] = await Promise.all([ctx.parcels(), ctx.names()]);
      return parcels
        .filter((p) => p.courier === 'shiprocket' && p.deliveryStatus !== 'returned' && !!p.awb && !p.trackingSentAt)
        .map((p) => ({
          recordType: 'parcel',
          recordId: String(p._id),
          title: `Tracking not sent to ${names.client.get(String(p.clientId)) ?? 'the client'}`,
          detail: `AWB ${p.awb} · shipped ${shortDate(p.shippedOn)}`,
        }));
    },
  },
  {
    type: 'parcel_late',
    area: 'delivery',
    level: 'attention',
    audienceRoles: DELIVERY,
    modules: ['delivery'],
    href: (id) => q('/app/delivery', { parcel: id }),
    async find(ctx) {
      const [parcels, names] = await Promise.all([ctx.parcels(), ctx.names()]);
      return parcels
        .filter((p) => p.deliveryStatus !== 'returned' && ctx.today.getTime() > p.expectedBy.getTime())
        .map((p) => ({
          recordType: 'parcel',
          recordId: String(p._id),
          title: `Parcel to ${names.client.get(String(p.clientId)) ?? 'a client'} is ${plural(dayDiff(ctx.today, p.expectedBy), 'day')} late`,
          detail: [p.awb ? `AWB ${p.awb}` : '', `expected ${shortDate(p.expectedBy)}`, `shipped ${shortDate(p.shippedOn)}`].filter(Boolean).join(' · '),
        }));
    },
  },
  {
    type: 'parcel_returned',
    area: 'delivery',
    level: 'urgent',
    audienceRoles: DELIVERY,
    modules: ['delivery'],
    href: (id) => q('/app/delivery', { parcel: id }),
    async find(ctx) {
      const [parcels, names] = await Promise.all([ctx.parcels(), ctx.names()]);
      return parcels
        .filter((p) => p.deliveryStatus === 'returned')
        .map((p) => ({
          recordType: 'parcel',
          recordId: String(p._id),
          title: `Parcel to ${names.client.get(String(p.clientId)) ?? 'a client'} was returned`,
          detail: [
            p.awb ? `AWB ${p.awb}` : '',
            `shipped ${shortDate(p.shippedOn)}`,
            p.billId ? 'it has a bill: cancel the bill if it should not be paid' : 'remove it to put the pieces back in stock',
          ].filter(Boolean).join(' · '),
        }));
    },
  },

  /* ====================== Billing ====================== */
  {
    type: 'price_missing',
    area: 'billing',
    level: 'urgent',
    audienceRoles: BILLING,
    modules: ['billing'],
    href: (id) => {
      const [client, item, variant] = id.split('|');
      return q('/app/billing', { tab: 'prices', client, item, ...(variant ? { variant } : {}) });
    },
    async find(ctx) {
      const [{ drafts, missing }, names] = await Promise.all([ctx.bills(), ctx.names()]);
      const billById = new Map(drafts.map((b) => [String(b._id), b]));
      const rows = new Map<string, Condition>();
      for (const l of missing) {
        const bill = billById.get(String(l.billId));
        if (!bill) continue;
        // one notification per price list row (client + item + variant), however many bills wait on it
        const id = `${String(bill.clientId)}|${String(l.itemId)}|${l.variant ?? ''}`;
        if (rows.has(id)) continue;
        const item = names.item.get(String(l.itemId)) ?? 'an item';
        rows.set(id, {
          recordType: 'price',
          recordId: id,
          title: `No ${l.type} price for ${l.variant ? `${item} (${l.variant})` : item}`,
          detail: `${names.client.get(String(bill.clientId)) ?? 'Client'} · a delivered parcel cannot be billed until the price is set`,
        });
      }
      return [...rows.values()];
    },
  },
  {
    type: 'bill_ready',
    area: 'billing',
    level: 'attention',
    audienceRoles: BILLING,
    modules: ['billing'],
    href: (id) => q('/app/billing', { bill: id }),
    async find(ctx) {
      const [{ open }, names] = await Promise.all([ctx.bills(), ctx.names()]);
      return open
        .filter((b) => b.status === 'ready')
        .map((b) => ({
          recordType: 'bill',
          recordId: String(b._id),
          title: `Bill ready to send to ${names.client.get(String(b.clientId)) ?? 'the client'}`,
          detail: `${b.number} · ${rupees(b.total)}`,
        }));
    },
  },
  {
    type: 'bill_overdue',
    area: 'billing',
    level: 'attention',
    audienceRoles: BILLING,
    modules: ['billing'],
    href: (id) => q('/app/billing', { bill: id }),
    async find(ctx) {
      const [{ open, settled }, names] = await Promise.all([ctx.bills(), ctx.names()]);
      const out: Condition[] = [];
      for (const b of open) {
        const s = payState(b, settled.get(String(b._id)), ctx.today);
        if (!s.overdue) continue;
        out.push({
          recordType: 'bill',
          recordId: String(b._id),
          title: `${names.client.get(String(b.clientId)) ?? 'Client'} bill ${b.number} is ${plural(s.daysOverdue, 'day')} overdue`,
          detail: `${rupees(s.balance)} unpaid · was due ${shortDate(b.dueOn)}`,
        });
      }
      return out;
    },
  },
  {
    type: 'bill_part_paid',
    area: 'billing',
    level: 'attention',
    audienceRoles: BILLING,
    modules: ['billing'],
    href: (id) => q('/app/billing', { bill: id }),
    async find(ctx) {
      const [{ open, settled }, names] = await Promise.all([ctx.bills(), ctx.names()]);
      const out: Condition[] = [];
      for (const b of open) {
        const s = payState(b, settled.get(String(b._id)), ctx.today);
        // an overdue balance is already "Overdue"; this is a balance left inside the terms
        if (s.paidStatus !== 'part_paid' || s.overdue) continue;
        out.push({
          recordType: 'bill',
          recordId: String(b._id),
          title: `${names.client.get(String(b.clientId)) ?? 'Client'} has ${rupees(s.balance)} left to pay on ${b.number}`,
          detail: `${rupees(s.amountReceived)} of ${rupees(b.total)} received · due ${shortDate(b.dueOn)}`,
        });
      }
      return out;
    },
  },

  /* ====================== Reports ====================== */
  {
    type: 'weekly_digest',
    area: 'reports',
    level: 'info',
    audienceRoles: [OWNER, Role.Manager, Role.Accountant],
    modules: ['reports'],
    href: (id) => q('/app/reports', { report: 'digest', week: id }),
    async find(ctx) {
      // one per completed week: it stays until dismissed, and next Monday the new week's digest replaces it
      const s = await ctx.src.reports.forTenant(ctx.tenantId);
      if (!s.digestReady) return [];
      const facts = [
        s.printedVsPlanPct !== null ? `${s.printedVsPlanPct}% of the plan printed` : '',
        s.onTimePct !== null ? `${s.onTimePct}% of orders due were delivered on time` : '',
      ].filter(Boolean);
      return [{
        recordType: 'digest',
        recordId: s.weekStart,
        title: 'Weekly digest is ready',
        detail: `Week of ${shortDate(new Date(`${s.weekStart}T00:00:00.000Z`))}${facts.length ? ` · ${facts.join(' · ')}` : ''}`,
      }];
    },
  },
];

/**
 * Catalogue rows with no rule, and why. Nothing is faked for them: they are
 * simply absent until their data exists.
 */
export const NOT_IMPLEMENTED: { area: string; notification: string; why: string }[] = [];

export const RULE_BY_TYPE = new Map(RULES.map((r) => [r.type, r]));

/** Where a notification's tap goes; a type with no rule (old data) goes to Home. */
export function hrefFor(type: string, recordId: string | undefined | null): string {
  const rule = RULE_BY_TYPE.get(type);
  return rule && recordId ? rule.href(recordId) : '/app';
}
