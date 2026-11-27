/**
 * What goes into the audit log, decided without a database or a clock.
 *
 * SECURITY: this is an allow-list. A request field reaches the log only when
 * its name is written down below; anything else (including every field added
 * later) is left out. Values are kept only for the few harmless fields in
 * VALUE_FIELDS. Passwords, tokens, keys, codes, file bytes and message text
 * are never copied.
 */

/** Fields whose short value helps a person read the log. */
const VALUE_FIELDS = new Set([
  'name', 'farmName', 'label', 'ref', 'poNumber', 'status', 'state', 'role', 'active', 'type', 'defaultOrderType',
  'paymentTermsDays', 'orderDate', 'dueDate', 'shippedOn', 'date', 'qty', 'pieces', 'good', 'bad', 'badReason', 'reason',
  'result', 'stoppedAtPct', 'locked', 'plates', 'modules', 'plan', 'model', 'brand', 'hasAMS', 'variant', 'courier', 'mode',
  'amount', 'tdsDeducted', 'percent', 'kg', 'duplicates', 'week', 'deliveryDays', 'packingBufferDays', 'opensAt', 'closesAt',
  'dueDateDefaultDays', 'billPrefix', 'defaultGstRate', 'dueSoonDays', 'harvestWaitMinutes', 'piecesPerPlate',
  'minutesPerPlate', 'gramsPerPiece', 'minimum', 'count', 'connection', 'material', 'colour', 'countedKg', 'spoolKg', 'kind',
  'minStock', 'pinned', 'autoApprove', 'autoReply', 'coexistence',
]);

/** Fields recorded by name only: "that it changed" matters, the content is private or long. */
const NAME_FIELDS = new Set([
  'email', 'phone', 'notes', 'note', 'legalName', 'gstin', 'billingAddress', 'shippingAddresses', 'address', 'city', 'lines',
  'variants', 'aliases', 'tags', 'source', 'bankDetails', 'upi', 'hsn', 'clientId', 'itemId', 'printerId', 'accountId',
  'locationId', 'location', 'orderLineId', 'orderId', 'awb', 'prices', 'ids', 'small', 'bulk', 'rate', 'extraLabel',
  'extraAmount', 'jobName', 'filamentLine', 'multiColour', 'needsAMS', 'allowedModels', 'whatsappOptIn',
  'receivesUpdates', 'receivesBills', 'removeLineIds', 'whatsappTag', 'title', 'text', 'ownerId', 'supplierId', 'invoiceNo',
  'listingId', 'channelId', 'externalId', 'sku', 'price', 'pricePerKg', 'total', 'lineId',
]);

/** Any password field is reported as just "password": no value, no hint which one. */
const PASSWORD_FIELD = /pass(word)?$|^pass|password/i;

/** On these areas only the values in SENSITIVE_VALUES are ever kept; on sign-in routes (`account`), none. */
const SENSITIVE_AREAS = new Set(['account', 'team', 'platform', 'printers', 'settings', 'calendar', 'whatsapp', 'files', 'connections']);
const SENSITIVE_VALUES = new Set(['name', 'farmName', 'label', 'role', 'active', 'status', 'state', 'modules', 'plan', 'connection', 'model', 'brand', 'hasAMS', 'autoApprove', 'autoReply', 'coexistence']);

const MAX_VALUE = 80;
const MAX_FIELDS = 24;

export interface Change {
  field: string;
  /** Left out when only the field name is safe to keep. */
  value?: string;
}

/** Text that has the shape of a credential is dropped even from an allowed field. */
export function looksSecret(s: string): boolean {
  if (/(^|\s)(lo_|sk-|sk_|ghp_|xox[abp]-|AKIA)[A-Za-z0-9_-]{8,}/.test(s)) return true;
  if (/eyJ[A-Za-z0-9_-]{8,}\./.test(s)) return true; // JWT
  if (/bearer\s+\S{8,}/i.test(s)) return true;
  if (/(password|passwd|secret|token|api[ _-]?key|otp)\s*[:=]/i.test(s)) return true;
  // a long unbroken run mixing letters and digits: a key, not a name
  return s.split(/\s+/).some((w) => w.length >= 32 && /[A-Za-z]/.test(w) && /\d/.test(w));
}

