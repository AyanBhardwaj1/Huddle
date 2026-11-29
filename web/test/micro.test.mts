// Micromarket math engine (lib/micro): identities, closed forms, and the house's loss bounds under random trading.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as lmsr from "../lib/lmsr.ts";
import * as S from "../lib/micro/space.ts";
import * as C from "../lib/micro/combo.ts";
import * as LS from "../lib/micro/lslmsr.ts";
import * as H from "../lib/micro/hazard.ts";
import * as B from "../lib/micro/blend.ts";
import * as K from "../lib/micro/kelly.ts";
import * as L from "../lib/micro/ladder.ts";
import { goalWindow, threeWindow } from "../lib/micro/live.ts";
import { findMoment } from "../lib/moments.ts";
import { initialGameState, type GameState } from "../lib/replay/types.ts";

const close = (a: number, b: number, eps = 1e-9, msg = "") => assert.ok(Math.abs(a - b) <= eps, `${msg} ${a} != ${b} (eps ${eps})`);

/** Seeded PRNG (mulberry32) so the fuzz tests are reproducible. */
function rng(seed: number) {
  let t = seed >>> 0;
  return () => {
    t = (t + 0x6d2b79f5) >>> 0;
    let r = Math.imul(t ^ (t >>> 15), 1 | t);
    r = (r + Math.imul(r ^ (r >>> 7), 61 | r)) ^ r;
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------------------------------------------------------------- space

test("space: events and marginals of an independent joint", () => {
  const d = S.independent([0.3, 0.6, 0.9]);
  close(d.reduce((a, b) => a + b, 0), 1);
  const m = S.marginals(d);
  [0.3, 0.6, 0.9].forEach((p, i) => close(m[i]!, p));
  close(S.prob(d, S.and(S.lit(3, 0), S.lit(3, 1))), 0.18);
  close(S.prob(d, S.or(S.lit(3, 0), S.lit(3, 1))), 0.3 + 0.6 - 0.18);
  close(S.prob(d, S.atLeast(3, 3)), 0.3 * 0.6 * 0.9);
  close(S.prob(d, S.where(3, { 0: true, 2: false })), 0.3 * 0.1);
  close(S.phi(d, 0, 1), 0, 1e-12);
  close(S.mutualInfo(d, 0, 2), 0, 1e-12);
});

test("space: IPF hits marginals and pairwise joints, and adds no dependence beyond them", () => {
  const ps = [0.44, 0.19, 0.6];
  const fit = S.jointPrior(ps, [{ i: 0, j: 1, jGivenI: 0.38 }]);
  assert.ok(fit.converged);
  const k = 3;
  ps.forEach((p, i) => close(S.prob(fit.dist, S.lit(k, i)), p, 1e-8));
  close(S.prob(fit.dist, S.and(S.lit(k, 0), S.lit(k, 1))), 0.44 * 0.38, 1e-8);
  // Question 2 was not linked: max entropy leaves it independent of the others.
  close(S.phi(fit.dist, 0, 2), 0, 1e-6);
  close(S.phi(fit.dist, 1, 2), 0, 1e-6);
  // Max entropy: any other joint with the same constraints has lower entropy (perturb along a null direction).
  const e = 0.004;
  const alt = fit.dist.slice();
  // +e/-e/-e/+e over (X0 and X1 both YES, or both NO) x (X2 YES, or NO) keeps every constraint and adds dependence.
  alt[0b111]! += e; alt[0b011]! -= e; alt[0b100]! -= e; alt[0b000]! += e;
  ps.forEach((p, i) => close(S.prob(alt, S.lit(k, i)), p, 1e-8));
  close(S.prob(alt, S.and(S.lit(k, 0), S.lit(k, 1))), 0.44 * 0.38, 1e-8);
  assert.ok(S.entropy(alt) < S.entropy(fit.dist));
});

test("space: phi round-trips and is clamped to the Frechet bounds", () => {
  const pab = S.jointFromPhi(0.3, 0.7, 0.25);
  const d = S.jointPrior([0.3, 0.7], [{ i: 0, j: 1, joint: pab }]).dist;
  close(S.phi(d, 0, 1), 0.25, 1e-8);
  const extreme = S.jointFromPhi(0.3, 0.7, 5);
  close(extreme, S.frechet(0.3, 0.7).hi);
});

test("space: contradictory constraints are reported, not silently accepted", () => {
  const k = 3;
  const cons = [
    ...[0, 1, 2].map((i) => ({ event: S.lit(k, i), target: 0.5 })),
    { event: S.and(S.lit(k, 0), S.lit(k, 1)), target: 0.5 }, // A = B
    { event: S.and(S.lit(k, 1), S.lit(k, 2)), target: 0.5 }, // B = C
    { event: S.and(S.lit(k, 0), S.lit(k, 2)), target: 0 }, // A, C disjoint: impossible with the two above
  ];
  const r = S.fit(k, cons, { maxIter: 300 });
  assert.equal(r.converged, false);
  assert.ok(r.residual > 1e-3);
});

// ---------------------------------------------------------------- combinatorial LMSR

test("combo: with one question it is exactly the binary LMSR of lib/lmsr.ts", () => {
  for (const prior of [0.5, 0.2, 0.83]) {
    let m = C.createCombo([1 - prior, prior], 10); // state 1 = YES
    const yes = S.lit(1, 0);
    // The binary LMSR opened at prior p holds YES/NO shares b ln p, b ln(1 - p).
    let qy = 10 * Math.log(prior);
    let qn = 10 * Math.log(1 - prior);
    close(C.price(m, yes), lmsr.priceYes(qy, qn, 10));
    for (const [side, dollars] of [["yes", 3], ["no", 7.5], ["yes", 0.4], ["no", 12]] as const) {
      const ev = side === "yes" ? yes : S.not(yes);
      const x = C.sharesForSpend(m, ev, dollars);
      close(x, lmsr.sharesForSpend(side, dollars, qy, qn, 10), 1e-9, "shares");
      const f = C.buy(m, ev, x);
      close(f.cost, dollars, 1e-9, "cost");
      m = f.market;
      if (side === "yes") qy += x;
      else qn += x;
      close(C.price(m, yes), lmsr.priceYes(qy, qn, 10), 1e-12, "price");
    }
  }
});

test("combo: cost of every trade is the change in C, and prices sum to 1", () => {
  const ladder = L.nflThirdDownLadder({ distance: 4, yardline: 62 });
  let m = L.ladderMarket(ladder, { b: 10 });
  const td = S.lit(2, 1);
  const conv = S.lit(2, 0);
  for (const [ev, x] of [[conv, 6], [td, -2], [S.and(conv, td), 4], [S.not(td), 9]] as const) {
    const before = C.costFn(m);
    const f = C.buy(m, ev, x);
    close(f.cost, C.costFn(f.market) - before, 1e-9);
    close(C.stateProbs(f.market).reduce((a, b) => a + b, 0), 1, 1e-12);
    m = f.market;
  }
});

test("combo: a full bundle of A and not-A costs exactly its payout (no free money)", () => {
  const m0 = L.ladderMarket(L.nbaFreeThrowLadder(), { b: 8 });
  const a = S.lit(2, 0);
  const f1 = C.buy(m0, a, 5);
  const f2 = C.buy(f1.market, S.not(a), 5);
  close(f1.cost + f2.cost, 5, 1e-9);
  assert.deepEqual(C.stateProbs(f2.market).map((p) => p.toFixed(12)), C.stateProbs(m0).map((p) => p.toFixed(12)));
});

test("combo: trading one leg moves the correlated leg (the ladder is one market)", () => {
  const m0 = L.ladderMarket(L.nflThirdDownLadder({ distance: 4, yardline: 62 }), { b: 10 });
  const tdBefore = C.price(m0, S.lit(2, 1));
  const after = C.spend(m0, S.lit(2, 0), 10).market;
  assert.ok(C.price(after, S.lit(2, 1)) > tdBefore + 0.01, "buying 'convert' lifts 'TD this drive'");
  // ...but leaves P(TD | convert) and P(TD | miss) where they were: that information was in the prior.
  close(C.priceGiven(after, S.lit(2, 1), S.lit(2, 0))!, C.priceGiven(m0, S.lit(2, 1), S.lit(2, 0))!, 1e-12);
});

test("combo: conditional trades are refunded if the condition fails and never move it", () => {
  const m0 = L.ladderMarket(L.nflThirdDownLadder({ distance: 7, yardline: 40 }), { b: 10 });
  const conv = S.lit(2, 0);
  const td = S.lit(2, 1);
  const f = C.spendGiven(m0, td, conv, 4);
  close(f.cost, 4, 1e-9);
  close(C.price(f.market, conv), C.price(m0, conv), 1e-12);
  close(f.cost, C.costFn(f.market) - C.costFn(m0), 1e-9);
  f.payoff.forEach((x, s) => {
    if (!S.isYes(s, 0)) close(x, f.cost, 1e-12, "refund on a miss");
    else if (S.isYes(s, 1)) close(x, f.shares, 1e-12, "pays on convert + TD");
    else close(x, 0, 1e-12, "loses on convert, no TD");
  });
  assert.ok(f.priceAfter > f.priceBefore);
});

test("combo: resolving a leg reprices the rest as conditionals and only tightens the house bound", () => {
  let m = L.ladderMarket(L.nflThirdDownLadder({ distance: 3, yardline: 70 }), { b: 10 });
  m = C.spend(m, S.lit(2, 1), 8).market;
  const cond = C.priceGiven(m, S.lit(2, 1), S.lit(2, 0))!;
  const boundBefore = C.lossBound(m);
  const r = C.resolveQuestion(m, 0, true);
  assert.ok(r.jump <= 0);
  close(C.price(r.market, S.lit(2, 1)), cond, 1e-12);
  close(C.price(r.market, S.lit(2, 0)), 1, 1e-12);
  assert.ok(C.lossBound(r.market) <= boundBefore + 1e-12);
  assert.throws(() => C.buy(r.market, S.lit(2, 0, false), 1), /no longer happen/);
});

test("combo fuzz: random buys, sells, conditionals, re-anchors and resolutions never beat the loss bound", () => {
  const rand = rng(20261126);
  for (let run = 0; run < 150; run++) {
    const k = 1 + Math.floor(rand() * 3);
    const n = 1 << k;
    const prior = S.normalize(Array.from({ length: n }, () => 0.02 + rand()));
    let m = C.createCombo(prior, 2 + rand() * 20);
    const randomEvent = () => {
      let e = Array.from({ length: n }, () => (rand() < 0.5 ? 1 : 0));
      if (!e.some((v, s) => v === 1 && m.alive[s] === 1)) e = m.alive.slice();
      return e;
    };
    for (let step = 0; step < 40; step++) {
      const roll = rand();
      try {
        if (roll < 0.55) m = C.buy(m, randomEvent(), (rand() - 0.25) * 30).market;
        else if (roll < 0.8) m = C.buyGiven(m, randomEvent(), randomEvent(), rand() * 20).market;
        else if (roll < 0.9) m = C.reanchor(m, S.normalize(Array.from({ length: n }, () => 0.02 + rand()))).market;
        else {
          const open = m.resolved.map((r, i) => (r === null ? i : -1)).filter((i) => i >= 0);
          if (open.length > 1) m = C.resolveQuestion(m, open[0]!, rand() < 0.5).market;
        }
      } catch (e) {
        if (!/no longer happen|condition/.test(String(e))) throw e;
      }
      // Every state still possible: house P&L if it happened now is above minus the bound.
      C.housePnl(m).forEach((pnl, s) => {
        if (m.alive[s] !== 1) return;
        assert.ok(-pnl <= C.lossBound(m, s) + 1e-7, `run ${run} step ${step} state ${s}: loss ${-pnl} > bound ${C.lossBound(m, s)}`);
      });
    }
  }
});

test("combo: b for a target subsidy", () => {
  const prior = L.soccerCornerLadder().joint;
  const b = C.bForSubsidy(prior, 25);
  close(C.subsidy(prior, b), 25, 1e-9);
});

// ---------------------------------------------------------------- ladders

test("ladders: legs keep their model prices; correlation shows up in the parlay", () => {
  const nfl = L.nflThirdDownLadder({ distance: 4, yardline: 62, team: "Cowboys" });
  nfl.legs.forEach((leg, i) => close(S.prob(nfl.joint, S.lit(2, i)), leg.prior, 1e-6));
  assert.ok(nfl.premium > 0.5, "a TD mostly needs the conversion: the parlay is far above the product");
  assert.ok(nfl.links[0]! > 0.2);
  const ft = L.nbaFreeThrowLadder();
  assert.ok(ft.premium > 0 && ft.premium < 0.1, "shooter form links free throws, a little");
  const corner = L.soccerCornerLadder();
  corner.legs.forEach((leg, i) => close(S.prob(corner.joint, S.lit(2, i)), leg.prior, 1e-6));
  assert.ok(Math.min(...corner.joint) >= 0.005 * 0.999, "no state is ruled out");
  assert.match(nfl.legs[0]!.text, /Cowboys convert on 3rd & 4/);
});

// ---------------------------------------------------------------- liquidity-sensitive LMSR

test("ls-lmsr: price formula p_i = pi_i + alpha H(pi) matches the numerical gradient", () => {
  const m = LS.createLs([0.2, 0.5, 0.3], LS.alphaForVig(0.06, 3), 50);
  const q = m.q.map((x, i) => x + [7, 1, 3][i]!);
  const p = LS.prices(m, q);
  q.forEach((_, i) => {
    const h = 1e-6;
    const up = q.slice();
    up[i]! += h;
    const dn = q.slice();
    dn[i]! -= h;
    close(p[i]!, (LS.cost(m, up) - LS.cost(m, dn)) / (2 * h), 1e-6);
  });
});

test("ls-lmsr: opens at the prior, spread within alpha n ln n, depth grows with money", () => {
  const vig = 0.05;
  const m0 = LS.createLs([0.3, 0.7], LS.alphaForVig(vig, 2), 20);
  LS.probabilities(m0).forEach((p, i) => close(p, [0.3, 0.7][i]!, 1e-9));
  assert.ok(LS.spread(m0) <= vig + 1e-12 && LS.spread(m0) > 0);
  const first = LS.spend(m0, 0, 5);
  const jump1 = LS.probabilities(first.market)[0]! - 0.3;
  let busy = m0;
  for (let i = 0; i < 20; i++) busy = LS.spend(LS.spend(busy, 0, 20).market, 1, 20 * (0.7 / 0.3)).market;
  const before = LS.probabilities(busy)[0]!;
  const jump2 = LS.probabilities(LS.spend(busy, 0, 5).market)[0]! - before;
  assert.ok(jump2 < jump1 / 3, `the same $5 moves a busy market less (${jump2} vs ${jump1})`);
});

test("ls-lmsr: spend inverts cost, and random trading never loses more than C(q0)", () => {
  const rand = rng(7);
  for (let run = 0; run < 60; run++) {
    const n = 2 + Math.floor(rand() * 3);
    const prior = S.normalize(Array.from({ length: n }, () => 0.1 + rand()));
    let m = LS.createLs(prior, LS.alphaForVig(0.02 + rand() * 0.08, n), 5 + rand() * 50);
    for (let step = 0; step < 30; step++) {
      const i = Math.floor(rand() * n);
      const dollars = rand() * 40;
      const f = LS.spend(m, i, dollars);
      close(f.cost, dollars, 1e-7);
      m = f.market;
      for (let j = 0; j < n; j++) assert.ok(-LS.housePnl(m, j) <= LS.lossBound(m) + 1e-7);
    }
  }
});

// ---------------------------------------------------------------- hazard

test("hazard: special functions", () => {
  close(H.lgamma(5), Math.log(24), 1e-12);
  close(H.lgamma(0.5), 0.5 * Math.log(Math.PI), 1e-12);
  close(H.lgamma(10.5), 13.940625219403763, 1e-10);
  close(H.gammaP(1, 2), 1 - Math.exp(-2), 1e-12);
  close(H.gammaP(3, 3), 1 - Math.exp(-3) * (1 + 3 + 4.5), 1e-12);
  for (const u of [0.05, 0.5, 0.95]) close(H.gammaP(2.7, H.gammaQuantile(2.7, 90, u) * 90), u, 1e-9);
});

test("hazard: negative binomial predictive sums to 1 and tends to Poisson as the prior hardens", () => {
  const post = H.observe(H.ratePrior(0.03, 90), 4, 60);
  let s = 0;
  for (let n = 0; n < 60; n++) s += H.pExactlyIn(post, n, 30);
  close(s, 1, 1e-9);
  close(H.pAtLeastIn(post, 1, 5), H.pAnyIn(post, 5), 1e-12);
  const hard = H.ratePrior(0.03, 1e7);
  close(H.pAnyIn(hard, 5), H.poissonAnyIn(0.03, 5), 1e-6);
  // Uncertainty about the rate lowers P(any) below Poisson at the same mean (Jensen: 1 - e^{-x} is concave).
  assert.ok(H.pAnyIn(H.ratePrior(0.03, 30), 5) < H.poissonAnyIn(0.03, 5));
});

test("hazard: goals raise the rate, silence lowers it, the window decays as it runs", () => {
  const prior = H.ratePrior(0.03, 90);
  assert.ok(H.meanRate(H.observe(prior, 5, 45)) > 0.03);
  assert.ok(H.meanRate(H.observe(prior, 0, 45)) < 0.03);
  let last = 1;
  for (let e = 0; e <= 10; e++) {
    const v = H.windowFairValue(prior, 10, e);
    assert.ok(v < last);
    last = v;
  }
  close(H.windowFairValue(prior, 10, 10), 0);
  const iv = H.rateInterval(H.observe(prior, 3, 60));
  assert.ok(iv.lo < H.meanRate(H.observe(prior, 3, 60)) && iv.hi > H.meanRate(H.observe(prior, 3, 60)));
});

test("hazard: competing hazards, known and uncertain rates", () => {
  const r = H.firstToScore(0.02, 0.01, 10);
  close(r.home + r.away + r.none, 1, 1e-12);
  close(r.home / r.away, 2, 1e-12);
  const sharp = H.firstToScoreBayes(H.ratePrior(0.02, 1e6), H.ratePrior(0.01, 1e6), 10);
  close(sharp.home, r.home, 1e-3);
  close(sharp.none, r.none, 1e-3);
});

// ---------------------------------------------------------------- live window prices (moments)

function soccerAt(minute: number, home: number, away: number): GameState {
  const s = initialGameState("g", "soccer", { name: "A", short: "A" }, { name: "B", short: "B" });
  return { ...s, status: "live", minute, score: { home, away } };
}

test("live: goal window learns tonight's rate; no state = league prior", () => {
  const none = goalWindow(null, 5);
  assert.ok(Math.abs(none.p - none.league) < 0.01);
  const goalfest = goalWindow(soccerAt(50, 3, 3), 5);
  const grind = goalWindow(soccerAt(70, 0, 0), 5);
  assert.ok(goalfest.p > none.p + 0.05, `${goalfest.p}`);
  assert.ok(grind.p < none.p);
  assert.ok(goalfest.perGame > 5 && goalfest.perGame < 7);
});

test("live: three window learns from made threes and the clock", () => {
  const s = initialGameState("g", "nba", { name: "A", short: "A" }, { name: "B", short: "B" });
  const hot = threeWindow({ ...s, status: "live", secondsRemaining: 1440, counters: { threes_home: 12, threes_away: 11 } }, 60);
  const cold = threeWindow({ ...s, status: "live", secondsRemaining: 1440, counters: { threes_home: 4, threes_away: 3 } }, 60);
  assert.ok(hot.p > hot.league && cold.p < cold.league);
});

test("moments: Next goal and From deep are priced from the game state", () => {
  const ng = findMoment("soccer", "next_goal")!;
  const quiet = ng.write({ state: soccerAt(75, 0, 0) });
  const wild = ng.write({ state: soccerAt(40, 2, 3) });
  assert.ok(wild.prior > quiet.prior);
  assert.match(wild.rationale, /5 goals in 40 minutes tonight/);
  assert.match(ng.write({}).rationale, /^Matches average 2\.\d goals, so a goal in any 5 minutes/);
  const three = findMoment("nba", "three")!;
  assert.match(three.write({}).rationale, /threes go in per game, so one in any minute/);
});

// ---------------------------------------------------------------- blending

test("blend: log pool basics and extremization", () => {
  close(B.logPool([0.7, 0.7], [0.5, 0.5])!, 0.7, 1e-12);
  close(B.logPool([0.7, null], [0.5, 0.5])!, 0.7, 1e-12);
  assert.ok(B.logPool([0.7, 0.7], [1, 1])! > 0.8, "weights summing to 2 extremize");
  assert.ok(Math.abs(B.logPool([0.9, 0.5], [0.5, 0.5])! - 0.5) < Math.abs(B.linearPool([0.9, 0.5], [0.5, 0.5]) - 0.5) + 0.1);
  assert.equal(B.logPool([null, null], [1, 1]), null);
});

test("blend: the Hedge mixture is never more than ln N behind the best forecaster", () => {
  const rand = rng(99);
  for (let run = 0; run < 40; run++) {
    const N = 3;
    const truth = Array.from({ length: 60 }, () => rand());
    const history: B.Resolved[] = truth.map((p) => {
      const o: 0 | 1 = rand() < p ? 1 : 0;
      // Forecaster 0 knows p, 1 is noisy, 2 says 50%.
      return { forecasts: [p, Math.min(0.99, Math.max(0.01, p + (rand() - 0.5) * 0.6)), 0.5], outcome: o };
    });
    let mix = 0;
    const each = [0, 0, 0];
    history.forEach((h, t) => {
      const w = B.hedgeWeights(history.slice(0, t), N);
      mix += B.logLoss(B.hedgeForecast(h.forecasts, w)!, h.outcome);
      h.forecasts.forEach((p, i) => (each[i]! += B.logLoss(p!, h.outcome)));
    });
    assert.ok(mix <= Math.min(...each) + B.hedgeRegretBound(N) + 1e-9, `run ${run}: ${mix} vs ${Math.min(...each)}`);
    const w = B.hedgeWeights(history, N);
    assert.ok(w[0]! > w[2]!, "the informed forecaster outweighs the coin flip");
  }
});

test("blend: Murphy decomposition is exact when forecasts are constant within bins", () => {
  const rand = rng(3);
  const pairs = Array.from({ length: 500 }, () => {
    const p = [0.1, 0.3, 0.5, 0.7, 0.9][Math.floor(rand() * 5)]!;
    return { p, o: (rand() < p ? 1 : 0) as 0 | 1 };
  });
  const d = B.brierDecomposition(pairs, 5);
  close(d.brier, d.reliability - d.resolution + d.uncertainty, 1e-12);
  assert.ok(d.reliability < 0.01, "honest forecasts are well calibrated");
});

// ---------------------------------------------------------------- Kelly

test("kelly: fixed-price formula, and impact makes you bet less", () => {
  close(K.kellyFixed(0.6, 0.5), 0.2);
  close(K.kellyFixed(0.3, 0.5), -0.4);
  assert.equal(K.kellyFixed(0.5, 0.5), 0);
  const shallow = K.kellyLmsr(0.7, 100, 0, 0, 5, 1);
  const deep = K.kellyLmsr(0.7, 100, 0, 0, 1e6, 1);
  assert.equal(shallow.side, "yes");
  assert.ok(shallow.spend < deep.spend, "a shallow market moves on you, so the right size is smaller");
  close(deep.spend, 0.4 * 100, 0.05); // (0.7 - 0.5) / (1 - 0.5) of the bankroll
  assert.ok(shallow.priceAfter < 0.7, "you stop while the price is still below your belief");
  const none = K.kellyLmsr(0.5, 100, 0, 0, 10);
  assert.equal(none.side, null);
  const half = K.kellyLmsr(0.7, 100, 0, 0, 10, 0.5);
  const full = K.kellyLmsr(0.7, 100, 0, 0, 10, 1);
  close(half.spend, full.spend / 2, 1e-9);
  const no = K.kellyLmsr(0.2, 100, 0, 0, 10, 1);
  assert.equal(no.side, "no");
});

test("kelly: risk-neutral spend pushes the price exactly to your belief", () => {
  const m = K.riskNeutralSpend("yes", 0.72, 3, 1, 10);
  const x = lmsr.sharesForSpend("yes", m, 3, 1, 10);
  close(lmsr.priceYes(3 + x, 1, 10), 0.72, 1e-9);
  assert.equal(K.riskNeutralSpend("yes", 0.4, 3, 1, 10), 0);
  // ...and it is the expected-profit maximum.
  const best = K.expectedProfit("yes", m, 0.72, 3, 1, 10);
  for (const d of [-0.5, 0.5]) assert.ok(K.expectedProfit("yes", m + d, 0.72, 3, 1, 10) <= best + 1e-12);
});

// ---------------------------------------------------------------- micromarkets from a live moneyline (derive.ts)
import * as D from "../lib/micro/derive.ts";

test("derive: de-vig two-way and three-way books", () => {
  const two = D.devig({ home: 0.46, away: 0.87 })!;
  close(two.home + two.away, 1, 1e-12);
  close(two.overround, 0.33, 1e-12);
  const one = D.devig({ home: null, away: 0.3 })!;
  close(one.home, 0.7, 1e-12);
  const three = D.devig({ home: 0.5, away: 0.3, draw: 0.25 })!;
  close(three.home + three.away + three.draw, 1, 1e-12);
  assert.equal(D.devig({ home: null, away: null }), null);
});

test("derive: basketball micros and the half -> win ladder hang together", () => {
  const d = D.deriveMicros("NBA", { home: 0.7, away: 0.3 }, { home: "Clippers", away: "Thunder" })!;
  const half = d.micros.find((m) => m.id === "half")!.p;
  assert.ok(half > 0.5 && half < 0.7, `the half is less decided than the game (${half})`);
  const l = d.ladder!;
  close(l.p2, 0.7, 1e-6);
  assert.ok(l.joint > l.independent && l.joint < Math.min(l.p1, l.p2), "leading at half and winning are linked");
  assert.ok(l.given > l.p2);
  const even = D.deriveMicros("NBA", { home: 0.5, away: 0.5 }, { home: "A", away: "B" })!;
  close(even.ladder!.joint, 3 / 8, 1e-4); // two fair halves of a symmetric walk: P(X1 > 0, X1 + X2 > 0) = 3/8
});

test("derive: soccer and hockey use Poisson rates fitted to the price", () => {
  const s = D.deriveMicros("EPL", { home: 0.45, away: 0.28, draw: 0.27 }, { home: "Arsenal", away: "Spurs" })!;
  assert.equal(s.sport, "soccer");
  for (const m of s.micros) assert.ok(m.p > 0 && m.p < 1);
  assert.ok(s.ladder!.joint > s.ladder!.independent);
  const h = D.deriveMicros("NHL", { home: 0.6, away: 0.4 }, { home: "Bruins", away: "Leafs" })!;
  const ot = h.micros.find((m) => m.id === "ot")!.p;
  assert.ok(ot > 0.15 && ot < 0.3, `regulation ties ~ 20% (${ot})`);
  assert.deepEqual(D.deriveMicros("MLB", { home: 0.5, away: 0.5 }, { home: "a", away: "b" })!.micros, []);
});

test("derive in play: first passage, anchored to the live price, ladders from the score", () => {
  // Driftless: P(hit a by t) = 2 Phi(-a / sqrt t).
  close(D.hitProb(1, 0, 1, 1), 2 * (1 - 0.8413447460685429), 1e-6);
  assert.ok(D.hitProb(1, 0.5, 1, 1) > D.hitProb(1, 0, 1, 1));
  const st = { period: 3, clockSecs: 300, homeScore: 70, awayScore: 62 };
  const d = D.deriveInPlay("NBA", { home: 0.8, away: 0.2 }, { home: "Clippers", away: "Thunder" }, st)!;
  assert.match(d.micros[0]!.label, /rest of the 3rd quarter/);
  const comeback = d.micros.find((m) => m.id === "comeback")!;
  assert.match(comeback.label, /Thunder take the lead/);
  assert.ok(comeback.p > 0.2 && comeback.p < 0.8 + 1e-9);
  assert.ok(d.ladder!.joint > d.ladder!.independent);
  const soc = D.deriveInPlay("EPL", { home: 0.7, away: 0.1, draw: 0.2 }, { home: "Arsenal", away: "Spurs" }, { period: 2, clockSecs: 0, minute: 60, homeScore: 1, awayScore: 0 })!;
  assert.match(soc.model, /In play at 1-0/);
  for (const m of soc.micros) assert.ok(m.p > 0 && m.p < 1);
});

import { parseScoreboard, findGame } from "../lib/espn.ts";

test("espn: scoreboard parsing and matching by abbreviation or nickname", () => {
  const s = parseScoreboard({
    events: [{ competitions: [{ status: { period: 2, displayClock: "4:21", type: { state: "in", shortDetail: "4:21 - 2nd" } }, competitors: [
      { homeAway: "home", score: "41", team: { abbreviation: "UML", name: "River Hawks" } },
      { homeAway: "away", score: "30", team: { abbreviation: "HAMP", name: "Pirates" } },
    ] }] }],
  });
  assert.equal(s[0]!.state, "in");
  assert.equal(s[0]!.clockSecs, 261);
  assert.equal(findGame(s, { code: "UML", name: "UMass Lowell River Hawks" }, { code: "HAMP", name: "Hampton Pirates" })!.homeScore, 41);
  assert.equal(findGame(s, { code: "X", name: "Lowell River Hawks" }, { code: "Y", name: "Hampton Pirates" })!.awayScore, 30);
  assert.equal(findGame(s, { code: "X", name: "A" }, { code: "Y", name: "B" }), null);
});

import { buildScorecard } from "../lib/scorecard.ts";

test("scorecard: the Hedge blend learns who to trust over the night", () => {
  const entries = Array.from({ length: 8 }, (_, i) => {
    const o = (i % 3 === 0 ? 1 : 0) as 0 | 1;
    return { room: 0.5, model: o ? 0.85 : 0.15, gemini: null, outcome: o };
  });
  const c = buildScorecard(entries);
  assert.ok(c.weights!.model > 0.5 && c.weights!.model > 3 * c.weights!.room, `the sharp model earns the weight (${c.weights!.model})`);
  assert.ok(c.blend! < c.room!, "the blend beats the coin-flip room");
  assert.equal(buildScorecard([]).blend, null);
});

import { pickFrom, shortName, type LiveGame } from "../lib/liveBoard.ts";

test("live pick: the most uncertain moment of the busiest game in progress", () => {
  const mk = (id: string, live: boolean, volume: number, ps: number[]): LiveGame => ({
    id, league: "NBA", title: id, startTime: null, live, url: null, volume,
    home: { code: "H", name: "Home", prob: 0.6, short: "Home" }, away: { code: "A", name: "Away", prob: 0.4, short: "Away" }, draw: null,
    score: live ? { home: 50, away: 48, display: "5:00 - 3rd", state: "in" } : null,
    derived: { sport: "basketball", fair: { home: 0.6, away: 0.4, draw: 0, overround: 0 }, model: "m", micros: ps.map((p, i) => ({ id: `m${i}`, label: `Moment ${id}${i}`, p, how: "h" })), ladder: null },
  });
  const pick = pickFrom([mk("busy-pre", false, 9e5, [0.5]), mk("live", true, 100, [0.95, 0.31, 0.62, 0.05]), mk("live-small", true, 10, [0.5])])!;
  assert.equal(pick.text, "Away at Home: Moment live2", "in progress beats volume; 62% is closest to a coin flip");
  assert.match(pick.rationale, /Away 48, Home 50 \(5:00 - 3rd\)/);
  assert.equal(pickFrom([]), null);
  assert.equal(shortName("St. John's Red Storm"), "Red Storm");
  assert.equal(shortName("Boston Bruins"), "Bruins");
});

test("live pick on the box: offered first by games with livePick", async () => {
  const lobby = await import("../lib/lobby.ts");
  const l = await lobby.createLobby("lp1", "live-night", "market");
  assert.equal(lobby.momentsFor(l)[0]!.id, "moment:live_pick");
  const other = await lobby.createLobby("lp2", "football", "market");
  assert.ok(!lobby.momentsFor(other).some((m) => m.id === "moment:live_pick"));
});

test("live questions name the game and keep team names capitalised", () => {
  const g = { home: { short: "Hawkeyes" }, away: { short: "Cornhuskers" } };
  assert.equal(D.questionFor(g, "Goes to overtime"), "Cornhuskers at Hawkeyes: goes to overtime");
  assert.equal(D.questionFor(g, "Hawkeyes outscore Cornhuskers the rest of the 4th quarter"), "Cornhuskers at Hawkeyes: Hawkeyes outscore Cornhuskers the rest of the 4th quarter");
});

test("GET /api/live always answers 200 with games it could price (or none, with a note)", async () => {
  const route = await import("../app/api/live/route.ts");
  const r = await route.GET(new Request("http://x/api/live?league=NBA&limit=5"));
  assert.equal(r.status, 200);
  const j = (await r.json()) as { count: number; source: string; note: string; games: { league: string; derived: unknown }[] };
  assert.equal(j.count, j.games.length);
  assert.ok(j.count <= 5);
  assert.ok(["live", "snapshot", "unavailable"].includes(j.source));
  for (const g of j.games) assert.equal(g.league, "NBA");
  if (!j.count) assert.match(j.note, /Gemini/);
});

test("scorecard: Murphy's breakdown of the room's Brier score once there are 5 questions", () => {
  const mk = (room: number, outcome: 0 | 1) => ({ room, model: null, gemini: null, outcome });
  const four = buildScorecard([mk(0.7, 1), mk(0.3, 0), mk(0.6, 1), mk(0.2, 0)]);
  assert.equal(four.murphy, null);
  const six = buildScorecard([mk(0.7, 1), mk(0.3, 0), mk(0.6, 1), mk(0.2, 0), mk(0.9, 1), mk(0.5, 0)]);
  const m = six.murphy!;
  close(m.reliability - m.resolution + m.uncertainty, six.room!, 0.01);
});

import { pickLadderFrom } from "../lib/liveBoard.ts";

test("live pick, ladder first: the busiest in-play game whose ladder is still a real question", () => {
  const mk = (id: string, live: boolean, volume: number, p1: number): LiveGame => ({
    id, league: "NFL", title: id, startTime: null, live, url: null, volume,
    home: { code: "H", name: "Home", prob: 0.5, short: "Home" }, away: { code: "A", name: "Away", prob: 0.5, short: "Away" }, draw: null,
    score: null,
    derived: { sport: "football", fair: { home: 0.5, away: 0.5, draw: 0, overround: 0 }, model: "m", micros: [], ladder: { legs: ["Home lead at half", "Home win"], tags: ["Lead at half", "Win"], p1, p2: 0.5, joint: 0.375, independent: p1 * 0.5, given: 0.375 / p1 } },
  });
  const body = pickLadderFrom([mk("pre", false, 9e9, 0.5), mk("decided", true, 9e6, 0.97), mk("live", true, 10, 0.5)])!;
  assert.equal(body.game, "Away at Home");
  assert.equal(body.legs[0]!.tag, "Lead at half");
  assert.equal(pickLadderFrom([mk("pre", false, 1, 0.5)]), null);
});

test("ladderBody survives a kept board from before leg tags existed", () => {
  const old = { legs: ["Home lead at half", "Home win"], p1: 0.5, p2: 0.5, joint: 0.375, independent: 0.25, given: 0.75 } as unknown as D.DerivedLadder;
  const b = D.ladderBody({ home: { short: "Home" }, away: { short: "Away" } }, old, "m");
  assert.equal(b.legs[0]!.tag, "Home lead at half");
});

test("NBA timeout ladder: scoring next lifts the chance of winning the quarter", () => {
  const l = L.nbaTimeoutLadder(null);
  assert.equal(l.legs.length, 2);
  assert.ok(l.premium > 0, "the legs are linked");
  assert.ok(l.links[0]! > 0);
  l.legs.forEach((leg, i) => close(S.prob(l.joint, S.lit(2, i)), leg.prior, 1e-6));
});

test("kelly against any market maker: same answer as the LMSR version, and it runs on LS-LMSR", () => {
  const a = K.kellyLmsr(0.7, 50, 2, 0, 10, 0.5);
  const b = K.kellyWith(0.7, 50, {
    priceYes: lmsr.priceYes(2, 0, 10),
    sharesFor: (side, m) => lmsr.sharesForSpend(side, m, 2, 0, 10),
    priceAfter: (side, m) => {
      const x = lmsr.sharesForSpend(side, m, 2, 0, 10);
      return side === "yes" ? lmsr.priceYes(2 + x, 0, 10) : lmsr.priceYes(2, x, 10);
    },
  }, 0.5);
  close(a.spend, b.spend, 1e-9);
  const ls = LS.createLs([0.5, 0.5], LS.alphaForVig(0.04, 2), 10 / LS.alphaForVig(0.04, 2));
  const c = K.kellyWith(0.7, 50, {
    priceYes: LS.probabilities(ls)[0]!,
    sharesFor: (side, m) => LS.sharesForSpend(ls, side === "yes" ? 0 : 1, m),
    priceAfter: (side, m) => LS.probabilities(LS.spend(ls, side === "yes" ? 0 : 1, m).market)[0]!,
  }, 0.5);
  assert.equal(c.side, "yes");
  assert.ok(c.spend > 0 && c.spend < 50 && c.priceAfter < 0.7);
});

import { fetchMoneyline } from "../lib/gemini.ts";

test("fetchMoneyline reads one game's moneyline from its event page (mid of bid and ask)", async () => {
  const payload = { data: { ticker: "NFL-T-DEN-PIT-M", title: "Denver vs Pittsburgh", contracts: [
    { ticker: "PIT", label: "Pittsburgh", prices: { bestBid: "0.68", bestAsk: "0.71", lastTradePrice: "0.69" } },
    { ticker: "DEN", label: "Denver", prices: { bestBid: "0.28", bestAsk: "0.31", lastTradePrice: "0.31" } },
  ] } };
  let calls = 0;
  const f = (async () => {
    calls++;
    return new Response(JSON.stringify(payload), { status: 200, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
  const ml = await fetchMoneyline(`NFL-T${Date.now()}-DEN-PIT`, { fetch: f, apiBase: "http://gemini.test" });
  assert.ok(ml.PIT! > 0.68 && ml.PIT! < 0.71, JSON.stringify(ml));
  assert.ok(ml.DEN! > 0.28 && ml.DEN! < 0.31);
  assert.equal(calls, 1);
});

test("derive in play: at a break the period market is the next period, not the last few seconds", () => {
  const d = D.deriveInPlay("NFL", { home: 0.66, away: 0.34 }, { home: "Steelers", away: "Broncos" }, { period: 1, clockSecs: 0, homeScore: 14, awayScore: 0 })!;
  assert.match(d.micros[0]!.label, /Steelers outscore Broncos the 2nd quarter/);
  assert.ok(d.micros[0]!.p > 0.2 && d.micros[0]!.p < 0.8, `a real question (${d.micros[0]!.p})`);
});

test("totals: fit the market's points ladder and price the points moments", () => {
  // A ladder generated from N(41, 9): the fit recovers it.
  const ladder = [30.5, 34.5, 37.5, 40.5, 43.5, 47.5, 51.5].map((line) => ({ line, p: 1 - 0.5 * (1 + erf((line - 41) / (9 * Math.SQRT2))) }));
  const fit = D.fitTotal(ladder)!;
  close(fit.mu, 41, 0.05);
  close(fit.sigma, 9, 0.05);
  const pre = D.totalsMicros("NFL", fit, null);
  assert.equal(pre.length, 2);
  assert.match(pre[0]!.label, /^42\+ total points$/);
  close(pre[0]!.p, 1 - (0.5 * (1 + erf((41.5 - 41) / (9 * Math.SQRT2)))), 0.01);
  const live = D.totalsMicros("NFL", fit, { period: 2, clockSecs: 300, homeScore: 14, awayScore: 3 });
  assert.match(live[1]!.label, /points in the rest of the 2nd quarter/);
  for (const m of live) assert.ok(m.p > 0.05 && m.p < 0.95, `${m.label} ${m.p}`);
  assert.equal(D.fitTotal([{ line: 40.5, p: 0.5 }]), null);
});

function erf(x: number): number {
  // Abramowitz-Stegun 7.1.26
  const t = 1 / (1 + 0.3275911 * Math.abs(x));
  const y = 1 - ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x);
  return x >= 0 ? y : -y;
}

import { fetchTotals } from "../lib/gemini.ts";

test("fetchTotals reads the total-points ladder from the event page", async () => {
  const payload = { data: { ticker: "NFL-X-A-B-T", title: "A vs B: Total Points", contracts: [
    { ticker: "O40", label: "More than 40.5 points scored", prices: { bestBid: "0.51", bestAsk: "0.53" } },
    { ticker: "O37", label: "More than 37.5 points scored", prices: { bestBid: "0.59", bestAsk: "0.63" } },
    { ticker: "X", label: "Something else", prices: { bestBid: "0.5", bestAsk: "0.5" } },
  ] } };
  const f = (async () => new Response(JSON.stringify(payload), { status: 200, headers: { "content-type": "application/json" } })) as unknown as typeof fetch;
  const t = await fetchTotals(`NFL-T${Date.now()}-A-B`, { fetch: f, apiBase: "http://gemini.test" });
  assert.deepEqual(t.map((x) => x.line), [37.5, 40.5]);
  assert.ok(t[0]!.p > 0.59 && t[0]!.p < 0.63);
});

test("goals: fit the market's total-goals ladder as a Poisson count, in play too", () => {
  // A ladder from 2.7 remaining goals with 1 already scored.
  const lam = 2.7;
  const scored = 1;
  const ladder = [1.5, 2.5, 3.5, 4.5].map((line) => ({ line, p: H.pAtLeastIn(H.ratePrior(lam, 1e7), Math.floor(line) - scored + 1, 1) }));
  const fit = D.fitGoals(ladder, scored)!;
  close(fit.lambda, lam, 0.02);
  const ms = D.goalsMicros(fit.lambda, scored);
  close(ms[0]!.p, 1 - Math.exp(-lam), 0.01);
  assert.match(ms[1]!.label, /^\d\+ total goals$/);
  assert.equal(D.fitGoals([{ line: 2.5, p: 0.5 }]), null);
});

test("live legs settle from the scoreboard: segment, win, next goal", () => {
  const base = { home: 14, away: 5 };
  const seg = { kind: "segment", team: "home", period: 2, base } as const;
  assert.equal(D.settleLiveLeg(seg, { home: 17, away: 5, period: 2, display: "1:51 - 2nd", state: "in" }), null, "the quarter is still on");
  assert.equal(D.settleLiveLeg(seg, { home: 17, away: 5, period: 2, display: "Halftime", state: "in" }), "yes");
  assert.equal(D.settleLiveLeg(seg, { home: 17, away: 8, period: 3, display: "15:00 - 3rd", state: "in" }), "no", "3-3 in the segment is not outscoring");
  assert.equal(D.settleLiveLeg(seg, { home: 14, away: 5, period: 2, display: "End of 2nd Quarter", state: "in" }), "no");
  const next = { kind: "next", team: "home", base: { home: 0, away: 1 } } as const;
  assert.equal(D.settleLiveLeg(next, { home: 0, away: 1, display: "47'", state: "in" }), null);
  assert.equal(D.settleLiveLeg(next, { home: 1, away: 1, display: "60'", state: "in" }), "yes");
  assert.equal(D.settleLiveLeg(next, { home: 0, away: 2, display: "60'", state: "in" }), "no");
  assert.equal(D.settleLiveLeg(next, { home: 1, away: 2, display: "70'", state: "in" }), null, "both scored between reads: the host decides");
  assert.equal(D.settleLiveLeg(next, { home: 0, away: 1, display: "FT", state: "post" }), "no", "no more goals");
  const win = { kind: "win", team: "home" } as const;
  assert.equal(D.settleLiveLeg(win, { home: 20, away: 5, period: 4, display: "0:12 - 4th", state: "in" }), null);
  assert.equal(D.settleLiveLeg(win, { home: 20, away: 5, period: 4, display: "Final", state: "post" }), "yes");
  assert.equal(D.settleLiveLeg(win, { home: 1, away: 1, display: "FT", state: "post" }), "no", "a draw is not a win");
  // The board's live ladders carry these rules.
  const d = D.deriveInPlay("NFL", { home: 0.7, away: 0.3 } as never, { home: "Steelers", away: "Broncos" }, { homeScore: 14, awayScore: 5, period: 2, clockSecs: 230, minute: null } as never);
  assert.deepEqual(d?.ladder?.rules?.[0], { kind: "segment", team: "home", period: 2, base: { home: 14, away: 5 } });
  // Pregame: lead at half is the first half from 0-0 (period 1 in two-half college basketball), score first from 0-0.
  assert.deepEqual(D.deriveMicros("NFL", { home: 0.6, away: 0.4 }, { home: "Steelers", away: "Broncos" })?.ladder?.rules?.[0], { kind: "segment", team: "home", period: 2, base: { home: 0, away: 0 }, pre: true });
  assert.equal((D.deriveMicros("NCAAM", { home: 0.6, away: 0.4 }, { home: "Duke", away: "UNC" })?.ladder?.rules?.[0] as { period: number }).period, 1);
  assert.deepEqual(D.deriveMicros("EPL", { home: 0.45, away: 0.3, draw: 0.25 }, { home: "Chelsea", away: "Forest" })?.ladder?.rules?.[0], { kind: "next", team: "home", base: { home: 0, away: 0 }, regulation: 2, pre: true });
});

test("in-play ladder: the joint never beats either leg, at a break or mid-period", () => {
  for (const [period, clockSecs] of [[2, 0], [2, 20], [2, 230], [1, 600], [3, 40]] as const) {
    for (const p of [0.1, 0.5, 0.86, 0.97]) {
      for (const [hs, as] of [[24, 5], [7, 7], [0, 10]] as const) {
        const d = D.deriveInPlay("NFL", { home: p, away: 1 - p }, { home: "Steelers", away: "Broncos" }, { homeScore: hs, awayScore: as, period, clockSecs, minute: null } as never);
        const lad = d?.ladder;
        if (!lad) continue;
        assert.ok(lad.joint <= lad.p1 + 1e-9 && lad.joint <= lad.p2 + 1e-9, `joint ${lad.joint} vs ${lad.p1}, ${lad.p2} (Q${period} ${clockSecs}s, p ${p}, ${hs}-${as})`);
        assert.ok(lad.given <= 1 + 1e-9, `given ${lad.given}`);
      }
    }
  }
});

test("every derived ladder: the joint never beats either leg (all sports, pregame and in play)", () => {
  const bad: string[] = [];
  const check = (tag: string, lad: { joint: number; p1: number; p2: number } | null | undefined) => {
    if (lad && (lad.joint > lad.p1 + 1e-9 || lad.joint > lad.p2 + 1e-9)) bad.push(`${tag}: ${lad.joint.toFixed(4)} vs ${lad.p1.toFixed(4)}, ${lad.p2.toFixed(4)}`);
  };
  for (const lg of ["NFL", "NBA", "NCAAM", "NHL", "EPL", "UCL"]) {
    for (const p of [0.08, 0.3, 0.5, 0.7, 0.92]) {
      const q = lg === "EPL" || lg === "UCL" ? { home: p * 0.75, away: (1 - p) * 0.75, draw: 0.25 } : { home: p, away: 1 - p };
      check(`${lg} pre ${p}`, D.deriveMicros(lg, q, { home: "A", away: "B" })?.ladder);
      for (const [hs, as, period, clockSecs, minute] of [[0, 0, 1, 500, 20], [1, 0, 2, 300, 70], [0, 2, 2, 60, 85], [3, 3, 3, 900, null]] as const) {
        check(`${lg} in ${p} ${hs}-${as} P${period}`, D.deriveInPlay(lg, q, { home: "A", away: "B" }, { homeScore: hs, awayScore: as, period, clockSecs, minute } as never)?.ladder);
      }
    }
  }
  assert.deepEqual(bad, []);
});

test("live legs read late or into overtime settle from the linescores", () => {
  // Win the rest of the 2nd from 14-5; read in the 3rd after 10 more Broncos points (Q2 itself ended 17-5).
  const seg = { kind: "segment", team: "home", period: 2, base: { home: 14, away: 5 } } as const;
  const late = { home: 17, away: 15, period: 3, display: "9:10 - 3rd", state: "in", lines: { home: [14, 3, 0], away: [0, 5, 10] } };
  assert.equal(D.settleLiveLeg(seg, late), "yes", "3-0 in the rest of the 2nd, whatever came after");
  assert.equal(D.settleLiveLeg(seg, { ...late, lines: undefined }), "no", "without linescores the running score is all there is");
  // Hockey "score next" from 1-1 with no regulation goal: overtime and shootout goals do not count.
  const next = { kind: "next", team: "home", base: { home: 1, away: 1 }, regulation: 3 } as const;
  assert.equal(D.settleLiveLeg(next, { home: 2, away: 1, period: 5, display: "Final/SO", state: "post", lines: { home: [1, 0, 0, 0, 1], away: [1, 0, 0, 0, 0] } }), "no");
  assert.equal(D.settleLiveLeg(next, { home: 2, away: 1, period: 4, display: "2:10 - OT", state: "in", lines: { home: [1, 0, 1, 0], away: [1, 0, 0, 0] } }), "yes", "a regulation goal still counts when read in OT");
  assert.equal(D.settleLiveLeg(next, { home: 2, away: 1, period: 4, display: "OT", state: "in" }), null, "in OT with no linescores: the host decides");
  // 25 s left in the 2nd with play on is still the 2nd quarter, not a break.
  const d = D.deriveInPlay("NFL", { home: 0.6, away: 0.4 }, { home: "A", away: "B" }, { homeScore: 7, awayScore: 3, period: 2, clockSecs: 25, minute: null } as never);
  assert.equal((d?.ladder?.rules?.[0] as { period: number } | undefined)?.period ?? 2, 2);
});

test("single live moments settle from the score: margin, overtime, another goal, totals, points in a period", () => {
  const st = (o: Partial<{ home: number; away: number; period: number; display: string; state: string; lines: { home: number[]; away: number[] } }>) => ({ home: 0, away: 0, period: 4, display: "5:00 - 4th", state: "in", ...o });
  assert.equal(D.settleLiveLeg({ kind: "margin", max: 8 }, st({ home: 20, away: 14 })), null);
  assert.equal(D.settleLiveLeg({ kind: "margin", max: 8 }, st({ home: 20, away: 14, state: "post" })), "yes");
  assert.equal(D.settleLiveLeg({ kind: "margin", max: 8 }, st({ home: 30, away: 14, state: "post" })), "no");
  assert.equal(D.settleLiveLeg({ kind: "ot", regulation: 4 }, st({ period: 5, display: "10:00 - OT" })), "yes");
  assert.equal(D.settleLiveLeg({ kind: "ot", regulation: 4 }, st({ state: "post", lines: { home: [7, 7, 7, 7], away: [0, 7, 7, 3] } })), "no");
  assert.equal(D.settleLiveLeg({ kind: "more", base: 2 }, st({ home: 2, away: 1 })), "yes");
  assert.equal(D.settleLiveLeg({ kind: "more", base: 2 }, st({ home: 1, away: 1, state: "post" })), "no");
  assert.equal(D.settleLiveLeg({ kind: "total", n: 45 }, st({ home: 24, away: 21 })), "yes", "reached before the end");
  assert.equal(D.settleLiveLeg({ kind: "total", n: 45 }, st({ home: 24, away: 17, state: "post" })), "no");
  const seg = { kind: "segTotal", period: 3, base: 29, n: 8 } as const;
  assert.equal(D.settleLiveLeg(seg, st({ home: 27, away: 5, period: 3, display: "9:00 - 3rd" })), null);
  assert.equal(D.settleLiveLeg(seg, st({ home: 31, away: 7, period: 3, display: "4:00 - 3rd" })), "yes", "9 points already in the 3rd");
  assert.equal(D.settleLiveLeg(seg, st({ home: 34, away: 12, period: 4, display: "12:00 - 4th", lines: { home: [14, 10, 3, 7], away: [0, 5, 0, 7] } })), "no", "3 in the 3rd; the 4th's points don't count");
  // The board's in-play moments carry them.
  const d = D.deriveInPlay("NFL", { home: 0.8, away: 0.2 }, { home: "Steelers", away: "Broncos" }, { homeScore: 24, awayScore: 5, period: 3, clockSecs: 800, minute: null } as never);
  assert.deepEqual(d?.micros.find((m) => m.id === "close")?.rule, { kind: "margin", max: 8 });
  assert.deepEqual(d?.micros.find((m) => m.id === "ot")?.rule, { kind: "ot", regulation: 4 });
});

test("soccer extra time is not priced: goals after 90 minutes do not count", () => {
  const et = { home: 2, away: 1, period: 3, display: "95' ET", state: "in", lines: { home: [1, 0, 1], away: [1, 0, 0] } };
  assert.equal(D.settleLiveLeg({ kind: "more", base: 2, regulation: 2 }, et), "no", "1-1 after 90: no more regulation goals");
  assert.equal(D.settleLiveLeg({ kind: "total", n: 3, regulation: 2 }, et), "no");
  assert.equal(D.settleLiveLeg({ kind: "next", team: "home", base: { home: 1, away: 1 }, regulation: 2 }, et), "no");
  assert.equal(D.settleLiveLeg({ kind: "more", base: 2, regulation: 2 }, { ...et, lines: undefined }), null, "no linescores in extra time: the host decides");
});

test("de-vig: a wide late-game book is de-vigged by the power method, a normal one proportionally", () => {
  // Chelsea 2-3 Forest at 90'+4': Gemini 98% Forest, 9% Chelsea, 23% draw (130% in all, the long shots stale).
  const wide = D.devig({ home: 0.98, away: 0.09, draw: 0.23 })!;
  assert.ok(wide.home > 0.94 && wide.home < 0.97, `home ${wide.home}`);
  assert.ok(Math.abs(wide.home + wide.away + wide.draw - 1) < 1e-9);
  assert.ok(wide.away < wide.draw && wide.draw < 0.06);
  // Proportional would have said 75%, and the goal model would have invented goals to explain it.
  const normal = D.devig({ home: 0.52, away: 0.5 })!;
  assert.ok(Math.abs(normal.home - 0.52 / 1.02) < 1e-12, "a 2% book stays proportional");
  const sharp2 = D.devig({ home: 0.97, away: 0.12 })!;
  assert.ok(sharp2.home > 0.9 && sharp2.home < 0.96, `two-way ${sharp2.home}`);
  // No jump between the methods: they are blended from a 4% to a 12% overround.
  const lo = D.devig({ home: 0.97, away: 0.109 })!.home;
  const hi = D.devig({ home: 0.97, away: 0.111 })!.home;
  assert.ok(Math.abs(hi - lo) < 0.005, `7.9% vs 8.1%: ${lo} vs ${hi}`);
});

test("soccer in play: a leader's own scoring rate is not left free by the prices (no goal a minute at 90'+5')", () => {
  const late = D.deriveInPlay("EPL", { home: 0.98, away: 0.09, draw: 0.23 }, { home: "Forest", away: "Chelsea" }, { homeScore: 3, awayScore: 2, period: 2, clockSecs: 0, minute: 90 } as never)!;
  const more = late.micros.find((m) => m.id === "more")!.p;
  assert.ok(more < 0.2, `another goal in the last 3 minutes: ${more}`);
  // Early on the prices still decide: 0-0 at 20', an even-ish game, plenty of goals left.
  const early = D.deriveInPlay("EPL", { home: 0.45, away: 0.3, draw: 0.27 }, { home: "A", away: "B" }, { homeScore: 0, awayScore: 0, period: 1, clockSecs: 0, minute: 20 } as never)!;
  assert.ok(early.micros.find((m) => m.id === "more")!.p > 0.8);
});

test("period tags for the by-period score line", () => {
  assert.deepEqual([0, 1, 2, 3, 4].map((i) => D.periodTag("NFL", i, 5, "Final/OT")), ["Q1", "Q2", "Q3", "Q4", "OT"]);
  assert.deepEqual([0, 1, 2].map((i) => D.periodTag("NCAAM", i, 3, "Final/OT")), ["H1", "H2", "OT"]);
  assert.deepEqual([3, 4].map((i) => D.periodTag("NHL", i, 5, "Final/SO")), ["OT", "SO"], "regular-season shootout");
  assert.deepEqual([3, 4].map((i) => D.periodTag("NHL", i, 5, "Final/2OT")), ["OT", "2OT"], "playoff double overtime");
  assert.equal(D.periodTag("EPL", 1, 2, "FT"), "H2");
});

test("soccer: the remaining-goals prior stays out of the early game, and extra time prices nothing", () => {
  // Early, the fit matches the quoted 1X2 (here from 1.0 + 0.8 expected goals).
  const early = D.deriveInPlay("EPL", { home: 0.4199, away: 0.2541, draw: 0.326 }, { home: "A", away: "B" }, { homeScore: 0, awayScore: 0, period: 1, clockSecs: 0, minute: 1 } as never)!;
  assert.match(early.model, /1\.0\d more goals for A|0\.9\d more goals for A/, early.model);
  assert.equal(D.periodTag("MLB", 9, 10, "Final/10"), "10");
  assert.equal(D.periodTag("NHL", 4, 5, "Shootout"), "SO");
});

// ---------------------------------------------------------------- pm-AMM (pmamm.ts)
import * as PM from "../lib/micro/pmamm.ts";

test("pm-AMM: reserves satisfy the invariant, price is Phi(z), value is L phi(z)", () => {
  const inv = (x: number, y: number, L: number) => (y - x) * PM.Phi((y - x) / L) + L * PM.phi((y - x) / L) - y;
  for (const p of [0.05, 0.3, 0.5, 0.71, 0.95]) {
    const m = PM.createPm(p, 7, 0, 30_000, 0);
    const r = PM.reserves(m, 0);
    assert.ok(Math.abs(inv(r.x, r.y, r.L)) < 1e-9, `invariant at ${p}`);
    assert.ok(Math.abs(PM.priceYes(m) - p) < 1e-6);
    const P = PM.priceYes(m);
    assert.ok(Math.abs(P * r.x + (1 - P) * r.y - r.value) < 1e-6, "V = P x + (1-P) y = L phi(z)");
    // Marginal price: a tiny YES buy pays about 1/P shares per dollar.
    const tiny = PM.buy(m, "yes", 1e-4, 0);
    assert.ok(Math.abs(tiny.shares / 1e-4 - 1 / p) / (1 / p) < 1e-3, `marginal price at ${p}`);
    // After a trade the reserves still satisfy the invariant at the new z.
    const big = PM.buy(m, "no", 3, 0);
    const r2 = PM.reserves(big.market, 0);
    assert.ok(Math.abs(inv(r2.x, r2.y, r2.L)) < 1e-9);
    assert.ok(big.price < p, "buying NO lowers YES");
  }
});

test("pm-AMM: depth thins toward the lock (sqrt of the time left), and the house loses at most the opening reserve", () => {
  const m = PM.createPm(0.5, 7, 0, 30_000, 0);
  const early = PM.buy(m, "yes", 5, 0).price;
  const mid = PM.buy(m, "yes", 5, 22_500).price; // a quarter of the window left: half the liquidity
  const late = PM.buy(m, "yes", 5, 29_000).price;
  assert.ok(early < mid && mid < late, `the same $5 moves the price more later: ${early} ${mid} ${late}`);
  assert.ok(Math.abs(PM.liquidityAt(m, 22_500) - m.L / 2) < 1e-9);
  // Worst case for the house: random traders all buying the side that wins. Loss = shares paid - cash taken.
  let worst = 0;
  for (let seed = 1; seed <= 200; seed++) {
    let s = seed;
    const rnd = () => ((s = (s * 16807) % 2147483647) / 2147483647);
    let mk = PM.createPm(0.2 + 0.6 * rnd(), 7, 0, 30_000, 0);
    const opening = Math.max(PM.reserves(mk, 0).x, PM.reserves(mk, 0).y);
    let cash = 0;
    let yes = 0;
    for (let i = 0; i < 25; i++) {
      const t = (i / 25) * 30_000;
      const d = 0.5 + 6 * rnd();
      const r = PM.buy(mk, "yes", d, t);
      mk = r.market;
      cash += d;
      yes += r.shares;
    }
    worst = Math.max(worst, yes - cash);
    assert.ok(yes - cash <= opening + 1e-9, `loss ${yes - cash} within the opening reserve ${opening}`);
  }
  assert.ok(worst > 0, "the bound is not vacuous");
});

test("sharpened crowd: extremize, a shrunk least-Brier factor, prequential scorecard line", async () => {
  const { extremize, fitSharpen, SHARPEN_PRIOR } = await import("../lib/calls.ts");
  const { buildScorecard, sharpenNight } = await import("../lib/scorecard.ts");
  // d = 1 is the identity, d > 1 pushes away from 50%, 50% stays put, and it is symmetric.
  assert.ok(Math.abs(extremize(0.7, 1) - 0.7) < 1e-12);
  assert.ok(extremize(0.7, 2) > 0.8 && extremize(0.3, 2) < 0.2);
  assert.ok(Math.abs(extremize(0.5, 2.5) - 0.5) < 1e-12);
  assert.ok(Math.abs(extremize(0.7, 2) + extremize(0.3, 2) - 1) < 1e-12);
  // Nothing to learn from under two questions.
  assert.equal(fitSharpen([]), 1);
  assert.equal(fitSharpen([{ p: 0.7, o: 1 }]), 1);
  // A flat loss (every pooled call at 50%) is no evidence either way: d stays at 1.
  assert.equal(fitSharpen([{ p: 0.5, o: 1 }, { p: 0.5, o: 0 }, { p: 0.5, o: 1 }]), 1);
  // An underconfident room (60% on things that keep happening) learns d > 1, shrunk toward 1 by the prior.
  const under = Array.from({ length: 8 }, (_, i) => ({ p: i % 2 ? 0.6 : 0.4, o: (i % 2 ? 1 : 0) as 0 | 1 }));
  const d = fitSharpen(under);
  assert.ok(d > 1 && d <= 1 + (3 - 1) * 8 / (8 + SHARPEN_PRIOR) + 1e-9, `d=${d}`);
  // An overconfident room (90% on coin flips) learns d < 1.
  const over = Array.from({ length: 8 }, (_, i) => ({ p: 0.9, o: (i % 2) as 0 | 1 }));
  assert.ok(fitSharpen(over) < 1);
  // The scorecard sharpens without hindsight and says so when it helps.
  const entries = under.map(({ p, o }) => ({ room: p, model: null, gemini: null, outcome: o, calls: true }));
  const sh = sharpenNight(entries)!;
  assert.equal(sh.n, 8);
  assert.ok(sh.brier < sh.plain, JSON.stringify(sh));
  const card = buildScorecard(entries);
  assert.match(card.verdict, /underconfident/);
  // Money mode entries without calls do not feed it.
  assert.equal(sharpenNight(entries.map((e) => ({ ...e, calls: undefined }))), null);
});
