import { Module, type OnModuleDestroy } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { CrmModule } from '../crm/crm.module.js';
import { OrdersModule } from '../orders/orders.module.js';
import { SettingsModule } from '../settings/settings.module.js';
import { WhatsappAdminController } from './whatsapp.admin.js';
import { WhatsappAutomation } from './whatsapp.automation.js';
import { MessyListReader, WhatsappSender } from './whatsapp.boundaries.js';
import { WhatsappConnectController } from './whatsapp.connect.js';
import { WhatsappConnections } from './whatsapp.connections.js';
import { WhatsappCounters } from './whatsapp.counters.js';
import { GraphClient } from './whatsapp.graph.js';
import { WhatsappInbox } from './whatsapp.inbox.js';
import { WhatsappLinks } from './whatsapp.links.js';
import { WhatsappPlatformIntake } from './whatsapp.platform.js';
import {
  OrderDraft,
  OrderDraftSchema,
  WhatsappChat,
  WhatsappChatSchema,
  WhatsappConnection,
  WhatsappConnectionSchema,
  WhatsappCounter,
  WhatsappCounterSchema,
  WhatsappFarmSettings,
  WhatsappFarmSettingsSchema,
  WhatsappLinkCode,
  WhatsappLinkCodeSchema,
  WhatsappMemberLink,
  WhatsappMemberLinkSchema,
  WhatsappMessage,
  WhatsappMessageSchema,
  WhatsappPlatformText,
  WhatsappPlatformTextSchema,
} from './whatsapp.schemas.js';
import { WhatsappService } from './whatsapp.service.js';
import { WhatsappSummaryService } from './whatsapp.summary.js';
import { WhatsappController, WhatsappWebhookController } from './whatsapp.js';
import { WhatsappWebhookService } from './whatsapp.webhook.js';

/**
 * WhatsApp order intake (messages, draft orders) and the Cloud API: farm and
 * shared numbers, the webhook and sending. Exports its models, WhatsappService,
 * WhatsappSender (billing and delivery can call sendForClient) and
 * WhatsappSummaryService (the dashboard's numbers).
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
      { name: WhatsappFarmSettings.name, schema: WhatsappFarmSettingsSchema },
      { name: WhatsappMemberLink.name, schema: WhatsappMemberLinkSchema },
      { name: WhatsappLinkCode.name, schema: WhatsappLinkCodeSchema },
      { name: WhatsappChat.name, schema: WhatsappChatSchema },
      { name: WhatsappPlatformText.name, schema: WhatsappPlatformTextSchema },
      { name: WhatsappCounter.name, schema: WhatsappCounterSchema },
    ]),
  ],
  controllers: [WhatsappController, WhatsappConnectController, WhatsappAdminController, WhatsappWebhookController],
  providers: [
    GraphClient,
    WhatsappConnections,
    WhatsappCounters,
    WhatsappSender,
    WhatsappService,
    WhatsappLinks,
    WhatsappAutomation,
    WhatsappPlatformIntake,
    WhatsappWebhookService,
    WhatsappInbox,
    WhatsappSummaryService,
    MessyListReader,
  ],
  exports: [MongooseModule, WhatsappService, WhatsappSummaryService, WhatsappSender],
})
export class WhatsappModule implements OnModuleDestroy {
  constructor(private readonly automation: WhatsappAutomation) {}

  /** Let replies that are already on their way finish. */
  async onModuleDestroy() {
    await this.automation.flush();
  }
}
