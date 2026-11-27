import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { Tenant, TenantSchema, User, UserSchema } from '../schemas/index.js';
import { SettingsModule } from '../settings/settings.module.js';
import {
  FilamentLine,
  FilamentLineSchema,
  StockMove,
  StockMoveSchema,
  Supplier,
  SupplierBill,
  SupplierBillSchema,
  SupplierSchema,
} from './filament.schemas.js';
import { FilamentService } from './filament.service.js';
import { FilamentSummaryService } from './filament.summary.js';
import { FilamentController, FilamentGate } from './filament.js';

/**
 * Filament: lines, the stock-move ledger, suppliers, supplier bills, the buy
 * list and usage. Later sprints import this module to inject the models,
 * `FilamentService` (recordUsage) and `FilamentSummaryService` (dashboard).
 */
@Module({
  imports: [
    SettingsModule,
    MongooseModule.forFeature([
      { name: Tenant.name, schema: TenantSchema },
      { name: User.name, schema: UserSchema },
      { name: FilamentLine.name, schema: FilamentLineSchema },
      { name: StockMove.name, schema: StockMoveSchema },
      { name: Supplier.name, schema: SupplierSchema },
      { name: SupplierBill.name, schema: SupplierBillSchema },
    ]),
  ],
  controllers: [FilamentController],
  providers: [FilamentService, FilamentSummaryService, FilamentGate],
  exports: [MongooseModule, FilamentService, FilamentSummaryService],
})
export class FilamentModule {}
