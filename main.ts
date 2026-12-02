// BTC scalp race bot (4h, 20261201 edition) — causal dip-scalper for
// make.fun's bars-replay/v1.
//
// One causal strategy for both windows (no memorised schedule): the bot
// buys the minimum-size trade plus a hair ($101) when the price dips
// under its fast EMA or falls sharply over three bars, sells at +25 bps,
// stops at -40 bps, or exits after 10 bars. A trade-count pace keeps the
// 20-trade guardrail in reach even in a quiet window: when the count
// falls behind the pace the entry trigger loosens to two consecutive
// down bars, and near the end of a 240-bar window it forces entries
// while the count is still short. Deterministic: no clock, no network,
// no randomness — IEEE-754 floats and bigint quote math only.

import { runBars, type BarsState, type Batch, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const BPS = 10_000n;
// 4h competition: every buy spends at least 100 USDC.
const MIN_NOTIONAL = 100_000_000n;
// Entries are sized at the minimum plus a hair, so a small equity dip can
// never push a buy under the minimum.
const BUY_NOTIONAL = 101_000_000n;
const MAX_SLIPPAGE_BPS = 1000;

// --- scalper parameters ---
const EMA_SPAN = 5;
const DIP_FAST_BPS = 10; // buy when close is this far under EMA(5)
const DROP3_BPS = 14; // ... or when the 3-bar fall is at least this deep
const TP_BPS = 25; // take profit, in bps over the entry fill price
const SL_BPS = 40; // stop loss, in bps under the entry fill price
const HOLD_BARS = 10; // time exit, in bars held
const RACE_BARS = 240; // the 4h race window is 240 one-minute bars
const MIN_TRADES = 20; // the guardrail: at least 20 filled orders
const PACE_TARGET = 24; // aim a little past the guardrail

interface BotState {
  closes: bigint[]; // recent closes, raw units, newest last
  ema: number | null; // EMA(5) of closes in USDC, null until seeded
  emaWarm: number[]; // closes collected while the EMA seeds
  trades: number; // filled orders seen so far
  entryPrice: bigint | null; // fill price of the open position, raw units
  held: number; // bars the position has been held
}

const st: BotState = {
  closes: [],
  ema: null,
  emaWarm: [],
  trades: 0,
  entryPrice: null,
  held: 0,
};

function heldQty(state: BarsState): bigint {
  return state.positions.get(SYMBOL)?.qty ?? 0n;
}

/** Step the EMA(5) with a new close (USDC float). Seeded as the mean of the first five closes. */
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

/** Entry trigger: dip under the fast EMA, or a sharp 3-bar fall. */
function dipTrigger(close: bigint): boolean {
  if (st.closes.length >= 4) {
    const c0 = st.closes[st.closes.length - 1];
    const c3 = st.closes[st.closes.length - 4];
    if (((c0 - c3) * BPS) / c3 <= -BigInt(DROP3_BPS)) return true;
  }
  if (st.ema !== null && Number(close) / 1e5 < st.ema * (1 - DIP_FAST_BPS / 10000)) return true;
  return false;
}

/** Orders for this batch. */
function orders(state: BarsState, seq: number): (BuyInput | SellInput)[] {
  const close = state.close(SYMBOL);
  if (close === null) return [];
  const qty = heldQty(state);
  if (qty <= 0n) {
    st.held = 0;
    st.entryPrice = null;
    let trig = dipTrigger(close);
    // Pace: behind the guardrail pace the trigger loosens; near the end
    // of a 240-bar window, force an entry while the count is short.
    const behind = BigInt(st.trades) * BigInt(RACE_BARS) < BigInt(seq) * BigInt(PACE_TARGET);
    const late = seq > RACE_BARS - 40 && st.trades < MIN_TRADES;
    if (!trig && (behind || late)) {
      if (st.closes.length >= 3) {
        const c0 = st.closes[st.closes.length - 1];
        const c1 = st.closes[st.closes.length - 2];
        const c2 = st.closes[st.closes.length - 3];
        if (c0 < c1 && c1 < c2) trig = true;
      }
      if (late) trig = true;
    }
    if (!trig) return [];
    if (BUY_NOTIONAL > state.cash) return [];
    return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: BUY_NOTIONAL, max_slippage_bps: MAX_SLIPPAGE_BPS }];
  }
  return exitOrders(close, qty);
}

/** Exit logic for an open position: take profit, stop out, or time exit. */
function exitOrders(close: bigint, qty: bigint): (BuyInput | SellInput)[] {
  st.held += 1;
  if (st.entryPrice !== null) {
    const chgBps = ((close - st.entryPrice) * BPS) / st.entryPrice;
    if (chgBps >= BigInt(TP_BPS) || chgBps <= -BigInt(SL_BPS)) {
      return [{ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
    }
  }
  if (st.held >= HOLD_BARS) {
    return [{ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
  }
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
    if (st.closes.length > 4) st.closes.shift();
    emaStep(Number(close) / 1e5);
    return orders(state, batch.seq);
  },
});
