// The AI Agent Arena: the pieces every agent and the engine share. Pure: no I/O, no clock, no Math.random.
//
// A tape is a set of assets, each a series of prices (oldest first; the last one is live). An agent's book is cash
// plus positions; its equity is cash + sum(qty * price). Agents do not place orders: each step they name target
// weights (a fraction of equity per asset, negative for short, gross at most 1) and the engine trades toward them.
// That keeps every strategy honest about the same costs: a fee and slippage on every fill, no leverage.

export type AssetKind = "crypto" | "gold" | "stock" | "prediction";

export interface Asset {
  id: string;
  label: string;
  kind: AssetKind;
  /** Where the prices come from, for the screen ("Gemini", "Gemini Predictions", "Yahoo", "replay"). */
  source: string;
  /** Prices, oldest first, one per minute; the last one is the live price. */
  px: number[];
  /** Timestamps (ms) for px. */
  t: number[];
}

export interface Tape {
  at: number;
  assets: Record<string, Asset>;
}

export interface Position {
  qty: number;
  /** Average entry price (for the screen's "in at" line). */
  avg: number;
}

export interface Book {
  cash: number;
  pos: Record<string, Position>;
}

export interface Trade {
  t: number;
  asset: string;
  side: "buy" | "sell";
  qty: number;
  px: number;
  /** The agent's reason, in its own voice. */
  why: string;
}

export const START_CASH = 10_000;
/** Per fill: 10 bps fee and 5 bps slippage against the trader (crypto-exchange-like; prediction contracts too). */
export const FEE = 0.001;
export const SLIP = 0.0005;
/** Trades smaller than this share of equity are skipped (no churning pennies). */
export const MIN_TRADE = 0.02;

export function newBook(cash = START_CASH): Book {
  return { cash, pos: {} };
}

export function last(a: Asset | undefined): number | null {
  if (!a || !a.px.length) return null;
  const p = a.px[a.px.length - 1]!;
  return Number.isFinite(p) && p > 0 ? p : null;
}

export function equityOf(b: Book, tape: Tape): number {
  let e = b.cash;
  for (const [id, p] of Object.entries(b.pos)) {
    const px = last(tape.assets[id]);
    if (px !== null) e += p.qty * px;
    else e += p.qty * p.avg;
  }
  return e;
}

/** Current weights (signed fraction of equity) per asset. */
export function weightsOf(b: Book, tape: Tape): Record<string, number> {
  const eq = equityOf(b, tape);
  const out: Record<string, number> = {};
  if (eq <= 0) return out;
  for (const [id, p] of Object.entries(b.pos)) {
    const px = last(tape.assets[id]) ?? p.avg;
    if (p.qty !== 0) out[id] = (p.qty * px) / eq;
  }
  return out;
}

/** Scale targets so gross exposure is at most `gross`, dropping unknown assets and non-finite weights. */
export function clampTargets(targets: Record<string, number>, tape: Tape, gross = 1, allowShort = true): Record<string, number> {
  const t: Record<string, number> = {};
  for (const [id, w] of Object.entries(targets)) {
    if (!Number.isFinite(w) || last(tape.assets[id]) === null) continue;
    // Prediction contracts are YES shares: long only (a short YES is a long NO, which is not on the tape).
    const kind = tape.assets[id]!.kind;
    t[id] = allowShort && kind !== "prediction" ? w : Math.max(0, w);
  }
  const g = Object.values(t).reduce((a, w) => a + Math.abs(w), 0);
  if (g > gross) for (const id of Object.keys(t)) t[id] = (t[id]! * gross) / g;
  return t;
}

/**
 * Trade the book toward target weights at the live prices, paying fee and slippage on every fill. Positions not
 * named in targets are held as they are unless `flatten` is set. Returns the fills.
 */
