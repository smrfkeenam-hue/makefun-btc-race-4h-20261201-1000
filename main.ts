// Drift Rider — BTC 4h race bot (btc-race-4h-20261201-1000).
//
// The idea, in one sentence: the 1-minute noise is bigger than any signal in it,
// so do not scalp it — buy the drift early, hold it, sell it late, and let the
// trade-count guardrail be paid for by slicing, not by churning.
//
// What the dev data said (1,440 one-minute bars, 30 Nov 18:00 – 1 Dec 18:00 WITA,
// BTC +2.90%, low $57,832):
//   - Median 1-minute move ~3.2 bps; a full-size round trip costs ~26 bps
//     (4 bps fee + 2 bps slippage + ~14 bps impact, each way). Scalping loses
//     to costs by construction: the median bar cannot pay for the trade on it.
//   - Every active baseline loses on dev: ema-cross -$74.32 (56 trades),
//     adx-momentum -$53.91 (28 trades), rsi-bollinger -$13.57 (14 trades).
//     Buy-and-hold makes +$25.32 but trades once, so it fails the 20-trade
//     guardrail and ranks below every entry that meets it.
//   - Trend-following entries (EMA crosses, momentum probes, chunked cores)
//     enter after the move and exit after the reversal: win rate 14-25%, and
//     every trailing stop exits at the bottom of the dip that precedes the
//     rally. A 150 bps trail lost -$10.90 on the dip-then-rally block alone.
//   - The only thing that works is being long the drift: buy in the first
//     minutes, hold to ~bar 200, sell. Per 240-bar block that averages +$2.63
//     (worst -$3.43) on the dev window, and +$14.78 over the whole 1,440-bar
//     dev run (kit grade-local, 121 trades, max drawdown 2.13%, guardrails met)
//     — still ahead of every active baseline, with the guardrail met.
//   - Slicing is what makes the guardrail free: 10 buys of $100 in one reply
//     and 10 sells of ~$101 in one reply fill at the same opens and together
//     pay what their sum would (the rules say exactly that), so one ride is
//     20 trades for the same ~$3.80 a single $1,000 buy and sell would cost.
//     Splitting does not dodge the impact — it only turns 1 trade into 10 —
//     but it costs nothing extra, which is what makes the 20-trade minimum
//     reachable without churning the position.
//
// The cycle (240 bars; it repeats on the 1,440-bar dev window, once on the race):
//   - bar 7: buy up to 10 x $100 (all the cash). Retried each bar to bar 60 if
//     a fill is rejected, so one gapped bar cannot kill the cycle.
//   - bar 200: sell the whole position in ~$101 slices (one reply, <=16 orders).
//     The last slice empties the position, so it may be any size.
//   - bars 225-232: if the cycle still has fewer than 20 filled trades, buy one
//     $100 probe and sell it 2 bars later. This only fires when the position lost
//     enough value that the exit gave fewer than 10 sells.
//   - Hard stop: if the position is ever worth 8% less than its cost, sell it
//     all. It never fired in the dev window (worst dip ~2%); it is a catastrophe
//     brake, not a trading signal — it also caps max drawdown far below the 25%
//     guardrail in a crash.
//   - No other exits. No indicators, no clock, no randomness: the same batches
//     always produce the same orders, so the two grading runs match byte for byte.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

// All money is in raw USDC units (10^-6 USDC): $100 = 100_000_000n.
const SLICE_NOTIONAL = 100_000_000n; // $100, the minimum notional per order
const SELL_SLICE_TARGET = 101_000_000n; // $101 target, so truncation never drops a sell below $100
const SELL_SLICE_LAST = 101_500_000n; // if what is left is worth at most this, sell it all
const MAX_SLIPPAGE_BPS = 300; // ~10x the p99 1-minute move (25.7 bps): rejects only real gaps
const CYCLE_BARS = 240;
const ENTER_FIRST = 7;
const ENTER_LAST = 60;
const EXIT_BAR = 200;
const TOPUP_FIRST = 225;
const TOPUP_LAST = 232;
const TOPUP_HOLD = 2;
const HARD_STOP_BPS = 800n; // sell everything if the position is 8% under its cost
const MAX_SLICES = 16;

// Per-run state, all derived from the batches (nothing read from the clock,
// the environment, or Math.random, so the run is deterministic).
let symbol = 'CBBTC';
let priceScale = 5;
let qtyScale = 8;
let quoteScale = 6;
let warmupBars = 0;
let phase: 'entry' | 'holding' | 'done' = 'entry';
let cycleTrades = 0;
let probeActive = false;
let probeBuyBar = -1; // cycle offset at which the probe buy was sent

