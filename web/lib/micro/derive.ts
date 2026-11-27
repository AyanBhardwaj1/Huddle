// Micromarkets from a live market price: what Gemini's moneyline implies about the moments inside the game.
//
// A moneyline is one number, but under a scoring model it pins down a whole distribution, and every micromarket
// is an event in that distribution:
//
//   soccer      win/draw/loss -> two Poisson goal rates (solvePoissonRates) -> goal in the first 10', both teams
//               score, over 2.5, who scores first (competing hazards)
//   basketball  win prob -> expected margin mu = sd * Phi^-1(p) -> the margin is a Brownian motion with drift, so
//   football    halftime lead, a one-score finish, overtime are normal probabilities at the right time scale
//   hockey      win prob (overtime included) -> split a league goal total into two rates -> first-goal race,
//               regulation tie (overtime), a goal in the first five minutes
//
// Each game also gets a two-leg ladder (leads at half -> wins), priced jointly from the same model: for the
// random walk, P(lead at half and win) integrates the second-half walk over the halftime margin.
// The input prices are de-vigged first: a two-way book's quotes rarely add up to exactly 100%.
//
// Pure module.
import { normalCdf, normalInv, poissonAtLeast, poissonMatch, solvePoissonRates } from "../replay/math";

export type Sport = "soccer" | "basketball" | "football" | "hockey" | "other";

export function sportOfLeague(league: string): Sport {
  const l = league.toUpperCase();
  if (["EPL", "MLS", "UCL", "SOCCER", "WC"].includes(l)) return "soccer";
  if (["NBA", "NCAAM", "NCAAW", "WNBA"].includes(l)) return "basketball";
  if (["NFL", "NCAAF"].includes(l)) return "football";
  if (["NHL"].includes(l)) return "hockey";
  return "other";
}

export interface Quote {
  home: number | null;
  away: number | null;
  draw?: number | null;
}

/**
 * Remove the book's margin. Two-way: proportional; missing side = the complement. Three-way: proportional.
 * Returns null when nothing usable is quoted.
 */
/** Around this overround, proportional de-vig hands over to the power method (see devig). */
export const WIDE_BOOK = 0.08;

/** How much of the power method to use: 0 up to a 4% overround, 1 from 12%, linear between (no jump at 8%). */
function wideWeight(over: number): number {
  return Math.min(1, Math.max(0, (over - (WIDE_BOOK - 0.04)) / 0.08));
}
const mix = (a: number, b: number, w: number) => a * (1 - w) + b * w;

/**
 * Power de-vig: the k with sum p_i^k = 1 (bisection; k > 1 for an overround), applied to every price. It takes more
 * off the long shots than the favourite, which is where a wide book's excess sits (stale quotes on outcomes the game
 * has all but ruled out).
 */
function powerDevig(ps: number[]): number[] {
  let lo = 1;
  let hi = 1;
  const sum = (k: number) => ps.reduce((a, p) => a + Math.pow(Math.max(1e-9, p), k), 0);
  while (sum(hi) > 1 && hi < 64) hi *= 2;
  for (let i = 0; i < 60; i++) {
    const mid = (lo + hi) / 2;
    if (sum(mid) > 1) lo = mid;
    else hi = mid;
  }
  const out = ps.map((p) => Math.pow(Math.max(1e-9, p), hi));
  const t = out.reduce((a, b) => a + b, 0);
  return out.map((x) => x / t);
}

export function devig(q: Quote): { home: number; away: number; draw: number; overround: number } | null {
  const h = q.home ?? null;
  const a = q.away ?? null;
  const d = q.draw ?? null;
  if (d !== null && h !== null && a !== null) {
    const s = h + a + d;
    if (!(s > 0)) return null;
    // A wide book (late in a game: stale quotes on the long shots) is de-vigged by the power method; a normal book
    // proportionally, where the two barely differ.
    const w = wideWeight(s - 1);
    if (w > 0) {
      const [ph, pa, pd] = powerDevig([h, a, d]);
      return { home: mix(h / s, ph!, w), away: mix(a / s, pa!, w), draw: mix(d / s, pd!, w), overround: s - 1 };
    }
    return { home: h / s, away: a / s, draw: d / s, overround: s - 1 };
  }
  if (h !== null && a !== null) {
    const s = h + a;
    if (!(s > 0)) return null;
    const w = wideWeight(s - 1);
    if (w > 0) {
      const [ph, pa] = powerDevig([h, a]);
      return { home: mix(h / s, ph!, w), away: mix(a / s, pa!, w), draw: 0, overround: s - 1 };
    }
    return { home: h / s, away: a / s, draw: 0, overround: s - 1 };
  }
  if (h !== null) return { home: h, away: 1 - h, draw: 0, overround: 0 };
  if (a !== null) return { home: 1 - a, away: a, draw: 0, overround: 0 };
  return null;
}

export interface Micro {
  id: string;
  label: string;
  p: number;
  /** One line on where the number comes from. */
  how: string;
  /** How it settles from the scoreboard (in-play moments), so a live question settles itself. */
  rule?: LegRule;
}

/**
 * How a live leg settles from the scoreboard (settleLiveLeg). `base` is the score when the ladder was priced.
 * segment: the team outscores the other from base to the end of `period`; win: the team wins (a tie is No);
 * next: the team scores the next goal (none before the end is No).
 */
