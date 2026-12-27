// SOL/USDC hourly paper bot (bars-replay/v1, solana-bars-1h).
// Goal: finish ahead of buy-and-hold over the scored window by being
// long only while the tape pays for it, and in cash while it does not.
// Paper trading only; no real funds are moved by this code.
//
// Strategy: trend-efficiency pullback ladder with volatility targeting.
// This is deliberately NOT a breakout system. It never chases a fresh
// high; it rents an established uptrend on its pullbacks and hands the
// position back when the trend, not the price, breaks.
//
//   1. Regime gate (trend + efficiency). A symbol is tradeable only
//      when price sits above its slow EMA, the fast EMA sits above the
//      slow EMA, the slow EMA itself is rising, and Kaufman's
//      efficiency ratio over 18 bars says the move is directional
//      rather than chop. Any one of those failing closes the gate:
//      in a sideways or falling tape the correct position is cash,
//      which is exactly where buy-and-hold bleeds.
//   2. Pullback entry. Inside an open gate we still do not buy
//      strength. Entry needs price to have come back toward the fast
//      EMA (within roughly one ATR above it, or a few percent under
//      the recent high) and to print an uptick, so we pay the dip
//      price inside the trend instead of the extension price. The one
//      exception is a melt-up (very high efficiency plus strong
//      12-bar momentum), where waiting for a dip that never comes is
//      the bigger error; that sleeve enters at reduced size.
//   3. Volatility-targeted sizing. Gross exposure is set by measured
//      hourly volatility, not by conviction alone: calm tapes may run
//      near full size, hot tapes (ATR% or realised vol spiking) are
//      cut mechanically. A regime score (efficiency, momentum,
//      EMA separation) tilts size inside that volatility budget.
//   4. Mechanical exits. Trend break (close and fast EMA both under
//      the slow EMA) exits fully. A hard stop and an ATR trailing
//      stop from the peak close since entry cap single-trade damage,
//      followed by a cooldown so a whipsaw cannot immediately re-buy
//      itself at the same level.
//   5. Portfolio brakes. A continuous drawdown throttle scales gross
//      exposure down as equity falls from its peak, new buys stop
//      late in the window, and an end-of-window glide walks gross
//      toward a small residual so the forced flatten at the end is
//      cheap and cannot erase the edge in one print.
//
// Rebalancing is banded: orders fire only when the target weight
// differs from the held weight by a material margin, so fees and
// pool impact are spent on regime changes, not on noise.
//
// Deterministic and offline: no clock, no randomness, no environment
// or network reads. All state derives from the bars received, so two
// runs over the same tape produce byte-identical action logs.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const FAST_EMA = 8;
const SLOW_EMA = 26;
const ER_PERIOD = 18; // Kaufman efficiency ratio lookback
const ER_MIN = 0.16; // below this the tape is chop, not trend
const ER_MELTUP = 0.38; // melt-up exception threshold
const MOM_FAST = 12;
const MOM_SLOW = 36;
const ATR_PERIOD = 14;
const VOL_PERIOD = 24; // realised hourly vol lookback
const TARGET_HOURLY_VOL = 0.009; // 0.9% per hour vol budget
const HOT_ATR_PCT = 0.02; // ATR above 2% of price: hot tape, cut size
const MAX_GROSS = 0.95;
const MIN_GROSS = 0.3;
const REBALANCE_BAND = 0.07; // ignore target drift under 7% of equity
const HARD_STOP = -0.08;
const TRAIL_ATR_MULT = 3.2;
const STOP_COOLDOWN_BARS = 5;
const WINDOW_BARS = 72; // scored hourly window the glide is tuned for
const GLIDE_START = 58;
const GLIDE_FLOOR = 0.3; // residual gross fraction by the final bar
const NO_NEW_BUYS_AFTER = 64;
const MAX_SLIPPAGE_BPS = 300;

interface BarPoint {
  close: number;
  high: number;
  low: number;
}

interface SymbolState {
  bars: BarPoint[];
  peakCloseSinceEntry: number;
  cooldownUntilSeq: number;
  wasHeld: boolean;
}

const symbols = new Map<string, SymbolState>();
let peakEquity = 0;

function clamp(x: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, x));
}

