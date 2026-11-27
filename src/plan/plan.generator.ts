/**
 * The weekly plan generator. Pure: no database, no clock. Everything it needs
 * comes in as plain data, so each of the spec's seven rules is unit-tested.
 *
 *  1. Latest start = due date − delivery days from that location − packing buffer
 *  2. Earliest latest-start goes first; urgent orders jump the queue; shelf restocks fill free hours
 *  3. Only printers that can print it (AMS, allowed models, material when known)
 *  4. Same colour on the same printer where possible
 *  5. Fill the printer with the most free hours, in any location
 *  6. When time is short, the location with fewer delivery days wins
 *  7. Locked jobs never move; what still doesn't fit goes on a list with a suggested fix.
 *     A lock on a printer that is gone (deleted or out of service) holds nothing: the work is planned again.
 */

export const DAY_MS = 86_400_000;
/** Spec: 16 hours a day per printer until there are 4 weeks of real job data. */
export const DEFAULT_HOURS_PER_DAY = 16;
export const CAPACITY_WEEKS = 4;
/** Runs this long are marked "start before you leave". */
export const LONG_RUN_HOURS = 8;
/** Carried-over work is flagged after this many weeks. */
export const CARRY_FLAG_WEEKS = 2;

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const EPS = 1e-6;
export const addDays = (d: Date, n: number) => new Date(d.getTime() + n * DAY_MS);
export const dayDiff = (a: Date, b: Date) => Math.round((a.getTime() - b.getTime()) / DAY_MS);
export const shortDate = (d: Date) => `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`;
const r1 = (n: number) => Math.round(n * 10) / 10;
const r2 = (n: number) => Math.round(n * 100) / 100;
const same = (a: string | undefined, b: string | undefined) => (a ?? '').trim().toLowerCase() === (b ?? '').trim().toLowerCase();
export const itemKey = (itemId: string, variant: string) => `${itemId}|${(variant ?? '').trim().toLowerCase()}`;

export interface GenLocation {
  id: string;
  name: string;
  deliveryDays: number;
  packingBufferDays: number;
}
export interface GenPrinter {
  id: string;
  name: string;
  model: string;
  hasAMS: boolean;
  locationId: string;
  /** Real capacity for a full week, in hours. */
  hoursPerWeek: number;
  /** Materials it can print; empty or missing = not recorded, so not checked. */
  materials?: string[];
}
export interface GenProfile {
  itemId: string;
  variant: string;
  piecesPerPlate: number;
  minutesPerPlate: number;
  gramsPerPiece?: number;
  material?: string;
  brand?: string;
  colour?: string;
  multiColour?: { material: string; brand: string; colour: string; grams: number }[];
  needsAMS?: boolean;
  allowedModels?: string[];
}
export interface GenDemand {
  kind: 'order' | 'shelf';
  /** Order line id, or the shelf restock request id. */
  id: string;
  orderId?: string;
  orderRef?: string;
  client?: string;
  itemId: string;
  variant: string;
  itemName: string;
  /** Pieces left to print: ordered − printed. */
  pieces: number;
  /** Calendar day (UTC midnight); null for shelf restocks. */
  dueDate: Date | null;
  urgent?: boolean;
  /** Shelf restocks: the location whose shelf it fills. */
  locationId?: string;
}
export interface GenAllocation {
  kind: 'order' | 'shelf';
  orderLineId: string | null;
  orderId: string | null;
  restockId: string;
  qty: number;
  printed: number;
  dueDate: Date | null;
  late: boolean;
}
export interface GenRow {
  printerId: string;
  locationId: string | null;
  itemId: string;
  variant: string;
  plates: number;
  pieces: number;
  estHours: number;
  allocations: GenAllocation[];
  locked: boolean;
  carriedCount: number;
  eveningStart: boolean;
  printedPieces: number;
  seq: number;
  piecesPerPlate: number;
  minutesPerPlate: number;
  gramsPerPiece: number;
  filamentLine: { material: string; brand: string; colour: string };
  multiColour: { material: string; brand: string; colour: string; grams: number }[];
  /** Planned pieces per day, Monday first. */
  days: number[];
  why: string[];
}
export interface NotFit {
  kind: 'order' | 'shelf';
  demandId: string;
  orderId: string | null;
  orderRef: string;
  client: string;
  itemId: string;
  variant: string;
  itemName: string;
  qty: number;
  dueDate: string | null;
  reason: string;
  fix: string;
  /** 'profile' sends the person to the Profiles tab. */
  code: 'profile' | 'no_printer' | 'cannot_print' | 'too_long' | 'no_hours';
}
export interface AtRisk {
  orderId: string;
  orderRef: string;
  client: string;
  dueDate: string;
  /** "Won't make 5 Nov" */
  text: string;
  reason: string;
}
export interface GenInput {
  /** Monday, UTC midnight. */
  weekStart: Date;
  /** The farm's calendar day, UTC midnight. A plan made mid-week only has the days left. */
  today: Date;
  locations: GenLocation[];
  printers: GenPrinter[];
  profiles: GenProfile[];
  demand: GenDemand[];
  /** Rows a person locked: they keep their printer, plates and allocations. */
  locked?: GenRow[];
  /** Printers that locked rows name but that cannot print any more: id -> why, e.g. "P2, which has been deleted". */
  unavailable?: Record<string, string>;
  /** Weeks each item has already been carried: itemKey -> count. */
  carried?: Record<string, number>;
}
export interface GenResult {
  rows: GenRow[];
  notFit: NotFit[];
  atRisk: AtRisk[];
  capacityUsedPct: number;
  /** Hours each printer has for this plan: printerId -> hours. */
  capacity: Record<string, number>;
  usedHours: Record<string, number>;
}

