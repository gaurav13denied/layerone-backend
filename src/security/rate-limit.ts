import { type ExecutionContext, HttpException, HttpStatus, Injectable } from '@nestjs/common';
import { ThrottlerGuard, type ThrottlerLimitDetail, type ThrottlerModuleOptions } from '@nestjs/throttler';
import { createHash } from 'node:crypto';
import { type RequestLike, clientAddresses } from './client-ip.js';

/*
 * Rate limits, all in one table (counts are kept in memory: one API instance).
 * Every route has two counters, see client-ip.ts:
 *   client - per person (or per connector key): the real limit
 *   peer   - per address the caller cannot choose: a ceiling for forged identities
 * Each route is counted separately.
 */

/** On unless RATE_LIMIT_ENABLED=false. Under tests it is off unless set to true. */
export function rateLimitEnabled() {
  const flag = process.env.RATE_LIMIT_ENABLED?.trim().toLowerCase();
  if (flag === 'true') return true;
  if (flag === 'false') return false;
  return process.env.NODE_ENV !== 'test' && !process.env.VITEST;
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

export interface Rule {
  limit: number;
  peer: number;
  ttl: number;
  /** Count connector programs by their key, not their address. */
  byConnectorKey?: boolean;
}

/** Everything not listed. Screens poll every 20-60 s, so this is far above real use. */
const DEFAULT: Rule = { limit: 600, peer: 6000, ttl: MINUTE };
/** The connector posts every 15 s for every printer account it watches. */
const CONNECTOR: Rule = { limit: 1200, peer: 3000, ttl: MINUTE, byConnectorKey: true };

/**
 * Keyed by "ControllerClass.method", so spelling tricks in the URL (capitals,
 * trailing slash) cannot dodge a rule. Renaming one of these drops it to the
 * default; test/auth-security.e2e-spec.ts checks the important ones.
 */
const RULES: Record<string, Rule> = {
  'AuthController.login': { limit: 20, peer: 200, ttl: 10 * MINUTE },
  'AuthController.register': { limit: 5, peer: 60, ttl: HOUR },
  'AuthController.forgotPassword': { limit: 5, peer: 60, ttl: 15 * MINUTE },
  'AuthController.resetPassword': { limit: 10, peer: 100, ttl: 15 * MINUTE },
  'AuthController.inviteInfo': { limit: 20, peer: 200, ttl: 15 * MINUTE },
  'AuthController.acceptInvite': { limit: 10, peer: 100, ttl: 15 * MINUTE },
  'AuthController.verifyEmail': { limit: 20, peer: 200, ttl: 15 * MINUTE },
  'AuthController.resendVerification': { limit: 5, peer: 100, ttl: HOUR },
  'AuthController.changePassword': { limit: 10, peer: 200, ttl: 15 * MINUTE },
  'UsersController.invite': { limit: 40, peer: 200, ttl: HOUR },
  'UsersController.resendInvite': { limit: 40, peer: 200, ttl: HOUR },
  'LeadsController.create': { limit: 5, peer: 100, ttl: 10 * MINUTE },
  'BambuController.login': { limit: 10, peer: 100, ttl: 15 * MINUTE },
  'PrintersController.sync': CONNECTOR,
  'PrintersController.connectorAccounts': CONNECTOR,
};

export const ruleFor = (ctx: ExecutionContext): Rule =>
  RULES[`${ctx.getClass().name}.${ctx.getHandler().name}`] ?? DEFAULT;

/**
 * The website passes file uploads through without adding the visitor's address
 * (see frontend/src/proxy.ts), so they arrive from the proxy's own address.
 * They are counted apart: otherwise anyone could send "uploads" to the sign-in
 * route and use up the allowance of everyone arriving through the website.
 */
function addressKey(req: RequestLike, which: 'client' | 'peer') {
  const found = clientAddresses(req);
  const upload =
    !found.verified &&
    !!process.env.PROXY_SHARED_SECRET &&
    String(req.headers['content-type'] ?? '').trim().toLowerCase().startsWith('multipart/form-data');
  return upload ? `upload:${found[which]}` : found[which];
}

function clientKey(req: Record<string, any>, ctx: ExecutionContext) {
  if (ruleFor(ctx).byConnectorKey) {
    const key = (req as RequestLike).headers['x-connector-key'];
    if (typeof key === 'string' && key) return `key:${createHash('sha256').update(key).digest('hex')}`;
  }
  return addressKey(req as RequestLike, 'client');
}

export function waitText(seconds: number) {
  if (seconds < 90) {
    const s = Math.max(1, Math.ceil(seconds));
    return `${s} second${s === 1 ? '' : 's'}`;
  }
  return `${Math.ceil(seconds / 60)} minutes`;
}

export const tooMany = (seconds: number) =>
  new HttpException(`Too many attempts. Please wait ${waitText(seconds)} and try again.`, HttpStatus.TOO_MANY_REQUESTS);

export const throttlerOptions: ThrottlerModuleOptions = {
  skipIf: (ctx) => !rateLimitEnabled() || ctx.getClass().name === 'AppController',
  setHeaders: false,
  // "client" is listed first on purpose: someone already stopped by their own
  // limit must not go on using up the shared ceiling.
  throttlers: [
    { name: 'client', limit: (c) => ruleFor(c).limit, ttl: (c) => ruleFor(c).ttl, getTracker: clientKey },
    {
      name: 'peer',
      limit: (c) => ruleFor(c).peer,
      ttl: (c) => ruleFor(c).ttl,
      getTracker: (req) => addressKey(req as RequestLike, 'peer'),
    },
  ],
};

@Injectable()
export class RateLimitGuard extends ThrottlerGuard {
  protected async throwThrottlingException(ctx: ExecutionContext, detail: ThrottlerLimitDetail): Promise<void> {
    const seconds = Math.max(1, detail.timeToBlockExpire);
    ctx.switchToHttp().getResponse().setHeader('Retry-After', String(seconds));
    throw tooMany(seconds);
  }
}
