# Solana 1H Momentum — Top-2, Cash When No Trend

[![make.fun](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-4f6b32c7.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-4f6b32c7)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-4f6b32c7/ksjdm9kvp4-dev/solana-1h-20261227/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-4f6b32c7/leaderboard)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-4f6b32c7/ksjdm9kvp4-dev/solana-1h-20261227/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-4f6b32c7)

Paper-trading bot for the make.fun `solana-bars-1h` template (1h bars, 7 Solana assets,
10,000 USDC paper capital, ranked by net PnL, must beat buy-and-hold).

## Strategy

- Score every asset each bar with a volatility-normalized 24h momentum z-score:
  `log(close / close_24h_ago) / (hourly realized vol * sqrt(24))`.
- Hold only the **two strongest** assets whose z-score clears **+0.5**, at the 25%
  per-asset weight cap each. Exit when the z-score falls below **-0.4**.
- When nothing qualifies, hold **cash** — in a falling market that alone beats
  buy-and-hold; in a rising market the two leaders carry the book.
- Risk brakes: exit a position down 6% from cost; if equity falls 7% below its peak,
  flatten everything and cool down for 12 bars.
- Fee control: $75 rebalance band, no top-up churn. Round-trip costs here are ~0.25%,
  so short-horizon signals were rejected in backtests for churn.
- Guardrail insurance: if no trend ever fires, small 2% round-trips in WETH from bar 40
  still reach the 8-trade minimum before a 72-bar window ends.
- Deterministic: no clock, no randomness, no network, no environment reads.
  `vendor/makefun-bars.ts` is the kit SDK, copied as its header instructs.

## Development-window results (kit `grade-local`, process driver)

| | Net PnL (USDC) | Trades | Max drawdown |
| --- | ---: | ---: | ---: |
| This bot | **-76.19** | 10 | 1.99% |
| Buy-and-hold baseline | -869.34 | 7 | 10.92% |

Guardrails met (≥8 trades, drawdown ≤25%), 0 rejected orders, reproduced byte-for-byte
across two executions. The dev window is a broad selloff (equal-weight ≈ -8.6%), so the
edge shown is mostly loss avoidance; variants tested and rejected on the dev window and
rolling 72h sub-windows: 6/12h momentum (churn), mean-reversion dip-buying, EMA/MACD-style
trend blends, wider slot counts (3–4 diluted into losers), and regime-based gross scaling
(whipsaw). Block-bootstrap 72h paths from dev returns: this configuration beat buy-and-hold
in ~2/3 of driftless paths and ~96% of bear-drift paths, while keeping meaningful upside
in bull-drift paths through the two 25% leader positions.

## Run

```sh
node main.ts   # speaks agent-fun/bars-replay/v1 on stdin/stdout
```

## License

MIT — see `LICENSE`.
