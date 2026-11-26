// Combinatorial LMSR over the joint space of k linked micromarkets (Hanson's market scoring rule, with a prior).
//
//   cost     C(q) = b ln sum_s pi_s e^{q_s / b}        q_s = shares that pay $1 if state s happens
//   price    p_s  = pi_s e^{q_s/b} / Z                  P(event A) = sum_{s in A} p_s
//
// One market maker prices every question, every parlay and every conditional at once, so trading one
// question moves the ones correlated with it, and nobody can lock in a riskless profit across them.
// Every trade has a closed form (no solver):
//
//   buy x shares of A               cost  = b ln(1 - P(A) + P(A) e^{x/b})
//   spend m dollars on A            x     = b [ln(e^{m/b} - 1 + P(A)) - ln P(A)]
//   buy x of "A given B"            cost  = b ln(1 - P(A|B) + P(A|B) e^{x/b}), refunded if B fails, P(B) unchanged
//
// Questions can resolve one at a time: the states they rule out drop out and the rest of the ladder is
// repriced as conditionals. The model can re-anchor the prior mid-market; the house's worst case stays
//   loss(s) <= b ln(1 / pi_s) + drift      (drift = the jumps of C at fixed shares: re-anchors and resolutions)
// Derivations and proofs: docs/micromarkets.md, sections 2-4.
//
// Pure module. The state is plain JSON so it can live in the lobby next to the binary markets.
import { and, isYes, kOf, lit, not, type Dist, type Mask } from "./space";

export interface ComboMarket {
  k: number;
  b: number;
  /** Prior over the 2^k states (sums to 1 over the states still alive). */
  prior: Dist;
  /** Net shares the house owes per state. */
  q: number[];
  /** 1 = state still possible, 0 = ruled out by a resolved question. */
  alive: Mask;
  /** Question results so far (null = still open). */
  resolved: (boolean | null)[];
  /** Sum of the cost-function jumps at fixed shares (re-anchors: either sign; resolutions: <= 0). Enters the loss bound. */
  drift: number;
  /** Total dollars the house has collected (net of refunds and sells). */
  collected: number;
}

export function createCombo(prior: Dist, b: number): ComboMarket {
  const k = kOf(prior);
  if (!(b > 0)) throw new Error("b must be positive");
  const s = prior.reduce((a, x) => a + x, 0);
  if (prior.some((x) => !(x > 0))) throw new Error("Every state needs prior mass > 0 (clamp the model, do not zero it)");
  return {
    k, b, prior: prior.map((x) => x / s), q: new Array(prior.length).fill(0), alive: new Array(prior.length).fill(1),
    resolved: new Array(k).fill(null), drift: 0, collected: 0,
  };
}

// ---------------------------------------------------------------- pricing (log domain, overflow-safe)

/** log(pi_s) + q_s / b per state, -Infinity for dead states. */
function logWeights(m: ComboMarket, q = m.q, prior = m.prior): number[] {
  return q.map((qs, s) => (m.alive[s] === 1 ? Math.log(prior[s]!) + qs / m.b : -Infinity));
}

function lse(xs: number[]): number {
  let mx = -Infinity;
  for (const x of xs) if (x > mx) mx = x;
  if (mx === -Infinity) return -Infinity;
  let s = 0;
  for (const x of xs) s += Math.exp(x - mx);
  return mx + Math.log(s);
}

/** C(q) = b ln sum_s pi_s e^{q_s/b}. */
export function costFn(m: ComboMarket, q = m.q): number {
  return m.b * lse(logWeights(m, q));
}

/** Current state probabilities (the market's joint forecast). */
export function stateProbs(m: ComboMarket): Dist {
  const w = logWeights(m);
  const z = lse(w);
  return w.map((x) => (x === -Infinity ? 0 : Math.exp(x - z)));
}

export function price(m: ComboMarket, a: Mask): number {
  const p = stateProbs(m);
  let s = 0;
  for (let i = 0; i < p.length; i++) if (a[i] === 1) s += p[i]!;
  return clamp01(s);
}

/** P(A | B) at market prices; null when B is (now) impossible. */
export function priceGiven(m: ComboMarket, a: Mask, b: Mask): number | null {
  const pb = price(m, b);
  return pb > 0 ? clamp01(price(m, and(a, b)) / pb) : null;
}

