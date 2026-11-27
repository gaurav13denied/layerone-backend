import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { OrderDraft } from './whatsapp.schemas.js';

export interface WhatsappSummary {
  /** Drafts waiting for Approve or Reject (notification "WhatsApp draft waiting"). */
  pendingDrafts: number;
  /** Pending drafts with a line that matches no catalog item (notification "Item not recognised"). */
  unknownItemDrafts: number;
  /** Always false for now: no farm can connect a number until Embedded Signup exists. */
  connected: false;
}

/**
 * WhatsApp figures for the Home dashboard and the notification rules.
 * WhatsappModule exports this provider: inject it and call `forTenant(tenantId)`.
 */
@Injectable()
export class WhatsappSummaryService {
  constructor(@InjectModel(OrderDraft.name) private readonly drafts: Model<OrderDraft>) {}

  async forTenant(tenantId: Types.ObjectId | string): Promise<WhatsappSummary> {
    const t = new Types.ObjectId(String(tenantId));
    const [pendingDrafts, unknownItemDrafts] = await Promise.all([
      this.drafts.countDocuments({ tenantId: t, status: 'pending' }),
      this.drafts.countDocuments({
        tenantId: t,
        status: 'pending',
        lines: { $elemMatch: { action: 'include', itemId: null } },
      }),
    ]);
    return { pendingDrafts, unknownItemDrafts, connected: false };
  }
}
