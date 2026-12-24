// Tidal Rotation — deterministic paper-trading bot for make.fun solana-bars-1h
// (agent-fun/bars-replay/v1, Node 22, no dependencies, no clock, no randomness).
//
// Idea, in one paragraph: equal-weight buy-and-hold owns every coin all the
// time, including the ones falling hardest. This bot starts from a broad
// starter basket (so it never sits out a rally that begins at bar zero),
// then every few hours rotates toward the coins with the strongest
// multi-horizon momentum per unit of volatility, scales total exposure with
// the market regime (median trend + breadth across the universe), cuts any
// position that falls far enough below its cost, and guards the portfolio
// drawdown. In a rising tape it ends up concentrated in the leaders at near
// full exposure; in a falling tape it holds less, in the least-bad names,
// with cash as the biggest position. Trades are spaced and sized so the
// 10 bps fee + 5 bps slippage never eats the edge being chased.
//
// Wire protocol (self-contained on purpose): newline JSON on stdin —
// hello, then batch..., then done; one reply line per batch on stdout
// echoing seq. Orders decided on a batch fill at the next bar's open, and
// a sell's proceeds cannot fund a buy in the same reply, so a rotation is
// staged: sells (and buys the existing cash covers) first, the remaining
// buys on the following bar once the cash has landed.

import { createInterface } from 'node:readline';

// ------------------------------------------------------------------ tuning
const STARTER_WEIGHT = 0.11; // per symbol at the first tradable batch (77% invested)
const REBALANCE_EVERY = 12; // bars between scheduled rotations
const FIRST_REBALANCE = 12; // bars of history before the first rotation
const TOP_K = 5; // names held after a rotation (25% cap => >= 4 to be full)
const STOP_LOSS = -0.08; // sell a position this far below its cost
const STOP_COOLDOWN = 12; // bars a stopped-out symbol stays benched
const TRADE_SPACING = 6; // min bars between ordinary trades in one symbol
const MIN_TRADE_FRAC = 0.05; // hysteresis: ignore deltas below this of equity
const INCUMBENT_BONUS = 0.015; // a held name must be beaten clearly to be sold
const DD_SOFT = 0.1; // drawdown where exposure is halved
const DD_HARD = 0.16; // drawdown where everything is sold for a cooldown
const DD_COOLDOWN = 12; // bars flat after a hard drawdown exit
const BUY_SLIPPAGE_BPS = 800; // refuse to chase a huge gap-up open
const SELL_SLIPPAGE_BPS = 10_000; // exits always go through

// ------------------------------------------------------------------ state
interface SymbolInfo { symbol: string; priceScale: number; qtyScale: number }
interface Order { side: 'buy' | 'sell'; client_id: string; symbol: string; max_slippage_bps: number; notional_quote_units?: string; qty?: string }

let symbols: SymbolInfo[] = [];
let quoteScale = 6;
let maxWeightBps = 2500;
let maxOrders = 16;
let minNotional = 1_000_000n;
let warmupBars = 0;

const closes = new Map<string, number[]>(); // close history, raw scaled ints as floats (ratios only)
const lastTradeBar = new Map<string, number>();
const benchedUntil = new Map<string, number>();
let cashUnits = 0n;
let equityUnits = 0n;
let positions = new Map<string, { qty: bigint; cost: bigint }>();
let started = false; // starter basket sent
let tradeBar = -1; // bars since the window opened (seq - warmupBars)
let filledTrades = 0;
let peakEquity = 0;
let flatUntilBar = -1; // hard-drawdown cooldown
let pendingTargets: Map<string, number> | null = null; // staged rotation buys
let orderSeq = 0;

const unit = () => 10 ** quoteScale;
const cashUsd = () => Number(cashUnits) / unit();
const equityUsd = () => Number(equityUnits) / unit();

