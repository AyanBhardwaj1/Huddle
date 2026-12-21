// The arena engine: rounds of live trading, standings, and a backtest over the day's tape. Pure.
//
// A round: every agent starts with the same bankroll at the same moment and trades the live tape until the round
// ends; the best equity wins. Each step every agent decides on the same prices, and the engine fills its trades with
// the same fee and slippage, so the only difference between agents is how they think.
import { ARCHETYPES, paramsOf, universeOf, type AgentSpec } from "./agents";
import { type Book, START_CASH, type Stats, type Tape, type Trade, FEE, SLIP, clampTargets, diversity, equityOf, gauss, hashStr, mean, newBook, rebalance, rets, rng, statsOf, weightsOf } from "./core";

/** Round length: 15 minutes, or ARENA_ROUND_MIN (1 to 120) for a faster or slower arena. */
export const ROUND_MS = Math.min(120, Math.max(1, Number(process.env.ARENA_ROUND_MIN) || 15)) * 60_000;
/** The engine steps at most this often (the page polls faster; extra polls just read). */
export const STEP_MS = 10_000;
export const EQ_KEEP = 120;
export const TRADES_KEEP = 25;

export interface AgentRun {
  spec: AgentSpec;
  book: Book;
  memo: Record<string, number | string>;
  /** Equity after each step (and its time), capped. */
  eq: number[];
  eqT: number[];
  trades: Trade[];
  /** Fills over the whole round (trades keeps only the latest). */
  nTrades: number;
  /** The latest thing the agent said, and when. */
  why: string;
  whyAt: number;
}

export interface Round {
  id: number;
  start: number;
  end: number;
  step: number;
  lastStep: number;
  runs: Record<string, AgentRun>;
}

export function newRun(spec: AgentSpec, now: number): AgentRun {
  return { spec, book: newBook(), memo: {}, eq: [START_CASH], eqT: [now], trades: [], nTrades: 0, why: spec.persona, whyAt: now };
}

export function newRound(id: number, start: number, specs: AgentSpec[], len = ROUND_MS): Round {
  return { id, start, end: start + len, step: 0, lastStep: 0, runs: Object.fromEntries(specs.map((s) => [s.id, newRun(s, start)])) };
}

/** One agent, one step: decide on the tape, trade toward the targets, record equity. Never throws. */
export function stepRun(run: AgentRun, tape: Tape, now: number, step: number, seed: number): void {
  const info = ARCHETYPES[run.spec.archetype];
  let fills: Trade[] = [];
  try {
    const d = info.decide({ spec: run.spec, tape, book: run.book, memo: run.memo, now, step, rand: rng(seed ^ hashStr(run.spec.id) ^ step) });
    if (d.targets) {
      const t = clampTargets(d.targets, tape, 1);
      fills = rebalance(run.book, tape, t, d.why, now, { flatten: d.flatten });
    }
    if (d.why && (fills.length || d.targets)) {
      run.why = d.why;
      run.whyAt = now;
    }
  } catch (e) {
    run.why = `Glitched: ${e instanceof Error ? e.message.slice(0, 60) : "error"}. Holding.`;
    run.whyAt = now;
  }
  if (fills.length) {
    run.trades.push(...fills);
    run.nTrades += fills.length;
    if (run.trades.length > TRADES_KEEP) run.trades.splice(0, run.trades.length - TRADES_KEEP);
  }
  run.eq.push(Math.round(equityOf(run.book, tape) * 100) / 100);
  run.eqT.push(now);
  if (run.eq.length > EQ_KEEP) {
    run.eq.splice(1, run.eq.length - EQ_KEEP); // keep the starting bankroll as the first point
    run.eqT.splice(1, run.eqT.length - EQ_KEEP);
  }
}

/** Step every agent once (when STEP_MS has passed). Returns whether it stepped. */
export function stepRound(r: Round, tape: Tape, now: number, force = false): boolean {
  if (!force && now - r.lastStep < STEP_MS) return false;
  if (now > r.end + STEP_MS) return false;
  r.step += 1;
  r.lastStep = now;
  const seed = hashStr(`round${r.id}`);
  for (const run of Object.values(r.runs)) stepRun(run, tape, now, r.step, seed);
  return true;
}

