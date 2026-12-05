// The arena's agents. Each archetype is a different way of deciding, not one model with different knobs: trend
// following, mean reversion, channel breakouts, a market-making grid, Kelly sizing on estimated edge, fading
// shocks, pairs (statistical) arbitrage, risk parity, chasing line moves in prediction markets, pure noise, buy and
// hold, and Claude reading the tape. Every decide() is pure: given the tape, the book and its own memory it returns
// target weights (or null to hold) and a reason in the agent's own voice.
import { type Book, type Tape, channel, ema, gauss, last, mean, rets, sd, vol, weightsOf, zscore } from "./core";

export type Archetype = "trend" | "meanrev" | "breakout" | "grid" | "kelly" | "fader" | "pairs" | "parity" | "steam" | "chaos" | "hodl" | "claude";

export interface AgentSpec {
  id: string;
  name: string;
  archetype: Archetype;
  /** Knobs for the archetype (see ARCHETYPES[archetype].params); missing ones take the defaults. */
  params: Record<string, number>;
  /** One line on who this agent is. */
  persona: string;
  color: string;
  /** Asset ids or tags ("crypto", "stock", "gold", "prediction", "all") it trades. */
  universe: string[];
  /** Made in the builder (by `by`), not one of the house agents. */
  custom?: boolean;
  by?: string;
}

export interface Ctx {
  spec: AgentSpec;
  tape: Tape;
  book: Book;
  /** The agent's own memory between steps (numbers and short strings only). */
  memo: Record<string, number | string>;
  now: number;
  /** Steps taken this round. */
  step: number;
  rand: () => number;
}

export interface Decision {
  /** Target weights per asset; null holds everything as it is. */
  targets: Record<string, number> | null;
  why: string;
  /** Close positions not named in targets. */
  flatten?: boolean;
}

export interface Param {
  label: string;
  min: number;
  max: number;
  step: number;
  def: number;
  hint: string;
}

export interface ArchetypeInfo {
  label: string;
  /** The logic, in one or two plain sentences (shown on the agent's card and in the builder). */
  logic: string;
  /** The math, in one line. */
  formula: string;
  params: Record<string, Param>;
  /** Default universe for a builder agent of this kind. */
  universe: string[];
  decide: (c: Ctx) => Decision;
}

const pct = (x: number, d = 1) => `${(x * 100).toFixed(d)}%`;
const short = (id: string, c: Ctx) => c.tape.assets[id]?.label ?? id;

/** Resolve tags ("crypto", "prediction", ...) to the asset ids on the tape that have a price. */
export function universeOf(spec: AgentSpec, tape: Tape): string[] {
  const out = new Set<string>();
  for (const u of spec.universe) {
    for (const a of Object.values(tape.assets)) {
      if (last(a) === null) continue;
      if (u === "all" || u === a.kind || u === a.id) out.add(a.id);
    }
  }
  return [...out];
}

export function paramsOf(spec: AgentSpec): Record<string, number> {
  const info = ARCHETYPES[spec.archetype];
  const p: Record<string, number> = {};
  for (const [k, d] of Object.entries(info.params)) {
    const v = Number(spec.params?.[k]);
    p[k] = Number.isFinite(v) ? Math.min(d.max, Math.max(d.min, v)) : d.def;
  }
  return p;
}

/** Equal weights over `ids` up to `gross`, capped per asset. */
function equal(ids: string[], gross: number, cap = 1): Record<string, number> {
  const w = ids.length ? Math.min(cap, gross / ids.length) : 0;
  return Object.fromEntries(ids.map((id) => [id, w]));
}

/** Did a set of held ids change since last step? Stores the new set in memo. */
function changed(c: Ctx, key: string, ids: string[]): boolean {
  const s = [...ids].sort().join(",");
  if (c.memo[key] === s) return false;
  c.memo[key] = s;
  return true;
}

const listOf = (ids: string[], c: Ctx) => (ids.length ? ids.map((id) => short(id, c)).join(", ") : "nothing");

