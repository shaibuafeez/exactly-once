# The 60-second demo

One command, one failure, shown twice: `npm run demo`. It takes about 13 seconds to run, so the recording is
mostly the terminal with a voice over it.

## Recording

- Terminal at about 110 columns, large font, dark theme. Run `clear && npm run demo`.
- Record with QuickTime or `asciinema rec demo.cast`, then `agg demo.cast demo.gif` for a GIF.
- The output has colour: red for the double buy, yellow for the stopped duplicate, green for a landing.

## Script

| Time | On screen | Say |
|---|---|---|
| 0 to 8 s | The title line: "A buy looks lost, is retried, then lands late." | "This is the failure every trading bot has to survive. A buy goes out, nothing comes back, so you retry. Then the first one lands anyway." |
| 8 to 22 s | Scene 1 runs. Attempt 1 SENT, attempt 2 signed and LANDED, then the red line "rpc-a delivers attempt 1 now, late", then attempt 1 LANDED. "bought 2 times". | "Real local validator, two RPC providers that both accept the buy and sit on it. After one second the engine escalates with a higher fee, and that lands. Then the first attempt arrives late. Its blockhash is still valid, so it lands too. One order, two buys." |
| 22 to 40 s | Scene 2 runs. Same lines, but attempt 1 ends as DUPLICATE in yellow. "bought 1 time". | "Same faults, one change. Every attempt of an order starts by creating the same tiny account on chain. The late attempt reaches a block, fails at that instruction, and its swap never runs. The chain stopped it, not a timer." |
| 40 to 52 s | Scroll to the test list from `npm test`: 40 passed. | "Forty tests. A provider dying mid-flight, a provider lying about block height, a crash after signing, a second engine with the same order. Each one checks the real chain." |
| 52 to 60 s | `TEARDOWN.md` open at the three headings. | "And one page on what I'd ship first on Trenchpilot's order path, each point tied to their own changelog." |

## If it has to be a silent GIF

Cut to scenes 1 and 2 only, and add two captions:

1. "Retry a lost buy, then the first one lands late: bought twice."
2. "Same faults, with an on-chain order key: the late one is stopped. Bought once."
