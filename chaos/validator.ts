/**
 * Starts a throwaway local validator for tests and the demo.
 *
 * Slots are shortened (8 ticks instead of 64) so a blockhash expires in seconds, not half a minute. Nothing else
 * about the chain is changed: it is the real Agave runtime, with real fees, expiry and finality.
 */
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Connection } from '@solana/web3.js';

export interface LocalValidator { url: string; stop(): Promise<void> }

const portFree = (port: number) => new Promise<boolean>((resolve) => {
  const s = createServer().once('error', () => resolve(false)).once('listening', () => s.close(() => resolve(true))).listen(port, '127.0.0.1');
});

export async function startValidator(rpcPort = Number(process.env.EO_RPC_PORT ?? 18899)): Promise<LocalValidator> {
  if (spawnSync('solana-test-validator', ['--version']).status !== 0) {
    throw new Error('solana-test-validator was not found. Install the Solana CLI (https://solana.com/docs/intro/installation), then run this again.');
  }
  // rpcPort + 1 is the validator's websocket port.
  for (const p of [rpcPort, rpcPort + 1]) {
    if (!(await portFree(p))) throw new Error(`Port ${p} is in use. Set EO_RPC_PORT to a free port (the next one up is used too).`);
  }
  const ledger = mkdtempSync(join(tmpdir(), 'exactly-once-'));
  const child = spawn('solana-test-validator', [
    '--reset', '--quiet', '--ledger', ledger, '--bind-address', '127.0.0.1',
    '--rpc-port', String(rpcPort), '--faucet-port', String(rpcPort + 1001),
    '--gossip-port', String(rpcPort + 102), '--dynamic-port-range', `${rpcPort + 103}-${rpcPort + 131}`,
    '--ticks-per-slot', '8',
  ], { stdio: 'ignore' });
  let exited = false;
  child.once('exit', () => { exited = true; });
  const url = `http://127.0.0.1:${rpcPort}`;
  const conn = new Connection(url, 'confirmed');
  const deadline = Date.now() + 60_000;
  for (;;) {
    if (exited) throw new Error('The local validator exited while starting.');
    try { if ((await conn.getSlot('finalized')) > 0) break; } catch { /* not up yet */ }
    if (Date.now() > deadline) { child.kill('SIGKILL'); throw new Error('The local validator did not start within 60 seconds.'); }
    await new Promise((r) => setTimeout(r, 250));
  }
  return {
    url,
    async stop() {
      if (!exited) { child.kill('SIGTERM'); await new Promise((r) => { child.once('exit', r); setTimeout(r, 5000); }); }
      rmSync(ledger, { recursive: true, force: true });
    },
  };
}
