import { type CatalogItem, aliasToLearn, editDistance, matchItem, mergeLines, normalise } from './whatsapp.matcher.js';

const dragon: CatalogItem = { id: 'dragon', name: 'Desk Dragon', variants: ['Black', 'White'], aliases: [], clientId: null };
const ring: CatalogItem = { id: 'ring', name: 'Ring Stand', variants: [], aliases: [], clientId: null };
const clip: CatalogItem = { id: 'clip', name: 'Cable Clip', variants: [], aliases: ['wire holder'], clientId: null };
const mono: CatalogItem = { id: 'mono', name: 'Phone Dock', variants: ['Grey'], aliases: [], clientId: null };
const custom: CatalogItem = { id: 'custom', name: 'Orbit Rocket', variants: [], aliases: [], clientId: 'orbit' };
const catalog = [dragon, ring, clip, mono, custom];

const m = (name: string, clientId: string | null = null, list = catalog) => matchItem(name, list, clientId);

describe('WhatsApp item matcher', () => {
  it('normalises case, punctuation, colour short forms and simple plurals', () => {
    expect(normalise('  Desk-Dragon  BLK ')).toBe('desk dragon black');
    expect(normalise('Ring Stands')).toBe('ring stand');
    expect(normalise('wht')).toBe('white');
    expect(normalise('Glass')).toBe('glass');
  });

  it('matches the exact name, in any case', () => {
    expect(m('ring stand')).toMatchObject({ itemId: 'ring', variant: '', sure: true, matchedBy: 'name', reason: null });
    expect(m('RING-STAND')).toMatchObject({ itemId: 'ring', sure: true });
    expect(m('Ring stands')).toMatchObject({ itemId: 'ring', sure: true });
  });

  it('maps colour words to the item\'s variants: black / blk, white / wht', () => {
    expect(m('Desk Dragon black')).toMatchObject({ itemId: 'dragon', variant: 'Black', sure: true });
    expect(m('Desk Dragon blk')).toMatchObject({ itemId: 'dragon', variant: 'Black', sure: true });
    expect(m('Desk Dragon wht')).toMatchObject({ itemId: 'dragon', variant: 'White', sure: true });
    expect(m('white desk dragon')).toMatchObject({ itemId: 'dragon', variant: 'White', sure: true });
  });

  it('finds the item but asks for the variant when none was written', () => {
    expect(m('Desk Dragon')).toMatchObject({ itemId: 'dragon', variant: '', sure: false, reason: 'variant_missing' });
  });

  it('fills the only variant of a one-variant item', () => {
    expect(m('Phone dock')).toMatchObject({ itemId: 'mono', variant: 'Grey', sure: true });
  });

  it('flags a colour the item is not sold in', () => {
    expect(m('Desk Dragon red')).toMatchObject({ itemId: 'dragon', variant: '', sure: false, reason: 'variant_unknown' });
    expect(m('Ring stand black')).toMatchObject({ itemId: 'ring', variant: '', sure: false, reason: 'variant_unknown' });
  });

  it('matches aliases, with or without a variant word', () => {
    expect(m('Wire holder')).toMatchObject({ itemId: 'clip', sure: true, matchedBy: 'alias' });
    const learned = [{ ...dragon, aliases: ['Dragon blk'] }, ring];
    expect(m('Dragon blk', null, learned)).toMatchObject({ itemId: 'dragon', variant: 'Black', sure: true, matchedBy: 'alias' });
    const short = [{ ...dragon, aliases: ['Dragon'] }, ring];
    expect(m('Dragon wht', null, short)).toMatchObject({ itemId: 'dragon', variant: 'White', sure: true, matchedBy: 'alias' });
  });

  it('accepts a small typing slip but never as sure', () => {
    // a short name allows no slip at all, a medium one a single slip
    const short: CatalogItem[] = [{ id: 'hook', name: 'Hook', variants: [], aliases: [], clientId: null }, { id: 'bracket', name: 'Bracket', variants: [], aliases: [], clientId: null }];
    expect(m('Hok', null, short)).toMatchObject({ itemId: null });
    expect(m('Brakcet', null, short)).toMatchObject({ itemId: null }); // two slips in seven letters
    expect(m('Braket', null, short)).toMatchObject({ itemId: 'bracket', sure: false, reason: 'typo' });
    expect(m('Ring stnad')).toMatchObject({ itemId: 'ring', sure: false, reason: 'typo' });
    expect(m('Ring stan')).toMatchObject({ itemId: 'ring', sure: false, matchedBy: 'typo', reason: 'typo' });
    expect(m('Desk Dragn black')).toMatchObject({ itemId: 'dragon', variant: 'Black', sure: false, matchedBy: 'typo', reason: 'typo' });
    expect(m('Cabel clip')).toMatchObject({ itemId: 'clip', sure: false, reason: 'typo' });
  });

  it('flags unknown items and never guesses', () => {
    const r = m('Moon lamp');
    expect(r).toMatchObject({ itemId: null, sure: false, reason: 'unknown_item' });
    const near = m('Dragon egg');
    expect(near.itemId).toBeNull();
    expect(near.suggestions).toEqual([{ itemId: 'dragon', name: 'Desk Dragon' }]);
    expect(m('')).toMatchObject({ itemId: null, sure: false });
  });

  it('does not pick between two items that are equally close', () => {
    const twins: CatalogItem[] = [
      { id: 'a', name: 'Cable Clip A', variants: [], aliases: [], clientId: null },
      { id: 'b', name: 'Cable Clip B', variants: [], aliases: [], clientId: null },
    ];
    const r = m('Cable clip C', null, twins);
    expect(r).toMatchObject({ itemId: null, sure: false, reason: 'ambiguous_item' });
    expect(r.suggestions.map((s) => s.itemId).sort()).toEqual(['a', 'b']);
  });

  it('keeps one client\'s own model away from other clients, and prefers it for its own client', () => {
    expect(m('Orbit rocket', 'orbit')).toMatchObject({ itemId: 'custom', sure: true });
    expect(m('Orbit rocket', 'someone-else')).toMatchObject({ itemId: null });
    expect(m('Orbit rocket', null)).toMatchObject({ itemId: null });
    const both: CatalogItem[] = [
      { id: 'shared', name: 'Rocket', variants: [], aliases: [], clientId: null },
      { id: 'own', name: 'Rocket', variants: [], aliases: [], clientId: 'orbit' },
    ];
    expect(m('Rocket', 'orbit', both).itemId).toBe('own');
    expect(m('Rocket', 'other', both).itemId).toBe('shared');
  });

  it('edit distance', () => {
    expect(editDistance('ring stand', 'ring stand')).toBe(0);
    expect(editDistance('ring stan', 'ring stand')).toBe(1);
    expect(editDistance('cabel clip', 'cable clip')).toBe(2);
    expect(editDistance('abc', 'xyzxyz')).toBeGreaterThan(3);
  });

  describe('alias learning', () => {
    it('learns the client\'s wording without the variant word', () => {
      expect(aliasToLearn('Dragon blk', dragon, 'Black')).toBe('dragon');
      expect(aliasToLearn('Drgn', dragon, 'White')).toBe('Drgn');
      expect(aliasToLearn('Stand for rings', ring, '')).toBe('Stand for rings');
    });
    it('learns nothing that is already known', () => {
      expect(aliasToLearn('Desk Dragon black', dragon, 'Black')).toBe('');
      expect(aliasToLearn('desk  dragon', dragon, '')).toBe('');
      expect(aliasToLearn('Wire holder', clip, '')).toBe('');
      expect(aliasToLearn('', ring, '')).toBe('');
      expect(aliasToLearn('40', ring, '')).toBe('');
    });
  });

  describe('same item twice', () => {
    const l = (raw: string, itemId: string | null, variant: string, qty: number | null, extra = {}) => ({
      raw, raws: [raw], itemId, variant, qty, packOf: 1, note: '', sure: true, ...extra,
    });
    it('merges into one line and keeps both raw lines', () => {
      const out = mergeLines([
        l('Desk Dragon black - 40', 'dragon', 'Black', 40),
        l('Ring stand x 30', 'ring', '', 30),
        l('Dragon blk 10', 'dragon', 'Black', 10),
      ]);
      expect(out).toHaveLength(2);
      expect(out[0]).toMatchObject({ itemId: 'dragon', variant: 'Black', qty: 50, raws: ['Desk Dragon black - 40', 'Dragon blk 10'], raw: 'Desk Dragon black - 40\nDragon blk 10' });
      expect(out[1]).toMatchObject({ itemId: 'ring', qty: 30 });
    });
    it('keeps different variants, pack sizes and unknown lines apart, and one unsure line makes the merged line unsure', () => {
      expect(mergeLines([l('a', 'dragon', 'Black', 1), l('b', 'dragon', 'White', 1)])).toHaveLength(2);
      expect(mergeLines([l('a', 'ring', '', 1), l('b', 'ring', '', 1, { packOf: 2 })])).toHaveLength(2);
      expect(mergeLines([l('Moon lamp 5', null, '', 5), l('Moon lamp 5', null, '', 5)])).toHaveLength(2);
      expect(mergeLines([l('a', 'ring', '', 1), l('b', 'ring', '', 2, { sure: false })])[0]).toMatchObject({ qty: 3, sure: false });
    });
  });
});
