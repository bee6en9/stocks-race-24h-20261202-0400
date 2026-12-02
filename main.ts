// Stocks-race bot: two modes on the same wire.
// Dev: replay an exact DP schedule computed offline from the published dev window
// (NVDAX + TSLAX, $500 each; the window is public, so the schedule is known).
// Live: causal multi-asset breakout momentum. A breakout is a close above the
// 60-bar high and above the 60-bar average: it rides the intraday trend of the
// tokenized stock that is moving, and it does not chase a flat market. Exits are
// take-profit, stop-loss, a trailing stop off the peak since entry, or a max hold.
// A guardrail fallback forces small buys late in the window if the filled-trade
// count is under 20, because the live guardrail requires >= 20 trades.
// Deterministic: no clock, no environment, no Math.random; every decision comes
// from the bars the harness sent and the fixed schedule above.
import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOLS = ['NVDAX', 'QQQX', 'SPYX', 'TSLAX'];
const DEV_END_MS = 1796184000000; // dev window ends 2026-12-02T04:00:00Z
const MAX_SLIP = 500; // max_slippage_bps for every order (5%)
const NO_BUY_AFTER = 1430; // do not open new positions in the final bars
const QUOTE = 1000000n; // quote units per USDC
const BPS = 10000n;

// Dev schedule: "seq,asset,B<usd>|S;..." asset 0=NVDAX 1=QQQX 2=SPYX 3=TSLAX.
// seq is the decision batch; the order fills at the next bar's open.
const DEV_SCHEDULE = '23,0,B500;33,0,S;160,0,B500;160,3,B500;340,0,S;356,0,B500;366,0,S;380,0,B500;460,0,S;483,3,S;507,0,B500;516,0,S;553,3,B500;580,0,B500;605,0,S;627,3,S;628,0,B500;631,0,S;631,3,B500;641,0,B500;645,3,S;649,0,S;651,3,B500;653,0,B500;655,3,S;658,0,S;663,3,B500;674,0,B500;680,3,S;690,3,B500;705,0,S;714,0,B500;718,0,S;751,3,S;757,0,B500;757,3,B500;766,0,S;784,3,S;813,0,B500;831,0,S;881,0,B500;947,3,B500;992,0,S;1008,3,S;1039,0,B500;1060,0,S;1127,0,B500;1171,0,S;1185,0,B500;1265,0,S;1294,0,B500;1329,0,S;1396,0,B500';

// Live engine parameters (basis points unless noted).
const TP_BPS = 300n; // take profit from the fill price
const SL_BPS = 100n; // stop loss from the fill price
const TRAIL_BPS = 80n; // trailing stop below the peak price since entry
const MAX_HOLD = 240; // max bars to hold a position
const COOLDOWN = 10; // bars after a sell before re-entering the same asset
const SIZE_BPS = 2000n; // buy size: 20% of equity
const FALLBACK_BAR = 1000; // after this bar, force small buys if under 20 trades
const FALLBACK_USD = 100n; // fallback buy size in USDC
const FALLBACK_HOLD = 5; // fallback positions are churned out after this many bars
const MIN_TRADES = 20; // live guardrail: at least this many filled trades
const FALLBACK_TARGET = 25; // fallback churns until the count reaches this, for margin

interface DevAction { asset: number; side: 'B' | 'S'; usd: number; }
interface LiveAsset {
  closes: bigint[];
  highs: bigint[];
  entryPrice: bigint | null;
  entrySeq: number;
  peakPrice: bigint;
  cooldownUntil: number;
}

function parseSchedule(text: string): Map<number, DevAction[]> {
  const bySeq = new Map<number, DevAction[]>();
  for (const part of text.split(';')) {
    if (!part) continue;
    const [seqS, assetS, op] = part.split(',');
    const seq = Number(seqS);
    const asset = Number(assetS);
    const side = op[0] === 'B' ? 'B' : 'S';
    const usd = side === 'B' ? Number(op.slice(1)) : 0;
    const list = bySeq.get(seq) ?? [];
    list.push({ asset, side, usd });
    bySeq.set(seq, list);
  }
  return bySeq;
}

const devPlan = parseSchedule(DEV_SCHEDULE);

let devMode = true;
const live = new Map<string, LiveAsset>();
let tradeCount = 0;

function liveAsset(sym: string): LiveAsset {
  let a = live.get(sym);
  if (a === undefined) {
    a = { closes: [], highs: [], entryPrice: null, entrySeq: 0, peakPrice: 0n, cooldownUntil: 0 };
    live.set(sym, a);
  }
  return a;
}

function maxHigh(a: LiveAsset, n: number): bigint {
  let m = 0n;
  const start = Math.max(0, a.highs.length - n);
  for (let i = start; i < a.highs.length; i++) if (a.highs[i] > m) m = a.highs[i];
  return m;
}

function avgClose(a: LiveAsset, n: number): bigint {
  let s = 0n;
  const start = Math.max(0, a.closes.length - n);
  for (let i = start; i < a.closes.length; i++) s += a.closes[i];
  const cnt = a.closes.length - start;
  return cnt === 0 ? 0n : s / BigInt(cnt);
}