/** A short, single-line, non-secret form of a value; undefined when it should not be kept. */
export function safeText(v: unknown): string | undefined {
  if (typeof v === 'boolean') return v ? 'yes' : 'no';
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : undefined;
  if (Array.isArray(v)) {
    if (v.length > 20 || !v.every((x) => typeof x === 'string')) return undefined;
    return safeText(v.join(', '));
  }
  if (typeof v !== 'string') return undefined;
  const s = v.replace(/\p{Cc}+/gu, ' ').trim();
  if (!s || looksSecret(s)) return undefined;
  return s.length > MAX_VALUE ? `${s.slice(0, MAX_VALUE - 1)}…` : s;
}

/** The safe summary of a request body. */
export function summarize(area: string, body: unknown): Change[] {
  if (!body || typeof body !== 'object' || Array.isArray(body) || Buffer.isBuffer(body)) return [];
  const sensitive = SENSITIVE_AREAS.has(area);
  const out = new Map<string, Change>();
  for (const [key, raw] of Object.entries(body as Record<string, unknown>)) {
    if (out.size >= MAX_FIELDS) break;
    if (raw === undefined) continue;
    if (PASSWORD_FIELD.test(key)) {
      out.set('password', { field: 'password' });
      continue;
    }
    const valued = VALUE_FIELDS.has(key);
    if (!valued && !NAME_FIELDS.has(key)) continue;
    const mayKeep = valued && area !== 'account' && (!sensitive || SENSITIVE_VALUES.has(key));
    const value = mayKeep ? safeText(raw) : undefined;
    out.set(key, value === undefined ? { field: key } : { field: key, value });
  }
  return [...out.values()];
}

/* ---------- area ---------- */

export const AREA_LABELS: Record<string, string> = {
  crm: 'Clients & items', orders: 'Orders', delivery: 'Stock & delivery', billing: 'Billing', filament: 'Filament',
  plan: 'Weekly plan', printing: 'Printing', printers: 'Printers', calendar: 'Printer calendar', online: 'Online orders',
  whatsapp: 'WhatsApp', settings: 'Settings', team: 'Team', account: 'Account', platform: 'Platform support',
  notifications: 'Notifications', import: 'Import', reports: 'Reports', files: 'Files', other: 'Other',
};

const AREA_OF: Record<string, string> = {
  clients: 'crm', contacts: 'crm', items: 'crm', crm: 'crm', followups: 'crm', 'follow-ups': 'crm', 'client-notes': 'crm', activities: 'crm',
  orders: 'orders', 'order-lines': 'orders', harvests: 'orders', parcels: 'delivery', delivery: 'delivery', stock: 'delivery',
  bills: 'billing', prices: 'billing', payments: 'billing', billing: 'billing', statements: 'billing',
  filament: 'filament', plan: 'plan', printing: 'printing', printers: 'printers', 'printer-accounts': 'printers',
  connectors: 'printers', calendar: 'calendar', shop: 'online', whatsapp: 'whatsapp', settings: 'settings',
  users: 'team', team: 'team', auth: 'account', account: 'account', admin: 'platform', notifications: 'notifications',
  import: 'import', reports: 'reports', files: 'files',
};

/** "/api/orders/:id/cancel" -> "/orders/:id/cancel" */
export const routeOf = (pattern: string) => pattern.replace(/^\/api(?=\/|$)/, '') || '/';
export const areaOf = (route: string) => AREA_OF[route.split('/')[1] ?? ''] ?? 'other';

/**
 * Not changes made by a person: machine calls (connector, webhooks), POSTs
 * that only read (checks and previews) and keeping a session alive.
 */
export function isExcluded(route: string): boolean {
  const parts = route.split('/').filter(Boolean);
  if (parts[0] === 'connector' || parts[0] === 'audit' || parts.includes('webhook') || parts[0] === 'leads') return true;
  const last = parts.at(-1) ?? '';
  if (last === 'check' || last === 'preview') return true;
  return parts[0] === 'auth' && last === 'refresh';
}

/* ---------- the sentence ---------- */