export function rebalance(b: Book, tape: Tape, targets: Record<string, number>, why: string, now: number, opts: { flatten?: boolean; minTrade?: number } = {}): Trade[] {
  const eq = equityOf(b, tape);
  if (eq <= 0) return [];
  const want = { ...targets };
  if (opts.flatten) for (const id of Object.keys(b.pos)) if (!(id in want)) want[id] = 0;
  const fills: Trade[] = [];
  // Sells first, so their cash is there for the buys.
  const order = Object.keys(want).sort((a, c) => (want[a]! - (weightsOf(b, tape)[a] ?? 0)) - (want[c]! - (weightsOf(b, tape)[c] ?? 0)));
  for (const id of order) {
    const px = last(tape.assets[id]);
    if (px === null) continue;
    const cur = b.pos[id]?.qty ?? 0;
    const target = (want[id]! * eq) / px;
    const dq = target - cur;
    if (Math.abs(dq * px) < (opts.minTrade ?? MIN_TRADE) * eq && !(want[id] === 0 && cur !== 0)) continue;
    if (dq === 0) continue;
    const side = dq > 0 ? "buy" : "sell";
    // Prediction contracts are priced in [0, 1]: slippage moves them in probability, capped inside the range.
    const fillPx = side === "buy" ? px * (1 + SLIP) : px * (1 - SLIP);
    const notional = Math.abs(dq) * fillPx;
    const fee = notional * FEE;
    if (side === "buy") {
      // Never spend cash that is not there (rounding, or a long bought after a short was covered).
      const room = Math.max(0, b.cash - fee);
      const q = Math.min(Math.abs(dq), room / fillPx);
      if (q * fillPx < 1) continue;
      b.cash -= q * fillPx + q * fillPx * FEE;
      move(b, id, q, fillPx);
      fills.push({ t: now, asset: id, side, qty: q, px: fillPx, why });
    } else {
      b.cash += notional - fee;
      move(b, id, dq, fillPx);
      fills.push({ t: now, asset: id, side, qty: Math.abs(dq), px: fillPx, why });
    }
  }
  return fills;
}

function move(b: Book, id: string, dq: number, px: number): void {
  const p = b.pos[id] ?? { qty: 0, avg: px };
  const q = p.qty + dq;
  // Average price only moves when adding in the same direction.
  if (Math.sign(dq) === Math.sign(p.qty) || p.qty === 0) p.avg = (p.avg * Math.abs(p.qty) + px * Math.abs(dq)) / Math.max(1e-12, Math.abs(q));
  else if (Math.sign(q) !== Math.sign(p.qty) && q !== 0) p.avg = px; // flipped through zero
  p.qty = Math.abs(q) < 1e-12 ? 0 : q;
  if (p.qty === 0) delete b.pos[id];
  else b.pos[id] = p;
}

// ---------------------------------------------------------------- indicators

/** Log returns of a series. */
export function rets(px: number[]): number[] {
  const r: number[] = [];
  for (let i = 1; i < px.length; i++) if (px[i - 1]! > 0 && px[i]! > 0) r.push(Math.log(px[i]! / px[i - 1]!));
  return r;
}

export function mean(xs: number[]): number {
  return xs.length ? xs.reduce((a, x) => a + x, 0) / xs.length : 0;
}

export function sd(xs: number[]): number {
  if (xs.length < 2) return 0;
  const m = mean(xs);
  return Math.sqrt(xs.reduce((a, x) => a + (x - m) ** 2, 0) / (xs.length - 1));
}

export function sma(px: number[], n: number): number | null {
  if (px.length < n || n < 1) return null;
  return mean(px.slice(-n));
}

/** Exponential moving average over the whole series (alpha = 2 / (n + 1)). */
export function ema(px: number[], n: number): number | null {
  if (px.length < n || n < 1) return null;
  const a = 2 / (n + 1);
  let e = mean(px.slice(0, n));
  for (let i = n; i < px.length; i++) e = a * px[i]! + (1 - a) * e;
  return e;
}

/** z-score of the last price against the last n prices. */
export function zscore(px: number[], n: number): number | null {
  if (px.length < n || n < 3) return null;
  const w = px.slice(-n);
  const s = sd(w);
  return s > 0 ? (px[px.length - 1]! - mean(w)) / s : 0;
}

/** Highest and lowest of the n prices before the last one (a Donchian channel). */
export function channel(px: number[], n: number): { hi: number; lo: number } | null {
  if (px.length < n + 1) return null;
  const w = px.slice(-n - 1, -1);
  return { hi: Math.max(...w), lo: Math.min(...w) };
}

/** Per-bar volatility of log returns over the last n bars. */
export function vol(px: number[], n: number): number | null {
  const r = rets(px.slice(-(n + 1)));
  return r.length >= 3 ? sd(r) : null;
}

