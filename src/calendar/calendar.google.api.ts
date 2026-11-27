/**
 * The few Google calls this app makes. Endpoints and parameters follow
 * Google's OAuth "web server" guide and the Calendar API v3 reference.
 * Nothing here logs or returns a token.
 */
export const GOOGLE_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
export const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
export const GOOGLE_REVOKE_URL = 'https://oauth2.googleapis.com/revoke';
export const GOOGLE_API = 'https://www.googleapis.com/calendar/v3';
/** The narrowest scope that works: only calendars this app made itself. */
export const GOOGLE_SCOPE = 'https://www.googleapis.com/auth/calendar.app.created';

export const googleClient = () => ({
  id: process.env.GOOGLE_CLIENT_ID?.trim() ?? '',
  secret: process.env.GOOGLE_CLIENT_SECRET?.trim() ?? '',
});
export const googleConfigured = () => {
  const { id, secret } = googleClient();
  return !!(id && secret && process.env.TOKEN_ENC_KEY);
};

/** Where Google sends the browser back. Never taken from request headers, which a caller controls. */
export function googleRedirectUri() {
  const base = (process.env.APP_URL || process.env.FRONTEND_URL?.split(',')[0] || 'http://localhost:3000')
    .trim()
    .replace(/\/+$/, '');
  return `${base}/app/calendar/google`;
}

export class GoogleError extends Error {
  constructor(
    message: string,
    /** 0 when Google could not be reached. */
    readonly status: number,
    /** Google's machine-readable code, e.g. "invalid_grant". */
    readonly code = '',
  ) {
    super(message);
  }
}

async function call(url: string, init: RequestInit): Promise<Record<string, unknown>> {
  let res: Response;
  try {
    res = await fetch(url, { ...init, signal: AbortSignal.timeout(15_000) });
  } catch {
    throw new GoogleError('Google could not be reached', 0);
  }
  const text = await res.text().catch(() => '');
  let data: Record<string, unknown> = {};
  try {
    data = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    /* an HTML error page: the status says enough */
  }
  if (!res.ok) {
    const err = data.error as string | { message?: string; status?: string } | undefined;
    const code = typeof err === 'string' ? err : (err?.status ?? '');
    const detail = typeof err === 'string' ? String(data.error_description ?? err) : (err?.message ?? '');
    throw new GoogleError(`Google replied ${res.status}${detail ? `: ${detail.slice(0, 200)}` : ''}`, res.status, code);
  }
  return data;
}

const form = (fields: Record<string, string>): RequestInit => ({
  method: 'POST',
  headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams(fields).toString(),
});

export function authorizeUrl(state: string) {
  return `${GOOGLE_AUTH_URL}?${new URLSearchParams({
    client_id: googleClient().id,
    redirect_uri: googleRedirectUri(),
    response_type: 'code',
    scope: GOOGLE_SCOPE,
    // both are needed to be sure a refresh token comes back, also on a second connect
    access_type: 'offline',
    prompt: 'consent',
    state,
  })}`;
}

export async function exchangeCode(code: string) {
  const { id, secret } = googleClient();
  const data = await call(
    GOOGLE_TOKEN_URL,
    form({ code, client_id: id, client_secret: secret, redirect_uri: googleRedirectUri(), grant_type: 'authorization_code' }),
  );
  return {
    accessToken: String(data.access_token ?? ''),
    refreshToken: String(data.refresh_token ?? ''),
    expiresIn: Number(data.expires_in) || 3600,
    scopes: String(data.scope ?? '').split(' ').filter(Boolean),
  };
}

export async function refreshAccess(refreshToken: string) {
  const { id, secret } = googleClient();
  const data = await call(
    GOOGLE_TOKEN_URL,
    form({ client_id: id, client_secret: secret, refresh_token: refreshToken, grant_type: 'refresh_token' }),
  );
  return { accessToken: String(data.access_token ?? ''), expiresIn: Number(data.expires_in) || 3600 };
}

export const revokeToken = (token: string) => call(GOOGLE_REVOKE_URL, form({ token }));

function api(accessToken: string, method: string, path: string, body?: unknown) {
  return call(`${GOOGLE_API}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${accessToken}`,
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
}

const events = (calendarId: string) => `/calendars/${encodeURIComponent(calendarId)}/events`;

export const createCalendar = async (token: string, summary: string, timeZone: string) =>
  String((await api(token, 'POST', '/calendars', { summary, timeZone })).id ?? '');
export const insertEvent = (token: string, calendarId: string, id: string, body: object) =>
  api(token, 'POST', events(calendarId), { id, ...body });
export const patchEvent = (token: string, calendarId: string, id: string, body: object) =>
  api(token, 'PATCH', `${events(calendarId)}/${id}`, body);
export const deleteEvent = (token: string, calendarId: string, id: string) =>
  api(token, 'DELETE', `${events(calendarId)}/${id}`);