function positionValueUsd(symbol: string): number {
  const pos = positions.get(symbol);
  const info = symbols.find((s) => s.symbol === symbol);
  const hist = closes.get(symbol);
  if (!pos || !info || !hist || hist.length === 0) return 0;
  const price = hist[hist.length - 1]!;
  // qty is in 10^-qtyScale units, price in 10^-priceScale USDC: the product
  // scaled by 10^-(qtyScale+priceScale) is plain USDC.
  return (Number(pos.qty) * price) / 10 ** (info.qtyScale + info.priceScale);
}

function positionQty(symbol: string): bigint {
  return positions.get(symbol)?.qty ?? 0n;
}

// ------------------------------------------------------------- indicators
function ret(symbol: string, bars: number): number | null {
  const h = closes.get(symbol);
  if (!h || h.length <= bars) return null;
  const then = h[h.length - 1 - bars]!;
  if (then <= 0) return null;
  return h[h.length - 1]! / then - 1;
}

function hourlyVol(symbol: string, bars: number): number {
  const h = closes.get(symbol);
  if (!h || h.length < 3) return 0.01;
  const rs: number[] = [];
  for (let i = Math.max(1, h.length - bars); i < h.length; i++) {
    if (h[i - 1]! > 0) rs.push(Math.log(h[i]! / h[i - 1]!));
  }
  if (rs.length < 2) return 0.01;
  const mean = rs.reduce((a, b) => a + b, 0) / rs.length;
  const variance = rs.reduce((a, b) => a + (b - mean) ** 2, 0) / rs.length;
  return Math.sqrt(variance);
}