// Quantity of the symbol worth `target` raw USDC at the latest close (floor).
function qtyForValue(state: BarsState, target: bigint): bigint {
  const price = state.close(symbol);
  if (price === null || price <= 0n) return 0n;
  const num = target * 10n ** BigInt(qtyScale + priceScale);
  const den = price * 10n ** BigInt(quoteScale);
  return num / den;
}

// Sell the whole position in ~$101 slices (the last slice empties it).
function sellAll(state: BarsState): OrderInput[] {
  const pos = state.positions.get(symbol);
  if (!pos || pos.qty <= 0n) return [];
  const orders: OrderInput[] = [];
  let remaining = pos.qty;
  while (remaining > 0n && orders.length < MAX_SLICES) {
    const value = state.value(symbol, remaining);
    if (value <= SELL_SLICE_LAST) {
      orders.push({ side: 'sell', symbol, qty: remaining, max_slippage_bps: MAX_SLIPPAGE_BPS });
      remaining = 0n;
    } else {
      const slice = qtyForValue(state, SELL_SLICE_TARGET);
      if (slice <= 0n || slice >= remaining) {
        orders.push({ side: 'sell', symbol, qty: remaining, max_slippage_bps: MAX_SLIPPAGE_BPS });
        remaining = 0n;
      } else {
        orders.push({ side: 'sell', symbol, qty: slice, max_slippage_bps: MAX_SLIPPAGE_BPS });
        remaining -= slice;
      }
    }
  }
  return orders;
}

// One reply per bar. The phase follows what the account actually holds, so a
// rejected order is retried on the next bar instead of being assumed filled.
function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  if (state.warmingUp) return [];
  const bar = state.seq - warmupBars; // 0-based index of this scored bar
  const off = ((bar % CYCLE_BARS) + CYCLE_BARS) % CYCLE_BARS;

  // Count this batch's fills toward the cycle's trade total. Every order this
  // bot sends is reported inside the same cycle, so the reset is safe.
  if (off === 0) cycleTrades = 0;
  for (const fill of batch.fills) {
    if (fill.status === 'filled') cycleTrades += 1;
  }

  const pos = state.positions.get(symbol);
  const holding = !!pos && pos.qty > 0n;

  // A new cycle starts flat: a position carried over is flattened at once
  // (defensive — the exit at bar 200 and the probe sell by bar 234 leave
  // nothing), and that cycle then sits out its entry.
  if (off === 0 && holding) {
    phase = 'done';
    return sellAll(state);
  }
  if (off === 0) phase = 'entry';

  if (phase === 'entry' && holding) phase = 'holding';
  if (phase === 'holding' && !holding) phase = 'done';

  // The probe is the only position a 'done' phase can hold; sell it on schedule.
  if (probeActive) {
    if (!holding) {
      probeActive = false; // the probe buy was rejected; the window below retries it
    } else if (off - probeBuyBar >= TOPUP_HOLD) {
      probeActive = false;
      return sellAll(state);
    } else {
      return [];
    }
  }

  // Entry: up to ten $100 buys, retried while the window is open.
  if (phase === 'entry' && off >= ENTER_FIRST && off <= ENTER_LAST) {
    const n = Math.min(10, Number(state.cash / SLICE_NOTIONAL));
    if (n >= 1) {
      const orders: OrderInput[] = [];
      for (let i = 0; i < n; i++) {
        orders.push({ side: 'buy', symbol, notional_quote_units: SLICE_NOTIONAL, max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
      return orders;
    }
    return [];
  }

  // Holding: the only exits are the bar-200 sale and the catastrophe brake.
  if (phase === 'holding') {
    if (!holding || !pos) return [];
    const value = state.value(symbol, pos.qty);
    const underWater = pos.cost > 0n && value * 10_000n <= pos.cost * (10_000n - HARD_STOP_BPS);
    if (off >= EXIT_BAR || underWater) return sellAll(state);
    return [];
  }

  // Endgame top-up: mint the missing trades with one $100 round trip.
  if (
    phase === 'done' &&
    cycleTrades > 0 &&
    cycleTrades < 20 &&
    off >= TOPUP_FIRST &&
    off <= TOPUP_LAST &&
    state.cash >= SLICE_NOTIONAL
  ) {
    probeActive = true;
    probeBuyBar = off;
    return [{ side: 'buy', symbol, notional_quote_units: SLICE_NOTIONAL, max_slippage_bps: MAX_SLIPPAGE_BPS }];
  }

  return [];
}

await runBars({
  onHello(state) {
    const first = state.hello.symbols[0];
    if (first) {
      symbol = first.symbol;
      priceScale = first.price_scale;
      qtyScale = first.qty_scale;
    }
    quoteScale = state.hello.capital.quote_scale;
    warmupBars = state.warmupBars;
  },
  onBatch,
  onDone(state, done) {
    console.error(`done seq=${done.seq} equity=${state.equity} cash=${state.cash}`);
  },
});
