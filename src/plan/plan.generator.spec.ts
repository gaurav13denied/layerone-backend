import {
  type GenDemand,
  type GenInput,
  type GenLocation,
  type GenPrinter,
  type GenProfile,
  type GenRow,
  addDays,
  cannotPrint,
  earliestDelivery,
  generatePlan,
  latestStart,
  profileFor,
  weeklyCapacityHours,
} from './plan.generator.js';

const d = (s: string) => new Date(`${s}T00:00:00.000Z`);
const MON = d('2026-11-02'); // a Monday

const PUNE: GenLocation = { id: 'pune', name: 'Pune', deliveryDays: 1, packingBufferDays: 1 };
const NAGPUR: GenLocation = { id: 'nagpur', name: 'Nagpur', deliveryDays: 8, packingBufferDays: 1 };
const printer = (id: string, over: Partial<GenPrinter> = {}): GenPrinter => ({ id, name: id, model: 'P1S', hasAMS: false, locationId: 'pune', hoursPerWeek: 112, ...over });
const profile = (itemId: string, over: Partial<GenProfile> = {}): GenProfile => ({
  itemId, variant: '', piecesPerPlate: 12, minutesPerPlate: 240, gramsPerPiece: 20, material: 'PLA', brand: 'PolyMax', colour: 'Black', ...over,
});
const order = (id: string, itemId: string, pieces: number, due: string, over: Partial<GenDemand> = {}): GenDemand => ({
  kind: 'order', id, orderId: `o-${id}`, orderRef: `#${id}`, client: 'Orbit Toys', itemId, variant: '', itemName: itemId, pieces, dueDate: d(due), ...over,
});
const plan = (over: Partial<GenInput>) =>
  generatePlan({ weekStart: MON, today: MON, locations: [PUNE], printers: [printer('P1')], profiles: [profile('ring')], demand: [], ...over });

describe('rule 1: latest start', () => {
  it('is due date − delivery days − packing buffer', () => {
    expect(latestStart(d('2026-11-05'), NAGPUR)).toEqual(d('2026-10-27'));
    expect(latestStart(d('2026-11-05'), PUNE)).toEqual(d('2026-11-03'));
    expect(latestStart(d('2026-11-05'), { deliveryDays: 0, packingBufferDays: 0 })).toEqual(d('2026-11-05'));
    expect(latestStart(d('2026-11-05'), { deliveryDays: 3, packingBufferDays: 2 })).toEqual(d('2026-10-31'));
  });

  it("the spec's worked example: Orbit Toys due 5 Nov uses a Pune printer, not Nagpur", () => {
    const res = plan({
      locations: [NAGPUR, PUNE],
      // the Nagpur printer has more free hours, so only the dates can make Pune win
      printers: [printer('NGP-1', { locationId: 'nagpur', hoursPerWeek: 140 }), printer('PUN-1', { locationId: 'pune' })],
      demand: [order('1', 'ring', 24, '2026-11-05')],
    });
    expect(res.rows).toHaveLength(1);
    expect(res.rows[0]).toMatchObject({ printerId: 'PUN-1', locationId: 'pune', plates: 2, pieces: 24, estHours: 8 });
    expect(res.rows[0].allocations[0]).toMatchObject({ orderLineId: '1', qty: 24, late: false });
    expect(res.atRisk).toEqual([]);
    expect(res.notFit).toEqual([]);
    // the reasoning behind "How the plan chose printers"
    const why = res.rows[0].why.join(' ');
    expect(why).toContain('from Nagpur: 5 Nov − 8 − 1 = latest start 27 Oct, already late');
    expect(why).toContain('from Pune: 5 Nov − 1 − 1 = latest start 3 Nov, fits');
    expect(why).toContain('Uses PUN-1 (Pune)');
  });

  it('a one-location farm sees no location reasoning', () => {
    const res = plan({ demand: [order('1', 'ring', 12, '2026-11-20')] });
    expect(res.rows[0].why.join(' ')).not.toMatch(/from Pune|\(Pune\)/);
  });

  it('flags an order nobody can start in time as at risk, with the reason', () => {
    const res = plan({ locations: [NAGPUR], printers: [printer('NGP-1', { locationId: 'nagpur' })], demand: [order('1', 'ring', 12, '2026-11-05')] });
    expect(res.rows[0].allocations[0].late).toBe(true);
    expect(res.atRisk).toHaveLength(1);
    expect(res.atRisk[0]).toMatchObject({ orderId: 'o-1', orderRef: '#1', client: 'Orbit Toys', dueDate: '2026-11-05', text: "Won't make 5 Nov" });
    expect(res.atRisk[0].reason).toContain('Latest start was 27 Oct');
    expect(res.atRisk[0].reason).toContain('2 Nov');
  });

  it('only plans as many plates on a printer as can start by the latest start', () => {
    // due 4 Nov from Pune: latest start 2 Nov (the Monday). 16 h a day and 8 h plates: 2 plates start on Monday.
    const res = plan({
      printers: [printer('P1'), printer('P2')],
      profiles: [profile('ring', { minutesPerPlate: 480 })],
      demand: [order('1', 'ring', 48, '2026-11-04')],
    });
    expect(res.rows.map((r) => [r.printerId, r.plates])).toEqual([['P1', 2], ['P2', 2]]);
    expect(res.atRisk).toEqual([]);
  });
});

