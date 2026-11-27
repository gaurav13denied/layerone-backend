import { Injectable, NotImplementedException } from '@nestjs/common';
import type { ParsedLine } from './whatsapp.parser.js';

/* Sending through the Cloud API now lives in whatsapp.sender.ts. */
export { WhatsappSender } from './whatsapp.sender.js';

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
