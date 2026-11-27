import {
  AllocationError,
  adjustByPercent,
  allocate,
  amountInWords,
  billNumber,
  billTotals,
  csvCell,
  escapeHtml,
  formatInr,
  fyLabel,
  fyOf,
  fyStart,
  gstSplit,
  lineAmount,
  numberInWords,
  parseCsv,
  rateFinder,
  sameState,
  toCsv,
  toPaise,
  unguard,
} from './billing.calc.js';
import { billHtml } from './billing.print.js';

const day = (s: string) => new Date(`${s}T00:00:00.000Z`);

describe('financial year and bill numbers', () => {
  it('runs April to March', () => {
    expect(fyOf(day('2026-04-01'))).toBe(2026);
    expect(fyOf(day('2026-11-27'))).toBe(2026);
    expect(fyOf(day('2027-03-31'))).toBe(2026);
    expect(fyOf(day('2027-04-01'))).toBe(2027);
    expect(fyOf(day('2026-01-15'))).toBe(2025);
    expect(fyStart(2026).toISOString()).toBe('2026-04-01T00:00:00.000Z');
  });
  it('labels the year and pads the sequence', () => {
    expect(fyLabel(2026)).toBe('26-27');
    expect(fyLabel(1999)).toBe('99-00');
    expect(fyLabel(2009)).toBe('09-10');
    expect(billNumber('INV', 2026, 1)).toBe('INV/26-27/0001');
    expect(billNumber('PH', 2026, 142)).toBe('PH/26-27/0142');
    expect(billNumber('', 2026, 12345)).toBe('INV/26-27/12345');
  });
});

describe('GST split', () => {
  it('same state: CGST + SGST, each half the rate; other state: IGST', () => {
    expect(gstSplit(100_000, 18, true)).toEqual({ cgst: 9000, sgst: 9000, igst: 0 });
    expect(gstSplit(100_000, 18, false)).toEqual({ cgst: 0, sgst: 0, igst: 18_000 });
    expect(gstSplit(100_000, 0, true)).toEqual({ cgst: 0, sgst: 0, igst: 0 });
  });
  it('rounds each tax to the paisa', () => {
    // ₹333.33 at 18%: IGST 59.9994 -> 60.00; halves 29.9997 -> 30.00 each
    expect(gstSplit(33_333, 18, false).igst).toBe(6000);
    expect(gstSplit(33_333, 18, true)).toEqual({ cgst: 3000, sgst: 3000, igst: 0 });
    // ₹123.45 at 5%: IGST 6.1725 -> 6.17; halves 3.08625 -> 3.09 each (CGST always equals SGST)
    expect(gstSplit(12_345, 5, false).igst).toBe(617);
    expect(gstSplit(12_345, 5, true)).toEqual({ cgst: 309, sgst: 309, igst: 0 });
    // a rate with decimals
    expect(gstSplit(20_000, 0.25, false).igst).toBe(50);
  });
  it('compares states without caring about case or spaces', () => {
    expect(sameState(' maharashtra', 'Maharashtra ')).toBe(true);
    expect(sameState('Gujarat', 'Maharashtra')).toBe(false);
  });
  it('totals a bill: 30 × 12.50 + 7 × 19.99 + 50 packing at 18%', () => {
    const lines = [lineAmount(30, 12.5), lineAmount(7, 19.99)];
    expect(lines).toEqual([37_500, 13_993]);
    // subtotal 514.93, taxable 564.93, 9% = 50.8437 -> 50.84 twice, total 666.61
    expect(billTotals(lines, 5000, 18, true)).toEqual({ subtotal: 51_493, taxable: 56_493, cgst: 5084, sgst: 5084, igst: 0, total: 66_661 });
    // IGST 101.6874 -> 101.69, total 666.62
    expect(billTotals(lines, 5000, 18, false)).toMatchObject({ igst: 10_169, total: 66_662 });
    // states unknown: no tax yet
    expect(billTotals(lines, 0, 18, null)).toMatchObject({ cgst: 0, sgst: 0, igst: 0, total: 51_493 });
  });
  it('turns rupees into paise without float drift', () => {
    expect(toPaise(19.99)).toBe(1999);
    expect(toPaise(0.07)).toBe(7);
    expect(toPaise(1234.56)).toBe(123_456);
  });
});

