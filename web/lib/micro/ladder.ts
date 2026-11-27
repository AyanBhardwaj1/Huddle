// Ladders: linked micromarkets on one moment, priced jointly from the sport models.
//
//   NFL  3rd down   -> convert?  -> touchdown on this drive?
//   NBA  FT trip    -> make the 1st? -> make the 2nd?            (shooter form links the two)
//   Soccer corner   -> shot on target? -> goal from it?          (no goal without a shot on target)
//
// Each ladder is a joint prior over its legs (space.jointPrior: max entropy given the model's marginals and
// the conditional that links them), ready for a ComboMarket. The parlay of all legs is priced from the joint,
// not as a product of the legs: `premium` is how far the correlation moves it from the independent price.
import { conversionProb, driveResultProbs } from "../replay/nfl";
import { defaultNbaStrength, NBA, nbaQuarterProbs, nextScoreProb } from "../replay/nba";
import type { GameState } from "../replay/types";
import { cornerShotOnTargetProb } from "../replay/soccer";
import { createCombo, type ComboMarket } from "./combo";
import { atLeast, frechet, independent, jointFromPhi, jointPrior, phi, prob, type Dist, type LinkSpec } from "./space";

export interface Leg {
  text: string;
  short: string;
  /** One or two words for tight spots (scenario tables, the box): "Convert", "TD". */
  tag?: string;
  prior: number;
}

export interface Ladder {
  kind: string;
  legs: Leg[];
  joint: Dist;
  /** Price of every leg hitting, from the joint. */
  parlay: number;
  /** Parlay price if the legs were independent (product of the legs). */
  independentParlay: number;
  /** parlay / independentParlay - 1: positive when the legs help each other. */
  premium: number;
  /** Correlation between consecutive legs (phi coefficient). */
  links: number[];
  rationale: string;
}

/**
 * Keep every state alive: a combo market needs mass > 0 on each (the model is never certain: a deflected
 * corner can go in without a shot on target). 0.5% also caps the subsidy at b ln 200, about 5.3 b.
 */
const FLOOR = 0.005;

function build(kind: string, legs: Leg[], links: LinkSpec[], rationale: string): Ladder {
  const ps = legs.map((l) => l.prior);
  // A link at a Frechet edge (no goal without a shot on target) would need a zero state, which IPF only
  // approaches in the limit: keep each linked joint FLOOR inside its bounds so the fit converges exactly.
  const inside = links.map((l) => {
    const pi = ps[l.i]!;
    const pj = ps[l.j]!;
    const raw = l.joint ?? (l.jGivenI !== undefined ? pi * l.jGivenI : jointFromPhi(pi, pj, l.phi ?? 0));
    const { lo, hi } = frechet(pi, pj);
    const joint = lo + FLOOR <= hi - FLOOR ? Math.min(hi - FLOOR, Math.max(lo + FLOOR, raw)) : raw;
    return { i: l.i, j: l.j, joint };
  });
  const joint = floorByMixing(jointPrior(ps, inside).dist, independent(ps));
  const k = legs.length;
  const parlay = prob(joint, atLeast(k, k));
  const independentParlay = legs.reduce((a, l) => a * l.prior, 1);
  return {
    kind, legs, joint, parlay, independentParlay, premium: parlay / independentParlay - 1,
    links: legs.slice(1).map((_, i) => phi(joint, i, i + 1)), rationale,
  };
}

/**
 * Lift every state to at least FLOOR by mixing with the independent joint: (1 - e) fit + e indep. Both have the
 * same marginals, so the legs keep their model prices exactly and only the correlation shrinks, by the
 * smallest e that works. (If independence itself is below the floor somewhere, clip and renormalise.)
 */
