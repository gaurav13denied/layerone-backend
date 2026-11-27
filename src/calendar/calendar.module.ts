import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { PrintersModule } from '../printers/printers.js';
import { Tenant, TenantSchema } from '../schemas/index.js';
import { SettingsModule } from '../settings/settings.module.js';
import { GoogleCalendarSync } from './calendar.google.js';
import { GoogleCalendarLink, GoogleCalendarLinkSchema } from './calendar.google.schemas.js';
import { NextJobService } from './calendar.next-job.js';
import { CalendarSettings, CalendarSettingsSchema } from './calendar.schemas.js';
import { CalendarService } from './calendar.service.js';
import { CalendarSummaryService } from './calendar.summary.js';
import { CalendarController } from './calendar.js';
import { OrderCalendarService } from './calendar.orders.js';
import { Client, ClientSchema, Item, ItemSchema } from '../crm/crm.schemas.js';
import { Order, OrderLine, OrderLineSchema, OrderSchema } from '../orders/orders.schemas.js';
import { Listing, ListingSchema, SalesChannel, SalesChannelSchema, ShopOrder, ShopOrderSchema } from '../shop/shop.schemas.js';

/**
 * Printer calendar: an agenda of plate finishes computed from live printer
 * status, its settings, and an iCalendar feed. Other modules import this to
 * inject `CalendarSummaryService` (dashboard) and `NextJobService` (the
 * weekly plan registers the next job per printer there).
 */
@Module({
  imports: [
    PrintersModule,
    SettingsModule,
    MongooseModule.forFeature([
      { name: Tenant.name, schema: TenantSchema },
      { name: CalendarSettings.name, schema: CalendarSettingsSchema },
      { name: GoogleCalendarLink.name, schema: GoogleCalendarLinkSchema },
      // read only: orders received, shown on the calendar
      { name: Order.name, schema: OrderSchema },
      { name: OrderLine.name, schema: OrderLineSchema },
      { name: Client.name, schema: ClientSchema },
      { name: Item.name, schema: ItemSchema },
      { name: ShopOrder.name, schema: ShopOrderSchema },
      { name: Listing.name, schema: ListingSchema },
      { name: SalesChannel.name, schema: SalesChannelSchema },
    ]),
  ],
  controllers: [CalendarController],
  providers: [CalendarService, CalendarSummaryService, NextJobService, GoogleCalendarSync, OrderCalendarService],
  exports: [MongooseModule, CalendarService, CalendarSummaryService, NextJobService],
})
export class CalendarModule {}
