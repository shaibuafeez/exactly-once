/**
 * The journal: an append-only decision log, and the engine's only memory.
 *
 * A signed transaction is written here before it is sent. If the process dies at any point after that, the next
 * process finds the exact bytes and the signature, asks the chain what happened to them, and carries on with the
 * same attempt instead of signing a blind new one.
 */
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import type { Attempt, Entry, Order } from './types.js';

export interface Journal {
  append(e: Entry): void;
  read(): Entry[];
}

export function memoryJournal(seed: Entry[] = []): Journal {
  const entries = [...seed];
  return { append: (e) => { entries.push(e); }, read: () => [...entries] };
}

/** One JSON object per line. The write is synchronous: when `append` returns, the line is in the file. */
export function fileJournal(path: string): Journal {
  return {
    append: (e) => appendFileSync(path, JSON.stringify(e) + '\n'),
    read: () => (existsSync(path) ? readFileSync(path, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as Entry) : []),
  };
}

/** Rebuild every order from the log. */
export function replay(entries: Entry[]): Map<string, Order> {
  const orders = new Map<string, Order>();
  for (const e of entries) {
    if (e.t === 'order') {
      orders.set(e.intent.id, { intent: e.intent, state: 'open', settled: false, halted: false, attempts: [], createdAtMs: e.ms });
    } else if (e.t === 'attempt') {
      const o = orders.get(e.order);
      if (o && !o.attempts.some((a) => a.n === e.attempt.n)) o.attempts.push({ ...e.attempt, state: 'signed', lastBroadcastMs: 0 } as Attempt);
    } else if (e.t === 'attempt_state') {
      const a = orders.get(e.order)?.attempts.find((x) => x.n === e.n);
      if (a) { a.state = e.state; if (e.state === 'landed') a.landedSlot = e.slot; if (e.state === 'failed' || e.state === 'duplicate') a.error = e.why; }
      const o = orders.get(e.order);
      if (o && e.state === 'failed') o.halted = true;
    } else if (e.t === 'order_state') {
      const o = orders.get(e.order);
      if (o) { o.state = e.state; o.reason = e.why; }
    }
  }
  for (const o of orders.values()) o.settled = o.state !== 'open' && o.attempts.every((a) => !['signed', 'sent', 'pending'].includes(a.state));
  return orders;
}
