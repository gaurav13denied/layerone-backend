import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { CrmModule } from '../crm/crm.module.js';
import { Tenant, TenantSchema, User, UserSchema } from '../schemas/index.js';
import { SettingsModule } from '../settings/settings.module.js';
import {
  Listing,
  ListingSchema,
  RestockRequest,
  RestockRequestSchema,
  SalesChannel,
  SalesChannelSchema,
  ShelfItem,
  ShelfItemSchema,
  ShelfMove,
  ShelfMoveSchema,
  ShopOrder,
  ShopOrderSchema,
} from './shop.schemas.js';
import { ShopService } from './shop.service.js';
import { ShopController, ShopGate } from './shop.js';

/**
 * Online orders: sales channels, listings linked to the catalog, marketplace
 * and website orders, shelf stock (a ledger of shelf moves) and restock
 * requests. Later sprints import this module to inject the models and
 * `ShopService`, then call `shopSummary` (dashboard), `addShelfHarvest`
 * (printer harvests) and `openRestockRequests` / `markRestockPlanned` (plan).
 */
@Module({
  imports: [
    CrmModule,
    SettingsModule,
    MongooseModule.forFeature([
      { name: Tenant.name, schema: TenantSchema },
      { name: User.name, schema: UserSchema },
      { name: SalesChannel.name, schema: SalesChannelSchema },
      { name: Listing.name, schema: ListingSchema },
      { name: ShelfItem.name, schema: ShelfItemSchema },
      { name: ShopOrder.name, schema: ShopOrderSchema },
      { name: ShelfMove.name, schema: ShelfMoveSchema },
      { name: RestockRequest.name, schema: RestockRequestSchema },
    ]),
  ],
  controllers: [ShopController],
  providers: [ShopService, ShopGate],
  exports: [MongooseModule, ShopService],
})
export class ShopModule {}