/** Rule 1. */
export function latestStart(dueDate: Date, loc: Pick<GenLocation, 'deliveryDays' | 'packingBufferDays'>): Date {
  return addDays(dueDate, -(loc.deliveryDays + loc.packingBufferDays));
}

/** The exact profile for the variant, else the item's profile with no variant. */
export function profileFor<T extends { itemId: string; variant: string }>(profiles: T[], itemId: string, variant: string): T | null {
  return (
    profiles.find((p) => p.itemId === itemId && same(p.variant, variant)) ??
    profiles.find((p) => p.itemId === itemId && !p.variant) ??
    null
  );
}

/** Rule 3. Returns '' when the printer can print it, else why not. */
export function cannotPrint(p: GenProfile, printer: GenPrinter): string {
  if (p.needsAMS && !printer.hasAMS) return 'needs AMS';
  const models = (p.allowedModels ?? []).filter(Boolean);
  if (models.length && !models.some((m) => same(m, printer.model))) return `only allowed on ${models.join(', ')}`;
  const mats = (printer.materials ?? []).filter(Boolean);
  if (mats.length && p.material && !mats.some((m) => same(m, p.material))) return `${printer.name} does not print ${p.material}`;
  return '';
}

/**
 * Real capacity of one printer for a full week (spec: "Real capacity").
 * Until the job log goes back 4 weeks it is the default 16 hours a day; after
 * that it is the average busy hours per week over the last 4 weeks.
 */
export function weeklyCapacityHours(
  jobs: { startedAt: Date; minutes: number }[],
  weekStart: Date,
  defaultHoursPerDay = DEFAULT_HOURS_PER_DAY,
): { hours: number; learned: boolean } {
  const fallback = { hours: defaultHoursPerDay * 7, learned: false };
  const from = addDays(weekStart, -7 * CAPACITY_WEEKS).getTime();
  const to = weekStart.getTime();
  const before = jobs.filter((j) => j.startedAt.getTime() < to);
  if (!before.length || Math.min(...before.map((j) => j.startedAt.getTime())) > from) return fallback;
  const minutes = before.filter((j) => j.startedAt.getTime() >= from).reduce((s, j) => s + Math.max(0, j.minutes), 0);
  // A printer that sat idle is not written off: it keeps at least one default day a week.
  const hours = Math.min(168, Math.max(defaultHoursPerDay, minutes / 60 / CAPACITY_WEEKS));
  return { hours: r1(hours), learned: true };
}

const colourKey = (f: { material?: string; brand?: string; colour?: string }) =>
  f.colour ? [f.material, f.brand, f.colour].map((s) => (s ?? '').trim().toLowerCase()).join('|') : '';

