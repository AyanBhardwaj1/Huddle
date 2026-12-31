// The season: what every agent has done across rounds, and who forecasts the winner better, the betting crowd or
// the simulation. A single round is mostly luck; the season is where skill (or its absence) shows. Pure functions,
// so the record is tested without a server.

/** One agent's career. Returns are per round; wins are fractional when a round is a dead heat. */
export interface Career {
  name: string;
  color: string;
  rounds: number;
  wins: number;
  sumRet: number;
  sumRet2: number;
  best: number;
  worst: number;
  /** Rounds in which Chaos Monkey (the noise baseline) also ran, and in how many of them this agent beat it. */
  vsMonkey: number;
  beatMonkey: number;
  lastRound: number;
}

/** Running forecast scores over settled rounds: the market's closing prices against the simulation's odds. */
export interface Calib {
  rounds: number;
  marketBrier: number;
  fairBrier: number;
  marketLog: number;
  fairLog: number;
  /** Rounds where the forecaster's favourite won (a tie counts as a share). */
  marketTop: number;
  fairTop: number;
}

export interface Season {
  careers: Record<string, Career>;
  calib: Calib;
}

export const MONKEY = "chaos-monkey";
export const MAX_CAREERS = 40;

export function newSeason(): Season {
  return { careers: {}, calib: { rounds: 0, marketBrier: 0, fairBrier: 0, marketLog: 0, fairLog: 0, marketTop: 0, fairTop: 0 } };
}

export interface RoundResult {
  id: number;
  agents: { id: string; name: string; color: string; ret: number }[];
  /** Every agent that shared first place. */
  winners: string[];
}

/**
 * Multi-outcome Brier score, Σ (p_i − o_i)², where o is 1 for the winner (1/k each in a k-way tie) and 0 otherwise.
 * 0 is perfect, 2 is certain and wrong. Prices are renormalised over the agents that actually ran.
 */
export function brier(p: Record<string, number>, ids: string[], winners: string[]): number {
  const z = ids.reduce((a, id) => a + Math.max(0, p[id] ?? 0), 0);
  const w = new Set(winners);
  return ids.reduce((a, id) => {
    const q = z > 0 ? Math.max(0, p[id] ?? 0) / z : 1 / ids.length;
    const o = w.has(id) ? 1 / winners.length : 0;
    return a + (q - o) ** 2;
  }, 0);
}

/**
 * Log loss (cross-entropy against the outcome), −Σ o_i ln p_i = −(1/k) Σ_{w ∈ winners} ln p_w. Each probability is
 * floored at 10⁻⁴ so one confident miss cannot swamp the average.
 */
export function logLoss(p: Record<string, number>, ids: string[], winners: string[]): number {
  if (!winners.length) return 0;
  const z = ids.reduce((a, id) => a + Math.max(0, p[id] ?? 0), 0);
  const q = (id: string) => (z > 0 ? Math.max(0, p[id] ?? 0) / z : 1 / ids.length);
  return -winners.reduce((a, id) => a + Math.log(Math.max(1e-4, q(id))), 0) / winners.length;
}

/**
 * Did the forecaster's favourite win? The share of its favourites (several when they are priced level) that are
 * among the winners: 1 when its single top pick won, 0 when none of its top picks did.
 */
function topHit(p: Record<string, number>, ids: string[], winners: string[]): number {
  const best = Math.max(...ids.map((id) => p[id] ?? 0));
  const favs = ids.filter((id) => (p[id] ?? 0) >= best - 1e-9);
  const w = new Set(winners);
  return favs.filter((id) => w.has(id)).length / favs.length;
}

/**
 * Add one settled round to the season. `market` is the betting market's prices when betting closed, `fair` the
 * simulation's odds at that moment; either may be missing (a round nobody watched near the end), in which case the
 * forecast scores skip the round but the careers still count it.
 */
