// Betting on the agents: a multi-outcome LMSR market on "who finishes the round on top", and a Monte Carlo fair
// price to set it against. Pure.
//
// The market (Hanson's LMSR over N outcomes): C(q) = b ln Σ exp(q_i / b), price_i = softmax(q / b). A share of
// agent i pays 1 point if i wins. It opens at the fair odds (q_i = b ln p_i), so the house's worst loss is b ln N
// against the opening prices... and the crowd moves it from there.
//
// The fair odds: simulate the next T minutes of every asset as correlated Gaussian log returns (covariance from the
// last two hours of 1-minute bars), hold every agent's current weights, and count how often each finishes first.
// It ignores that agents will keep trading (their next moves are what you are betting on), so it is the odds "if
// everyone froze now": the market's job is to price in who will trade better from here.
import { type Tape, gauss, mean, rets, rng } from "./core";

export interface Pool {
  b: number;
  q: Record<string, number>;
}

export function openPool(prior: Record<string, number>, b: number): Pool {
  const ids = Object.keys(prior);
  const tot = ids.reduce((a, id) => a + Math.max(1e-6, prior[id]!), 0) || 1;
  return { b, q: Object.fromEntries(ids.map((id) => [id, b * Math.log(Math.max(1e-6, prior[id]!) / tot)])) };
}

export function prices(p: Pool): Record<string, number> {
  const ids = Object.keys(p.q);
  const m = Math.max(...ids.map((id) => p.q[id]! / p.b));
  const e = ids.map((id) => Math.exp(p.q[id]! / p.b - m));
  const s = e.reduce((a, x) => a + x, 0);
  return Object.fromEntries(ids.map((id, i) => [id, e[i]! / s]));
}

export function cost(p: Pool, q = p.q): number {
  const xs = Object.values(q).map((x) => x / p.b);
  const m = Math.max(...xs);
  return p.b * (m + Math.log(xs.reduce((a, x) => a + Math.exp(x - m), 0)));
}

/** Points it costs to buy `shares` of `id`. */
export function costOf(p: Pool, id: string, shares: number): number {
  return cost(p, { ...p.q, [id]: (p.q[id] ?? 0) + shares }) - cost(p);
}

/** Shares of `id` that `points` buys (bisection on the convex cost). */
export function sharesFor(p: Pool, id: string, points: number): number {
  if (!(id in p.q) || points <= 0) return 0;
  let lo = 0;
  let hi = points * 50 + 10;
  for (let i = 0; i < 80; i++) {
    const mid = (lo + hi) / 2;
    if (costOf(p, id, mid) > points) hi = mid;
    else lo = mid;
  }
  return lo;
}

/** Buy: moves the pool, returns the shares. */
export function buy(p: Pool, id: string, points: number): number {
  const s = sharesFor(p, id, points);
  if (s > 0) p.q[id] = (p.q[id] ?? 0) + s;
  return s;
}

// ---------------------------------------------------------------- Monte Carlo fair odds

export interface Holder {
  id: string;
  equity: number;
  /** Signed weights per asset. */
  weights: Record<string, number>;
}

/** Lower-triangular Cholesky factor of a symmetric positive semi-definite matrix (small jitter for safety). */
export function cholesky(a: number[][]): number[][] {
  const n = a.length;
  const l = a.map(() => new Array<number>(n).fill(0));
  for (let i = 0; i < n; i++) {
    for (let j = 0; j <= i; j++) {
      let s = a[i]![j]!;
      for (let k = 0; k < j; k++) s -= l[i]![k]! * l[j]![k]!;
      if (i === j) l[i]![j]! = Math.sqrt(Math.max(s, 1e-14));
      else l[i]![j]! = s / l[j]![j]!;
    }
  }
  return l;
}

/** Per-minute covariance of the assets' log returns over the last `n` bars (aligned on the latest bar). */
export function covariance(tape: Tape, ids: string[], n = 120): number[][] {
  const r = ids.map((id) => rets(tape.assets[id]?.px.slice(-(n + 1)) ?? []));
  const m = Math.min(...r.map((x) => x.length));
  // Too little history (a prediction contract just added): its own variance, no correlation.
  return ids.map((_, i) =>
    ids.map((__, j) => {
      const a = r[i]!;
      const b = r[j]!;
      if (i !== j && m < 10) return 0;
      const k = i === j ? a.length : m;
      if (k < 3) return i === j ? 1e-6 : 0;
      const xa = a.slice(-k);
      const xb = b.slice(-k);
      const ma = mean(xa);
      const mb = mean(xb);
      return xa.reduce((s, x, t) => s + (x - ma) * (xb[t]! - mb), 0) / (k - 1);
    }),
  );
}

/**
 * P(each holder finishes first) after `minutes` more minutes, holding today's weights, from `sims` correlated
 * Gaussian scenarios (seeded, so the page shows stable odds). Smoothed so no agent is ever exactly 0.
 */
export function fairOdds(holders: Holder[], tape: Tape, minutes: number, sims = 3000, seed = 1): Record<string, number> {
  return simulate(holders, tape, minutes, sims, seed).win;
}

/**
 * The same simulation, both answers: P(finishes first) and P(finishes above `bankroll`, i.e. in profit) for every
 * holder, from one set of scenarios.
 */
export function simulate(holders: Holder[], tape: Tape, minutes: number, sims = 3000, seed = 1, bankroll = 10_000): { win: Record<string, number>; profit: Record<string, number> } {
  if (!holders.length) return { win: {}, profit: {} };
  const above: Record<string, number> = Object.fromEntries(holders.map((h) => [h.id, 0]));
  const ids = [...new Set(holders.flatMap((h) => Object.keys(h.weights)))].filter((id) => tape.assets[id]);
  const wins: Record<string, number> = Object.fromEntries(holders.map((h) => [h.id, 0]));
  const t = Math.max(0, minutes);
  const L = ids.length ? cholesky(covariance(tape, ids)) : [];
  const r = rng(seed);
  for (let s = 0; s < sims; s++) {
    const z = ids.map(() => gauss(r));
    const ret = ids.map((_, i) => L[i]!.reduce((a, x, k) => a + x * z[k]!, 0) * Math.sqrt(t));
    let best = -Infinity;
    let who: string[] = [];
    for (const h of holders) {
      let g = 0;
      ids.forEach((id, i) => {
        const w = h.weights[id];
        if (w) g += w * (Math.exp(ret[i]!) - 1);
      });
      const e = h.equity * (1 + g);
      if (e > bankroll) above[h.id]! += 1;
      if (e > best + 1e-9) {
        best = e;
        who = [h.id];
      } else if (Math.abs(e - best) <= 1e-9) who.push(h.id);
    }
    for (const id of who) wins[id]! += 1 / who.length;
  }
  const k = holders.length;
  return {
    win: Object.fromEntries(holders.map((h) => [h.id, (wins[h.id]! + 0.5) / (sims + 0.5 * k)])),
    // Smoothed like the win odds: never exactly 0 or 1 (a 2-outcome market cannot open at a certainty).
    profit: Object.fromEntries(holders.map((h) => [h.id, (above[h.id]! + 0.5) / (sims + 1)])),
  };
}
