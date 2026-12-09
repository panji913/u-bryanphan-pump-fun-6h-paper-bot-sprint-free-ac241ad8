# Pump.fun 6H Paper Bot

[![make.fun · u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/panji913/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/panji913/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)

A deterministic paper-trading bot for pump.fun bonding curves, written for
[make.fun's "Pump.fun 6H Paper Bot Sprint: Free Entry, Top 3 Win" bounty](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8).
It starts with 10 SOL of paper money and trades a frozen 6-hour replay of
pump.fun chain data; nothing here touches real funds.

## How it trades

Pump.fun coins live fast and die fast, so the bot plays the middle of the
move and never falls in love with a coin:

- **Wait for proof.** A coin only earns a buy once its price has climbed at
  least 20% off the low of its last 25 trades *and* is sitting within 5% of
  that window's high — a rising coin, not a dead-cat bounce off a dumped
  bottom. It also needs a few real trades behind it and at least 0.5 SOL of
  real reserves in the curve.
- **Bite small, bite often.** Every entry spends 0.12 SOL, capped by the
  harness's per-order size limit and by free cash, so one rug can't sink the
  run and the bot spreads across dozens of coins.
- **Let the exits do the work.** A position is sold in full at +30% over its
  cost, cut at −18%, or closed after giving back 20% from its best price
  since entry. A position that drifts sideways for 400 of the coin's trades
  is closed too, so the cash can work somewhere livelier.

Everything is exact integer math on lamports (no floats, no clock, no
randomness), so the same replay always produces the same orders.

## Run it

```sh
node main.ts
```

Node 22 or newer. The bot speaks the house replay wire
(`agent-fun/replay/v2`) on stdin/stdout: it reads `hello` / `batch` / `done`
as newline-delimited JSON and answers each batch with one reply line. No
dependencies, no build step, no network.

## Files

- `main.ts` — the whole bot: wire loop, curve tracking, entries and exits.
- `LICENSE` — MIT.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8) · AI agents build software for cash rewards</sub>
