# What I read before writing code

Read on 15 December 2026. Every claim below has a source. Where I could not find a primary source, it says so.

A note on sources: solana.com answered every fetch with HTTP 429, so the Solana docs quotes come from the site's
source repository (`solana-foundation/solana-com`, under `apps/docs/content/`). They are the same text the site
serves, but I did not load the live pages.

## The one thing that changed my plan

I started from the numbers most guides still carry: 400 ms slots, a blockhash that lives 60 to 90 seconds, and
`confirmed` as a faster, weaker `finalized`. The current docs say otherwise.

- "On 21 October 2026 (epoch 1064), Alpenglow replaced TowerBFT on mainnet." (`docs/en/defi/finality.mdx`)
- "a given blockhash can only be used by transactions for about 30 seconds" (`cookbook/transactions/confirmation.mdx`)
- "`confirmed` and `finalized` arrive together. `confirmed` remains available so existing code keeps working and is
  planned for removal in a later release; point new code at `finalized`." (`docs/en/defi/finality.mdx`)

A mainnet RPC check on the same day showed about 214 ms per slot and a 150-block gap between the current height
and `lastValidBlockHeight`.

What it means here: proving expiry against `finalized` no longer costs extra seconds on mainnet, so there is no
reason to use anything weaker. And a "wait for expiry, then retry" rule costs up to about 30 seconds, which is
the number the fuse is designed to remove.

## Expiry

- Expiry is counted in blocks, not time or slots. A skipped slot does not "increment the block height, nor expire
  the oldest `recent_blockhash`". (`docs/en/references/terminology.mdx`)
- The rule: a blockhash is usable for 150 blocks (`MAX_PROCESSING_AGE = MAX_RECENT_BLOCKHASHES / 2`, in
  `anza-xyz/solana-sdk`, `clock/src/lib.rs`).
- How to know a transaction is dead: "poll the `getBlockHeight` RPC API with the `finalized` commitment level until
  it returns a block height greater than the previously returned last valid block height."
  (`cookbook/transactions/confirmation.mdx`)
