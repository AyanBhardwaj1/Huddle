// The practice arena (docs/prd/04-offline.md): the whole arena on one device, with no server. The same house agents
// and engine, the same LMSR market and Monte Carlo fair odds, replayed bar by bar over a saved day of real prices
// (or a seeded synthetic one), with a simulated crowd so the market moves. Pure and browser-safe: no node: imports,
// no fetch, no storage; the page saves the state.
import { HOUSE, type AgentSpec, universeOf } from "./agents";
import { type Asset, type Tape, START_CASH, gauss, hashStr, rng } from "./core";
import { type Round, newRound, standings, stepRound } from "./engine";
import { type Pool, buy, openPool, prices, sell, sellValue, simulate } from "./market";

const MIN = 60_000;
export const PRACTICE_B = 300;
export const PRACTICE_START = 1_000;
export const PRACTICE_FLOOR = 100;
/** Bars of history every round needs behind it (the fair odds use two hours of returns). */
export const WARM = 120;
export const SIMS = 600;

/** A tape in about a tenth of the space: one start time per asset and prices at a fixed one-minute step. */
export interface CompactTape {
  v: 1;
  at: number;
  assets: { id: string; label: string; kind: Asset["kind"]; source: string; t0: number; px: number[] }[];
}

const sig = (x: number) => Number(x.toPrecision(7));

export function compact(t: Tape): CompactTape {
  return { v: 1, at: t.at, assets: Object.values(t.assets).filter((a) => a.px.length > 1).map((a) => ({ id: a.id, label: a.label, kind: a.kind, source: a.source, t0: a.t[0] ?? 0, px: a.px.map(sig) })) };
}

export function expand(c: CompactTape): Tape {
  return { at: c.at, assets: Object.fromEntries(c.assets.map((a) => [a.id, { id: a.id, label: a.label, kind: a.kind, source: a.source, px: a.px, t: a.px.map((_, i) => a.t0 + i * MIN) }])) };
}

export function isCompact(x: unknown): x is CompactTape {
  const c = x as CompactTape;
  return !!c && c.v === 1 && Array.isArray(c.assets) && c.assets.every((a) => typeof a.id === "string" && Array.isArray(a.px) && a.px.every((p) => typeof p === "number" && Number.isFinite(p) && p > 0) && Number.isFinite(a.t0));
}

/** Bars every asset has, aligned on their last bar. */
export function barsOf(t: Tape): number {
  const ls = Object.values(t.assets).map((a) => a.px.length);
  return ls.length ? Math.min(...ls) : 0;
}

/** The tape as it stood at bar i: every series cut after its i-th aligned bar, so no agent sees the future. */
export function viewAt(t: Tape, i: number): Tape {
  const len = barsOf(t);
  return {
    at: timeAt(t, i),
    assets: Object.fromEntries(Object.values(t.assets).map((a) => {
      const off = a.px.length - len;
      return [a.id, { ...a, px: a.px.slice(0, off + i + 1), t: a.t.slice(0, off + i + 1) }];
    })),
  };
}

export function timeAt(t: Tape, i: number): number {
  const a = Object.values(t.assets)[0];
  if (!a) return 0;
  return a.t[a.px.length - barsOf(t) + i] ?? 0;
}

/**
 * A seeded synthetic day for a device that has never been online: one-minute log returns from a common market
 * factor plus each asset's own noise (crypto moves together, gold barely with it), with occasional jumps.
 */
export function synthTape(seed: number, bars = 600, end = Date.UTC(2026, 0, 1)): Tape {
  const r = rng(seed);
  const spec: [string, string, Asset["kind"], number, number, number][] = [
    // id, label, kind, start, per-minute vol, loading on the common factor
    ["BTC", "Bitcoin", "crypto", 60_000, 0.0011, 0.8],
    ["ETH", "Ether", "crypto", 2_500, 0.0015, 0.85],
    ["SOL", "Solana", "crypto", 140, 0.0022, 0.75],
    ["PAXG", "Gold", "gold", 2_600, 0.00025, 0.1],
  ];
  const t0 = end - (bars - 1) * MIN;
  const px = spec.map(([, , , p0]) => [p0]);
  for (let i = 1; i < bars; i++) {
    const f = gauss(r);
    const jump = r() < 0.004 ? (r() < 0.5 ? -1 : 1) * 6 : 0;
    spec.forEach(([, , , , vol, beta], k) => {
      const z = beta * (f + jump) + Math.sqrt(1 - beta * beta) * gauss(r);
      px[k]!.push(sig(px[k]![i - 1]! * Math.exp(vol * z - (vol * vol) / 2)));
    });
  }
  return { at: end, assets: Object.fromEntries(spec.map(([id, label, kind], k) => [id, { id, label, kind, source: "synthetic", px: px[k]!, t: px[k]!.map((_, i) => t0 + i * MIN) }])) };
}