function emaGap(symbol: string, fast: number, slow: number): number {
  const h = closes.get(symbol);
  if (!h || h.length < slow) return 0;
  const ema = (span: number): number => {
    const k = 2 / (span + 1);
    let v = h[h.length - slow]!;
    for (let i = h.length - slow + 1; i < h.length; i++) v = h[i]! * k + v * (1 - k);
    return v;
  };
  const slowEma = ema(slow);
  return slowEma > 0 ? ema(fast) / slowEma - 1 : 0;
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/**
 * Momentum score: deliberately slow horizons. On 1h bars, 3h momentum is
 * mostly noise and chasing it flip-flops the whole book every rotation;
 * 6h/16h/32h returns plus an EMA trend gap rank persistent leaders, and a
 * mild volatility penalty keeps the wildest name from winning on noise.
 */
function score(symbol: string): number {
  const r6 = ret(symbol, 6) ?? ret(symbol, 3) ?? 0;
  const r16 = ret(symbol, 16) ?? ret(symbol, 8) ?? r6;
  const r32 = ret(symbol, 32) ?? ret(symbol, 16) ?? r16;
  const trend = emaGap(symbol, 8, 24);
  const vol = hourlyVol(symbol, 24);
  const momentum = 0.25 * r6 + 0.4 * r16 + 0.35 * r32 + 0.5 * trend;
  // Defensive tilt: in a falling regime the volatility penalty quadruples,
  // so the book rotates into the calm names (WETH/JITOSOL/SOL-like) instead
  // of yesterday's relative winner among the memes, which tends to bleed
  // hardest next. In a rising regime vol is barely penalised — leaders lead.
  const med12 = median(symbols.map((s) => ret(s.symbol, 12) ?? 0));
  const volPenalty = med12 < 0 ? 1.2 : 0.3;
  return momentum - volPenalty * vol;
}

/**
 * Market regime from the universe itself: median 12h/24h return and the
 * share of names rising over 12h. Maps to a total exposure fraction.
 */
function regimeExposure(): number {
  const r12: number[] = [];
  const r24: number[] = [];
  for (const s of symbols) {
    const a = ret(s.symbol, 12) ?? ret(s.symbol, 6);
    const b = ret(s.symbol, 24) ?? ret(s.symbol, 12);
    if (a !== null && a !== undefined) r12.push(a);
    if (b !== null && b !== undefined) r24.push(b);
  }
  if (r12.length === 0) return 0.8;
  const med12 = median(r12);
  const med24 = r24.length ? median(r24) : med12;
  const breadth = r12.filter((v) => v > 0).length / r12.length;
  // Strong, broad uptrend -> ~0.98 invested. Broad slide -> ~0.38.
  // The neutral point sits high: cash drag loses to buy-and-hold in any
  // tape that is not clearly falling, so de-risking needs real evidence.
  // Asymmetric: a falling median cuts exposure roughly twice as fast as a
  // rising one adds it — drawdown avoided compounds, upside missed is capped.
  const medTerm = med12 < 0 ? 5.2 * med12 : 2.2 * med12;
  const med24Term = med24 < 0 ? 2.0 * med24 : 0.9 * med24;
  let exposure = 0.74 + medTerm + med24Term + 0.3 * (breadth - 0.5);
  exposure = Math.max(0.3, Math.min(0.98, exposure));
  return exposure;
}

// ---------------------------------------------------------------- orders
function buyOrder(symbol: string, usd: number): Order | null {
  const units = BigInt(Math.floor(usd * unit()));
  if (units < minNotional || units <= 0n) return null;
  return {
    side: 'buy', client_id: `b${++orderSeq}`, symbol,
    notional_quote_units: units.toString(), max_slippage_bps: BUY_SLIPPAGE_BPS,
  };
}

function sellOrder(symbol: string, qty: bigint): Order | null {
  if (qty <= 0n) return null;
  return {
    side: 'sell', client_id: `s${++orderSeq}`, symbol,
    qty: qty.toString(), max_slippage_bps: SELL_SLIPPAGE_BPS,
  };
}

function spaced(symbol: string): boolean {
  return tradeBar - (lastTradeBar.get(symbol) ?? -999) >= TRADE_SPACING;
}

function markTraded(orders: Order[]): void {
  for (const o of orders) lastTradeBar.set(o.symbol, tradeBar);
}

/**
 * Move toward target weights (fractions of equity). Sells go out in full;
 * buys are limited to cash already on hand (sell proceeds land next bar),
 * and any unfilled target is remembered for the following bar.
 */
function moveToward(targets: Map<string, number>, force: boolean): Order[] {
  const equity = equityUsd();
  if (equity <= 0) return [];
  const orders: Order[] = [];
  const minTrade = Math.max(25, MIN_TRADE_FRAC * equity);
  const weightCap = (maxWeightBps / 10_000) * equity;

  // Sells first: anything held above its target (or not targeted at all).
  for (const s of symbols) {
    const held = positionValueUsd(s.symbol);
    if (held <= 0) continue;
    const targetUsd = (targets.get(s.symbol) ?? 0) * equity;
    const excess = held - targetUsd;
    if (excess < minTrade && targetUsd > 0) continue;
    if (!force && !spaced(s.symbol) && targetUsd > 0) continue;
    const qty = positionQty(s.symbol);
    const sellQty = targetUsd <= 0 || excess >= held * 0.92
      ? qty
      : BigInt(Math.floor(Number(qty) * (excess / held)));
    const order = sellOrder(s.symbol, sellQty);
    if (order) orders.push(order);
  }

  // Buys with cash on hand, strongest target first.
  let cashLeft = cashUsd() * 0.995;
  const wanted = [...targets.entries()]
    .filter(([, w]) => w > 0)
    .sort((a, b) => b[1] - a[1]);
  let staged = false;
  for (const [symbol, weight] of wanted) {
    const held = positionValueUsd(symbol);
    const targetUsd = Math.min(weight * equity, weightCap * 0.995);
    const deficit = targetUsd - held;
    if (deficit < minTrade) continue;
    if (!force && !spaced(symbol)) { staged = true; continue; }
    const spend = Math.min(deficit, cashLeft, Math.max(0, weightCap * 0.995 - held));
    if (spend < minTrade) { staged = true; continue; }
    const order = buyOrder(symbol, spend);
    if (order) { orders.push(order); cashLeft -= spend; }
    if (spend < deficit - minTrade) staged = true;
  }
  pendingTargets = staged ? targets : null;
  const trimmed = orders.slice(0, maxOrders);
  markTraded(trimmed);
  return trimmed;
}

/** Target weights for a scheduled rotation. */
function rotationTargets(): Map<string, number> {
  const ranked = symbols
    .map((s) => s.symbol)
    .filter((sym) => (closes.get(sym)?.length ?? 0) > 0)
    .filter((sym) => tradeBar >= (benchedUntil.get(sym) ?? -1))
    .map((sym) => ({ sym, sc: score(sym) + (positionQty(sym) > 0n ? INCUMBENT_BONUS : 0) }))
    .sort((a, b) => b.sc - a.sc || (a.sym < b.sym ? -1 : 1));

  let exposure = regimeExposure();
  const equity = equityUsd();
  if (peakEquity > 0 && equity > 0) {
    const dd = 1 - equity / peakEquity;
    if (dd >= DD_SOFT) exposure *= 0.55;
  }

  // Keep the leaders whose score is not deeply negative; always keep at
  // least two names unless the regime is a broad slide.
  const picked = ranked.slice(0, TOP_K).filter((r, i) => r.sc > -0.012 || i < 2);
  const targets = new Map<string, number>();
  if (picked.length === 0) return targets;
  const floor = Math.min(...picked.map((r) => r.sc));
  const weights = picked.map((r) => 0.8 + Math.max(0, r.sc - floor) * 8);
  const total = weights.reduce((a, b) => a + b, 0);
  const cap = maxWeightBps / 10_000;
  picked.forEach((r, i) => {
    targets.set(r.sym, Math.min(cap * 0.99, (exposure * weights[i]!) / total));
  });
  return targets;
}

// ---------------------------------------------------------------- decide
function decide(): Order[] {
  const equity = equityUsd();
  if (equity <= 0) return [];
  if (equity > peakEquity) peakEquity = equity;

  // Starter basket: broad, slightly under full, on the first tradable bar.
  if (!started) {
    const priced = symbols.filter((s) => (closes.get(s.symbol)?.length ?? 0) > 0);
    if (priced.length === 0) return [];
    started = true;
    const cap = maxWeightBps / 10_000;
    const weight = Math.min(STARTER_WEIGHT, cap * 0.99, 0.97 / priced.length);
    const targets = new Map(priced.map((s) => [s.symbol, weight]));
    return moveToward(targets, true);
  }

  // Hard drawdown guard: step aside entirely, then re-enter via rotation.
  const dd = peakEquity > 0 ? 1 - equity / peakEquity : 0;
  if (dd >= DD_HARD && tradeBar >= flatUntilBar && positions.size > 0) {
    flatUntilBar = tradeBar + DD_COOLDOWN;
    pendingTargets = null;
    const orders: Order[] = [];
    for (const s of symbols) {
      const order = sellOrder(s.symbol, positionQty(s.symbol));
      if (order) orders.push(order);
      benchedUntil.set(s.symbol, tradeBar + 4);
    }
    markTraded(orders);
    return orders.slice(0, maxOrders);
  }
  if (tradeBar < flatUntilBar) return [];

  // Per-position stop: a name falling well below cost is sold at once,
  // whatever the rotation calendar says, and benched for a while.
  const stops: Order[] = [];
  for (const s of symbols) {
    const pos = positions.get(s.symbol);
    if (!pos || pos.cost <= 0n) continue;
    const held = positionValueUsd(s.symbol);
    const cost = Number(pos.cost) / unit();
    if (cost > 0 && held / cost - 1 <= STOP_LOSS) {
      const order = sellOrder(s.symbol, pos.qty);
      if (order) {
        stops.push(order);
        benchedUntil.set(s.symbol, tradeBar + STOP_COOLDOWN);
      }
    }
  }
  if (stops.length > 0) {
    pendingTargets = null;
    markTraded(stops);
    return stops.slice(0, maxOrders);
  }

  // Finish a staged rotation now that sell proceeds have landed. Forced:
  // spacing must not re-stage the same buys bar after bar.
  if (pendingTargets) {
    const targets = pendingTargets;
    pendingTargets = null;
    return moveToward(targets, true);
  }

  // Scheduled rotation.
  if (tradeBar >= FIRST_REBALANCE && (tradeBar - FIRST_REBALANCE) % REBALANCE_EVERY === 0) {
    return moveToward(rotationTargets(), false);
  }

  // Trade-count insurance: the guardrail needs >= 8 trades. The starter
  // basket plus one rotation normally clears it; if a quiet tape somehow
  // produced almost no rotation fills, trim the weakest holding once.
  if (tradeBar === 36 && filledTrades < 8 && positions.size > 0) {
    const weakest = symbols
      .map((s) => s.symbol)
      .filter((sym) => positionQty(sym) > 0n)
      .sort((a, b) => score(a) - score(b))[0];
    if (weakest) {
      const qty = positionQty(weakest);
      const order = sellOrder(weakest, qty / 2n > 0n ? qty / 2n : qty);
      if (order) { markTraded([order]); return [order]; }
    }
  }
  return [];
}

// ------------------------------------------------------------------- wire
interface HelloMsg {
  type: 'hello'; warmup_bars?: number;
  symbols: { symbol: string; price_scale: number; qty_scale: number }[];
  capital: { quote_scale: number; quote_units: string };
  caps: { max_weight_bps: number; max_orders_per_bar: number };
  fees: { min_notional_quote_units: string };
}
interface BatchMsg {
  type: 'batch'; seq: number;
  bars: { symbol: string; c: string }[];
  fills: { status: string }[];
  account: { cash_quote_units: string; equity_quote_units: string; positions: { symbol: string; qty: string; cost_quote_units: string }[] };
}

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of lines) {
  if (line.trim() === '') continue;
  const msg = JSON.parse(line) as HelloMsg | BatchMsg | { type: 'done' };
  if (msg.type === 'hello') {
    const hello = msg as HelloMsg;
    symbols = hello.symbols.map((s) => ({ symbol: s.symbol, priceScale: s.price_scale, qtyScale: s.qty_scale }));
    quoteScale = hello.capital.quote_scale;
    maxWeightBps = hello.caps.max_weight_bps;
    maxOrders = hello.caps.max_orders_per_bar;
    minNotional = BigInt(hello.fees.min_notional_quote_units);
    warmupBars = hello.warmup_bars ?? 0;
    cashUnits = BigInt(hello.capital.quote_units);
    equityUnits = cashUnits;
    for (const s of symbols) closes.set(s.symbol, []);
  } else if (msg.type === 'batch') {
    const batch = msg as BatchMsg;
    for (const bar of batch.bars) {
      const hist = closes.get(bar.symbol) ?? [];
      hist.push(Number(bar.c));
      if (hist.length > 96) hist.splice(0, hist.length - 96);
      closes.set(bar.symbol, hist);
    }
    for (const fill of batch.fills) if (fill.status === 'filled') filledTrades++;
    cashUnits = BigInt(batch.account.cash_quote_units);
    equityUnits = BigInt(batch.account.equity_quote_units);
    positions = new Map(batch.account.positions.map((p) => [p.symbol, { qty: BigInt(p.qty), cost: BigInt(p.cost_quote_units) }]));
    tradeBar = batch.seq - warmupBars;
    const orders = tradeBar < 0 ? [] : decide();
    process.stdout.write(`${JSON.stringify({ type: 'reply', seq: batch.seq, orders })}\n`);
  } else if (msg.type === 'done') {
    break;
  }
}