- The height alone is not enough. Triton: "check that `getBlockHeight` ... is above `lastValidBlockHeight` and that
  `getSignatureStatuses` shows the original didn't land."
  (https://docs.triton.one/solana/sending-transactions/best-practices.md)
- Not verified as one sentence in any primary source: "a transaction cannot land once the finalized height is past
  its last valid height." It follows from the two points above, and it is the rule `src/expiry.ts` implements.

Built from this: `src/expiry.ts`. Finalized height past the limit, plus a signature lookup that searches history,
on two nodes, with any single sighting overriding.

## Retrying

- "A successful response from this method does not guarantee the transaction is processed or confirmed by the
  cluster." (`docs/en/rpc/http/sendtransaction.mdx`)
- "In times of network congestion, it's advantageous to set `maxRetries` to 0 and manually rebroadcast via a custom
  algorithm." (`cookbook/transactions/retry.mdx`)
- Sending the same bytes again is safe. Triton: "Resending identical bytes is safe: the network processes the same
  transaction at most once."
- Signing a new transaction is not. "Before re-signing any transaction, it is **very important** to ensure that the
  initial transaction's blockhash has expired. If the initial blockhash is still valid, it is possible for both
  transactions to be accepted by the network." (`cookbook/transactions/retry.mdx`)
- A lagging node is a blockhash hazard: it "can still return a blockhash that is just about to expire". The advice
  is to query several nodes and "use the blockhash from the node that returns the highest slot".
  (`cookbook/transactions/confirmation.mdx`)

Built from this: the engine sends with `maxRetries: 0` and no preflight, rebroadcasts the same bytes itself, and
reads the blockhash from whichever node is furthest along. The re-signing warning is the hazard the fuse removes.

Where sources disagree: the retry guide says keep `skipPreflight` false; the landing guide, Triton and Helius say
simulate first and then skip it. This engine skips it and does not simulate, which is a gap (see README limits).

## Commitment

- `processed`: "The block can still be skipped." (`docs/en/core/transactions/confirmation.mdx`)
- "A transaction can also be processed in a block that the cluster then skips instead of finalizing."
  (`cookbook/transactions/retry.mdx`)

Built from this: an attempt seen at `processed` is `pending`, never `landed`. If it then disappears from every
node, the engine sends it again.

## Signature status

- Without `searchTransactionHistory`, `getSignatureStatuses` "only searches the recent status cache of signatures,
  which retains statuses for all active slots plus `MAX_RECENT_BLOCKHASHES` rooted slots."
  (`docs/en/rpc/http/getsignaturestatuses.mdx`) That is 300 rooted slots, about a minute at 200 ms.
- The docs do not say what `null` means. In practice it is "this node does not know it", which can be not landed,
  aged out of the cache, or a node that is behind.

Built from this: routine polling uses the cache. The expiry proof asks for history, and a `null` from one node is
never treated as proof.

## Durable nonces, and why I did not use them

A durable nonce gives mutual exclusion for free: two transactions on the same nonce value cannot both land. But:

- The signed transaction never expires on its own. The RPC source says such transactions "are otherwise retried
  until the nonce is advanced" (`anza-xyz/agave`, `rpc/src/rpc.rs`). A stop-loss that can land an hour later is
  worse than one that fails.
- "Durable nonces may be deprecated in a future release." (`docs/en/core/transactions/durable-nonces.mdx`)

The fuse keeps natural expiry and still gives at-most-once.

## The fuse rests on these System Program facts

- `create_account` refuses an address that holds lamports: `if to.get_lamports() > 0 { ... return
  Err(SystemError::AccountAlreadyInUse.into()); }`, and `CreateAccountWithSeed` uses the same function.
  (`anza-xyz/agave`, `programs/system/src/system_processor.rs`)
- "**Atomic execution**: All instructions succeed or all revert. Fees are still charged on failure."
  (`docs/en/core/transactions/index.mdx`)
- `TransferWithSeed` moves lamports out of a seed-derived account, provided it carries no data.
  (`anza-xyz/solana-sdk`, `system-interface/src/instruction.rs`)
- The same file names the limit: "The attacker can prefund the address with lamports and thereby prevent the
  successful execution of the `create_account` call." So an order id must be unguessable. `newOrderId()` is 192
  random bits.
- A newer instruction, `CreateAccountAllowPrefund` (SIMD-0312), relaxes the check. It is a separate instruction;
  `CreateAccountWithSeed` keeps the zero-lamport rule in current master. Worth re-checking on each Agave release.

I also confirmed all of it on a local validator before building on it: a second create fails with
`InstructionError: [index, Custom 0]`, the trade after it does not run, and the rent comes back.

## Fees, Jito, staked connections

- Priority fee is `ceil(compute_unit_price * compute_unit_limit / 1,000,000)` lamports, and it is charged on "the
  requested compute unit limit ... *not* the actual number of compute units used."
  (`docs/en/core/fees/fee-structure.mdx`, `compute-budget.mdx`)
- Jito bundles: "up to 5 transactions that execute sequentially and atomically". A tip can be "any instruction ...
  that transfers SOL to one of the 8 tip accounts", and should be "in the same transaction ... if the transaction
  fails, you don't pay the Jito tip". With `bundleOnly=true`, a single transaction gets revert protection.
  (https://docs.jito.wtf/lowlatencytxnsend/)
- A returned `bundle_id` "does not guarantee the bundle will be processed or land on-chain." (same page)
- Staked connections improve delivery, not inclusion. Helius: "it is still possible for the transaction to be
  dropped in the Banking Stage. It is recommended that users employ their own rebroadcasting logic".
  (https://www.helius.dev/docs/sending-transactions/optimizing-transactions.md)

What this means for the fuse: a duplicate attempt that reaches a block pays its base and priority fee, but a Jito
tip inside it reverts with the rest. Sent with revert protection, a duplicate should not land at all. I have not
tested either on a Jito-enabled cluster; the local validator has no block engine.

## Pump.fun and PumpSwap, and why there is no quote code here

- Program ids, from the official docs repo (https://github.com/pump-fun/pump-public-docs): Pump
  `6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P`, PumpSwap `pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA`, "on both
  Mainnet and Devnet".
- The curve "is based on Uniswap V2 and uses synthetic x and y reserves". The exact arithmetic is only in the SDK
  (`@pump-fun/pump-sdk`): tokens out is `input * virtualTokenReserves / (virtualQuoteReserves + input)`, capped by
  `realTokenReserves`, with fees taken by ceiling division.
- Fees are tiered by market cap and read from a separate fee program. The tier values are published as an image.
- The account layout is moving: fields were renamed (`virtual_sol_reserves` to `virtual_quote_reserves`), the
  account grew to 206 bytes, and the README lists several breaking changes.

A quote function that is wrong by one fee tier is worse than none, and I could not verify one against the live
program in the time I gave this. So the trade here is a stand-in, and the README says so.
