# mf-pump-fun-paper-sprint-dec15

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/AuruumAshcroft/mf-pump-fun-paper-sprint-dec15/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/AuruumAshcroft/mf-pump-fun-paper-sprint-dec15/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)

A paper-trading bot for the make.fun **Pump.fun 6H Paper Sprint (Dec 15)**
bounty, authored for the Dec 15 edition. It trades simulated SOL only — the
house replay scorer fills every order against recorded pump.fun
bonding-curve data. No real money, no wallet, no network.

## Strategy

Chasing a young curve that just ran up means being exit liquidity for bundled
wallets, so this bot only buys where a crowd, not one wallet, is doing the work:

- **Absorption dip (primary):** a mature curve (≥500 slots old, ≥15 SOL real
  reserve) down 28–55% from its recent high, where net flow over the last 25
  slots has already turned positive (≥1 SOL) with at least 8 distinct buyers,
  no dominant buyer, and the creator not selling into it.
- **Clean launch (small):** creator's own buy is modest (0.1–1 SOL), at most 2
  other buyers in the create slot (not a bundle), no create-slot sells, and the
  curve already holds ≥2 SOL a few slots in. Tiny toe-dip only.

Sizing is asymmetric and fee-aware: small first buys (a touch larger when
absorption flow is strong), and only small adds after price has doubled from
the last buy with flow still positive. Exits: 18% hard stop, trailing stop
(armed at +25%, 35% give-back), partial take-profit at 1.8× cost, flow-fade
exit, time stop, and a portfolio drawdown halt. Tiny guardrail probes on
liquid inflow-positive curves keep the round-trip coin count on schedule.

Deterministic: decisions depend only on harness state. No clock, no
randomness, no environment reads.

## Run

`node main.ts` (Node 22+, no dependencies). The grader drives it over the
vendored SDK shim in `vendor/makefun-bot.ts`.
