import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { BillingModule } from '../billing/billing.module.js';
import { CrmModule } from '../crm/crm.module.js';
import { FilamentModule } from '../filament/filament.module.js';
import { OrdersModule } from '../orders/orders.module.js';
import { PlanModule } from '../plan/plan.module.js';
import { PrintersModule } from '../printers/printers.js';
import { ReportsModule } from '../reports/reports.module.js';
import { Notification, NotificationSchema, Tenant, TenantSchema } from '../schemas/index.js';
import { SettingsModule } from '../settings/settings.module.js';
import { ShopModule } from '../shop/shop.module.js';
import { WhatsappModule } from '../whatsapp/whatsapp.module.js';
import { NotificationsEngine } from './notifications.engine.js';
import { NotificationRun, NotificationRunSchema } from './notifications.schemas.js';

/**
 * The notification rules engine. It owns no business data: every rule reads
 * another area's records through that area's exported service or models.
 * Exports `NotificationsEngine` (`runFor`, `runIfStale`) for the dashboard.
 */
@Module({
  imports: [
    CrmModule,
    SettingsModule,
    PrintersModule,
    OrdersModule,
    BillingModule,
    FilamentModule,
    ShopModule,
    PlanModule,
    WhatsappModule,
    ReportsModule,
    MongooseModule.forFeature([
      { name: Tenant.name, schema: TenantSchema },
      { name: Notification.name, schema: NotificationSchema },
      { name: NotificationRun.name, schema: NotificationRunSchema },
    ]),
  ],
  providers: [NotificationsEngine],
  exports: [MongooseModule, NotificationsEngine],
})
export class NotificationsModule {}
