import { describe, expect, it } from 'vitest';
import type { OrderEntry } from './calendar.orders.js';
import { type OrderRecord, orderSignature, planOrders } from './calendar.orders.plan.js';

const entry = (n: number, day: string, extra: Partial<OrderEntry> = {}): OrderEntry => ({
  key: `order:${n}`, kind: 'order', day, source: 'manual', sourceLabel: 'Added in LayerOne', who: 'Orbit Toys', ref: `#${n}`,
  pieces: 10, cancelled: false, title: `Orbit Toys · #${n} · 10 pcs · Added in LayerOne`, details: ['Came from: Added in LayerOne'], ...extra,
});
const written = (e: OrderEntry): OrderRecord => ({ slot: e.key, googleId: `g-${e.key}`, day: e.day, signature: orderSignature(e) });
let n = 0;
const plan = (records: OrderRecord[], entries: OrderEntry[], enabled = true, limit?: number) =>
  planOrders({ records, entries, enabled, from: '2026-09-01', newId: () => `new${++n}`, limit });

describe('orders on Google Calendar', () => {
  it('makes one all-day event on the day the order arrived, without a reminder', () => {
    const [op] = plan([], [entry(1, '2026-11-30')]);
    expect(op.type).toBe('create');
    if (op.type === 'delete') return;
    expect(op.body).toMatchObject({ start: { date: '2026-11-30' }, end: { date: '2026-12-01' }, reminders: { useDefault: false, overrides: [] }, transparency: 'transparent' });
  });

  it('writes nothing when nothing changed, and updates the same event when the order did', () => {
    const a = entry(1, '2026-11-20');
    expect(plan([written(a)], [a])).toEqual([]);
    const [op] = plan([written(a)], [entry(1, '2026-11-20', { cancelled: true, title: 'Cancelled · Orbit Toys' })]);
    expect(op).toMatchObject({ type: 'update', record: { googleId: 'g-order:1' } });
  });

  it('removes everything it wrote once the farm switches orders off, old ones included', () => {
    const ops = plan([written(entry(1, '2026-11-20')), written(entry(2, '2025-01-01'))], [], false);
    expect(ops.map((o) => o.type)).toEqual(['delete', 'delete']);
  });

  it('keeps old orders as history but removes a recent one that is no longer listed', () => {
    const ops = plan([written(entry(1, '2026-08-31')), written(entry(2, '2026-09-01'))], []);
    expect(ops).toEqual([{ type: 'delete', record: written(entry(2, '2026-09-01')) }]);
  });

  it('catches up a long list in steps, newest first', () => {
    const entries = Array.from({ length: 100 }, (_, i) => entry(i, `2026-${i < 50 ? '10' : '11'}-05`));
    const first = plan([], entries);
    expect(first).toHaveLength(40);
    expect(first.every((o) => o.record.day.startsWith('2026-11'))).toBe(true);
    expect(plan([], entries, true, 3)).toHaveLength(3);
  });
});
