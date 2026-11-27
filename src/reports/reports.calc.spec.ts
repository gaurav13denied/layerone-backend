import { parseCsv } from '../billing/billing.calc.js';
import {
  addDaysYmd,
  avg,
  avgGapDays,
  dayIn,
  daysOf,
  farmDayOf,
  instantIn,
  mondayOfYmd,
  monthLabel,
  monthsOf,
  onTimeOf,
  onTimeStats,
  pct,
  rangeOf,
  resolveMonth,
  resolveRange,
  resolveWeek,
  stockTurns,
  tableCsv,
  usePct,
  weeksOf,
} from './reports.calc.js';
import { itemsStatusHtml, monthlyHtml, orderStatusHtml } from './reports.print.js';

const utc = (s: string) => new Date(`${s}T00:00:00.000Z`);

describe('date ranges, cut in Asia/Kolkata', () => {
  it('defaults to the last 30 days ending today', () => {
    const r = resolveRange(undefined, undefined, '2026-11-27');
    expect(r).toMatchObject({ from: '2026-10-29', to: '2026-11-27', days: 30 });
  });

  it('fills the missing end with 30 days', () => {
    expect(resolveRange('2026-11-01', undefined, '2026-11-27')).toMatchObject({ from: '2026-11-01', to: '2026-11-30' });
    expect(resolveRange(undefined, '2026-11-10', '2026-11-27')).toMatchObject({ from: '2026-10-12', to: '2026-11-10' });
  });

  it('rejects bad input', () => {
    expect(() => resolveRange('2026-13-01', undefined, '2026-11-27')).toThrow(/from must be a date/);
    expect(() => resolveRange('2026-02-30', '2026-03-01', '2026-11-27')).toThrow(/from must be a date/);
    expect(() => resolveRange('2026-11-10', 'yesterday', '2026-11-27')).toThrow(/to must be a date/);
    expect(() => resolveRange('2026-11-10', '2026-11-09', '2026-11-27')).toThrow(/on or before/);
    expect(() => resolveRange('2020-01-01', '2026-11-09', '2026-11-27')).toThrow(/at most 800 days/);
    expect(resolveRange('2026-11-09', '2026-11-09', '2026-11-27').days).toBe(1);
  });

  it('an instant at 23:30 IST on the last day is inside; 00:30 IST the next day is outside', () => {
    const r = rangeOf('2026-11-01', '2026-11-10');
    // IST is UTC+05:30, so the range runs 2026-10-31T18:30Z to 2026-11-10T18:30Z
    expect(r.start.toISOString()).toBe('2026-10-31T18:30:00.000Z');
    expect(r.end.toISOString()).toBe('2026-11-10T18:30:00.000Z');
    expect(instantIn(r, new Date('2026-11-10T23:30:00+05:30'))).toBe(true);
    expect(instantIn(r, new Date('2026-11-11T00:30:00+05:30'))).toBe(false);
    expect(instantIn(r, new Date('2026-11-01T00:00:00+05:30'))).toBe(true);
    expect(instantIn(r, new Date('2026-10-31T23:59:59+05:30'))).toBe(false);
    // 20:00 UTC on the 10th is already the 11th in India
    expect(instantIn(r, new Date('2026-11-10T20:00:00Z'))).toBe(false);
    expect(instantIn(r, null)).toBe(false);
  });

  it('calendar-day fields are compared as whole days', () => {
    const r = rangeOf('2026-11-01', '2026-11-10');
    expect(dayIn(r, utc('2026-11-01'))).toBe(true);
    expect(dayIn(r, utc('2026-11-10'))).toBe(true);
    expect(dayIn(r, utc('2026-10-31'))).toBe(false);
    expect(dayIn(r, utc('2026-11-11'))).toBe(false);
    expect(dayIn(r, null)).toBe(false);
  });

  it('knows the farm day of an instant', () => {
    expect(farmDayOf(new Date('2026-11-10T18:29:59Z'))).toBe('2026-11-10');
    expect(farmDayOf(new Date('2026-11-10T18:30:00Z'))).toBe('2026-11-11');
  });

  it('weeks run Monday to Sunday; the digest defaults to the last completed one', () => {
    // 27 Nov 2026 is a Friday
    expect(mondayOfYmd('2026-11-27')).toBe('2026-11-23');
    expect(mondayOfYmd('2026-11-23')).toBe('2026-11-23');
    expect(mondayOfYmd('2026-11-29')).toBe('2026-11-23'); // Sunday
    expect(resolveWeek(undefined, '2026-11-27')).toMatchObject({ from: '2026-11-16', to: '2026-11-22', days: 7 });
    expect(resolveWeek(undefined, '2026-11-23')).toMatchObject({ from: '2026-11-16', to: '2026-11-22' }); // on a Monday, last week
    expect(resolveWeek('2026-11-05', '2026-11-27')).toMatchObject({ from: '2026-11-02', to: '2026-11-08' });
    expect(() => resolveWeek('5 Nov', '2026-11-27')).toThrow(/week must be a date/);
  });

  it('months', () => {
    expect(resolveMonth('2026-02', '2026-11-27')).toMatchObject({ from: '2026-02-01', to: '2026-02-28', month: '2026-02' });
    expect(resolveMonth('2028-02', '2026-11-27').to).toBe('2028-02-29');
    expect(resolveMonth('2026-12', '2026-11-27')).toMatchObject({ from: '2026-12-01', to: '2026-12-31' });
    expect(resolveMonth(undefined, '2026-11-27').month).toBe('2026-11');
    expect(() => resolveMonth('2026-13', '2026-11-27')).toThrow(/month must look like/);
    expect(monthLabel('2026-11')).toBe('Nov 2026');
  });

  it('buckets', () => {
    expect(daysOf(rangeOf('2026-11-29', '2026-12-01'))).toEqual(['2026-11-29', '2026-11-30', '2026-12-01']);
    expect(monthsOf(rangeOf('2026-11-29', '2027-02-01'))).toEqual(['2026-11', '2026-12', '2027-01', '2027-02']);
    expect(monthsOf(rangeOf('2026-11-01', '2026-11-30'))).toEqual(['2026-11']);
    // Wed 25 Nov to Tue 8 Dec touches three weeks
    expect(weeksOf(rangeOf('2026-11-25', '2026-12-08'))).toEqual(['2026-11-23', '2026-11-30', '2026-12-07']);
    expect(addDaysYmd('2026-12-31', 1)).toBe('2027-01-01');
  });
});

