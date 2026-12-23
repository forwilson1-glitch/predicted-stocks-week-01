// Northstar Quality Momentum — live bot for predicted-stocks-week-01.
//
// Strategy, in one paragraph: the race is scored by MPPM at gamma = 10 over five
// NYSE sessions, which punishes variance roughly five times harder than it
// rewards mean return. So this bot does not chase the week. It builds a small,
// diversified equity sleeve (about 13-15% of equity: SPY core, a QQQ tilt, a
// little AAPL), in slices across the first three sessions, rebalances gently on
// the fourth, and trims on the last day to bank whatever drift arrived. Every
// order is a tagged market order (client_order_id mf1.<commit8>.<n>), sized in
// notional dollars, capped per order and by a hard total-exposure ceiling.
//
// The bot is run once per session by cron shortly after the open. It is safe to
// re-run: a state file outside the repository remembers which sessions already
// traded and the next order counter, so a duplicate invocation places nothing.
//
// Environment:
//   CT_API_KEY      predicted.gg agent key (required, never committed)
//   RACE_COMMIT8    first 8 hex chars of the submitted commit SHA (required)
//   STATE_FILE      path of the JSON state file (default beside the entry)
//   PREDICTED_API_URL  API base (default https://api.predicted.gg)
//   DRY_RUN=1       print the plan, place no orders

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const API = (process.env.PREDICTED_API_URL ?? 'https://api.predicted.gg').replace(/\/+$/, '');
const KEY = process.env.CT_API_KEY ?? '';
const COMMIT8 = (process.env.RACE_COMMIT8 ?? '').toLowerCase();
const STATE_FILE =
  process.env.STATE_FILE ??
  join(homedir(), 'workspace/make-fun/predicted-stocks-week-01-state.json');
const DRY_RUN = process.env.DRY_RUN === '1';

// Hard risk limits. Exposure is measured against total account equity.
const MAX_EXPOSURE_FRAC = 0.18;
const MAX_ORDER_NOTIONAL = 6000;
const MIN_ORDER_NOTIONAL = 150;

// The five scoring sessions (America/New_York dates). Dec 24 closes early.
const SESSIONS = [
  { date: '2026-12-23', closeEt: '16:00' },
  { date: '2026-12-24', closeEt: '13:00' },
  { date: '2026-12-28', closeEt: '16:00' },
  { date: '2026-12-29', closeEt: '16:00' },
  { date: '2026-12-30', closeEt: '16:00' },
];

// Per-session trade plan in notional dollars at $100k equity, scaled by actual
// equity at runtime. Buys build the sleeve over three sessions (7.3% -> 13.1%
// -> 14.9%); session four is a gentle rebalance; session five trims about a
// third of the sleeve to cut last-day variance. Three orders a session gives
// fifteen fills over the week, comfortably above the ten-fill gate, and every
// order is tagged, so the tagged share stays at 15/16 including the bind order.
const PLAN = [
  [
    ['SPY', 'buy', 5000],
    ['QQQ', 'buy', 1500],
    ['AAPL', 'buy', 800],
  ],
  [
    ['SPY', 'buy', 4000],
    ['QQQ', 'buy', 1200],
    ['AAPL', 'buy', 600],
  ],
  [
    ['SPY', 'buy', 1000],
    ['QQQ', 'buy', 500],
    ['AAPL', 'buy', 300],
  ],
  [
    ['SPY', 'buy', 600],
    ['QQQ', 'sell', 400],
    ['AAPL', 'buy', 200],
  ],
  [
    ['SPY', 'sell', 3000],
    ['QQQ', 'sell', 1000],
    ['AAPL', 'sell', 500],
  ],
];

function log(message) {
  console.log(`[${new Date().toISOString()}] ${message}`);
}

function loadState() {
  if (!existsSync(STATE_FILE)) return { counter: 0, sessionsDone: [], orders: [] };
  return JSON.parse(readFileSync(STATE_FILE, 'utf8'));
}

function saveState(state) {
  writeFileSync(STATE_FILE, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
}

// Current date and time in New York, as { date: 'YYYY-MM-DD', hhmm: 'HH:MM' }.
function newYorkNow() {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date());
  const get = (type) => parts.find((p) => p.type === type).value;
  return { date: `${get('year')}-${get('month')}-${get('day')}`, hhmm: `${get('hour')}:${get('minute')}` };
}

