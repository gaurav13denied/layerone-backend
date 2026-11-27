import { parseDueDate, parseItemLine, parseListBody, parseMessage, readTag } from './whatsapp.parser.js';

const line = (raw: string) => {
  const { name, qty, packOf, wording, sure, problem } = parseItemLine(raw);
  return { name, qty, packOf, wording, sure, problem };
};
const ok = (name: string, qty: number, packOf = 1, wording = '') => ({ name, qty, packOf, wording, sure: true, problem: null });

describe('WhatsApp message parser', () => {
  describe('the tag on line one', () => {
    it('reads the farm tag, #ADD and #STATUS, in any case', () => {
      expect(readTag('#ORDER Orbit Toys')).toEqual({ command: 'order', rest: 'Orbit Toys' });
      expect(readTag('#order')).toEqual({ command: 'order', rest: '' });
      expect(readTag('  #Order: Orbit Toys ')).toEqual({ command: 'order', rest: 'Orbit Toys' });
      expect(readTag('#ADD Orbit Toys')).toEqual({ command: 'add', rest: 'Orbit Toys' });
      expect(readTag('#STATUS')).toEqual({ command: 'status', rest: '' });
    });

    it('uses the tag the farm configured', () => {
      expect(readTag('#PO Orbit Toys', '#PO')).toEqual({ command: 'order', rest: 'Orbit Toys' });
      expect(readTag('#ORDER Orbit Toys', '#PO').command).toBeNull();
    });

    it('does not fire on normal chat or on a longer word', () => {
      expect(readTag('Hello, please send 40 dragons').command).toBeNull();
      expect(readTag('#ORDERS for next week').command).toBeNull();
      expect(readTag('my #ORDER is late').command).toBeNull();
    });

    it('no tag, no action: nothing is read at all', () => {
      const p = parseMessage('Desk Dragon black - 40\nRing stand x 30', { orderDate: '2026-10-29' });
      expect(p.command).toBeNull();
      expect(p.lines).toEqual([]);
    });

    it('the tag must be on line one', () => {
      expect(parseMessage('Hi\n#ORDER\nRing stand x 30', { orderDate: '2026-10-29' }).command).toBeNull();
    });
  });

  it("reads the spec's example message exactly", () => {
    const p = parseMessage(
      ['#ORDER Orbit Toys', 'ref: PO-2311', 'type: bulk', 'due: 5 Nov', 'Desk Dragon black - 40', 'Desk Dragon white - 40', 'Ring stand x 30', 'Cable clip 10'].join('\n'),
      { orderDate: '2026-10-29' },
    );
    expect(p.command).toBe('order');
    expect(p.headerRest).toBe('Orbit Toys');
    expect(p.headerAsLine).toBeNull();
    expect(p.ref).toEqual({ value: 'PO-2311', raw: 'ref: PO-2311' });
    expect(p.type).toEqual({ value: 'bulk', raw: 'type: bulk' });
    expect(p.due).toEqual({ value: '2026-11-05', raw: 'due: 5 Nov' });
    expect(p.headerProblems).toEqual([]);
    expect(p.lines).toEqual([
      { raw: 'Desk Dragon black - 40', name: 'Desk Dragon black', qty: 40, packOf: 1, wording: '', sure: true, problem: null },
      { raw: 'Desk Dragon white - 40', name: 'Desk Dragon white', qty: 40, packOf: 1, wording: '', sure: true, problem: null },
      { raw: 'Ring stand x 30', name: 'Ring stand', qty: 30, packOf: 1, wording: '', sure: true, problem: null },
      { raw: 'Cable clip 10', name: 'Cable clip', qty: 10, packOf: 1, wording: '', sure: true, problem: null },
    ]);
  });

  describe('item lines', () => {
    it.each([
      ['Desk Dragon black - 40', ok('Desk Dragon black', 40)],
      ['Ring stand x 30', ok('Ring stand', 30)],
      ['Cable clip 10', ok('Cable clip', 10)],
      ['Desk Dragon 40 piece', ok('Desk Dragon', 40)],
      ['Desk Dragon blk 40 pcs', ok('Desk Dragon blk', 40)],
      ['Dragon wht - 40pcs', ok('Dragon wht', 40)],
      ['Ring stand 40 nag', ok('Ring stand', 40)],
      ['Ring stand 40 nos.', ok('Ring stand', 40)],
      ['Ring stand: 30', ok('Ring stand', 30)],
      ['Ring stand = 30', ok('Ring stand', 30)],
      ['Ring stand-30', ok('Ring stand', 30)],
      ['Ring stand – 30', ok('Ring stand', 30)],
      ['Ring stand x30', ok('Ring stand', 30)],
      ['Ring stand × 30', ok('Ring stand', 30)],
      ['Ring stand qty 30', ok('Ring stand', 30)],
      ['40 Desk Dragon black', ok('Desk Dragon black', 40)],
      ['40 x Ring stand', ok('Ring stand', 40)],
      ['40 pcs Ring stand', ok('Ring stand', 40)],
      ['40 - Ring stand', ok('Ring stand', 40)],
      ['Cable clip 1,000', ok('Cable clip', 1000)],
      ['1. Desk Dragon black - 40', ok('Desk Dragon black', 40)],
      ['2) Ring stand x 30', ok('Ring stand', 30)],
      ['• Cable clip 10', ok('Cable clip', 10)],
      ['- Cable clip 10', ok('Cable clip', 10)],
      ['Desk Dragon 40 black', ok('Desk Dragon black', 40)],
      ['T-Rex black - 40', ok('T-Rex black', 40)],
      ['Model 3 stand - 40', ok('Model 3 stand', 40)],
      ['Model 3 stand 40', ok('Model 3 stand', 40)],
      ['Model 3 stand 40 pcs', ok('Model 3 stand', 40)],
    ])('%s', (raw, expected) => {
      expect(line(raw)).toEqual(expected);
    });

    it('pairs become pieces through the pack size, and the PO wording is kept', () => {
      expect(line('Shoe tree 20 pairs')).toEqual(ok('Shoe tree', 20, 2, '20 pairs'));
      expect(line('Shoe tree - 20 pair')).toEqual(ok('Shoe tree', 20, 2, '20 pair'));
      expect(line('20 jodi Shoe tree')).toEqual(ok('Shoe tree', 20, 2, '20 jodi'));
      const p = parseItemLine('Shoe tree 20 pairs');
      expect(p.qty! * p.packOf).toBe(40);
    });

    it('flags what it cannot read instead of guessing', () => {
      // no digits at all: number words are out of scope
      expect(line('Ring stand do darjan')).toEqual({ name: 'Ring stand do darjan', qty: null, packOf: 1, wording: '', sure: false, problem: 'no_quantity' });
      expect(line('please send fast')).toMatchObject({ qty: null, sure: false, problem: 'no_quantity' });
      expect(line('Ring stand')).toMatchObject({ name: 'Ring stand', qty: null, sure: false, problem: 'no_quantity' });
      // a quantity with no name
      expect(line('40 pcs')).toMatchObject({ name: '', qty: 40, sure: false, problem: 'no_name' });
      // zero and absurd quantities
      expect(line('Ring stand - 0')).toMatchObject({ qty: null, sure: false, problem: 'bad_quantity' });
      expect(line('Ring stand - 99999999')).toMatchObject({ qty: null, sure: false, problem: 'bad_quantity' });
      // two numbers and nothing to say which is the quantity
      expect(line('40 Model 3')).toMatchObject({ sure: false, problem: 'ambiguous_quantity' });
      // a set has no known size
      expect(line('Coaster 5 sets')).toMatchObject({ name: 'Coaster', qty: 5, packOf: 1, wording: '5 sets', sure: false, problem: 'unit_unknown_size' });
      // a decimal is not a piece count
      expect(line('Ring stand 2.5')).toMatchObject({ qty: null, sure: false });
    });

    it('reads a dozen as 12 but asks a person to confirm', () => {
      expect(line('Ring stand 2 dozen')).toEqual({ name: 'Ring stand', qty: 2, packOf: 12, wording: '2 dozen', sure: false, problem: null });
    });
  });

  describe('due dates', () => {
    const on = '2026-10-29';
    it.each([
      ['5 Nov', '2026-11-05'],
      ['5th Nov', '2026-11-05'],
      ['5 November', '2026-11-05'],
      ['5 Nov 2026', '2026-11-05'],
      ['5-Nov-26', '2026-11-05'],
      ['Nov 5', '2026-11-05'],
      ['05/11', '2026-11-05'],
      ['5/11/2026', '2026-11-05'],
      ['5-11-2026', '2026-11-05'],
      ['05.11.26', '2026-11-05'],
      ['2026-11-05', '2026-11-05'],
      ['today', '2026-10-29'],
      ['tomorrow', '2026-10-30'],
    ])('%s', (text, expected) => {
      expect(parseDueDate(text, on)).toBe(expected);
    });

    it('a date without a year rolls into next year only when it would be far in the past', () => {
      expect(parseDueDate('5 Jan', '2026-12-28')).toBe('2027-01-05');
      // a few weeks back is more likely a mistake: kept, so the reviewer sees it
      expect(parseDueDate('5 Nov', '2026-11-27')).toBe('2026-11-05');
    });

    it('rejects what is not a real date', () => {
      expect(parseDueDate('31/02', on)).toBeNull();
      expect(parseDueDate('soon', on)).toBeNull();
      expect(parseDueDate('40', on)).toBeNull();
      expect(parseDueDate('', on)).toBeNull();
    });
  });

  describe('header lines', () => {
    const parse = (body: string) => parseMessage(`#ORDER\n${body}`, { orderDate: '2026-10-29' });

    it('ref, type and due are optional and can sit anywhere', () => {
      const p = parse('Ring stand x 30\nDue: 05/11\nPO: 77\nTYPE: Small');
      expect(p.due?.value).toBe('2026-11-05');
      expect(p.ref?.value).toBe('77');
      expect(p.type?.value).toBe('small');
      expect(p.lines.map((l) => l.name)).toEqual(['Ring stand']);
    });

    it('a missing due date is left for the default (order date + days)', () => {
      const p = parse('Ring stand x 30');
      expect(p.due).toBeNull();
      expect(p.ref).toBeNull();
      expect(p.type).toBeNull();
    });

    it('reports a header it cannot read and does not turn it into an item', () => {
      const p = parse('due: soon\ntype: wholesale\nRing stand x 30');
      expect(p.due).toBeNull();
      expect(p.type).toBeNull();
      expect(p.headerProblems).toHaveLength(2);
      expect(p.lines).toHaveLength(1);
    });

    it('accepts "due 5 Nov" without a colon, but keeps item names that start with those words', () => {
      expect(parse('due 5 Nov\nRing stand x 30').due?.value).toBe('2026-11-05');
      const p = parse('Type C holder - 40');
      expect(p.type).toBeNull();
      expect(p.lines[0]).toMatchObject({ name: 'Type C holder', qty: 40 });
    });
  });

  it('an item written on the tag line is offered as a line, a client name is not', () => {
    expect(parseMessage('#ORDER Ring stand - 30', { orderDate: '2026-10-29' }).headerAsLine).toMatchObject({ name: 'Ring stand', qty: 30 });
    expect(parseMessage('#ORDER Orbit Toys\nRing stand - 30', { orderDate: '2026-10-29' }).headerAsLine).toBeNull();
  });

  it('skips blank lines and Windows line endings', () => {
    const p = parseMessage('#ORDER\r\n\r\nRing stand x 30\r\n\r\n  Cable clip 10  \r\n', { orderDate: '2026-10-29' });
    expect(p.lines.map((l) => [l.raw, l.qty])).toEqual([['Ring stand x 30', 30], ['Cable clip 10', 10]]);
  });

  it('reads a quoted client list that has no tag (route A)', () => {
    const p = parseListBody('Desk Dragon blk 40 pcs\ndue: 5 Nov\nRing stand 30', '2026-10-29');
    expect(p.due?.value).toBe('2026-11-05');
    expect(p.lines.map((l) => [l.name, l.qty])).toEqual([['Desk Dragon blk', 40], ['Ring stand', 30]]);
  });
});
