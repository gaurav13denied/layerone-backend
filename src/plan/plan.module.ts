import { Module, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { CalendarModule } from '../calendar/calendar.module.js';
import { NextJobService } from '../calendar/calendar.next-job.js';
import { CrmModule } from '../crm/crm.module.js';
import { FilamentModule } from '../filament/filament.module.js';
import { OrdersModule } from '../orders/orders.module.js';
import { PrintersModule } from '../printers/printers.js';
import { SettingsModule } from '../settings/settings.module.js';
import { ShopModule } from '../shop/shop.module.js';
import { ShopService } from '../shop/shop.service.js';
import { nextJobsFor, setRestockSource } from './plan.hooks.js';
import { IdleService } from './plan.idle.service.js';
import { PrintingService } from './plan.printing.js';
import {
  IdleDay,
  IdleDaySchema,
  IdlePeriod,
  IdlePeriodSchema,
  PrinterWatch,
  PrinterWatchSchema,
  ItemProfile,
  ItemProfileSchema,
  JobNameLink,
  JobNameLinkSchema,
  PlanRow,
  PlanRowSchema,
  PlanWeek,
  PlanWeekSchema,
  PrintJob,
  PrintJobSchema,
  PrinterSeen,
  PrinterSeenSchema,
  WeeklyReview,
  WeeklyReviewSchema,
} from './plan.schemas.js';
import { PlanService } from './plan.service.js';
import { PlanSummaryService } from './plan.summary.js';
import { PlanController, PrintingController } from './plan.js';

/**
 * Weekly plan, item print profiles, the print-job log and harvest.
 * Exports its models plus `PlanService`, `PrintingService` and
 * `PlanSummaryService` (the dashboard's numbers). Other areas reach the plan
 * through the plain functions in `plan.hooks.ts`.
 */
@Module({
  imports: [
    CrmModule,
    OrdersModule,
    PrintersModule,
    SettingsModule,
    FilamentModule,
    ShopModule,
    CalendarModule,
    MongooseModule.forFeature([
      { name: ItemProfile.name, schema: ItemProfileSchema },
      { name: JobNameLink.name, schema: JobNameLinkSchema },
      { name: PrintJob.name, schema: PrintJobSchema },
      { name: PrinterSeen.name, schema: PrinterSeenSchema },
      { name: PlanWeek.name, schema: PlanWeekSchema },
      { name: PlanRow.name, schema: PlanRowSchema },
      { name: WeeklyReview.name, schema: WeeklyReviewSchema },
      { name: PrinterWatch.name, schema: PrinterWatchSchema },
      { name: IdlePeriod.name, schema: IdlePeriodSchema },
      { name: IdleDay.name, schema: IdleDaySchema },
    ]),
  ],
  controllers: [PlanController, PrintingController],
  providers: [PlanService, PrintingService, PlanSummaryService, IdleService],
  exports: [MongooseModule, PlanService, PrintingService, PlanSummaryService, IdleService],
})
export class PlanModule implements OnModuleInit, OnModuleDestroy {
  constructor(
    private readonly shop: ShopService,
    private readonly nextJob: NextJobService,
  ) {}

  /** Online orders supplies shelf restocks and takes shelf harvests; the calendar asks the plan for each printer's next job. */
  onModuleInit() {
    const { shop } = this;
    setRestockSource({
      connected: true,
      openRestockRequests: (tenantId) => shop.openRestockRequests(String(tenantId)),
      markRestockPlanned: (tenantId, id) => shop.markRestockPlanned(String(tenantId), id),
      addShelfHarvest: (tenantId, input) => shop.addShelfHarvest(String(tenantId), input),
    });
    this.nextJob.setProvider((tenantId, printerIds) => nextJobsFor(tenantId, printerIds));
  }
  onModuleDestroy() {
    setRestockSource(null);
    this.nextJob.setProvider(null);
  }
}
