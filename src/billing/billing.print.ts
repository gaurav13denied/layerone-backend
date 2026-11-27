import { amountInWords, escapeHtml as e, formatInr, longDate } from './billing.calc.js';

/* Print-ready HTML for a bill and a statement. A4, light colours whatever the
 * app theme, no scripts. EVERY value that comes from the database goes
 * through escapeHtml (`e`), and the page carries a Content-Security-Policy
 * that forbids scripts, as a second lock. The browser's Print / Save as PDF
 * turns it into the PDF; no PDF library is used. */

const nl = (text: string) => e(text).replace(/\r?\n/g, '<br>');
const money = (n: number) => e(formatInr(n));

const CSS = `
@page { size: A4; margin: 14mm; }
* { box-sizing: border-box; }
html { background: #eef0f3; }
body { margin: 0 auto; padding: 14mm; width: 210mm; min-height: 297mm; background: #fff; color: #111827;
  font: 12.5px/1.45 Inter, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
@media print { html { background: #fff; } body { width: auto; min-height: 0; padding: 0; } }
h1 { font-size: 20px; margin: 0; letter-spacing: -0.01em; }
h2 { font-size: 10.5px; text-transform: uppercase; letter-spacing: 0.06em; color: #5b6472; margin: 0 0 4px; font-weight: 600; }
.row { display: flex; gap: 24px; justify-content: space-between; }
.col { flex: 1; min-width: 0; }
.right { text-align: right; }
.muted { color: #5b6472; }
.strong { font-weight: 600; }
.head { border-bottom: 2px solid #111827; padding-bottom: 12px; margin-bottom: 14px; align-items: flex-end; }
.tag { font-size: 22px; font-weight: 700; letter-spacing: 0.04em; text-transform: uppercase; color: #2563eb; }
.box { border: 1px solid #e4e6eb; border-radius: 6px; padding: 10px 12px; }
.grid { margin: 14px 0; }
table { width: 100%; border-collapse: collapse; margin-top: 4px; }
th { text-align: left; font-size: 10.5px; text-transform: uppercase; letter-spacing: 0.05em; color: #5b6472; font-weight: 600;
  border-bottom: 1px solid #111827; padding: 6px 8px; background: #f7f8fa; }
td { padding: 6px 8px; border-bottom: 1px solid #e4e6eb; vertical-align: top; }
.num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
tr { page-break-inside: avoid; }
.totals { width: 300px; margin-left: auto; margin-top: 10px; }
.totals td { border: 0; padding: 3px 8px; }
.totals .grand td { border-top: 2px solid #111827; font-weight: 700; font-size: 14px; padding-top: 7px; }
.words { margin-top: 10px; padding: 8px 12px; background: #f7f8fa; border-radius: 6px; }
.stamp { display: inline-block; border: 2px solid #b91c1c; color: #b91c1c; font-weight: 700; padding: 2px 10px; border-radius: 4px;
  text-transform: uppercase; letter-spacing: 0.08em; }
.foot { margin-top: 22px; font-size: 11px; color: #5b6472; }
.sign { margin-top: 36px; text-align: right; }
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

export interface PrintBusiness {
  name: string;
  address: string;
  gstin: string;
  state: string;
  bankDetails: string;
  upi: string;
}
export interface PrintClient {
  name: string;
  legalName: string;
  gstin: string;
  state: string;
  billingAddress: string;
}

function businessBlock(b: PrintBusiness): string {
  return `<div class="col">
  <h1>${e(b.name)}</h1>
  ${b.address ? `<div class="muted">${nl(b.address)}</div>` : ''}
  <div>${b.gstin ? `GSTIN: <span class="strong">${e(b.gstin)}</span>` : ''}${b.gstin && b.state ? ' · ' : ''}${b.state ? `State: ${e(b.state)}` : ''}</div>
