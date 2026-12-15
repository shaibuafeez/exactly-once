/** One test's world: a funded trader, a pool account that receives the "buy", and two faulty RPC providers. */
import { Connection, Keypair, LAMPORTS_PER_SOL, PublicKey } from '@solana/web3.js';
import { inject } from 'vitest';
import { chaosProxy, type ChaosProxy } from '../../chaos/proxy.js';
import { Engine, fuseAddress, memoryJournal, newOrderId, RpcPool, transferVenue, web3Node, type EngineOptions, type Entry, type Journal, type OrderIntent } from '../../src/index.js';

export const SIZE = 0.1 * LAMPORTS_PER_SOL;

export interface World {
  /** A direct line to the validator, for checking the truth. The engine never uses it. */
  chain: Connection;
  payer: Keypair;
  poolAccount: PublicKey;
  a: ChaosProxy;
  b: ChaosProxy;
  journal: Journal;
  log: Entry[];
  /** The wiring every engine in this world uses: both proxies, the stand-in venue, this world's journal. */
  options(over?: Partial<EngineOptions>): EngineOptions;
  engine(over?: Partial<EngineOptions>): Engine;
  buy(id?: string): OrderIntent;
  /** Lamports the pool received: SIZE per execution. */
  bought(): Promise<number>;
  fuseExists(orderId: string): Promise<boolean>;
  close(): Promise<void>;
}

export async function world(): Promise<World> {
  const url = inject('validatorUrl');
  const chain = new Connection(url, 'confirmed');
  const payer = Keypair.generate();
  const sig = await chain.requestAirdrop(payer.publicKey, 10 * LAMPORTS_PER_SOL);
  await chain.confirmTransaction({ signature: sig, ...(await chain.getLatestBlockhash()) }, 'confirmed');
  const poolAccount = Keypair.generate().publicKey;
  const [a, b] = [await chaosProxy(url), await chaosProxy(url)];
  const journal = memoryJournal();
  const log: Entry[] = [];
  const options = (over: Partial<EngineOptions> = {}): EngineOptions => ({
    payer,
    pool: new RpcPool([web3Node('rpc-a', a.url, 1500), web3Node('rpc-b', b.url, 1500)], {
      cooldownMs: 1500,
      onChange: (node, state, why) => log.push({ t: 'note', ms: Date.now(), msg: `${node} ${state === 'open' ? 'is being skipped' : 'is back'}: ${why}` }),
    }),
    venue: transferVenue(payer.publicKey, poolAccount), journal,
    escalateAfterMs: 1000, rebroadcastMs: 200, onEntry: (e) => log.push(e), ...over,
  });
  return {
    chain, payer, poolAccount, a, b, journal, log,
    options,
    engine: (over = {}) => new Engine(options(over)),
    buy: (id = newOrderId()) => ({ id, side: 'entry', positionId: id, params: { lamports: SIZE } }),
    bought: () => chain.getBalance(poolAccount, 'confirmed'),
    fuseExists: async (orderId) => (await chain.getBalance(await fuseAddress(payer.publicKey, orderId), 'confirmed')) > 0,
    close: async () => { await a.close(); await b.close(); },
  };
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Tick the engine until `done()` is true. */
export async function tickUntil(engine: Engine, done: () => boolean, timeoutMs = 60_000): Promise<void> {
  const start = Date.now();
  for (;;) {
    await engine.tick();
    if (done()) return;
    if (Date.now() - start > timeoutMs) throw new Error('condition not reached in time');
    await sleep(100);
  }
}