describe('rule 2: the queue', () => {
  it('earliest latest-start goes first', () => {
    const res = plan({ profiles: [profile('ring'), profile('dragon')], demand: [order('late', 'ring', 12, '2026-11-20'), order('soon', 'dragon', 12, '2026-11-06')] });
    expect(res.rows.map((r) => r.itemId)).toEqual(['dragon', 'ring']);
    expect(res.rows.map((r) => r.seq)).toEqual([1, 2]);
  });

  it('urgent orders jump the queue', () => {
    const res = plan({
      profiles: [profile('ring'), profile('dragon')],
      demand: [order('soon', 'dragon', 12, '2026-11-06'), order('rush', 'ring', 12, '2026-11-25', { urgent: true })],
    });
    expect(res.rows.map((r) => r.itemId)).toEqual(['ring', 'dragon']);
  });

  it('shelf restocks fill free hours after every order, and give way when hours run out', () => {
    const shelf: GenDemand = { kind: 'shelf', id: 'rs1', itemId: 'ring', variant: '', itemName: 'ring', pieces: 24, dueDate: null };
    const roomy = plan({ profiles: [profile('ring'), profile('dragon')], demand: [shelf, order('1', 'dragon', 12, '2026-11-30')] });
    expect(roomy.rows.map((r) => r.itemId)).toEqual(['dragon', 'ring']);
    expect(roomy.rows[1].allocations[0]).toMatchObject({ kind: 'shelf', restockId: 'rs1', orderLineId: null, qty: 24, dueDate: null });

    // 8 hours of capacity: the order takes both plates, the restock does not fit
    const tight = plan({ printers: [printer('P1', { hoursPerWeek: 8 })], profiles: [profile('ring'), profile('dragon')], demand: [shelf, order('1', 'dragon', 24, '2026-11-30')] });
    expect(tight.rows.map((r) => r.itemId)).toEqual(['dragon']);
    expect(tight.notFit).toHaveLength(1);
    expect(tight.notFit[0]).toMatchObject({ kind: 'shelf', qty: 24, code: 'no_hours' });
    expect(tight.atRisk).toEqual([]); // a restock has no date to miss
  });
});

