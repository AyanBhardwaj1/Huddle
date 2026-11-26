// Joint outcome space for k linked YES/NO micromarkets ("3rd down converted?", "TD this drive?", ...).
//
// A state s is an integer in 0 .. 2^k - 1: bit i set means question i resolves YES. An event is a set of
// states, stored as a 0/1 mask of length 2^k, so "A and B", "A or not B", "exactly two of three" are all
// events, and every price in this module is a sum of state probabilities over an event.
//
// The joint prior is built from what the models actually give us, marginals P(X_i) and a few pairwise
// joints P(X_i and X_j), by iterative proportional fitting (IPF). IPF converges to the maximum-entropy
// distribution that matches those constraints: it adds no dependence the constraints do not ask for.
// See docs/micromarkets.md, section 1.
//
// Pure module, JSON-friendly: states, masks and distributions are plain number arrays.

export const MAX_QUESTIONS = 8; // 256 states: exact enumeration stays far below a millisecond.

export type Dist = number[];
export type Mask = number[]; // 1 = state in the event, 0 = not

export function nStates(k: number): number {
  if (!Number.isInteger(k) || k < 1 || k > MAX_QUESTIONS) throw new Error(`k must be 1..${MAX_QUESTIONS}`);
  return 1 << k;
}

export function kOf(d: Dist | Mask): number {
  const k = Math.log2(d.length);
  if (!Number.isInteger(k)) throw new Error("Length is not a power of two");
  return k;
}

export const isYes = (s: number, i: number): boolean => ((s >> i) & 1) === 1;

// ---------------------------------------------------------------- events

/** Question i resolves `yes` (default) or NO. */
export function lit(k: number, i: number, yes = true): Mask {
  if (i < 0 || i >= k) throw new Error("Question index out of range");
  return Array.from({ length: nStates(k) }, (_, s) => (isYes(s, i) === yes ? 1 : 0));
}

export function everything(k: number): Mask {
  return new Array(nStates(k)).fill(1);
}

export function and(...ms: Mask[]): Mask {
  return ms[0]!.map((_, s) => (ms.every((m) => m[s] === 1) ? 1 : 0));
}

export function or(...ms: Mask[]): Mask {
  return ms[0]!.map((_, s) => (ms.some((m) => m[s] === 1) ? 1 : 0));
}

export function not(m: Mask): Mask {
  return m.map((x) => (x === 1 ? 0 : 1));
}

/** All the listed questions resolve as given, e.g. { 0: true, 2: false }. */
export function where(k: number, conds: Record<number, boolean>): Mask {
  return Array.from({ length: nStates(k) }, (_, s) => (Object.entries(conds).every(([i, v]) => isYes(s, Number(i)) === v) ? 1 : 0));
}

/** At least n of the questions resolve YES (n = k: the full parlay). */
export function atLeast(k: number, n: number): Mask {
  return Array.from({ length: nStates(k) }, (_, s) => (popcount(s) >= n ? 1 : 0));
}

export function popcount(s: number): number {
  let c = 0;
  for (let x = s; x; x &= x - 1) c++;
  return c;
}

// ---------------------------------------------------------------- probabilities

export function prob(d: Dist, m: Mask): number {
  let p = 0;
  for (let s = 0; s < d.length; s++) if (m[s] === 1) p += d[s]!;
  return p;
}

/** P(A | B), null when P(B) = 0. */
export function given(d: Dist, a: Mask, b: Mask): number | null {
  const pb = prob(d, b);
  return pb > 0 ? prob(d, and(a, b)) / pb : null;
}

export function marginals(d: Dist): number[] {
  const k = kOf(d);
  return Array.from({ length: k }, (_, i) => prob(d, lit(k, i)));
}

/** Independent joint from marginals: P(s) = prod_i p_i^{x_i} (1 - p_i)^{1 - x_i}. */
export function independent(ps: number[]): Dist {
  const k = ps.length;
  return Array.from({ length: nStates(k) }, (_, s) => ps.reduce((a, p, i) => a * (isYes(s, i) ? p : 1 - p), 1));
}

/** Shannon entropy in nats. */
export function entropy(d: Dist): number {
  return -d.reduce((a, p) => (p > 0 ? a + p * Math.log(p) : a), 0);
}

/** Pearson correlation of the indicators of questions i and j (the phi coefficient). */
export function phi(d: Dist, i: number, j: number): number {
  const k = kOf(d);
  const pi = prob(d, lit(k, i));
  const pj = prob(d, lit(k, j));
  const pij = prob(d, and(lit(k, i), lit(k, j)));
  const v = Math.sqrt(pi * (1 - pi) * pj * (1 - pj));
  return v > 0 ? (pij - pi * pj) / v : 0;
}