describe('report arithmetic', () => {
  it('percentages and averages are null when there is nothing to divide by', () => {
    expect(pct(1, 3)).toBe(33.3);
    expect(pct(2, 3)).toBe(66.7);
    expect(pct(0, 5)).toBe(0);
    expect(pct(3, 0)).toBeNull();
    expect(avg([3, 5])).toBe(4);
    expect(avg([1, 2, 2])).toBe(1.7);
    expect(avg([])).toBeNull();
  });

  it('days between orders', () => {
    expect(avgGapDays([utc('2026-11-01')])).toBeNull();
    // 1st, 2nd and 7th: 6 days over 2 gaps
    expect(avgGapDays([utc('2026-11-07'), utc('2026-11-01'), utc('2026-11-02')])).toBe(3);
  });

  it('on time: done on or before the day; past due and not done is late; still in time is pending', () => {
    expect(onTimeOf('2026-11-10', '2026-11-10', '2026-11-27')).toBe('on_time');
    expect(onTimeOf('2026-11-10', '2026-11-09', '2026-11-27')).toBe('on_time');
    expect(onTimeOf('2026-11-10', '2026-11-11', '2026-11-27')).toBe('late');
    expect(onTimeOf('2026-11-10', null, '2026-11-11')).toBe('late');
    expect(onTimeOf('2026-11-10', null, '2026-11-10')).toBe('pending'); // due today: still in time
    expect(onTimeOf('2026-11-30', null, '2026-11-27')).toBe('pending');
    expect(onTimeStats(['on_time', 'late', 'late', 'pending'])).toEqual({ onTime: 1, late: 2, pending: 1, pct: 33.3 });
    expect(onTimeStats(['pending'])).toEqual({ onTime: 0, late: 0, pending: 1, pct: null });
    expect(onTimeStats([])).toEqual({ onTime: 0, late: 0, pending: 0, pct: null });
  });

  it('shelf stock turns and printer use', () => {
    expect(stockTurns(3, 0, 17)).toBe(0.35); // 3 ÷ 8.5
    expect(stockTurns(40, 20, 20)).toBe(2);
    expect(stockTurns(5, 0, 0)).toBeNull();
    expect(usePct(3.5, 128)).toBe(2.7);
    expect(usePct(1, 0)).toBeNull();
  });
});