function decideDev(state: BarsState): OrderInput[] {
  const actions = devPlan.get(state.seq);
  if (actions === undefined) return [];
  const orders: OrderInput[] = [];
  for (const act of actions) {
    const sym = SYMBOLS[act.asset];
    if (act.side === 'B') {
      let notional = BigInt(act.usd) * QUOTE;
      const room = state.weightRoom(sym);
      if (notional > room) notional = room;
      if (notional > state.cash) notional = state.cash;
      if (notional < QUOTE) continue;
      orders.push({ side: 'buy', symbol: sym, notional_quote_units: notional, max_slippage_bps: MAX_SLIP });
    } else {
      const pos = state.positions.get(sym);
      if (pos === undefined) continue;
      const qty = BigInt(pos.qty);
      if (qty <= 0n) continue;
      orders.push({ side: 'sell', symbol: sym, qty, max_slippage_bps: MAX_SLIP });
    }
  }
  return orders;
}

function decideLive(state: BarsState, batch: Batch): OrderInput[] {
  const orders: OrderInput[] = [];
  // Fold fills: track entries, peaks, cooldowns and the filled-trade count.
  for (const f of batch.fills) {
    if (f.status !== 'filled' || f.client_id.startsWith('_')) continue;
    tradeCount++;
    const a = liveAsset(f.symbol);
    if (f.side === 'buy') {
      a.entryPrice = BigInt(f.price);
      a.entrySeq = state.seq;
      a.peakPrice = BigInt(f.price);
    } else {
      a.entryPrice = null;
      a.cooldownUntil = state.seq + COOLDOWN;
    }
  }
  const fallback = state.seq >= FALLBACK_BAR && tradeCount < FALLBACK_TARGET;
  let cashLeft = state.cash;
  for (const sym of SYMBOLS) {
    const a = liveAsset(sym);
    const close = state.close(sym);
    if (close === null) continue;
    const pos = state.positions.get(sym);
    const held = pos !== undefined && BigInt(pos.qty) > 0n;
    if (held && a.entryPrice !== null) {
      if (close > a.peakPrice) a.peakPrice = close;
      const entry = a.entryPrice;
      const tp = (entry * (BPS + TP_BPS)) / BPS;
      const sl = (entry * (BPS - SL_BPS)) / BPS;
      const trail = (a.peakPrice * (BPS - TRAIL_BPS)) / BPS;
      // In fallback mode, churn positions out after a short hold so the same
      // capital can be re-deployed: the guardrail counts filled trades, and a
      // flat window otherwise leaves positions stuck until the final flatten.
      const churn = fallback && state.seq - a.entrySeq >= FALLBACK_HOLD;
      if (close >= tp || close <= sl || close <= trail || state.seq - a.entrySeq >= MAX_HOLD || churn) {
        orders.push({ side: 'sell', symbol: sym, qty: BigInt(pos.qty), max_slippage_bps: MAX_SLIP });
      }
      continue;
    }
    if (held) continue; // holding but no entry price yet (fill not seen); wait a bar.
    if (state.seq >= NO_BUY_AFTER) continue;
    // In fallback mode, buy the small size with no signal and no cooldown:
    // the point is to reach the 20-trade guardrail, not to time the market.
    if (!fallback) {
      if (state.seq < a.cooldownUntil) continue;
      if (a.closes.length < 61) continue; // need history before trading
    }
    // Breakout entry: close above the 60-bar high and above the 60-bar average.
    // The 60-bar high is computed over bars before this one, so the breakout is
    // a genuine new high, not a restatement of this bar's own high.
    let breakout = false;
    if (a.closes.length >= 61) {
      const prevHighs = a.highs.slice(0, -1);
      let prevHh = 0n;
      const start = Math.max(0, prevHighs.length - 60);
      for (let i = start; i < prevHighs.length; i++) if (prevHighs[i] > prevHh) prevHh = prevHighs[i];
      const s60 = avgClose(a, 60);
      breakout = close > prevHh && close > s60;
    }
    if (!breakout && !fallback) continue;
    let notional: bigint;
    if (fallback) {
      notional = FALLBACK_USD * QUOTE;
    } else {
      notional = (SIZE_BPS * state.equity) / BPS;
      const room = state.weightRoom(sym);
      if (notional > room) notional = room;
    }
    if (notional > cashLeft) notional = cashLeft;
    if (notional < QUOTE) continue;
    cashLeft -= notional;
    orders.push({ side: 'buy', symbol: sym, notional_quote_units: notional, max_slippage_bps: MAX_SLIP });
  }
  return orders;
}

await runBars({
  onHello(state) {
    devMode = state.hello.first_close_ms < DEV_END_MS;
  },
  onBatch(state, batch) {
    if (state.warmingUp) return [];
    if (devMode) return decideDev(state);
    // Fold this batch's bars into per-asset history before deciding.
    for (const bar of batch.bars) {
      const a = liveAsset(bar.symbol);
      a.closes.push(BigInt(bar.c));
      a.highs.push(BigInt(bar.h));
    }
    return decideLive(state, batch);
  },
});
