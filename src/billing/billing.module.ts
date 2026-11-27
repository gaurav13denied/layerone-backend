import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { CrmModule } from '../crm/crm.module.js';
import { OrdersModule } from '../orders/orders.module.js';
import { SettingsModule } from '../settings/settings.module.js';
import { BillingController } from './billing.js';
import {
  Bill,
  BillCounter,
  BillCounterSchema,
  BillLine,
  BillLineSchema,
  BillSchema,
  Payment,
  PaymentSchema,
  Price,
  PriceHistory,
  PriceHistorySchema,
  PriceSchema,
} from './billing.schemas.js';
import { BillingService } from './billing.service.js';
import { BillingSummaryService } from './billing.summary.js';

/**
 * Billing: the price list, one bill per delivered parcel, payments and
 * statements. Exports its models, `BillingService` (call
 * `ensureBillsForDeliveredParcels(tenantId)` from the delivery flow) and
 * `BillingSummaryService` (the dashboard's numbers). On start-up it tells
 * Orders how to read Billed and Paid per parcel (`OrdersCore.setParcelBilling`),
 * so OrdersModule never needs to import this module.
 */
@Module({
  imports: [
    CrmModule,
    SettingsModule,
    OrdersModule,
    MongooseModule.forFeature([
      { name: Bill.name, schema: BillSchema },
      { name: BillLine.name, schema: BillLineSchema },
      { name: BillCounter.name, schema: BillCounterSchema },
      { name: Payment.name, schema: PaymentSchema },
      { name: Price.name, schema: PriceSchema },
      { name: PriceHistory.name, schema: PriceHistorySchema },
    ]),
  ],
  controllers: [BillingController],
  providers: [BillingService, BillingSummaryService],
  exports: [MongooseModule, BillingService, BillingSummaryService],
})
export class BillingModule {}
