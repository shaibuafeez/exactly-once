import { describe, expect, it } from 'vitest';
import { FeeBudget } from '../../src/index.js';

const EXIT = 300;   // a full exit ladder: 3 rungs of 100

describe('FeeBudget', () => {
  it('admits an entry only if its position keeps a full exit ladder', () => {
    const b = new FeeBudget({ dailyLamports: 450, exitReserveLamports: EXIT });
    expect(b.admit('e1#1', 'entry', 'p1', 100).ok).toBe(true);    // 100 + 300 reserved, 50 free
    const second = b.admit('e2#1', 'entry', 'p2', 100);
    expect(second.ok).toBe(false);
    expect(b.reservedFor('p1')).toBe(EXIT);
    expect(b.reservedFor('p2')).toBe(0);
  });

  it('lets an exit spend its reserve when no free budget is left', () => {
    const b = new FeeBudget({ dailyLamports: 400, exitReserveLamports: EXIT });
    b.admit('e1#1', 'entry', 'p1', 100); b.charge('e1#1');
    expect(b.free()).toBe(0);
    for (const n of [1, 2, 3]) expect(b.admit(`x1#${n}`, 'exit', 'p1', 100).ok).toBe(true);   // every rung is paid for
    expect(b.admit('x1#4', 'exit', 'p1', 100).ok).toBe(false);                               // past the ladder, past the cap
  });

  it('gives an expired exit attempt its fee back, and charges one that reached a block', () => {
    const b = new FeeBudget({ dailyLamports: 400, exitReserveLamports: EXIT });
    b.admit('e1#1', 'entry', 'p1', 100); b.charge('e1#1');
    b.admit('x1#1', 'exit', 'p1', 100); b.release('x1#1');
    expect(b.reservedFor('p1')).toBe(EXIT);
    b.admit('x1#2', 'exit', 'p1', 100); b.charge('x1#2');
    expect(b.snapshot().spent).toBe(200);
    expect(b.reservedFor('p1')).toBe(200);
  });

  it('never lets one position spend another position\'s reserve', () => {
    const b = new FeeBudget({ dailyLamports: 800, exitReserveLamports: EXIT });
    b.admit('e1#1', 'entry', 'p1', 100); b.admit('e2#1', 'entry', 'p2', 100);
    for (const n of [1, 2, 3]) b.admit(`x1#${n}`, 'exit', 'p1', 100);
    expect(b.admit('x1#4', 'exit', 'p1', 100).ok).toBe(false);
    expect(b.reservedFor('p2')).toBe(EXIT);
  });

  it('frees the reserve when an entry never opens its position, or when the position closes', () => {
    const b = new FeeBudget({ dailyLamports: 400, exitReserveLamports: EXIT });
    b.admit('e1#1', 'entry', 'p1', 100); b.release('e1#1'); b.abandon('p1');
    expect(b.free()).toBe(400);
    b.admit('e2#1', 'entry', 'p2', 100); b.charge('e2#1'); b.close('p2');
    expect(b.free()).toBe(300);
  });

  it('holds its two promises under 20,000 random operations', () => {
    // A small deterministic generator, so a failure can be replayed.
    let seed = 42;
    const rand = (n: number) => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed % n; };
    const DAILY = 5000;
    const b = new FeeBudget({ dailyLamports: DAILY, exitReserveLamports: EXIT });
    const open = new Map<string, number>();     // position -> exit rungs used
    const inFlight: { key: string; position: string; side: 'entry' | 'exit' }[] = [];
    let next = 0;
    for (let i = 0; i < 20_000; i++) {
      const roll = rand(10);
      if (roll < 3) {
        const position = `p${next++}`;
        if (b.admit(`${position}#1`, 'entry', position, 50 + rand(100)).ok) inFlight.push({ key: `${position}#1`, position, side: 'entry' });
      } else if (roll < 6 && open.size) {
        const position = [...open.keys()][rand(open.size)]!;
        const used = open.get(position)!;
        if (used < 3) {
          // The promise under test: an open position can always pay for every rung of its exit.
          expect(b.admit(`${position}x#${used}`, 'exit', position, 100).ok).toBe(true);
          open.set(position, used + 1);
          inFlight.push({ key: `${position}x#${used}`, position, side: 'exit' });
        }
      } else if (inFlight.length) {
        const [f] = inFlight.splice(rand(inFlight.length), 1);
        const reached = rand(3) > 0;
        if (reached) b.charge(f!.key); else b.release(f!.key);
        if (f!.side === 'entry') { if (reached) open.set(f!.position, 0); else b.abandon(f!.position); }
        else if (reached && rand(2)) { open.delete(f!.position); b.close(f!.position); }
        else if (!reached) open.set(f!.position, open.get(f!.position)! - 1);
      }
      const s = b.snapshot();
      expect(s.spent + s.held + s.reserved).toBeLessThanOrEqual(DAILY);   // the cap is hard
      expect(s.free).toBeGreaterThanOrEqual(0);
    }
    expect(next).toBeGreaterThan(1000);
  });
});
