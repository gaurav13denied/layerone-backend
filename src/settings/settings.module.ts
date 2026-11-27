import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { GoogleCalendarLink, GoogleCalendarLinkSchema } from '../calendar/calendar.google.schemas.js';
import { PrintersModule } from '../printers/printers.js';
import { Tenant, TenantSchema } from '../schemas/index.js';
import { WhatsappConnection, WhatsappConnectionSchema } from '../whatsapp/whatsapp.platform.schemas.js';
import { SettingsController, SettingsService } from './settings.js';
import {
  BusinessSettings,
  BusinessSettingsSchema,
  Location,
  LocationSchema,
} from './settings.schemas.js';

/** Farm-wide settings and locations. Other areas import this to read them. */
@Module({
  imports: [
    MongooseModule.forFeature([
      { name: Location.name, schema: LocationSchema },
      { name: BusinessSettings.name, schema: BusinessSettingsSchema },
      // read only, for the connections list (WhatsappModule imports this module, so it cannot be imported here)
      { name: WhatsappConnection.name, schema: WhatsappConnectionSchema },
      { name: Tenant.name, schema: TenantSchema },
      // read only too: CalendarModule imports this module
      { name: GoogleCalendarLink.name, schema: GoogleCalendarLinkSchema },
    ]),
    PrintersModule,
  ],
  controllers: [SettingsController],
  providers: [SettingsService],
  exports: [MongooseModule, SettingsService],
})
export class SettingsModule {}