describe('rule 3: only printers that can print it', () => {
  it('AMS items go to AMS printers only', () => {
    expect(cannotPrint(profile('x', { needsAMS: true }), printer('P1'))).toBe('needs AMS');
    const res = plan({
      printers: [printer('A-plain', { hoursPerWeek: 160 }), printer('B-ams', { hasAMS: true })],
      profiles: [profile('ring', { needsAMS: true })],
      demand: [order('1', 'ring', 12, '2026-11-20')],
    });
    expect(res.rows[0].printerId).toBe('B-ams');
  });

  it('allowed models restrict the printers (case-insensitive)', () => {
    expect(cannotPrint(profile('x', { allowedModels: ['x1c'] }), printer('P1', { model: 'X1C' }))).toBe('');
    expect(cannotPrint(profile('x', { allowedModels: ['X1C'] }), printer('P1', { model: 'P1S' }))).toContain('only allowed on X1C');
    const res = plan({
      printers: [printer('P1S-1', { hoursPerWeek: 160 }), printer('X1C-1', { model: 'X1C' })],
      profiles: [profile('ring', { allowedModels: ['X1C'] })],
      demand: [order('1', 'ring', 12, '2026-11-20')],
    });
    expect(res.rows[0].printerId).toBe('X1C-1');
  });

  it('material is checked when the printer lists its materials', () => {
    expect(cannotPrint(profile('x', { material: 'PETG' }), printer('P1', { materials: ['PLA'] }))).toContain('does not print PETG');
    expect(cannotPrint(profile('x', { material: 'petg' }), printer('P1', { materials: ['PLA', 'PETG'] }))).toBe('');
    expect(cannotPrint(profile('x', { material: 'PETG' }), printer('P1'))).toBe('');
  });

  it('work no printer can take goes on the list with a reason and a fix', () => {
    const res = plan({ profiles: [profile('ring', { needsAMS: true })], demand: [order('1', 'ring', 12, '2026-11-05')] });
    expect(res.rows).toEqual([]);
    expect(res.notFit[0]).toMatchObject({ code: 'cannot_print', qty: 12, fix: 'Add a printer with AMS, or change the print profile' });
    expect(res.notFit[0].reason).toContain('needs AMS');
    expect(res.atRisk).toHaveLength(1);
  });
});

describe('rule 4: same colour on the same printer', () => {
  it('keeps a colour on the printer that already has it, even when another has more free hours', () => {
    const res = plan({
      printers: [printer('P1'), printer('P2')],
      profiles: [profile('ring', { colour: 'Black' }), profile('dragon', { colour: 'Black' }), profile('vase', { colour: 'White' })],
      demand: [order('1', 'ring', 12, '2026-11-20'), order('2', 'vase', 12, '2026-11-21'), order('3', 'dragon', 12, '2026-11-22')],
    });
    const by = Object.fromEntries(res.rows.map((r) => [r.itemId, r.printerId]));
    expect(by.ring).toBe('P1');
    expect(by.vase).toBe('P2'); // most free hours
    expect(by.dragon).toBe('P1'); // black is already on P1
    expect(res.rows.find((r) => r.itemId === 'dragon')!.why.join(' ')).toContain('same colour is already on it');
  });

  it('moves on when the same-colour printer is full ("where possible")', () => {
    const res = plan({
      printers: [printer('P1', { hoursPerWeek: 8 }), printer('P2', { hoursPerWeek: 7 * 7 })],
      profiles: [profile('ring'), profile('dragon')],
      demand: [order('1', 'ring', 24, '2026-11-20'), order('2', 'dragon', 12, '2026-11-22')],
    });
    expect(res.rows.find((r) => r.itemId === 'ring')!.printerId).toBe('P2'); // most free hours
    expect(res.rows.find((r) => r.itemId === 'dragon')!.printerId).toBe('P2');
  });
});

describe('rule 5: most free hours, in any location', () => {
  it('picks the emptiest printer wherever it is when there is time', () => {
    const res = plan({
      locations: [PUNE, NAGPUR],
      printers: [printer('PUN-1', { hoursPerWeek: 70 }), printer('NGP-1', { locationId: 'nagpur', hoursPerWeek: 140 })],
      demand: [order('1', 'ring', 12, '2026-12-20')],
    });
    expect(res.rows[0].printerId).toBe('NGP-1');
  });

  it('spreads different colours across printers by free hours', () => {
    const res = plan({
      printers: [printer('P1'), printer('P2'), printer('P3')],
      profiles: [profile('a', { colour: 'Red' }), profile('b', { colour: 'Blue' }), profile('c', { colour: 'Green' })],
      demand: [order('1', 'a', 12, '2026-11-20'), order('2', 'b', 12, '2026-11-21'), order('3', 'c', 12, '2026-11-22')],
    });
    expect(res.rows.map((r) => r.printerId)).toEqual(['P1', 'P2', 'P3']);
  });
});

