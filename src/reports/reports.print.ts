import { escapeHtml as e, formatInr } from '../billing/billing.calc.js';
import { longDay } from './reports.calc.js';

/* Print-ready HTML for the documents a farm shares with a client. Same rules
 * as the bill and statement pages in Billing: A4, light colours whatever the
 * app theme, no scripts, a Content-Security-Policy that forbids them, and
 * EVERY value from the database goes through escapeHtml (`e`). The browser's
 * Print / Save as PDF turns the page into the PDF.
 *
 * These pages only ever receive the client-safe view built in
 * reports.share.ts: no costs, margins, price-list history, internal notes,
 * printers, locations, capacity, other clients, failures or idle time. */

const money = (n: number) => e(formatInr(n));
const day = (ymd: string | null) => (ymd ? e(longDay(ymd)) : '');

const CSS = `
@page { size: A4; margin: 14mm; }
* { box-sizing: border-box; }
html { background: #eef0f3; }
body { margin: 0 auto; padding: 14mm; width: 210mm; min-height: 297mm; background: #fff; color: #111827;
  font: 12.5px/1.45 Inter, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
@media print { html { background: #fff; } body { width: auto; min-height: 0; padding: 0; } }
h1 { font-size: 20px; margin: 0; letter-spacing: -0.01em; }
h2 { font-size: 10.5px; text-transform: uppercase; letter-spacing: 0.06em; color: #5b6472; margin: 18px 0 4px; font-weight: 600; }
.row { display: flex; gap: 24px; justify-content: space-between; }
.col { flex: 1; min-width: 0; }
.right { text-align: right; }
.muted { color: #5b6472; }
.strong { font-weight: 600; }
.head { border-bottom: 2px solid #111827; padding-bottom: 12px; margin-bottom: 14px; align-items: flex-end; }
.tag { font-size: 20px; font-weight: 700; letter-spacing: 0.04em; text-transform: uppercase; color: #2563eb; }
.box { border: 1px solid #e4e6eb; border-radius: 6px; padding: 10px 12px; }
.tiles { display: flex; gap: 10px; margin: 14px 0 4px; }
.tile { flex: 1; border: 1px solid #e4e6eb; border-radius: 6px; padding: 8px 12px; }
.tile b { display: block; font-size: 18px; font-variant-numeric: tabular-nums; }
table { width: 100%; border-collapse: collapse; margin-top: 4px; }
th { text-align: left; font-size: 10.5px; text-transform: uppercase; letter-spacing: 0.05em; color: #5b6472; font-weight: 600;
  border-bottom: 1px solid #111827; padding: 6px 8px; background: #f7f8fa; }
td { padding: 6px 8px; border-bottom: 1px solid #e4e6eb; vertical-align: top; }
.num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
tr { page-break-inside: avoid; }
.chip { display: inline-block; border: 1px solid #c7cbd3; border-radius: 4px; padding: 0 6px; font-size: 11px; white-space: nowrap; }
.empty { color: #5b6472; padding: 10px 0; }
.foot { margin-top: 22px; font-size: 11px; color: #5b6472; }
`;

