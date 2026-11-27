import { KINDS, RowReader, mapColumns, readDate, templateCsv } from './importer.columns.js';
import { parseCsv } from './importer.csv.js';
import { plainCell } from './importer.sheet.js';

describe('reading cells', () => {
  it('formulas give only their saved value and are never calculated', () => {
    expect(plainCell({ formula: '1+1', result: 2 })).toBe(2);
    expect(plainCell({ formula: 'HYPERLINK("http://x","y")' })).toEqual({ problem: 'is a formula with no saved value: type the value itself' });
    expect(plainCell({ sharedFormula: 'A1', result: { error: '#REF!' } })).toEqual({ problem: 'shows the Excel error #REF!' });
    expect(plainCell({ richText: [{ text: 'Desk ' }, { text: 'Dragon' }] })).toBe('Desk Dragon');
    expect(plainCell({ text: 'a@b.in', hyperlink: 'mailto:a@b.in' })).toBe('a@b.in');
  });
  it('dates are day first; impossible dates are refused', () => {
    expect(['2026-11-05', '05-11-2026', '5/11/26', '5 Nov 2026', '5-Nov-26'].map(readDate)).toEqual(Array(5).fill('2026-11-05'));
    expect(readDate(new Date('2026-11-05T00:00:00Z'))).toBe('2026-11-05');
    expect(readDate(46331)).toBe('2026-11-05');
    expect(['31-02-2026', '11-25-2026', 'tomorrow', '', 12].map(readDate)).toEqual([null, null, null, null, null]);
  });
  it('CSV keeps spreadsheet row numbers and quoted commas and line breaks', () => {
    expect(parseCsv('﻿a,b\r\n\r\n"x, y","line1\nline2 ""q"""\r\nz,\r\n', 100, 60)).toEqual([
      { row: 1, cells: ['a', 'b'] },
      { row: 3, cells: ['x, y', 'line1\nline2 "q"'] },
      { row: 4, cells: ['z', ''] },
    ]);
    expect(() => parseCsv('a\n"b', 100, 60)).toThrow(/never closed/);
    expect(() => parseCsv('a\n'.repeat(5), 3, 60)).toThrow(/at most 2 rows/);
  });
});

describe('columns', () => {
  const kind = KINDS.orders;
  it('are matched by heading, in any order, with other common headings accepted', () => {
    const m = mapColumns(kind, { header: ['Qty', 'Colour', 'ITEM NAME', 'Order ref *', 'client', 'Price'], rows: [{ row: 2, cells: [5, 'Black', 'Dragon', 'A1', 'Orbit', 9] }] });
    expect(m.rows).toEqual([{ row: 2, values: { qty: 5, variant: 'Black', item: 'Dragon', ref: 'A1', client: 'Orbit' } }]);
    expect(m.ignored).toEqual(['Price']);
  });
  it('a missing required column or a doubled one stops the import', () => {
    expect(() => mapColumns(kind, { header: ['Client', 'Item'], rows: [] })).toThrow(/Reference, Quantity/);
    expect(() => mapColumns(KINDS.items, { header: ['Name', 'Name'], rows: [] })).toThrow(/twice/);
  });
  it('collects what is wrong with a row', () => {
    const read = new RowReader(kind, { qty: '2.5', dueDate: 'soon', type: 'huge', client: '' });
    read.whole('qty');
    read.date('dueDate');
    read.orderType('type');
    read.text('client', true);
    expect(read.errors).toEqual(['Quantity must be a whole number, not "2.5"', 'Due date is not a date. Use DD-MM-YYYY, e.g. 27-11-2026', 'Order type must be small or bulk', 'Client is empty']);
  });
  it('templates are guarded against formula injection', () => {
    expect(templateCsv(KINDS.clients)).toContain("'+91 98765 43210");
    expect(templateCsv(KINDS.clients)).not.toMatch(/(^|,)[=+@]/m);
  });
});
