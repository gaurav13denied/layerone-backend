/**
 * Matches the name read from a message line against the item catalog.
 *
 * Pure: the caller passes the catalog. Order of trust:
 *   1. the name (or an alias) exactly, after normalising      -> sure
 *   2. the same after taking a variant / colour word out      -> sure
 *   3. one catalog name within a small typing distance        -> NOT sure
 * Anything else is unknown: flagged with suggestions, never guessed
 * (spec: "Unknown items are flagged, never guessed").
 */

export interface CatalogItem {
  id: string;
  name: string;
  variants: string[];
  aliases: string[];
  /** Set for one client's custom model. */
  clientId: string | null;
}

export type MatchReason =
  | 'unknown_item'
  | 'typo'
  | 'ambiguous_item'
  | 'variant_missing'
  | 'variant_unknown';

export interface MatchResult {
  itemId: string | null;
  itemName: string;
  variant: string;
  sure: boolean;
  matchedBy: 'name' | 'alias' | 'typo' | null;
  reason: MatchReason | null;
  /** Catalog items a person may have meant, best first. */
  suggestions: { itemId: string; name: string }[];
}

/* ---------- normalising ---------- */

/** Short forms clients type for colours, mapped to one spelling. */
const COLOURS: Record<string, string> = {
  blk: 'black', blck: 'black', black: 'black', bk: 'black', kala: 'black',
  wht: 'white', white: 'white', wh: 'white', safed: 'white',
  red: 'red', rd: 'red', lal: 'red',
  blu: 'blue', blue: 'blue', neela: 'blue',
  grn: 'green', green: 'green', hara: 'green',
  ylw: 'yellow', yellow: 'yellow', yel: 'yellow', peela: 'yellow',
  gry: 'grey', grey: 'grey', gray: 'grey',
  org: 'orange', orange: 'orange',
  pnk: 'pink', pink: 'pink',
  prpl: 'purple', purple: 'purple',
  slvr: 'silver', silver: 'silver',
  gld: 'gold', gold: 'gold', golden: 'gold',
  brn: 'brown', brown: 'brown',
};

/** Lower case, punctuation to spaces, colour short forms spelled out, simple plurals folded. */
export function tokens(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9ऀ-ॿ]+/g, ' ')
    .trim()
    .split(' ')
    .filter(Boolean)
    .map((t) => COLOURS[t] ?? (t.length > 3 && t.endsWith('s') && !t.endsWith('ss') ? t.slice(0, -1) : t));
}
export const normalise = (text: string) => tokens(text).join(' ');
const isColour = (token: string) => Object.values(COLOURS).includes(token);

/** Levenshtein distance, stopping early once it passes `max`. */
export function editDistance(a: string, b: string, max = 3): number {
  if (a === b) return 0;
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let rowMin = i;
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      rowMin = Math.min(rowMin, cur[j]);
    }
    if (rowMin > max) return max + 1;
    prev = cur;
  }
  return prev[b.length];
}
/** One slip in a short name, two in a longer one. */
const allowedTypos = (name: string) => (name.length < 5 ? 0 : name.length < 9 ? 1 : 2);

/** Removes one run of `part` from `list`; null when it is not there. */
function without(list: string[], part: string[]): string[] | null {
  if (!part.length) return null;
  for (let i = 0; i + part.length <= list.length; i++) {
    if (part.every((p, k) => list[i + k] === p)) return [...list.slice(0, i), ...list.slice(i + part.length)];
  }
  return null;
}

/* ---------- matching ---------- */

interface Candidate {
  item: CatalogItem;
  variant: string;
  by: 'name' | 'alias';
  /** A colour word was in the text that is not one of the item's variants. */
  strayColour: boolean;
}

/** The item's variant named in the text, if any. */
function variantIn(item: CatalogItem, text: string[]): string {
  for (const v of item.variants) {
    if (without(text, tokens(v))) return v;
  }
  return '';
}

