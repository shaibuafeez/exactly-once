/**
 * npm run demo
 *
 * One failure, shown twice on a real local validator: a buy that looks lost, is retried, and then lands late.
 * First without the fuse (it buys twice), then with it (the late attempt is stopped on chain).
 */
import { Connection, Keypair, LAMPORTS_PER_SOL } from '@solana/web3.js';
import { chaosProxy } from '../chaos/proxy.js';
import { startValidator } from '../chaos/validator.js';
import { Engine, memoryJournal, newOrderId, RpcPool, transferVenue, web3Node, type Entry } from '../src/index.js';

const SIZE = 0.1 * LAMPORTS_PER_SOL;
const c = { dim: (s: string) => `\x1b[2m${s}\x1b[0m`, red: (s: string) => `\x1b[31m${s}\x1b[0m`, green: (s: string) => `\x1b[32m${s}\x1b[0m`, bold: (s: string) => `\x1b[1m${s}\x1b[0m`, yellow: (s: string) => `\x1b[33m${s}\x1b[0m` };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function scene(url: string, fuse: boolean): Promise<number> {
  const chain = new Connection(url, 'confirmed');
  const payer = Keypair.generate();                            // made here, never written anywhere
  const airdrop = await chain.requestAirdrop(payer.publicKey, 5 * LAMPORTS_PER_SOL);
  await chain.confirmTransaction({ signature: airdrop, ...(await chain.getLatestBlockhash()) }, 'confirmed');
  const poolAccount = Keypair.generate().publicKey;
  const [a, b] = [await chaosProxy(url), await chaosProxy(url)];

  // The fault: both providers accept the first attempt and hold it.
  let first: string | null = null;
  const hold = (sig: string) => (first ??= sig) === sig;
  a.faults.holdSends = hold; b.faults.holdSends = hold;

  const start = Date.now();
  const line = (text: string) => console.log(`  ${c.dim(`+${((Date.now() - start) / 1000).toFixed(2).padStart(5)}s`)}  ${text}`);
  const show = (e: Entry) => {
    if (e.t === 'order') line(`order ${e.intent.id.slice(0, 8)}…  buy 0.1 SOL`);
    else if (e.t === 'note') line(c.dim(e.msg));
    else if (e.t === 'attempt_state') {
      const paint = e.state === 'landed' ? c.green : e.state === 'duplicate' ? c.yellow : (s: string) => s;
      line(`attempt ${e.n} ${paint(e.state.toUpperCase())}${e.slot ? c.dim(` slot ${e.slot}`) : ''}  ${c.dim(e.why)}`);
    } else if (e.t === 'order_state') line(c.bold(`order ${e.state.toUpperCase()}`) + `  ${c.dim(e.why)}`);
  };

  const engine = new Engine({
    payer, fuse, journal: memoryJournal(), onEntry: show,
    pool: new RpcPool([web3Node('rpc-a', a.url), web3Node('rpc-b', b.url)]),
    venue: transferVenue(payer.publicKey, poolAccount),
    escalateAfterMs: 1000, rebroadcastMs: 250,
  });
  const order = engine.submit({ id: newOrderId(), side: 'entry', positionId: 'demo', params: { lamports: SIZE } });

  while (order.state !== 'landed') { await engine.tick(); await sleep(100); }
  await sleep(600);
  line(c.red('rpc-a delivers attempt 1 now, late. Its blockhash is still valid.'));
  await a.release();
  await engine.run();

  const bought = await chain.getBalance(poolAccount, 'confirmed');
  await a.close(); await b.close();
  return bought / SIZE;
}

const validator = await startValidator();
try {
  console.log(c.bold('\n  A buy looks lost, is retried, then lands late.\n'));
  console.log(c.bold('  1. Without the fuse'));
  const without = await scene(validator.url, false);
  console.log(`\n  On chain: bought ${c.red(`${without} times`)} for one order.\n`);
  console.log(c.bold('  2. With the fuse'));
  const withFuse = await scene(validator.url, true);
  console.log(`\n  On chain: bought ${c.green(`${withFuse} time`)}. The late attempt reached a block and was stopped there.\n`);
  if (without !== 2 || withFuse !== 1) { console.error('  The demo did not show what it claims.'); process.exitCode = 1; }
} finally {
  await validator.stop();
}
