/** The engine against scripted nodes: the cases a single local validator cannot produce on demand. */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Keypair } from '@solana/web3.js';
import bs58 from 'bs58';
import { describe, expect, it } from 'vitest';
import { Engine, fileJournal, memoryJournal, replay, RpcPool, transferVenue, type Entry, type RpcNode, type SigStatus } from '../../src/index.js';

/** A cluster the test controls directly. */
class Script {
  height = 100; slot = 200; down = false;
  statuses = new Map<string, SigStatus>();
  sent: string[] = [];
  node(name: string): RpcNode {
    const up = async <T>(v: () => T): Promise<T> => { if (this.down) throw new Error('connection refused'); return v(); };
    return {
      name,
      latestBlockhash: () => up(() => ({ blockhash: bs58.encode(new Uint8Array(32).fill(this.slot % 250)), lastValidBlockHeight: this.height + 150, slot: this.slot })),
      height: () => up(() => ({ blockHeight: this.height, slot: this.slot })),
      send: (raw) => up(() => { const sig = bs58.encode(raw.subarray(1, 65)); this.sent.push(sig); return sig; }),
      statuses: (sigs) => up(() => ({ slot: this.slot + 1, statuses: sigs.map((s) => this.statuses.get(s) ?? null) })),
      lamports: () => up(() => 0),
      rentExemptMinimum: () => up(() => 890_880),
    };
  }
}

function setup(over: Partial<ConstructorParameters<typeof Engine>[0]> = {}) {
  const script = new Script();
  const payer = Keypair.generate();
  let now = 1_000_000;
  const log: Entry[] = [];
  const journal = memoryJournal();
  const options = {
    payer, pool: new RpcPool([script.node('a'), script.node('b')], { now: () => now }), venue: transferVenue(payer.publicKey, Keypair.generate().publicKey),
    journal, now: () => now, onEntry: (e: Entry) => log.push(e), escalateAfterMs: 2000, rebroadcastMs: 400, ...over,
  };
  const engine = new Engine(options);
  const order = engine.submit({ id: 'order-1', side: 'entry', positionId: 'p1', params: { lamports: 1000 } });
  return { script, engine, order, log, journal, options, advance: (ms: number) => { now += ms; } };
}

describe('Engine', () => {
  it('sends again when a transaction seen in a block disappears with that block', async () => {
    const { script, engine, order, advance } = setup();
    await engine.tick();
    const a = order.attempts[0]!;
    script.statuses.set(a.signature, { slot: 201, confirmationStatus: 'processed', err: null });
    await engine.tick();
    expect(a.state).toBe('pending');
    const sends = script.sent.length;
    advance(1000); await engine.tick();
    expect(script.sent.length).toBe(sends);                    // seen in a block: no need to resend
    script.statuses.delete(a.signature);                       // the block was skipped
    await engine.tick();
    expect(a.state).toBe('sent');
    advance(500); await engine.tick();
    expect(script.sent.length).toBeGreaterThan(sends);         // the same bytes go out again
    expect(order.attempts).toHaveLength(1);
  });

  it('does not treat "seen at processed" as landed', async () => {
    const { script, engine, order } = setup();
    await engine.tick();
    script.statuses.set(order.attempts[0]!.signature, { slot: 201, confirmationStatus: 'processed', err: null });
    await engine.tick(); await engine.tick();
    expect(order.state).toBe('open');
    script.statuses.set(order.attempts[0]!.signature, { slot: 201, confirmationStatus: 'confirmed', err: null });
    await engine.tick();
    expect(order.state).toBe('landed');
  });

  it('does not escalate while an attempt is already in a block', async () => {
    const { script, engine, order, advance } = setup();
    await engine.tick();
    script.statuses.set(order.attempts[0]!.signature, { slot: 201, confirmationStatus: 'processed', err: null });
    advance(5000); await engine.tick(); await engine.tick();
    expect(order.attempts).toHaveLength(1);
  });

  it('signs nothing while no RPC can give a blockhash, then carries on', async () => {
    const { script, engine, order, log } = setup();
    script.down = true;
    await engine.tick(); await engine.tick();
    expect(order.attempts).toHaveLength(0);
    expect(order.state).toBe('open');
    expect(log.filter((e) => e.t === 'note' && /cannot sign attempt 1 yet/.test(e.msg))).toHaveLength(1);   // said once
    script.down = false;
    await engine.tick();
    expect(order.attempts).toHaveLength(1);
  });

  it('stops signing after the trade itself fails on chain, and reports the order failed', async () => {
    const { script, engine, order, advance } = setup();
    await engine.tick();
    script.statuses.set(order.attempts[0]!.signature, { slot: 201, confirmationStatus: 'confirmed', err: { InstructionError: [3, { Custom: 6002 }] } });
    advance(5000); await engine.tick(); await engine.tick();
    expect(order.attempts).toHaveLength(1);
    expect(order.state).toBe('failed');
    expect(order.reason).toMatch(/6002/);
  });

  it('keeps an order unsettled until every attempt it signed is resolved', async () => {
    const { script, engine, order, advance } = setup();
    await engine.tick();
    advance(2500); await engine.tick();                        // escalates: two attempts in flight
    expect(order.attempts).toHaveLength(2);
    script.statuses.set(order.attempts[1]!.signature, { slot: 210, confirmationStatus: 'confirmed', err: null });
    await engine.tick();
    expect(order.state).toBe('landed');
    expect(order.settled).toBe(false);
    script.height = 1000;                                      // attempt 1's blockhash is long gone, on both nodes
    await engine.tick();
    expect(order.attempts[0]!.state).toBe('expired');
    expect(order.settled).toBe(true);
  });

  it('writes a signed attempt to the journal before any node receives it', async () => {
    const script = new Script();
    const payer = Keypair.generate();
    const order: string[] = [];
    const journal = memoryJournal();
    const spy = { append: (e: Entry) => { if (e.t === 'attempt') order.push('journal'); journal.append(e); }, read: () => journal.read() };
    const node = script.node('a');
    const pool = new RpcPool([{ ...node, send: async (raw) => { order.push('send'); return node.send(raw); } }]);
    const engine = new Engine({ payer, pool, venue: transferVenue(payer.publicKey, payer.publicKey), journal: spy, quorum: 1 });
    engine.submit({ id: 'order-1', side: 'entry', positionId: 'p1', params: { lamports: 1 } });
    await engine.tick();
    expect(order).toEqual(['journal', 'send']);
  });

  it('rebuilds the same orders from the journal', async () => {
    const { script, engine, order, journal, advance } = setup();
    await engine.tick(); advance(2500); await engine.tick();
    script.statuses.set(order.attempts[1]!.signature, { slot: 210, confirmationStatus: 'confirmed', err: null });
    script.statuses.set(order.attempts[0]!.signature, { slot: 211, confirmationStatus: 'confirmed', err: { InstructionError: [2, { Custom: 0 }] } });
    await engine.tick(); await engine.tick();
    const rebuilt = replay(journal.read()).get('order-1')!;
    expect(rebuilt.state).toBe('landed');
    expect(rebuilt.settled).toBe(true);
    expect(rebuilt.attempts.map((a) => [a.n, a.state, a.signature])).toEqual(order.attempts.map((a) => [a.n, a.state, a.signature]));
    expect(rebuilt.attempts[0]!.state).toBe('duplicate');
  });

  it('refuses a quorum larger than the number of nodes', () => {
    const script = new Script(); const payer = Keypair.generate();
    expect(() => new Engine({ payer, pool: new RpcPool([script.node('a')]), venue: () => [], journal: memoryJournal() })).toThrow(/quorum of 2/);
  });
});

