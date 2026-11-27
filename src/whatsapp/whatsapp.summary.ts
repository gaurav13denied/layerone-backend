import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { OrderDraft, WhatsappConnection, WhatsappMessage } from './whatsapp.schemas.js';

export interface WhatsappSummary {
  /** Drafts waiting for Approve or Reject (notification "WhatsApp draft waiting"). */
  pendingDrafts: number;
  /** Pending drafts with a line that matches no catalog item (notification "Item not recognised"). */
  unknownItemDrafts: number;
  /** Tagged messages in the Unmatched inbox: a person has to look (notification "WhatsApp message not matched"). */
  unmatched: number;
  /** The farm's own number can send through the Cloud API. */
  connected: boolean;
}

/**
 * WhatsApp figures for the Home dashboard and the notification rules.
 * WhatsappModule exports this provider: inject it and call `forTenant(tenantId)`.
 */
@Injectable()
export class WhatsappSummaryService {
  constructor(
    @InjectModel(OrderDraft.name) private readonly drafts: Model<OrderDraft>,
    @InjectModel(WhatsappMessage.name) private readonly messages: Model<WhatsappMessage>,
    @InjectModel(WhatsappConnection.name) private readonly connections: Model<WhatsappConnection>,
  ) {}

  async forTenant(tenantId: Types.ObjectId | string): Promise<WhatsappSummary> {
    const t = new Types.ObjectId(String(tenantId));
    const [pendingDrafts, unknownItemDrafts, unmatched, connected] = await Promise.all([
      this.drafts.countDocuments({ tenantId: t, status: 'pending' }),
      this.drafts.countDocuments({
        tenantId: t,
        status: 'pending',
        lines: { $elemMatch: { action: 'include', itemId: null } },
      }),
      this.messages.countDocuments({ tenantId: t, inboxState: 'open' }),
      this.connections.exists({ tenantId: t, status: 'connected', hasToken: true, needsRegistration: false }),
    ]);
    return { pendingDrafts, unknownItemDrafts, unmatched, connected: !!connected };
  }
}
