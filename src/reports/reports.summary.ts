import { Injectable } from '@nestjs/common';
import { Types } from 'mongoose';
import { resolveWeek } from './reports.calc.js';
import { ReportsService } from './reports.service.js';

export interface ReportsSummary {
  /** The Reports module is on and the last completed week has something to show. */
  digestReady: boolean;
  /** Monday of the last completed Monday–Sunday week, "YYYY-MM-DD". */
  weekStart: string;
  /** Good pieces printed ÷ pieces on the published plan, for that week; null without a published plan. */
  printedVsPlanPct: number | null;
  /** Orders due that week delivered in full on or before the due date; null when none were due. */
  onTimePct: number | null;
}

/**
 * The Reports part of the Home dashboard: is last week's digest worth
 * opening, and its two headline numbers. ReportsModule exports this provider:
 * import ReportsModule, inject `ReportsSummaryService` and call
 * `forTenant(tenantId)`. The figures are the very ones `GET /reports/digest`
 * shows (both come from `ReportsService.weekNumbers`).
 */
@Injectable()
export class ReportsSummaryService {
  constructor(private readonly reports: ReportsService) {}

  async forTenant(tenantId: Types.ObjectId | string): Promise<ReportsSummary> {
    const t = new Types.ObjectId(String(tenantId));
    const today = this.reports.today();
    const week = resolveWeek(undefined, today);
    const on = await this.reports.modules(t);
    if (!on.has('reports')) return { digestReady: false, weekStart: week.from, printedVsPlanPct: null, onTimePct: null };
    const n = await this.reports.weekNumbers(t, week, on, today);
    const plan = n.plan.available ? n.plan : null;
    const orders = n.orders.available ? n.orders : null;
    const hasData =
      !!plan?.published ||
      (plan?.printed ?? 0) > 0 ||
      (orders?.due ?? 0) > 0 ||
      (n.billing.available && n.billing.bills > 0) ||
      (n.filament.available && n.filament.usedKg + n.filament.wasteKg > 0);
    return {
      digestReady: hasData,
      weekStart: week.from,
      printedVsPlanPct: plan?.pct ?? null,
      onTimePct: orders?.pct ?? null,
    };
  }
}
