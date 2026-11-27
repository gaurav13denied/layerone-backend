/**
 * The seams between the weekly plan and the areas next to it. This file
 * imports nothing from other areas on purpose, so Filament, Calendar and
 * Online orders can import it without a circular dependency.
 *
 *  - Online orders -> plan: `setRestockSource(...)` (shelf restocks to plan, shelf harvests).
 *  - plan -> Filament:      `planFilamentNeed(tenantId)` / `planFilamentNeedByLine(tenantId)`.
 *  - plan -> Calendar:      `nextJobFor(tenantId, printerId)` / `nextJobsFor(tenantId, printerIds)`.
 */

type Tid = { toString(): string } | string;

/* ---------- shelf restocks (owned by Online orders) ---------- */

export interface RestockRequest {
  id: string;
  itemId: string;
  variant: string;
  locationId: string;
  pieces: number;
  /** requested = to place; planned = on a plan, not harvested yet. */
  status: string;
}
export interface ShelfHarvest {
  itemId: string;
  variant: string;
  locationId?: string;
  pieces: number;
  refType: string;
  refId: string;
  by?: string | null;
  at?: Date;
}
export interface RestockSource {
  /** False for the built-in "none" source: shelf rows cannot be credited. */
  connected: boolean;
  openRestockRequests(tenantId: Tid): Promise<RestockRequest[]>;
  markRestockPlanned(tenantId: Tid, id: string): Promise<unknown>;
  /** Good pieces of a shelf row go on the shelf. */
  addShelfHarvest(tenantId: Tid, input: ShelfHarvest): Promise<unknown>;
}

/** Until Online orders registers itself there are no restocks and no shelf to credit. */
export const NO_RESTOCK_SOURCE: RestockSource = {
  connected: false,
  openRestockRequests: async () => [],
  markRestockPlanned: async () => null,
  addShelfHarvest: async () => null,
};
let restockSource: RestockSource = NO_RESTOCK_SOURCE;
export const setRestockSource = (source: RestockSource | null) => {
  restockSource = source ?? NO_RESTOCK_SOURCE;
};
export const getRestockSource = () => restockSource;

/* ---------- what other areas ask the plan ---------- */

export interface FilamentNeed {
  locationId: string;
  material: string;
  brand: string;
  colour: string;
  kg: number;
}
export interface PlanNextJob {
  /** e.g. "Ring Stand ×12" */
  label: string;
  /** Minutes for one plate. */
  minutes: number | null;
  /** Order reference, or "Shelf restock". */
  orderRef: string;
  /** e.g. "PLA PolyMax Black" */
  filament: string;
  itemId: string;
  itemName: string;
  variant: string;
  piecesPerPlate: number;
  platesLeft: number;
  planRowId: string;
  orderLineId: string | null;
  /** A run of 8 hours or more. */
  longRun: boolean;
}

export interface PlanHooks {
  filamentNeed(tenantId: Tid): Promise<FilamentNeed[]>;
  filamentNeedByLine(tenantId: Tid): Promise<Map<string, number>>;
  nextJobs(tenantId: Tid, printerIds: string[]): Promise<Record<string, PlanNextJob | null>>;
}
let hooks: PlanHooks | null = null;
/** PlanService registers itself here when the app starts. */
export const registerPlanHooks = (h: PlanHooks | null) => {
  hooks = h;
};

/** Kg of filament the plan needs next week, per location and material + brand + colour. */
export async function planFilamentNeed(tenantId: Tid): Promise<FilamentNeed[]> {
  return hooks ? hooks.filamentNeed(tenantId) : [];
}
/** The same need keyed by Filament's own line id (lines that exist only). Shape of `getPlanNeed`. */
export async function planFilamentNeedByLine(tenantId: Tid): Promise<Map<string, number>> {
  return hooks ? hooks.filamentNeedByLine(tenantId) : new Map();
}
/** The first unfinished row on the printer's published plan list; null when there is none. */
export async function nextJobFor(tenantId: Tid, printerId: string): Promise<PlanNextJob | null> {
  return hooks ? ((await hooks.nextJobs(tenantId, [printerId]))[printerId] ?? null) : null;
}
/** Shape of Calendar's `NextJobProvider`. */
export async function nextJobsFor(tenantId: Tid, printerIds: string[]): Promise<Record<string, PlanNextJob | null>> {
  return hooks ? hooks.nextJobs(tenantId, printerIds) : {};
}
