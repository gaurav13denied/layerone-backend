import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { CrmModule } from '../crm/crm.module.js';
import { OrdersModule } from '../orders/orders.module.js';
import { SettingsModule } from '../settings/settings.module.js';
import { MessyListReader, WhatsappSender } from './whatsapp.boundaries.js';
import {
  OrderDraft,
  OrderDraftSchema,
  WhatsappConnection,
  WhatsappConnectionSchema,
  WhatsappMessage,
  WhatsappMessageSchema,
} from './whatsapp.schemas.js';
import { WhatsappService } from './whatsapp.service.js';
import { WhatsappSummaryService } from './whatsapp.summary.js';
import { WhatsappController, WhatsappWebhookController } from './whatsapp.js';
import { WhatsappWebhookService } from './whatsapp.webhook.js';

/**
 * WhatsApp order intake: messages, draft orders and (for later) the Cloud API
 * webhook. Exports its models, WhatsappService and WhatsappSummaryService
 * (the dashboard's numbers).
 */
@Module({
  imports: [
    CrmModule,
    OrdersModule,
    SettingsModule,
    MongooseModule.forFeature([
      { name: WhatsappMessage.name, schema: WhatsappMessageSchema },
      { name: OrderDraft.name, schema: OrderDraftSchema },
      { name: WhatsappConnection.name, schema: WhatsappConnectionSchema },
    ]),
  ],
  controllers: [WhatsappController, WhatsappWebhookController],
  providers: [WhatsappService, WhatsappWebhookService, WhatsappSummaryService, WhatsappSender, MessyListReader],
  exports: [MongooseModule, WhatsappService, WhatsappSummaryService],
})
export class WhatsappModule {}