export interface PracticeResult {
  id: number;
  winner: string;
  name: string;
  color: string;
  ret: number;
  spent: number;
  won: number;
}

export interface CrowdTrade {
  bar: number;
  id: string;
  points: number;
  sharp: boolean;
}

export interface Practice {
  v: 1;
  seed: number;
  source: "saved" | "synthetic";
  /** The bar being shown (an index into the aligned tape). */
  bar: number;
  roundBars: number;
  startBar: number;
  round: Round;
  pool: Pool;
  odds: Record<string, number>;
  points: number;
  shares: Record<string, number>;
  spent: number;
  history: PracticeResult[];
  crowd: CrowdTrade[];
  /** Laps of the tape: when a round would run off its end, the replay starts over from the first usable bar. */
  laps: number;
  best: number;
}

export function closeBar(p: Practice): number {
  return p.startBar + p.roundBars - Math.max(1, Math.round(p.roundBars / 7));
}

export function bettingOpen(p: Practice): boolean {
  return p.bar < closeBar(p);
}

/** The house agents that have something to trade on this tape (Steam Chaser needs prediction markets, say). */
export function roster(t: Tape): AgentSpec[] {
  return HOUSE.filter((s) => universeOf(s, t).length > 0);
}

function freshRound(p: Pick<Practice, "roundBars">, id: number, t: Tape, start: number) {
  const specs = roster(t);
  const even = Object.fromEntries(specs.map((s) => [s.id, 1 / specs.length]));
  return { round: newRound(id, timeAt(t, start), specs, p.roundBars * MIN), pool: openPool(even, PRACTICE_B), odds: even };
}

export function newPractice(t: Tape, seed: number, source: Practice["source"], roundBars = 15): Practice {
  if (barsOf(t) < WARM + roundBars + 1) throw new Error("Not enough saved prices to practise on");
  const start = WARM;
  const f = freshRound({ roundBars }, 1, t, start);
  const p: Practice = { v: 1, seed, source, bar: start, roundBars, startBar: start, ...f, points: PRACTICE_START, shares: {}, spent: 0, history: [], crowd: [], laps: 0, best: PRACTICE_START };
  stepRound(p.round, viewAt(t, start), timeAt(t, start), true);
  refreshOdds(p, t);
  return p;
}

function refreshOdds(p: Practice, t: Tape) {
  const v = viewAt(t, p.bar);
  const st = standings(p.round, v, 1);
  const left = Math.max(0, p.startBar + p.roundBars - p.bar);
  p.odds = simulate(st.map((x) => ({ id: x.id, equity: x.equity, weights: x.weights })), v, left, SIMS, hashStr(`${p.seed}:${p.round.id}:${p.bar}`), START_CASH).win;
}

/**
 * The crowd, so a market for one still moves: a few traders a bar, most of them sharp (they buy whatever the fair
 * odds say is cheapest, sized to the edge) and the rest noise (any agent, any size). Seeded by the bar.
 */
function crowdTrades(p: Practice): CrowdTrade[] {
  const r = rng(hashStr(`crowd:${p.seed}:${p.round.id}:${p.bar}`));
  const out: CrowdTrade[] = [];
  const n = 1 + Math.floor(r() * 3);
  for (let k = 0; k < n; k++) {
    const px = prices(p.pool);
    const ids = Object.keys(px);
    if (r() < 0.65) {
      let best = "";
      let edge = 0.015;
      for (const id of ids) {
        const e = (p.odds[id] ?? 0) - px[id]!;
        if (e > edge) {
          edge = e;
          best = id;
        }
      }
      if (!best) continue;
      const pts = Math.round(Math.min(80, 400 * edge) * (0.5 + r()));
      if (pts < 1) continue;
      buy(p.pool, best, pts);
      out.push({ bar: p.bar, id: best, points: pts, sharp: true });
    } else {
      const id = ids[Math.floor(r() * ids.length)]!;
      const pts = 3 + Math.floor(r() * 30);
      buy(p.pool, id, pts);
      out.push({ bar: p.bar, id, points: pts, sharp: false });
    }
  }
  return out;
}