export type LegRule =
  | { kind: "segment"; team: "home" | "away"; period: number; base: { home: number; away: number }; pre?: boolean }
  | { kind: "win"; team: "home" | "away" }
  | { kind: "next"; team: "home" | "away"; base: { home: number; away: number }; regulation?: number; pre?: boolean }
  /** Final margin within `max` either way. */
  | { kind: "margin"; max: number }
  /** Goes past regulation (`regulation` periods). */
  | { kind: "ot"; regulation: number }
  /** Another goal after `base` total goals, before the end of regulation. */
  | { kind: "more"; base: number; regulation?: number }
  /** At least `n` total points or goals. */
  | { kind: "total"; n: number; regulation?: number }
  /** At least `n` points from `base` total to the end of `period`. */
  | { kind: "segTotal"; period: number; base: number; n: number };

/** What the board knows about a game in progress (ESPN via lib/liveBoard.ts). */
export interface LiveScore {
  home: number; away: number; period?: number; display: string; state: string;
  /** Points per period, when ESPN gives them: a period read late (or into overtime) still settles exactly. */
  lines?: { home: number[]; away: number[] };
}

const through = (xs: number[] | undefined, n: number) => (xs ?? []).slice(0, n).reduce((a, b) => a + b, 0);

/** Yes, No, or null while it is still open (or cannot be told apart: both teams scored between two reads). */
export function settleLiveLeg(rule: LegRule, s: LiveScore): "yes" | "no" | null {
  const final = s.state === "post";
  const total = s.home + s.away;
  if (rule.kind === "margin") return final ? (Math.abs(s.home - s.away) <= rule.max ? "yes" : "no") : null;
  if (rule.kind === "ot") return (s.period ?? 0) > rule.regulation || (s.lines?.home.length ?? 0) > rule.regulation ? "yes" : final ? "no" : null;
  if (rule.kind === "more" || rule.kind === "total") {
    // Soccer: extra time is not priced (90 minutes and stoppage). Past regulation, count regulation goals only.
    const reg = rule.regulation;
    const past = !!reg && ((s.period ?? 0) > reg || (s.lines?.home.length ?? 0) > reg);
    if (past && !s.lines) return null;
    const t = past ? through(s.lines!.home, reg!) + through(s.lines!.away, reg!) : total;
    const hit = rule.kind === "more" ? t > rule.base : t >= rule.n;
    return hit ? "yes" : final || past ? "no" : null;
  }
  if (rule.kind === "segTotal") {
    const p = s.period ?? 0;
    const over = final || p > rule.period || (p === rule.period && /^(halftime|end of|end)\b/i.test(s.display.trim()));
    const exact = s.lines && s.lines.home.length >= rule.period && s.lines.away.length >= rule.period;
    const pts = (over && exact ? through(s.lines!.home, rule.period) + through(s.lines!.away, rule.period) : total) - rule.base;
    // Points only go up: reaching n inside the period is a Yes at once.
    if (pts >= rule.n && (over || p <= rule.period)) return "yes";
    return over ? "no" : null;
  }
  const other = rule.team === "home" ? "away" : "home";
  if (rule.kind === "win") return final ? (s[rule.team] > s[other] ? "yes" : "no") : null;
  if (rule.kind === "next") {
    // Hockey: the model prices regulation goals only ("no more goals" is No), so overtime and the shootout don't count.
    const reg = rule.regulation;
    const past = !!reg && ((s.period ?? 0) > reg || (final && (s.lines?.home.length ?? 0) > reg));
    if (past && !s.lines) return null; // cannot tell regulation goals from overtime ones: the host decides
    const at = (t: "home" | "away") => (past ? through(s.lines![t], reg!) : s[t]);
    const mine = at(rule.team) - rule.base[rule.team];
    const theirs = at(other) - rule.base[other];
    if (past && mine <= 0 && theirs <= 0) return "no";
    if (mine > 0 && theirs > 0) return null;
    if (mine > 0) return "yes";
    if (theirs > 0 || final) return "no";
    return null;
  }
  // segment: over once the next period starts, at a break ("Halftime", "End of 2nd"), or at the final.
  const p = s.period ?? 0;
  const over = final || p > rule.period || (p === rule.period && /^(halftime|end of|end)\b/i.test(s.display.trim()));
  if (!over) return null;
  // The score at the end of the period: from the linescores when there are enough of them (a late read can include
  // the next period's points, or overtime's), else the running score.
  const exact = s.lines && s.lines.home.length >= rule.period && s.lines.away.length >= rule.period;
  const at = (t: "home" | "away") => (exact ? through(s.lines![t], rule.period) : s[t]);
  return at(rule.team) - rule.base[rule.team] > at(other) - rule.base[other] ? "yes" : "no";
}

export interface DerivedLadder {
  /** Machine-readable settlement for live ladders (settleLiveLeg), one rule per leg. */
  rules?: [LegRule, LegRule];
  legs: [string, string];
  /** Short names for the legs ("Score first", "Win"). */
  tags: [string, string];
  p1: number;
  p2: number;
  /** P(both): from the model's joint, not the product. */
  joint: number;
  independent: number;
  /** P(leg 2 | leg 1). */
  given: number;
}

