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

## What it does

**The fuse.** Every attempt of an order begins by creating the same small account, derived from the wallet and
the order id. The System Program will not create an account that already holds lamports, and a transaction is
atomic, so the second attempt to reach a block fails before its trade runs. It needs no program of its own.

That changes what a retry is. The usual rule is "do not re-sign until the first blockhash has expired", which on
mainnet is about 30 seconds of waiting. With the fuse, the engine escalates after one second with a fresh
blockhash and a higher fee, keeps the earlier attempt in flight, and at most one of them can execute.

**Expiry by proof.** An attempt is expired only when two RPC nodes each show a finalized block height past its
`lastValidBlockHeight` and neither knows the signature when searching history. One node that has seen it
overrides any number that have not.

**A fee budget that cannot strand an exit.** A buy is admitted only if the day's budget still holds a full exit
fee ladder for every open position. Buys cannot spend that reserve, so a stop-loss never goes out without its fee.

**A journal written first.** The signed bytes are in the journal before any node has them. After a crash, the next
process finds them, asks the chain what happened, and carries on with the same transaction.

**RPC that expects failure.** Every send goes to every node, with `maxRetries: 0` and the engine's own
rebroadcast. A node that fails three times running is skipped for a cooldown. Every call has a deadline.

## The tests

Each test in `test/chaos` runs against a real validator. The engine only talks to two proxies (`chaos/proxy.ts`)
that inject one fault each; the test then checks the chain directly.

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

## What this is not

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
- **The fuse has costs.** A stopped duplicate still pays its base and priority fee. Each order parks 890,880
  lamports until reclaimed. An order id must be unguessable, or someone can fund its address and block the order.
- **No audit.** Nobody else has reviewed it. It has 40 tests and no production history.