</div>`;
}
function clientBlock(c: PrintClient, heading: string): string {
  return `<div class="col box">
  <h2>${e(heading)}</h2>
  <div class="strong">${e(c.legalName || c.name)}</div>
  ${c.billingAddress ? `<div>${nl(c.billingAddress)}</div>` : ''}
  ${c.gstin ? `<div>GSTIN: ${e(c.gstin)}</div>` : ''}
  ${c.state ? `<div>State: ${e(c.state)}</div>` : ''}
</div>`;
}
function payBlock(b: PrintBusiness): string {
  if (!b.upi && !b.bankDetails) return '';
  return `<div class="col box">
  <h2>How to pay</h2>
  ${b.upi ? `<div>UPI: <span class="strong">${e(b.upi)}</span></div>` : ''}
  ${b.bankDetails ? `<div>${nl(b.bankDetails)}</div>` : ''}
</div>`;
}

export interface PrintBill {
  number: string;
  status: string;
  date: Date;
  dueOn: Date;
  business: PrintBusiness;
  client: PrintClient;
  shipment: { shippedOn: Date | null; deliveredOn: Date | null; courier: string; awb: string; orderRefs: string[] };
  lines: { item: string; variant: string; hsn: string; qty: number; rate: number | null; amount: number }[];
  subtotal: number;
  extraLabel: string;
  extraAmount: number;
  gstRate: number;
  taxMode: string;
  cgst: number;
  sgst: number;
  igst: number;
  total: number;
  amountReceived: number;
  balance: number;
  cancelReason: string;
}

export function billHtml(b: PrintBill): string {
  const half = b.gstRate / 2;
  const stamp =
    b.status === 'cancelled' ? `<span class="stamp">Cancelled</span>` : b.status === 'draft' ? `<span class="stamp">Draft – not a valid bill</span>` : '';
  const lines = b.lines
    .map(
      (l, i) => `<tr>
  <td>${i + 1}</td>
  <td>${e(l.item)}${l.variant ? ` <span class="muted">(${e(l.variant)})</span>` : ''}</td>
  <td>${e(l.hsn)}</td>
  <td class="num">${e(l.qty)}</td>
  <td class="num">${l.rate === null ? 'Price missing' : money(l.rate)}</td>
  <td class="num">${l.rate === null ? '–' : money(l.amount)}</td>
</tr>`,
    )
    .join('\n');
  const ship = b.shipment;
  const courier = ship.courier === 'shiprocket' ? 'Courier (Shiprocket)' : ship.courier === 'local' ? 'Local delivery' : ship.courier;
  const tax =
    b.taxMode === 'intra'
      ? `<tr><td>CGST @ ${e(half)}%</td><td class="num">${money(b.cgst)}</td></tr>
<tr><td>SGST @ ${e(half)}%</td><td class="num">${money(b.sgst)}</td></tr>`
      : b.taxMode === 'inter'
        ? `<tr><td>IGST @ ${e(b.gstRate)}%</td><td class="num">${money(b.igst)}</td></tr>`
        : `<tr><td class="muted" colspan="2">GST not worked out yet</td></tr>`;
  const body = `
<div class="row head">
  ${businessBlock(b.business)}
  <div class="right">
    <div class="tag">Tax invoice</div>
    <div>No. <span class="strong">${e(b.number)}</span></div>
    <div>Date: ${e(longDate(b.date))}</div>
    <div>Due date: <span class="strong">${e(longDate(b.dueOn))}</span></div>
    ${stamp}
  </div>
</div>
${b.status === 'cancelled' && b.cancelReason ? `<p class="muted">Cancelled: ${e(b.cancelReason)}</p>` : ''}
<div class="row grid">
  ${clientBlock(b.client, 'Bill to')}
  <div class="col box">
    <h2>Shipment</h2>
    ${ship.shippedOn ? `<div>Parcel date: ${e(longDate(ship.shippedOn))}</div>` : ''}
    ${ship.deliveredOn ? `<div>Delivered: ${e(longDate(ship.deliveredOn))}</div>` : ''}
    ${courier ? `<div>Sent by: ${e(courier)}</div>` : ''}
    ${ship.awb ? `<div>AWB: ${e(ship.awb)}</div>` : ''}
    ${ship.orderRefs.length ? `<div>Order: ${e(ship.orderRefs.join(', '))}</div>` : ''}
    ${b.client.state ? `<div>Place of supply: ${e(b.client.state)}</div>` : ''}
  </div>
