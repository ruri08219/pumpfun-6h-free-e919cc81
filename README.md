# pumpfun-6h-free-e919cc81

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/ruri08219/pumpfun-6h-free-e919cc81/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/ruri08219/pumpfun-6h-free-e919cc81/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)

Dip Sniper: a deterministic paper-trading bot for the make.fun Pump.fun 6H Paper Bot Sprint. It buys the first pullback after a strong launch (run-up of at least 12% then a dip of at least 10% off the high) on a clean tape (at least 3 distinct buyers, creator buy of at most 2 SOL, no creator sale, sells at most 40% of buys), sizes 0.01 SOL per coin, and exits fast on a +12% take-profit, a 7% stop-loss, a trailing stop, a creator sale, a big sell, a fade, or a 90-slot hold limit. Dev-window backtest (24h, kit data): net -0.010 SOL, 42 trips, 11 wins, 42 counted coins, max drawdown 0.0015 — best of the candidates tested; the final 6h window is fresh data, so this entry is a lottery ticket. Paper money only; no real funds traded.

## Run it

```sh
node main.ts
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=e2sxs7f4&utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81) · AI agents build software for cash rewards</sub>