export function generatePlan(input: GenInput): GenResult {
  const { weekStart, locations } = input;
  const firstDay = Math.min(6, Math.max(0, dayDiff(input.today, weekStart)));
  const daysLeft = 7 - firstDay;
  const locById = new Map(locations.map((l) => [l.id, l]));
  const multiLocation = new Set(input.printers.map((p) => p.locationId)).size > 1;

  interface Slot {
    printer: GenPrinter;
    loc: GenLocation | null;
    perDay: number;
    cap: number;
    used: number;
    colours: Set<string>;
  }
  const slots: Slot[] = input.printers.map((printer) => ({
    printer,
    loc: locById.get(printer.locationId) ?? null,
    perDay: printer.hoursPerWeek / 7,
    cap: (printer.hoursPerWeek / 7) * daysLeft,
    used: 0,
    colours: new Set<string>(),
  }));
  const slotById = new Map(slots.map((s) => [s.printer.id, s]));

  /* Rule 7: locked rows keep their place and take their hours and demand first. */
  const rows: GenRow[] = [];
  const lockedQty = new Map<string, number>();
  /** Work that was locked on a printer that cannot print: demand id -> what happened. */
  const stranded = new Map<string, { qty: number; where: Set<string> }>();
  const demandId = (a: GenAllocation) => (a.kind === 'order' ? String(a.orderLineId) : a.restockId);
  for (const row of input.locked ?? []) {
    const slot = slotById.get(row.printerId);
    if (!slot) {
      // the row is not kept and covers nothing, so its unprinted pieces stay in the queue below
      for (const a of row.allocations) {
        const qty = Math.max(0, a.qty - a.printed);
        if (!qty) continue;
        const s = stranded.get(demandId(a)) ?? { qty: 0, where: new Set<string>() };
        s.qty += qty;
        s.where.add(input.unavailable?.[row.printerId] ?? 'a printer that is no longer in service');
        stranded.set(demandId(a), s);
      }
      continue;
    }
    const left = row.pieces > 0 ? Math.max(0, 1 - row.printedPieces / row.pieces) : 1;
    slot.used += row.estHours * left;
    const ck = colourKey(row.filamentLine);
    if (ck) slot.colours.add(ck);
    for (const a of row.allocations) {
      lockedQty.set(demandId(a), (lockedQty.get(demandId(a)) ?? 0) + Math.max(0, a.qty - a.printed));
    }
    rows.push({ ...row, locked: true });
  }

  const notFit: NotFit[] = [];
  const risk = new Map<string, AtRisk>();
  const weekEnd = addDays(weekStart, 6);
  const startDate = (s: Slot) => addDays(weekStart, firstDay + (s.perDay > 0 ? Math.floor((s.used + EPS) / s.perDay) : 7));
  const lsFor = (d: GenDemand, s: Slot) => (d.dueDate && s.loc ? latestStart(d.dueDate, s.loc) : null);
  const addRisk = (d: GenDemand, reason: string) => {
    if (d.kind !== 'order' || !d.dueDate || !d.orderId || risk.has(d.orderId)) return;
    risk.set(d.orderId, {
      orderId: d.orderId,
      orderRef: d.orderRef ?? '',
      client: d.client ?? '',
      dueDate: d.dueDate.toISOString().slice(0, 10),
      text: `Won't make ${shortDate(d.dueDate)}`,
      reason,
    });
  };
  const strandedNote = (id: string) => {
    const s = stranded.get(id);
    return s ? `${s.qty} ${s.qty === 1 ? 'piece was' : 'pieces were'} locked on ${[...s.where].join(' and ')}` : '';
  };
  const miss = (d: GenDemand, qty: number, code: NotFit['code'], why: string, fix: string) => {
    const note = strandedNote(d.id);
    const reason = note ? `${why} (${note})` : why;
    notFit.push({
      kind: d.kind,
      demandId: d.id,
      orderId: d.orderId ?? null,
      orderRef: d.orderRef ?? '',
      client: d.client ?? '',
      itemId: d.itemId,
      variant: d.variant,
      itemName: d.itemName,
      qty,
      dueDate: d.dueDate ? d.dueDate.toISOString().slice(0, 10) : null,
      reason,
      fix,
      code,
    });
    // Only work that had to start this week puts the order at risk; later work simply waits.
    if (d.dueDate) {
      const best = Math.max(...(locations.length ? locations : [{ deliveryDays: 0, packingBufferDays: 0 }]).map((l) => latestStart(d.dueDate!, l).getTime()));
      if (best <= weekEnd.getTime()) addRisk(d, `Doesn't fit this week: ${reason}`);
    }
  };

  /* Rule 2: the queue. Urgent first, then earliest latest-start (from the
   * location that gives it the most room), shelf restocks last. */
  const bestLs = (d: GenDemand) =>
    d.dueDate ? Math.max(...(locations.length ? locations.map((l) => latestStart(d.dueDate!, l).getTime()) : [d.dueDate.getTime()])) : Infinity;
  const queue = input.demand
    .map((d) => ({ ...d, pieces: d.pieces - (lockedQty.get(d.id) ?? 0) }))
    .filter((d) => d.pieces > 0)
    .sort(
      (a, b) =>
        Number(a.kind === 'shelf') - Number(b.kind === 'shelf') ||
        Number(!!b.urgent) - Number(!!a.urgent) ||
        bestLs(a) - bestLs(b) ||
        a.id.localeCompare(b.id),
    );

  let seq = rows.reduce((m, r) => Math.max(m, r.seq), 0);

  for (const d of queue) {
    const p = profileFor(input.profiles, d.itemId, d.variant);
    if (!p) {
      miss(d, d.pieces, 'profile', 'No print profile for this item yet', 'Add print profile');
      continue;
    }
    if (!slots.length) {
      miss(d, d.pieces, 'no_printer', 'No active printers', 'Add a printer under Printing');
      continue;
    }
    const hpp = p.minutesPerPlate / 60;
    const ppp = p.piecesPerPlate;
    let capable = slots.filter((s) => !cannotPrint(p, s.printer));
    if (!capable.length) {
      const whyNot = [...new Set(slots.map((s) => cannotPrint(p, s.printer)))].join('; ');
      miss(d, d.pieces, 'cannot_print', `No printer can print it (${whyNot})`, p.needsAMS && !slots.some((s) => s.printer.hasAMS) ? 'Add a printer with AMS, or change the print profile' : 'Change the allowed models in the print profile');
      continue;
    }
    // A shelf restock is printed where its shelf is, when that location can print it.
    if (d.kind === 'shelf' && d.locationId && capable.some((s) => s.printer.locationId === d.locationId)) {
      capable = capable.filter((s) => s.printer.locationId === d.locationId);
    }
    if (!capable.some((s) => s.cap + EPS >= hpp)) {
      miss(d, d.pieces, 'too_long', `One plate takes ${r1(hpp)} h, more than any printer has left this week`, 'Carry it to next week, or split the plate');
      continue;
    }
    const ck = colourKey(p);
    let remaining = d.pieces;

    while (remaining > 0) {
      const openRow = (s: Slot) => rows.find((r) => !r.locked && r.printerId === s.printer.id && itemKey(r.itemId, r.variant) === itemKey(d.itemId, d.variant));
      const spare = (s: Slot) => {
        const r = openRow(s);
        return r ? r.plates * r.piecesPerPlate - r.pieces : 0;
      };
      const cands = capable
        .filter((s) => spare(s) > 0 || s.cap - s.used + EPS >= hpp)
        .map((s) => {
          const ls = lsFor(d, s);
          const start = startDate(s);
          // a spare place on a plate already planned starts with that plate, so it is never later
          return { s, ls, start, onTime: !ls || spare(s) > 0 || start.getTime() <= ls.getTime() };
        });
      if (!cands.length) {
        const blockedByModel = slots
          .filter((s) => !capable.includes(s) && !(p.needsAMS && !s.printer.hasAMS) && s.cap - s.used + EPS >= hpp)
          .sort((a, b) => b.cap - b.used - (a.cap - a.used))[0];
        const lockedOn = rows.find((r) => r.locked && capable.some((s) => s.printer.id === r.printerId));
        const fix = blockedByModel
          ? `Move to ${blockedByModel.printer.name} (${blockedByModel.used < EPS ? 'idle' : `${r1(blockedByModel.cap - blockedByModel.used)} h free`}): allow ${blockedByModel.printer.model || 'that model'} in the print profile`
          : lockedOn
            ? `Unlock a row on ${slotById.get(lockedOn.printerId)?.printer.name ?? 'a printer'}, or carry it to next week`
            : 'Carry it to next week, or add printer hours';
        miss(d, remaining, 'no_hours', 'No free hours left on a printer that can print it', fix);
        break;
      }
      /* Rule 6: time is short when some location can no longer start in time. */
      const timeShort = cands.some((c) => !c.onTime);
      const pool = cands.some((c) => c.onTime) ? cands.filter((c) => c.onTime) : cands;
      pool.sort(
        (a, b) =>
          (timeShort ? (a.s.loc?.deliveryDays ?? 0) - (b.s.loc?.deliveryDays ?? 0) : 0) ||
          Number(spare(b.s) > 0) - Number(spare(a.s) > 0) ||
          /* Rule 4 */ Number(!!ck && b.s.colours.has(ck)) - Number(!!ck && a.s.colours.has(ck)) ||
          /* Rule 5 */ b.s.cap - b.s.used - (a.s.cap - a.s.used) ||
          a.s.printer.name.localeCompare(b.s.printer.name),
      );
      const pick = pool[0];
      const s = pick.s;
      let row = openRow(s);
      const usedBefore = s.used;
      const hadColour = !!ck && s.colours.has(ck);
      let newPlates = 0;
      let take: number;
      if (row && spare(s) > 0) {
        take = Math.min(remaining, spare(s));
      } else {
        const wanted = Math.ceil(remaining / ppp);
        const fit = Math.floor((s.cap - s.used + EPS) / hpp);
        // Rule 1 per plate: only as many plates as can start by the latest start.
        let inTime = wanted;
        if (pick.onTime && pick.ls && s.perDay > 0) {
          const limit = (dayDiff(pick.ls, weekStart) - firstDay + 1) * s.perDay;
          inTime = Math.max(1, Math.floor((limit - s.used - EPS) / hpp) + 1);
        }
        newPlates = Math.max(1, Math.min(wanted, fit, inTime));
        take = Math.min(remaining, newPlates * ppp);
      }
      if (!row) {
        row = {
          printerId: s.printer.id,
          locationId: s.loc?.id ?? null,
          itemId: d.itemId,
          variant: d.variant,
          plates: 0,
          pieces: 0,
          estHours: 0,
          allocations: [],
          locked: false,
          carriedCount: input.carried?.[itemKey(d.itemId, d.variant)] ?? 0,
          eveningStart: hpp >= LONG_RUN_HOURS,
          printedPieces: 0,
          seq: ++seq,
          piecesPerPlate: ppp,
          minutesPerPlate: p.minutesPerPlate,
          gramsPerPiece: p.gramsPerPiece ?? 0,
          filamentLine: { material: p.material ?? '', brand: p.brand ?? '', colour: p.colour ?? '' },
          multiColour: p.multiColour ?? [],
          days: [0, 0, 0, 0, 0, 0, 0],
          why: [],
        };
        rows.push(row);
      }
      // which day each new plate comes off the printer
      let left = take;
      if (newPlates) {
        for (let i = 0; i < newPlates && left > 0; i++) {
          const end = usedBefore + (i + 1) * hpp;
          const day = Math.min(6, firstDay + (s.perDay > 0 ? Math.floor((end - EPS) / s.perDay) : 0));
          const n = Math.min(ppp, left);
          row.days[day] += n;
          left -= n;
        }
      } else {
        const last = row.days.reduce((m, n, i) => (n > 0 ? i : m), firstDay);
        row.days[last] += take;
      }
      row.plates += newPlates;
      row.pieces += take;
      row.estHours = r2(row.estHours + newPlates * hpp);
      s.used += newPlates * hpp;
      if (ck) s.colours.add(ck);
      const late = !pick.onTime;
      const existing = row.allocations.find((a) => (d.kind === 'order' ? String(a.orderLineId) === d.id : a.restockId === d.id));
      if (existing) {
        existing.qty += take;
        existing.late ||= late;
      } else {
        row.allocations.push({
          kind: d.kind,
          orderLineId: d.kind === 'order' ? d.id : null,
          orderId: d.orderId ?? null,
          restockId: d.kind === 'shelf' ? d.id : '',
          qty: take,
          printed: 0,
          dueDate: d.dueDate,
          late,
        });
      }
      remaining -= take;

      /* "How the plan chose printers" */
      const who = d.kind === 'shelf' ? 'Shelf restock' : `${d.client ? `${d.client} ` : ''}${d.orderRef ?? ''}`.trim() || 'Order';
      const parts: string[] = [];
      if (d.dueDate) {
        const byLoc = new Map<string, (typeof cands)[number]>();
        for (const c of cands) if (c.s.loc && !byLoc.has(c.s.loc.id)) byLoc.set(c.s.loc.id, c);
        const explain = (c: (typeof cands)[number]) => {
          const l = c.s.loc!;
          const locOnTime = cands.some((x) => x.s.loc?.id === l.id && x.onTime);
          return `${multiLocation ? `from ${l.name}: ` : ''}${shortDate(d.dueDate!)} − ${l.deliveryDays} − ${l.packingBufferDays} = latest start ${shortDate(c.ls!)}, ${locOnTime ? 'fits' : 'already late'}`;
        };
        parts.push(`${who} due ${shortDate(d.dueDate)}. ${(multiLocation ? [...byLoc.values()] : [pick]).filter((c) => c.s.loc && c.ls).map(explain).join('; ')}.`);
      } else {
        parts.push(`${who}: no due date, fills free hours.`);
      }
      const reasons: string[] = [];
      if (timeShort && multiLocation && s.loc) reasons.push(`${s.loc.name} has the fewest delivery days that still ${late ? 'gets closest' : 'fits'}`);
      if (!newPlates) reasons.push('room on a plate already planned');
      else {
        if (hadColour) reasons.push('same colour is already on it');
        reasons.push(`${r1(s.cap - usedBefore)} h free`);
      }
      parts.push(`Uses ${s.printer.name}${multiLocation && s.loc ? ` (${s.loc.name})` : ''}: ${reasons.join(', ')}.`);
      if (late && pick.ls) {
        const reason = `Latest start was ${shortDate(pick.ls)} (${shortDate(d.dueDate!)} − ${s.loc!.deliveryDays} delivery − ${s.loc!.packingBufferDays} packing); the earliest a printer can start it is ${shortDate(pick.start)}`;
        parts.push('It starts after its latest start, so the order is at risk.');
        addRisk(d, reason);
      }
      const note = strandedNote(d.id);
      if (note) parts.push(`${note}, so that work is planned again here.`);
      row.why.push(parts.join(' '));
    }
  }

  const capacity: Record<string, number> = {};
  const usedHours: Record<string, number> = {};
  for (const s of slots) {
    capacity[s.printer.id] = r1(s.cap);
    usedHours[s.printer.id] = r1(s.used);
  }
  const cap = slots.reduce((n, s) => n + s.cap, 0);
  const used = slots.reduce((n, s) => n + Math.min(s.used, s.cap), 0);
  rows.sort((a, b) => a.seq - b.seq);
  return {
    rows,
    notFit,
    atRisk: [...risk.values()],
    capacityUsedPct: cap > 0 ? r1((used / cap) * 100) : 0,
    capacity,
    usedHours,
  };
}

