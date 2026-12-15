/**
 * The order engine.
 *
 * An order is what the trader wants, once. An attempt is one signed transaction that tries to do it. The engine may
 * sign several attempts for one order (each with a fresh blockhash and a higher fee) and keeps all of them in
 * flight, because the fuse guarantees at most one of them can execute. An order is not finished until every attempt
 * it ever signed is resolved: landed, failed, stopped by the fuse, or proven expired.
 *
 * One `tick` does, in order: read what the chain says about every attempt in flight, prove expiries, decide each
 * order's state, then rebroadcast or escalate. `tick` never throws on an RPC failure.
 */
import { ComputeBudgetProgram, Keypair, PublicKey, SystemProgram, Transaction } from '@solana/web3.js';
import bs58 from 'bs58';
import type { FeeBudget } from './budget.js';
import { decideExpiry, type ExpiryObservation } from './expiry.js';
import { assertOrderId, fuseAddress, fuseInstruction, isFuseRejection, reclaimInstruction } from './fuse.js';
import { replay, type Journal } from './journal.js';
import type { RpcPool, SigStatus } from './rpc.js';
import { IN_FLIGHT, RANK, type Attempt, type AttemptState, type Commitment, type Entry, type Order, type OrderIntent, type OrderState, type Venue } from './types.js';

const BASE_FEE_LAMPORTS = 5000;
/** A blockhash is valid for 150 blocks. Used as the grace period before a fuse may be reclaimed. */
const BLOCKHASH_LIFETIME_BLOCKS = 150;
/** Position of the fuse in every attempt: after the two compute-budget instructions. */
const FUSE_INDEX = 2;

export interface EngineOptions {
  payer: Keypair;
  pool: RpcPool;
  venue: Venue;
  journal: Journal;
  budget?: FeeBudget;
  /** Default true. False removes the on-chain guard: only for showing what it prevents. */
  fuse?: boolean;
  /** When an attempt counts as landed. Default 'confirmed'. */
  target?: Exclude<Commitment, 'processed'>;
  /** Commitment the blockhash is read at. Never 'processed': that block can still be skipped. Default 'confirmed'. */
  blockhashCommitment?: Exclude<Commitment, 'processed'>;
  computeUnitLimit?: number;
  /** Priority fee of attempt 1, 2, 3... in micro-lamports per compute unit. Its length is the most attempts. */
  ladder?: number[];
  /** Sign the next attempt when the newest has not been seen in a block for this long. */
  escalateAfterMs?: number;
  /** Send the same signed bytes again this often until they are seen in a block. */
  rebroadcastMs?: number;
  /** Nodes that must agree before an attempt is called expired. */
  quorum?: number;
  now?: () => number;
  onEntry?: (e: Entry) => void;
}

export const feeLamports = (microLamportsPerCu: number, computeUnitLimit: number) => BASE_FEE_LAMPORTS + Math.ceil((microLamportsPerCu * computeUnitLimit) / 1_000_000);
export const ladderCostLamports = (ladder: number[], computeUnitLimit: number) => ladder.reduce((n, p) => n + feeLamports(p, computeUnitLimit), 0);

export class Engine {
  orders = new Map<string, Order>();
  private rent: number | null = null;
  private readonly noted = new Set<string>();
  private readonly fuse: boolean;
  private readonly target: Commitment;
  private readonly blockhashCommitment: Commitment;
  private readonly cuLimit: number;
  private readonly ladder: number[];
  private readonly escalateAfterMs: number;
  private readonly rebroadcastMs: number;
  private readonly quorum: number;
  private readonly now: () => number;

  constructor(private readonly o: EngineOptions) {
    this.fuse = o.fuse ?? true;
    this.target = o.target ?? 'confirmed';
    this.blockhashCommitment = o.blockhashCommitment ?? 'confirmed';
    this.cuLimit = o.computeUnitLimit ?? 20_000;
    this.ladder = o.ladder ?? [50_000, 500_000, 5_000_000];
    this.escalateAfterMs = o.escalateAfterMs ?? 2000;
    this.rebroadcastMs = o.rebroadcastMs ?? 400;
    this.quorum = o.quorum ?? 2;
    this.now = o.now ?? Date.now;
    if (!this.ladder.length || this.ladder.some((p) => !(p >= 0))) throw new Error('The ladder needs at least one fee, none negative.');
    if (this.quorum > o.pool.nodes.length) throw new Error(`A quorum of ${this.quorum} needs at least ${this.quorum} RPC nodes.`);
  }