/** "METHOD /route" -> [what was done, to what]. */
const PHRASES: Record<string, [string, string]> = {
  'POST /clients': ['added', 'client'],
  'PATCH /clients/:id': ['changed', 'client'],
  'POST /clients/:id/contacts': ['added', 'contact'],
  'PATCH /contacts/:id': ['changed', 'contact'],
  'DELETE /contacts/:id': ['removed', 'a contact'],
  'POST /items': ['added', 'item'],
  'PATCH /items/:id': ['changed', 'item'],
  'POST /orders': ['created', 'order'],
  'PATCH /orders/:id': ['changed', 'order'],
  'POST /orders/:id/cancel': ['cancelled', 'order'],
  'POST /orders/:id/short-close': ['short-closed', 'order'],
  'POST /orders/:id/reopen': ['reopened', 'order'],
  'POST /order-lines/:id/harvests': ['recorded printed pieces on', 'an order line'],
  'DELETE /harvests/:id': ['removed', 'a printed-pieces record'],
  'POST /parcels': ['logged', 'a parcel'],
  'PATCH /parcels/:id': ['changed', 'a parcel'],
  'POST /parcels/:id/status': ['updated the delivery status of', 'a parcel'],
  'POST /parcels/:id/message-sent': ['marked the shipped message sent for', 'a parcel'],
  'POST /parcels/:id/refresh-tracking': ['refreshed the tracking of', 'a parcel'],
  'DELETE /parcels/:id': ['removed', 'a parcel'],
  'POST /bills/for-parcel/:parcelId': ['made', 'bill'],
  'PATCH /bills/:id': ['changed', 'bill'],
  'POST /bills/:id/missing-prices': ['added missing prices to', 'bill'],
  'POST /bills/:id/sent': ['marked as sent', 'bill'],
  'POST /bills/:id/cancel': ['cancelled', 'bill'],
  'PUT /prices': ['set', 'a price'],
  'PATCH /prices/:id': ['changed', 'a price'],
  'POST /prices/adjust': ['adjusted', 'prices'],
  'POST /prices/import': ['imported', 'prices'],
  'POST /payments': ['recorded', 'a payment'],
  'DELETE /payments/:id': ['removed', 'a payment'],
  'POST /plan/generate': ['generated', 'a draft weekly plan'],
  'POST /plan/weeks/:id/publish': ['published', 'the weekly plan'],
  'DELETE /plan/weeks/:id': ['discarded', 'a draft plan'],
  'PATCH /plan/rows/:id': ['changed', 'a plan row'],
  'PUT /plan/profiles': ['saved', 'a print profile'],
  'POST /printing/job-links': ['linked', 'a file name to an item'],
  'POST /printing/jobs/:id/harvest': ['confirmed', 'a harvest'],
  'POST /printing/jobs/:id/failure': ['noted why', 'a print failed'],
  'POST /printing/jobs/:id/result': ['set the result of', 'a print job'],
  'POST /printing/review/done': ['marked', 'the weekly review done'],
  'POST /printers': ['added', 'printer'],
  'PATCH /printers/:id': ['changed', 'printer'],
  'POST /printers/:id/state': ['updated the state of', 'a printer'],
  'DELETE /printers/:id': ['removed', 'a printer'],
  'POST /printer-accounts': ['added', 'a printer account'],
  'PATCH /printer-accounts/:id': ['changed', 'a printer account'],
  'DELETE /printer-accounts/:id': ['removed', 'a printer account and its printers'],
  'POST /printer-accounts/bambu/login': ['connected', 'a Bambu account'],
  'POST /printer-accounts/:id/sync': ['refreshed', 'a printer account'],
  'POST /connectors': ['created', 'a connector key'],
  'DELETE /connectors/:id': ['removed', 'a connector'],
  'PATCH /calendar/settings': ['changed', 'the calendar settings'],
  'POST /calendar/feed-token': ['made a new', 'calendar subscribe link'],
  'DELETE /calendar/feed-token': ['turned off', 'the calendar subscribe link'],
  'PATCH /settings/business': ['changed', 'the business settings'],
  'POST /settings/locations': ['added', 'location'],
  'PATCH /settings/locations/:id': ['changed', 'location'],
  'DELETE /settings/locations/:id': ['removed', 'a location'],
  'POST /users': ['added', 'team member'],
  'POST /users/invite': ['invited', 'team member'],
  'POST /users/:id/invite/resend': ['sent the invite again to', 'team member'],
  'DELETE /users/:id/invite': ['withdrew', 'an invite'],
  'POST /auth/change-password': ['changed', 'their password'],
  'POST /auth/resend-verification': ['asked for', 'a new verification email'],
  'POST /auth/admin/reset-link': ['made', 'a password reset link'],
  'PATCH /users/:id': ['changed', 'team member'],
  'DELETE /users/:id': ['removed', 'a team member'],
  'POST /whatsapp/intake': ['added', 'a WhatsApp message'],
  'PATCH /whatsapp/drafts/:id': ['edited', 'a WhatsApp draft'],
  'POST /whatsapp/drafts/:id/approve': ['approved', 'a WhatsApp draft'],
  'POST /whatsapp/drafts/:id/reject': ['rejected', 'a WhatsApp draft'],
  'POST /whatsapp/messages/:id/mark-sent': ['marked as sent', 'a WhatsApp message'],
  'POST /notifications/:id/snooze': ['snoozed', 'a notification'],
  'POST /notifications/:id/dismiss': ['dismissed', 'a notification'],
  'POST /admin/tenants': ['set up', 'this farm'],
  'PATCH /admin/tenants/:id': ['changed', "this farm's account"],
  'POST /clients/:id/follow-ups': ['added', 'a follow-up'],
  'PATCH /follow-ups/:id': ['changed', 'a follow-up'],
  'POST /follow-ups/:id/done': ['completed', 'a follow-up'],
  'POST /follow-ups/:id/reopen': ['reopened', 'a follow-up'],
  'DELETE /follow-ups/:id': ['removed', 'a follow-up'],
  'POST /clients/:id/notes': ['added', 'a client note'],
  'PATCH /client-notes/:id': ['changed', 'a client note'],
  'DELETE /client-notes/:id': ['removed', 'a client note'],
  'POST /clients/:id/documents': ['uploaded', 'a client document'],
  'DELETE /clients/:id/documents/:docId': ['removed', 'a client document'],
  'POST /orders/:id/po-file': ['uploaded', 'a PO file to an order'],
  'DELETE /orders/:id/po-file': ['removed', 'the PO file of an order'],
  'POST /printers/:id/restore': ['restored', 'printer'],
  'POST /filament/lines': ['added', 'a filament line'],
  'PATCH /filament/lines/:id': ['changed', 'a filament line'],
  'POST /filament/lines/:id/opening': ['set the opening stock of', 'a filament line'],
  'POST /filament/lines/:id/count': ['counted', 'a filament line'],
  'POST /filament/lines/:id/usage': ['logged use of', 'a filament line'],
  'POST /filament/suppliers': ['added', 'a filament supplier'],
  'PATCH /filament/suppliers/:id': ['changed', 'a filament supplier'],
  'POST /filament/bills': ['added', 'a supplier bill'],
  'PATCH /filament/bills/:id': ['changed', 'a supplier bill'],
  'POST /filament/bills/:id/confirm': ['confirmed', 'a supplier bill'],
  'DELETE /filament/bills/:id': ['removed', 'a supplier bill'],
  'POST /shop/channels': ['added', 'a sales channel'],
  'PATCH /shop/channels/:id': ['changed', 'a sales channel'],
  'POST /shop/listings': ['added', 'a listing'],
  'PATCH /shop/listings/:id': ['changed', 'a listing'],
  'POST /shop/orders': ['added', 'an online order'],
  'PATCH /shop/orders/:id': ['changed', 'an online order'],
  'POST /shop/orders/:id/pack': ['packed', 'an online order'],
  'POST /shop/orders/:id/ship': ['shipped', 'an online order'],
  'POST /shop/orders/:id/deliver': ['marked delivered', 'an online order'],
  'POST /shop/orders/:id/cancel': ['cancelled', 'an online order'],
  'POST /shop/orders/:id/return': ['recorded a return of', 'an online order'],
  'POST /shop/orders/:id/return-check': ['checked the return of', 'an online order'],
  'POST /shop/shelf/minimum': ['set', 'a shelf minimum'],
  'POST /shop/shelf/count': ['counted', 'shelf stock'],
  'POST /shop/shelf/harvest': ['added', 'printed pieces to the shelf'],
  'POST /shop/shelf/restock': ['asked for', 'a shelf restock'],
  'POST /admin/whatsapp/farms/:tenantId': ['connected', 'a WhatsApp number'],
  'POST /admin/whatsapp/farms/:tenantId/register': ['registered', 'the WhatsApp number'],
  'POST /admin/whatsapp/farms/:tenantId/check': ['checked', 'the WhatsApp connection'],
  'DELETE /admin/whatsapp/farms/:tenantId': ['disconnected', 'the WhatsApp number'],
  'POST /whatsapp/connection': ['connected', 'a WhatsApp number'],
  'POST /whatsapp/connection/embedded': ['connected', 'a WhatsApp number'],
  'POST /whatsapp/connection/register': ['registered', 'the WhatsApp number'],
  'POST /whatsapp/connection/check': ['checked', 'the WhatsApp connection'],
  'DELETE /whatsapp/connection': ['disconnected', 'the WhatsApp number'],
  'POST /whatsapp/templates': ['set up', 'the WhatsApp message templates'],
  'POST /whatsapp/templates/refresh': ['refreshed', 'the WhatsApp template statuses'],
  'POST /whatsapp/link/code': ['asked for', 'a code to link their WhatsApp number'],
  'DELETE /whatsapp/link': ['unlinked', 'their WhatsApp number'],
  'DELETE /whatsapp/team-numbers/:id': ['removed', "a team member's WhatsApp number"],
  'PATCH /whatsapp/settings': ['changed', 'the WhatsApp settings'],
  'POST /whatsapp/unmatched/:id/draft': ['made a draft from', 'an unmatched WhatsApp message'],
  'POST /whatsapp/unmatched/:id/dismiss': ['dismissed', 'an unmatched WhatsApp message'],
  'POST /whatsapp/messages/:id/send': ['sent', 'a WhatsApp message'],
  'POST /import/:kind/commit': ['imported', 'records from a file'],
};