function page(title: string, body: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light only">
<title>${e(title)}</title>
<style>${CSS}</style>
</head>
<body>
${body}
</body>
</html>`;
}

function head(business: string, tag: string, lines: string[]): string {
  return `<div class="row head">
  <div class="col"><h1>${e(business)}</h1></div>
  <div class="right">
    <div class="tag">${e(tag)}</div>
    ${lines.map((l) => `<div>${l}</div>`).join('\n    ')}
  </div>
</div>`;
}
const forClient = (client: string, extra: string[] = []) => `<div class="row">
  <div class="col box">
    <div class="muted">Prepared for</div>
    <div class="strong">${e(client)}</div>
    ${extra.join('\n    ')}
  </div>
</div>`;
const tiles = (list: [string, string][]) =>
  `<div class="tiles">${list.map(([label, value]) => `<div class="tile"><span class="muted">${e(label)}</span><b>${value}</b></div>`).join('')}</div>`;
const foot = (business: string, today: string) =>
  `<div class="foot">Prepared on ${day(today)} by ${e(business)}. Quantities are in pieces. This is a computer-generated document.</div>`;

export interface ItemRow {
  item: string;
  variant: string;
  ordered: number;
  ready: number;
  sent: number;
  delivered: number;
  status: string;
}
function itemsTable(items: ItemRow[]): string {
  if (!items.length) return `<div class="empty">No items to show.</div>`;
  return `<table>
  <thead><tr><th>Item</th><th class="num">Ordered</th><th class="num">Ready to ship</th><th class="num">Sent</th><th class="num">Delivered</th><th>Status</th></tr></thead>
  <tbody>
${items
  .map(
    (i) => `<tr>
  <td>${e(i.item)}${i.variant ? ` <span class="muted">(${e(i.variant)})</span>` : ''}</td>
  <td class="num">${e(i.ordered)}</td>
  <td class="num">${e(i.ready)}</td>
  <td class="num">${e(i.sent)}</td>
  <td class="num">${e(i.delivered)}</td>
  <td><span class="chip">${e(i.status)}</span></td>
</tr>`,
  )
  .join('\n')}
  </tbody>
</table>`;
}

export interface PrintOrderStatus {
  business: string;
  today: string;
  client: string;
  ref: string;
  poNumber: string;
  orderDate: string;
  dueDate: string;
  status: string;
  items: ItemRow[];
  totals: { ordered: number; ready: number; sent: number; delivered: number };
}
export function orderStatusHtml(d: PrintOrderStatus): string {
  const body = `
${head(d.business, 'Order status', [`Order <span class="strong">${e(d.ref)}</span>`, `As of ${day(d.today)}`])}
${forClient(d.client, [
  `<div>Order date: ${day(d.orderDate)}</div>`,
  `<div>Due date: <span class="strong">${day(d.dueDate)}</span></div>`,
  d.poNumber ? `<div>PO number: ${e(d.poNumber)}</div>` : '',
  `<div>Status: <span class="chip">${e(d.status)}</span></div>`,
])}
${tiles([
  ['Ordered', e(d.totals.ordered)],
  ['Ready to ship', e(d.totals.ready)],
  ['Sent', e(d.totals.sent)],
  ['Delivered', e(d.totals.delivered)],
])}
<h2>Items</h2>
${itemsTable(d.items)}
${foot(d.business, d.today)}`;
  return page(`Order status ${d.ref}`, body);
}

export interface PrintItemsStatus {
  business: string;
  today: string;
  client: string;
  scope: 'open' | 'all';
  items: (ItemRow & { orders: string[] })[];
}
export function itemsStatusHtml(d: PrintItemsStatus): string {
  const rows = d.items.length
    ? `<table>
  <thead><tr><th>Item</th><th>Orders</th><th class="num">Ordered</th><th class="num">Ready to ship</th><th class="num">Sent</th><th class="num">Delivered</th><th>Status</th></tr></thead>
  <tbody>
${d.items
  .map(
    (i) => `<tr>
  <td>${e(i.item)}${i.variant ? ` <span class="muted">(${e(i.variant)})</span>` : ''}</td>
  <td class="muted">${e(i.orders.join(', '))}</td>
  <td class="num">${e(i.ordered)}</td>
  <td class="num">${e(i.ready)}</td>
  <td class="num">${e(i.sent)}</td>
  <td class="num">${e(i.delivered)}</td>
  <td><span class="chip">${e(i.status)}</span></td>
</tr>`,
  )
  .join('\n')}
  </tbody>
</table>`
    : `<div class="empty">${d.scope === 'open' ? 'No open orders right now.' : 'No orders yet.'}</div>`;
  const total = (k: 'ordered' | 'ready' | 'sent' | 'delivered') => d.items.reduce((s, i) => s + i[k], 0);
  const body = `
${head(d.business, 'Item status', [d.scope === 'open' ? 'Open orders' : 'All orders', `As of ${day(d.today)}`])}
${forClient(d.client)}
${tiles([
  ['Ordered', e(total('ordered'))],
  ['Ready to ship', e(total('ready'))],
  ['Sent', e(total('sent'))],
  ['Delivered', e(total('delivered'))],
])}
<h2>Items across ${d.scope === 'open' ? 'open orders' : 'all orders'}</h2>
${rows}
${foot(d.business, d.today)}`;
  return page(`Item status ${d.client}`, body);
}

export interface PrintMonthly {
  business: string;
  today: string;
  client: string;
  monthLabel: string;
  from: string;
  to: string;
  ordersPlaced: number;
  piecesOrdered: number;
  piecesDelivered: number;
  orders: { ref: string; orderDate: string; dueDate: string; pieces: number; status: string }[];
  delivered: { item: string; variant: string; pieces: number }[];
  /** null when the farm does not use Billing: the whole section is left out. */
  bills: { number: string; date: string; dueOn: string; total: number; status: string }[] | null;
  billed: number;
  payments: { date: string; mode: string; amount: number }[] | null;
  paid: number;
}
export function monthlyHtml(d: PrintMonthly): string {
  const orders = d.orders.length
    ? `<table>
  <thead><tr><th>Order</th><th>Placed</th><th>Due</th><th class="num">Pieces</th><th>Status</th></tr></thead>
  <tbody>
${d.orders.map((o) => `<tr><td>${e(o.ref)}</td><td>${day(o.orderDate)}</td><td>${day(o.dueDate)}</td><td class="num">${e(o.pieces)}</td><td><span class="chip">${e(o.status)}</span></td></tr>`).join('\n')}
  </tbody>
</table>`
    : `<div class="empty">No orders were placed in ${e(d.monthLabel)}.</div>`;
  const delivered = d.delivered.length
    ? `<table>
  <thead><tr><th>Item</th><th class="num">Pieces delivered</th></tr></thead>
  <tbody>
${d.delivered.map((i) => `<tr><td>${e(i.item)}${i.variant ? ` <span class="muted">(${e(i.variant)})</span>` : ''}</td><td class="num">${e(i.pieces)}</td></tr>`).join('\n')}
  </tbody>
</table>`
    : `<div class="empty">Nothing was delivered in ${e(d.monthLabel)}.</div>`;
  const bills =
    d.bills === null
      ? ''
      : `<h2>Bills raised</h2>
${
  d.bills.length
    ? `<table>
  <thead><tr><th>Bill</th><th>Date</th><th>Due</th><th class="num">Total</th><th>Status</th></tr></thead>
  <tbody>
${d.bills.map((b) => `<tr><td>${e(b.number)}</td><td>${day(b.date)}</td><td>${day(b.dueOn)}</td><td class="num">${money(b.total)}</td><td><span class="chip">${e(b.status)}</span></td></tr>`).join('\n')}
  </tbody>
</table>`
    : `<div class="empty">No bills were raised in ${e(d.monthLabel)}.</div>`
}
<h2>Payments received</h2>
${
  d.payments?.length
    ? `<table>
  <thead><tr><th>Date</th><th>Paid by</th><th class="num">Amount</th></tr></thead>
  <tbody>
${d.payments.map((p) => `<tr><td>${day(p.date)}</td><td>${e(p.mode)}</td><td class="num">${money(p.amount)}</td></tr>`).join('\n')}
  </tbody>
</table>`
    : `<div class="empty">No payments were received in ${e(d.monthLabel)}.</div>`
}`;
  const body = `
${head(d.business, 'Monthly summary', [`<span class="strong">${e(d.monthLabel)}</span>`, `${day(d.from)} to ${day(d.to)}`])}
${forClient(d.client)}
${tiles([
  ['Orders placed', e(d.ordersPlaced)],
  ['Pieces ordered', e(d.piecesOrdered)],
  ['Pieces delivered', e(d.piecesDelivered)],
  ...(d.bills === null ? [] : ([['Billed', money(d.billed)], ['Paid', money(d.paid)]] as [string, string][])),
])}
<h2>Orders placed</h2>
${orders}
<h2>Delivered</h2>
${delivered}
${bills}
${foot(d.business, d.today)}`;
  return page(`Monthly summary ${d.client} ${d.monthLabel}`, body);
}
