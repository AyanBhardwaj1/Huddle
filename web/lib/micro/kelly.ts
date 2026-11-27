// How much to put on a micromarket: Kelly sizing that knows the market maker moves the price on you.
//
// Plain Kelly for a contract paying $1 at price c, with belief p and bankroll W:
//
//   f* = (p - c) / (1 - c)          (fraction of W; buy NO instead when p < c)
//
// That assumes the price stays at c however much you buy. Against an LMSR the average price rises with size,
// so the real objective is concave in the spend m:
//
//   G(m) = p ln(W - m + x(m)) + (1 - p) ln(W - m),      x(m) = shares bought for m (lmsr.sharesForSpend)
//
// G'(0) = (p - c) / (c W) > 0 exactly when you have an edge, and G is concave, so the optimum is unique.
// Writing c_m for the marginal price after spending m (x'(m) = 1 / c_m), the first-order condition is
//
//   c_m = p (W - m) / [ p (W - m) + (1 - p) (W - m + x(m)) ]  <  p
//
// so you stop buying while the price is still below your belief: impact and risk both cut the size.
// Fractional Kelly (half-Kelly is standard) scales the result. See docs/micromarkets.md, section 8.
//
// Pure module.
import { costToBuy, priceYes, sharesForSpend, type Side } from "../lmsr";

/** Kelly fraction at a fixed price (no impact). Positive = buy YES, negative = buy NO (as a fraction). */
export function kellyFixed(p: number, c: number): number {
  if (p > c) return (p - c) / (1 - c);
  if (p < c) return -((1 - p) - (1 - c)) / c;
  return 0;
}

export interface KellyAdvice {
  side: Side | null;
  /** Dollars to spend (already scaled by `fraction`). */
  spend: number;
  shares: number;
  /** YES price after the trade. */
  priceAfter: number;
  /** Expected log-growth of the bankroll from the full-Kelly trade (nats). */
  growth: number;
  /** What plain fixed-price Kelly would say (dollars, unscaled), to show what impact costs. */
  naive: number;
}

/** Any market maker, seen from a bettor: the YES price now, the shares a spend buys, and the YES price after it. */
export interface MakerView {
  priceYes: number;
  sharesFor(side: Side, dollars: number): number;
  priceAfter(side: Side, dollars: number): number;
}

/**
 * Impact-aware Kelly against a binary LMSR with YES/NO shares (qy, qn) and depth b.
 * `belief` = your P(YES); `bankroll` in dollars; `fraction` = 0.5 for half-Kelly.
 */
export function kellyLmsr(belief: number, bankroll: number, qy: number, qn: number, b: number, fraction = 0.5): KellyAdvice {
  return kellyWith(belief, bankroll, {
    priceYes: priceYes(qy, qn, b),
    sharesFor: (side, m) => sharesForSpend(side, m, qy, qn, b),
    priceAfter: (side, m) => {
      const x = sharesForSpend(side, m, qy, qn, b);
      return side === "yes" ? priceYes(qy + x, qn, b) : priceYes(qy, qn + x, b);
    },
  }, fraction);
}

/**
 * The same optimisation against any market maker (the liquidity-sensitive one included): G(m) is concave whenever
 * the shares bought are concave in the spend, which holds for every convex cost function.
 */
export function kellyWith(belief: number, bankroll: number, mk: MakerView, fraction = 0.5): KellyAdvice {
  const py = mk.priceYes;
  const side: Side | null = belief > py + 1e-9 ? "yes" : belief < py - 1e-9 ? "no" : null;
  if (!side || bankroll <= 0) return { side: null, spend: 0, shares: 0, priceAfter: py, growth: 0, naive: 0 };
  const p = side === "yes" ? belief : 1 - belief;
  const c = side === "yes" ? py : 1 - py;
  const G = (m: number) => {
    const x = mk.sharesFor(side, m);
    return p * Math.log(bankroll - m + x) + (1 - p) * Math.log(bankroll - m);
  };
  // G is concave on [0, W): ternary search for its maximum (derivative-free, robust at the edges).
  let lo = 0;
  let hi = bankroll * (1 - 1e-9);
  for (let i = 0; i < 200; i++) {
    const m1 = lo + (hi - lo) / 3;
    const m2 = hi - (hi - lo) / 3;
    if (G(m1) < G(m2)) lo = m1;
    else hi = m2;
  }
  const full = (lo + hi) / 2;
  const spend = full * Math.max(0, Math.min(1, fraction));
  const shares = mk.sharesFor(side, spend);
  const after = mk.priceAfter(side, spend);
  return {
    side, spend, shares, priceAfter: after,
    growth: G(full) - Math.log(bankroll),
    naive: Math.max(0, ((p - c) / (1 - c)) * bankroll),
  };
}

/** Expected profit of spending m on `side` if your P(YES) is `belief`. */
export function expectedProfit(side: Side, m: number, belief: number, qy: number, qn: number, b: number): number {
  const x = sharesForSpend(side, m, qy, qn, b);
  const p = side === "yes" ? belief : 1 - belief;
  return p * x - m;
}

/** Spend that maximises expected profit (risk-neutral): buy until the marginal price reaches your belief. */
export function riskNeutralSpend(side: Side, belief: number, qy: number, qn: number, b: number): number {
  const p = side === "yes" ? belief : 1 - belief;
  const py = priceYes(qy, qn, b);
  const c = side === "yes" ? py : 1 - py;
  if (p <= c) return 0;
  // Price reaches p after delta shares with sigmoid((qy + d - qn)/b) = p => d = b logit(p) - (q_side - q_other).
  const [mine, other] = side === "yes" ? [qy, qn] : [qn, qy];
  const d = b * Math.log(p / (1 - p)) - (mine - other);
  return costToBuy(side, d, qy, qn, b);
}
