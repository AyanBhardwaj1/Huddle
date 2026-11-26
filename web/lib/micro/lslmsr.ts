// Liquidity-sensitive LMSR (Othman, Pennock, Reeves and Sandholm, 2013) for an n-outcome micromarket.
//
// A fixed b is a guess about how much money a moment will draw: too small and the first $5 slams the price
// to 95%, too large and a busy room cannot move it. LS-LMSR lets the depth grow with the money:
//
//   b(q) = alpha * sum_i q_i
//   C(q) = b(q) ln sum_i e^{q_i / b(q)}
//
// Differentiating (docs/micromarkets.md, section 5) gives a clean price formula, with pi = softmax(q / b):
//
//   p_i = pi_i + alpha * H(pi)          H = Shannon entropy in nats
//
// so the prices sum to 1 + n alpha H(pi) <= 1 + alpha n ln n: a built-in spread ("vig") that is widest when
// the market is unsure and vanishes as it becomes certain. Worst-case loss is at most C(q0), the cost of the
// seed shares, which can be made as small as we like. Buying has no closed form; the cost is convex and
// increasing in the shares, so Newton's method with a bisection fallback solves it in a few steps.
//
// Pure module.

export interface LsMarket {
  alpha: number;
  /** Shares outstanding per outcome, seed included (all > 0). */
  q: number[];
  /** Seed shares (sets the opening prices and the worst-case loss). */
  q0: number[];
  collected: number;
}

/** alpha giving a maximum total spread of `vig` (e.g. 0.05 = prices sum to at most 1.05) on n outcomes. */
export function alphaForVig(vig: number, n: number): number {
  if (n < 2) throw new Error("Need at least two outcomes");
  return vig / (n * Math.log(n));
}

/**
 * Seed a market at opening probabilities `prior` with total seed `seed` shares: q0_i = seed * w_i where
 * softmax(q0 / b0) = prior. With b0 = alpha * seed this is w_i = (alpha ln prior_i + c), c chosen so sum w = 1;
 * c is solved by bisection so every w_i stays positive.
 */
export function createLs(prior: number[], alpha: number, seed = 1): LsMarket {
  const n = prior.length;
  if (n < 2) throw new Error("Need at least two outcomes");
  if (!(alpha > 0)) throw new Error("alpha must be positive");
  const s = prior.reduce((a, x) => a + x, 0);
  const p = prior.map((x) => Math.max(1e-6, x / s));
  // q_i = b0 (ln p_i + c') keeps softmax(q/b0) = p for any c'; the seed fixes c' via sum q_i = seed, b0 = alpha*seed:
  // sum_i alpha (ln p_i + c') = 1  =>  c' = (1/alpha - sum ln p_i) / n
  const lnSum = p.reduce((a, x) => a + Math.log(x), 0);
  const c = (1 / alpha - lnSum) / n;
  const w = p.map((x) => alpha * (Math.log(x) + c));
  if (w.some((x) => !(x > 0))) throw new Error("alpha too large for this prior: raise the seed spread or lower alpha");
  const q0 = w.map((x) => x * seed);
  return { alpha, q: q0.slice(), q0, collected: 0 };
}

export function bOf(m: LsMarket, q = m.q): number {
  return m.alpha * q.reduce((a, x) => a + x, 0);
}

export function cost(m: LsMarket, q = m.q): number {
  const b = bOf(m, q);
  const mx = Math.max(...q);
  return mx + b * Math.log(q.reduce((a, x) => a + Math.exp((x - mx) / b), 0));
}

/** softmax(q / b): the "probability" part of the prices. */
export function weights(m: LsMarket, q = m.q): number[] {
  const b = bOf(m, q);
  const mx = Math.max(...q);
  const e = q.map((x) => Math.exp((x - mx) / b));
  const z = e.reduce((a, x) => a + x, 0);
  return e.map((x) => x / z);
}

/** Marginal prices p_i = pi_i + alpha H(pi). They sum to more than 1 (the spread). */
export function prices(m: LsMarket, q = m.q): number[] {
  const pi = weights(m, q);
  const h = -pi.reduce((a, x) => (x > 0 ? a + x * Math.log(x) : a), 0);
  return pi.map((x) => x + m.alpha * h);
}

/** Probabilities for display: the prices with the spread taken out (pi itself). */
export function probabilities(m: LsMarket): number[] {
  return weights(m);
}

export function spread(m: LsMarket): number {
  return prices(m).reduce((a, x) => a + x, 0) - 1;
}

export function costToBuy(m: LsMarket, i: number, x: number): number {
  const q = m.q.slice();
  q[i]! += x;
  return cost(m, q) - cost(m);
}

/** Shares of outcome i that `dollars` buys. Newton on f(x) = C(q + x e_i) - C(q) - dollars, f' = p_i(q + x e_i). */
export function sharesForSpend(m: LsMarket, i: number, dollars: number): number {
  if (dollars <= 0) return 0;
  const f = (x: number) => costToBuy(m, i, x) - dollars;
  // Bracket: prices are >= pi_i > 0 and <= 1 + alpha ln n, so x in [dollars / (1 + alpha ln n), big].
  let lo = dollars / (1 + m.alpha * Math.log(m.q.length));
  let hi = Math.max(lo * 2, dollars * 4);
  while (f(hi) < 0) hi *= 2;
  let x = (lo + hi) / 2;
  for (let it = 0; it < 60; it++) {
    const fx = f(x);
    if (Math.abs(fx) < 1e-12) break;
    if (fx > 0) hi = x;
    else lo = x;
    const q = m.q.slice();
    q[i]! += x;
    const d = prices(m, q)[i]!;
    let nx = x - fx / d;
    if (!(nx > lo && nx < hi)) nx = (lo + hi) / 2;
    x = nx;
  }
  return x;
}

export function buy(m: LsMarket, i: number, x: number): { market: LsMarket; cost: number } {
  const c = costToBuy(m, i, x);
  const q = m.q.slice();
  q[i]! += x;
  return { market: { ...m, q, collected: m.collected + c }, cost: c };
}

export function spend(m: LsMarket, i: number, dollars: number): { market: LsMarket; cost: number; shares: number } {
  const x = sharesForSpend(m, i, dollars);
  return { ...buy(m, i, x), shares: x };
}

/** House profit if outcome i wins: money in minus what it pays (seed shares are the house's own). */
export function housePnl(m: LsMarket, i: number): number {
  return m.collected - (m.q[i]! - m.q0[i]!);
}

/** The worst-case loss bound C(q0). */
export function lossBound(m: LsMarket): number {
  return cost(m, m.q0) - Math.min(...m.q0);
}