  /** Pick up where a previous process stopped, from its journal. Attempts in flight keep their signatures. */
  static recover(o: EngineOptions): Engine {
    const e = new Engine(o);
    e.orders = replay(o.journal.read());
    const live = [...e.orders.values()].flatMap((x) => x.attempts).filter((a) => IN_FLIGHT.includes(a.state)).length;
    e.log({ t: 'note', ms: e.now(), msg: `recovered ${e.orders.size} orders from the journal, ${live} attempts still in flight` });
    return e;
  }

  submit(intent: OrderIntent): Order {
    assertOrderId(intent.id);
    const known = this.orders.get(intent.id);
    if (known) return known;
    const order: Order = { intent, state: 'open', settled: false, halted: false, attempts: [], createdAtMs: this.now() };
    this.orders.set(intent.id, order);
    this.log({ t: 'order', ms: this.now(), intent });
    return order;
  }

  async tick(): Promise<void> {
    await this.observe();
    await this.proveExpiries();
    for (const order of this.orders.values()) {
      this.resolve(order);
      if (order.state === 'open') await this.drive(order);
    }
  }

  /** Tick until every order is settled. */
  async run({ pollMs = 120, timeoutMs = 120_000 }: { pollMs?: number; timeoutMs?: number } = {}): Promise<void> {
    const start = Date.now();
    for (;;) {
      await this.tick();
      if ([...this.orders.values()].every((x) => x.settled)) return;
      if (Date.now() - start > timeoutMs) throw new Error('The engine did not settle every order in time.');
      await new Promise((r) => setTimeout(r, pollMs));
    }
  }

  metrics() {
    const orders = [...this.orders.values()];
    const attempts = orders.flatMap((x) => x.attempts);
    const count = <T extends string>(xs: T[]) => xs.reduce<Record<string, number>>((m, x) => ({ ...m, [x]: (m[x] ?? 0) + 1 }), {});
    return {
      orders: count(orders.map((x) => x.state)),
      attempts: count(attempts.map((a) => a.state)),
      slotsToLand: attempts.filter((a) => a.state === 'landed' && a.landedSlot !== undefined).map((a) => a.landedSlot! - a.signedSlot),
      duplicatesStopped: attempts.filter((a) => a.state === 'duplicate').length,
      rpc: this.o.pool.status(),
    };
  }

  // === Reading the chain ===

  private inFlight(): { order: Order; a: Attempt }[] {
    return [...this.orders.values()].flatMap((order) => order.attempts.filter((a) => IN_FLIGHT.includes(a.state)).map((a) => ({ order, a })));
  }

  private async observe(): Promise<void> {
    const live = this.inFlight();
    if (!live.length) return;
    const answers = await this.o.pool.each((n) => n.statuses(live.map((x) => x.a.signature), false));
    const answered = answers.some((r) => r.ok);
    live.forEach(({ order, a }, i) => {
      let best: { s: SigStatus; node: string } | null = null;
      for (const r of answers) {
        const s = r.ok ? r.value.statuses[i] : null;
        if (s && (!best || RANK[s.confirmationStatus] > RANK[best.s.confirmationStatus])) best = { s, node: r.node };
      }
      if (best) this.apply(order, a, best.s, best.node);
      // Seen in a block, then gone from every node that answered: the block was on a fork that lost. Send it again.
      else if (a.state === 'pending' && answered) this.setAttempt(order, a, 'sent', undefined, 'no longer seen by any node: its block was dropped');
    });
  }

