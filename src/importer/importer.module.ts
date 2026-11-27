import { Module } from '@nestjs/common';
import { CrmModule } from '../crm/crm.module.js';
import { OrdersModule } from '../orders/orders.module.js';
import { ImporterService } from './importer.service.js';
import { ImporterController } from './importer.js';

/**
 * Excel / CSV import. It owns no records: clients, items and orders are made
 * by the CRM and Orders controllers themselves, looked up at run time.
 */
@Module({
  imports: [CrmModule, OrdersModule],
  controllers: [ImporterController],
  providers: [ImporterService],
})
export class ImporterModule {}
