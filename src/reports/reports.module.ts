import { Module } from '@nestjs/common';
import { BillingModule } from '../billing/billing.module.js';
import { CrmModule } from '../crm/crm.module.js';
import { FilamentModule } from '../filament/filament.module.js';
import { OrdersModule } from '../orders/orders.module.js';
import { OrdersController } from '../orders/orders.js';
import { PlanModule } from '../plan/plan.module.js';
import { PrintersModule } from '../printers/printers.js';
import { SettingsModule } from '../settings/settings.module.js';
import { ShopModule } from '../shop/shop.module.js';
import { ReportsService } from './reports.service.js';
import { ReportsShareService } from './reports.share.js';
import { ReportsSummaryService } from './reports.summary.js';
import { ReportsController } from './reports.js';

/**
 * Reports: nine internal reports and the documents shared with a client.
 * It owns no records: every number is worked out on request from the other
 * areas' models and services, so this module has no schemas of its own.
 * Exports `ReportsSummaryService` (the dashboard's numbers) and
 * `ReportsService`.
 *
 * `OrdersController` is listed as a plain provider (it registers no routes
 * here) so the share documents can reuse its "Share status" text and the
 * client's items-and-status view instead of defining them a second time.
 */
@Module({
  imports: [CrmModule, SettingsModule, PrintersModule, OrdersModule, BillingModule, FilamentModule, ShopModule, PlanModule],
  controllers: [ReportsController],
  providers: [ReportsService, ReportsShareService, ReportsSummaryService, OrdersController],
  exports: [ReportsService, ReportsSummaryService],
})
export class ReportsModule {}
