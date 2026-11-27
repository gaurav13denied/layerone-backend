import { Injectable, Logger } from '@nestjs/common';

/*
 * The only place that talks to Meta. Checked against developers.facebook.com
 * (November 2026):
 *   POST /<PHONE_NUMBER_ID>/messages            send text or template
 *   GET  /<PHONE_NUMBER_ID>                     read one number
 *   GET  /<WABA_ID>/phone_numbers               numbers of an account
 *   POST /<WABA_ID>/subscribed_apps             webhooks for that account
 *   GET  /<WABA_ID>/subscribed_apps             apps subscribed
 *   GET  /oauth/access_token                    Embedded Signup code -> business token
 *   POST /<PHONE_NUMBER_ID>/register            two-step PIN registration
 *   GET/POST /<WABA_ID>/message_templates       list and create templates
 * Nothing here has run against Meta itself yet: tests use a fake server through
 * WHATSAPP_GRAPH_URL.
 *
 * Tokens travel in the Authorization header only and are never logged.
 */

export const DEFAULT_GRAPH_URL = 'https://graph.facebook.com';
export const DEFAULT_GRAPH_VERSION = 'v27.0';
const TIMEOUT_MS = 10_000;

export const graphUrl = () => (process.env.WHATSAPP_GRAPH_URL?.trim() || DEFAULT_GRAPH_URL).replace(/\/+$/, '');
export const graphVersion = () => process.env.WHATSAPP_GRAPH_VERSION?.trim() || DEFAULT_GRAPH_VERSION;

/** Meta ids are numbers. Checked before they go into a URL path. */
export const META_ID = /^\d{5,32}$/;

/** "The token is no good any more": expired, revoked, or the permission was removed. */
const AUTH_CODES = new Set([0, 3, 10, 190, 131005]);

/** Plain-language help for the error codes a farm is likely to meet (Meta's Cloud API error code page). */
const HELP: Record<number, string> = {
  190: 'The access token has expired or was revoked. Connect again with a new token.',
  0: 'Meta could not check the access token. Connect again with a new token.',
  3: 'This token does not have the permission this needs.',
  10: 'The permission for this was not granted, or has been removed.',
  100: 'Meta did not accept one of the values (check the ids).',
  131005: 'The permission for this was not granted, or has been removed.',
  131026: 'The message could not be delivered. The number may not be on WhatsApp.',
  131031: 'Meta has restricted this account, or the two-step PIN did not match.',
  131042: 'Meta reports a payment problem. Add or fix the payment method in WhatsApp Manager.',
  131047: 'More than 24 hours since this person last wrote: only an approved template can be sent.',
  131056: 'Too many messages to this person in a short time. Try again later.',
  130429: 'Meta’s sending limit was reached. Try again in a few minutes.',
  80007: 'Meta’s limit for this account was reached. Try again later.',
  132000: 'The template needs a different number of values.',
  132001: 'The template does not exist in this language or is not approved yet.',
  132012: 'A template value was in the wrong format.',
  132015: 'Meta has paused this template because of low quality.',
  133005: 'The two-step verification PIN is wrong. Enter the PIN already set on this number.',
  133006: 'The phone number must be verified in WhatsApp Manager before it can be registered.',
  133008: 'Too many wrong PIN attempts. Wait before trying again.',
  133009: 'The PIN was entered too quickly. Wait a moment and try again.',
  133010: 'This phone number is not registered for the Cloud API yet. Register it with a two-step PIN.',
  133015: 'The number was recently deleted. Wait a few minutes and try again.',
  133016: 'Too many registration attempts for this number. Meta blocks it for up to 72 hours.',
};

export class GraphError extends Error {
  constructor(
    message: string,
    /** Meta's error code; null when there was no answer from Meta at all. */
    readonly code: number | null,
    readonly httpStatus: number,
  ) {
    super(message);
  }
  /** The stored token no longer works. */
  get isAuth() {
    if (this.code !== null) return AUTH_CODES.has(this.code) || (this.code >= 200 && this.code <= 299);
    return this.httpStatus === 401;
  }
  /** No usable answer: Meta may or may not have acted. */
  get isUnknownOutcome() {
    return this.code === null && (this.httpStatus === 0 || this.httpStatus >= 500);
  }
}

export interface PhoneInfo {
  id: string;
  display_phone_number?: string;
  verified_name?: string;
  quality_rating?: string;
  code_verification_status?: string;
}
export interface MetaTemplate {
  id?: string;
  name: string;
  language: string;
  status?: string;
  category?: string;
}

interface CallInit {
  method?: 'GET' | 'POST';
  token?: string;
  query?: Record<string, string>;
  body?: unknown;
}

@Injectable()
export class GraphClient {
  private readonly log = new Logger('WhatsAppGraph');

