import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { addDays, dayOf, ymd } from '../orders/orders.core.js';
import { itemKey, profileFor } from './plan.generator.js';
import { WeeklyReview } from './plan.schemas.js';
import { PlanService } from './plan.service.js';

const DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

export interface PlanSummary {
  /** Of the published plan for this week; 0 when none is published. */
  capacityUsedPct: number;
  planPublished: boolean;
  /** A re-plan (or the first plan) is waiting as a draft. */
  draftWaiting: boolean;
  /** Open orders with pieces left that the published plan does not cover. */
  notOnPlanOrders: number;
  atRiskOrders: number;
  notFit: number;
  /** Pieces per day of the current week: planned (published plan) and printed (confirmed good pieces). */
  production: { day: string; date: string; planned: number; printed: number; today: boolean; future: boolean }[];
  printedToday: number;
  /** Finished jobs nobody has confirmed. */
  unconfirmedHarvests: number;
  /** File names not linked to a catalog item yet. */
  newFileNames: number;
  /** Open-order items with no print profile. */
  itemsWithoutProfile: number;
  /** Monday's review is marked done for this week. */
  weeklyReviewDone: boolean;
}

/**
 * The Weekly plan and Printing part of the Home dashboard, worked out from
 * plan rows, print jobs and harvest records. Inject it:
 * `constructor(private readonly plan: PlanSummaryService)`.
 */
@Injectable()
export class PlanSummaryService {
  constructor(
    private readonly plan: PlanService,
    @InjectModel(WeeklyReview.name) private readonly reviews: Model<WeeklyReview>,
  ) {}

  async forTenant(tenantId: Types.ObjectId | string, now = new Date()): Promise<PlanSummary> {
    const t = new Types.ObjectId(String(tenantId));
    const { plan } = this;
    const week = plan.currentWeek(now);
    const weekEnd = addDays(week, 7);
    const today = dayOf(now);
    // harvest times are instants: a little slack either side, then cut by the farm's calendar day
    const from = addDays(week, -1);
    const to = addDays(weekEnd, 1);
    const [plans, demand, profiles, harvests, jobs, unconfirmedHarvests, unlinked, review] = await Promise.all([
      plan.plansOf(t, week),
      plan.orderDemand(t, now),
      plan.genProfiles(t),
      plan.core.harvests.find({ tenantId: t, harvestedAt: { $gte: from, $lt: to } }).select('good harvestedAt').lean(),
      plan.jobs.find({ tenantId: t, harvestedAt: { $gte: from, $lt: to } }).select('good orderGood harvestedAt').lean(),
      plan.jobs.countDocuments({ tenantId: t, result: 'done', harvestedAt: null }),
      plan.jobs.distinct('jobName', { tenantId: t, itemId: null, jobName: { $ne: '' } }),
      this.reviews.exists({ tenantId: t, weekStart: week }),
    ]);
    const rows = plans.published ? await plan.rows.find({ tenantId: t, weekId: plans.published._id }).select('days allocations').lean() : [];
    const printed = new Map<string, number>();
    const add = (at: Date | null, n: number) => {
      if (!at || n <= 0) return;
      const d = ymd(dayOf(at));
      printed.set(d, (printed.get(d) ?? 0) + n);
    };
    for (const h of harvests) add(h.harvestedAt, h.good);
    // good pieces a job sent to the shelf (or to no order) are not in the order harvest records
    for (const j of jobs) add(j.harvestedAt, (j.good ?? 0) - j.orderGood);

    const production = DAYS.map((day, i) => {
      const date = addDays(week, i);
      return {
        day,
        date: ymd(date),
        planned: rows.reduce((s, r) => s + (r.days?.[i] ?? 0), 0),
        printed: printed.get(ymd(date)) ?? 0,
        today: date.getTime() === today.getTime(),
        future: date.getTime() > today.getTime(),
      };
    });
    const onPlan = new Set(rows.flatMap((r) => r.allocations.map((a) => String(a.orderId ?? ''))));
    const openOrders = [...new Set(demand.map((d) => d.orderId!))];
    return {
      capacityUsedPct: plans.published?.capacityUsedPct ?? 0,
      planPublished: !!plans.published,
      draftWaiting: !!plans.draft,
      notOnPlanOrders: openOrders.filter((id) => !onPlan.has(id)).length,
      atRiskOrders: plans.published?.atRisk.length ?? 0,
      notFit: plans.published?.notFit.length ?? 0,
      production,
      printedToday: printed.get(ymd(today)) ?? 0,
      unconfirmedHarvests,
      newFileNames: new Set(unlinked.map((n) => String(n).trim().toLowerCase())).size,
      itemsWithoutProfile: new Set(demand.filter((d) => !profileFor(profiles, d.itemId, d.variant)).map((d) => itemKey(d.itemId, d.variant))).size,
      weeklyReviewDone: !!review,
    };
  }
}