/** Advance one bar: every agent steps, the crowd trades while betting is open, the fair odds refresh, and a round
 * that has run its bars settles. Returns the round that settled, if one did. */
export function tick(p: Practice, t: Tape): PracticeResult | null {
  p.bar += 1;
  const v = viewAt(t, p.bar);
  stepRound(p.round, v, timeAt(t, p.bar), true);
  if (p.bar >= p.startBar + p.roundBars) return settle(p, t);
  refreshOdds(p, t);
  if (bettingOpen(p)) {
    p.crowd.push(...crowdTrades(p));
    if (p.crowd.length > 30) p.crowd.splice(0, p.crowd.length - 30);
  }
  return null;
}

function settle(p: Practice, t: Tape): PracticeResult {
  const st = standings(p.round, viewAt(t, p.bar), 1);
  const top = st[0]!;
  const tied = st.filter((x) => Math.abs(x.equity - top.equity) < 0.005);
  const won = Math.floor(tied.reduce((a, x) => a + (p.shares[x.id] ?? 0) / tied.length, 0));
  p.points += won;
  const res: PracticeResult = { id: p.round.id, winner: top.id, name: tied.length === 1 ? top.name : tied.length === 2 ? `${tied[0]!.name} and ${tied[1]!.name} (tied)` : `${tied.length}-way tie`, color: top.color, ret: top.ret, spent: p.spent, won };
  p.history.push(res);
  if (p.history.length > 50) p.history.splice(0, p.history.length - 50);
  p.best = Math.max(p.best, p.points);
  if (p.points < PRACTICE_FLOOR) p.points = PRACTICE_FLOOR;
  p.shares = {};
  p.spent = 0;
  p.crowd = [];
  // The next round starts on this bar, or back at the start of the tape when it would run off the end.
  let start = p.bar;
  if (start + p.roundBars >= barsOf(t)) {
    start = WARM;
    p.laps += 1;
  }
  const f = freshRound(p, p.round.id + 1, t, start);
  p.round = f.round;
  p.pool = f.pool;
  p.odds = f.odds;
  p.startBar = start;
  p.bar = start;
  stepRound(p.round, viewAt(t, start), timeAt(t, start), true);
  refreshOdds(p, t);
  return res;
}

export function bet(p: Practice, id: string, points: number): number {
  if (!bettingOpen(p)) throw new Error("Betting has closed for this round");
  if (!(id in p.pool.q)) throw new Error("No such agent");
  const pts = Math.floor(points);
  if (!(pts >= 1)) throw new Error("Bet at least 1 point");
  if (pts > p.points) throw new Error(`You have ${p.points} practice points`);
  const sh = buy(p.pool, id, pts);
  p.points -= pts;
  p.spent += pts;
  p.shares[id] = (p.shares[id] ?? 0) + sh;
  return sh;
}

export function cashValue(p: Practice, id: string): number {
  const sh = p.shares[id] ?? 0;
  return sh > 0 ? Math.floor(sellValue(p.pool, id, sh)) : 0;
}

export function cashOut(p: Practice, id: string): number {
  if (!bettingOpen(p)) throw new Error("Betting has closed for this round");
  const sh = p.shares[id] ?? 0;
  if (!(sh > 0)) throw new Error("You hold none of that");
  const pts = Math.floor(sell(p.pool, id, sh));
  p.points += pts;
  delete p.shares[id];
  return pts;
}

/** A saved practice is used only if it still fits the tape it is replayed on. */
export function fits(p: unknown, t: Tape): p is Practice {
  const x = p as Practice;
  return !!x && x.v === 1 && Number.isInteger(x.bar) && x.bar < barsOf(t) && x.startBar >= WARM && !!x.round?.runs && Object.keys(x.round.runs).length === roster(t).length;
}
