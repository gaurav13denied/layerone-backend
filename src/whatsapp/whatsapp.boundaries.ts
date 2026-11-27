import { Injectable, NotImplementedException, ServiceUnavailableException } from '@nestjs/common';
import type { ParsedLine } from './whatsapp.parser.js';

/**
 * BOUNDARY, NOT IMPLEMENTED: sending through the WhatsApp Cloud API.
 *
 * LayerOne has no Meta app, no Tech Provider approval and no tokens yet
 * (PROJECT_OVERVIEW.md section 5, Stage B). Until then every outgoing message
 * is prepared by the app and sent by a person through a wa.me link (Stage A),
 * and is only ever marked as sent by that person's tap.
 *
 * Nothing in the app calls this as if it worked. When Stage B arrives this
 * becomes: POST https://graph.facebook.com/<version>/<phone_number_id>/messages
 * with the tenant's token, an approved template name and its parameters, and
 * the returned message id is stored as `waMessageId` so status webhooks
 * (sent, delivered, read, failed) can update the message.
 */
@Injectable()
export class WhatsappSender {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  async sendTemplate(_input: { tenantId: string; to: string; template: string; params: string[] }): Promise<never> {
    throw new ServiceUnavailableException('WhatsApp is not connected: messages are sent by hand from the prepared text');
  }
}

/**
 * BOUNDARY, NOT IMPLEMENTED: the spec's "AI reads messy lists" (a language
 * model with structured output). No model is available to this app, so the
 * deterministic parser reads what it can and marks every other line as
 * `sure: false` for a person to fix. Nothing calls this.
 */
@Injectable()
export class MessyListReader {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  async read(_text: string): Promise<ParsedLine[]> {
    throw new NotImplementedException('Reading messy lists with a language model is not set up');
  }
}
