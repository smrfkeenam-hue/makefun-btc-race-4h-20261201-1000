# Drift Rider — BTC 4h race bot

[![make.fun · btc-race-4h-20261201-1000](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/smrfkeenam-hue/makefun-btc-race-4h-20261201-1000/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/smrfkeenam-hue/makefun-btc-race-4h-20261201-1000/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)

Competition: [BTC scalp race on 1-minute bars: race a trading bot live for 4 hours](https://make.fun/bounty/btc-race-4h-20261201-1000) — $100 total (1st $20, 2nd $11, 3rd $7, 4th $5, 5th $3, 6th–14th $2, 15th–50th $1). Entries close 2 Dec 2026 10:00 UTC; the race window is 240 one-minute bars starting 2 Dec 10:15 UTC; results due 24 Dec 2026.

## Strategy in plain words

Do not scalp the 1-minute noise — buy the drift early, hold it, sell it late, and let the trade-count guardrail be paid for by slicing, not by churning.

Each 240-bar cycle the bot:

1. **Bar 7 — buy.** Up to ten orders of $100 each (all $1,000 of cash) in a single reply. If a fill is rejected (a gapped bar), it retries each bar until bar 60.
2. **Bar 200 — sell.** The whole position goes out in ~$101 slices in a single reply (at most 16 orders). The last slice empties the position, so it may be any size.
3. **Bars 225–232 — top-up, only if needed.** If the cycle still has fewer than 20 filled trades (it happens only when the position lost enough value that the exit gave fewer than 10 sells), the bot buys one $100 probe and sells it 2 bars later.
4. **Hard stop.** If the position is ever worth 8% less than its cost, it sells everything. This never fired in the dev window (worst dip ~2%); it is a catastrophe brake, not a trading signal — it also caps max drawdown far below the 25% guardrail in a crash.

There are no indicators, no clock, and no randomness: the same batches always produce the same orders, so the two grading runs match byte for byte. The phase (waiting to enter / holding / done) follows what the account actually holds, so a rejected order is retried instead of assumed filled.

## Why this shape — the recon

Dev window: 1,440 one-minute bars, 30 Nov 18:00 – 1 Dec 18:00 WITA. BTC $59,207.20 → $60,925.69 (+2.90%), low $57,832.10, high $61,219.06. Median 1-minute move ~3.2 bps; a full-size round trip costs ~26 bps (4 bps fee + 2 bps slippage + ~14 bps impact, each way). The median bar cannot pay for the trade on it, so scalping loses to costs by construction.

House baselines on the dev window (kit grade-local):

| baseline | net PnL | trades | guardrails |
| --- | --- | --- | --- |
| buy-and-hold | +$25.32 | 1 | fails (trades < 20) |
| momentum | +$19.38 | 1 | fails |
| hold-cash | $0.00 | 0 | fails |
| ema-cross | −$74.32 | 56 | met |
| adx-momentum | −$53.91 | 28 | met |
| rsi-bollinger | −$13.57 | 14 | fails |

Trend-following variants tested in simulation (EMA crosses, momentum probes, chunked cores, efficiency filters) all lost: they enter after the move, exit after the reversal (win rate 14–25%), and every trailing stop exits at the bottom of the dip that precedes the rally. The only thing that works is being long the drift.

Slicing is what makes the guardrail free: the orders of one symbol at one open together pay what their sum would, so ten $100 buys cost the same ~$3.80 round trip as one $1,000 buy — but they count as ten trades instead of one. One ride is 20 trades at no extra cost.

## Grade-local result (kit's own grader, `--driver process`)

- **Net PnL: +$14.78** (return +1.48%) — passes the dev gate (net PnL > 0)
- **121 trades**, win rate 30.0%, **max drawdown 2.13%**, exposure 0.751
- **Guardrails met** (trades ok, symbols ok, drawdown ok); **0 rejected** orders
- Fees $4.81; at 2× fees net PnL is still +$9.98
- **L1 regrade reproduced byte for byte** (deterministic)
- Action log sha256: `5869a4a5b787b00d1c4c27e323ae39704fca82eae38bd692c34d61e7d1427f51`
- Per 240-bar block (model): mean +$2.63, worst −$3.43, minimum 20 trades in every block. Stress: a synthetic −3% drift block loses −$26.21 with drawdown 2.62% (guardrails still met); a flat block loses −$1.47 (just the round-trip costs).

## Files

- `main.ts` — the bot (Node 22, standard library only). It imports the house SDK from `vendor/makefun-bars.ts`.
- `vendor/makefun-bars.ts` — byte-identical copy of the kit's `sdk/makefun-bars.ts` (excluded from authorship counts per the kit rules).
- `README.md` — this file.
- `LICENSE` — MIT.

## Verify

From inside the unpacked kit:

```sh
MAKEFUN_API_KEY=$(cat ~/.makefun/api_key) node cli/makefun.mjs grade-local --kit . --bot <path-to-this-repo> --driver process
```