function floorByMixing(fit: Dist, indep: Dist): Dist {
  let e = 0;
  fit.forEach((f, s) => {
    const u = indep[s]!;
    if (f < FLOOR && u > FLOOR) e = Math.max(e, (FLOOR - f) / (u - f));
  });
  const mixed = fit.map((f, s) => (1 - e) * f + e * indep[s]!);
  if (mixed.every((x) => x >= FLOOR * 0.999)) return mixed;
  const clipped = mixed.map((x) => Math.max(FLOOR, x));
  const t = clipped.reduce((a, b) => a + b, 0);
  return clipped.map((x) => x / t);
}

const pct = (p: number) => `${Math.round(p * 100)}%`;

/** NFL: convert this 3rd down, then score a touchdown on the drive. */
export function nflThirdDownLadder(s: { distance?: number; yardline?: number; secondsRemaining?: number; team?: string | null } = {}): Ladder {
  const distance = s.distance ?? 5;
  const yardline = s.yardline ?? 50;
  const secondsRemaining = s.secondsRemaining ?? 1800;
  const convert = conversionProb({ down: 3, distance, yardline, scoreDiff: 0, secondsRemaining }).p;
  const after = Math.min(99, yardline + distance);
  const tdIfConvert = driveResultProbs({ yardline: after, scoreDiff: 0, secondsRemaining }).td;
  // Miss on 3rd: the drive lives only if they go for it on 4th and make it (conversionProb folds in the go rate).
  const fourth = conversionProb({ down: 4, distance, yardline, scoreDiff: 0, secondsRemaining }).p;
  const tdIfMiss = fourth * tdIfConvert;
  const td = convert * tdIfConvert + (1 - convert) * tdIfMiss;
  const who = s.team ? `the ${s.team}` : "they";
  return build(
    "nfl.third_down_ladder",
    [
      { text: `Do ${who} convert on 3rd & ${distance}?`, short: "Convert?", tag: "Convert", prior: convert },
      { text: `Touchdown on this drive?`, short: "TD this drive?", tag: "TD", prior: td },
    ],
    [{ i: 0, j: 1, jGivenI: tdIfConvert }],
    `Convert ${pct(convert)}; a first down at the ${after > 50 ? `opponent ${100 - after}` : `own ${after}`} scores a TD ${pct(tdIfConvert)} of the time, a miss only ${pct(tdIfMiss)} (they must go for it on 4th and make it).`,
  );
}

/**
 * NBA: both free throws. Makes are not independent: a shooter's true rate varies around the league's 78%,
 * so a make is evidence of a good shooter. With a Beta(78% mean, concentration kappa) prior over shooters,
 * P(2nd | 1st) = (alpha + 1) / (kappa + 1) > 78%.
 */
export function nbaFreeThrowLadder(opts: { player?: string; rate?: number; kappa?: number } = {}): Ladder {
  const p = opts.rate ?? NBA.ftPct;
  const kappa = opts.kappa ?? 12; // spread of shooter quality: sd of the rate about 11 points
  const alpha = p * kappa;
  const secondGivenFirst = (alpha + 1) / (kappa + 1);
  const name = opts.player ?? "the shooter";
  return build(
    "nba.ft_ladder",
    [
      { text: `Does ${name} make the first free throw?`, short: "1st FT?", tag: "1st FT", prior: p },
      { text: `Does ${name} make the second?`, short: "2nd FT?", tag: "2nd FT", prior: p },
    ],
    [{ i: 0, j: 1, jGivenI: secondGivenFirst }],
    `League rate ${pct(p)}; shooters differ (Beta prior, concentration ${kappa}), so a make lifts the second to ${pct(secondGivenFirst)}.`,
  );
}

/** Soccer: a shot on target from this corner, then a goal from it (a goal needs a shot on target). */
export function soccerCornerLadder(opts: { goalGivenSot?: number } = {}): Ladder {
  const sot = cornerShotOnTargetProb();
  const goalGivenSot = opts.goalGivenSot ?? 0.3; // on-target headers and volleys from set pieces
  const goal = sot * goalGivenSot;
  return build(
    "soccer.corner_ladder",
    [
      { text: "Shot on target from this corner?", short: "On target?", tag: "On target", prior: sot },
      { text: "Goal from this corner?", short: "Corner goal?", tag: "Goal", prior: goal },
    ],
    [{ i: 0, j: 1, joint: goal }],
    `${pct(sot)} of corners bring a shot on target and about ${pct(goalGivenSot)} of those go in, so ${pct(goal)} end in a goal.`,
  );
}