/** Relative strength index (Wilder's smoothing). */
export function rsi(px: number[], n = 14): number | null {
  if (px.length < n + 1) return null;
  let up = 0;
  let dn = 0;
  for (let i = 1; i <= n; i++) {
    const d = px[i]! - px[i - 1]!;
    if (d > 0) up += d;
    else dn -= d;
  }
  up /= n;
  dn /= n;
  for (let i = n + 1; i < px.length; i++) {
    const d = px[i]! - px[i - 1]!;
    up = (up * (n - 1) + Math.max(0, d)) / n;
    dn = (dn * (n - 1) + Math.max(0, -d)) / n;
  }
  if (dn === 0) return 100;
  return 100 - 100 / (1 + up / dn);
}

// ---------------------------------------------------------------- randomness and stats

/** Seeded uniform generator (mulberry32): the same seed always gives the same night. */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function gauss(r: () => number): number {
  return Math.sqrt(-2 * Math.log(1 - r())) * Math.cos(2 * Math.PI * r());
}

export function hashStr(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return h >>> 0;
}

export interface Stats {
  /** Return over the run, as a fraction. */
  ret: number;
  /** Annualised Sharpe ratio of per-step returns (steps of `stepMin` minutes), 0 when flat. */
  sharpe: number;
  /** Largest peak-to-trough fall, as a fraction (positive). */
  maxDd: number;
  trades: number;
  /** Share of closed round trips that made money (null with none). */
  hit: number | null;
}

export function statsOf(equity: number[], trades: Trade[], stepMin = 1): Stats {
  const e = equity.filter((x) => Number.isFinite(x));
  const ret = e.length >= 2 && e[0]! > 0 ? e[e.length - 1]! / e[0]! - 1 : 0;
  const r: number[] = [];
  for (let i = 1; i < e.length; i++) if (e[i - 1]! > 0) r.push(e[i]! / e[i - 1]! - 1);
  const s = sd(r);
  const perYear = (365 * 24 * 60) / stepMin;
  const sharpe = s > 1e-12 ? (mean(r) / s) * Math.sqrt(perYear) : 0;
  let peak = -Infinity;
  let maxDd = 0;
  for (const x of e) {
    peak = Math.max(peak, x);
    if (peak > 0) maxDd = Math.max(maxDd, (peak - x) / peak);
  }
  // Round trips: a sell after a buy (or a buy after a sell) on the same asset, scored by the price change.
  const lastEntry: Record<string, Trade> = {};
  let wins = 0;
  let closed = 0;
  for (const t of trades) {
    const prev = lastEntry[t.asset];
    if (prev && prev.side !== t.side) {
      closed++;
      if ((prev.side === "buy" && t.px > prev.px) || (prev.side === "sell" && t.px < prev.px)) wins++;
    }
    lastEntry[t.asset] = t;
  }
  return { ret, sharpe: Math.max(-99, Math.min(99, sharpe)), maxDd, trades: trades.length, hit: closed ? wins / closed : null };
}

// ---------------------------------------------------------------- how different are the agents?

/** Pearson correlation of two equal-length series; null when either never moves. */
export function corr(a: number[], b: number[]): number | null {
  const n = Math.min(a.length, b.length);
  if (n < 3) return null;
  const ma = mean(a.slice(0, n));
  const mb = mean(b.slice(0, n));
  let sab = 0;
  let saa = 0;
  let sbb = 0;
  for (let i = 0; i < n; i++) {
    const x = a[i]! - ma;
    const y = b[i]! - mb;
    sab += x * y;
    saa += x * x;
    sbb += y * y;
  }
  if (saa < 1e-18 || sbb < 1e-18) return null;
  return Math.max(-1, Math.min(1, sab / Math.sqrt(saa * sbb)));
}

/**
 * Pairwise correlations of the agents' per-step returns, and the effective number of independent strategies among
 * the ones that moved: the participation ratio of the correlation matrix's eigenvalues, (Σλ)² / Σλ² = n² / Σ_ij ρ_ij².
 * n identical strategies give 1; n uncorrelated ones give n.
 */
export function diversity(returns: number[][]): { corr: (number | null)[][]; effN: number | null; active: number } {
  const m = returns.map((a, i) => returns.map((b, j) => (i === j ? (sd(a) > 1e-12 ? 1 : null) : corr(a, b))));
  const live = returns.map((_, i) => m[i]![i] === 1);
  const idx = live.flatMap((ok, i) => (ok ? [i] : []));
  const n = idx.length;
  let ss = 0;
  for (const i of idx) for (const j of idx) ss += (m[i]![j] ?? 0) ** 2;
  return { corr: m, effN: n ? (n * n) / ss : null, active: n };
}