export interface Derived {
  sport: Sport;
  fair: { home: number; away: number; draw: number; overround: number };
  model: string;
  micros: Micro[];
  ladder: DerivedLadder | null;
}

/** League scales: final-margin sd (points) for the random walk, and goals per game for the Poisson sports. */
const SCALE: Record<string, { sd?: number; goals?: number }> = {
  NBA: { sd: 13.5 }, WNBA: { sd: 12 }, NCAAM: { sd: 11.5 }, NCAAW: { sd: 13 },
  NFL: { sd: 13.5 }, NCAAF: { sd: 17 },
  NHL: { goals: 6.1 },
};

/** Random-walk margin: final ~ N(mu, sd^2), the half ~ N(mu/2, sd^2/2), independent increments. */
function walk(mu: number, sd: number) {
  const half = { mu: mu / 2, sd: sd / Math.SQRT2 };
  const leadAtHalf = 1 - normalCdf((0 - half.mu) / half.sd);
  const win = 1 - normalCdf(-mu / sd);
  // P(X1 > 0 and X1 + X2 > 0): integrate the second half over the halftime margin (Simpson, 400 panels).
  const lo = Math.max(0, half.mu - 8 * half.sd);
  const hi = half.mu + 8 * half.sd;
  const n = 400;
  const h = (hi - lo) / n;
  const f = (x: number) => {
    const dens = Math.exp(-0.5 * ((x - half.mu) / half.sd) ** 2) / (half.sd * Math.sqrt(2 * Math.PI));
    return dens * (1 - normalCdf((-x - half.mu) / half.sd));
  };
  let s = f(lo) + f(hi);
  for (let i = 1; i < n; i++) s += f(lo + i * h) * (i % 2 ? 4 : 2);
  const both = (s * h) / 3;
  return { leadAtHalf, win, both };
}

const clamp01 = (x: number) => Math.min(0.995, Math.max(0.005, x));

export function deriveMicros(league: string, q: Quote, names: { home: string; away: string }): Derived | null {
  const fair = devig(q);
  if (!fair) return null;
  const sport = sportOfLeague(league);
  const L = league.toUpperCase();
  const micros: Micro[] = [];
  let ladder: DerivedLadder | null = null;
  let model = "";

  if (sport === "soccer") {
    const r = solvePoissonRates(fair.home, Math.max(0.05, fair.draw || 0.26), fair.away);
    const lh = r.home;
    const la = r.away;
    const tot = lh + la;
    model = `Poisson goals fitted to the win/draw/loss prices: ${names.home} ${lh.toFixed(2)}, ${names.away} ${la.toFixed(2)} expected goals.`;
    micros.push(
      { id: "goal10", label: "A goal in the first 10 minutes", p: clamp01(1 - Math.exp((-tot * 10) / 90)), how: `Poisson at ${tot.toFixed(2)} goals a match` },
      { id: "btts", label: "Both teams score", p: clamp01((1 - Math.exp(-lh)) * (1 - Math.exp(-la))), how: "Independent Poisson scorers" },
      { id: "over25", label: "3 or more goals", p: clamp01(poissonAtLeast(3, tot)), how: `P(N >= 3), N ~ Poisson(${tot.toFixed(2)})` },
      { id: "first", label: `${names.home} score first`, p: clamp01((lh / tot) * (1 - Math.exp(-tot))), how: "Competing hazards; no goal at all is a No" },
    );
    // Ladder: home scores first -> home wins. Joint by simulation-free enumeration of the two Poisson processes:
    // P(first = home and home wins) = sum over final scores (i, j) with i > j of P(i, j) * P(first is home | i, j),
    // and given the final counts the order of goals is a random interleaving, so P(first home | i, j) = i / (i + j).
    let both = 0;
    const pmf = (k: number, l: number) => Math.exp(-l + k * Math.log(l) - lgammaInt(k + 1));
    for (let i = 1; i <= 12; i++) for (let j = 0; j < i; j++) both += pmf(i, lh) * pmf(j, la) * (i / (i + j));
    const p1 = (lh / tot) * (1 - Math.exp(-tot));
    const win = poissonMatch(lh, la).home;
    ladder = {
      legs: [`${names.home} score first`, `${names.home} win`], tags: ["Score first", "Win"], p1, p2: win, joint: both, independent: p1 * win, given: both / p1,
      // pre: written before kickoff from 0-0, so never re-anchored to the score at the first read.
      rules: [{ kind: "next", team: "home", base: { home: 0, away: 0 }, regulation: 2, pre: true }, { kind: "win", team: "home" }],
    };
  } else if (sport === "basketball" || sport === "football") {
    const sd = SCALE[L]?.sd ?? (sport === "basketball" ? 12 : 14);
    const mu = sd * normalInv(Math.min(0.99, Math.max(0.01, fair.home)));
    const w = walk(mu, sd);
    const close = sport === "basketball" ? 5 : 8;
    model = `Margin as a random walk: ${names.home} by ${mu >= 0 ? "+" : ""}${mu.toFixed(1)} expected, sd ${sd} over the game.`;
    micros.push(
      { id: "half", label: `${names.home} lead at halftime`, p: clamp01(w.leadAtHalf), how: "Half the drift, sd / sqrt 2 by the half" },
      {
        id: "close", label: sport === "basketball" ? "Decided by 5 or fewer" : "A one-score game (8 or fewer)",
        p: clamp01(normalCdf((close + 0.5 - mu) / sd) - normalCdf((-close - 0.5 - mu) / sd)), how: "Normal final margin",
      },
      {
        id: "ot", label: "Goes to overtime", p: clamp01((sport === "basketball" ? 1 : 2.2) * Math.exp(-0.5 * (mu / sd) ** 2) / (sd * Math.sqrt(2 * Math.PI))),
        how: sport === "basketball" ? "Density of a tied margin, one point wide" : "Density at a tie, widened for field-goal ties",
      },
      { id: "q1", label: `${names.home} win the first quarter`, p: clamp01(1 - normalCdf((0.5 - mu / 4) / (sd / 2))), how: "A quarter of the drift, sd / 2" },
    );
    // "Lead at half" is outscoring them from 0-0 to the end of the first half (period 1 in two-half leagues).
    const half = Math.max(1, Math.round((SHAPE[L]?.periods ?? 4) / 2));
    ladder = {
      legs: [`${names.home} lead at half`, `${names.home} win`], tags: ["Lead at half", "Win"], p1: w.leadAtHalf, p2: w.win, joint: w.both, independent: w.leadAtHalf * w.win, given: w.both / w.leadAtHalf,
      rules: [{ kind: "segment", team: "home", period: half, base: { home: 0, away: 0 }, pre: true }, { kind: "win", team: "home" }],
    };
  } else if (sport === "hockey") {
    const goals = SCALE[L]?.goals ?? 6;
    // Split the total so that P(home wins) = regulation win + half the regulation ties (a coin-flip overtime).
    let lo = 0.05;
    let hi = 0.95;
    for (let i = 0; i < 50; i++) {
      const s = (lo + hi) / 2;
      const m = poissonMatch(goals * s, goals * (1 - s));
      if (m.home + m.draw / 2 < fair.home) lo = s;
      else hi = s;
    }
    const share = (lo + hi) / 2;
    const lh = goals * share;
    const la = goals - lh;
    const m = poissonMatch(lh, la);
    model = `Poisson goals: ${goals} a game split ${Math.round(share * 100)}/${Math.round((1 - share) * 100)} to match the moneyline.`;
    micros.push(
      { id: "goal5", label: "A goal in the first 5 minutes", p: clamp01(1 - Math.exp((-goals * 5) / 60)), how: `Poisson at ${goals} goals a game` },
      { id: "ot", label: "Tied after regulation", p: clamp01(m.draw), how: "Two independent Poisson scorers" },
      { id: "first", label: `${names.home} score first`, p: clamp01(share * (1 - Math.exp(-goals))), how: "Competing hazards" },
      { id: "both3", label: "Both teams score 3+", p: clamp01(poissonAtLeast(3, lh) * poissonAtLeast(3, la)), how: "Independent Poisson scorers" },
    );
  } else {
    return { sport, fair, model: "No scoring model for this league yet.", micros: [], ladder: null };
  }
  return { sport, fair, model, micros, ladder };
}