  private apply(order: Order, a: Attempt, s: SigStatus, node: string): void {
    if (RANK[s.confirmationStatus] < RANK[this.target]) {
      if (a.state !== 'pending') this.setAttempt(order, a, 'pending', s.slot, `seen at ${s.confirmationStatus} by ${node}`);
      return;
    }
    if (s.err === null) {
      a.landedSlot = s.slot;
      this.setAttempt(order, a, 'landed', s.slot, `${s.confirmationStatus} on ${node}, ${s.slot - a.signedSlot} slot${s.slot - a.signedSlot === 1 ? '' : 's'} after signing`);
    } else if (this.fuse && isFuseRejection(s.err, FUSE_INDEX)) {
      a.error = 'stopped by the fuse';
      this.setAttempt(order, a, 'duplicate', s.slot, 'stopped by the fuse: this order had already executed, so the trade did not run again');
    } else {
      a.error = JSON.stringify(s.err);
      order.halted = true;
      this.setAttempt(order, a, 'failed', s.slot, `the trade errored on chain: ${a.error}`);
    }
    // Landed, failed or duplicate: the chain billed the fee either way.
    this.o.budget?.charge(this.key(order, a));
  }

  private async proveExpiries(): Promise<void> {
    const live = this.inFlight();
    if (!live.length) return;
    const heights = await this.o.pool.each((n) => n.height('finalized'));
    const past = (lvbh: number) => heights.filter((h) => h.ok && h.value.blockHeight > lvbh).length;
    const candidates = live.filter((x) => past(x.a.lastValidBlockHeight) >= this.quorum);
    if (!candidates.length) return;
    // The height reads came first, so these lookups are at least as recent. History, not only the recent cache.
    const lookups = await this.o.pool.each((n) => n.statuses(candidates.map((x) => x.a.signature), true));
    candidates.forEach(({ order, a }, i) => {
      const observations: ExpiryObservation[] = [];
      let found: { s: SigStatus; node: string } | null = null;
      for (const l of lookups) {
        if (!l.ok) continue;
        const h = heights.find((x) => x.node === l.node);
        if (!h?.ok) continue;
        const s = l.value.statuses[i] ?? null;
        if (s && (!found || RANK[s.confirmationStatus] > RANK[found.s.confirmationStatus])) found = { s, node: l.node };
        observations.push({ node: l.node, finalizedHeight: h.value.blockHeight, heightSlot: h.value.slot, found: s !== null, statusSlot: l.value.slot });
      }
      if (found) return this.apply(order, a, found.s, found.node);
      const d = decideExpiry(a.lastValidBlockHeight, observations, this.quorum);
      if (!d.expired) return;
      this.setAttempt(order, a, 'expired', undefined, d.why);
      this.o.budget?.release(this.key(order, a));
    });
  }

  // === Deciding ===

  private resolve(order: Order): void {
    const live = order.attempts.some((a) => IN_FLIGHT.includes(a.state));
    if (order.state === 'open') {
      const landed = order.attempts.find((a) => a.state === 'landed');
      const done = !live && order.attempts.length > 0 && (order.halted || order.attempts.length >= this.ladder.length);
      if (landed) this.setOrder(order, 'landed', `attempt ${landed.n} executed in slot ${landed.landedSlot}`);
      else if (done) {
        const failed = order.attempts.find((a) => a.state === 'failed');
        if (failed) this.setOrder(order, 'failed', `attempt ${failed.n} reached the chain and errored: ${failed.error}`);
        else if (order.attempts.some((a) => a.state === 'duplicate')) this.setOrder(order, 'failed', 'this order id had already executed on chain before this engine sent it');
        else this.setOrder(order, 'expired', `all ${order.attempts.length} attempts are proven expired; nothing executed`);
      }
    }
    order.settled = order.state !== 'open' && !live;
  }

  private async drive(order: Order): Promise<void> {
    const now = this.now();
    const live = order.attempts.filter((a) => IN_FLIGHT.includes(a.state));
    const newest = order.attempts[order.attempts.length - 1];
    if (!newest) return this.sign(order, 'first attempt');
    const mayEscalate = !order.halted && order.attempts.length < this.ladder.length && !live.some((a) => a.state === 'pending');
    if (mayEscalate && !live.length) return this.sign(order, 'every earlier attempt is resolved and none executed');
    if (mayEscalate && now - newest.signedAtMs >= this.escalateAfterMs) {
      return this.sign(order, `attempt ${newest.n} not seen in a block after ${now - newest.signedAtMs} ms: escalating with a higher fee, earlier attempts stay in flight`);
    }
    for (const a of live) if (a.state !== 'pending' && now - a.lastBroadcastMs >= this.rebroadcastMs) await this.broadcast(order, a);
  }