/** YES price of each question (the numbers the phones show). */
export function questionPrices(m: ComboMarket): number[] {
  return Array.from({ length: m.k }, (_, i) => price(m, lit(m.k, i)));
}

// ---------------------------------------------------------------- trades

export interface Fill {
  market: ComboMarket;
  /** Dollars paid (negative = received). */
  cost: number;
  shares: number;
  /** Payout per state this trade adds to the trader's position. */
  payoff: number[];
  priceBefore: number;
  priceAfter: number;
}

function withQ(m: ComboMarket, q: number[], cost: number): ComboMarket {
  return { ...m, q, collected: m.collected + cost };
}

/** Cost of buying x shares of A (x < 0 sells): b ln(1 - P + P e^{x/b}). */
export function costToBuy(m: ComboMarket, a: Mask, x: number): number {
  const p = price(m, a);
  return m.b * Math.log1p(p * Math.expm1(x / m.b));
}

/** Shares of A that `dollars` buys (inverse of costToBuy). */
export function sharesForSpend(m: ComboMarket, a: Mask, dollars: number): number {
  if (dollars <= 0) return 0;
  const p = price(m, a);
  if (p <= 0) throw new Error("That outcome can no longer happen");
  return m.b * (Math.log(Math.exp(dollars / m.b) - 1 + p) - Math.log(p));
}

/** Buy x shares that pay $1 each if A happens. */
export function buy(m: ComboMarket, a: Mask, x: number): Fill {
  assertLive(m, a);
  const before = price(m, a);
  const cost = costToBuy(m, a, x);
  const payoff = a.map((v, s) => (v === 1 && m.alive[s] === 1 ? x : 0));
  const next = withQ(m, m.q.map((qs, s) => qs + payoff[s]!), cost);
  return { market: next, cost, shares: x, payoff, priceBefore: before, priceAfter: price(next, a) };
}

export function spend(m: ComboMarket, a: Mask, dollars: number): Fill {
  return buy(m, a, sharesForSpend(m, a, dollars));
}

/**
 * Conditional trade "x shares of A if B": pays $1 a share if A and B happen, nothing if B happens without A,
 * and refunds the cost if B fails. Implemented as the payoff vector (x on A&B, 0 on !A&B, c on !B) where c is
 * the cost; that fixed point has the closed form c = b ln(1 - P(A|B) + P(A|B) e^{x/b}) and leaves P(B) unchanged.
 */
export function buyGiven(m: ComboMarket, a: Mask, b: Mask, x: number): Fill {
  const pab = priceGiven(m, a, b);
  if (pab === null) throw new Error("The condition can no longer happen");
  assertLive(m, and(a, b));
  const cost = m.b * Math.log1p(pab * Math.expm1(x / m.b));
  const ab = and(a, b);
  const nb = not(b);
  const payoff = m.q.map((_, s) => (m.alive[s] !== 1 ? 0 : ab[s] === 1 ? x : nb[s] === 1 ? cost : 0));
  const next = withQ(m, m.q.map((qs, s) => qs + payoff[s]!), cost);
  return { market: next, cost, shares: x, payoff, priceBefore: pab, priceAfter: priceGiven(next, a, b) ?? pab };
}

export function spendGiven(m: ComboMarket, a: Mask, b: Mask, dollars: number): Fill {
  const pab = priceGiven(m, a, b);
  if (pab === null || pab <= 0) throw new Error("That outcome can no longer happen");
  const x = dollars <= 0 ? 0 : m.b * (Math.log(Math.exp(dollars / m.b) - 1 + pab) - Math.log(pab));
  return buyGiven(m, a, b, x);
}

function assertLive(m: ComboMarket, a: Mask): void {
  if (!a.some((v, s) => v === 1 && m.alive[s] === 1)) throw new Error("That outcome can no longer happen");
}

// ---------------------------------------------------------------- resolution and re-anchoring

/**
 * Question i is settled: the states that disagree drop out. Every other question is now priced conditional
 * on the result (the ladder moves on). Returns the cost-function jump b ln P(result), which is <= 0.
 */