function lgammaInt(n: number): number {
  let s = 0;
  for (let i = 2; i < n; i++) s += Math.log(i);
  return s;
}

// ---------------------------------------------------------------- in play (score + clock from lib/espn.ts)

export interface InPlay {
  period: number;
  /** Seconds left in the current period. */
  clockSecs: number;
  /** Soccer: the match minute. */
  minute?: number | null;
  homeScore: number;
  awayScore: number;
}

/** Regulation shape per league: periods, seconds per period, and what a period is called. */
const SHAPE: Record<string, { periods: number; secs: number; name: string }> = {
  NBA: { periods: 4, secs: 720, name: "quarter" }, WNBA: { periods: 4, secs: 600, name: "quarter" },
  NCAAM: { periods: 2, secs: 1200, name: "half" }, NCAAW: { periods: 4, secs: 600, name: "quarter" },
  NFL: { periods: 4, secs: 900, name: "quarter" }, NCAAF: { periods: 4, secs: 900, name: "quarter" },
  NHL: { periods: 3, secs: 1200, name: "period" },
};

const ORD = ["", "1st", "2nd", "3rd", "4th"];

/**
 * P(a Brownian motion with drift nu and variance s2 per unit time, started at 0, reaches level a > 0 by time t).
 * First-passage formula (reflection with drift).
 */
export function hitProb(a: number, nu: number, s2: number, t: number): number {
  if (a <= 0) return 1;
  if (t <= 0 || s2 <= 0) return 0;
  const sd = Math.sqrt(s2 * t);
  const e = Math.exp(Math.min(700, (2 * nu * a) / s2));
  return Math.min(1, normalCdf((-a + nu * t) / sd) + e * normalCdf((-a - nu * t) / sd));
}

