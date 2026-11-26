// Bayesian event-rate model for timed micromarkets ("goal in the next 5 minutes?", "a three in the next minute?").
//
// A fixed league rate ignores the game in front of us: a 3-3 thriller and a 0-0 grind get the same price.
// Instead the rate is uncertain, with a Gamma prior centred on the league rate, and every minute of tonight's
// game updates it (Gamma-Poisson conjugacy):
//
//   lambda ~ Gamma(shape a0 = rate0 * tau, rate b0 = tau)       tau = prior strength in pseudo-minutes
//   saw k events in t minutes      =>  lambda | data ~ Gamma(a0 + k, b0 + t)
//
// Integrating lambda out, the count in the next w minutes is negative binomial:
//
//   P(N = n) = Gamma(n + a) / (n! Gamma(a)) * r^a (1 - r)^n,    r = b / (b + w)
//   P(at least one) = 1 - r^a
//
// Silence is information too: every quiet minute adds to b and lowers the rate. Two teams racing for the next
// score are competing hazards. See docs/micromarkets.md, section 6.
//
// Pure module.

export interface RatePosterior {
  /** Gamma shape. */
  a: number;
  /** Gamma rate, in minutes. */
  b: number;
}

/** Gamma prior with mean `ratePerMin` worth `tau` minutes of evidence. */
export function ratePrior(ratePerMin: number, tau: number): RatePosterior {
  if (!(ratePerMin > 0) || !(tau > 0)) throw new Error("Rate and strength must be positive");
  return { a: ratePerMin * tau, b: tau };
}

/** Fold in `events` seen over `minutes` of play. */
export function observe(post: RatePosterior, events: number, minutes: number): RatePosterior {
  return { a: post.a + Math.max(0, events), b: post.b + Math.max(0, minutes) };
}

export function meanRate(post: RatePosterior): number {
  return post.a / post.b;
}

/** Central interval for the rate (normal approximation on log lambda; fine once a >= 2). */
export function rateInterval(post: RatePosterior, z = 1.645): { lo: number; hi: number } {
  const m = Math.log(meanRate(post));
  const sd = 1 / Math.sqrt(post.a);
  return { lo: Math.exp(m - z * sd), hi: Math.exp(m + z * sd) };
}

/** P(at least one event in the next w minutes), rate integrated out. */
export function pAnyIn(post: RatePosterior, w: number): number {
  if (w <= 0) return 0;
  return -Math.expm1(post.a * Math.log(post.b / (post.b + w)));
}

/** P(exactly n events in the next w minutes): negative binomial. */
export function pExactlyIn(post: RatePosterior, n: number, w: number): number {
  if (!Number.isInteger(n) || n < 0) return 0;
  if (w <= 0) return n === 0 ? 1 : 0;
  const r = post.b / (post.b + w);
  return Math.exp(lgamma(n + post.a) - lgamma(n + 1) - lgamma(post.a) + post.a * Math.log(r) + n * Math.log1p(-r));
}

/** P(at least n events in the next w minutes). */
export function pAtLeastIn(post: RatePosterior, n: number, w: number): number {
  if (n <= 0) return 1;
  let below = 0;
  for (let i = 0; i < n; i++) below += pExactlyIn(post, i, w);
  return Math.min(1, Math.max(0, 1 - below));
}

/** Plain Poisson for comparison (rate known exactly). */
export function poissonAnyIn(ratePerMin: number, w: number): number {
  return -Math.expm1(-ratePerMin * w);
}

/**
 * Fair value of "an event before the window closes" after `elapsed` of its `w` minutes passed with nothing:
 * the quiet stretch updates the rate (b grows) and less time is left. This is the curve a live micromarket's
 * anchor follows (see reanchor in combo.ts).
 */
export function windowFairValue(post: RatePosterior, w: number, elapsed: number): number {
  const e = Math.min(Math.max(0, elapsed), w);
  return pAnyIn(observe(post, 0, e), w - e);
}