  private async call<T>(path: string, init: CallInit): Promise<T> {
    const url = new URL(`${graphUrl()}/${graphVersion()}/${path}`);
    for (const [k, v] of Object.entries(init.query ?? {})) url.searchParams.set(k, v);
    const headers: Record<string, string> = {};
    if (init.token) headers.Authorization = `Bearer ${init.token}`;
    if (init.body !== undefined) headers['Content-Type'] = 'application/json';
    // Secrets that must never come back out in a message, whatever the other side echoes.
    const secrets = [init.token, init.query?.client_secret, init.query?.code].filter((s): s is string => !!s);
    const clean = (s: string) => secrets.reduce((out, secret) => out.split(secret).join('[hidden]'), s).slice(0, 400);

    let res: Response;
    try {
      res = await fetch(url, {
        method: init.method ?? 'GET',
        headers,
        body: init.body === undefined ? undefined : JSON.stringify(init.body),
        signal: AbortSignal.timeout(TIMEOUT_MS),
        // a redirect would carry the Authorization header somewhere else
        redirect: 'error',
      });
    } catch (e) {
      const why = (e as Error).name === 'TimeoutError' ? 'it did not answer in time' : 'it could not be reached';
      this.log.warn(`Meta call ${init.method ?? 'GET'} /${path.split('/').pop()}: ${why}`);
      throw new GraphError(`Meta could not be reached: ${why}. Try again.`, null, 0);
    }
    const data = (await res.json().catch(() => null)) as
      | (T & { error?: { message?: string; code?: number; error_data?: { details?: string } } })
      | null;
    if (!res.ok || !data || data.error) {
      const err = data?.error;
      const code = typeof err?.code === 'number' ? err.code : null;
      const said = [err?.message, err?.error_data?.details].filter(Boolean).join(' – ');
      const help = code !== null ? HELP[code] : undefined;
      const text = [help, said ? `Meta said: ${clean(said)}` : `Meta answered with status ${res.status}`, code !== null ? `(code ${code})` : '']
        .filter(Boolean)
        .join(' ');
      throw new GraphError(text, code, res.status);
    }
    return data;
  }

  phone(phoneNumberId: string, token: string) {
    return this.call<PhoneInfo>(phoneNumberId, {
      token,
      query: { fields: 'id,display_phone_number,verified_name,quality_rating,code_verification_status' },
    });
  }

  /** Every number of the account (up to 1,000). Pages by cursor, never by following Meta's `next` URL. */
  async wabaPhones(wabaId: string, token: string): Promise<PhoneInfo[]> {
    const out: PhoneInfo[] = [];
    let after = '';
    for (let page = 0; page < 10; page++) {
      const res = await this.call<{ data?: PhoneInfo[]; paging?: { cursors?: { after?: string }; next?: string } }>(
        `${wabaId}/phone_numbers`,
        { token, query: { limit: '100', ...(after ? { after } : {}) } },
      );
      out.push(...(res.data ?? []));
      after = res.paging?.next ? (res.paging.cursors?.after ?? '') : '';
      if (!after) break;
    }
    return out;
  }

  async subscribeApp(wabaId: string, token: string) {
    const res = await this.call<{ success?: boolean }>(`${wabaId}/subscribed_apps`, { method: 'POST', token });
    if (res.success !== true) throw new GraphError('Meta did not confirm the webhook subscription.', null, 200);
  }

  /** The ids of the apps subscribed to the account. */
  async subscribedAppIds(wabaId: string, token: string): Promise<string[]> {
    const res = await this.call<{ data?: { id?: string; whatsapp_business_api_data?: { id?: string } }[] }>(`${wabaId}/subscribed_apps`, { token });
    return (res.data ?? []).map((a) => String(a.whatsapp_business_api_data?.id ?? a.id ?? '')).filter(Boolean);
  }

  /** Embedded Signup: the one-time code (5 minutes) for the customer's business token. */
  async exchangeCode(appId: string, appSecret: string, code: string): Promise<string> {
    const res = await this.call<{ access_token?: string }>('oauth/access_token', {
      query: { client_id: appId, client_secret: appSecret, code },
    });
    if (!res.access_token) throw new GraphError('Meta did not return an access token.', null, 200);
    return res.access_token;
  }

  async register(phoneNumberId: string, token: string, pin: string) {
    const res = await this.call<{ success?: boolean }>(`${phoneNumberId}/register`, {
      method: 'POST',
      token,
      body: { messaging_product: 'whatsapp', pin },
    });
    if (res.success !== true) throw new GraphError('Meta did not confirm the registration.', null, 200);
  }

  /** Returns WhatsApp's message id. Accepted by Meta is not delivered: status webhooks say that. */
  async send(phoneNumberId: string, token: string, message: Record<string, unknown>): Promise<string> {
    const res = await this.call<{ messages?: { id?: string }[] }>(`${phoneNumberId}/messages`, {
      method: 'POST',
      token,
      body: { messaging_product: 'whatsapp', recipient_type: 'individual', ...message },
    });
    const id = res.messages?.[0]?.id;
    if (!id) throw new GraphError('Meta did not return a message id, so it is not known whether the message was accepted.', null, 502);
    return id;
  }

  async templates(wabaId: string, token: string): Promise<MetaTemplate[]> {
    const out: MetaTemplate[] = [];
    let after = '';
    for (let page = 0; page < 10; page++) {
      const res = await this.call<{ data?: MetaTemplate[]; paging?: { cursors?: { after?: string }; next?: string } }>(
        `${wabaId}/message_templates`,
        { token, query: { fields: 'id,name,language,status,category', limit: '100', ...(after ? { after } : {}) } },
      );
      out.push(...(res.data ?? []));
      after = res.paging?.next ? (res.paging.cursors?.after ?? '') : '';
      if (!after) break;
    }
    return out;
  }

  createTemplate(wabaId: string, token: string, template: Record<string, unknown>) {
    return this.call<{ id?: string; status?: string; category?: string }>(`${wabaId}/message_templates`, {
      method: 'POST',
      token,
      body: template,
    });
  }
}