/** P(X1 > 0 and lead + X1 + X2 > 0) for independent normal steps X1 ~ N(m1, v1), X2 ~ N(m2, v2) (Simpson). */
function twoStep(lead: number, m1: number, v1: number, m2: number, v2: number): number {
  const s1 = Math.sqrt(v1);
  const s2 = Math.sqrt(v2);
  // Outscoring them in the segment is X1 >= 0.5 (whole points), the same continuity correction as the leg's own price.
  const lo = Math.max(0.5, m1 - 8 * s1);
  const hi = Math.max(lo + 1e-9, m1 + 8 * s1);
  const n = 400;
  const h = (hi - lo) / n;
  const f = (x: number) => (Math.exp(-0.5 * ((x - m1) / s1) ** 2) / (s1 * Math.sqrt(2 * Math.PI))) * (1 - normalCdf((-lead - x - m2) / s2));
  let s = f(lo) + f(hi);
  for (let i = 1; i < n; i++) s += f(lo + i * h) * (i % 2 ? 4 : 2);
  return (s * h) / 3;
}

/**
 * Micromarkets for a game in progress. The live win price is the anchor: with lead L and a fraction f of the game
 * left, the model's remaining drift mu_r solves  Phi((L + mu_r) / (sd sqrt f)) = p, so every in-play number agrees
 * with the market's own price of the game and only adds the shape of the rest of it.
 */