  // === Acting ===

  private key(order: Order, a: { n: number }): string { return `${order.intent.id}#${a.n}`; }

  /** Ask every node and keep the blockhash read at the highest slot: a node that lags hands out one about to expire. */
  private async freshestBlockhash(): Promise<{ blockhash: string; lastValidBlockHeight: number; slot: number }> {
    const answers = await this.o.pool.each((n) => n.latestBlockhash(this.blockhashCommitment));
    let best: { blockhash: string; lastValidBlockHeight: number; slot: number } | null = null;
    for (const r of answers) if (r.ok && (!best || r.value.slot > best.slot)) best = r.value;
    if (!best) throw new Error(`no RPC gave a blockhash (${answers.map((r) => (r.ok ? '' : `${r.node}: ${r.error.slice(0, 60)}`)).filter(Boolean).join('; ')})`);
    return best;
  }

  private async sign(order: Order, why: string): Promise<void> {
    const { payer, pool, venue, budget } = this.o;
    const n = order.attempts.length + 1;
    const price = this.ladder[n - 1]!;
    const fee = feeLamports(price, this.cuLimit);
    const admitted = budget?.admit(this.key(order, { n }), order.intent.side, order.intent.positionId, fee) ?? { ok: true as const };
    if (!admitted.ok) {
      if (n === 1) { this.setOrder(order, 'rejected', `fee budget: ${admitted.why}`); order.settled = true; }
      else { order.halted = true; this.note(order, `no attempt ${n}: fee budget: ${admitted.why}`); }
      return;
    }
    let bh: { blockhash: string; lastValidBlockHeight: number; slot: number };
    try {
      bh = await this.freshestBlockhash();
      if (this.fuse && this.rent === null) this.rent = await pool.first((x) => x.rentExemptMinimum(0));
    } catch (e) {
      budget?.release(this.key(order, { n }));
      this.noteOnce(`${order.intent.id}:blockhash`, order, `cannot sign attempt ${n} yet: ${(e as Error).message}`);
      return;
    }
    const tx = new Transaction({ feePayer: payer.publicKey, blockhash: bh.blockhash, lastValidBlockHeight: bh.lastValidBlockHeight });
    tx.add(ComputeBudgetProgram.setComputeUnitLimit({ units: this.cuLimit }), ComputeBudgetProgram.setComputeUnitPrice({ microLamports: price }));
    if (this.fuse) tx.add(fuseInstruction(payer.publicKey, await fuseAddress(payer.publicKey, order.intent.id), order.intent.id, this.rent!));
    tx.add(...venue(order.intent, n));
    tx.sign(payer);
    const a: Attempt = {
      n, signature: bs58.encode(tx.signature!), raw: tx.serialize().toString('base64'),
      blockhash: bh.blockhash, lastValidBlockHeight: bh.lastValidBlockHeight, microLamportsPerCu: price, feeLamports: fee,
      signedSlot: bh.slot, state: 'signed', signedAtMs: this.now(), lastBroadcastMs: 0,
    };
    // Write-ahead: the signed bytes are in the journal before any node has them.
    const { state: _s, lastBroadcastMs: _l, ...record } = a;
    this.log({ t: 'attempt', ms: this.now(), order: order.intent.id, attempt: record });
    order.attempts.push(a);
    this.note(order, `signed attempt ${n} (${a.signature.slice(0, 8)}…, fee ${fee} lamports, valid to block ${a.lastValidBlockHeight}): ${why}`);
    await this.broadcast(order, a);
  }