/**
 * Competing hazards: which side scores first within w minutes (rates known). P(none) = e^{-(lh + la) w};
 * the rest splits in proportion to the rates.
 */
export function firstToScore(lh: number, la: number, w: number): { home: number; away: number; none: number } {
  const tot = lh + la;
  if (tot <= 0) return { home: 0, away: 0, none: 1 };
  const none = Math.exp(-tot * w);
  return { home: ((1 - none) * lh) / tot, away: ((1 - none) * la) / tot, none };
}

/**
 * The same race with both rates uncertain (independent Gamma posteriors): the average over a deterministic
 * midpoint grid of the two posteriors' quantiles (48 x 48 points), so the result never jitters between reads.
 */
export function firstToScoreBayes(home: RatePosterior, away: RatePosterior, w: number, grid = 48): { home: number; away: number; none: number } {
  const qs = Array.from({ length: grid }, (_, i) => (i + 0.5) / grid);
  const lh = qs.map((u) => gammaQuantile(home.a, home.b, u));
  const la = qs.map((u) => gammaQuantile(away.a, away.b, u));
  let h = 0;
  let a = 0;
  let n = 0;
  for (const x of lh) {
    for (const y of la) {
      const r = firstToScore(x, y, w);
      h += r.home;
      a += r.away;
      n += r.none;
    }
  }
  const t = h + a + n;
  return { home: h / t, away: a / t, none: n / t };
}

// ---------------------------------------------------------------- special functions

const LANCZOS = [
  676.5203681218851, -1259.1392167224028, 771.32342877765313, -176.61502916214059, 12.507343278686905, -0.13857109526572012,
  9.9843695780195716e-6, 1.5056327351493116e-7,
];

/** ln Gamma(x) for x > 0 (Lanczos, g = 7; ~15 significant digits). */
export function lgamma(x: number): number {
  if (x < 0.5) return Math.log(Math.PI / Math.abs(Math.sin(Math.PI * x))) - lgamma(1 - x);
  const y = x - 1;
  let s = 0.99999999999980993;
  for (let i = 0; i < LANCZOS.length; i++) s += LANCZOS[i]! / (y + i + 1);
  const t = y + LANCZOS.length - 0.5;
  return 0.5 * Math.log(2 * Math.PI) + (y + 0.5) * Math.log(t) - t + Math.log(s);
}

/** Regularized lower incomplete gamma P(a, x) (series below a + 1, continued fraction above). */
export function gammaP(a: number, x: number): number {
  if (x <= 0) return 0;
  const lnPre = a * Math.log(x) - x - lgamma(a);
  if (x < a + 1) {
    let sum = 1 / a;
    let term = sum;
    for (let n = 1; n < 500; n++) {
      term *= x / (a + n);
      sum += term;
      if (Math.abs(term) < Math.abs(sum) * 1e-15) break;
    }
    return Math.min(1, sum * Math.exp(lnPre));
  }
  // Lentz's continued fraction for Q(a, x).
  let b = x + 1 - a;
  let c = 1 / 1e-300;
  let d = 1 / b;
  let h = d;
  for (let i = 1; i < 500; i++) {
    const an = -i * (i - a);
    b += 2;
    d = an * d + b;
    if (Math.abs(d) < 1e-300) d = 1e-300;
    c = b + an / c;
    if (Math.abs(c) < 1e-300) c = 1e-300;
    d = 1 / d;
    const del = d * c;
    h *= del;
    if (Math.abs(del - 1) < 1e-15) break;
  }
  return Math.max(0, 1 - Math.exp(lnPre) * h);
}

/** Quantile of Gamma(shape a, rate b) by bisection on gammaP. */
export function gammaQuantile(a: number, b: number, u: number): number {
  let lo = 0;
  let hi = Math.max(1, (a + 10 * Math.sqrt(a) + 10) / b);
  while (gammaP(a, hi * b) < u) hi *= 2;
  for (let i = 0; i < 80; i++) {
    const mid = (lo + hi) / 2;
    if (gammaP(a, mid * b) < u) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}
