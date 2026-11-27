import { createHmac, timingSafeEqual } from 'node:crypto';

export type SignatureCheck = 'ok' | 'no_secret' | 'no_signature' | 'bad_signature';

/**
 * Checks Meta's `X-Hub-Signature-256` header: "sha256=" + HMAC-SHA256 of the
 * RAW request body, keyed with the app secret. The raw bytes matter: Meta
 * escapes unicode and slashes its own way, so re-serialising the parsed JSON
 * does not give the same bytes.
 *
 * Pure: the secret is passed in. With no secret configured nothing verifies.
 */
export function checkSignature(
  rawBody: Buffer | string | undefined | null,
  header: string | undefined | null,
  appSecret: string | undefined | null,
): SignatureCheck {
  if (!appSecret) return 'no_secret';
  if (!header || rawBody === undefined || rawBody === null) return 'no_signature';
  const m = /^sha256=([0-9a-f]{64})$/i.exec(header.trim());
  if (!m) return 'bad_signature';
  const expected = createHmac('sha256', appSecret).update(rawBody).digest();
  const given = Buffer.from(m[1], 'hex');
  return given.length === expected.length && timingSafeEqual(given, expected) ? 'ok' : 'bad_signature';
}

/** The header value Meta would send for this body. Used by tests and by nothing else. */
export function signBody(rawBody: Buffer | string, appSecret: string): string {
  return `sha256=${createHmac('sha256', appSecret).update(rawBody).digest('hex')}`;
}

/** Constant-time comparison of the webhook verify token; false when none is configured. */
export function verifyTokenMatches(given: string | undefined | null, configured: string | undefined | null): boolean {
  if (!configured || !given) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(configured);
  return a.length === b.length && timingSafeEqual(a, b);
}
