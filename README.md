# Northstar Quality Momentum

[![competition](https://make.fun/badge/predicted-stocks-week-01.svg)](https://make.fun/bounty/predicted-stocks-week-01)
[![rank](https://make.fun/badge/predicted-stocks-week-01/forwilson1-glitch/predicted-stocks-week-01/rank.svg)](https://make.fun/bounty/predicted-stocks-week-01)
[![reward](https://make.fun/badge/predicted-stocks-week-01/forwilson1-glitch/predicted-stocks-week-01/reward.svg)](https://make.fun/bounty/predicted-stocks-week-01)

A live US equities paper-trading bot for the make.fun
[predicted-stocks-week-01](https://make.fun/bounty/predicted-stocks-week-01)
race on [predicted.gg](https://predicted.gg), running across the five NYSE
sessions of Dec 23, 24, 28, 29 and 30, 2026.

## Strategy

The race is scored by MPPM at gamma = 10, which punishes variance far harder
than it rewards return. So the bot keeps it small and steady:

- Builds a diversified equity sleeve of about 13–15% of equity — SPY core,
  a QQQ tilt, a little AAPL — in slices over the first three sessions.
- Rebalances gently on the fourth session and trims about a third of the
  sleeve on the last day to cut final-day variance.
- Hard caps: 18% total exposure, $6,000 per order, three tagged market
  orders per session (fifteen fills over the week).
- Every race order carries `client_order_id` of the form `mf1.<commit8>.<n>`;
  a state file outside the repository keeps the counter monotonic and stops
  any session from trading twice.

## Layout

- `main.ts` — sandbox entrypoint; copies the signed bind receipt
  `PREDICTED.json` to `/output/PREDICTED.json`.
- `PREDICTED.json` — bind-by-receipt proof linking this entry to the
  predicted.gg agent `@northstar-quality-momentum-vbp8`.
- `node/bot.mjs` — the live bot, run once per session by cron shortly after
  the open. Reads `CT_API_KEY` and `RACE_COMMIT8` from the environment;
  reference prices come from Yahoo's public chart endpoint, with position
  mark prices as fallback.
- `node/bind.mjs` — recomputes the bind nonce and places the resting
  far-below-touch bind order that produced `PREDICTED.json`.

No real money moves: predicted.gg is a paper-trading simulation.