export interface Standing {
  id: string;
  name: string;
  color: string;
  equity: number;
  ret: number;
  stats: Stats;
  weights: Record<string, number>;
}

export function standings(r: Round, tape: Tape, stepMin = STEP_MS / 60_000): Standing[] {
  return Object.values(r.runs)
    .map((run) => {
      const equity = equityOf(run.book, tape);
      return {
        id: run.spec.id,
        name: run.spec.name,
        color: run.spec.color,
        equity,
        ret: equity / START_CASH - 1,
        stats: statsOf([...run.eq.slice(0, -1), equity], run.trades, stepMin),
        weights: weightsOf(run.book, tape),
      };
    })
    .sort((a, b) => b.equity - a.equity || a.name.localeCompare(b.name));
}

// ---------------------------------------------------------------- backtest

export interface BacktestRow {
  id: string;
  name: string;
  color: string;
  stats: Stats;
  /** Equity, downsampled to at most 120 points. */
  curve: number[];
}

interface Replayed {
  spec: AgentSpec;
  book: ReturnType<typeof newBook>;
  memo: Record<string, number | string>;
  eq: number[];
  trades: Trade[];
}

/** The backtest's loop: every spec, from `warm` bars in to the last bar, a decision every `every` bars. */
function replay(specs: AgentSpec[], tape: Tape, warm: number, every: number): { runs: Replayed[]; ids: string[]; len: number } | null {
  const ids = Object.values(tape.assets).filter((a) => a.px.length > warm + every * 4).map((a) => a.id);
  const len = Math.min(...ids.map((id) => tape.assets[id]!.px.length));
  if (!ids.length || !Number.isFinite(len)) return null;
  const view = (i: number): Tape => ({
    at: 0,
    assets: Object.fromEntries(ids.map((id) => {
      const a = tape.assets[id]!;
      const off = a.px.length - len; // align every series on its last bar
      return [id, { ...a, px: a.px.slice(off, off + i + 1), t: a.t.slice(off, off + i + 1) }];
    })),
  });
  const runs: Replayed[] = specs.map((s) => ({ spec: s, book: newBook(), memo: {}, eq: [START_CASH], trades: [] }));
  let step = 0;
  for (let i = warm; i < len; i += every) {
    const v = view(i);
    const t = tape.assets[ids[0]!]!.t[tape.assets[ids[0]!]!.px.length - len + i] ?? i;
    step++;
    for (const r of runs) {
      const info = ARCHETYPES[r.spec.archetype];
      try {
        const d = info.decide({ spec: r.spec, tape: v, book: r.book, memo: r.memo, now: t, step, rand: rng(hashStr(r.spec.id) ^ step) });
        if (d.targets) r.trades.push(...rebalance(r.book, v, clampTargets(d.targets, v, 1), d.why, t, { flatten: d.flatten }));
      } catch {
        /* a broken agent just holds */
      }
      r.eq.push(equityOf(r.book, v));
    }
  }
  return { runs, ids, len };
}

/** How one agent's day compares with random portfolios in the same markets. */
export interface Luck {
  /** Share of the random portfolios that did at least as well, with the usual +1 correction: (1 + k) / (1 + n). */
  p: number;
  n: number;
  /** The random portfolios' median and 90th-percentile return over the same day. */
  median: number;
  p90: number;
}

/**
 * The luck test. The null hypothesis is "no timing skill": `n` dartboard portfolios, each a random position in the
 * agent's own markets (weights w = g · z / Σ|z| with z ~ N(0, 1) per market, so long or short, and gross exposure
 * g ~ U(0, 1)), bought at the start of the replay with the same fee and slippage and held to the end. The p-value is
 * the share of them that did at least as well as the agent. A random trader is not used as the null because its
 * churn costs it several percent a day in fees: beating it would only show that an agent trades less.
 * With ten agents tested, one p under 0.1 is expected by chance alone, so the page also applies Holm's correction.
 */