/** Ways `text` can be read as exactly this item. */
function exactReadings(item: CatalogItem, text: string[]): Candidate[] {
  const joined = text.join(' ');
  const names: [string, 'name' | 'alias'][] = [[normalise(item.name), 'name'], ...item.aliases.map((a) => [normalise(a), 'alias'] as [string, 'alias'])];
  const out: Candidate[] = [];
  for (const [name, by] of names) {
    if (!name) continue;
    // the whole text is the name (an alias like "Dragon blk" may carry the colour itself)
    if (joined === name) out.push({ item, variant: variantIn(item, text), by, strayColour: false });
    // the text is the name plus one of the item's variants
    for (const v of item.variants) {
      const rest = without(text, tokens(v));
      if (rest && rest.join(' ') === name) out.push({ item, variant: v, by, strayColour: false });
    }
    // the text is the name plus a colour the item is not sold in
    const noColour = text.filter((t) => !isColour(t));
    if (noColour.length < text.length && noColour.join(' ') === name && !variantIn(item, text)) {
      out.push({ item, variant: '', by, strayColour: true });
    }
  }
  return out;
}

function finish(c: Candidate, by: 'name' | 'alias' | 'typo', suggestions: MatchResult['suggestions'] = []): MatchResult {
  let variant = c.variant;
  let reason: MatchReason | null = by === 'typo' ? 'typo' : null;
  if (c.item.variants.length) {
    // An item sold in one variant only needs no choice.
    if (!variant && c.item.variants.length === 1 && !c.strayColour) variant = c.item.variants[0];
    if (!variant) reason = c.strayColour ? 'variant_unknown' : 'variant_missing';
  } else if (c.strayColour) {
    reason = 'variant_unknown';
  }
  return { itemId: c.item.id, itemName: c.item.name, variant, sure: reason === null, matchedBy: by, reason, suggestions };
}

/**
 * @param name     what the parser read as the item name, colour words included
 * @param catalog  the farm's active items
 * @param clientId the draft's client: their own models win over shared ones, and other clients' models never match
 */
export function matchItem(name: string, catalog: CatalogItem[], clientId: string | null): MatchResult {
  const text = tokens(name);
  const unknown: MatchResult = { itemId: null, itemName: '', variant: '', sure: false, matchedBy: null, reason: 'unknown_item', suggestions: [] };
  if (!text.length) return unknown;
  const usable = catalog.filter((i) => !i.clientId || i.clientId === clientId);

  // 1 + 2: exact, with or without a variant word
  let exact = usable.flatMap((i) => exactReadings(i, text));
  if (exact.length) {
    // a clean reading beats one with a stray colour; the client's own model beats a shared one; a name beats an alias
    const rank = (c: Candidate) => (c.strayColour ? 4 : 0) + (c.item.clientId ? 0 : 2) + (c.by === 'name' ? 0 : 1);
    const top = Math.min(...exact.map(rank));
    exact = exact.filter((c) => rank(c) === top);
    const ids = [...new Set(exact.map((c) => c.item.id))];
    if (ids.length === 1) {
      // prefer the reading that found a variant
      const pick = exact.find((c) => c.variant) ?? exact[0];
      return finish(pick, pick.by);
    }
    return { ...unknown, reason: 'ambiguous_item', suggestions: ids.slice(0, 5).map((id) => ({ itemId: id, name: usable.find((i) => i.id === id)!.name })) };
  }

  // 3: a small typing slip, in the name without variant / colour words
  const scored: { item: CatalogItem; variant: string; distance: number; strayColour: boolean }[] = [];
  for (const item of usable) {
    const variant = variantIn(item, text);
    const rest = (variant ? without(text, tokens(variant))! : text).filter((t) => variant || !isColour(t));
    const stray = !variant && rest.length < text.length;
    const typed = rest.join(' ');
    if (!typed) continue;
    let best = 99;
    for (const n of [item.name, ...item.aliases].map(normalise).filter(Boolean)) {
      const d = editDistance(typed, n, 3);
      if (d <= Math.min(allowedTypos(n), allowedTypos(typed))) best = Math.min(best, d);
    }
    if (best < 99) scored.push({ item, variant, distance: best, strayColour: stray });
  }
  scored.sort((a, b) => a.distance - b.distance || Number(!!b.item.clientId) - Number(!!a.item.clientId));
  const suggestions = suggest(text, usable, scored.map((s) => s.item));
  if (scored.length && (scored.length === 1 || scored[0].distance < scored[1].distance)) {
    const s = scored[0];
    return finish({ item: s.item, variant: s.variant, by: 'name', strayColour: s.strayColour }, 'typo', suggestions);
  }
  return { ...unknown, reason: scored.length > 1 ? 'ambiguous_item' : 'unknown_item', suggestions };
}