describe('rule 6: when time is short, fewer delivery days wins', () => {
  it('overrides free hours and colour', () => {
    const res = plan({
      locations: [NAGPUR, PUNE],
      printers: [printer('NGP-1', { locationId: 'nagpur', hoursPerWeek: 160 }), printer('PUN-1', { hoursPerWeek: 60 })],
      demand: [order('1', 'ring', 12, '2026-11-06')],
    });
    expect(res.rows[0].printerId).toBe('PUN-1');
  });

  it('when no location can make it, the fastest one is still used and the order is at risk', () => {
    const res = plan({
      locations: [NAGPUR, PUNE],
      printers: [printer('NGP-1', { locationId: 'nagpur', hoursPerWeek: 160 }), printer('PUN-1')],
      demand: [order('1', 'ring', 12, '2026-11-03')],
    });
    expect(res.rows[0].printerId).toBe('PUN-1');
    expect(res.atRisk[0].text).toBe("Won't make 3 Nov");
  });
});

describe('rule 7: locked rows and the Doesn\'t fit list', () => {
  const lockedRow = (over: Partial<GenRow> = {}): GenRow => ({
    printerId: 'P2', locationId: 'pune', itemId: 'ring', variant: '', plates: 2, pieces: 24, estHours: 8,
    allocations: [{ kind: 'order', orderLineId: '1', orderId: 'o-1', restockId: '', qty: 24, printed: 0, dueDate: d('2026-11-20'), late: false }],
    locked: true, carriedCount: 0, eveningStart: false, printedPieces: 0, seq: 1, piecesPerPlate: 12, minutesPerPlate: 240, gramsPerPiece: 20,
    filamentLine: { material: 'PLA', brand: 'PolyMax', colour: 'Black' }, multiColour: [], days: [24, 0, 0, 0, 0, 0, 0], why: [], ...over,
  });

  it('a locked row never moves and its pieces are not planned twice', () => {
    const res = plan({ printers: [printer('P1', { hoursPerWeek: 160 }), printer('P2')], demand: [order('1', 'ring', 36, '2026-11-20')], locked: [lockedRow()] });
    const locked = res.rows.find((r) => r.locked)!;
    expect(locked).toMatchObject({ printerId: 'P2', plates: 2, pieces: 24 });
    const rest = res.rows.filter((r) => !r.locked);
    expect(rest).toHaveLength(1);
    expect(rest[0].pieces).toBe(12); // 36 − the 24 that are locked
    expect(res.rows.reduce((s, r) => s + r.pieces, 0)).toBe(36);
    expect(res.usedHours.P2).toBeGreaterThanOrEqual(8);
  });

  it('a lock on a printer that is gone covers nothing: the work moves to another printer and says why', () => {
    const res = plan({
      printers: [printer('P1')],
      demand: [order('1', 'ring', 36, '2026-11-20')],
      locked: [lockedRow({ printedPieces: 4, allocations: [{ kind: 'order', orderLineId: '1', orderId: 'o-1', restockId: '', qty: 24, printed: 4, dueDate: d('2026-11-20'), late: false }] })],
      unavailable: { P2: 'P2, which has been deleted' },
    });
    // demand already says what is left to print (36), and all of it is planned on a printer that exists
    expect(res.rows.map((r) => [r.printerId, r.pieces, r.locked])).toEqual([['P1', 36, false]]);
    expect(res.notFit).toEqual([]);
    expect(res.rows[0].why.join(' ')).toContain('20 pieces were locked on P2, which has been deleted, so that work is planned again here.');
    expect(res.usedHours).not.toHaveProperty('P2');
  });

  it('work stranded by a lock that cannot be placed goes on the list with the reason', () => {
    const gone = { locked: [lockedRow()], unavailable: { P2: 'P2, which is out of service' }, demand: [order('1', 'ring', 24, '2026-11-06')] };
    const none = plan({ ...gone, printers: [] });
    expect(none.rows).toEqual([]);
    expect(none.notFit).toMatchObject([{ qty: 24, code: 'no_printer', reason: 'No active printers (24 pieces were locked on P2, which is out of service)' }]);
    const full = plan({ ...gone, printers: [printer('P1', { hoursPerWeek: 4 })] });
    expect(full.rows[0].pieces).toBe(12);
    expect(full.notFit[0]).toMatchObject({ qty: 12, code: 'no_hours' });
    expect(full.notFit[0].reason).toContain('locked on P2, which is out of service');
    expect(full.atRisk[0].reason).toContain('locked on P2');
  });

  it('a locked row takes its hours first, pushing other work off its printer', () => {
    const res = plan({
      printers: [printer('P2', { hoursPerWeek: 8 })],
      profiles: [profile('ring'), profile('dragon')],
      demand: [order('1', 'ring', 24, '2026-11-20'), order('2', 'dragon', 12, '2026-11-06')],
      locked: [lockedRow()],
    });
    expect(res.rows).toHaveLength(1);
    expect(res.notFit[0]).toMatchObject({ itemId: 'dragon', qty: 12, code: 'no_hours' });
    expect(res.notFit[0].fix).toContain('Unlock a row on P2');
  });

  it('suggests moving to an idle printer the profile does not allow yet', () => {
    const res = plan({
      printers: [printer('X1C-1', { model: 'X1C', hoursPerWeek: 4 }), printer('P1S-3')],
      profiles: [profile('ring', { allowedModels: ['X1C'] })],
      demand: [order('1', 'ring', 24, '2026-11-06')],
    });
    expect(res.rows[0]).toMatchObject({ printerId: 'X1C-1', plates: 1, pieces: 12 });
    expect(res.notFit).toHaveLength(1);
    expect(res.notFit[0]).toMatchObject({ qty: 12, reason: 'No free hours left on a printer that can print it', orderRef: '#1', client: 'Orbit Toys', dueDate: '2026-11-06' });
    expect(res.notFit[0].fix).toBe('Move to P1S-3 (idle): allow P1S in the print profile');
    expect(res.atRisk[0].reason).toContain("Doesn't fit this week");
  });

  it('items with no profile go on the list with "Add print profile"', () => {
    const res = plan({ demand: [order('1', 'mystery', 5, '2026-11-06')] });
    expect(res.rows).toEqual([]);
    expect(res.notFit[0]).toMatchObject({ itemId: 'mystery', qty: 5, code: 'profile', fix: 'Add print profile' });
  });

  it('other notFit reasons: no printers, a plate longer than the week, no hours', () => {
    expect(plan({ printers: [], demand: [order('1', 'ring', 5, '2026-11-06')] }).notFit[0]).toMatchObject({ code: 'no_printer', fix: 'Add a printer under Printing' });
    const long = plan({ profiles: [profile('ring', { minutesPerPlate: 200 * 60 })], demand: [order('1', 'ring', 5, '2026-11-06')] });
    expect(long.notFit[0].code).toBe('too_long');
    const full = plan({ printers: [printer('P1', { hoursPerWeek: 4 })], demand: [order('1', 'ring', 36, '2026-11-30')] });
    expect(full.rows[0].pieces).toBe(12);
    expect(full.notFit[0]).toMatchObject({ code: 'no_hours', qty: 24, fix: 'Carry it to next week, or add printer hours' });
    expect(full.atRisk).toEqual([]); // due well after this week: it simply waits
  });
});