  private async broadcast(order: Order, a: Attempt): Promise<void> {
    a.lastBroadcastMs = this.now();
    const raw = Buffer.from(a.raw, 'base64');
    const results = await this.o.pool.each((n) => n.send(raw));
    const accepted = results.filter((r) => r.ok).map((r) => r.node);
    if (accepted.length && a.state === 'signed') this.setAttempt(order, a, 'sent', undefined, `accepted by ${accepted.join(', ')}`);
    if (!accepted.length) this.noteOnce(`${this.key(order, a)}:nosend`, order, `attempt ${a.n}: no RPC accepted the send; it stays journalled and will be sent again`);
  }

  /**
   * Take a landed order's fuse rent back. Refused until `quorum` nodes show a finalized height more than one full
   * blockhash lifetime past the order's last attempt, so nothing signed for this order can still be valid.
   */
  async reclaim(orderId: string): Promise<string | null> {
    const { payer, pool } = this.o;
    const order = this.orders.get(orderId);
    if (!order || order.state !== 'landed' || !order.settled) throw new Error('Only a landed, settled order has a fuse to reclaim.');
    const safeAfter = Math.max(...order.attempts.map((a) => a.lastValidBlockHeight)) + BLOCKHASH_LIFETIME_BLOCKS;
    const heights = await pool.each((n) => n.height('finalized'));
    if (heights.filter((h) => h.ok && h.value.blockHeight > safeAfter).length < this.quorum) throw new Error(`Not yet: the fuse stays until finalized height passes ${safeAfter} on ${this.quorum} nodes.`);
    const fuse = await fuseAddress(payer.publicKey, orderId);
    const lamports = await pool.first((n) => n.lamports(fuse, 'finalized'));
    if (!lamports) return null;
    const bh = await this.freshestBlockhash();
    const tx = new Transaction({ feePayer: payer.publicKey, blockhash: bh.blockhash, lastValidBlockHeight: bh.lastValidBlockHeight });
    tx.add(reclaimInstruction(payer.publicKey, fuse, orderId, lamports));
    tx.sign(payer);
    const signature = bs58.encode(tx.signature!);
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline) {
      await pool.each((n) => n.send(tx.serialize()));
      const seen = (await pool.each((n) => n.statuses([signature], false))).flatMap((r) => (r.ok && r.value.statuses[0] ? [r.value.statuses[0]] : []));
      const done = seen.find((s) => RANK[s.confirmationStatus] >= RANK.confirmed);
      // A second reclaim of the same fuse finds nothing to move and fails: harmless.
      if (done) { this.note(order, `fuse rent reclaimed (${lamports} lamports)`); return signature; }
      await new Promise((r) => setTimeout(r, 300));
    }
    throw new Error('The reclaim did not confirm in time. It is safe to call again.');
  }

  // === The log ===

  private log(e: Entry): void { this.o.journal.append(e); this.o.onEntry?.(e); }
  private note(order: Order | undefined, msg: string): void { this.log({ t: 'note', ms: this.now(), ...(order ? { order: order.intent.id } : {}), msg }); }
  private noteOnce(key: string, order: Order, msg: string): void { if (this.noted.has(key)) return; this.noted.add(key); this.note(order, msg); }

  private setAttempt(order: Order, a: Attempt, state: AttemptState, slot: number | undefined, why: string): void {
    a.state = state;
    this.log({ t: 'attempt_state', ms: this.now(), order: order.intent.id, n: a.n, state, ...(slot !== undefined ? { slot } : {}), why });
  }

  private setOrder(order: Order, state: OrderState, why: string): void {
    order.state = state; order.reason = why;
    this.log({ t: 'order_state', ms: this.now(), order: order.intent.id, state, why });
    const { budget } = this.o;
    const { side, positionId } = order.intent;
    if (!budget) return;
    if (side === 'exit' && state === 'landed') budget.close(positionId);
    if (side === 'entry' && state !== 'landed' && state !== 'open') budget.abandon(positionId);
  }
}

/** A stand-in trade for local runs: move `params.lamports` from the payer to a pool account. */
export function transferVenue(payer: PublicKey, pool: PublicKey): Venue {
  return (intent) => {
    const lamports = Number(intent.params.lamports);
    if (!Number.isSafeInteger(lamports) || lamports <= 0) throw new Error('params.lamports must be a positive whole number.');
    return [SystemProgram.transfer({ fromPubkey: payer, toPubkey: pool, lamports })];
  };
}