export function resolveQuestion(m: ComboMarket, i: number, yes: boolean): { market: ComboMarket; jump: number } {
  if (m.resolved[i] !== null) throw new Error("Already resolved");
  const keep = lit(m.k, i, yes);
  const p = price(m, keep);
  if (!(p > 0)) throw new Error("The market had ruled that result out");
  const alive = m.alive.map((v, s) => (v === 1 && keep[s] === 1 ? 1 : 0));
  const resolved = m.resolved.slice();
  resolved[i] = yes;
  const jump = m.b * Math.log(p);
  return { market: { ...m, alive, resolved, drift: m.drift + jump }, jump };
}

/** The state that happened, once every question is resolved. */
export function finalState(m: ComboMarket): number | null {
  if (m.resolved.some((r) => r === null)) return null;
  return m.resolved.reduce<number>((s, r, i) => (r ? s | (1 << i) : s), 0);
}

/**
 * The model updated (a timeout, an injury, the clock): swap the prior for `next` with the shares held fixed.
 * Prices move by the model's update on top of what the room traded. The jump in C, b ln E_p[pi'/pi],
 * is paid by nobody, so it is booked as drift and added to the loss bound.
 */
export function reanchor(m: ComboMarket, next: Dist): { market: ComboMarket; jump: number } {
  if (next.length !== m.prior.length || next.some((x) => !(x > 0))) throw new Error("New prior needs mass on every state");
  const alivePrior = next.map((x, s) => (m.alive[s] === 1 ? x : 0));
  const total = alivePrior.reduce((a, x) => a + x, 0);
  const prior = next.map((x) => x / total);
  const before = costFn(m);
  const after = costFn({ ...m, prior });
  const jump = after - before;
  return { market: { ...m, prior, drift: m.drift + jump }, jump };
}

// ---------------------------------------------------------------- risk

/** House profit in each state if it happened now: collected - payout. */
export function housePnl(m: ComboMarket): number[] {
  return m.q.map((qs, s) => (m.alive[s] === 1 ? m.collected - qs : NaN));
}

/** Worst case over the states still possible. */
export function houseWorstCase(m: ComboMarket): { state: number; pnl: number } {
  let best = { state: -1, pnl: Infinity };
  housePnl(m).forEach((v, s) => {
    if (!Number.isNaN(v) && v < best.pnl) best = { state: s, pnl: v };
  });
  return best;
}

/**
 * Proven bound on what the house can lose in state s, whatever is traded: b ln(1 / w_s) + drift, where w is
 * the stored prior weight (not renormalised after resolutions) and drift is the sum of every jump of C at fixed
 * shares. Resolutions add b ln P(result) <= 0 to the drift, so settling questions only tightens it.
 * Proof: docs/micromarkets.md, section 3.
 */
export function lossBound(m: ComboMarket, s?: number): number {
  const states = s === undefined ? m.prior.map((_, i) => i).filter((i) => m.alive[i] === 1) : [s];
  return Math.max(...states.map((i) => m.b * Math.log(1 / m.prior[i]!))) + m.drift;
}

/** Subsidy the house commits up front: b ln(1 / min_s pi_s). */
export function subsidy(prior: Dist, b: number): number {
  return b * Math.log(1 / Math.min(...prior));
}

/** Choose b so the worst-case subsidy is exactly `dollars` for this prior. */
export function bForSubsidy(prior: Dist, dollars: number): number {
  return dollars / Math.log(1 / Math.min(...prior));
}

// ---------------------------------------------------------------- positions

/** A trader's net payout per state (sum of the payoff vectors of their fills). */
export function addPayoff(pos: number[] | undefined, payoff: number[]): number[] {
  return payoff.map((x, s) => (pos?.[s] ?? 0) + x);
}

/** Expected payout under the market's prices, and the range over the states still possible. */
export function positionStats(m: ComboMarket, pos: number[]): { mark: number; best: number; worst: number } {
  const p = stateProbs(m);
  let mark = 0;
  let best = -Infinity;
  let worst = Infinity;
  pos.forEach((x, s) => {
    if (m.alive[s] !== 1) return;
    mark += p[s]! * x;
    best = Math.max(best, x);
    worst = Math.min(worst, x);
  });
  return { mark, best, worst };
}

/** Readable label for a state, e.g. "YES NO YES". */
export function stateLabel(k: number, s: number): string {
  return Array.from({ length: k }, (_, i) => (isYes(s, i) ? "YES" : "NO")).join(" ");
}

function clamp01(x: number): number {
  return Math.min(1, Math.max(0, x));
}