describe('what the plan produces', () => {
  it('plates, pieces and hours come from the item profile', () => {
    const res = plan({ demand: [order('1', 'ring', 30, '2026-11-20')] });
    expect(res.rows[0]).toMatchObject({ plates: 3, pieces: 30, estHours: 12, piecesPerPlate: 12, minutesPerPlate: 240, gramsPerPiece: 20, eveningStart: false });
    expect(res.rows[0].filamentLine).toEqual({ material: 'PLA', brand: 'PolyMax', colour: 'Black' });
    expect(res.rows[0].days.reduce((s, n) => s + n, 0)).toBe(30);
    expect(res.rows[0].days[0]).toBe(30); // three 4-hour plates all come off on Monday
  });

  it('two orders for one item share a plate instead of rounding up twice', () => {
    const res = plan({ demand: [order('1', 'ring', 5, '2026-11-10'), order('2', 'ring', 7, '2026-11-12')] });
    expect(res.rows).toHaveLength(1);
    expect(res.rows[0]).toMatchObject({ plates: 1, pieces: 12, estHours: 4 });
    expect(res.rows[0].allocations.map((a) => [a.orderLineId, a.qty])).toEqual([['1', 5], ['2', 7]]);
  });

  it('runs of 8 hours or more are marked "start before you leave"', () => {
    const res = plan({ profiles: [profile('ring', { minutesPerPlate: 480 }), profile('dragon', { minutesPerPlate: 479 })], demand: [order('1', 'ring', 1, '2026-11-20'), order('2', 'dragon', 1, '2026-11-21')] });
    expect(res.rows.find((r) => r.itemId === 'ring')!.eveningStart).toBe(true);
    expect(res.rows.find((r) => r.itemId === 'dragon')!.eveningStart).toBe(false);
  });

  it('capacity used % is planned hours over available hours', () => {
    const res = plan({ printers: [printer('P1', { hoursPerWeek: 100 }), printer('P2', { hoursPerWeek: 100 })], demand: [order('1', 'ring', 120, '2026-11-30')] });
    expect(res.capacity).toEqual({ P1: 100, P2: 100 });
    expect(res.capacityUsedPct).toBe(20); // 10 plates × 4 h = 40 h of 200
    expect(plan({ printers: [] }).capacityUsedPct).toBe(0);
  });

  it('a plan made mid-week only has the days left', () => {
    const thu = addDays(MON, 3);
    const res = plan({ today: thu, printers: [printer('P1', { hoursPerWeek: 112 })], demand: [order('1', 'ring', 12, '2026-11-30')] });
    expect(res.capacity.P1).toBe(64); // 4 days × 16 h
    expect(res.rows[0].days).toEqual([0, 0, 0, 12, 0, 0, 0]);
  });

  it('carry-over counts ride on the new rows', () => {
    const res = plan({ profiles: [profile('ring'), profile('dragon')], demand: [order('1', 'ring', 12, '2026-11-20'), order('2', 'dragon', 12, '2026-11-21')], carried: { 'ring|': 2 } });
    expect(res.rows.find((r) => r.itemId === 'ring')!.carriedCount).toBe(2);
    expect(res.rows.find((r) => r.itemId === 'dragon')!.carriedCount).toBe(0);
  });

  it('a variant uses its own profile, else the item-wide one', () => {
    const list = [profile('dragon', { variant: 'Black', piecesPerPlate: 6 }), profile('dragon', { piecesPerPlate: 4 })];
    expect(profileFor(list, 'dragon', 'black')!.piecesPerPlate).toBe(6);
    expect(profileFor(list, 'dragon', 'White')!.piecesPerPlate).toBe(4);
    expect(profileFor(list, 'ring', '')).toBeNull();
  });
});

