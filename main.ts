// BTC scalp race bot (4h, 20261201 edition) — trend-rider with a
// dip-scalp pace fallback, for make.fun's bars-replay/v1.
//
// Why this shape: a pure dip-scalper bleeds fees in a rising window
// (it keeps selling the rally), while buy-and-hold makes almost no
// trades and fails the 20-trade guardrail. So the core here rides the
// trend: it holds a $400 position whenever the trailing 24-bar return
// is positive, steps aside when it turns negative, and force-rotates
// a held position every 120 bars so the trade count keeps growing.
// When the trend is flat and the count falls behind pace, a min-size
// dip-scalper ($101 entries, +25/-40 bps exits) fills the gap.
// Deterministic: no clock, no network, no randomness.

import { runBars, type BarsState, type Batch, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const BPS = 10_000n;
// 4h competition: every buy spends at least 100 USDC.
const MIN_NOTIONAL = 100_000_000n;
const SCALP_NOTIONAL = 101_000_000n; // minimum plus a hair
const TREND_NOTIONAL = 400_000_000n; // the trend position
const MAX_SLIPPAGE_BPS = 1000;

// --- trend core ---
const LOOKBACK = 24; // trailing return window, in bars
const TREND_ON_BPS = 5n; // enter when the 24-bar return beats this
const TREND_OFF_BPS = -5n; // exit when it falls under this
const ROTATE_BARS = 120; // force-rotate a held trend position

// --- scalp fallback (same shape as my earlier race bots) ---
const EMA_SPAN = 5;
const DIP_FAST_BPS = 10;
const DROP3_BPS = 14;
const TP_BPS = 25;
const SL_BPS = 40;
const SCALP_HOLD_BARS = 10;

// --- guardrail pacing ---
const RACE_BARS = 240;
const MIN_TRADES = 20;
const PACE_TARGET = 24;

interface BotState {
  closes: bigint[]; // last LOOKBACK+1 closes, raw units, newest last
  ema: number | null;
  emaWarm: number[];
  trades: number;
  entryPrice: bigint | null;
  held: number;
  mode: 'trend' | 'scalp' | null; // what opened the current position
}

const st: BotState = {
  closes: [],
  ema: null,
  emaWarm: [],
  trades: 0,
  entryPrice: null,
  held: 0,
  mode: null,
};

function heldQty(state: BarsState): bigint {
  return state.positions.get(SYMBOL)?.qty ?? 0n;
}

function emaStep(closeUsd: number): void {
  if (st.ema !== null) {
    st.ema += (2 / (EMA_SPAN + 1)) * (closeUsd - st.ema);
    return;
  }
  st.emaWarm.push(closeUsd);
  if (st.emaWarm.length === EMA_SPAN) {
    st.ema = st.emaWarm.reduce((a, x) => a + x, 0) / EMA_SPAN;
  }
}

/** Trailing LOOKBACK-bar return in bps, or null without the history. */
function trailingBps(): bigint | null {
  if (st.closes.length < LOOKBACK + 1) return null;
  const now = st.closes[st.closes.length - 1];
  const then = st.closes[st.closes.length - 1 - LOOKBACK];
  return ((now - then) * BPS) / then;
}

function dipTrigger(close: bigint): boolean {
  if (st.closes.length >= 4) {
    const c0 = st.closes[st.closes.length - 1];
    const c3 = st.closes[st.closes.length - 4];
    if (((c0 - c3) * BPS) / c3 <= -BigInt(DROP3_BPS)) return true;
  }
  if (st.ema !== null && Number(close) / 1e5 < st.ema * (1 - DIP_FAST_BPS / 10000)) return true;
  return false;
}

function buy(state: BarsState, notional: bigint, mode: 'trend' | 'scalp'): (BuyInput | SellInput)[] {
  if (notional > state.cash || notional < MIN_NOTIONAL) return [];
  st.mode = mode;
  st.held = 0; // the holding clock starts with the order, not the fill
  return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS }];
}

function sellAll(qty: bigint): (BuyInput | SellInput)[] {
  st.mode = null;
  return [{ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
}

/** Orders for this batch. */
function orders(state: BarsState, seq: number): (BuyInput | SellInput)[] {
  const close = state.close(SYMBOL);
  if (close === null) return [];
  const qty = heldQty(state);
  const trend = trailingBps();
  if (qty <= 0n) {
    st.held = 0;
    st.entryPrice = null;
    // Trend first: a clearly positive trailing return earns the big seat.
    if (trend !== null && trend > TREND_ON_BPS) return buy(state, TREND_NOTIONAL, 'trend');
    // Otherwise scalp, but only when pace or a real dip calls for it.
    const behind = BigInt(st.trades) * BigInt(RACE_BARS) < BigInt(seq) * BigInt(PACE_TARGET);
    const late = seq > RACE_BARS - 40 && st.trades < MIN_TRADES;
    if (dipTrigger(close) || late) return buy(state, SCALP_NOTIONAL, 'scalp');
    if (behind && st.closes.length >= 3) {
      const c0 = st.closes[st.closes.length - 1];
      const c1 = st.closes[st.closes.length - 2];
      const c2 = st.closes[st.closes.length - 3];
      if (c0 < c1 && c1 < c2) return buy(state, SCALP_NOTIONAL, 'scalp');
    }
    return [];
  }
  st.held += 1;
  if (st.mode === 'trend') {
    if (trend !== null && trend < TREND_OFF_BPS) return sellAll(qty);
    if (st.held >= ROTATE_BARS) return sellAll(qty);
    return [];
  }
  // Scalp position: take profit, stop out, or exit on time.
  if (st.entryPrice !== null) {
    const chgBps = ((close - st.entryPrice) * BPS) / st.entryPrice;
    if (chgBps >= BigInt(TP_BPS) || chgBps <= -BigInt(SL_BPS)) return sellAll(qty);
  }
  if (st.held >= SCALP_HOLD_BARS) return sellAll(qty);
  return [];
}

await runBars({
  onBatch(state: BarsState, batch: Batch): (BuyInput | SellInput)[] {
    if (state.warmingUp) return [];
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined) return [];
    for (const f of batch.fills) {
      if (f.status === 'filled') {
        st.trades += 1;
        if (f.side === 'buy') st.entryPrice = BigInt(f.price);
        if (f.side === 'sell') st.entryPrice = null;
      }
    }
    const close = BigInt(bar.c);
    st.closes.push(close);
    if (st.closes.length > LOOKBACK + 1) st.closes.shift();
    emaStep(Number(close) / 1e5);
    return orders(state, batch.seq);
  },
});