function ema(values: number[], period: number): number {
  const n = values.length;
  const p = Math.min(period, n);
  const k = 2 / (p + 1);
  let e = values[n - p] as number;
  for (let i = n - p + 1; i < n; i++) e = (values[i] as number) * k + e * (1 - k);
  return e;
}

function mean(values: number[]): number {
  return values.reduce((a, b) => a + b, 0) / values.length;
}

function stdev(values: number[]): number {
  const m = mean(values);
  return Math.sqrt(mean(values.map((v) => (v - m) * (v - m))));
}

function efficiencyRatio(closes: number[], period: number): number {
  const n = closes.length;
  const p = Math.min(period, n - 1);
  if (p < 2) return 0;
  let path = 0;
  for (let i = n - p; i < n; i++) path += Math.abs((closes[i] as number) - (closes[i - 1] as number));
  if (path <= 0) return 0;
  return Math.abs((closes[n - 1] as number) - (closes[n - 1 - p] as number)) / path;
}

function atrPct(bars: BarPoint[], period: number): number {
  const n = bars.length;
  const p = Math.min(period, n - 1);
  if (p < 1) return 0;
  let sum = 0;
  for (let i = n - p; i < n; i++) {
    const b = bars[i] as BarPoint;
    const prevClose = (bars[i - 1] as BarPoint).close;
    sum += Math.max(b.high - b.low, Math.abs(b.high - prevClose), Math.abs(b.low - prevClose));
  }
  const close = (bars[n - 1] as BarPoint).close;
  return close > 0 ? sum / p / close : 0;
}

function realisedVol(closes: number[], period: number): number {
  const n = closes.length;
  const p = Math.min(period, n - 1);
  if (p < 3) return 0;
  const rets: number[] = [];
  for (let i = n - p; i < n; i++) {
    const prev = closes[i - 1] as number;
    if (prev > 0) rets.push(Math.log((closes[i] as number) / prev));
  }
  return rets.length >= 3 ? stdev(rets) : 0;
}

function momentum(closes: number[], period: number): number {
  const n = closes.length;
  const p = Math.min(period, n - 1);
  if (p < 1) return 0;
  const base = closes[n - 1 - p] as number;
  return base > 0 ? (closes[n - 1] as number) / base - 1 : 0;
}

interface Regime {
  gateOpen: boolean;
  entryOk: boolean;
  meltUp: boolean;
  score: number; // 0..1 regime quality
  volScale: number; // volatility-target multiplier
  atr: number; // ATR as fraction of price
  trendBroken: boolean;
}

function assess(st: SymbolState): Regime {
  const bars = st.bars;
  const closes = bars.map((b) => b.close);
  const n = closes.length;
  const close = closes[n - 1] as number;
  const fast = ema(closes, FAST_EMA);
  const slow = ema(closes, SLOW_EMA);
  const slowPrev = n > 7 ? ema(closes.slice(0, n - 6), SLOW_EMA) : slow;
  const slowSlope = slow > 0 ? slow / slowPrev - 1 : 0;
  const er = efficiencyRatio(closes, ER_PERIOD);
  const momFast = momentum(closes, MOM_FAST);
  const momSlow = momentum(closes, MOM_SLOW);
  const atr = atrPct(bars, ATR_PERIOD);
  const vol = realisedVol(closes, VOL_PERIOD);

  const trendUp = close > slow && fast > slow && slowSlope > 0;
  const trendBroken = close < slow && fast < slow;
  const gateOpen = trendUp && er >= ER_MIN && momSlow > -0.02;

  // Pullback geometry: how far price has come back from the recent
  // high, and how stretched it is above the fast EMA in ATR units.
  const recentHigh = Math.max(...bars.slice(-18).map((b) => b.high));
  const offHigh = recentHigh > 0 ? close / recentHigh - 1 : 0;
  const stretchAtr = atr > 0 && close > 0 ? (close - fast) / (atr * close) : 0;
  const uptick = n >= 2 && close > (closes[n - 2] as number);
  const dipped = offHigh <= -0.008 && offHigh >= -0.09;
  const nearFast = stretchAtr <= 1.1;
  const pullbackEntry = gateOpen && dipped && nearFast && uptick;

  const meltUp = gateOpen && er >= ER_MELTUP && momFast >= 0.03 && stretchAtr <= 2.2;
  const entryOk = pullbackEntry || meltUp;

  // Regime quality: efficiency dominates, momentum and EMA separation
  // confirm. All terms are bounded so no single print can max size.
  const erTerm = clamp((er - ER_MIN) / 0.4, 0, 1);
  const momTerm = clamp(momFast / 0.08, 0, 1) * 0.6 + clamp(momSlow / 0.15, 0, 1) * 0.4;
  const sepTerm = slow > 0 ? clamp((fast / slow - 1) / 0.03, 0, 1) : 0;
  const score = clamp(0.45 * erTerm + 0.35 * momTerm + 0.2 * sepTerm, 0, 1);

  // Volatility targeting: size inversely to measured hourly vol,
  // with an extra mechanical cut when ATR% says the tape is hot.
  const measuredVol = Math.max(vol, atr * 0.55);
  let volScale = measuredVol > 0 ? clamp(TARGET_HOURLY_VOL / measuredVol, 0.3, 1.1) : 0.7;
  if (atr > HOT_ATR_PCT) volScale *= clamp(HOT_ATR_PCT / atr, 0.45, 1);

  return { gateOpen, entryOk, meltUp, score, volScale, atr, trendBroken };
}