describe('CSV export', () => {
  const table = {
    columns: [
      { key: 'client', label: 'Client', type: 'text' as const },
      { key: 'owed', label: 'Owed now', type: 'money' as const },
      { key: 'note', label: 'Days, average', type: 'days' as const },
    ],
    rows: [
      { client: 'Orbit, "Toys" Ltd', owed: 1234.5, note: null },
      { client: '=HYPERLINK("http://evil")', owed: 0, note: 3 },
      { client: 'Line\nbreak', owed: -5, note: 1.5 },
      { client: '+91 98765', owed: 1, note: 0 },
    ],
  };

  it('opens in Excel: BOM, CRLF, quotes doubled, formulas defused', () => {
    const csv = tableCsv(table);
    expect(csv.charCodeAt(0)).toBe(0xfeff);
    expect(csv.endsWith('\r\n')).toBe(true);
    const lines = csv.slice(1).split('\r\n');
    expect(lines[0]).toBe('Client,Owed now,"Days, average"');
    expect(lines[1]).toBe('"Orbit, ""Toys"" Ltd",1234.5,');
    // a leading = + - @ would run as a formula: it gets an apostrophe in front
    expect(lines[2]).toBe(`"'=HYPERLINK(""http://evil"")",0,3`);
    expect(csv).toContain('"Line\nbreak",-5,1.5');
    expect(csv).toContain("'+91 98765,1,0");
  });

  it('round-trips through a CSV parser', () => {
    const rows = parseCsv(tableCsv(table));
    expect(rows).toHaveLength(5);
    expect(rows[1]).toEqual(['Orbit, "Toys" Ltd', '1234.5', '']);
    expect(rows[3][0]).toBe('Line\nbreak');
  });

  it('an empty report is just the header row', () => {
    expect(tableCsv({ columns: table.columns, rows: [] }).slice(1)).toBe('Client,Owed now,"Days, average"\r\n');
  });
});

describe('print views escape every value', () => {
  const evil = '<script>alert(1)</script>';
  const attr = '"><img src=x onerror=alert(1)>';

  it('order status', () => {
    const html = orderStatusHtml({
      business: evil, today: '2026-11-27', client: attr, ref: evil, poNumber: attr, orderDate: '2026-11-01', dueDate: '2026-11-10', status: evil,
      items: [{ item: evil, variant: attr, ordered: 10, ready: 2, sent: 3, delivered: 3, status: evil }],
      totals: { ordered: 10, ready: 2, sent: 3, delivered: 3 },
    });
    expect(html).not.toContain('<script');
    expect(html).not.toContain('<img');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).toContain('&quot;&gt;&lt;img src=x onerror=alert(1)&gt;');
    expect(html).toContain("default-src 'none'");
    expect(html).toContain('size: A4');
    expect(html).toContain('10 Nov 2026');
  });

  it('item status and monthly summary', () => {
    const items = itemsStatusHtml({
      business: 'Farm', today: '2026-11-27', client: evil, scope: 'open',
      items: [{ item: evil, variant: '', ordered: 1, ready: 0, sent: 0, delivered: 0, status: 'Not started', orders: [attr] }],
    });
    const monthly = monthlyHtml({
      business: 'Farm', today: '2026-11-27', client: evil, monthLabel: 'Nov 2026', from: '2026-11-01', to: '2026-11-30',
      ordersPlaced: 1, piecesOrdered: 5, piecesDelivered: 5,
      orders: [{ ref: evil, orderDate: '2026-11-02', dueDate: '2026-11-09', pieces: 5, status: attr }],
      delivered: [{ item: evil, variant: attr, pieces: 5 }],
      bills: [{ number: evil, date: '2026-11-05', dueOn: '2026-11-20', total: 1180, status: attr }],
      billed: 1180,
      payments: [{ date: '2026-11-06', mode: evil, amount: 500 }],
      paid: 500,
    });
    for (const html of [items, monthly]) {
      expect(html).not.toContain('<script');
      expect(html).not.toContain('<img');
      expect(html).toContain('&lt;script&gt;');
    }
    expect(monthly).toContain('₹1,180.00');
    expect(monthly).toContain('Bills raised');
  });

  it('a farm without Billing gets no money section at all', () => {
    const html = monthlyHtml({
      business: 'Farm', today: '2026-11-27', client: 'Orbit', monthLabel: 'Nov 2026', from: '2026-11-01', to: '2026-11-30',
      ordersPlaced: 0, piecesOrdered: 0, piecesDelivered: 0, orders: [], delivered: [], bills: null, billed: 0, payments: null, paid: 0,
    });
    expect(html).not.toContain('Bills raised');
    expect(html).not.toContain('₹');
    expect(html).toContain('No orders were placed in Nov 2026.');
  });
});