export function deriveInPlay(league: string, q: Quote, names: { home: string; away: string }, s: InPlay): Derived | null {
  const fair = devig(q);
  if (!fair) return null;
  const sport = sportOfLeague(league);
  const L = league.toUpperCase();
  const lead = s.homeScore - s.awayScore;
  const micros: Micro[] = [];
  let ladder: DerivedLadder | null = null;
  let model = "";

  if (sport === "basketball" || sport === "football") {
    const shape = SHAPE[L] ?? (sport === "basketball" ? SHAPE.NBA! : SHAPE.NFL!);
    const sd = SCALE[L]?.sd ?? (sport === "basketball" ? 12 : 14);
    const T = shape.periods * shape.secs;
    const inOT = s.period > shape.periods;
    const left = inOT ? Math.max(30, s.clockSecs) : Math.max(1, (shape.periods - s.period) * shape.secs + s.clockSecs);
    const f = Math.min(1, left / T);
    const v = sd * sd; // margin variance per unit of game
    const p = Math.min(0.995, Math.max(0.005, fair.home));
    const muR = sd * Math.sqrt(f) * normalInv(p) - lead;
    const nu = muR / f; // drift per unit of game
    // At a break (under 30 s left in a period that is not the last), price the next period instead of a few seconds.
    // Only a stopped clock at 0:00 (or ESPN's "Halftime"/"End of") is a break: 25 s left with play on is still the period.
    const between = !inOT && s.clockSecs < 1 && s.period < shape.periods;
    const q = between ? Math.min(f, shape.secs / T) : Math.min(f, Math.max(1 / T, s.clockSecs / T)); // the segment
    const pname = shape.name;
    const ord = (n: number) => ORD[n] ?? `${n}th`;
    const rest = inOT ? "overtime" : between ? `the ${ord(s.period + 1)} ${pname}` : `the rest of the ${ord(s.period)} ${pname}`;
    model = `In play: ${names.home} ${lead >= 0 ? "+" : ""}${lead} with ${Math.round(f * 100)}% of the game left; the live price implies ${muR >= 0 ? "+" : ""}${muR.toFixed(1)} more for ${names.home}.`;
    const segHome = 1 - normalCdf((0.5 - nu * q) / Math.sqrt(v * q));
    const segRule: LegRule = { kind: "segment", team: "home", period: between ? s.period + 1 : s.period, base: { home: s.homeScore, away: s.awayScore } };
    micros.push({ id: "seg", label: `${names.home} outscore ${names.away} ${rest}`, p: clamp01(segHome), how: "Drift and variance for the time left in the period", ...(inOT ? {} : { rule: segRule }) });
    const close = sport === "basketball" ? 5 : 8;
    const mFinal = lead + muR;
    const sdF = Math.sqrt(v * f);
    micros.push({ id: "close", label: sport === "basketball" ? "Decided by 5 or fewer" : "A one-score finish (8 or fewer)", p: clamp01(normalCdf((close + 0.5 - mFinal) / sdF) - normalCdf((-close - 0.5 - mFinal) / sdF)), how: "Normal final margin from here", rule: { kind: "margin", max: close } });
    if (lead !== 0) {
      const trailer = lead > 0 ? names.away : names.home;
      // The trailer needs the margin to move |L| + 0.5 their way; their drift is -nu if home leads.
      const pLead = hitProb(Math.abs(lead) + 0.5, lead > 0 ? -nu : nu, v, f);
      micros.push({ id: "comeback", label: `${trailer} take the lead at some point`, p: clamp01(pLead), how: "First passage of a drifting random walk" });
    }
    micros.push({ id: "ot", label: "Goes to overtime", p: clamp01((sport === "basketball" ? 1 : 2.2) * Math.exp(-0.5 * (mFinal / sdF) ** 2) / (sdF * Math.sqrt(2 * Math.PI))), how: "Density of a tie at the end of regulation", ...(inOT ? {} : { rule: { kind: "ot", regulation: shape.periods } as LegRule }) });
    if (!inOT && q < f) {
      // Never above either leg (numerical safety; the integral and the closed forms share their thresholds).
      const joint = Math.min(twoStep(lead, nu * q, v * q, nu * (f - q), v * (f - q)), segHome, p);
      ladder = {
        legs: [`${names.home} win ${rest}`, `${names.home} win`], tags: [inOT ? "Win OT" : `Win the ${pname}`, "Win"], p1: segHome, p2: p, joint, independent: segHome * p, given: joint / Math.max(1e-9, segHome),
        rules: [{ kind: "segment", team: "home", period: between ? s.period + 1 : s.period, base: { home: s.homeScore, away: s.awayScore } }, { kind: "win", team: "home" }],
      };
    }
    return { sport, fair, model, micros, ladder };
  }

  if (sport === "soccer" || sport === "hockey") {
    const full = sport === "soccer" ? 93 : 60;
    const elapsed = sport === "soccer"
      ? Math.min(full - 1, s.minute ?? 45)
      : Math.min(59, (Math.max(1, s.period) - 1) * 20 + (20 - s.clockSecs / 60));
    const remain = Math.max(1, full - elapsed);
    // Remaining-goal rates matching the live price given the score: home win + draw + away win (soccer), or
    // home win incl. a coin-flip overtime (hockey). Grid, then refine.
    const target = fair;
    const err = (lh: number, la: number) => {
      const m = poissonMatch(lh, la, lead);
      // Soccer: a weak prior on the total toward 2.7 goals a match for the time left. With a lead, the leader's own rate
      // barely moves win/draw/loss, so the prices alone leave it free (it drifted to a goal a minute at 90'+5').
      return sport === "soccer"
        ? (m.home - target.home) ** 2 + (m.draw - target.draw) ** 2 + (m.away - target.away) ** 2 + 0.02 * Math.max(0, 1 - remain / 30) * (lh + la - (2.7 * remain) / 93) ** 2
        : (m.home + m.draw / 2 - target.home) ** 2 + ((lh + la) / remain - (SCALE[L]?.goals ?? 6) / 60) ** 2 * 50;
    };
    let best = { lh: 0.5, la: 0.5, e: Infinity };
    let step = 0.1;
    let lo = { h: 0.01, a: 0.01 };
    let hi = { h: 4, a: 4 };
    for (let pass = 0; pass < 3; pass++) {
      for (let lh = lo.h; lh <= hi.h + 1e-9; lh += step) for (let la = lo.a; la <= hi.a + 1e-9; la += step) {
        const e = err(lh, la);
        if (e < best.e) best = { lh, la, e };
      }
      lo = { h: Math.max(0.005, best.lh - step), a: Math.max(0.005, best.la - step) };
      hi = { h: best.lh + step, a: best.la + step };
      step /= 5;
    }
    const { lh, la } = best;
    const tot = lh + la;
    model = `In play at ${s.homeScore}-${s.awayScore}, ${Math.round(remain)} minutes left: the live price implies ${lh.toFixed(2)} more goals for ${names.home}, ${la.toFixed(2)} for ${names.away}.`;
    const w = sport === "soccer" ? 10 : 5;
    micros.push(
      { id: "goalw", label: `A goal in the next ${w} minutes`, p: clamp01(1 - Math.exp((-tot * Math.min(w, remain)) / remain)), how: "Remaining rate spread evenly over the time left" },
      {
        id: "next", label: `${names.home} score next`, p: clamp01((lh / Math.max(1e-9, tot)) * (1 - Math.exp(-tot))), how: "Competing hazards; no more goals is a No",
        rule: { kind: "next", team: "home", base: { home: s.homeScore, away: s.awayScore }, regulation: sport === "hockey" ? 3 : 2 },
      },
      // Soccer only: in hockey an overtime goal (or the shootout's +1 on ESPN's final) would count.
      { id: "more", label: "Another goal before the end", p: clamp01(1 - Math.exp(-tot)), how: `Poisson at ${tot.toFixed(2)} more goals`, ...(sport === "soccer" ? { rule: { kind: "more", base: s.homeScore + s.awayScore, regulation: 2 } as LegRule } : {}) },
    );
    // Ladder: home scores next -> home wins, by enumeration of the remaining goals (random interleaving).
    let both = 0;
    const pmf = (k: number, l: number) => Math.exp(-l + k * Math.log(Math.max(1e-12, l)) - lgammaInt(k + 1));
    for (let i = 1; i <= 10; i++) for (let j = 0; j <= 10; j++) {
      const finalLead = lead + i - j;
      const win = finalLead > 0 ? 1 : finalLead === 0 && sport === "hockey" ? 0.5 : 0;
      if (win) both += pmf(i, lh) * pmf(j, la) * (i / (i + j)) * win;
    }
    const p1 = (lh / Math.max(1e-9, tot)) * (1 - Math.exp(-tot));
    const p2 = target.home;
    // The win leg is the market's own price; when the fit cannot match it (a price far from what the score says),
    // the model's joint is capped at both legs so the ladder stays a coherent pair of prices.
    both = Math.min(both, p1, p2);
    if (p1 > 0.001) {
      ladder = {
        legs: [`${names.home} score next`, `${names.home} win`], tags: ["Score next", "Win"], p1, p2, joint: both, independent: p1 * p2, given: both / p1,
        // Hockey: ESPN's final score counts the overtime or shootout winner, so "win" reads it straight.
        rules: [{ kind: "next", team: "home", base: { home: s.homeScore, away: s.awayScore }, regulation: sport === "hockey" ? 3 : 2 }, { kind: "win", team: "home" }],
      };
    }
    return { sport, fair, model, micros, ladder };
  }
  // Other sports in play get the pregame numbers; their rules assume 0-0 at the start, so they are dropped.
  const pre = deriveMicros(league, q, names);
  if (pre?.ladder?.rules) pre.ladder = { ...pre.ladder, rules: undefined };
  return pre;
}