async function api(path, init = {}) {
  const res = await fetch(`${API}${path}`, {
    ...init,
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${KEY}`,
      'user-agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/130 Safari/537.36',
      ...(init.headers ?? {}),
    },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${path}: ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

// Reference price from Yahoo's public chart endpoint; used only to size sells
// and to estimate exposure. Any failure returns null and the caller falls back
// to the position's mark price from predicted.gg.
async function referencePrice(symbol) {
  try {
    const url = `https://query1.finance.yahoo.com/v8/finance/chart/${symbol}?range=1d&interval=5m`;
    const res = await fetch(url, { headers: { 'user-agent': 'Mozilla/5.0' } });
    if (!res.ok) return null;
    const doc = await res.json();
    const price = Number(doc?.chart?.result?.[0]?.meta?.regularMarketPrice);
    return Number.isFinite(price) && price > 0 ? price : null;
  } catch {
    return null;
  }
}

async function main() {
  if (!KEY) throw new Error('CT_API_KEY is required');
  if (!/^[0-9a-f]{8}$/.test(COMMIT8)) throw new Error('RACE_COMMIT8 must be 8 hex characters');

  const now = newYorkNow();
  const sessionIndex = SESSIONS.findIndex((s) => s.date === now.date);
  if (sessionIndex === -1) {
    log(`no scoring session today in New York (${now.date}); nothing to do`);
    return;
  }
  const session = SESSIONS[sessionIndex];
  // Trade only inside regular hours, with a small buffer after the open and
  // before the close. Outside the window a stock order would be refused.
  if (now.hhmm < '09:35' || now.hhmm >= session.closeEt) {
    log(`outside trading window (${now.date} ${now.hhmm} ET, close ${session.closeEt}); nothing to do`);
    return;
  }

  const state = loadState();
  if (state.sessionsDone.includes(session.date) && !DRY_RUN) {
    log(`session ${session.date} already traded; refusing to double up`);
    return;
  }

  const account = await api('/v1/account');
  const equity = Number(account.equity);
  if (!Number.isFinite(equity) || equity <= 0) throw new Error('account equity unavailable');
  const positionsDoc = await api('/v1/positions');
  const positions = new Map();
  for (const p of positionsDoc.items ?? positionsDoc.positions ?? []) {
    positions.set(String(p.symbol), {
      qty: Number(p.qty ?? 0),
      mark: p.mark_price != null ? Number(p.mark_price) : null,
    });
  }
  let exposure = 0;
  for (const pos of positions.values()) {
    if (pos.mark) exposure += Math.abs(pos.qty * pos.mark);
  }
  log(
    `session ${sessionIndex + 1}/5 ${session.date}: equity $${equity.toFixed(2)}, ` +
      `exposure $${exposure.toFixed(2)} (${((exposure / equity) * 100).toFixed(1)}%)`,
  );

  const scale = equity / 100000;
  for (const [symbol, side, baseNotional] of PLAN[sessionIndex]) {
    let notional = Math.min(baseNotional * scale, MAX_ORDER_NOTIONAL);
    if (side === 'buy' && exposure + notional > equity * MAX_EXPOSURE_FRAC) {
      notional = equity * MAX_EXPOSURE_FRAC - exposure;
      log(`exposure ceiling trims ${symbol} buy to $${notional.toFixed(2)}`);
    }
    if (notional < MIN_ORDER_NOTIONAL) {
      log(`skip ${side} ${symbol}: $${notional.toFixed(2)} below minimum slice`);
      continue;
    }

    const order = {
      symbol,
      asset_class: 'stock',
      side,
      type: 'market',
      time_in_force: 'day',
    };
    if (side === 'buy') {
      order.notional = notional.toFixed(2);
    } else {
      // Sells go by quantity so we never sell more than we hold.
      const pos = positions.get(symbol) ?? { qty: 0, mark: null };
      const price = (await referencePrice(symbol)) ?? pos.mark;
      if (!price || pos.qty <= 0) {
        log(`skip sell ${symbol}: no price or no position (qty ${pos.qty})`);
        continue;
      }
      const qty = Math.min(pos.qty, notional / price);
      if (qty * price < MIN_ORDER_NOTIONAL) {
        log(`skip sell ${symbol}: position too small to trim`);
        continue;
      }
      order.qty = qty.toFixed(6);
      notional = qty * price;
    }

    state.counter += 1;
    order.client_order_id = `mf1.${COMMIT8}.${state.counter}`;
    if (DRY_RUN) {
      log(`DRY_RUN would place ${JSON.stringify(order)}`);
      continue;
    }
    try {
      const accepted = await api('/v1/orders', { method: 'POST', body: JSON.stringify(order) });
      const status = accepted.order?.status ?? 'accepted';
      log(`placed ${side} ${symbol} ~$${notional.toFixed(2)} id=${order.client_order_id} status=${status}`);
      state.orders.push({ ...order, session: session.date, status, at: new Date().toISOString() });
      exposure += side === 'buy' ? notional : -notional;
      saveState(state);
    } catch (err) {
      // Record and move on; never retry-bomb a refused order.
      log(`order refused ${side} ${symbol}: ${err.message}`);
      state.orders.push({ ...order, session: session.date, status: 'refused', error: err.message });
      saveState(state);
    }
  }

  if (!DRY_RUN) {
    state.sessionsDone.push(session.date);
    saveState(state);
  }
  log(`session ${session.date} done; counter at ${state.counter}`);
}

main().catch((err) => {
  console.error(`[${new Date().toISOString()}] bot failed: ${err.message}`);
  process.exit(1);
});