/**
 * Earliest date the farm can deliver a new order of `pieces` (spec: "Earliest
 * delivery"). Each location prints the plates on its own capable printers in
 * parallel, after the hours already planned on them; the best location wins.
 */
export function earliestDelivery(input: {
  today: Date;
  pieces: number;
  profile: GenProfile;
  locations: GenLocation[];
  /** `usedHours`: hours already planned on the printer from today on. */
  printers: (GenPrinter & { usedHours: number })[];
}): { date: Date; printDone: Date; locationId: string; plates: number } | null {
  const { profile: p } = input;
  const hpp = p.minutesPerPlate / 60;
  const plates = Math.ceil(input.pieces / p.piecesPerPlate);
  let best: { date: Date; printDone: Date; locationId: string; plates: number } | null = null;
  for (const loc of input.locations) {
    const queue = input.printers
      .filter((pr) => pr.locationId === loc.id && !cannotPrint(p, pr) && pr.hoursPerWeek > 0)
      .map((pr) => ({ used: pr.usedHours, perDay: pr.hoursPerWeek / 7 }));
    if (!queue.length) continue;
    let lastDay = 0;
    for (let i = 0; i < plates; i++) {
      // the printer that finishes this plate soonest, in days from today
      const pick = queue.reduce((a, b) => ((a.used + hpp) / a.perDay <= (b.used + hpp) / b.perDay ? a : b));
      pick.used += hpp;
      lastDay = Math.max(lastDay, Math.floor((pick.used - EPS) / pick.perDay));
    }
    const printDone = addDays(input.today, lastDay);
    const date = addDays(printDone, loc.packingBufferDays + loc.deliveryDays);
    if (!best || date.getTime() < best.date.getTime()) best = { date, printDone, locationId: loc.id, plates };
  }
  return best;
}