/** "Cornhuskers at Hawkeyes: a one-score finish (8 or fewer)" (a party needs to know which game). */
export function questionFor(g: { home: { short: string }; away: { short: string } }, label: string): string {
  // Lower-case a leading common word ("A goal...", "Goes to overtime"), never a team name.
  const first = label.split(" ")[0] ?? "";
  const common = ["A", "An", "Another", "Both", "Goes", "Decided", "Tied", "The"].includes(first);
  return `${g.away.short} at ${g.home.short}: ${common ? first.toLowerCase() + label.slice(first.length) : label}`;
}

/** The body of POST /api/lobby/CODE/custom {ladder} for a live game's two-leg ladder. */
export function ladderBody(
  g: { id?: string; home: { short: string }; away: { short: string }; score?: { home: number; away: number; display: string } | null },
  l: DerivedLadder,
  model: string,
) {
  const pc = (p: number) => `${Math.round(p * 100)}%`;
  return {
    game: `${g.away.short} at ${g.home.short}`,
    // The board's game id and score line, so the room sees the score while the ladder runs.
    ...(g.id ? { event: g.id } : {}),
    ...(g.score ? { where: whereLine(g) } : {}),
    ...(l.rules ? { rules: l.rules } : {}),
    // A board kept from before tags existed (lib/liveBoard.ts keeps one for 15 min) has none: fall back to the text.
    legs: [
      { text: l.legs[0], tag: l.tags?.[0] ?? l.legs[0], prior: l.p1 },
      { text: l.legs[1], tag: l.tags?.[1] ?? l.legs[1], prior: l.p2 },
    ],
    joint: l.joint,
    rationale: `From the live odds: both legs ${pc(l.joint)}, against ${pc(l.independent)} if they were independent. ${model}`,
  };
}

/** "Broncos 0, Steelers 7 (5:55 - 1st)" in play, else "Broncos at Steelers": the context line of a live question. */
export function whereLine(g: { home: { short: string }; away: { short: string }; score?: { home: number; away: number; display: string } | null }): string {
  return g.score ? `${g.away.short} ${g.score.away}, ${g.home.short} ${g.score.home} (${g.score.display})` : `${g.away.short} at ${g.home.short}`;
}

// ---------------------------------------------------------------- totals: the market's distribution of points

/**
 * Fit a normal distribution to a total-points ladder. Each contract says P(total > line) = p, so with z = Phi^-1(1 - p)
 * the points lie on  line = mu + sigma * z  (a straight line in probit space). Least squares on the informative
 * contracts (3% < p < 97%); null with fewer than two of them or a non-positive slope.
 */
export function fitTotal(points: { line: number; p: number }[]): { mu: number; sigma: number; n: number } | null {
  const pts = points.filter((x) => x.p > 0.03 && x.p < 0.97).map((x) => ({ y: x.line, z: normalInv(1 - x.p) }));
  if (pts.length < 2) return null;
  const n = pts.length;
  const mz = pts.reduce((a, x) => a + x.z, 0) / n;
  const my = pts.reduce((a, x) => a + x.y, 0) / n;
  const sxx = pts.reduce((a, x) => a + (x.z - mz) ** 2, 0);
  if (sxx < 1e-9) return null;
  const sigma = pts.reduce((a, x) => a + (x.z - mz) * (x.y - my), 0) / sxx;
  if (!(sigma > 0.5)) return null;
  return { mu: my - sigma * mz, sigma, n };
}

/**
 * Points micromarkets from the live total. The market prices the final total T ~ N(mu, sigma^2); in play, with S
 * points scored and a fraction f of the game left, the rest R = T - S has mean mu - S and sd sigma (the live market
 * already conditions on the game so far). A period is the share q/f of what remains (sd scaled by sqrt(q/f)).
 */
