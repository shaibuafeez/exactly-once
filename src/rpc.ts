/**
 * RPC access that assumes any single node can be down, slow, behind or wrong.
 *
 * `RpcNode` is the small surface the engine needs. `RpcPool` sends to every usable node, reads from all of them
 * when a decision needs agreement, and stops calling a node that keeps failing until a cooldown has passed.
 */
import { Connection, PublicKey } from '@solana/web3.js';
import type { Commitment } from './types.js';

export interface SigStatus { slot: number; confirmationStatus: Commitment; err: unknown | null }

export interface RpcNode {
  readonly name: string;
  latestBlockhash(c: Commitment): Promise<{ blockhash: string; lastValidBlockHeight: number; slot: number }>;
  /** Block height and the slot it was read at, from one response. */
  height(c: Commitment): Promise<{ blockHeight: number; slot: number }>;
  /** Hand the node signed bytes. No preflight and no node-side retries: the engine owns rebroadcast. */
  send(raw: Uint8Array): Promise<string>;
  statuses(signatures: string[], searchHistory: boolean): Promise<{ slot: number; statuses: (SigStatus | null)[] }>;
  lamports(address: PublicKey, c: Commitment): Promise<number>;
  rentExemptMinimum(space: number): Promise<number>;
}

/** A node over JSON-RPC. Every call has a deadline: a node that hangs must not stall the order loop. */
export function web3Node(name: string, url: string, timeoutMs = 4000): RpcNode {
  const conn = new Connection(url, {
    commitment: 'confirmed',
    disableRetryOnRateLimit: true,
    fetch: (input, init) => fetch(input as string, { ...(init as RequestInit), signal: AbortSignal.timeout(timeoutMs) }),
  });
  return {
    name,
    async latestBlockhash(c) {
      const r = await conn.getLatestBlockhashAndContext(c);
      return { blockhash: r.value.blockhash, lastValidBlockHeight: r.value.lastValidBlockHeight, slot: r.context.slot };
    },
    async height(c) {
      const e = await conn.getEpochInfo(c);
      if (typeof e.blockHeight !== 'number') throw new Error('node did not report a block height');
      return { blockHeight: e.blockHeight, slot: e.absoluteSlot };
    },
    send: (raw) => conn.sendRawTransaction(raw, { skipPreflight: true, maxRetries: 0 }),
    async statuses(signatures, searchHistory) {
      const r = await conn.getSignatureStatuses(signatures, { searchTransactionHistory: searchHistory });
      return {
        slot: r.context.slot,
        statuses: r.value.map((s) => (s ? { slot: s.slot, confirmationStatus: (s.confirmationStatus ?? 'processed') as Commitment, err: s.err ?? null } : null)),
      };
    },
    lamports: (address, c) => conn.getBalance(address, c),
    rentExemptMinimum: (space) => conn.getMinimumBalanceForRentExemption(space),
  };
}

export type Settled<T> = { node: string; ok: true; value: T } | { node: string; ok: false; error: string };

export interface PoolOptions {
  /** Consecutive failures before a node is skipped. */
  failureThreshold?: number;
  /** How long a skipped node sits out before it is tried again. */
  cooldownMs?: number;
  now?: () => number;
  onChange?: (node: string, state: 'open' | 'closed', why: string) => void;
}

interface Health { failures: number; openUntil: number; calls: number; errors: number }

export class RpcPool {
  private readonly health = new Map<string, Health>();
  private readonly threshold: number;
  private readonly cooldownMs: number;
  private readonly now: () => number;

  constructor(readonly nodes: RpcNode[], private readonly o: PoolOptions = {}) {
    if (!nodes.length) throw new Error('A pool needs at least one node.');
    if (new Set(nodes.map((n) => n.name)).size !== nodes.length) throw new Error('Node names must be unique.');
    this.threshold = o.failureThreshold ?? 3;
    this.cooldownMs = o.cooldownMs ?? 5000;
    this.now = o.now ?? Date.now;
    for (const n of nodes) this.health.set(n.name, { failures: 0, openUntil: 0, calls: 0, errors: 0 });
  }

  status() {
    return this.nodes.map((n) => {
      const h = this.health.get(n.name)!;
      return { node: n.name, state: h.openUntil > this.now() ? ('open' as const) : ('closed' as const), calls: h.calls, errors: h.errors };
    });
  }

  /** Nodes not sitting out. If every node is sitting out, all of them: trying a bad node beats trying none. */
  private usable(): RpcNode[] {
    const now = this.now();
    const up = this.nodes.filter((n) => this.health.get(n.name)!.openUntil <= now);
    return up.length ? up : this.nodes;
  }

  private async call<T>(node: RpcNode, fn: (n: RpcNode) => Promise<T>): Promise<Settled<T>> {
    const h = this.health.get(node.name)!;
    h.calls++;
    try {
      const value = await fn(node);
      if (h.failures >= this.threshold) this.o.onChange?.(node.name, 'closed', 'answered again');
      h.failures = 0; h.openUntil = 0;
      return { node: node.name, ok: true, value };
    } catch (e) {
      h.errors++; h.failures++;
      const error = e instanceof Error ? e.message : String(e);
      if (h.failures === this.threshold || (h.failures > this.threshold && h.openUntil <= this.now())) {
        h.openUntil = this.now() + this.cooldownMs;
        this.o.onChange?.(node.name, 'open', `${h.failures} failures in a row: ${error.slice(0, 80)}`);
      }
      return { node: node.name, ok: false, error };
    }
  }

  /** Ask every usable node at once. Never throws: each node's answer or error comes back. */
  each<T>(fn: (n: RpcNode) => Promise<T>): Promise<Settled<T>[]> {
    return Promise.all(this.usable().map((n) => this.call(n, fn)));
  }

  /** The first usable node that answers, in order. Throws only when none does. */
  async first<T>(fn: (n: RpcNode) => Promise<T>): Promise<T> {
    const errors: string[] = [];
    for (const n of this.usable()) {
      const r = await this.call(n, fn);
      if (r.ok) return r.value;
      errors.push(`${n.name}: ${r.error.slice(0, 80)}`);
    }
    throw new Error(`No RPC answered (${errors.join('; ')})`);
  }
}
