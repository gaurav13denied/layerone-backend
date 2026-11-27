/* Pure filament arithmetic, kept apart from the database so every rule can be
 * checked by hand in tests. */

/** How much of a spool an opened one still holds when entered as full / half / low. */
export const OPEN_SPOOL_FRACTION = { full: 1, half: 0.5, low: 0.25 } as const;
/** A count that differs from the ledger by more than this is flagged (spec: "count off by over 10%"). */
export const COUNT_MISMATCH_PCT = 10;
/** Average weekly use looks at this many weeks of used + waste moves. */
export const USE_WINDOW_WEEKS = 4;

/** Kilograms are kept to the gram. */
export const r3 = (n: number) => Math.round(n * 1000) / 1000;
export const r2 = (n: number) => Math.round(n * 100) / 100;

export interface OpeningInput {
  sealedSpools: number;
  openFull?: number;
  openHalf?: number;
  openLow?: number;
}

/** Opening stock: sealed spools × spool size, plus open spools as full, half or low. */
export function openingKg(o: OpeningInput, spoolKg: number): number {
  const spools =
    o.sealedSpools +
    (o.openFull ?? 0) * OPEN_SPOOL_FRACTION.full +
    (o.openHalf ?? 0) * OPEN_SPOOL_FRACTION.half +
    (o.openLow ?? 0) * OPEN_SPOOL_FRACTION.low;
  return r3(spools * spoolKg);
}

export interface BuyInput {
  kgOnHand: number;
  /** Next week's plan need for this line. */
  planNeedKg: number;
  /** Average kg used + wasted per week. */
  avgWeeklyUseKg: number;
  safetyPct: number;
  spoolKg: number;
}

export interface BuyResult {
  /** Whole spools on hand. */
  spools: number;
  /** null when nothing was used in the window, so there is no rate to divide by. */
  daysLeft: number | null;
  buyPointKg: number;
  buy: boolean;
  /** Rounded up to whole spools; 0 when there is nothing to buy. */
  buyKg: number;
  buySpools: number;
}

/**
 * Spec: buy when kg on hand < next week's plan + one week of average use + safety %.
 * The safety % is taken on (plan + one week of use).
 * Buy kg = buy point − on hand, rounded up to whole spools.
 */
export function buyRule(i: BuyInput): BuyResult {
  const spoolKg = i.spoolKg > 0 ? i.spoolKg : 1;
  const base = Math.max(0, i.planNeedKg) + Math.max(0, i.avgWeeklyUseKg);
  const buyPointKg = r3(base * (1 + i.safetyPct / 100));
  const kg = r3(i.kgOnHand);
  const buy = kg < buyPointKg;
  const buySpools = buy ? Math.ceil(r3((buyPointKg - kg) / spoolKg)) : 0;
  return {
    spools: Math.max(0, Math.floor(r3(kg / spoolKg))),
    daysLeft: i.avgWeeklyUseKg > 0 ? Math.max(0, Math.round((kg / (i.avgWeeklyUseKg / 7)) * 10) / 10) : null,
    buyPointKg,
    buy,
    buyKg: r3(buySpools * spoolKg),
    buySpools,
  };
}

/** Count check: the difference becomes a count adjust; over 10% off is a mismatch. */
export function countCheck(expectedKg: number, countedKg: number) {
  const diffKg = r3(countedKg - expectedKg);
  const pct = expectedKg > 0 ? r2((Math.abs(diffKg) / expectedKg) * 100) : diffKg !== 0 ? 100 : 0;
  return { diffKg, pct, mismatch: pct > COUNT_MISMATCH_PCT };
}