describe('amount in words (Indian system)', () => {
  it('uses thousand, lakh and crore', () => {
    expect(numberInWords(0)).toBe('Zero');
    expect(numberInWords(19)).toBe('Nineteen');
    expect(numberInWords(40)).toBe('Forty');
    expect(numberInWords(1005)).toBe('One Thousand Five');
    expect(numberInWords(100_000)).toBe('One Lakh');
    expect(numberInWords(123_456)).toBe('One Lakh Twenty Three Thousand Four Hundred Fifty Six');
    expect(numberInWords(10_000_000)).toBe('One Crore');
    expect(numberInWords(99_99_999)).toBe('Ninety Nine Lakh Ninety Nine Thousand Nine Hundred Ninety Nine');
    expect(numberInWords(1_250_000_000)).toBe('One Hundred Twenty Five Crore');
    expect(numberInWords(12_34_56_789)).toBe('Twelve Crore Thirty Four Lakh Fifty Six Thousand Seven Hundred Eighty Nine');
  });
  it('adds paise and the wrapper', () => {
    expect(amountInWords(0)).toBe('Rupees Zero Only');
    expect(amountInWords(666.61)).toBe('Rupees Six Hundred Sixty Six and Sixty One Paise Only');
    expect(amountInWords(123456.78)).toBe('Rupees One Lakh Twenty Three Thousand Four Hundred Fifty Six and Seventy Eight Paise Only');
    expect(amountInWords(0.05)).toBe('Rupees Zero and Five Paise Only');
    expect(amountInWords(18400)).toBe('Rupees Eighteen Thousand Four Hundred Only');
  });
  it('formats rupees the Indian way', () => {
    expect(formatInr(123456.78)).toBe('₹1,23,456.78');
    expect(formatInr(50)).toBe('₹50.00');
    expect(formatInr(-1250)).toBe('-₹1,250.00');
  });
});

describe('price lookup', () => {
  const find = rateFinder([
    { itemId: 'dragon', variant: '', small: 25, bulk: 19.99 },
    { itemId: 'dragon', variant: 'White', small: 30, bulk: null },
    { itemId: 'ring', variant: '', small: null, bulk: 12.5 },
  ]);
  it('a variant row wins; the all-colours row covers the rest', () => {
    expect(find('dragon', 'White', 'small')).toBe(30);
    expect(find('dragon', 'white', 'small')).toBe(30);
    expect(find('dragon', 'Black', 'small')).toBe(25);
    expect(find('dragon', 'White', 'bulk')).toBe(19.99); // the variant row has no bulk price
    expect(find('ring', '', 'bulk')).toBe(12.5);
  });
  it('answers null when there is no price', () => {
    expect(find('ring', '', 'small')).toBeNull();
    expect(find('cup', '', 'small')).toBeNull();
  });
  it('raises and lowers by a percent, to the paisa', () => {
    expect(adjustByPercent(100, 5)).toBe(105);
    expect(adjustByPercent(19.99, 10)).toBe(21.99); // 21.989
    expect(adjustByPercent(200, -12.5)).toBe(175);
    expect(adjustByPercent(0.01, 10)).toBe(0.01);
  });
});

