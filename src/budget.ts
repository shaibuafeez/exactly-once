/**
 * A daily fee budget that cannot strand an exit.
 *
 * The failure it prevents: entries spend the day's fee budget, the market turns, and the stop-loss goes out with
 * no priority fee at the moment landing matters most.
 *
 * The rule: an entry is admitted only if, after paying for itself, the budget still holds a full exit ladder for
 * every open position, including the one it is about to open. Entries can never touch that reserve. So the cap
 * stays a hard cap, and every exit can pay for every rung of its ladder.
 *
 * All amounts are lamports. A fee is held when an attempt is signed, charged if the attempt reaches a block (landed,
 * failed or duplicate: all three are billed by the chain) and released if it expires.
 */
export interface BudgetOptions {
  dailyLamports: number;
  /** Worst-case fees of one exit: the sum of every rung of the exit ladder. */
  exitReserveLamports: number;
}

export type Admission = { ok: true } | { ok: false; why: string };

export class FeeBudget {
  private spent = 0;
  /** Fees of attempts in flight, by attempt key. */
  private held = new Map<string, { lamports: number; position: string; side: 'entry' | 'exit' }>();
  /** What each position still has set aside for its exit. Present from the entry's admission. */
  private reserve = new Map<string, number>();

  constructor(private readonly o: BudgetOptions) {
    if (!(o.dailyLamports >= 0) || !(o.exitReserveLamports >= 0)) throw new Error('Budget amounts cannot be negative.');
  }

  private heldTotal(): number { let n = 0; for (const h of this.held.values()) n += h.lamports; return n; }
  private reserveTotal(): number { let n = 0; for (const r of this.reserve.values()) n += r; return n; }
  /** Not spent, not held, not reserved. Entries may only use this. */
  free(): number { return this.o.dailyLamports - this.spent - this.heldTotal() - this.reserveTotal(); }
  reservedFor(position: string): number { return this.reserve.get(position) ?? 0; }
  snapshot() { return { daily: this.o.dailyLamports, spent: this.spent, held: this.heldTotal(), reserved: this.reserveTotal(), free: this.free() }; }

  /** Hold `lamports` for one attempt. Entries also set aside their position's exit reserve, once. */
  admit(key: string, side: 'entry' | 'exit', position: string, lamports: number): Admission {
    if (this.held.has(key)) return { ok: true };
    if (side === 'entry') {
      const firstForPosition = !this.reserve.has(position);
      const need = lamports + (firstForPosition ? this.o.exitReserveLamports : 0);
      if (need > this.free()) return { ok: false, why: `entry needs ${need} (fee ${lamports} + exit reserve), ${this.free()} is free; every open position keeps its exit fees` };
      if (firstForPosition) this.reserve.set(position, this.o.exitReserveLamports);
    } else {
      // An exit draws on its own position's reserve first, then on free budget. Never on another position's.
      const own = this.reserve.get(position) ?? 0;
      const fromReserve = Math.min(own, lamports);
      if (lamports - fromReserve > this.free()) return { ok: false, why: `exit needs ${lamports}, its reserve holds ${own} and ${this.free()} is free` };
      this.reserve.set(position, own - fromReserve);
    }
    this.held.set(key, { lamports, position, side });
    return { ok: true };
  }

  /** The attempt reached a block: the chain billed it. */
  charge(key: string): void {
    const h = this.held.get(key);
    if (!h) return;
    this.held.delete(key);
    this.spent += h.lamports;
  }

  /** The attempt expired: nothing was billed. An exit's fee goes back to its position's reserve. */
  release(key: string): void {
    const h = this.held.get(key);
    if (!h) return;
    this.held.delete(key);
    if (h.side === 'exit' && this.reserve.has(h.position)) this.reserve.set(h.position, (this.reserve.get(h.position) ?? 0) + h.lamports);
  }

  /** The entry never opened a position (expired, failed or rejected): give its exit reserve back. */
  abandon(position: string): void { this.reserve.delete(position); }

  /** The position is closed: whatever its exit did not use is free again. */
  close(position: string): void { this.reserve.delete(position); }
}