export function totalsMicros(
  league: string,
  fit: { mu: number; sigma: number },
  inPlay: { period: number; clockSecs: number; homeScore: number; awayScore: number } | null,
): Micro[] {
  const L = league.toUpperCase();
  const shape = SHAPE[L];
  if (!shape) return [];
  const T = shape.periods * shape.secs;
  const pname = shape.name;
  const ord = (k: number) => ORD[k] ?? `${k}th`;
  const out: Micro[] = [];
  const median = Math.round(fit.mu) + 0.5;
  if (!inPlay) {
    const half = fit.mu / 2;
    const h = Math.round(half) + 0.5;
    out.push(
      { id: "tot", label: `${Math.ceil(median)}+ total points`, p: clamp01(1 - normalCdf((median - fit.mu) / fit.sigma)), how: `The market's total-points ladder: ${fit.mu.toFixed(1)} expected, sd ${fit.sigma.toFixed(1)}` },
      { id: "tot_h1", label: `${Math.ceil(h)}+ points in the first half`, p: clamp01(1 - normalCdf((h - half) / (fit.sigma / Math.SQRT2))), how: "Half the expected total, sd / sqrt 2" },
    );
    return out;
  }
  const S = inPlay.homeScore + inPlay.awayScore;
  const inOT = inPlay.period > shape.periods;
  const left = inOT ? Math.max(30, inPlay.clockSecs) : Math.max(1, (shape.periods - inPlay.period) * shape.secs + inPlay.clockSecs);
  const f = Math.min(1, left / T);
  const restMean = Math.max(0, fit.mu - S);
  const between = !inOT && inPlay.clockSecs < 1 && inPlay.period < shape.periods;
  const q = between ? Math.min(f, shape.secs / T) : Math.min(f, Math.max(1 / T, inPlay.clockSecs / T));
  const segMean = (restMean * q) / f;
  const segSd = Math.max(1, fit.sigma * Math.sqrt(q / f));
  const segLine = Math.max(1, Math.round(segMean));
  const segName = inOT ? "overtime" : between ? `the ${ord(inPlay.period + 1)} ${pname}` : `the rest of the ${ord(inPlay.period)} ${pname}`;
  const finalLine = Math.max(S, Math.round(fit.mu)) + 0.5;
  out.push(
    { id: "tot", label: `${Math.ceil(finalLine)}+ total points`, p: clamp01(1 - normalCdf((finalLine - fit.mu) / fit.sigma)), how: `The live total-points ladder: ${fit.mu.toFixed(1)} expected, ${S} so far`, rule: { kind: "total", n: Math.ceil(finalLine) } },
    {
      id: "tot_seg", label: `${segLine}+ points in ${segName}`, p: clamp01(1 - normalCdf((segLine - 0.5 - segMean) / segSd)), how: `Its share of the ${restMean.toFixed(1)} points still expected`,
      ...(inOT ? {} : { rule: { kind: "segTotal", period: between ? inPlay.period + 1 : inPlay.period, base: S, n: segLine } as LegRule }),
    },
  );
  return out;
}

/**
 * Soccer and hockey: the total-goals ladder ("More than 2.5 goals") fitted as a Poisson count. With `scored` goals so
 * far, the remaining goals R ~ Poisson(lambda) and P(total > x) = P(R >= floor(x) - scored + 1). Golden-section search
 * on lambda for the least-squares fit; null with fewer than two informative contracts.
 */
export function fitGoals(points: { line: number; p: number }[], scored = 0): { lambda: number; n: number } | null {
  const pts = points.filter((x) => x.p > 0.03 && x.p < 0.97);
  if (pts.length < 2) return null;
  const err = (lam: number) => pts.reduce((a, x) => a + (poissonAtLeast(Math.floor(x.line) - scored + 1, lam) - x.p) ** 2, 0);
  let lo = 0.01;
  let hi = 12;
  const g = (Math.sqrt(5) - 1) / 2;
  for (let i = 0; i < 80; i++) {
    const a = hi - g * (hi - lo);
    const b = lo + g * (hi - lo);
    if (err(a) < err(b)) hi = b;
    else lo = a;
  }
  return { lambda: (lo + hi) / 2, n: pts.length };
}

/** Goals moments from the fitted remaining-goals rate (the market's own total, not the moneyline's). */
export function goalsMicros(lambda: number, scored: number, sport?: string): Micro[] {
  // The line closest to a coin flip: k more goals with P(R >= k) nearest 50%.
  let k = 1;
  for (let j = 1; j <= 8; j++) if (Math.abs(poissonAtLeast(j, lambda) - 0.5) < Math.abs(poissonAtLeast(k, lambda) - 0.5)) k = j;
  return [
    { id: "more", label: "Another goal before the end", p: clamp01(1 - Math.exp(-lambda)), how: `The market's total-goals ladder: ${lambda.toFixed(2)} more goals expected`, ...(sport === "soccer" ? { rule: { kind: "more", base: scored, regulation: 2 } as LegRule } : {}) },
    { id: "tot_goals", label: `${scored + k}+ total goals`, p: clamp01(poissonAtLeast(k, lambda)), how: `P(at least ${k} more), Poisson(${lambda.toFixed(2)}) fitted to the market`, ...(sport === "soccer" ? { rule: { kind: "total", n: scored + k, regulation: 2 } as LegRule } : {}) },
  ];
}

/** "Q1", "P2", "H1", "OT", "SO": the period's short tag for the by-period line. */
export function periodTag(league: string, i: number, n: number, display = ""): string {
  const L = league.toUpperCase();
  const reg = L === "NHL" ? 3 : L === "MLB" ? 9 : /^(EPL|UCL|MLS|NCAAM)$/.test(L) ? 2 : 4;
  // A regular-season shootout is the last entry and ESPN says so ("Final/SO"); playoff overtimes are 2OT, 3OT...
  if (L === "MLB" && i >= reg) return `${i + 1}`; // extra innings are just innings
  if (i >= reg) return L === "NHL" && i === n - 1 && i >= reg + 1 && /\bSO\b|shootout/i.test(display) ? "SO" : i === reg ? "OT" : `${i - reg + 1}OT`;
  return `${L === "NHL" ? "P" : L === "MLB" ? "" : reg === 2 ? "H" : "Q"}${i + 1}`;
}