/** Up to five items worth offering: near misses first, then names sharing a word. */
function suggest(text: string[], catalog: CatalogItem[], first: CatalogItem[]) {
  const words = new Set(text.filter((t) => !isColour(t) && t.length > 2));
  const sharing = catalog
    .map((item) => ({ item, hits: [item.name, ...item.aliases].flatMap(tokens).filter((t) => words.has(t)).length }))
    .filter((x) => x.hits > 0)
    .sort((a, b) => b.hits - a.hits)
    .map((x) => x.item);
  const seen = new Set<string>();
  return [...first, ...sharing]
    .filter((i) => (seen.has(i.id) ? false : (seen.add(i.id), true)))
    .slice(0, 5)
    .map((i) => ({ itemId: i.id, name: i.name }));
}

/**
 * The wording to remember as an alias when a person confirms that `name`
 * means `item` in `variant`: the client's words without the variant, so
 * "Dragon blk" teaches "Dragon" and next time "Dragon wht" matches too.
 * Returns '' when there is nothing new to learn.
 */
export function aliasToLearn(name: string, item: Pick<CatalogItem, 'name' | 'aliases' | 'variants'>, variant: string): string {
  const text = tokens(name);
  let rest = variant ? (without(text, tokens(variant)) ?? text) : text;
  if (!rest.length) rest = text;
  const alias = rest.join(' ');
  if (alias.length < 2 || alias.length > 80 || /^\d+$/.test(alias)) return '';
  const known = [item.name, ...item.aliases].map(normalise);
  if (known.includes(alias)) return '';
  // Keep the client's own spelling and capitals when the variant was not part of it.
  const original = name.trim().replace(/\s+/g, ' ');
  return normalise(original) === alias && original.length <= 80 ? original : alias;
}

/* ---------- merging ---------- */

export interface Mergeable {
  raw: string;
  raws: string[];
  itemId: string | null;
  variant: string;
  qty: number | null;
  packOf: number;
  note: string;
  sure: boolean;
  /** Set when the variant is still open: nobody knows yet whether two such lines are the same thing. */
  keepApart?: boolean;
}

/**
 * Spec "Same item twice: merged into one line, both raw lines kept".
 * Only lines matched to the same item, variant and pack size are merged;
 * unknown lines stay apart because nobody knows yet whether they are the same.
 */
export function mergeLines<T extends Mergeable>(lines: T[]): T[] {
  const out: T[] = [];
  const at = new Map<string, number>();
  for (const line of lines) {
    const key = line.itemId && line.qty !== null && !line.keepApart ?`${line.itemId}|${line.variant}|${line.packOf}` : '';
    const i = key ? at.get(key) : undefined;
    if (i === undefined) {
      if (key) at.set(key, out.length);
      out.push({ ...line, raws: [...line.raws] });
      continue;
    }
    const kept = out[i];
    kept.qty = (kept.qty ?? 0) + (line.qty ?? 0);
    kept.raws = [...kept.raws, ...line.raws];
    kept.raw = kept.raws.join('\n');
    kept.sure = kept.sure && line.sure;
    kept.note = [kept.note, line.note].filter(Boolean).join(' + ');
  }
  return out;
}
