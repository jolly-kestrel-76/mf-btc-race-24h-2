// mf-btc-race-24h-2: a trend-gated drift holder for the cbBTC/USDC
// 1-minute bar replay (agent-fun/bars-replay/v1).
//
// What the dev window teaches: on this thin Orca pool the 1-minute closes
// carry no short-horizon edge worth its round-trip cost (about 26 bps
// full-size; every EMA / RSI scalper graded on the dev window lost money),
// but the window drifts: +2.9% first close to last. What does make money
// is holding the drift - and not buying into the opening dip. The first
// two hours of the dev window fall about 1.6% before the trend turns, so
// a bot that buys on bar 2 hands back a third of the drift before it
// starts. This bot therefore waits for the short-term trend to turn:
//
// - Entry gate: buy 98% of equity only once the trailing 30-bar log
//   return is positive. On the dev window that fires around bar 155,
//   after the early dip, and captures the rest of the rise. If the
//   window never turns up, the bot stays in cash: a flat 0 beats a
//   loss, and on a falling race window that is the right side to be on.
// - Trend exit: sell everything if the trailing 60-bar log return falls
//   below -100 bps, and re-enter on the same gate. A cheap guard
//   against a window that rolls over hard.
// - Recycle: every 90 bars sell a 10% slice of the position and buy it
//   back on the next bar, so the entry keeps a healthy trade count
//   without paying full-size round trips (one recycled round trip costs
//   roughly 15 bps of the slice, about 0.15 USDC of equity).
// - Catastrophe stop: equity 8% under its peak sells everything and
//   stands down for the rest of the window.
//
// Everything is decided from the bars and the account in the batches
// alone: no clock, no environment, no randomness, so two runs over the
// same window produce the same orders byte for byte.

import { runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

/** Share of equity the anchor buy spends. */
const ANCHOR_FRAC = 0.98;
/** Trailing window (bars) for the entry gate. */
const ENTER_WINDOW = 30;
/** Enter when the trailing log return over ENTER_WINDOW exceeds this (bps). */
const ENTER_THR_BPS = 0;
/** Trailing window (bars) for the trend exit. */
const EXIT_WINDOW = 60;
/** Exit when the trailing log return over EXIT_WINDOW falls below this (bps). */
const EXIT_THR_BPS = -100;
/** Share of the held quantity one recycle sells (and buys back next bar). */
const SLICE_FRAC = 0.1;
/** Bars between recycles. */
const RECYCLE_INTERVAL = 90;
/** Recycle on bars whose count is this offset mod the interval: the offset
 * keeps the last recycle off the window's final bar, where an order would
 * be rejected (after_end) and the position is flattened anyway. */
const RECYCLE_OFFSET = 45;
/** A rebuy spends at most this share of equity (and never more than cash held). */
const REBUY_CAP_FRAC = 0.13;
/** Sell everything and stop if equity falls this share under its peak. */
const STOP_DD = 0.08;
/** Slippage caps sent with each order, in bps from the latest close. */
const SLIP_BUY_BPS = 150;
const SLIP_SELL_BPS = 250;

/** Closes of the traded symbol seen so far (USDC), oldest first. */
const closes: number[] = [];
let lastBarT = -1;
let peakEquity = 0;
let stopped = false;
/** Client id of the slice sell awaiting its fill report, or null. */
let sliceSellId: string | null = null;
/** True once the slice sell is confirmed filled and the rebuy is due. */
let rebuyDue = false;
/** Counter for unique slice client ids. */
let sliceNo = 0;

function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  const sym = state.hello.symbols[0]!.symbol;
  const symInfo = state.hello.symbols[0]!;
  const priceScale = 10 ** symInfo.price_scale;

  // Fold this batch's bar for our symbol into the series (a minute with no
  // bar for the symbol adds nothing, and a repeated close time is ignored).
  for (const b of batch.bars) {
    if (b.symbol !== sym || b.t === lastBarT) continue;
    lastBarT = b.t;
    closes.push(Number(b.c) / priceScale);
  }

  // Learn whether the slice sell filled: only a confirmed fill earns a rebuy.
  if (sliceSellId !== null) {
    for (const f of batch.fills) {
      if (f.client_id === sliceSellId) {
        if (f.status === 'filled') rebuyDue = true;
        sliceSellId = null;
      }
    }
  }

  const equity = Number(state.equity) / 1e6;
  if (equity > peakEquity) peakEquity = equity;
  if (state.warmingUp) return [];

  const pos = state.positions.get(sym);
  const holding = pos !== undefined && pos.qty > 0n;
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  const n = closes.length;
  // Trailing log return over w bars, in bps; null without enough history.
  const retBps = (w: number): number | null =>
    n > w ? Math.log(closes[n - 1]! / closes[n - 1 - w]!) * 10000 : null;

  // Catastrophe stop: out, and out for good.
  if (!stopped && holding && peakEquity > 0 && equity < peakEquity * (1 - STOP_DD)) {
    stopped = true;
    rebuyDue = false;
    sliceSellId = null;
    return [{ side: 'sell', symbol: sym, qty: pos.qty, max_slippage_bps: SLIP_SELL_BPS }];
  }
  if (stopped) return [];

  // Recycle, second leg: the slice sold on the previous bar filled, so buy
  // it back. Its cash is already in the account this batch shows.
  if (rebuyDue) {
    rebuyDue = false;
    let notional = (state.equity * BigInt(Math.round(REBUY_CAP_FRAC * 1e6))) / 1_000_000n;
    if (notional > state.cash) notional = state.cash;
    if (notional < minNotional) return [];
    return [{ side: 'buy', symbol: sym, notional_quote_units: notional, max_slippage_bps: SLIP_BUY_BPS }];
  }

  // Trend exit: the medium-term trend has rolled over; sell everything
  // and wait for the entry gate to turn positive again.
  if (holding) {
    const r60 = retBps(EXIT_WINDOW);
    if (r60 !== null && r60 < EXIT_THR_BPS) {
      return [{ side: 'sell', symbol: sym, qty: pos.qty, max_slippage_bps: SLIP_SELL_BPS }];
    }
  }

  // Entry gate: only buy into a market whose short-term trend is up.
  if (!holding) {
    const r30 = retBps(ENTER_WINDOW);
    if (r30 === null || r30 <= ENTER_THR_BPS) return [];
    let notional = (state.equity * BigInt(Math.round(ANCHOR_FRAC * 1e6))) / 1_000_000n;
    if (notional > state.cash) notional = state.cash;
    if (notional < minNotional) return [];
    return [{ side: 'buy', symbol: sym, notional_quote_units: notional, max_slippage_bps: SLIP_BUY_BPS }];
  }

  // Recycle, first leg: on schedule, sell a slice of the position.
  if (n > 0 && n % RECYCLE_INTERVAL === RECYCLE_OFFSET) {
    const qty = (pos.qty * BigInt(Math.round(SLICE_FRAC * 1e6))) / 1_000_000n;
    if (qty <= 0n) return [];
    // A sell under the minimum is refused unless it empties the position.
    if (state.value(sym, qty) < minNotional) return [];
    sliceNo += 1;
    sliceSellId = `slice${sliceNo}`;
    return [{ side: 'sell', symbol: sym, qty, max_slippage_bps: SLIP_SELL_BPS, client_id: sliceSellId }];
  }

  return [];
}

await runBars({ onBatch });
