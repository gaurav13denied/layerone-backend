import { Injectable } from '@nestjs/common';
import { rateLimitEnabled, tooMany } from './rate-limit.js';

const MINUTE = 60_000;
export const LOGIN_WINDOW_MS = 15 * MINUTE;
/** Tries for one email from one address within 15 minutes. */
export const LOGIN_PER_ADDRESS = 5;
/** Tries for one email from all addresses together (stops guessing from many addresses). */
export const LOGIN_PER_EMAIL = 30;
const RESET_MAILS_PER_HOUR = 3;
const MAX_KEYS = 20_000;

/**
 * Counters about an account rather than a network address (in memory). They work
 * the same for emails with and without an account, so they reveal nothing.
 */
@Injectable()
export class AttemptsService {
  private readonly hits = new Map<string, { times: number[]; until: number }>();

  private entry(key: string, windowMs: number, now: number) {
    let e = this.hits.get(key);
    if (!e) {
      if (this.hits.size >= MAX_KEYS) this.sweep(now);
      this.hits.set(key, (e = { times: [], until: now + windowMs }));
    }
    e.times = e.times.filter((t) => t > now - windowMs);
    return e;
  }

  private sweep(now: number) {
    for (const [k, e] of this.hits) if (e.until <= now) this.hits.delete(k);
    // still full of live entries: drop the oldest rather than grow without end
    for (const k of this.hits.keys()) {
      if (this.hits.size < MAX_KEYS) break;
      this.hits.delete(k);
    }
  }

  /** Counts one try against every key, or throws 429 if any of them is used up. */
  private take(rules: { key: string; limit: number }[], windowMs: number) {
    const now = Date.now();
    const entries = rules.map((r) => ({ ...r, e: this.entry(r.key, windowMs, now) }));
    const full = entries.find((r) => r.e.times.length >= r.limit);
    if (full) throw tooMany((full.e.times[0] + windowMs - now) / 1000);
    for (const r of entries) {
      r.e.times.push(now);
      r.e.until = now + windowMs;
    }
  }

  /**
   * Call before checking a password. The try is counted at once, so parallel
   * requests cannot slip past; succeeded() gives it back.
   */
  beforePassword(email: string, address: string) {
    if (!rateLimitEnabled()) return;
    this.take(
      [
        { key: `pw:${email}|${address}`, limit: LOGIN_PER_ADDRESS },
        { key: `pw:${email}`, limit: LOGIN_PER_EMAIL },
      ],
      LOGIN_WINDOW_MS,
    );
  }

  succeeded(email: string, address: string) {
    this.hits.delete(`pw:${email}|${address}`);
    this.hits.get(`pw:${email}`)?.times.pop();
  }

  /** After a password reset the new password must work straight away. */
  forget(email: string) {
    for (const k of this.hits.keys()) if (k === `pw:${email}` || k.startsWith(`pw:${email}|`)) this.hits.delete(k);
  }

  /** Whether another reset email may be sent to this address. Never throws: the caller's answer must not change. */
  mayMailReset(email: string) {
    if (!rateLimitEnabled()) return true;
    try {
      this.take([{ key: `reset:${email}`, limit: RESET_MAILS_PER_HOUR }], 60 * MINUTE);
      return true;
    } catch {
      return false;
    }
  }
}
