import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { WhatsappCounter } from './whatsapp.platform.schemas.js';

const duplicate = (e: unknown) => (e as { code?: number }).code === 11000;

/**
 * Small counters kept in the database so they survive restarts: reply limits,
 * wrong link codes, and "this webhook message was already handled". The
 * database drops them after they expire; expiry is also checked here because
 * that clean-up runs only once a minute.
 */
@Injectable()
export class WhatsappCounters {
  constructor(@InjectModel(WhatsappCounter.name) private readonly counters: Model<WhatsappCounter>) {}

  /** Counts one more under `key` and returns the total inside the current window. */
  async hit(key: string, windowMs: number): Promise<number> {
    const now = new Date();
    await this.counters.deleteOne({ key, expiresAt: { $lte: now } });
    for (let attempt = 0; ; attempt++) {
      try {
        const doc = await this.counters.findOneAndUpdate(
          { key },
          { $inc: { count: 1 }, $setOnInsert: { expiresAt: new Date(now.getTime() + windowMs) } },
          { upsert: true, returnDocument: 'after' },
        );
        return doc!.count;
      } catch (e) {
        if (!duplicate(e) || attempt >= 3) throw e;
      }
    }
  }

  async count(key: string): Promise<number> {
    const doc = await this.counters.findOne({ key, expiresAt: { $gt: new Date() } }).lean();
    return doc?.count ?? 0;
  }

  /** True only for the first caller within the window. */
  async first(key: string, windowMs: number) {
    return (await this.hit(key, windowMs)) === 1;
  }

  async release(key: string) {
    await this.counters.deleteOne({ key });
  }
}
