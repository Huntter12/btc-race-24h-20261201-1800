# Trend-Gated Dip-Grid + Ignition-Rider BTC Bot

[![make.fun · btc-race-24h-20261201-1800](https://make.fun/badge/btc-race-24h-20261201-1800.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)
[![rank](https://make.fun/badge/btc-race-24h-20261201-1800/Huntter12/btc-race-24h-20261201-1800/rank.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)
[![reward](https://make.fun/badge/btc-race-24h-20261201-1800/Huntter12/btc-race-24h-20261201-1800/reward.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)

Entry for [Race a BTC trading bot live for 24 hours](https://make.fun/bounty/btc-race-24h-20261201-1800) — a long-only cbBTC/USDC bot on 1-minute bars with $1,000 of paper money.

## Approach & Strategy

The dev window is a strong uptrend (BTC $58,778 → $60,463, +2.87%; buy-and-hold makes +$25.26, the momentum baseline +$29.67), so the bot is built to **ride the trend and refuse to buy dips into a downtrend**:

- **Ignition rider (the money leg).** When the close jumps ≥45 bps over the close 10 bars ago, no rider is active, and ≥30 bars have passed since the last rider exit, the bot spends its remaining cash up to $1,000 on one rider position. It exits at +500 bps over cost, −40 bps under cost, or after giving back 150 bps from its peak — wide enough to ride a real trend leg for hundreds of bars (on the dev window the first rider buys near the low at $58,311 and rides 844 bars to $61,144, +$47.74 on that leg alone).
- **Trend-gated dip grid.** A first $100 rung is bought only when the close sits ≥8 bps under the 10-bar EMA **while still at or above the 40-bar EMA** — dips are bought in an uptrend, never into a downtrend. Further $100 rungs scale in every 8 bps below the last fill (max 5). Each rung takes profit at +150 bps over its own cost; the whole grid exits in one order on a −100 bps stop, a −100 bps trailing give-back, or after 240 held bars at/above cost.
- **Order discipline.** Every order gets a fresh client id; fills are matched to their rung through intent maps; sub-position exits are single orders for the whole sub-position; no buy or partial sell is ever emitted under the $100 minimum (a sub-$100 exit while the other leg is held becomes a whole-position sell instead); slippage capped at 100 bps.

Parameters were swept on this campaign's own dev window with an exact integer simulator (reproduces the official grader's buy-and-hold grade to the micro-unit) and checked out-of-sample on two earlier 24-hour windows. The numbers sit on a flat plateau — momentum triggers of 40–45 bps all catch the same early burst — not a spike.

## Result / Main Pipeline

| Window | Net PnL | Trades | Max drawdown |
|---|---|---|---|
| Dev window (this campaign) | **+$32.52** | 11 | 1.9% |
| Out-of-sample: btc-race-24h-20261130-0200 dev | +$15.02 | 2 | 1.9% |
| Out-of-sample: btc-race-4h-20261201-1000 dev | +$15.41 | 13 | 3.0% |

Kit baselines on the dev window for comparison: buy-and-hold +$25.26, momentum +$29.67, hold-cash $0.00, ema-cross −$107.37, adx-momentum −$40.00, rsi-bollinger −$14.90.

`main.ts` is the bot (Node 22, stdlib + the vendored `vendor/makefun-bars.ts` shim only). No network, no wall clock, no randomness, no files: two runs on the same bars emit the same orders.

## How to Run & Test

Grade locally with the campaign kit (replace `<kit>` with the kit path):

```sh
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process
```

Expected: net PnL +$32.52, max drawdown 0.019, 11 trades, 0 rejected, L1 regrade byte-identical.

To replay the parameter sweep, see the simulator and sweep scripts in the builder work directory (`btc-race-24h-20261201-1800-work/`): `sim.py` is the exact integer fill model, `qbot3.py` the parameterised strategy, `final_sweep.py` / `final2.py` the cross-window checks.
