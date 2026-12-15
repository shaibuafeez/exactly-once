/**
 * Every test here runs against a real local validator, through two RPC proxies that fail on purpose.
 * The engine only ever talks to the proxies. `w.chain` is a direct line used to check what really happened.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Engine, FeeBudget, feeLamports, ladderCostLamports, memoryJournal, type OrderIntent } from '../../src/index.js';
import { SIZE, sleep, tickUntil, world, type World } from './harness.js';

let w: World;
beforeEach(async () => { w = await world(); });
afterEach(async () => { await w.close(); });

describe('landing', () => {
  it('lands a buy once and records how many slots it took', async () => {
    const engine = w.engine();
    const order = engine.submit(w.buy());
    await engine.run();
    expect(order.state).toBe('landed');
    expect(order.attempts).toHaveLength(1);
    expect(await w.bought()).toBe(SIZE);
    expect(await w.fuseExists(order.intent.id)).toBe(true);
    const [slots] = engine.metrics().slotsToLand;
    expect(slots).toBeGreaterThanOrEqual(0);
    expect(slots).toBeLessThan(50);
  });

  it('one provider drops the transaction: the other lands it, with no second signature', async () => {
    w.a.faults.dropSends = true;
    const engine = w.engine();
    const order = engine.submit(w.buy());
    await engine.run();
    expect(order.state).toBe('landed');
    expect(order.attempts).toHaveLength(1);
    expect(await w.bought()).toBe(SIZE);
  });

  it('every provider drops it: the same signed bytes are sent again until they land', async () => {
    w.a.faults.dropSends = true; w.b.faults.dropSends = true;
    const engine = w.engine({ escalateAfterMs: 60_000 });
    const order = engine.submit(w.buy());
    const until = Date.now() + 1200;
    await tickUntil(engine, () => Date.now() > until);
    expect(order.attempts[0]!.state).toBe('sent');           // both providers said "sent"; neither forwarded it
    expect(await w.bought()).toBe(0);
    w.a.faults.dropSends = false; w.b.faults.dropSends = false;
    await engine.run();
    expect(order.state).toBe('landed');
    expect(order.attempts).toHaveLength(1);                   // rebroadcast, not re-signed
    expect(await w.bought()).toBe(SIZE);
  });

  it('a provider dies mid-flight: the order lands through the other, and the dead one is skipped', async () => {
    w.b.faults.dropSends = true;                              // keeps the order in flight
    const engine = w.engine({ escalateAfterMs: 60_000 });
    const order = engine.submit(w.buy());
    await engine.tick();
    expect(order.attempts[0]!.state).toBe('sent');
    w.a.faults.down = true;                                   // rpc-a dies with the order in flight
    const until = Date.now() + 1500;
    await tickUntil(engine, () => Date.now() > until);
    expect(engine.metrics().rpc.find((r) => r.node === 'rpc-a')!.state).toBe('open');
    expect(w.log.some((e) => e.t === 'note' && /rpc-a is being skipped/.test(e.msg))).toBe(true);
    w.b.faults.dropSends = false;
    await engine.run();
    expect(order.state).toBe('landed');
    expect(order.attempts).toHaveLength(1);
    expect(await w.bought()).toBe(SIZE);
  });
});

/** Both providers accept the first attempt, hold it, and deliver it only when told to. */
function holdFirstAttempt(w: World) {
  let first: string | null = null;
  const hold = (sig: string) => (first ??= sig) === sig;
  w.a.faults.holdSends = hold; w.b.faults.holdSends = hold;
}