describe('real capacity', () => {
  const job = (daysBeforeWeek: number, minutes: number) => ({ startedAt: addDays(MON, -daysBeforeWeek), minutes });

  it('is 16 hours a day until the job log goes back 4 weeks', () => {
    expect(weeklyCapacityHours([], MON)).toEqual({ hours: 112, learned: false });
    expect(weeklyCapacityHours([job(10, 6000), job(3, 6000)], MON)).toEqual({ hours: 112, learned: false });
    expect(weeklyCapacityHours([job(10, 600)], MON, 10)).toEqual({ hours: 70, learned: false });
  });

  it('then is the average busy hours per week over the last 4 weeks', () => {
    // first job 5 weeks ago (outside the window), then 4 × 60 h inside it
    const jobs = [job(35, 9999), job(27, 3600), job(20, 3600), job(13, 3600), job(6, 3600)];
    expect(weeklyCapacityHours(jobs, MON)).toEqual({ hours: 60, learned: true });
  });

  it('ignores jobs in the week being planned and keeps a floor and a ceiling', () => {
    expect(weeklyCapacityHours([job(40, 60), job(-1, 99999)], MON)).toEqual({ hours: 16, learned: true });
    expect(weeklyCapacityHours([job(40, 60), job(5, 4 * 200 * 60)], MON)).toEqual({ hours: 168, learned: true });
  });
});

