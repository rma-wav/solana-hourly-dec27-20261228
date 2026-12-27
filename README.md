# Solana Hourly Trend-Efficiency Pullback Bot

[![make.fun · u-luna-dev-hourly-sol-usdc-paper-99f57764](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-99f57764.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-99f57764?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-hourly-sol-usdc-paper-99f57764)
[![rank](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-99f57764/rma-wav/solana-hourly-dec27-20261228/rank.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-99f57764/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-hourly-sol-usdc-paper-99f57764)
[![reward](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-99f57764/rma-wav/solana-hourly-dec27-20261228/reward.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-99f57764?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-hourly-sol-usdc-paper-99f57764)

A deterministic TypeScript bot for the `bars-replay/v1` hourly
SOL/USDC paper-trading window (`solana-bars-1h`), scored against a
buy-and-hold baseline. Paper trading only; no real funds are moved
by this code.

## Strategy

Trend-efficiency pullback ladder with volatility targeting. It is
deliberately not a breakout system: it rents an established uptrend
on its pullbacks and sits in cash while the tape does not pay.

- **Regime gate.** Tradeable only when price is above the slow EMA
  (26), the fast EMA (8) is above the slow EMA, the slow EMA is
  rising, and Kaufman's efficiency ratio over 18 bars confirms the
  move is directional rather than chop.
- **Pullback entry.** Inside an open gate, entry still needs price
  to come back toward the fast EMA (a few percent under the recent
  high, within roughly one ATR above the fast EMA) and print an
  uptick. The one exception is a melt-up (very high efficiency plus
  strong 12-bar momentum), entered at reduced size rather than
  watched from cash.
- **Volatility-targeted sizing.** Gross exposure is set by measured
  hourly volatility against a 0.9%-per-hour budget, with an extra
  mechanical cut when ATR% says the tape is hot. A regime score
  (efficiency, momentum, EMA separation) tilts size inside that
  budget, between 30% and 95% gross.
- **Mechanical exits.** Trend break (close and fast EMA both under
  the slow EMA), a -8% hard stop, and an ATR trailing stop from the
  peak close since entry, followed by a 5-bar cooldown.
- **Portfolio brakes.** A continuous drawdown throttle scales gross
  down toward a 35% floor at 14% drawdown, new buys stop after
  scored bar 64, and an end-of-window glide walks gross toward a
  30% residual by the final bar so the forced flatten stays cheap.
- **Banded rebalancing.** Orders fire only when the target weight
  differs from the held weight by at least 7% of equity, so fees
  and pool impact are spent on regime changes, not noise.

Fully deterministic and offline: no clock, no randomness, no
environment or network reads. All state derives from the bars
received, so two runs over the same tape produce byte-identical
action logs.

## Run

Requires Node.js 22 or newer (runs TypeScript directly, no
dependencies). The bot speaks `agent-fun/bars-replay/v1` on
stdin/stdout:

```sh
node main.ts
```

## License

MIT
