/*
 * The website's session lives in an httpOnly cookie that page scripts cannot
 * read. The website calls the API through its own /api path (a rewrite), so the
 * cookie is first-party. API clients keep using "Authorization: Bearer".
 *
 * Because a browser attaches cookies by itself, a cookie-authenticated request
 * that changes something must also prove it came from our own pages (CSRF):
 *   1. the X-Requested-With header, which another site cannot add without a CORS
 *      preflight that we do not grant, and
 *   2. if the browser sent an Origin, it must be ours.
 */

export const SESSION_COOKIE = 'lo_session';
export const CSRF_HEADER = 'x-requested-with';
export const CSRF_VALUE = 'layerone';

interface Req {
  method?: string;
  headers: Record<string, string | string[] | undefined>;
}

/** The parts of an Express response used here. */
export interface CookieResponse {
  cookie(name: string, value: string, options: object): unknown;
  clearCookie(name: string, options: object): unknown;
}

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);

function origin(url: string): string | null {
  try {
    return new URL(url.trim()).origin;
  } catch {
    return null;
  }
}

/** The website addresses this API trusts (FRONTEND_URL, comma separated, plus APP_URL). */
export function allowedOrigins(): string[] {
  const list = [...(process.env.FRONTEND_URL ?? 'http://localhost:3000').split(','), process.env.APP_URL ?? ''];
  return [...new Set(list.map(origin).filter((o): o is string => !!o && o !== 'null'))];
}

/** True when the request was made by our own pages (or by a non-browser that says so). */
export function fromOurApp(req: Req): boolean {
  if (one(req.headers[CSRF_HEADER]) !== CSRF_VALUE) return false;
  // Sec-Fetch-Site is set by the browser itself and page scripts cannot fake it:
  // it covers website addresses FRONTEND_URL does not list (second domain, preview)
  if (one(req.headers['sec-fetch-site']) === 'same-origin') return true;
  const from = one(req.headers.origin);
  return from === undefined || allowedOrigins().includes(from);
}

export const passesCsrf = (req: Req) => SAFE_METHODS.has((req.method ?? 'GET').toUpperCase()) || fromOurApp(req);

export function readSessionCookie(req: Req): string | undefined {
  for (const part of (one(req.headers.cookie) ?? '').split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0 && part.slice(0, eq).trim() === SESSION_COOKIE) return part.slice(eq + 1).trim() || undefined;
  }
  return undefined;
}

const options = () => ({
  httpOnly: true,
  secure: process.env.NODE_ENV === 'production',
  sameSite: 'lax' as const,
  path: '/',
});

/** The cookie lasts exactly as long as the token inside it. */
export function setSessionCookie(res: CookieResponse, token: string) {
  const payload = JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8') || '{}') as { exp?: number };
  res.cookie(SESSION_COOKIE, token, {
    ...options(),
    ...(payload.exp ? { expires: new Date(payload.exp * 1000) } : {}),
  });
}

export function clearSessionCookie(res: CookieResponse) {
  res.clearCookie(SESSION_COOKIE, options());
}