/** Mutual information I(X_i; X_j) in nats: how much knowing one result tells you about the other. */
export function mutualInfo(d: Dist, i: number, j: number): number {
  const k = kOf(d);
  let mi = 0;
  for (const a of [true, false]) {
    for (const b of [true, false]) {
      const pa = prob(d, lit(k, i, a));
      const pb = prob(d, lit(k, j, b));
      const pab = prob(d, and(lit(k, i, a), lit(k, j, b)));
      if (pab > 0) mi += pab * Math.log(pab / (pa * pb));
    }
  }
  return mi;
}

// ---------------------------------------------------------------- building a joint prior

/** Frechet bounds on P(A and B) given P(A), P(B). */
export function frechet(pa: number, pb: number): { lo: number; hi: number } {
  return { lo: Math.max(0, pa + pb - 1), hi: Math.min(pa, pb) };
}

/** P(A and B) from the marginals and a phi coefficient, clamped into the Frechet bounds. */
export function jointFromPhi(pa: number, pb: number, r: number): number {
  const { lo, hi } = frechet(pa, pb);
  const raw = pa * pb + r * Math.sqrt(pa * (1 - pa) * pb * (1 - pb));
  return Math.min(hi, Math.max(lo, raw));
}

export interface Constraint {
  event: Mask;
  target: number;
}

export interface FitResult {
  dist: Dist;
  /** Largest |P(event) - target| left after fitting. */
  residual: number;
  iterations: number;
  /** False when the constraints contradict each other (IPF cycles instead of converging). */
  converged: boolean;
}

/**
 * Iterative proportional fitting: repeatedly rescale the states inside each constraint's event by
 * target / P(event) and the rest by (1 - target) / (1 - P(event)). Starting from the uniform (or the given
 * base) distribution this is the I-projection onto the constraints: the distribution closest to the base in
 * KL divergence that satisfies them all, which from uniform is the maximum-entropy one.
 */
export function fit(k: number, constraints: Constraint[], opts: { base?: Dist; tol?: number; maxIter?: number } = {}): FitResult {
  const n = nStates(k);
  const tol = opts.tol ?? 1e-10;
  const maxIter = opts.maxIter ?? 2000;
  let d = opts.base ? normalize(opts.base.slice()) : new Array(n).fill(1 / n);
  for (const c of constraints) if (!(c.target >= 0 && c.target <= 1)) throw new Error("Constraint targets must be probabilities");
  let residual = Infinity;
  let it = 0;
  for (; it < maxIter && residual > tol; it++) {
    for (const c of constraints) {
      const p = prob(d, c.event);
      const inside = p > 0 ? c.target / p : 0;
      const outside = p < 1 ? (1 - c.target) / (1 - p) : 0;
      d = d.map((x, s) => x * (c.event[s] === 1 ? inside : outside));
    }
    d = normalize(d);
    residual = Math.max(0, ...constraints.map((c) => Math.abs(prob(d, c.event) - c.target)));
  }
  return { dist: d, residual, iterations: it, converged: residual <= Math.max(tol, 1e-8) };
}

export interface LinkSpec {
  i: number;
  j: number;
  /** Give one of: the joint P(i and j), P(j | i), or a phi correlation. */
  joint?: number;
  jGivenI?: number;
  phi?: number;
}

/** Joint prior from per-question model probabilities plus pairwise links (max entropy beyond them). */
export function jointPrior(ps: number[], links: LinkSpec[] = []): FitResult {
  const k = ps.length;
  const cons: Constraint[] = ps.map((p, i) => ({ event: lit(k, i), target: p }));
  for (const l of links) {
    const pi = ps[l.i]!;
    const pj = ps[l.j]!;
    const raw = l.joint ?? (l.jGivenI !== undefined ? pi * l.jGivenI : jointFromPhi(pi, pj, l.phi ?? 0));
    const { lo, hi } = frechet(pi, pj);
    cons.push({ event: and(lit(k, l.i), lit(k, l.j)), target: Math.min(hi, Math.max(lo, raw)) });
  }
  // Independence is already max entropy for the marginals: start there so links-free fits are exact at once.
  return fit(k, cons, { base: independent(ps) });
}

export function normalize(d: Dist): Dist {
  const s = d.reduce((a, b) => a + b, 0);
  if (!(s > 0)) throw new Error("Distribution has no mass");
  return d.map((x) => x / s);
}