export const ARCHETYPES: Record<Archetype, ArchetypeInfo> = {
  trend: {
    label: "Trend follower",
    logic: "Holds whatever is trending up: a fast moving average above a slow one. Sells the moment a trend breaks.",
    formula: "long a if EMA(fast) > EMA(slow), equal weight across the longs",
    params: {
      fast: { label: "Fast average (min)", min: 2, max: 60, step: 1, def: 8, hint: "Shorter reacts quicker, whipsaws more" },
      slow: { label: "Slow average (min)", min: 5, max: 240, step: 1, def: 34, hint: "The trend it measures against" },
      gross: { label: "Size", min: 0.1, max: 1, step: 0.05, def: 1, hint: "Share of the bankroll in play" },
    },
    universe: ["crypto"],
    decide(c) {
      const p = paramsOf(c.spec);
      const fast = Math.min(p.fast!, p.slow! - 1);
      const up = universeOf(c.spec, c.tape).filter((id) => {
        const px = c.tape.assets[id]!.px;
        const f = ema(px, fast);
        const s = ema(px, p.slow!);
        return f !== null && s !== null && f > s;
      });
      if (!changed(c, "up", up)) return { targets: null, why: "" };
      return {
        targets: equal(up, p.gross!),
        flatten: true,
        why: up.length ? `Riding ${listOf(up, c)}: the fast line is above the slow one.` : "No trend anywhere. Sitting in cash until something moves.",
      };
    },
  },
  meanrev: {
    label: "Mean reverter",
    logic: "Buys sharp dips and sells once the price snaps back to its average. Assumes moves overshoot.",
    formula: "long a when z = (p - SMA_n) / sd_n < -entry, out when z > exit",
    params: {
      n: { label: "Lookback (min)", min: 10, max: 240, step: 1, def: 45, hint: "What counts as normal" },
      entry: { label: "Buy at z below", min: 0.5, max: 4, step: 0.1, def: 1.6, hint: "How stretched before it buys" },
      exit: { label: "Sell at z above", min: -1, max: 2, step: 0.1, def: 0.1, hint: "Where the band snaps back" },
      cap: { label: "Max per asset", min: 0.1, max: 1, step: 0.05, def: 0.5, hint: "Most in any one dip" },
    },
    universe: ["crypto", "gold"],
    decide(c) {
      const p = paramsOf(c.spec);
      const held: string[] = [];
      const notes: string[] = [];
      for (const id of universeOf(c.spec, c.tape)) {
        const z = zscore(c.tape.assets[id]!.px, p.n!);
        if (z === null) continue;
        const inNow = c.memo[`in:${id}`] === 1;
        if (!inNow && z < -p.entry!) {
          c.memo[`in:${id}`] = 1;
          notes.push(`${short(id, c)} is ${Math.abs(z).toFixed(1)} sd below normal: buying the dip`);
        } else if (inNow && z > p.exit!) {
          c.memo[`in:${id}`] = 0;
          notes.push(`${short(id, c)} snapped back: taking it`);
        }
        if (c.memo[`in:${id}`] === 1) held.push(id);
      }
      if (!changed(c, "held", held)) return { targets: null, why: "" };
      return { targets: equal(held, 1, p.cap!), flatten: true, why: `${notes.join(". ") || (held.length ? `Holding ${listOf(held, c)}` : "Nothing stretched yet. Waiting for a dip")}.` };
    },
  },
  breakout: {
    label: "Breakout hunter",
    logic: "Waits for the price to break out of its recent range, then jumps on, long or short. Gets out with a trailing stop.",
    formula: "long if p > max(p_{t-n..t-1}), short if p < min; stop at k * sd from the best price since entry",
    params: {
      n: { label: "Range (min)", min: 5, max: 240, step: 1, def: 30, hint: "The box it waits to break" },
      stop: { label: "Trailing stop (sd)", min: 0.5, max: 8, step: 0.25, def: 3, hint: "Room before it bails" },
      short: { label: "Shorts (0 off, 1 on)", min: 0, max: 1, step: 1, def: 1, hint: "Trade breakdowns too" },
      gross: { label: "Size", min: 0.1, max: 1, step: 0.05, def: 0.9, hint: "Share of the bankroll in play" },
    },
    universe: ["crypto"],
    decide(c) {
      const p = paramsOf(c.spec);
      const ids = universeOf(c.spec, c.tape);
      const notes: string[] = [];
      const side: Record<string, number> = {};
      for (const id of ids) {
        const px = c.tape.assets[id]!.px;
        const ch = channel(px, p.n!);
        const v = vol(px, p.n!);
        const now = px[px.length - 1]!;
        if (!ch || v === null) continue;
        let s = Number(c.memo[`s:${id}`] ?? 0);
        let best = Number(c.memo[`b:${id}`] ?? now);
        if (s === 0 && now > ch.hi) {
          s = 1;
          best = now;
          notes.push(`${short(id, c)} broke out above ${ch.hi.toPrecision(5)}`);
        } else if (s === 0 && p.short! >= 1 && now < ch.lo) {
          s = -1;
          best = now;
          notes.push(`${short(id, c)} broke down below ${ch.lo.toPrecision(5)}: shorting`);
        } else if (s !== 0) {
          best = s > 0 ? Math.max(best, now) : Math.min(best, now);
          const gap = Math.abs(Math.log(now / best));
          if (gap > p.stop! * v * Math.sqrt(p.n!)) {
            notes.push(`${short(id, c)} hit my trailing stop`);
            s = 0;
          }
        }
        c.memo[`s:${id}`] = s;
        c.memo[`b:${id}`] = best;
        if (s !== 0) side[id] = s;
      }
      const key = Object.entries(side).map(([id, s]) => `${id}${s}`);
      if (!changed(c, "pos", key)) return { targets: null, why: "" };
      const n = Object.keys(side).length;
      const t = Object.fromEntries(Object.entries(side).map(([id, s]) => [id, (s * p.gross!) / Math.max(1, n)]));
      return { targets: t, flatten: true, why: `${notes.join(". ") || "Range-bound. Waiting"}.` };
    },
  },
  grid: {
    label: "Market maker (grid)",
    logic: "Makes a market: buys a rung every time the price dips a step, sells a rung every time it rises one. Profits from chop, suffers in trends.",
    formula: "Δw = +rung on each step% fall from the last fill, -rung on each step% rise; |w| <= max",
    params: {
      step: { label: "Rung spacing (%)", min: 0.05, max: 3, step: 0.05, def: 0.35, hint: "How far between quotes" },
      rung: { label: "Rung size", min: 0.02, max: 0.5, step: 0.01, def: 0.12, hint: "Share of bankroll per fill" },
      max: { label: "Max inventory", min: 0.1, max: 1, step: 0.05, def: 0.8, hint: "Most it will hold" },
    },
    universe: ["ETH"],
    decide(c) {
      const p = paramsOf(c.spec);
      const id = universeOf(c.spec, c.tape)[0];
      if (!id) return { targets: null, why: "" };
      const now = last(c.tape.assets[id])!;
      const anchor = Number(c.memo.anchor ?? 0);
      let w = Number(c.memo.w ?? p.max! / 2);
      if (!anchor) {
        c.memo.anchor = now;
        c.memo.w = w;
        return { targets: { [id]: w }, why: `Opening my book on ${short(id, c)} half full, quoting ${p.step}% either side.` };
      }
      const move = now / anchor - 1;
      const steps = Math.trunc(move / (p.step! / 100));
      if (steps === 0) return { targets: null, why: "" };
      const nw = Math.min(p.max!, Math.max(0, w - steps * p.rung!));
      c.memo.anchor = now;
      if (Math.abs(nw - w) < 1e-9) return { targets: null, why: "" };
      w = nw;
      c.memo.w = w;
      return {
        targets: { [id]: w },
        why: steps < 0 ? `${short(id, c)} fell ${pct(-move, 2)}: filled ${-steps} bid${steps < -1 ? "s" : ""}, inventory ${pct(w, 0)}.` : `${short(id, c)} rose ${pct(move, 2)}: sold ${steps} rung${steps > 1 ? "s" : ""} into it, inventory ${pct(w, 0)}.`,
      };
    },
  },
  kelly: {
    label: "Kelly bettor",
    logic: "Estimates each market's edge (drift against noise, or a prediction contract's mispricing from the favourite-longshot bias) and sizes with fractional Kelly.",
    formula: "f = λ μ / σ²  (prices);  f = λ (q - p) / (1 - p) with q = σ(β logit p)  (prediction YES)",
    params: {
      n: { label: "Lookback (min)", min: 20, max: 480, step: 5, def: 120, hint: "Data it trusts for the edge" },
      lambda: { label: "Kelly fraction", min: 0.05, max: 1, step: 0.05, def: 0.35, hint: "Full Kelly is wild: most use a third to a half" },
      beta: { label: "Longshot bias β", min: 1, max: 1.5, step: 0.01, def: 1.12, hint: "How much favourites are underpriced" },
    },
    universe: ["crypto", "gold", "prediction"],
    decide(c) {
      const p = paramsOf(c.spec);
      if (c.step % 3 !== 0 && c.step > 1) return { targets: null, why: "" };
      const t: Record<string, number> = {};
      const notes: string[] = [];
      for (const id of universeOf(c.spec, c.tape)) {
        const a = c.tape.assets[id]!;
        if (a.kind === "prediction") {
          const pr = last(a)!;
          if (pr <= 0.03 || pr >= 0.97) continue;
          const lo = Math.log(pr / (1 - pr));
          const q = 1 / (1 + Math.exp(-p.beta! * lo));
          const f = (p.lambda! * (q - pr)) / (1 - pr);
          if (f > 0.01) {
            t[id] = Math.min(0.3, f);
            notes.push(`${a.label} at ${pct(pr, 0)} looks worth ${pct(q, 0)}`);
          }
          continue;
        }
        const r = rets(a.px.slice(-(p.n! + 1)));
        if (r.length < 10) continue;
        const mu = mean(r);
        const s2 = sd(r) ** 2;
        if (s2 <= 0) continue;
        const f = Math.max(-0.6, Math.min(0.6, (p.lambda! * mu) / s2));
        if (Math.abs(f) > 0.03) t[id] = f;
      }
      // No leverage: scale the bets down together when they add up to more than the bankroll, then say what it does.
      const gross = Object.values(t).reduce((s, w) => s + Math.abs(w), 0);
      if (gross > 1) for (const id of Object.keys(t)) t[id] = t[id]! / gross;
      for (const [id, w] of Object.entries(t)) {
        const a = c.tape.assets[id]!;
        if (a.kind === "prediction") continue;
        const r = rets(a.px.slice(-(p.n! + 1)));
        notes.push(`${a.label} edge ${(mean(r) * 1e4).toFixed(1)} bp/min: ${w > 0 ? "long" : "short"} ${pct(Math.abs(w), 0)}`);
      }
      const prev = weightsOf(c.book, c.tape);
      const drift = Object.keys({ ...t, ...prev }).reduce((a, id) => a + Math.abs((t[id] ?? 0) - (prev[id] ?? 0)), 0);
      if (drift < 0.03) return { targets: null, why: "" };
      return { targets: t, flatten: true, why: notes.length ? `${notes.slice(0, 3).join(". ")}.` : "No edge worth a bet. Flat." };
    },
  },
  fader: {
    label: "Contrarian",
    logic: "Fades shocks: when something jumps far more than its usual noise, it bets the other way for a few minutes.",
    formula: "if r_k > k σ √k short, if r_k < -k σ √k long; hold h minutes",
    params: {
      k: { label: "Shock size (sd)", min: 1, max: 5, step: 0.1, def: 2.2, hint: "How big a move it fades" },
      bars: { label: "Move window (min)", min: 1, max: 30, step: 1, def: 4, hint: "The jump it measures" },
      hold: { label: "Hold (steps)", min: 1, max: 60, step: 1, def: 8, hint: "How long it keeps a fade" },
      size: { label: "Size per fade", min: 0.1, max: 1, step: 0.05, def: 0.5, hint: "Share of bankroll per bet" },
    },
    universe: ["crypto"],
    decide(c) {
      const p = paramsOf(c.spec);
      const t: Record<string, number> = {};
      const notes: string[] = [];
      for (const id of universeOf(c.spec, c.tape)) {
        const px = c.tape.assets[id]!.px;
        let left = Number(c.memo[`h:${id}`] ?? 0);
        let side = Number(c.memo[`d:${id}`] ?? 0);
        if (left > 0) {
          left--;
          if (left === 0) {
            notes.push(`Done fading ${short(id, c)}`);
            side = 0;
          }
        } else {
          const v = vol(px.slice(0, -p.bars!), 60);
          if (v && px.length > p.bars! + 1) {
            const r = Math.log(px[px.length - 1]! / px[px.length - 1 - p.bars!]!);
            const band = p.k! * v * Math.sqrt(p.bars!);
            if (r > band) {
              side = -1;
              left = p.hold!;
              notes.push(`${short(id, c)} spiked ${pct(r, 2)} in ${p.bars} min. Too far, too fast: shorting it`);
            } else if (r < -band) {
              side = 1;
              left = p.hold!;
              notes.push(`${short(id, c)} dumped ${pct(-r, 2)}. Panic is a buy`);
            }
          }
        }
        c.memo[`h:${id}`] = left;
        c.memo[`d:${id}`] = side;
        if (side) t[id] = side * p.size!;
      }
      if (!changed(c, "fades", Object.entries(t).map(([id, w]) => `${id}${Math.sign(w)}`))) return { targets: null, why: "" };
      return { targets: t, flatten: true, why: `${notes.join(". ") || "Nothing stretched"}.` };
    },
  },
  pairs: {
    label: "Pairs arbitrage",
    logic: "Trades two related markets against each other: when their price ratio strays from its norm, buys the cheap one and shorts the rich one.",
    formula: "s = ln A - β ln B (β by least squares); z(s) > e: short A long B; z < -e: long A short B; exit |z| < x",
    params: {
      n: { label: "Lookback (min)", min: 30, max: 720, step: 10, def: 180, hint: "Window for the normal ratio" },
      entry: { label: "Enter at |z| above", min: 0.5, max: 4, step: 0.1, def: 1.8, hint: "How far apart before it trades" },
      exit: { label: "Exit at |z| below", min: 0, max: 2, step: 0.1, def: 0.3, hint: "When the gap has closed" },
    },
    universe: ["BTC", "ETH"],
    decide(c) {
      const p = paramsOf(c.spec);
      const ids = universeOf(c.spec, c.tape).slice(0, 2);
      if (ids.length < 2) return { targets: null, why: "" };
      const [a, b] = ids as [string, string];
      const pa = c.tape.assets[a]!.px;
      const pb = c.tape.assets[b]!.px;
      const n = Math.min(p.n!, pa.length, pb.length);
      if (n < 20) return { targets: null, why: "" };
      const la = pa.slice(-n).map(Math.log);
      const lb = pb.slice(-n).map(Math.log);
      const mb = mean(lb);
      const ma = mean(la);
      const cov = la.reduce((s, x, i) => s + (x - ma) * (lb[i]! - mb), 0);
      const vb = lb.reduce((s, x) => s + (x - mb) ** 2, 0);
      const beta = vb > 0 ? cov / vb : 1;
      const spread = la.map((x, i) => x - beta * lb[i]!);
      const z = (spread[spread.length - 1]! - mean(spread)) / (sd(spread) || 1);
      let s = Number(c.memo.s ?? 0);
      let why = "";
      if (s === 0 && z > p.entry!) {
        s = -1;
        why = `${short(a, c)} is rich against ${short(b, c)} (z ${z.toFixed(1)}): short ${short(a, c)}, long ${short(b, c)}.`;
      } else if (s === 0 && z < -p.entry!) {
        s = 1;
        why = `${short(a, c)} is cheap against ${short(b, c)} (z ${z.toFixed(1)}): long ${short(a, c)}, short ${short(b, c)}.`;
      } else if (s !== 0 && Math.abs(z) < p.exit!) {
        s = 0;
        why = `The gap closed (z ${z.toFixed(1)}). Out of the pair.`;
      }
      if (s === Number(c.memo.s ?? 0)) return { targets: null, why: "" };
      c.memo.s = s;
      return { targets: s ? { [a]: 0.5 * s, [b]: -0.5 * s } : { [a]: 0, [b]: 0 }, flatten: true, why };
    },
  },
  parity: {
    label: "Risk parity allocator",
    logic: "Spreads risk evenly: each market gets weight in inverse proportion to its volatility, rebalanced on a schedule. Boring on purpose.",
    formula: "w_i ∝ 1 / σ_i, Σ w = 1, rebalance every N steps",
    params: {
      n: { label: "Vol lookback (min)", min: 20, max: 720, step: 10, def: 240, hint: "How it measures risk" },
      every: { label: "Rebalance every (steps)", min: 1, max: 120, step: 1, def: 20, hint: "How often it tidies up" },
    },
    universe: ["all"],
    decide(c) {
      const p = paramsOf(c.spec);
      if (c.step % p.every! !== 0 && c.step !== 1) return { targets: null, why: "" };
      const inv: Record<string, number> = {};
      for (const id of universeOf(c.spec, c.tape)) {
        const v = vol(c.tape.assets[id]!.px, p.n!);
        if (v && v > 0) inv[id] = 1 / v;
      }
      const tot = Object.values(inv).reduce((a, x) => a + x, 0);
      if (!tot) return { targets: null, why: "" };
      const t = Object.fromEntries(Object.entries(inv).map(([id, x]) => [id, x / tot]));
      const top = Object.entries(t).sort((x, y) => y[1] - x[1]).slice(0, 3);
      return { targets: t, flatten: true, why: `Rebalanced to equal risk: ${top.map(([id, w]) => `${short(id, c)} ${pct(w, 0)}`).join(", ")}.` };
    },
  },
  steam: {
    label: "Steam chaser",
    logic: "Lives on prediction markets: when a contract's probability moves fast (sharp money, a big play), it piles in the same way and gets out when the move stalls.",
    formula: "Δp over k min > θ: long YES; Δp < -θ: flat; exit after the move stalls for k min",
    params: {
      k: { label: "Window (min)", min: 1, max: 30, step: 1, def: 3, hint: "How fast a move counts as steam" },
      theta: { label: "Move (pts)", min: 1, max: 20, step: 0.5, def: 3, hint: "Percentage points it needs to see" },
      size: { label: "Size per move", min: 0.05, max: 1, step: 0.05, def: 0.4, hint: "Share of bankroll per contract" },
    },
    universe: ["prediction"],
    decide(c) {
      const p = paramsOf(c.spec);
      const t: Record<string, number> = {};
      const notes: string[] = [];
      for (const id of universeOf(c.spec, c.tape)) {
        const px = c.tape.assets[id]!.px;
        if (px.length <= p.k!) continue;
        const d = (px[px.length - 1]! - px[px.length - 1 - p.k!]!) * 100;
        const held = c.memo[`in:${id}`] === 1;
        if (!held && d >= p.theta!) {
          c.memo[`in:${id}`] = 1;
          notes.push(`Steam on ${short(id, c)}: up ${d.toFixed(1)} pts in ${p.k} min. Following it`);
        } else if (held && d <= 0) {
          c.memo[`in:${id}`] = 0;
          notes.push(`${short(id, c)} stalled. Out`);
        }
        if (c.memo[`in:${id}`] === 1) t[id] = p.size!;
      }
      if (!changed(c, "steam", Object.keys(t))) return { targets: null, why: "" };
      return { targets: t, flatten: true, why: `${notes.join(". ") || "No steam. Waiting for the line to move"}.` };
    },
  },
  chaos: {
    label: "Noise trader",
    logic: "Trades at random. The baseline every real strategy has to beat: if an agent cannot outrun the monkey, its edge is luck.",
    formula: "w ~ random on the simplex every N steps",
    params: {
      every: { label: "Trade every (steps)", min: 1, max: 60, step: 1, def: 6, hint: "How restless it is" },
      gross: { label: "Size", min: 0.1, max: 1, step: 0.05, def: 1, hint: "Share of the bankroll in play" },
    },
    universe: ["all"],
    decide(c) {
      const p = paramsOf(c.spec);
      if (c.step % p.every! !== 1 % p.every!) return { targets: null, why: "" };
      const ids = universeOf(c.spec, c.tape);
      if (!ids.length) return { targets: null, why: "" };
      const pick = ids.filter(() => c.rand() < 0.5);
      const raw = pick.map(() => Math.abs(gauss(c.rand)) + 0.1);
      const tot = raw.reduce((a, x) => a + x, 0) || 1;
      const t = Object.fromEntries(pick.map((id, i) => [id, (raw[i]! / tot) * p.gross!]));
      const lines = ["Vibes say", "Threw a dart:", "My horoscope says", "Coin landed on its edge, so", "Gut feeling:"];
      return { targets: t, flatten: true, why: `${lines[Math.floor(c.rand() * lines.length)]} ${pick.length ? listOf(pick, c) : "all cash"}.` };
    },
  },
  hodl: {
    label: "Buy and hold",
    logic: "Buys an equal slice of everything on the first step and never trades again. The benchmark.",
    formula: "w_i = 1/N at t = 0, then nothing",
    params: {},
    universe: ["crypto"],
    decide(c) {
      if (c.memo.bought === 1) return { targets: null, why: "" };
      const ids = universeOf(c.spec, c.tape);
      if (!ids.length) return { targets: null, why: "" };
      c.memo.bought = 1;
      return { targets: equal(ids, 1), why: `Bought ${listOf(ids, c)}. See you at the end of the round.` };
    },
  },
  claude: {
    label: "Claude (LLM)",
    logic: "Claude reads a summary of the tape every few minutes and names an allocation with a one-line reason. No hard-coded rule.",
    formula: "w = Claude(tape summary), every N minutes",
    params: {
      every: { label: "Think every (steps)", min: 3, max: 60, step: 1, def: 12, hint: "How often it asks Claude" },
    },
    universe: ["all"],
    decide(c) {
      // The service asks Claude outside the engine and leaves its answer in memory; the engine applies it once.
      const raw = c.memo.next;
      if (typeof raw !== "string" || !raw) return { targets: null, why: "" };
      delete c.memo.next;
      try {
        const o = JSON.parse(raw) as { targets: Record<string, number>; why: string };
        return { targets: o.targets, flatten: true, why: o.why };
      } catch {
        return { targets: null, why: "" };
      }
    },
  },
};