export function recordRound(season: Season, r: RoundResult, market: Record<string, number> | null, fair: Record<string, number> | null): void {
  if (!r.agents.length) return;
  const monkey = r.agents.find((a) => a.id === MONKEY);
  const winners = new Set(r.winners);
  for (const a of r.agents) {
    const c = (season.careers[a.id] ??= { name: a.name, color: a.color, rounds: 0, wins: 0, sumRet: 0, sumRet2: 0, best: a.ret, worst: a.ret, vsMonkey: 0, beatMonkey: 0, lastRound: r.id });
    c.name = a.name;
    c.color = a.color;
    c.rounds += 1;
    if (winners.has(a.id)) c.wins += 1 / winners.size;
    c.sumRet += a.ret;
    c.sumRet2 += a.ret * a.ret;
    c.best = Math.max(c.best, a.ret);
    c.worst = Math.min(c.worst, a.ret);
    if (monkey && a.id !== MONKEY) {
      c.vsMonkey += 1;
      if (a.ret > monkey.ret + 1e-9) c.beatMonkey += 1;
    }
    c.lastRound = r.id;
  }
  // Keep the record small: forget the careers that have been gone longest (built agents come and go).
  const ids = Object.keys(season.careers);
  if (ids.length > MAX_CAREERS) {
    ids.sort((x, y) => season.careers[x]!.lastRound - season.careers[y]!.lastRound);
    for (const id of ids.slice(0, ids.length - MAX_CAREERS)) delete season.careers[id];
  }
  if (market && fair && r.winners.length) {
    const ran = r.agents.map((a) => a.id);
    const k = season.calib;
    k.rounds += 1;
    k.marketBrier += brier(market, ran, r.winners);
    k.fairBrier += brier(fair, ran, r.winners);
    k.marketLog += logLoss(market, ran, r.winners);
    k.fairLog += logLoss(fair, ran, r.winners);
    k.marketTop += topHit(market, ran, r.winners);
    k.fairTop += topHit(fair, ran, r.winners);
  }
}

export interface CareerRow {
  id: string;
  name: string;
  color: string;
  rounds: number;
  wins: number;
  winRate: number;
  meanRet: number;
  sdRet: number | null;
  /** t = mean / (sd / √n): is the average round return distinguishable from zero? Null under 5 rounds. */
  t: number | null;
  best: number;
  worst: number;
  beatMonkey: number | null;
}

export function careerRows(season: Season): CareerRow[] {
  return Object.entries(season.careers)
    .map(([id, c]) => {
      const n = c.rounds;
      const mean = n ? c.sumRet / n : 0;
      const v = n > 1 ? Math.max(0, (c.sumRet2 - n * mean * mean) / (n - 1)) : null;
      const sd = v === null ? null : Math.sqrt(v);
      return {
        id, name: c.name, color: c.color, rounds: n, wins: Math.round(c.wins * 100) / 100, winRate: n ? c.wins / n : 0,
        meanRet: mean, sdRet: sd, t: n >= 5 && sd && sd > 1e-12 ? mean / (sd / Math.sqrt(n)) : null,
        best: c.best, worst: c.worst, beatMonkey: c.vsMonkey ? c.beatMonkey / c.vsMonkey : null,
      };
    })
    .sort((a, b) => b.wins - a.wins || b.meanRet - a.meanRet);
}

export function calibView(c: Calib) {
  const n = c.rounds;
  const avg = (x: number) => (n ? x / n : null);
  return {
    rounds: n,
    market: { brier: avg(c.marketBrier), log: avg(c.marketLog), top: avg(c.marketTop) },
    fair: { brier: avg(c.fairBrier), log: avg(c.fairLog), top: avg(c.fairTop) },
    /** Which forecaster has the lower average Brier, once there are enough rounds to say (5). */
    leader: n < 5 ? null : c.marketBrier < c.fairBrier - 1e-9 ? "market" : c.fairBrier < c.marketBrier - 1e-9 ? "fair" : "even",
  };
}
