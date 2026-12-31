// Risk (docs/prd/05-risk.md): what a bettor's whole slip can pay at settlement, and what the market maker can lose.
// Pure. The futures are the fair-odds simulation's own (market.ts eachScenario), so the risk numbers and the fair
// odds never disagree about the world.
import { type Tape } from "./core";
import { type Holder, type Pool, cost, eachScenario, openPool } from "./market";

/** A slip: shares by bet key ("<agent>" wins, "py:<agent>" ends in profit, "pn:<agent>" ends flat or down). */
export type Slip = Record<string, number>;

/** Equities within half a cent are a dead heat, as at settlement. */
const TIE = 0.005;

/** What a slip pays in one future: winner shares split across a tie, and both sides of every prop. */
export function slipPayout(slip: Slip, ids: string[], eq: ArrayLike<number>, bankroll: number): number {
  let top = -Infinity;
  for (let j = 0; j < ids.length; j++) top = Math.max(top, eq[j]!);
  let k = 0;
  for (let j = 0; j < ids.length; j++) if (Math.abs(eq[j]! - top) < TIE) k++;
  let pay = 0;
  for (let j = 0; j < ids.length; j++) {
    const id = ids[j]!;
    const e = eq[j]!;
    if (Math.abs(e - top) < TIE) pay += (slip[id] ?? 0) / k;
    pay += e > bankroll + TIE ? slip[`py:${id}`] ?? 0 : slip[`pn:${id}`] ?? 0;
  }
  return pay;
}

/** Every slip's payout in each of the same `sims` futures (one pass, so a before and an after see the same world). */
export function payouts(holders: Holder[], tape: Tape, minutes: number, slips: Slip[], sims: number, seed: number, bankroll: number): number[][] {
  const ids = holders.map((h) => h.id);
  const out = slips.map(() => [] as number[]);
  eachScenario(holders, tape, minutes, sims, seed, (eq) => {
    slips.forEach((s, i) => out[i]!.push(slipPayout(s, ids, eq, bankroll)));
  });
  return out;
}

export interface Bucket {
  /** P&L against the basis: a value (a distinct outcome) or a range [lo, hi). */
  lo: number;
  hi: number;
  p: number;
}

export interface RiskReport {
  n: number;
  /** Mean payout, its standard deviation, and the basis it is measured against (what cashing out now gets). */
  ev: number;
  sd: number;
  basis: number;
  /** P(the slip pays nothing at all). */
  pZero: number;
  /** P(it pays less than the basis). */
  pBelow: number;
  /** 95% value at risk and expected shortfall of payout − basis, as losses (0 when even the worst 5% is ahead). */
  var95: number;
  es95: number;
  /** Payout quantiles: 5%, 25%, 50%, 75%, 95%. */
  q: [number, number, number, number, number];
  /** The shape of payout − basis: each distinct outcome when there are few, else ten equal bins. */
  shape: Bucket[];
}

function quantile(sorted: number[], p: number): number {
  if (!sorted.length) return 0;
  const i = (sorted.length - 1) * p;
  const lo = Math.floor(i);
  const hi = Math.ceil(i);
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (i - lo);
}

/**
 * Risk of a payout distribution against a basis. VaR is the loss at the 5th percentile of payout − basis; ES is the
 * mean loss over the worst 5% of futures (the tail beyond VaR, with the boundary future weighted fractionally so
 * ES ≥ VaR holds exactly on discrete distributions).
 */
export function riskOf(pay: number[], basis: number): RiskReport {
  const n = pay.length;
  const sorted = [...pay].sort((a, b) => a - b);
  const ev = n ? pay.reduce((a, x) => a + x, 0) / n : 0;
  const sd = n > 1 ? Math.sqrt(pay.reduce((a, x) => a + (x - ev) ** 2, 0) / (n - 1)) : 0;
  const tailN = 0.05 * n;
  const whole = Math.floor(tailN);
  let tail = 0;
  for (let i = 0; i < whole; i++) tail += sorted[i]!;
  if (tailN > whole && whole < n) tail += sorted[whole]! * (tailN - whole);
  const tailMean = tailN > 0 ? tail / tailN : 0;
  const v5 = sorted.length ? sorted[Math.min(n - 1, Math.max(0, Math.ceil(tailN) - 1))]! : 0;
  const var95 = Math.max(0, basis - v5);
  const es95 = Math.max(var95, basis - tailMean);
  const distinct = [...new Set(sorted.map((x) => Math.round(x)))];
  let shape: Bucket[];
  if (distinct.length <= 10) {
    shape = distinct.map((x) => ({ lo: x - basis, hi: x - basis, p: sorted.filter((y) => Math.round(y) === x).length / n }));
  } else {
    const lo = sorted[0]!;
    const w = (sorted[n - 1]! - lo) / 10 || 1;
    shape = Array.from({ length: 10 }, (_, i) => ({ lo: lo + i * w - basis, hi: lo + (i + 1) * w - basis, p: 0 }));
    for (const x of sorted) shape[Math.min(9, Math.floor((x - lo) / w))]!.p += 1 / n;
  }
  return {
    n,
    ev,
    sd,
    basis,
    pZero: sorted.filter((x) => x < 1e-9).length / Math.max(1, n),
    pBelow: sorted.filter((x) => x < basis - 1e-9).length / Math.max(1, n),
    var95,
    es95,
    q: [0.05, 0.25, 0.5, 0.75, 0.95].map((p) => quantile(sorted, p)) as RiskReport["q"],
    shape,
  };
}

/**
 * The market maker's result if each outcome wins: the points it collected since the open, C(q) − C(q0), minus the
 * shares of that outcome it sold, q_i − q0_i. Hanson's bound: never below −b ln N.
 */
export function makerPnl(pool: Pool, prior: Record<string, number>): Record<string, number> {
  const q0 = openPool(prior, pool.b).q;
  const collected = cost(pool) - cost(pool, q0);
  return Object.fromEntries(Object.keys(pool.q).map((id) => [id, collected - ((pool.q[id] ?? 0) - (q0[id] ?? 0))]));
}

export interface HouseBook {
  /** House P&L if each agent wins. */
  ifWins: Record<string, number>;
  worst: number;
  worstId: string;
  best: number;
  /** Expected house P&L under the fair odds, and the LMSR bound on its loss. */
  expected: number;
  bound: number;
  collected: number;
}

export function houseBook(pool: Pool, prior: Record<string, number>, fair: Record<string, number>): HouseBook {
  const ifWins = makerPnl(pool, prior);
  const ids = Object.keys(ifWins);
  const q0 = openPool(prior, pool.b).q;
  let worstId = ids[0] ?? "";
  for (const id of ids) if (ifWins[id]! < ifWins[worstId]!) worstId = id;
  const tot = ids.reduce((a, id) => a + (fair[id] ?? 0), 0) || 1;
  return {
    ifWins,
    worst: ifWins[worstId] ?? 0,
    worstId,
    best: Math.max(0, ...ids.map((id) => ifWins[id]!)),
    expected: ids.reduce((a, id) => a + ((fair[id] ?? 0) / tot) * ifWins[id]!, 0),
    bound: pool.b * Math.log(Math.max(1, ids.length)),
    collected: cost(pool) - cost(pool, q0),
  };
}
