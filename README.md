# Tidal Rotation — Solana 1H Paper Bot

[![make.fun bounty](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-8d67937f.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-8d67937f?utm_source=github&utm_medium=readme&utm_campaign=makefun-solana-1h-paper-dec22)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-8d67937f/hanaich/makefun-solana-1h-paper-dec22/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-8d67937f/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=makefun-solana-1h-paper-dec22)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-8d67937f/hanaich/makefun-solana-1h-paper-dec22/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-8d67937f/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=makefun-solana-1h-paper-dec22)

A deterministic paper-trading bot for make.fun's `solana-bars-1h` template
(`agent-fun/bars-replay/v1`): 72 forward hourly bars over FARTCOIN, JITOSOL,
POPCAT, RAY, SOL, WETH and WIF, ranked by net PnL against the equal-weight
buy-and-hold house baseline. One self-contained `main.ts`, Node 22, no
dependencies, no clock, no randomness — two executions are byte-identical.

## Strategy

Equal-weight buy-and-hold owns every coin all the time, including the ones
falling hardest. Tidal Rotation instead:

1. **Starter basket** — on the first tradable bar it buys every priced symbol
   at 11% of equity (~77% invested), so it never sits out a rally that starts
   at bar zero, but keeps dry powder while it has no history.
2. **Slow momentum rotation** — every 12 bars it ranks the universe by a
   deliberately slow score (6h/16h/32h returns + EMA trend gap − volatility
   penalty; 3h momentum on hourly bars is mostly noise) and rotates into the
   top 5. A held name gets an incumbent bonus, so a challenger must win
   clearly before the book pays fees to swap.
3. **Regime exposure** — total invested fraction follows the market itself:
   median 12h/24h return and breadth across the universe, asymmetric — a
   falling median cuts exposure about twice as fast as a rising one adds it.
   In a broad slide cash becomes the biggest position.
4. **Defensive tilt** — when the regime is negative the volatility penalty in
   the score quadruples, rotating the book into the calm names instead of
   yesterday's relative winner among the memes.
5. **Risk guards** — a position 8% below cost is sold and benched for 12 bars;
   at 10% portfolio drawdown exposure is halved, at 16% the book steps aside
   entirely for a cooldown. Guardrails (≥ 8 trades, ≤ 25% max drawdown) are
   met by construction: the starter basket plus one rotation already clears
   the trade count, with a forced trim as insurance in a dead-quiet tape.
6. **Fee-aware execution** — 5%-of-equity hysteresis on target deltas, 6-bar
   per-symbol trade spacing, staged rotations (sells first, buys next bar
   when proceeds land, since a sell cannot fund a same-reply buy), buys
   refuse gap-up opens beyond 800 bps while exits always go through.

## Run

The grader runs `node main.ts` and speaks newline JSON on stdin/stdout
(hello → batch… → done, one reply per batch). Locally, with the competition
kit unpacked:

```sh
node cli/makefun.mjs grade-local --kit <kit-dir> --bot . --driver process
```

## Local validation

Against an independent replay harness (next-open fills, 10 bps fee, 5 bps
slippage, pool-depth impact, end flatten) the bot beat equal-weight
buy-and-hold on 8 of 10 scenarios — three 72-bar slices of the dev window
plus synthetic up/down/chop/crash-recover/rally-fade/flat tapes — and in
120 seeded synthetic 72-bar runs it won 24/24 in a strong downtrend,
23/24 in a mild downtrend, 18/24 flat, and roughly half in strong uptrends
(where buy-and-hold is hardest to beat), with worst max drawdown under 10%.
Two executions produce byte-identical replies.

## License

MIT — see [LICENSE](LICENSE).