export function luckTest(rows: BacktestRow[], specs: AgentSpec[], tape: Tape, opts: { warm?: number; every?: number; n?: number } = {}): Record<string, Luck> {
  const warm = opts.warm ?? 240;
  const every = opts.every ?? 5;
  const n = opts.n ?? 500;
  const ids = Object.values(tape.assets).filter((a) => a.px.length > warm + every * 4).map((a) => a.id);
  const len = Math.min(...ids.map((id) => tape.assets[id]!.px.length));
  if (!ids.length || !Number.isFinite(len)) return {};
  // Each market's simple return from the replay's first decision bar to its last bar, aligned on the last bar.
  const move: Record<string, number> = {};
  for (const id of ids) {
    const px = tape.assets[id]!.px;
    const p0 = px[px.length - len + warm]!;
    const p1 = px[px.length - 1]!;
    if (p0 > 0 && p1 > 0) move[id] = p1 / p0 - 1;
  }
  const byId = Object.fromEntries(specs.map((s) => [s.id, s]));
  const cache = new Map<string, number[]>();
  const out: Record<string, Luck> = {};
  for (const r of rows) {
    const spec = byId[r.id];
    if (!spec || r.stats.trades === 0) continue;
    const mk = universeOf(spec, tape).filter((id) => id in move).sort();
    if (!mk.length) continue;
    const key = mk.join(",");
    let xs = cache.get(key);
    if (!xs) {
      const rand = rng(hashStr(`luck:${key}`));
      xs = [];
      for (let k = 0; k < n; k++) {
        const g = rand();
        const z = mk.map(() => gauss(rand));
        const tot = z.reduce((a, x) => a + Math.abs(x), 0) || 1;
        xs.push(mk.reduce((a, id, i) => a + ((g * z[i]!) / tot) * move[id]!, 0) - g * (FEE + SLIP));
      }
      cache.set(key, xs);
    }
    const sorted = [...xs].sort((a, b) => a - b);
    const q = (f: number) => sorted[Math.min(sorted.length - 1, Math.floor(f * sorted.length))]!;
    const k = xs.filter((x) => x >= r.stats.ret - 1e-12).length;
    out[r.id] = { p: (1 + k) / (1 + xs.length), n: xs.length, median: q(0.5), p90: q(0.9) };
  }
  return out;
}

/**
 * Holm's step-down correction for testing several agents at once: sort the p-values, multiply the i-th smallest by
 * (m − i), and keep the running maximum so the order is preserved. Controls the chance of even one false "edge".
 */
export function holm(ps: Record<string, number>): Record<string, number> {
  const e = Object.entries(ps).sort((a, b) => a[1] - b[1]);
  const m = e.length;
  const out: Record<string, number> = {};
  let run = 0;
  e.forEach(([id, p], i) => {
    run = Math.max(run, Math.min(1, p * (m - i)));
    out[id] = run;
  });
  return out;
}

/**
 * Replay the tape's history through every agent: a fresh bankroll at `warm` bars in, a decision every `every` bars,
 * to the last bar. Prediction contracts have no history on the tape, so only assets with enough bars take part.
 */
export interface Diversity {
  /** Agent ids, in the order of the matrix's rows and columns (the backtest's ranking). */
  ids: string[];
  /** Pearson correlation of per-step returns, rounded to 0.01; null for an agent that never moved. */
  corr: (number | null)[][];
  /** Effective number of independent strategies among the agents that moved (1 = all the same bet). */
  effN: number | null;
  active: number;
  /** Each agent's closest twin: the other agent its returns track most closely. */
  twins: Record<string, { id: string; rho: number } | null>;
  /** All the agents that moved, equal weight, rebalanced every step: the "combine them into one" fund. */
  blend: { ret: number; sharpe: number; maxDd: number } | null;
  /** The average of those agents' own Sharpe ratios and worst drawdowns, to compare with the blend's. */
  avg: { sharpe: number; maxDd: number } | null;
}