</div>
<table>
  <thead><tr><th>#</th><th>Item</th><th>HSN</th><th class="num">Qty</th><th class="num">Rate</th><th class="num">Amount</th></tr></thead>
  <tbody>
${lines}
  </tbody>
</table>
<table class="totals">
  <tr><td>Subtotal</td><td class="num">${money(b.subtotal)}</td></tr>
  ${b.extraAmount > 0 ? `<tr><td>${e(b.extraLabel || 'Packaging and shipping')}</td><td class="num">${money(b.extraAmount)}</td></tr>` : ''}
  ${tax}
  <tr class="grand"><td>Total</td><td class="num">${money(b.total)}</td></tr>
  ${b.amountReceived > 0 ? `<tr><td>Received</td><td class="num">${money(b.amountReceived)}</td></tr><tr><td class="strong">Balance due</td><td class="num strong">${money(b.balance)}</td></tr>` : ''}
</table>
<div class="words"><span class="muted">Amount in words:</span> <span class="strong">${e(amountInWords(b.total))}</span></div>
<div class="row grid">
  ${payBlock(b.business)}
  <div class="col sign">
    <div class="muted">For ${e(b.business.name)}</div>
    <div style="margin-top:34px">Authorised signatory</div>
  </div>
</div>
<div class="foot">Please pay by ${e(longDate(b.dueOn))}. This is a computer-generated bill.</div>`;
  return page(`Bill ${b.number}`, body);
}

export interface PrintStatement {
  business: PrintBusiness;
  client: PrintClient;
  from: Date;
  to: Date;
  opening: number;
  rows: { date: Date; kind: 'bill' | 'payment'; ref: string; detail: string; debit: number; credit: number; balance: number }[];
  billed: number;
  received: number;
  tds: number;
  closing: number;
}

export function statementHtml(s: PrintStatement): string {
  const rows = s.rows
    .map(
      (r) => `<tr>
  <td>${e(longDate(r.date))}</td>
  <td>${r.kind === 'bill' ? 'Bill' : 'Payment'} ${e(r.ref)}${r.detail ? ` <span class="muted">${e(r.detail)}</span>` : ''}</td>
  <td class="num">${r.debit ? money(r.debit) : ''}</td>
  <td class="num">${r.credit ? money(r.credit) : ''}</td>
  <td class="num">${money(r.balance)}</td>
</tr>`,
    )
    .join('\n');
  const body = `
<div class="row head">
  ${businessBlock(s.business)}
  <div class="right">
    <div class="tag">Statement</div>
    <div>${e(longDate(s.from))} to ${e(longDate(s.to))}</div>
  </div>
</div>
<div class="row grid">
  ${clientBlock(s.client, 'Statement for')}
  ${payBlock(s.business)}
</div>
<table>
  <thead><tr><th>Date</th><th>Details</th><th class="num">Billed</th><th class="num">Paid</th><th class="num">Balance</th></tr></thead>
  <tbody>
<tr><td>${e(longDate(s.from))}</td><td class="muted">Opening balance</td><td></td><td></td><td class="num">${money(s.opening)}</td></tr>
${rows}
  </tbody>
</table>
<table class="totals">
  <tr><td>Billed in this period</td><td class="num">${money(s.billed)}</td></tr>
  <tr><td>Received in this period</td><td class="num">${money(s.received)}</td></tr>
  ${s.tds > 0 ? `<tr><td>TDS deducted</td><td class="num">${money(s.tds)}</td></tr>` : ''}
  <tr class="grand"><td>${s.closing < 0 ? 'Advance with us' : 'Balance due'}</td><td class="num">${money(Math.abs(s.closing))}</td></tr>
</table>
<div class="foot">Payments include any TDS deducted. This is a computer-generated statement.</div>`;
  return page(`Statement ${s.client.name}`, body);
}
