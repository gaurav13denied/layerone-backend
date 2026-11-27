import { normalizeIp } from '@nestjs/throttler';
import { timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';

/*
 * Whose request is this? The API is reached two ways:
 *   direct:  caller -> Render edge -> API            (connector, webhooks, calendar apps, API clients)
 *   website: browser -> Vercel -> Render edge -> API (the /api rewrite)
 *
 * X-Forwarded-For cannot simply be believed: a direct caller can put anything
 * in it and Render's edge only appends to it.
 *
 *  - "edge" is the address Render's edge itself saw connecting. In production it
 *    is read from CF-Connecting-IP (Render's edge is Cloudflare, which
 *    overwrites that header). A caller cannot choose it. For website traffic it
 *    is a Vercel address, shared by many people.
 *  - With PROXY_SHARED_SECRET set (same value on Vercel and Render), the
 *    website adds the visitor's address and the secret (frontend/src/proxy.ts).
 *    Only then is a forwarded visitor address believed; everything else is
 *    limited by its edge address. This closes X-Forwarded-For spoofing.
 *  - Without the secret there is no way to tell Vercel from a forger, so the
 *    first X-Forwarded-For entry is only a CLAIM: it drives the strict per-person
 *    limit, and a second ceiling keyed on the edge address (which cannot be
 *    forged) bounds anyone who invents a new claim for every request.
 */

export const PROXY_SECRET_HEADER = 'x-lo-proxy-secret';
export const PROXY_CLIENT_HEADER = 'x-lo-client-ip';

export interface RequestLike {
  headers: Record<string, string | string[] | undefined>;
  ip?: string;
  socket?: { remoteAddress?: string };
}

export interface ClientAddresses {
  /** The person or program, as well as we can know it. */
  client: string;
  /** For the ceiling: never chosen by the caller. */
  peer: string;
  /** True when the website proved itself with the shared secret. */
  verified: boolean;
}

const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);

function address(v: string | undefined): string | undefined {
  const s = v?.trim();
  // IPv6 callers are grouped by /64 so one machine cannot rotate through its own range
  return s && isIP(s) ? normalizeIp(s, 64) : undefined;
}

function sameSecret(given: string | undefined, secret: string) {
  const a = Buffer.from(given ?? '');
  const b = Buffer.from(secret);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** The header the hosting edge sets with the connecting address; '' = use req.ip. */
export function clientIpHeader() {
  return (process.env.CLIENT_IP_HEADER ?? (process.env.NODE_ENV === 'production' ? 'cf-connecting-ip' : ''))
    .trim()
    .toLowerCase();
}

export function clientAddresses(req: RequestLike): ClientAddresses {
  const header = clientIpHeader();
  const edge =
    (header ? address(one(req.headers[header])) : undefined) ??
    address(req.ip) ??
    address(req.socket?.remoteAddress) ??
    'unknown';

  const secret = process.env.PROXY_SHARED_SECRET;
  if (secret) {
    if (sameSecret(one(req.headers[PROXY_SECRET_HEADER]), secret)) {
      const visitor = address(one(req.headers[PROXY_CLIENT_HEADER]));
      if (visitor) return { client: visitor, peer: visitor, verified: true };
    }
    return { client: edge, peer: edge, verified: false };
  }
  const claimed = address(one(req.headers['x-forwarded-for'])?.split(',')[0]);
  return { client: claimed ?? edge, peer: edge, verified: false };
}