export function backtest(specs: AgentSpec[], tape: Tape, opts: { warm?: number; every?: number } = {}): { rows: BacktestRow[]; bars: number; from: number; to: number; diversity?: Diversity } {
  const warm = opts.warm ?? 240;
  const every = opts.every ?? 5;
  const rp = replay(specs.filter((s) => s.archetype !== "claude"), tape, warm, every);
  if (!rp) return { rows: [], bars: 0, from: 0, to: 0 };
  const { runs, ids, len } = rp;
  const t0 = tape.assets[ids[0]!]!.t;
  const rows = runs
    .map((r) => ({
      id: r.spec.id,
      name: r.spec.name,
      color: r.spec.color,
      stats: statsOf(r.eq, r.trades, every),
      curve: downsample(r.eq, 120).map((x) => Math.round(x)),
    }))
    .sort((a, b) => b.stats.ret - a.stats.ret);
  const byId = Object.fromEntries(runs.map((r) => [r.spec.id, r]));
  const order = rows.map((r) => r.id);
  const stepRets = order.map((id) => rets(byId[id]!.eq));
  const d = diversity(stepRets);
  const twins: Diversity["twins"] = {};
  order.forEach((id, i) => {
    let best: { id: string; rho: number } | null = null;
    order.forEach((o, j) => {
      const rho = d.corr[i]![j];
      if (i !== j && rho !== null && rho !== undefined && (!best || rho > best.rho)) best = { id: o, rho: Math.round(rho * 100) / 100 };
    });
    twins[id] = best;
  });
  const movers = order.map((_, i) => i).filter((i) => d.corr[i]![i] === 1);
  let blend: Diversity["blend"] = null;
  let avg: Diversity["avg"] = null;
  if (movers.length) {
    const eq = [START_CASH];
    const steps = Math.min(...movers.map((i) => stepRets[i]!.length));
    for (let k = 0; k < steps; k++) eq.push(eq[eq.length - 1]! * (1 + mean(movers.map((i) => Math.exp(stepRets[i]![k]!) - 1))));
    const st = statsOf(eq, [], every);
    blend = { ret: st.ret, sharpe: st.sharpe, maxDd: st.maxDd };
    const own = movers.map((i) => rows[i]!.stats);
    avg = { sharpe: mean(own.map((x) => x.sharpe)), maxDd: mean(own.map((x) => x.maxDd)) };
  }
  const diversityOut: Diversity = {
    ids: order,
    corr: d.corr.map((row) => row.map((x) => (x === null ? null : Math.round(x * 100) / 100))),
    effN: d.effN === null ? null : Math.round(d.effN * 100) / 100,
    active: d.active,
    twins,
    blend,
    avg,
  };
  return { rows, bars: len - warm, from: t0[t0.length - len + warm] ?? 0, to: t0[t0.length - 1] ?? 0, diversity: diversityOut };
}

export function downsample<T>(xs: T[], max: number): T[] {
  if (xs.length <= max) return xs.slice();
  const out: T[] = [];
  for (let i = 0; i < max; i++) out.push(xs[Math.round((i * (xs.length - 1)) / (max - 1))]!);
  return out;
}

// ---------------------------------------------------------------- robustness: is this setting a fluke?

export interface SweepAxis {
  key: string;
  label: string;
  values: number[];
}

export interface Sweep {
  /** One or two knobs, each swept over `k` values across its whole range; the other knobs stay as chosen. */
  axes: SweepAxis[];
  /** Day return for every combination: grid[i][j] for x = axes[0].values[i], y = axes[1]?.values[j] (one column for a single knob). */
  grid: number[][];
  /** The cell closest to the chosen settings, and the chosen settings' own replay. */
  near: [number, number];
  chosen: { ret: number; sharpe: number; maxDd: number; trades: number };
  /** Share of the grid that made money, and the grid's median return. */
  profitable: number;
  median: number;
  /** Trades made in each cell (a cell with none never left cash: its 0% is "do nothing", not a result). */
  trades: number[][];
  /** The best cell and its return. */
  best: { at: [number, number]; ret: number; trades: number };
  /** Rank of the chosen settings among all cells plus itself (1 = best). */
  rank: number;
  cells: number;
}