function drawdownThrottle(equity: number): number {
  if (peakEquity <= 0) return 1;
  const dd = clamp(1 - equity / peakEquity, 0, 1);
  // Full size to 3% drawdown, then a linear walk to a 35% floor at
  // 14% drawdown. Capital preservation outranks catching up.
  if (dd <= 0.03) return 1;
  return clamp(1 - ((dd - 0.03) / 0.11) * 0.65, 0.35, 1);
}

function glideScale(scoredBar: number): number {
  if (scoredBar < GLIDE_START) return 1;
  const t = clamp((scoredBar - GLIDE_START) / Math.max(1, WINDOW_BARS - 1 - GLIDE_START), 0, 1);
  return 1 - t * (1 - GLIDE_FLOOR);
}

function slippageBps(state: BarsState, symbol: string, amount: bigint): number {
  const impact = state.impactBps(symbol, amount);
  const impactBps = impact === null ? 80 : Number(impact);
  return Math.round(clamp(impactBps + 60, 60, MAX_SLIPPAGE_BPS));
}

function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  const quoteScale = 10 ** state.hello.capital.quote_scale;
  const equity = Number(state.equity) / quoteScale;
  if (equity > peakEquity) peakEquity = equity;
  const scoredBar = state.seq - state.warmupBars;

  // Fold this batch's bars into per-symbol history (warm-up bars
  // included: they are history, just not tradeable).
  for (const bar of batch.bars) {
    const meta = state.symbols.get(bar.symbol);
    if (!meta) continue;
    const scale = 10 ** meta.price_scale;
    let st = symbols.get(bar.symbol);
    if (!st) {
      st = { bars: [], peakCloseSinceEntry: 0, cooldownUntilSeq: -1, wasHeld: false };
      symbols.set(bar.symbol, st);
    }
    st.bars.push({
      close: Number(bar.c) / scale,
      high: Number(bar.h) / scale,
      low: Number(bar.l) / scale,
    });
    if (st.bars.length > 240) st.bars.splice(0, st.bars.length - 240);
  }

  if (state.warmingUp || equity <= 0) return [];

  const throttle = drawdownThrottle(equity);
  const glide = glideScale(scoredBar);
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  const maxOrders = state.hello.caps.max_orders_per_bar;
  const maxPositions = state.hello.caps.max_open_positions;
  const heldCount = [...state.positions.values()].filter((p) => p.qty > 0n).length;

  interface Plan {
    symbol: string;
    targetWeight: number;
    heldWeight: number;
    heldQty: bigint;
    heldValue: bigint;
    exitNow: boolean;
  }
  const plans: Plan[] = [];

  for (const [symbol, st] of symbols) {
    if (st.bars.length < 10) continue;
    const pos = state.positions.get(symbol);
    const heldQty = pos?.qty ?? 0n;
    const heldValue = state.value(symbol, heldQty);
    const heldWeight = equity > 0 ? Number(heldValue) / quoteScale / equity : 0;
    const held = heldQty > 0n;
    const close = (st.bars[st.bars.length - 1] as BarPoint).close;

    if (held && !st.wasHeld) st.peakCloseSinceEntry = close;
    if (held) st.peakCloseSinceEntry = Math.max(st.peakCloseSinceEntry, close);
    st.wasHeld = held;

    const regime = assess(st);
    let exitNow = false;
    if (held) {
      const costValue = Number(pos?.cost ?? 0n) / quoteScale;
      const pnlFrac = costValue > 0 ? (Number(heldValue) / quoteScale) / costValue - 1 : 0;
      const trailDrop =
        st.peakCloseSinceEntry > 0 ? close / st.peakCloseSinceEntry - 1 : 0;
      const trailLimit = -Math.max(0.035, TRAIL_ATR_MULT * regime.atr);
      if (regime.trendBroken || pnlFrac <= HARD_STOP || trailDrop <= trailLimit) {
        exitNow = true;
        if (pnlFrac <= HARD_STOP || trailDrop <= trailLimit) {
          st.cooldownUntilSeq = state.seq + STOP_COOLDOWN_BARS;
        }
      }
    }

    let targetWeight = 0;
    const inCooldown = state.seq <= st.cooldownUntilSeq;
    if (!exitNow && regime.gateOpen && !inCooldown) {
      const mayEnter = regime.entryOk || held;
      if (mayEnter && scoredBar <= NO_NEW_BUYS_AFTER) {
        const base = MIN_GROSS + (MAX_GROSS - MIN_GROSS) * regime.score;
        targetWeight = clamp(base * regime.volScale, 0, MAX_GROSS);
        if (regime.meltUp && !held) targetWeight *= 0.7;
      } else if (held) {
        // Gate open but no fresh entry signal and too late to add:
        // hold what we have, let the glide trim it.
        targetWeight = heldWeight;
      }
    }
    targetWeight *= throttle * glide;
    if (exitNow) targetWeight = 0;

    plans.push({ symbol, targetWeight, heldWeight, heldQty, heldValue, exitNow });
  }

  // Normalise so the sum of targets never exceeds the gross cap
  // (single-symbol tapes are unaffected; baskets share the budget).
  const totalTarget = plans.reduce((a, p) => a + p.targetWeight, 0);
  if (totalTarget > MAX_GROSS) {
    for (const p of plans) p.targetWeight *= MAX_GROSS / totalTarget;
  }

  const orders: OrderInput[] = [];
  let cashLeft = state.cash;
  let openSlots = Math.max(0, maxPositions - heldCount);

  // Sells first: exits and trims free the book before any buy is
  // considered, and a sell's proceeds never fund a same-bar buy.
  for (const p of plans) {
    if (orders.length >= maxOrders) break;
    if (p.heldQty <= 0n) continue;
    const excess = p.heldWeight - p.targetWeight;
    if (!p.exitNow && excess < REBALANCE_BAND) continue;
    const sellFrac = p.exitNow || p.heldWeight <= 0 ? 1 : clamp(excess / p.heldWeight, 0, 1);
    let qty = sellFrac >= 0.999 ? p.heldQty : (p.heldQty * BigInt(Math.round(sellFrac * 10000))) / 10000n;
    if (qty <= 0n) continue;
    const notional = state.value(p.symbol, qty);
    if (!p.exitNow && notional < minNotional) continue;
    orders.push({
      side: 'sell',
      symbol: p.symbol,
      qty,
      max_slippage_bps: slippageBps(state, p.symbol, notional),
    });
  }

  for (const p of plans) {
    if (orders.length >= maxOrders) break;
    const deficit = p.targetWeight - p.heldWeight;
    if (deficit < REBALANCE_BAND) continue;
    if (p.heldQty <= 0n && openSlots <= 0) continue;
    let amount = BigInt(Math.floor(deficit * equity * quoteScale));
    const room = state.weightRoom(p.symbol);
    if (amount > room) amount = room;
    if (amount > cashLeft) amount = cashLeft;
    if (amount < minNotional || amount <= 0n) continue;
    orders.push({
      side: 'buy',
      symbol: p.symbol,
      notional_quote_units: amount,
      max_slippage_bps: slippageBps(state, p.symbol, amount),
    });
    cashLeft -= amount;
    if (p.heldQty <= 0n) openSlots -= 1;
  }

  return orders;
}

await runBars({ onBatch });
