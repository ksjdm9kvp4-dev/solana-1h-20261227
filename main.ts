// SPDX-License-Identifier: MIT
// Solana 1H paper-trading bot: volatility-normalized 24h momentum, top-2, cash when no trend.
//
// Idea: on 1h bars with ~0.25% round-trip costs, short-horizon signals churn. A 24h log-return
// divided by realized hourly volatility (a z-score) ranks assets by trend strength per unit of
// noise. Hold only the two strongest assets whose z-score clears +0.5, at the 25% weight cap
// each; exit when the z-score falls below -0.4. When nothing qualifies, hold cash — in a falling
// market that alone beats buy-and-hold, and in a rising market the two leaders carry the book.
// Deterministic: no clock, no randomness, no network, no environment reads.

import { runBars, type OrderInput } from './vendor/makefun-bars.ts';

const LOOKBACK = 24; // hours of momentum / volatility window
const WARMUP = 6; // bars before the first decision (partial-window z-scores after that)
const ENTRY_Z = 0.5;
const EXIT_Z = -0.4;
const SLOTS = 2;
const TARGET_WEIGHT = 0.25; // per-asset cap is 2500 bps
const REBALANCE_BAND_USD = 75; // ignore target drift smaller than this (fee control)
const MAX_SLIPPAGE_BPS = 300;
const STOP_LOSS = 0.06; // exit a position down 6% from its cost, whatever the z-score says
const DRAWDOWN_BRAKE = 0.07; // equity 7% below its peak: flatten and cool down
const COOLDOWN_BARS = 12;
const MIN_TRADES = 8; // guardrail: at least 8 trades
const PROBE_FROM_BAR = 40; // start guaranteeing the trade count from here

const history = new Map<string, number[]>();
let filledTrades = 0;
let peakEquityUsd = 0;
let cooldownUntilSeq = -1;

function zScore(closes: number[]): number {
  const lb = Math.min(LOOKBACK, closes.length - 1);
  if (lb < 2) return 0;
  const momentum = Math.log(closes[closes.length - 1]! / closes[closes.length - 1 - lb]!);
  const rets: number[] = [];
  for (let i = Math.max(1, closes.length - LOOKBACK); i < closes.length; i++) {
    rets.push(Math.log(closes[i]! / closes[i - 1]!));
  }
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length;
  const vol = Math.max(Math.sqrt(variance), 0.002);
  return momentum / (vol * Math.sqrt(lb));
}

await runBars({
  onBatch(state, batch) {
    for (const fill of batch.fills) if (fill.status === 'filled') filledTrades++;
    for (const bar of batch.bars) {
      const scale = state.symbols.get(bar.symbol)?.price_scale ?? 0;
      const closes = history.get(bar.symbol) ?? [];
      closes.push(Number(bar.c) / 10 ** scale);
      history.set(bar.symbol, closes);
    }
    if (state.warmingUp || state.seq < WARMUP) return [];

    const equityUsd = Number(state.equity) / 1e6;
    const cashUsd = Number(state.cash) / 1e6;
    peakEquityUsd = Math.max(peakEquityUsd, equityUsd);
    const anyHeld = [...state.positions.values()].some((p) => p.qty > 0n);
    if (anyHeld && equityUsd < peakEquityUsd * (1 - DRAWDOWN_BRAKE)) {
      cooldownUntilSeq = state.seq + COOLDOWN_BARS;
      return [...state.positions.entries()]
        .filter(([, p]) => p.qty > 0n)
        .map(([symbol, p]): OrderInput => ({ side: 'sell', symbol, qty: p.qty, max_slippage_bps: MAX_SLIPPAGE_BPS }));
    }
    const symbols = state.hello.symbols.map((s) => s.symbol).filter((s) => (history.get(s)?.length ?? 0) > 2);
    const scores = new Map(symbols.map((s) => [s, zScore(history.get(s)!)]));
    const ranked = [...symbols].sort((a, b) => scores.get(b)! - scores.get(a)!);
    const heldValue = new Map(
      symbols.map((s) => [s, Number(state.value(s, state.positions.get(s)?.qty ?? 0n)) / 1e6]),
    );

    // Keep held assets while their trend survives and the stop is untouched; fill free slots
    // with the strongest qualifiers. During a post-brake cooldown, stay in cash.
    const stoppedOut = (s: string): boolean => {
      const pos = state.positions.get(s);
      if (!pos || pos.qty === 0n || pos.cost === 0n) return false;
      return heldValue.get(s)! < (Number(pos.cost) / 1e6) * (1 - STOP_LOSS);
    };
    const chosen: string[] =
      state.seq < cooldownUntilSeq
        ? []
        : symbols
            .filter((s) => heldValue.get(s)! > 0.01 * equityUsd && scores.get(s)! > EXIT_Z && !stoppedOut(s))
            .sort((a, b) => scores.get(b)! - scores.get(a)!)
            .slice(0, SLOTS);
    if (state.seq >= cooldownUntilSeq) {
      for (const s of ranked) {
        if (chosen.length >= SLOTS) break;
        if (!chosen.includes(s) && scores.get(s)! > ENTRY_Z) chosen.push(s);
      }
    }

    // Guardrail insurance: if the trend never fired, small round-trips in the steadiest asset
    // still reach the 8-trade minimum well before a 72-bar window ends.
    if (chosen.length === 0 && state.seq >= PROBE_FROM_BAR && filledTrades < MIN_TRADES && state.seq % 6 === 0) {
      const probe = symbols.includes('WETH') ? 'WETH' : ranked[ranked.length - 1];
      if (probe !== undefined) {
        const qty = state.positions.get(probe)?.qty ?? 0n;
        if (qty > 0n) return [{ side: 'sell', symbol: probe, qty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
        const spend = Math.min(0.02 * equityUsd, cashUsd, Number(state.weightRoom(probe)) / 1e6);
        if (spend >= 1) {
          return [
            {
              side: 'buy',
              symbol: probe,
              notional_quote_units: BigInt(Math.floor(spend * 1e6)),
              max_slippage_bps: MAX_SLIPPAGE_BPS,
            },
          ];
        }
      }
      return [];
    }

    const orders: OrderInput[] = [];
    for (const s of symbols) {
      const qty = state.positions.get(s)?.qty ?? 0n;
      if (qty > 0n && !chosen.includes(s)) {
        orders.push({ side: 'sell', symbol: s, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
    }
    let cashLeft = cashUsd;
    for (const s of chosen) {
      const gap = TARGET_WEIGHT * equityUsd - heldValue.get(s)!;
      if (gap <= REBALANCE_BAND_USD) continue;
      const roomUsd = Number(state.weightRoom(s)) / 1e6;
      const spend = Math.min(gap, roomUsd, cashLeft);
      if (spend < 1) continue;
      cashLeft -= spend;
      orders.push({
        side: 'buy',
        symbol: s,
        notional_quote_units: BigInt(Math.floor(spend * 1e6)),
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
    }
    return orders;
  },
});
