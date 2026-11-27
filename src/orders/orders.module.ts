import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { CrmModule } from '../crm/crm.module.js';
import { FilesModule } from '../files/files.js';
import { Tenant, TenantSchema, User, UserSchema } from '../schemas/index.js';
import { SettingsModule } from '../settings/settings.module.js';
import { OrdersCore } from './orders.core.js';
import { ShiprocketTrackingAdapter } from './orders.courier.js';
import { OrderFilesController } from './orders.files.js';
import { DeliveryController, OrdersController } from './orders.js';
import {
  Harvest,
  HarvestSchema,
  Order,
  OrderLine,
  OrderLineSchema,
  OrderSchema,
  Parcel,
  ParcelLine,
  ParcelLineSchema,
  ParcelSchema,
  TrackingEvent,
  TrackingEventSchema,
} from './orders.schemas.js';
import { OrdersSummaryService } from './orders.summary.js';

/**
 * Orders, harvest records, printed stock, parcels and delivery.
 * Exports its models plus OrdersCore (markers, stock, status engine,
 * recordHarvest) and OrdersSummaryService (the dashboard's numbers).
 */
@Module({
  imports: [
    CrmModule,
    SettingsModule,
    FilesModule,
    MongooseModule.forFeature([
      { name: Tenant.name, schema: TenantSchema },
      { name: User.name, schema: UserSchema },
      { name: Order.name, schema: OrderSchema },
      { name: OrderLine.name, schema: OrderLineSchema },
      { name: Harvest.name, schema: HarvestSchema },
      { name: Parcel.name, schema: ParcelSchema },
      { name: ParcelLine.name, schema: ParcelLineSchema },
      { name: TrackingEvent.name, schema: TrackingEventSchema },
    ]),
  ],
  controllers: [OrdersController, DeliveryController, OrderFilesController],
  providers: [OrdersCore, OrdersSummaryService, ShiprocketTrackingAdapter],
  exports: [MongooseModule, OrdersCore, OrdersSummaryService],
})
export class OrdersModule {}