describe('payment allocation', () => {
  const open = [{ id: 'a', balance: 118_000 }, { id: 'b', balance: 59_000 }, { id: 'c', balance: 236_000 }];
  it('goes oldest first when no bill is named', () => {
    expect(allocate(150_000, open)).toEqual({ allocations: [{ billId: 'a', amount: 118_000 }, { billId: 'b', amount: 32_000 }], unallocated: 0 });
    expect(allocate(500_000, open).unallocated).toBe(87_000);
    expect(allocate(100, [])).toEqual({ allocations: [], unallocated: 100 });
  });
  it('follows the bills the person picks', () => {
    expect(allocate(150_000, open, [{ billId: 'c' }])).toEqual({ allocations: [{ billId: 'c', amount: 150_000 }], unallocated: 0 });
    expect(allocate(150_000, open, [{ billId: 'b' }, { billId: 'a', amount: 50_000 }])).toEqual({
      allocations: [{ billId: 'b', amount: 59_000 }, { billId: 'a', amount: 50_000 }], unallocated: 41_000,
    });
  });
  it('never more than a balance, the payment, or the same bill twice', () => {
    expect(() => allocate(500_000, open, [{ billId: 'b', amount: 59_001 }])).toThrow(AllocationError);
    expect(() => allocate(1000, open, [{ billId: 'a', amount: 600 }, { billId: 'b', amount: 600 }])).toThrow(/more than the payment/);
    expect(() => allocate(1000, open, [{ billId: 'a', amount: 1 }, { billId: 'a', amount: 1 }])).toThrow(/twice/);
    expect(() => allocate(1000, open, [{ billId: 'zzz' }])).toThrow(/not an open bill/);
  });
});

describe('CSV', () => {
  it('quotes what needs quoting and guards formulas', () => {
    expect(csvCell('Orbit Toys')).toBe('Orbit Toys');
    expect(csvCell('Kala, Gifts')).toBe('"Kala, Gifts"');
    expect(csvCell('5" stand')).toBe('"5"" stand"');
    expect(csvCell(12.5)).toBe('12.5');
    expect(csvCell(null)).toBe('');
    expect(csvCell('=HYPERLINK("x")')).toBe(`"'=HYPERLINK(""x"")"`);
    expect(unguard("'=SUM")).toBe('=SUM');
    expect(unguard("O'Brien")).toBe("O'Brien");
  });
  it('round-trips through Excel-style text', () => {
    const rows = [['Client', 'Item', 'Variant', 'Small', 'Bulk'], ['Kala, Gifts', '5" stand\nline 2', '', 25, null]];
    const text = toCsv(rows);
    expect(text.startsWith('﻿')).toBe(true);
    expect(parseCsv(text)).toEqual([['Client', 'Item', 'Variant', 'Small', 'Bulk'], ['Kala, Gifts', '5" stand\nline 2', '', '25', '']]);
  });
  it('reads CRLF, trims cells and skips blank rows', () => {
    expect(parseCsv('a , b\r\n\r\n1,2\r\n,,\r\n3,4')).toEqual([['a', 'b'], ['1', '2'], ['3', '4']]);
  });
});

describe('print template', () => {
  it('escapes every value', () => {
    expect(escapeHtml(`<script>alert("x")</script> & 'y'`)).toBe('&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; &#39;y&#39;');
    const evil = '<script>alert(1)</script>';
    const html = billHtml({
      number: evil, status: 'ready', date: day('2026-11-27'), dueOn: day('2026-12-12'),
      business: { name: evil, address: evil, gstin: evil, state: evil, bankDetails: evil, upi: evil },
      client: { name: evil, legalName: evil, gstin: evil, state: evil, billingAddress: evil },
      shipment: { shippedOn: day('2026-11-25'), deliveredOn: day('2026-11-27'), courier: evil, awb: evil, orderRefs: [evil] },
      lines: [{ item: evil, variant: evil, hsn: evil, qty: 1, rate: 10, amount: 10 }],
      subtotal: 10, extraLabel: evil, extraAmount: 5, gstRate: 18, taxMode: 'intra', cgst: 1.35, sgst: 1.35, igst: 0, total: 17.7,
      amountReceived: 0, balance: 17.7, cancelReason: evil,
    });
    expect(html).not.toContain('<script');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).toContain("default-src 'none'");
  });
});