describe('a late landing', () => {
  it('cannot buy twice: the late attempt reaches a block and the fuse stops it', async () => {
    holdFirstAttempt(w);
    const engine = w.engine();
    const order = engine.submit(w.buy());
    // Attempt 1 looks lost, so the engine escalates after a second. Attempt 2 lands.
    await tickUntil(engine, () => order.state === 'landed');
    expect(order.attempts).toHaveLength(2);
    expect(order.attempts[1]!.state).toBe('landed');
    expect(order.settled).toBe(false);                        // attempt 1 is still out there
    expect(await w.bought()).toBe(SIZE);

    // Now attempt 1 arrives, late, with its blockhash still valid.
    expect(await w.a.release()).toBe(1);
    await engine.run();
    expect(order.attempts[0]!.state).toBe('duplicate');
    expect(order.settled).toBe(true);
    expect(await w.bought()).toBe(SIZE);                      // still one buy

    // The chain agrees: attempt 1 is in a block, and it failed at the fuse.
    const late = await w.chain.getSignatureStatuses([order.attempts[0]!.signature]);
    expect(late.value[0]?.err).toEqual({ InstructionError: [2, { Custom: 0 }] });
    expect(engine.metrics().duplicatesStopped).toBe(1);
  });

  it('control: the same faults with the fuse off buy twice', async () => {
    holdFirstAttempt(w);
    const engine = w.engine({ fuse: false });
    const order = engine.submit(w.buy());
    await tickUntil(engine, () => order.state === 'landed');
    await w.a.release();
    await engine.run();
    expect(order.attempts.map((a) => a.state)).toEqual(['landed', 'landed']);
    expect(await w.bought()).toBe(2 * SIZE);                  // the double buy the fuse exists to prevent
  });

  it('two engines given the same order (a deploy overlap) execute it once', async () => {
    const intent = w.buy();
    const one = w.engine({ journal: memoryJournal(), ladder: [50_000] });
    const two = w.engine({ journal: memoryJournal(), ladder: [60_000] });   // a different fee, so a different transaction
    const [o1, o2] = [one.submit(intent), two.submit(intent)];
    await Promise.all([one.run(), two.run()]);
    expect([o1.state, o2.state].sort()).toEqual(['failed', 'landed']);
    const loser = o1.state === 'failed' ? o1 : o2;
    expect(loser.attempts[0]!.state).toBe('duplicate');
    expect(loser.reason).toMatch(/already executed/);
    expect(await w.bought()).toBe(SIZE);
  });
});

describe('expiry', () => {
  it('is declared only when two providers prove it, never on one provider\'s word', async () => {
    w.a.faults.dropSends = true; w.b.faults.dropSends = true;  // nothing ever reaches the chain
    w.a.faults.heightSkew = 1_000_000;                         // rpc-a claims the blockhash expired long ago
    const engine = w.engine({ ladder: [50_000, 500_000] });
    const order = engine.submit(w.buy());

    // Well before the real expiry, rpc-a alone is saying "expired". Nothing may be marked expired.
    const early = Date.now() + 3000;
    await tickUntil(engine, () => Date.now() > early);
    expect(order.attempts).toHaveLength(2);
    expect(order.attempts.some((a) => a.state === 'expired')).toBe(false);

    // Run to the end while an independent watcher samples the real finalized height. An expiry is honest only if
    // it was declared after the last moment the real chain was still at or below that attempt's last valid height.
    const lastStillValidMs = new Map<number, number>();
    let watching = true;
    const watcher = (async () => {
      while (watching) {
        const at = Date.now();
        const height = await w.chain.getBlockHeight('finalized');
        for (const a of order.attempts) if (height <= a.lastValidBlockHeight) lastStillValidMs.set(a.n, at);
        await sleep(50);
      }
    })();
    await tickUntil(engine, () => order.settled, 90_000);
    watching = false; await watcher;
    for (const a of order.attempts) {
      expect(a.state).toBe('expired');
      const declared = w.log.find((e) => e.t === 'attempt_state' && e.n === a.n && e.state === 'expired')!;
      expect(lastStillValidMs.has(a.n)).toBe(true);
      expect(declared.ms).toBeGreaterThan(lastStillValidMs.get(a.n)!);
      expect(declared.t === 'attempt_state' && declared.why).toMatch(/rpc-a, rpc-b|rpc-b, rpc-a/);   // both proved it
    }
    expect(order.state).toBe('expired');
    expect(await w.bought()).toBe(0);
    expect(await w.fuseExists(order.intent.id)).toBe(false);
  });

  it('is never declared for a transaction that landed, even if one provider cannot see it', async () => {
    w.a.faults.hideStatuses = true;                            // rpc-a never sees the signature
    w.a.faults.heightSkew = 1_000_000;                         // and says its blockhash is long expired
    const engine = w.engine();
    const order = engine.submit(w.buy());
    await engine.run();
    expect(order.state).toBe('landed');
    expect(order.attempts.map((a) => a.state)).toEqual(['landed']);
    expect(await w.bought()).toBe(SIZE);
  });
});

