# BTC Ledger — Strategy

## Method
Adaptive EMA trend-following on alt/BTC, with a late eligibility probe.

Per asset (ETH, SOL, RAY), on each 15-minute close, the bot keeps the EMA(12) and
EMA(24) of the close price (in BTC). It buys 30% of total holdings when the fast EMA
is more than 0.5% above the slow EMA and it holds nothing in that asset, and sells
100% of the position when the fast EMA falls more than 0.5% below the slow EMA. The
0.5% confirmation band filters out whipsaw: without it the same EMA pair trades
3-4x as often and loses 4-9% to fees and false signals (measured).

## Eligibility probe
A bot needs at least one filled trade to be prize-eligible. In a pure downtrend
regime the trend signal never fires, which would leave the entry with zero trades
and a score of 1.0000 but no prize. So: if no trade has filled by step 220 (76%
through the 288-step window) and the book is flat, the bot buys 20% of ETH — the
lowest-volatility alt against BTC in every window measured — and holds it to the
end. The probe is the minimum size the rules allow (20%), fires late (little time
left to lose), and uses the most stable asset, so its cost in a downtrend is small
(measured -0.4% on the Dec 7-9 alt-bleed window) while it guarantees eligibility.

## What was rejected, and why (all measured on real data)
- **DP / optimal-schedule replay** (the dev leaderboard's top 15, score 1.4295 on
  practice): a beam search reproduced it (1.4292) and replayed it on two other real
  windows, where it scored 0.8444 and 0.6900. It is perfect foresight on the
  practice window and does not transfer. Rejected.
- **House momentum baseline** (buy 20% on an up candle, sell 100% on a down
  candle): 0.62-0.80 across windows. Too many trades (249-440), fees and whipsaw
  destroy it. Rejected.
- **Bollinger mean-reversion (20, 2σ)**: wins in uptrend/chop (1.0165 / 1.0015)
  but loses badly in the alt-bleed regime (0.9029). Rejected.
- **Donchian breakout / momentum rotation**: 0.73-0.95, too much churn. Rejected.
- **Equity guard / trailing stop on top of the EMA**: cuts upside more than it
  cuts drawdown (guard 1% mean 0.9742 vs plain EMA mean 1.0064). Rejected.

## Measured backtests (exact integer ledger, same rules as the house engine)
Three real 288-step windows, different regimes:

| window | regime | score | final BTC | worst drawdown | trades |
|---|---|---|---|---|---|
| Dec 1-4 (practice) | alts +7-10% vs BTC, uptrend | 1.0414 | 1.0604 | 1.79% | 3 |
| Dec 4-7 | choppy crash, alts +0.8-7.7% | 0.9779 | 0.9994 | 2.16% | 6 |
| Dec 7-9 | alt bleed, alts -2.5 to -9.4% | 0.9960 | 1.0006 | 0.47% | 1 |

Mean 1.0051, worst window 0.9779, eligible in all three regimes. The parameter
region is a plateau, not a lucky point: EMA (10,20), (14,28) and (16,32) with the
same band all score 1.0406-1.0417 on the practice window.

## Cross-check
Two independent free models (Groq gpt-oss-120b, OpenRouter Nemotron-3-Ultra) were
given the method table and asked to rank candidates pairwise. Both agree the DP
replay only wins if the final window mirrors the practice uptrend, and both rank
the EMA+probe family at or near the top. The full record is in the repo's
evaluation notes. The final choice was made on the measured numbers above, not on
the models' opinions.

## Implementation notes
- Node 22 stdlib only, no dependencies. All ledger math is exact BigInt
  (pBTC); only the EMA indicators use float closes.
- The bot mirrors the house ledger exactly: pending orders fill at the next
  candle's open, quantities and BTC balance are tracked in integers, equity and
  peak are recomputed every line.
- Deterministic: no randomness, no clock, no network, no environment reads.
  Two runs on the same input produce byte-identical decisions (verified).
- No hardcoded dates, prices, or step indices from the practice data. The probe
  step (220) is a fraction of the rules-fixed 288-step window, and it only fires
  when the trend signal never fired.
