/**
 * A JSON-RPC proxy that misbehaves on purpose.
 *
 * It sits between the engine and a real validator and plays the part of one RPC provider. Each fault is something
 * a provider does in production: it goes down, it accepts a transaction and never forwards it, it forwards it late,
 * it lags behind the chain, or it reports a height the chain has not reached.
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import bs58 from 'bs58';

export interface Faults {
  /** Refuse every connection. */
  down: boolean;
  /** Answer "sent" and forward nothing. What a dropped transaction looks like from outside. */
  dropSends: boolean | ((signature: string) => boolean);
  /** Answer "sent", keep the transaction, forward it on `release()`. A transaction that lands late. */
  holdSends: boolean | ((signature: string) => boolean);
  /** Report every signature as unknown. A node that is behind. */
  hideStatuses: boolean;
  /** Added to the reported block height. Positive: a node claiming a height the chain has not reached. */
  heightSkew: number;
}

export interface ChaosProxy {
  url: string;
  faults: Faults;
  /** Signatures this proxy was asked to send, in order, without repeats. */
  seen: string[];
  held(): number;
  /** Forward every held transaction to the validator now. Returns how many. */
  release(): Promise<number>;
  close(): Promise<void>;
}

/** The first signature of a serialized transaction, which is its id. */
export function signatureOf(base64Tx: string): string {
  const bytes = Buffer.from(base64Tx, 'base64');
  // One-byte signature count (fewer than 128 signers), then 64 bytes each.
  return bs58.encode(bytes.subarray(1, 65));
}

const matches = (f: boolean | ((s: string) => boolean), sig: string) => (typeof f === 'function' ? f(sig) : f);

export async function chaosProxy(upstream: string): Promise<ChaosProxy> {
  const faults: Faults = { down: false, dropSends: false, holdSends: false, hideStatuses: false, heightSkew: 0 };
  const seen: string[] = [];
  const heldBodies: string[] = [];
  const forward = async (body: string) => (await fetch(upstream, { method: 'POST', headers: { 'content-type': 'application/json' }, body })).text();

  const server: Server = createServer((req, res) => {
    if (faults.down) { req.socket.destroy(); return; }
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', async () => {
      const reply = (text: string) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(text); };
      try {
        const call = JSON.parse(body) as { id: unknown; method?: string; params?: unknown[] };
        if (call.method === 'sendTransaction') {
          const sig = signatureOf(String(call.params?.[0]));
          if (!seen.includes(sig)) seen.push(sig);
          if (matches(faults.dropSends, sig)) return reply(JSON.stringify({ jsonrpc: '2.0', id: call.id, result: sig }));
          if (matches(faults.holdSends, sig)) { heldBodies.push(body); return reply(JSON.stringify({ jsonrpc: '2.0', id: call.id, result: sig })); }
        }
        const text = await forward(body);
        if (call.method === 'getSignatureStatuses' && faults.hideStatuses) {
          const j = JSON.parse(text);
          if (j.result?.value) j.result.value = j.result.value.map(() => null);
          return reply(JSON.stringify(j));
        }
        if (call.method === 'getEpochInfo' && faults.heightSkew) {
          const j = JSON.parse(text);
          if (j.result) j.result.blockHeight += faults.heightSkew;
          return reply(JSON.stringify(j));
        }
        reply(text);
      } catch (e) {
        res.writeHead(502); res.end(String(e));
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`, faults, seen,
    held: () => heldBodies.length,
    async release() {
      const bodies = heldBodies.splice(0);
      // A transaction is delivered once however often it was resent while held.
      const unique = [...new Map(bodies.map((b) => [signatureOf(String(JSON.parse(b).params[0])), b])).values()];
      await Promise.all(unique.map(forward));
      return unique.length;
    },
    close: () => new Promise((r) => { server.closeAllConnections(); server.close(() => r()); }),
  };
}