const snap = (x: number, lo: number, step: number) => Math.round((Math.round((x - lo) / step) * step + lo) * 1e6) / 1e6;

/** k values spread evenly over [min, max], snapped to the knob's step and de-duplicated. */
export function axisValues(min: number, max: number, step: number, k: number): number[] {
  const out: number[] = [];
  for (let i = 0; i < k; i++) {
    const v = snap(min + ((max - min) * i) / Math.max(1, k - 1), min, step);
    if (!out.includes(v)) out.push(Math.min(max, Math.max(min, v)));
  }
  return out;
}

/**
 * Replay one agent over the day on a grid of its two first knobs (every other knob as chosen) and see where the
 * chosen settings sit. A setting that only works in one cell, with its neighbours losing, is a fluke the day happened
 * to reward; a broad profitable region is a property of the rule. The best of 25 tries always looks good, which is
 * why the rank and the grid's median are shown next to it.
 */
export function sweep(spec: AgentSpec, tape: Tape, opts: { warm?: number; every?: number; k?: number } = {}): Sweep | null {
  const warm = opts.warm ?? 240;
  const every = opts.every ?? 5;
  const k = opts.k ?? 5;
  const info = ARCHETYPES[spec.archetype];
  const chosen = paramsOf(spec);
  const knobs = Object.entries(info.params).slice(0, 2);
  if (!knobs.length) return null;
  const axes: SweepAxis[] = knobs.map(([key, p]) => ({ key, label: p.label, values: axisValues(p.min, p.max, p.step, k) }));
  const xs = axes[0]!.values;
  const ys = axes[1]?.values ?? [NaN];
  const specs: AgentSpec[] = [{ ...spec, id: `${spec.id}#chosen`, params: chosen }];
  for (const x of xs) for (const y of ys) specs.push({ ...spec, id: `${spec.id}#${x}:${y}`, params: { ...chosen, [axes[0]!.key]: x, ...(axes[1] ? { [axes[1].key]: y } : {}) } });
  const rp = replay(specs, tape, warm, every);
  if (!rp) return null;
  const ret = (r: Replayed) => Math.round((r.eq[r.eq.length - 1]! / START_CASH - 1) * 1e5) / 1e5;
  const [mine, ...cells] = rp.runs;
  const grid = xs.map((_, i) => ys.map((_, j) => ret(cells[i * ys.length + j]!)));
  const trades = xs.map((_, i) => ys.map((_, j) => cells[i * ys.length + j]!.trades.length));
  const flat = grid.flat();
  const nearest = (vals: number[], v: number) => vals.reduce((b, x, i) => (Math.abs(x - v) < Math.abs(vals[b]! - v) ? i : b), 0);
  const near: [number, number] = [nearest(xs, chosen[axes[0]!.key]!), axes[1] ? nearest(ys, chosen[axes[1].key]!) : 0];
  let best: Sweep["best"] = { at: [0, 0], ret: -Infinity, trades: 0 };
  grid.forEach((row, i) => row.forEach((r, j) => r > best.ret && (best = { at: [i, j], ret: r, trades: trades[i]![j]! })));
  const st = statsOf(mine!.eq, mine!.trades, every);
  const sorted = [...flat].sort((a, b) => a - b);
  const mr = ret(mine!);
  return {
    axes,
    grid,
    trades,
    near,
    chosen: { ret: mr, sharpe: st.sharpe, maxDd: st.maxDd, trades: mine!.trades.length },
    profitable: flat.filter((x) => x > 0).length / flat.length,
    median: sorted[Math.floor(sorted.length / 2)]!,
    best,
    rank: 1 + flat.filter((x) => x > mr + 1e-12).length,
    cells: flat.length,
  };
}