describe('a crash', () => {
  it('after signing: the next process finds the signed bytes in the journal and lands the same transaction', async () => {
    w.a.faults.dropSends = true; w.b.faults.dropSends = true;
    const first = w.engine();
    const before = first.submit(w.buy());
    await first.tick();                                        // signed, journalled, "sent" into the void
    const signature = before.attempts[0]!.signature;
    expect(await w.bought()).toBe(0);
    // The process dies here. Nothing of `first` is used again; only the journal survives.

    w.a.faults.dropSends = false; w.b.faults.dropSends = false;
    const second = Engine.recover(w.options({ escalateAfterMs: 60_000 }));
    await second.run();
    const after = second.orders.get(before.intent.id)!;
    expect(after.state).toBe('landed');
    expect(after.attempts).toHaveLength(1);
    expect(after.attempts[0]!.signature).toBe(signature);      // the same transaction, not a new one
    expect(await w.bought()).toBe(SIZE);
  });
});

describe('the fuse rent', () => {
  it('is refused while anything signed for the order could still be valid, then comes back', async () => {
    const engine = w.engine();
    const order = engine.submit(w.buy());
    await engine.run();
    await expect(engine.reclaim(order.intent.id)).rejects.toThrow(/Not yet/);
    const safeAfter = order.attempts[0]!.lastValidBlockHeight + 150;
    while ((await w.chain.getBlockHeight('finalized')) <= safeAfter) await sleep(500);
    const before = await w.chain.getBalance(w.payer.publicKey, 'confirmed');
    expect(await engine.reclaim(order.intent.id)).toMatch(/^[1-9A-HJ-NP-Za-km-z]{80,90}$/);
    expect(await w.fuseExists(order.intent.id)).toBe(false);
    const after = await w.chain.getBalance(w.payer.publicKey, 'confirmed');
    expect(after - before).toBe(890_880 - 5000);               // the rent, less the reclaim's own fee
  });
});

describe('the fee budget', () => {
  it('refuses an entry that would leave a position without exit fees, and the exit still pays its fee', async () => {
    const ladder = [50_000, 500_000, 5_000_000];
    const entryFee = feeLamports(ladder[0]!, 20_000);
    // Room for one entry and one full exit ladder. A second entry does not fit.
    const budget = new FeeBudget({ dailyLamports: entryFee + ladderCostLamports(ladder, 20_000) + entryFee - 1, exitReserveLamports: ladderCostLamports(ladder, 20_000) });
    const engine = w.engine({ budget, ladder });
    const first = engine.submit(w.buy());
    await engine.run();
    expect(first.state).toBe('landed');

    const second = engine.submit(w.buy());
    await engine.run();
    expect(second.state).toBe('rejected');
    expect(second.attempts).toHaveLength(0);                   // nothing was signed
    expect(w.a.seen).toHaveLength(1);                          // and nothing was sent
    expect(await w.bought()).toBe(SIZE);

    // The stop-loss for the open position goes out with its priority fee intact.
    const exit: OrderIntent = { id: `${first.intent.id.slice(0, 27)}-exit`, side: 'exit', positionId: first.intent.positionId, params: { lamports: SIZE } };
    const sold = engine.submit(exit);
    await engine.run();
    expect(sold.state).toBe('landed');
    expect(sold.attempts[0]!.microLamportsPerCu).toBe(ladder[0]);
    expect(budget.snapshot().spent).toBeLessThanOrEqual(budget.snapshot().daily);
  });
});
