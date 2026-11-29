// pm-AMM: a market maker shaped for a question that expires (after Paradigm's "pm-AMM: A Uniform AMM for Prediction
// Markets", Moallemi and Robinson, Nov 2024). A called moment is open for a fixed window and then locked, so its
// price is a bounded martingale heading for 0 or 1 at a known time. The pm-AMM assumes Gaussian score dynamics:
// the YES price is P = Phi(z) for a score z that moves like Brownian motion with the time left.
//
// The pool holds x YES and y NO outcome tokens. With liquidity L its invariant is
//     (y - x) Phi((y - x)/L) + L phi((y - x)/L) - y = 0,
// so with z = (y - x)/L the reserves are
//     y = L (z Phi(z) + phi(z)),   x = y - L z = L (phi(z) - z (1 - Phi(z))),
// the YES price is P = Phi(z), and the pool is worth V = P x + (1 - P) y = L phi(z). (All four lines follow from the
// invariant; the tests check them numerically.)
//
// Dynamic version: liquidity shrinks with the square root of the time left, L_t = L sqrt((T - t)/T), so the pool's
// expected loss to better-informed traders is spread evenly over the window instead of piling up at the end. For
// a party that is the point: the last seconds before the lock (when the play may already be unfolding on the TV, or
// a live feed is a few seconds behind) are the shallowest, so a late "sure thing" buys little.
//
// Trading: $c on YES mints c complete sets (c YES + c NO) into the pool, and the pool pays out YES tokens until the
// invariant holds again. The trader receives those YES tokens. A fee comes off the stake first. The house is the
// liquidity provider: its loss on a question is at most the opening reserve of the winning side.
import { normalCdf, normalInv } from "../replay/math";

const SQRT2PI = Math.sqrt(2 * Math.PI);
export const phi = (z: number) => Math.exp(-0.5 * z * z) / SQRT2PI;
export const Phi = normalCdf;

/** g(z) = z Phi(z) + phi(z): y = L g(z). Increasing (g' = Phi). */
const g = (z: number) => z * Phi(z) + phi(z);
/** h(z) = phi(z) - z (1 - Phi(z)): x = L h(z). Decreasing (h' = -(1 - Phi)). */
const h = (z: number) => phi(z) - z * (1 - Phi(z));

/** Solve a monotone f(z) = target on [-12, 12] by bisection. */
function solve(f: (z: number) => number, target: number, increasing: boolean): number {
  let lo = -12;
  let hi = 12;
  for (let i = 0; i < 100; i++) {
    const mid = (lo + hi) / 2;
    const v = f(mid);
    if (v < target === increasing) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}

export interface PmMarket {
  /** Liquidity at the open. */
  L: number;
  /** Score: the YES price is Phi(z). */
  z: number;
  /** The window, epoch ms: liquidity runs out at endAt (the lock). */
  openAt: number;
  endAt: number;
  /** Fee on each stake (0.02 = 2%). */
  fee: number;
  /** Liquidity never falls below this share of L (the last instant before the lock stays tradable). */
  floor: number;
}

/** A pool opening at price p with the house's opening subsidy (the most it can lose) about `subsidy` dollars. */
export function createPm(p: number, subsidy: number, openAt: number, endAt: number, fee = 0.02, floor = 0.1): PmMarket {
  const z = normalInv(Math.min(0.99, Math.max(0.01, p)));
  // Worst-case loss is the larger opening reserve; size L so that is `subsidy`.
  const L = subsidy / Math.max(g(z), h(z));
  return { L, z, openAt, endAt, fee, floor };
}

/** Liquidity at time t: L sqrt(time left / window), floored. */
export function liquidityAt(m: PmMarket, t: number): number {
  const span = Math.max(1, m.endAt - m.openAt);
  const left = Math.min(1, Math.max(0, (m.endAt - t) / span));
  return m.L * Math.sqrt(Math.max(m.floor * m.floor, left));
}

export const priceYes = (m: PmMarket) => Phi(m.z);

/** The pool's reserves and value at time t. */
export function reserves(m: PmMarket, t: number): { x: number; y: number; L: number; value: number } {
  const L = liquidityAt(m, t);
  return { x: L * h(m.z), y: L * g(m.z), L, value: L * phi(m.z) };
}

/** Spend `dollars` on a side at time t: the shares it buys and the market after (pure). */
export function buy(m: PmMarket, side: "yes" | "no", dollars: number, t: number): { shares: number; market: PmMarket; price: number } {
  if (!(dollars > 0)) return { shares: 0, market: m, price: priceYes(m) };
  const { x, y, L } = reserves(m, t);
  const c = dollars * (1 - m.fee);
  if (side === "yes") {
    // y' = y + c fixed; the pool keeps x'' YES with L h(z') = x'', y' = L g(z').
    const z2 = solve(g, (y + c) / L, true);
    const x2 = L * h(z2);
    return { shares: x + c - x2, market: { ...m, z: z2 }, price: Phi(z2) };
  }
  const z2 = solve(h, (x + c) / L, false);
  const y2 = L * g(z2);
  return { shares: y + c - y2, market: { ...m, z: z2 }, price: Phi(z2) };
}

/** Shares `dollars` buys right now (the phones' preview). */
export function sharesFor(m: PmMarket, side: "yes" | "no", dollars: number, t: number): number {
  return buy(m, side, dollars, t).shares;
}