describe('fileJournal', () => {
  it('keeps every entry across a reopen', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'eo-journal-')), 'orders.jsonl');
    const first = fileJournal(path);
    expect(first.read()).toEqual([]);
    first.append({ t: 'note', ms: 1, msg: 'one' }); first.append({ t: 'note', ms: 2, msg: 'two' });
    expect(fileJournal(path).read().map((e) => e.t === 'note' && e.msg)).toEqual(['one', 'two']);
  });
});

describe('RpcPool', () => {
  const flaky = (name: string, state: { fail: boolean; calls: number }): RpcNode => ({
    name,
    latestBlockhash: async () => { state.calls++; if (state.fail) throw new Error('boom'); return { blockhash: 'x', lastValidBlockHeight: 1, slot: 1 }; },
  } as unknown as RpcNode);

  it('skips a node after three failures in a row, tries it again after the cooldown, and never skips every node', async () => {
    let now = 0;
    const [a, b] = [{ fail: true, calls: 0 }, { fail: false, calls: 0 }];
    const changes: string[] = [];
    const pool = new RpcPool([flaky('a', a), flaky('b', b)], { now: () => now, cooldownMs: 1000, onChange: (n, s) => changes.push(`${n}:${s}`) });
    for (let i = 0; i < 3; i++) await pool.each((n) => n.latestBlockhash('confirmed'));
    expect(pool.status().find((s) => s.node === 'a')!.state).toBe('open');
    await pool.each((n) => n.latestBlockhash('confirmed'));
    expect(a.calls).toBe(3);                                   // skipped
    expect(b.calls).toBe(4);
    now = 1001; a.fail = false;
    await pool.each((n) => n.latestBlockhash('confirmed'));
    expect(a.calls).toBe(4);                                   // tried again
    expect(pool.status().find((s) => s.node === 'a')!.state).toBe('closed');
    expect(changes).toEqual(['a:open', 'a:closed']);

    a.fail = true; b.fail = true; now = 5000;
    for (let i = 0; i < 3; i++) await pool.each((n) => n.latestBlockhash('confirmed'));
    const before = a.calls + b.calls;
    await pool.each((n) => n.latestBlockhash('confirmed'));
    expect(a.calls + b.calls).toBe(before + 2);                // both are "open", so both are still tried
    await expect(pool.first((n) => n.latestBlockhash('confirmed'))).rejects.toThrow(/No RPC answered/);
  });
});
