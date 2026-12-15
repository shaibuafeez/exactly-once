# What I'd ship first on Trenchpilot's order path

Three changes, each tied to something Trenchpilot has published. I have only read the public site, changelog,
terms and privacy page (15 December 2026). I have not seen the code, so nothing here says how the executor works
today, and each item notes what I could not know. Every "how to verify" is a test that already runs in this repo.

## 1. Let a retry go out straight away and still be unable to execute twice

**Tied to.** Two changelog entries, three days apart:

- 25 Oct 2026: "When a stop-loss sale expires before it lands, your bot sends the next attempt straight away as a
  new order."
- 28 Oct 2026: "When a buy or a sale runs out of time before it lands, your bot waits until the chain shows what
  happened before it tries again. That way a coin is not bought twice".

Speed for exits, safety for everything else. Both are right, and today they pull in opposite directions, because
on Solana a re-signed transaction is safe only once the first one's blockhash has expired. That is still 150
blocks, but since Alpenglow went live on mainnet (21 October 2026) slots are about 200 ms, so the docs now put it
at "about 30 seconds" (sources in `RESEARCH.md`).

**What to change.** Give every order an idempotency key that the chain enforces. Each attempt of an order starts
with one System Program instruction that creates a small account derived from the wallet and the order id. The
second attempt to reach a block fails at that instruction and its swap never runs. No program to deploy.

**Why it matters to users.** A buy that looks lost can be re-sent with a higher tip after one second instead of
after expiry, and a late landing cannot become a double buy. The same guard covers the case a wait cannot: two
engine processes holding the same order during a deploy.

**How to verify.** `a late landing > cannot buy twice`: attempt 1 is held, attempt 2 lands, attempt 1 is released
with its blockhash still valid. It reaches a block and fails with `InstructionError: [2, Custom 0]`; the pool
received one buy. The control test runs the same faults with the guard off and buys twice.

**What I could not know, and the costs.** How Trenchpilot stops a double today. A sale of a whole balance already
protects itself; buys and partial sales do not. A stopped duplicate still pays its base and priority fee (a Jito
tip inside it reverts). Each order parks 0.00089 SOL of rent until it is reclaimed. Order ids must be unguessable.

## 2. Set aside each position's exit fees when it is opened

**Tied to.** 29 Oct 2026: "When the budget is used up, a stop-loss still sells without the tip".

Selling anyway is the right call. But the moment a stop-loss fires is often the moment everyone is selling, which
is when an untipped transaction is least likely to land. The terms say it plainly: "A stop that cannot be executed
does not protect you."

**What to change.** Admit a buy only if, after its own fee, the day's budget still holds a full exit tip ladder
for every open position, including the new one. Buys can never spend that reserve. The cap stays a hard cap, and
the budget runs out for entries first, never for exits. Trenchpilot already does this for SOL: "the wallet keeps
just enough SOL to sell them, with room for one retry" (29 Oct). This is the same idea applied to the fee budget.

**Why it matters to users.** The setting keeps its meaning ("the most I spend on fees per day") and stops having a
hidden cost ("and my stop-loss may go out naked"). The Buy limits card can show the split: free, and held for exits.

**How to verify.** `FeeBudget > holds its two promises under 20,000 random operations`: spend never passes the
cap, and an open position can always pay for every rung of its exit. On a validator, `the fee budget` test
shows a second buy refused before signing, then the stop-loss landing with its priority fee intact.

**What I could not know.** How the budget is accounted today, or whether the tip is a priority fee, a Jito tip or
both (the site says "tips and priority fees").

## 3. Call an order expired only when two independent sources prove it

**Tied to.** 28 Oct 2026, "waits until the chain shows what happened", and the pipeline's own states: "An order
can land, remain pending, fail, or expire." The privacy page says the trading engine runs on Railway in the United
States.

"What the chain shows" is really what one RPC node shows. A node can lag, sit behind a load balancer whose
backends disagree, or stop answering one host. That last one is what happened to Kova on 9 December: an API began
refusing requests from Railway's shared IP, and almost every cash-out behind that one dependency failed.

**What to change.** Mark an attempt expired only when two providers each show a finalized block height past its
`lastValidBlockHeight` and neither knows the signature when asked to search history. One sighting from any
provider overrides any number of "unknown" answers. Since Alpenglow, the docs say `confirmed` and `finalized` "arrive together", so the
stricter check costs no time. Broadcast to every provider, skip one that keeps failing, and journal the signed
bytes before sending so a restart resumes the same transaction.

**Why it matters to users.** "Expired" is the state that authorises a retry. If it is wrong once, a user buys
twice or a stop-loss is abandoned while its sale is still in flight.

**How to verify.** `expiry > is declared only when two providers prove it`: one provider claims a height a million
blocks ahead from the first second; nothing is marked expired until the real finalized chain has passed the limit,
checked by an independent watcher. `expiry > is never declared for a transaction that landed`: one provider hides
the signature and claims expiry; the order is reported landed. `a provider dies mid-flight` and `a crash` cover
the rest.

**What I could not know.** Which RPC providers Trenchpilot uses, or how many. None is named publicly.

---

Sources: https://trenchpilot.com/changelog, https://trenchpilot.com/terms, https://trenchpilot.com/privacy, and
the homepage pipeline cards. Solana and Jito sources are in `RESEARCH.md`.