/** Nouns whose record name belongs after them ("client Orbit Toys"). */
const NAMED = new Set(['client', 'contact', 'item', 'order', 'bill', 'printer', 'location', 'team member']);

const singular = (s: string) => s.replace(/-/g, ' ').replace(/ies$/, 'y').replace(/s$/, '');

/** For a route nobody has written a phrase for yet. */
function fallback(method: string, route: string): [string, string] {
  const parts = route.split('/').filter(Boolean);
  const fixed = parts.filter((p) => !p.startsWith(':'));
  const noun = singular(fixed[0] ?? 'record');
  const last = parts.at(-1) ?? '';
  const action = parts.length > 1 && !last.startsWith(':') ? last.replace(/-/g, ' ') : '';
  if (action) return [`used "${action}" on`, noun];
  return [method === 'DELETE' ? 'removed' : method === 'POST' ? 'added' : 'changed', noun];
}

/** "Meera changed order PO-2311" */
export function sentence(actor: string, method: string, route: string, label?: string, area?: string): string {
  const [verb, noun] = PHRASES[`${method} ${route}`] ?? fallback(method, route);
  // sign-in routes never carry a record name
  const named = label && area !== 'account' && (NAMED.has(noun) || !PHRASES[`${method} ${route}`]);
  return `${actor} ${verb} ${noun}${named ? ` ${label}` : ''}`;
}

/** The record's own name, from what the request returned or sent. Only these keys are read. */
export function labelOf(response: unknown, body: unknown, area = ''): string | undefined {
  for (const source of [response, body]) {
    if (!source || typeof source !== 'object') continue;
    const o = source as Record<string, unknown>;
    // a bill is known by its number; elsewhere a `number` may be a phone number
    for (const k of area === 'billing' ? ['number', 'ref', 'name', 'label'] : ['ref', 'name', 'label']) {
      const v = o[k];
      if (typeof v !== 'string') continue;
      const text = safeText(v);
      if (text) return text;
    }
  }
  return undefined;
}

/** "imported 12 clients (3 updated, 1 skipped)" */
export function importSentence(actor: string, kind: string, r: Record<string, unknown>): string {
  const n = (k: string) => (typeof r[k] === 'number' ? (r[k] as number) : 0);
  const noun = kind === 'clients' ? 'clients' : kind === 'items' ? 'items' : 'orders';
  return `${actor} imported ${noun} from a file: ${n('created')} added, ${n('updated')} updated, ${n('skipped')} skipped, ${n('failed')} failed`;
}