/** The house agents. Colours are distinct on the dark TV and phone themes. */
export const HOUSE: AgentSpec[] = [
  { id: "trend-rider", name: "Trend Rider", archetype: "trend", params: {}, persona: "Never fights the tape. If it is going up, it is going higher.", color: "#1FD67F", universe: ["crypto"] },
  { id: "rubber-band", name: "Rubber Band", archetype: "meanrev", params: {}, persona: "Everything snaps back. Buys panic, sells relief.", color: "#5AA9FF", universe: ["crypto", "gold"] },
  { id: "vol-hunter", name: "Vol Hunter", archetype: "breakout", params: {}, persona: "Bored by ranges. Lives for the breakout, long or short.", color: "#FF7A45", universe: ["crypto"] },
  { id: "the-bookie", name: "The Bookie", archetype: "grid", params: {}, persona: "Makes the market on ETH. Loves chop, hates trends.", color: "#D9B36C", universe: ["ETH"] },
  { id: "the-professor", name: "The Professor", archetype: "kelly", params: {}, persona: "Only bets an edge, and only as much as Kelly allows.", color: "#B9A8FF", universe: ["crypto", "gold", "prediction"] },
  { id: "the-contrarian", name: "The Contrarian", archetype: "fader", params: {}, persona: "When the crowd screams, it sells them what they want.", color: "#FF5C8A", universe: ["crypto"] },
  { id: "twin-peaks", name: "Twin Peaks", archetype: "pairs", params: {}, persona: "BTC and ETH are siblings. Bets on them making up.", color: "#3DD6D0", universe: ["BTC", "ETH"] },
  { id: "the-allocator", name: "The Allocator", archetype: "parity", params: {}, persona: "Spreads the risk evenly and goes to lunch.", color: "#9CC46B", universe: ["crypto", "gold", "stock"] },
  { id: "steam-chaser", name: "Steam Chaser", archetype: "steam", params: {}, persona: "Watches the prediction markets for sharp money and follows it in.", color: "#FFC93C", universe: ["prediction"] },
  { id: "chaos-monkey", name: "Chaos Monkey", archetype: "chaos", params: {}, persona: "No plan, no fear. The one to beat if you think you are smart.", color: "#E9DFC9", universe: ["all"] },
  { id: "diamond-hands", name: "Diamond Hands", archetype: "hodl", params: {}, persona: "Buys once. Never sells. Never checks.", color: "#8A8479", universe: ["crypto"] },
];

export const CLAUDE_AGENT: AgentSpec = {
  id: "claude",
  name: "Claude",
  archetype: "claude",
  params: {},
  persona: "Reads the tape like an analyst and explains every move.",
  color: "#E8835A",
  universe: ["all"],
};
