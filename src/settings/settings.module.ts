import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { PrintersModule } from '../printers/printers.js';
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
    ]),
    PrintersModule,
  ],
  controllers: [SettingsController],
  providers: [SettingsService],
  exports: [MongooseModule, SettingsService],
})
export class SettingsModule {}