describe('earliest delivery for a new order', () => {
  it('adds packing and delivery days to the day printing ends, and picks the best location', () => {
    const res = earliestDelivery({
      today: MON, pieces: 96, profile: profile('ring'), locations: [NAGPUR, PUNE],
      printers: [{ ...printer('NGP-1', { locationId: 'nagpur' }), usedHours: 0 }, { ...printer('PUN-1'), usedHours: 0 }],
    })!;
    // 8 plates × 4 h = 32 h at 16 h a day: done on day 2 (Tuesday), + 1 packing + 1 delivery from Pune
    expect(res).toMatchObject({ locationId: 'pune', plates: 8 });
    expect(res.printDone).toEqual(d('2026-11-03'));
    expect(res.date).toEqual(d('2026-11-05'));
  });

  it('waits behind hours already planned and uses printers in parallel', () => {
    const busy = earliestDelivery({ today: MON, pieces: 12, profile: profile('ring'), locations: [PUNE], printers: [{ ...printer('P1'), usedHours: 46 }] })!;
    expect(busy.printDone).toEqual(d('2026-11-05')); // 50 h in: day 3
    const two = earliestDelivery({
      today: MON, pieces: 96, profile: profile('ring'), locations: [PUNE],
      printers: [{ ...printer('P1'), usedHours: 0 }, { ...printer('P2'), usedHours: 0 }],
    })!;
    expect(two.printDone).toEqual(MON); // 16 h each, both done on the first day
  });

  it('is null when nothing can print it', () => {
    expect(earliestDelivery({ today: MON, pieces: 1, profile: profile('ring', { needsAMS: true }), locations: [PUNE], printers: [{ ...printer('P1'), usedHours: 0 }] })).toBeNull();
  });
});

describe('performance', () => {
  it('plans 20 printers and 400 order lines well inside the 10 second target', () => {
    const printers = Array.from({ length: 20 }, (_, i) => printer(`P${String(i + 1).padStart(2, '0')}`, { locationId: i % 4 === 0 ? 'nagpur' : 'pune', hasAMS: i % 3 === 0, model: i % 2 ? 'P1S' : 'X1C' }));
    const colours = ['Black', 'White', 'Red', 'Blue', 'Green'];
    const profiles = Array.from({ length: 60 }, (_, i) =>
      profile(`item${i}`, { colour: colours[i % 5], piecesPerPlate: 4 + (i % 9), minutesPerPlate: 90 + (i % 7) * 60, needsAMS: i % 10 === 0, allowedModels: i % 13 === 0 ? ['X1C'] : [] }),
    );
    const demand = Array.from({ length: 400 }, (_, i) => order(String(i).padStart(4, '0'), `item${i % 64}`, 5 + ((i * 7) % 40), `2026-11-${String(3 + (i % 25)).padStart(2, '0')}`));
    const t0 = performance.now();
    const res = generatePlan({ weekStart: MON, today: MON, locations: [PUNE, NAGPUR], printers, profiles, demand });
    const ms = performance.now() - t0;
    expect(ms).toBeLessThan(2000);
    expect(res.rows.length).toBeGreaterThan(20);
    // every piece is either planned or on the Doesn't fit list
    const planned = res.rows.reduce((s, r) => s + r.pieces, 0);
    const left = res.notFit.reduce((s, n) => s + n.qty, 0);
    expect(planned + left).toBe(demand.reduce((s, x) => s + x.pieces, 0));
    // no printer is planned past its hours
    for (const p of printers) expect(res.usedHours[p.id]).toBeLessThanOrEqual(res.capacity[p.id] + 0.01);
    expect(res.notFit.some((n) => n.code === 'profile')).toBe(true); // items 60–63 have no profile
  });
});