/**
 * NBA timeout: the team with the ball scores next, then wins the quarter. A next score moves the quarter margin by
 * about 2.25 points their way (a two, sometimes a three or free throws), so the second leg is priced conditional on
 * the first with the quarter model (nbaQuarterProbs) at the current quarter lead and clock.
 */
export function nbaTimeoutLadder(st: GameState | null | undefined): Ladder {
  const side = st?.possession ?? "home";
  const team = st?.possession ? (st[side].name.split(/\s+/).slice(-1)[0] ?? st[side].name) : "the team with the ball";
  const period = Math.max(1, Math.min(4, st?.clock.period || 1));
  const prev = st?.periodScores.find((x) => x.period === period - 1);
  const leadHome = st ? st.score.home - st.score.away - (prev ? prev.home - prev.away : 0) : 0;
  const secsLeft = st?.secondsRemaining !== undefined ? Math.max(30, st.secondsRemaining - (4 - period) * 720) : 360;
  const strength = defaultNbaStrength();
  const winQ = (lead: number) => {
    const q = nbaQuarterProbs(strength, lead, secsLeft);
    return side === "home" ? q.home : q.away;
  };
  const toward = side === "home" ? 2.25 : -2.25;
  const p0 = nextScoreProb();
  const winIfScore = winQ(leadHome + toward);
  const winIfNot = winQ(leadHome - toward);
  const p1 = p0 * winIfScore + (1 - p0) * winIfNot;
  const ord = ["", "1st", "2nd", "3rd", "4th"][period];
  const Team = team.charAt(0).toUpperCase() + team.slice(1);
  return build(
    "nba.timeout_ladder",
    [
      { text: st?.possession ? `Out of the timeout: will the ${team} score next?` : "Does the team with the ball score next?", short: "Score next?", tag: "Score next", prior: p0 },
      { text: `${Team} win the ${ord} quarter?`, short: "Win the quarter?", tag: "Win the quarter", prior: p1 },
    ],
    [{ i: 0, j: 1, jGivenI: winIfScore }],
    `The ball team scores next ${pct(p0)} of the time; with ${Math.round(secsLeft / 60)} minutes left in the quarter that lifts their chance of winning it from ${pct(winIfNot)} to ${pct(winIfScore)}.`,
  );
}

/**
 * A two-leg ladder from a live derivation (lib/micro/derive.ts): the legs' prices and P(both), clamped into the
 * Frechet bounds and floored like the sport ladders, so the party trades exactly what the live board shows.
 */
export function ladderFromLive(legs: Leg[], joint: number | null, rationale: string): Ladder {
  if (legs.length < 2 || legs.length > 4) throw new Error("A ladder has 2 to 4 legs");
  const clamped = legs.map((g) => ({ ...g, prior: Math.min(0.97, Math.max(0.03, g.prior)) }));
  // Two legs from one game come with their joint; a slip of moments from different games is independent.
  const links = legs.length === 2 && joint !== null ? [{ i: 0, j: 1, joint }] : [];
  return build(legs.length === 2 && joint !== null ? "live.ladder" : "live.parlay", clamped, links, rationale);
}

/** A combo market for a ladder: depth `b`, or the b whose worst-case house subsidy is `subsidy` dollars. */
export function ladderMarket(l: Ladder, opts: { b?: number; subsidy?: number } = {}): ComboMarket {
  const b = opts.b ?? (opts.subsidy !== undefined ? opts.subsidy / Math.log(1 / Math.min(...l.joint)) : 10);
  return createCombo(l.joint, b);
}
