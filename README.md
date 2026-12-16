# exactly-once

A Solana order engine where a retried order cannot execute twice, because the chain refuses the second one.
It proves that on a real local validator, through two RPC providers that drop, delay, lie and die on purpose.
40 tests, one command, and a control run that shows the double buy happening without the guard.

```
npm install
npm test        # 40 tests, about a minute. Starts and stops its own local validator.
npm run demo    # the failure, then the fix, in about 13 seconds
```

You need Node 20 or newer and the Solana CLI (`solana-test-validator`). No keys, no funds, no network: every
wallet is generated in memory and funded by the local faucet.

**Contents:** [The failure](#the-failure-and-the-fix) · [Why I built it](#why-i-built-it) ·
[How it works](#how-it-works) · [Decisions and their costs](#decisions-and-their-costs) ·
[The tests](#the-tests) · [Layout](#layout) · [Limits](#limits)

## The failure, and the fix

A buy goes out and nothing comes back. The bot retries with a higher fee, and the retry lands. Then the first
attempt arrives late, and its blockhash is still valid. This is the output of `npm run demo`, shortened:

```
1. Without the fuse
+ 0.02s  attempt 1 SENT       accepted by rpc-a, rpc-b
+ 1.07s  signed attempt 2     attempt 1 not seen in a block after 1050 ms: escalating with a higher fee
+ 1.18s  attempt 2 LANDED     slot 55
+ 1.88s  rpc-a delivers attempt 1 now, late. Its blockhash is still valid.
+ 2.01s  attempt 1 LANDED     slot 66

On chain: bought 2 times for one order.

2. With the fuse
+ 0.01s  attempt 1 SENT       accepted by rpc-a, rpc-b
+ 1.05s  signed attempt 2     attempt 1 not seen in a block after 1039 ms: escalating with a higher fee
+ 1.16s  attempt 2 LANDED     slot 84
+ 1.86s  rpc-a delivers attempt 1 now, late. Its blockhash is still valid.
+ 1.99s  attempt 1 DUPLICATE  slot 95  stopped by the fuse: this order had already executed

On chain: bought 1 time. The late attempt reached a block and was stopped there.
```

Same validator, same faults, one change. The second run is not safer because it waited. It is safer because the
late transaction cannot do anything once it lands.

## Why I built it

On 9 December 2026 almost every cash-out on [Kova](https://mykova.app/stats), my dollar wallet on Monad mainnet,
failed. Kova had moved $10,140 in 396 transactions, including 105 bank cash-outs. The swap step called the
KyberSwap API, and that API had started refusing requests from Railway's shared IP.

I removed the dependency. Cash-outs now swap directly in Uniswap v4's AUSD/USDC pool through my own contract,
with the quote read on chain. I fork-tested it against mainnet from $1 to $2,000 (about 0.014% slippage), and
that testing caught a second bug: a full-balance cash-out failed when the quote came back slightly over the
balance.

What I took from it: never let one off-chain dependency decide whether a user's money moves. This repo is that
lesson applied to the hardest part of a Solana trading bot, the moment between "sent" and "landed", where the
only witnesses are RPC nodes and any one of them can be wrong.

## How it works

### The fuse

Every attempt of an order is one transaction with the same shape:

| # | Instruction | Purpose |
|---|---|---|
| 0 | `ComputeBudget.setComputeUnitLimit` | A tight limit, so the priority fee is known before signing |
| 1 | `ComputeBudget.setComputeUnitPrice` | This attempt's step on the fee ladder |
| 2 | `System.createAccountWithSeed(base = payer, seed = orderId, space = 0)` | **The fuse** |
| 3 | The trade | Runs only if instruction 2 succeeded |

The fuse address depends only on the wallet and the order id, so every attempt of an order tries to create the
same account. The System Program will not create an account that already holds lamports, and a transaction is
atomic. The first attempt to reach a block creates the account and trades. Any later attempt fails at
instruction 2 with `AccountAlreadyInUse`, and its trade never runs.

```mermaid
sequenceDiagram
    participant E as Engine
    participant A as rpc-a
    participant B as rpc-b
    participant C as Chain
    E->>A: attempt 1 (blockhash X, fee step 1)
    E->>B: attempt 1
    Note over A,B: both accept it, neither forwards it
    E->>A: attempt 2 (blockhash Y, fee step 2)
    E->>B: attempt 2
    B->>C: attempt 2
    C-->>E: landed. Fuse account created, trade executed.
    A->>C: attempt 1, late, blockhash X still valid
    C-->>E: failed at instruction 2 (AccountAlreadyInUse). No trade.
```

It is the whole mechanism, and it needs no program of its own
([`src/fuse.ts`](src/fuse.ts)):

```ts
export function fuseInstruction(payer: PublicKey, fuse: PublicKey, orderId: string, rentLamports: number) {
  return SystemProgram.createAccountWithSeed({
    fromPubkey: payer, basePubkey: payer, seed: orderId, newAccountPubkey: fuse,
    lamports: rentLamports, space: 0, programId: SystemProgram.programId,
  });
}
```

That changes what a retry is. The usual rule is "do not re-sign until the first blockhash has expired", which on
mainnet is about 30 seconds of waiting ([sources](RESEARCH.md)). With the fuse, the engine re-signs with a fresh
blockhash and a higher fee after two seconds by default (one second in the demo), keeps the earlier attempt in
flight, and at most one of them can execute.

### The rest of the engine

- **Expiry by proof.** An attempt is expired only when two RPC nodes each show a finalized block height past its
  `lastValidBlockHeight` and neither knows the signature when searching history. One node that has seen it
  overrides any number that have not. ([`src/expiry.ts`](src/expiry.ts))
- **A fee budget that cannot strand an exit.** A buy is admitted only if the day's budget still holds a full exit
  fee ladder for every open position. Buys cannot spend that reserve, so a stop-loss never goes out without its
  fee. ([`src/budget.ts`](src/budget.ts))
- **A journal written first.** The signed bytes are in the journal before any node has them. After a crash, the
  next process finds them, asks the chain what happened, and carries on with the same transaction.
  ([`src/journal.ts`](src/journal.ts))
- **RPC that expects failure.** Every send goes to every node, with `maxRetries: 0` and the engine's own
  rebroadcast. A node that fails three times running is skipped for a cooldown. Every call has a deadline.
  ([`src/rpc.ts`](src/rpc.ts))

## Decisions and their costs

| Decision | What it buys | What it costs |
|---|---|---|
| Idempotency on chain, not in the engine's memory | Holds across crashes, restarts and a second engine with the same order | A stopped duplicate still pays its base and priority fee |
| A System Program account as the key, no custom program | Nothing to deploy, audit or upgrade | 890,880 lamports of rent parked per order until reclaimed |
| Random 192-bit order ids | Nobody can fund a fuse address ahead of the order and block it | An id cannot be rebuilt from the order, so it has to be stored (the journal does) |
| Expiry needs two nodes at `finalized` | One lagging or lying node cannot cause a re-sign | A second provider is required, and one that is down delays the verdict |
| `skipPreflight` and `maxRetries: 0` | The engine alone decides what is sent, and when | The engine has to rebroadcast itself, and nothing simulates first |
| Exit fees reserved when a position opens | A stop-loss always has its full fee ladder | Some buys are refused while budget is still unspent |
| Journal appended before every send | A restart resumes the same signature, never a new one | A synchronous disk write on the send path |

## The tests

Each test in `test/chaos` runs against a real validator. The engine only talks to two proxies
([`chaos/proxy.ts`](chaos/proxy.ts)) that inject one fault each; the test then checks the chain directly.

| Fault | What the test proves |
|---|---|
| One provider accepts the transaction and never forwards it | The other lands it. One signature. |
| Every provider drops it | The same signed bytes are sent again until they land. Not re-signed. |
| A provider dies with the order in flight | The order lands through the other, and the dead one is skipped. |
| The first attempt is delivered late, after the retry landed | It reaches a block and fails at the fuse. One buy. |
| The same, with the fuse off | Two buys. This is the control. |
| Two engines hold the same order | One executes, the other reports the order already ran. |
| One provider claims the blockhash expired long ago | Nothing is marked expired until the real chain has passed it. |
| One provider cannot see a transaction that landed | The order is reported landed, never expired. |
| The process dies after signing | The next process lands the same signature from the journal. |
| The fuse rent is reclaimed too early | Refused until nothing signed for the order can still be valid. |
| The fee budget is nearly spent | A second buy is refused unsigned. The stop-loss keeps its fee. |

`test/unit` covers what one validator cannot produce on demand: a block that is seen and then skipped, a
budget run through 20,000 random operations, the expiry rule's truth table, and the RPC pool's circuit breaker.

```
npm run test:unit    # 28 tests, no validator needed
npm run test:chaos   # 12 tests on the validator
npm run typecheck
```

The chaos tests use port 18899 for the validator. Set `EO_RPC_PORT` to move it.

## Layout

```
src/fuse.ts      the on-chain idempotency key          src/engine.ts   orders, attempts, escalation
src/expiry.ts    when a transaction is provably dead   src/rpc.ts      nodes, pool, circuit breaker
src/budget.ts    the fee budget with an exit reserve   src/journal.ts  the write-ahead decision log
chaos/proxy.ts   the RPC proxy that fails on purpose   demo/run.ts     npm run demo
```

- [`TEARDOWN.md`](TEARDOWN.md): what I'd ship first on Trenchpilot's order path, tied to their changelog.
- [`RESEARCH.md`](RESEARCH.md): what I read first, with sources, and what it changed.
- [`DEMO.md`](DEMO.md): the 60-second demo script.

## Limits

- **Not a Pump.fun integration.** The trade is a stand-in: a SOL transfer to a pool account. Everything around it
  (fees, the fuse, sending, confirmation) is real. `RESEARCH.md` says why I left the quote math out.
- **Not run on devnet or mainnet.** Only on a local validator (Agave 3.1.11), with slots shortened so a blockhash
  expires in seconds. That validator still uses the older consensus; mainnet now runs Alpenglow. The engine's
  rules do not depend on which, but I have not shown that on a live cluster.
- **Two proxies, one validator.** The "providers" disagree because the proxy makes them, not because they are
  separate machines.
- **Priority fees only.** No Jito bundles or tips: a local validator has no block engine.
- **No simulation before sending.** A real engine should simulate once, then send without preflight.
- **The fee budget lives in memory.** The journal is recovered after a crash; the budget is not.
- **No audit.** Nobody else has reviewed it. It has 40 tests and no production history.

## Licence

[MIT](LICENSE)
