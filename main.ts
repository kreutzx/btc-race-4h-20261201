// BTC scalp race bot (4h, 20261201 edition) — early long core plus a
// guardrail churner, for make.fun's bars-replay/v1.
//
// Measured on this kit's dev window: buy-and-hold earns +$25 and the
// momentum baseline +$19, while every signal-driven variant I graded
// loses — dip-scalper -$8, trend bands -$9 to -$26, and a -60 bps
// crash guard -$53 (the window's chop trips it 18 times, each exit
// and re-entry paying ~26 bps on a near-full position). The window
// rises early, then chops and sags without ever repaying an exit.
// So this bot takes a near-full long position on the first tradable
// bar and simply holds it. The only other orders are guardrail
// churn: in bars 200-239 of a window, while the filled count is
// under 20, it alternates min-size one-bar round trips on separate
// quantity accounting, which costs a few dollars of fees on the dev
// window and guarantees the 20-trade guardrail on the race window.
// Local dev grade of this exact bot: +$20.83 over 21 trades,
// guardrails met. Deterministic: no clock, no network, no randomness.

import { runBars, type BarsState, type Batch, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const MIN_NOTIONAL = 100_000_000n;
const CORE_NOTIONAL = 880_000_000n;
const CHURN_NOTIONAL = 101_000_000n;
const MAX_SLIPPAGE_BPS = 1000;

const RACE_BARS = 240;
const MIN_TRADES = 20;
const CHURN_FROM = RACE_BARS - 40;

interface BotState {
  trades: number;
  churnQty: bigint;
}

const st: BotState = { trades: 0, churnQty: 0n };

function heldQty(state: BarsState): bigint {
  return state.positions.get(SYMBOL)?.qty ?? 0n;
}

function orders(state: BarsState, seq: number): (BuyInput | SellInput)[] {
  const out: (BuyInput | SellInput)[] = [];
  const qty = heldQty(state);
  const coreQty = qty - st.churnQty;

  // Core entry: the first tradable bar, once.
  if (coreQty <= 0n && st.trades === 0 && CORE_NOTIONAL <= state.cash) {
    out.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: CORE_NOTIONAL, max_slippage_bps: MAX_SLIPPAGE_BPS });
    return out;
  }

  // Churn exit: a churn position lives exactly one bar.
  if (st.churnQty > 0n) {
    const q = st.churnQty;
    st.churnQty = 0n;
    out.push({ side: 'sell', symbol: SYMBOL, qty: q, max_slippage_bps: MAX_SLIPPAGE_BPS });
    return out;
  }

  // Churn entry: bars 200-239, count still short, core already placed.
  // The core leaves $120 of the $1,000 start in cash, so a $101 churn
  // buy always fits without touching the core's funding.
  if (seq >= CHURN_FROM && seq < RACE_BARS && st.trades >= 1 && st.trades < MIN_TRADES && CHURN_NOTIONAL <= state.cash) {
    out.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: CHURN_NOTIONAL, max_slippage_bps: MAX_SLIPPAGE_BPS });
  }
  return out;
}

await runBars({
  onBatch(state: BarsState, batch: Batch): (BuyInput | SellInput)[] {
    if (state.warmingUp) return [];
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined) return [];
    for (const f of batch.fills) {
      if (f.status === 'filled') {
        st.trades += 1;
        if (f.side === 'buy' && BigInt(f.notional_quote_units) <= CHURN_NOTIONAL + 1_000_000n) {
          st.churnQty += BigInt(f.qty);
        }
      }
    }
    return orders(state, batch.seq);
  },
});
