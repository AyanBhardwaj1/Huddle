// The arena, live: one shared arena on the site. State lives in the store (Redis on Vercel, memory locally); the
// engine advances when someone is watching (each page poll steps it if STEP_MS has passed), so nothing runs on a
// timer and an empty arena costs nothing.
//
// Betting is with arena points, not money: everyone starts with 1,000, a round's market pays 1 point per share of the
// winner, and anyone who goes broke is topped back up to 200 when a new round starts.
import { ApiError, cleanName } from "../lobby";
import { kvGet, kvSet, withLock } from "../store";
import { aiEnabled } from "../ai";
import { ARCHETYPES, CLAUDE_AGENT, HOUSE, paramsOf, type AgentSpec, type Archetype } from "./agents";
import { START_CASH, hashStr, last, statsOf, type Tape } from "./core";
import { ROUND_MS, STEP_MS, backtest, downsample, holm, luckTest, newRound, standings, stepRound, sweep, type Luck, type Round } from "./engine";
import { fetchTape, type Sampled } from "./live";
import { CLAUDE_EVERY, askClaudeTrader } from "./claude";
import { buy, openPool, prices, sell, sellValue, simulate, type Pool } from "./market";
import { calibView, careerRows, newSeason, recordRound, type Season } from "./season";

const STATE_KEY = "arena:state:v1";
const TAPE_KEY = "arena:tape:v1";
const TAPE_LOCK = "arena:tape:lock";
const BT_KEY = "arena:backtest:v1";
const TAPE_FRESH_MS = 10_000;
export const START_POINTS = 1000;
export const BAILOUT = 200;
/** Betting closes this long before the round ends (the last minutes are nearly decided). */
export const CLOSE_BEFORE_MS = Math.min(2 * 60_000, ROUND_MS / 5);
export const POOL_B = 600;
export const PROP_B = 500;
export const MAX_CUSTOM = 12;
export const MAX_PER_BUILDER = 2;
export const COLORS = ["#4FC3F7", "#F06292", "#AED581", "#FFB74D", "#BA68C8", "#4DB6AC", "#E57373", "#FFF176", "#90A4AE", "#7986CB", "#A1887F", "#81C784"];

export interface Bettor {
  /** Public id (shown nowhere but used to mark "you" in lists). */
  pid: string;
  name: string;
  points: number;
  round: number;
  shares: Record<string, number>;
  spent: number;
  /** Points won in the last settled round. */
  won: number;
  /** Rounds this bettor put points into (for a league's table). */
  played?: number;
}

/** A private arena's header (docs/prd/01-leagues.md). Absent on the public arena. */
export interface League {
  code: string;
  name: string;
  /** Starting stake for each member. */
  start: number;
  /** Device token hash of whoever created it. */
  owner: string;
  created: number;
}

export interface Settled {
  id: number;
  winner: string;
  name: string;
  color: string;
  ret: number;
  at: number;
  /** The market's price on the winner when betting closed (how surprised the crowd was). */
  priced: number | null;
  /** A dead heat: every agent that shared first place (their shares each paid 1/k). */
  tied?: string[];
}

export interface ArenaState {
  league?: League;
  v: 1;
  round: Round;
  pool: Pool;
  odds: Record<string, number>;
  /** Prop markets: "finishes the round in profit?" per agent, a two-outcome LMSR (yes / no), and its fair odds. */
  props?: Record<string, Pool>;
  propFair?: Record<string, number>;
  /** The market's prices when betting closed this round (for "priced at" in history). */
  closedAt: Record<string, number> | null;
  /** The simulation's win odds at the same moment, to score the two forecasters against each other. */
  closedFair?: Record<string, number> | null;
  /** Careers across rounds and the running forecast scores (lib/arena/season.ts). */
  season?: Season;
  bettors: Record<string, Bettor>;
  customs: AgentSpec[];
  history: Settled[];
  sampled: Sampled;
  notes: string[];
  claude: { lastStep: number; asking: number };
}

function roster(s: Pick<ArenaState, "customs" | "league">): AgentSpec[] {
  // Claude thinks only in the public arena: one model call per step, not one per league.
  return [...HOUSE, ...(aiEnabled() && !s.league ? [CLAUDE_AGENT] : []), ...s.customs];
}

function freshRound(id: number, now: number, specs: AgentSpec[]): { round: Round; pool: Pool; odds: Record<string, number>; props: Record<string, Pool>; propFair: Record<string, number> } {
  // Everyone starts in cash: the fair odds are even, and the market opens there. Props open at a coin flip.
  const even = Object.fromEntries(specs.map((s) => [s.id, 1 / specs.length]));
  return {
    round: newRound(id, now, specs),
    pool: openPool(even, POOL_B),
    odds: even,
    props: Object.fromEntries(specs.map((s) => [s.id, openPool({ yes: 0.5, no: 0.5 }, PROP_B)])),
    propFair: Object.fromEntries(specs.map((s) => [s.id, 0.5])),
  };
}

export function initial(now: number, league?: League): ArenaState {
  const base = { customs: [] as AgentSpec[], league };
  const f = freshRound(1, now, roster(base));
  return { v: 1, ...(league ? { league } : {}), ...f, closedAt: null, bettors: {}, customs: [], history: [], sampled: { pred: {} }, notes: [], claude: { lastStep: 0, asking: 0 } };
}

// ---------------------------------------------------------------- leagues

/** No look-alikes (0/O, 1/I/L): 31 symbols, so 31^5 ≈ 28.6 million codes. */
export const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
export const LEAGUE_TTL_MS = 30 * 24 * 3600_000;
export const MAX_LEAGUE_MEMBERS = 200;
const LEAGUE_PREFIX = "arena:league:";

export function newCode(rand: (n: number) => Uint8Array = (n) => crypto.getRandomValues(new Uint8Array(n))): string {
  // Rejection sampling keeps every symbol equally likely (256 is not a multiple of 31).
  let out = "";
  while (out.length < 5) for (const x of rand(8)) if (x < 248 && out.length < 5) out += CODE_ALPHABET[x % 31];
  return out;
}

/** A code as typed: upper case, look-alikes mapped to what they must mean, anything else rejected. */
export function cleanCode(raw: unknown): string | null {
  if (raw === undefined || raw === null || raw === "") return null;
  const c = String(raw).toUpperCase().replace(/[\s-]/g, "").replace(/O/g, "0").replace(/[IL]/g, "1");
  // 0 and 1 are never issued; a typed O or I/L is someone misreading nothing, so it cannot match a code.
  return /^[A-HJ-NP-Z2-9]{5}$/.test(c) ? c : "";
}

const keyOf = (code: string | null) => (code ? LEAGUE_PREFIX + code : STATE_KEY);
const lockOf = (code: string | null) => (code ? `arena:${code}` : "arena");

async function load(now: number, code: string | null = null): Promise<ArenaState> {
  const raw = await kvGet(keyOf(code));
  if (raw) {
    try {
      const s = JSON.parse(raw) as ArenaState;
      if (s.v === 1) return s;
    } catch {
      /* a broken record starts over */
    }
  }
  if (code) throw new ApiError(404, `No league ${code}. Check the code, or start a new league`);
  return initial(now);
}

async function save(s: ArenaState): Promise<void> {
  if (s.league) await kvSet(keyOf(s.league.code), JSON.stringify(s), { px: LEAGUE_TTL_MS });
  else await kvSet(STATE_KEY, JSON.stringify(s));
}

/** Resolve a league code from a request, refusing a malformed one rather than falling back to the public arena. */
function codeFrom(raw: unknown): string | null {
  const c = cleanCode(raw);
  if (c === "") throw new ApiError(404, "That is not a league code (5 letters and digits)");
  return c;
}

export function makeLeague(token: string | null, body: Record<string, unknown>, now: number, code: string): ArenaState {
  if (!token || token.length < 16 || token.length > 80) throw new ApiError(400, "Open the arena page first");
  const name = String(body.name ?? "").replace(/[^\p{L}\p{N} ._'&!?-]/gu, "").replace(/\s+/g, " ").trim().slice(0, 24);
  if (name.length < 2) throw new ApiError(400, "Give the league a name (2 to 24 characters)");
  const start = Math.round(Number(body.start ?? START_POINTS));
  if (!Number.isFinite(start) || start < 100 || start > 10_000) throw new ApiError(400, "Starting points must be 100 to 10,000");
  return initial(now, { code, name, start, owner: hashStr(token).toString(36), created: now });
}

export async function arenaLeague(token: string | null, body: Record<string, unknown>) {
  const now = Date.now();
  for (let i = 0; i < 6; i++) {
    const s = makeLeague(token, body, now, newCode());
    // nx: a collision (one in millions) draws again instead of overwriting someone's league.
    if (await kvSet(keyOf(s.league!.code), JSON.stringify(s), { nx: true, px: LEAGUE_TTL_MS })) return { league: s.league };
  }
  throw new ApiError(503, "Could not find a free league code. Try again");
}

/** The tape, at most TAPE_FRESH_MS old; one fetch at a time (others read the kept one). */
export async function getTape(now: number, sampled: Sampled | null): Promise<{ tape: Tape; sampled: Sampled; notes: string[] } | null> {
  const raw = await kvGet(TAPE_KEY);
  const kept = raw ? (JSON.parse(raw) as { at: number; tape: Tape; sampled: Sampled; notes: string[] }) : null;
  if (kept && now - kept.at < TAPE_FRESH_MS) return kept;
  if (kept && !(await kvSet(TAPE_LOCK, "1", { nx: true, px: 15_000 }).catch(() => false))) return kept;
  const fresh = await fetchTape(now, kept?.sampled ?? sampled).catch(() => null);
  if (fresh && Object.keys(fresh.tape.assets).length) {
    await kvSet(TAPE_KEY, JSON.stringify({ at: now, ...fresh }));
    return fresh;
  }
  return kept;
}

/** End the round: crown the best equity, pay the bettors, start the next round with the current roster. */
export function settleRound(s: ArenaState, tape: Tape, now: number): Settled | null {
  const st = standings(s.round, tape);
  const top = st[0];
  // A dead heat (often several agents that never traded, all at exactly $10,000) is shared: each tied agent's
  // shares pay 1/k of a point, never decided by the alphabet.
  const tied = top ? st.filter((x) => Math.abs(x.equity - top.equity) < 0.005) : [];
  let out: Settled | null = null;
  if (top) {
    const name = tied.length > 1 ? `${tied.length}-way tie: ${tied.map((x) => x.name).join(", ")}`.slice(0, 80) : top.name;
    out = { id: s.round.id, winner: top.id, name, color: top.color, ret: top.ret, at: s.round.end, priced: tied.length > 1 ? null : s.closedAt?.[top.id] ?? null, ...(tied.length > 1 ? { tied: tied.map((x) => x.id) } : {}) };
    s.history.push(out);
    if (s.history.length > 20) s.history.splice(0, s.history.length - 20);
    recordRound(
      (s.season ??= newSeason()),
      { id: s.round.id, agents: st.map((x) => ({ id: x.id, name: x.name, color: x.color, ret: x.ret })), winners: tied.map((x) => x.id) },
      s.closedAt,
      s.closedFair ?? null,
    );
  }
  for (const b of Object.values(s.bettors)) {
    if (b.round !== s.round.id) continue;
    if (b.spent > 0) b.played = (b.played ?? 0) + 1;
    b.won = Math.floor(tied.reduce((a, x) => a + (b.shares[x.id] ?? 0) / tied.length, 0));
    b.points += b.won;
  }
  // Props: each agent's "in profit" market pays YES or NO on its final equity.
  const finalEq = Object.fromEntries(st.map((x) => [x.id, x.equity]));
  for (const b of Object.values(s.bettors)) {
    if (b.round !== s.round.id) continue;
    let won = 0;
    for (const [key, sh] of Object.entries(b.shares)) {
      const m = /^p(y|n):(.+)$/.exec(key);
      if (!m || !(m[2]! in finalEq)) continue;
      const up = finalEq[m[2]!]! > START_CASH + 0.005;
      if ((m[1] === "y") === up) won += sh;
    }
    b.won += Math.floor(won);
    b.points += Math.floor(won);
  }
  const f = freshRound(s.round.id + 1, now, roster(s));
  s.round = f.round;
  s.pool = f.pool;
  s.odds = f.odds;
  s.props = f.props;
  s.propFair = f.propFair;
  s.closedAt = null;
  s.closedFair = null;
  s.claude.lastStep = 0;
  for (const b of Object.values(s.bettors)) {
    if (b.round !== s.round.id) {
      b.round = s.round.id;
      b.shares = {};
      b.spent = 0;
    }
    const floor = s.league ? Math.max(20, Math.round(s.league.start / 5)) : BAILOUT;
    if (b.points < floor) b.points = floor;
  }
  return out;
}

export function bettingOpen(s: ArenaState, now: number): boolean {
  return now < s.round.end - CLOSE_BEFORE_MS;
}

/** Advance the arena to `now`: settle a finished round, step the engine, refresh the fair odds. */
export function advance(s: ArenaState, tape: Tape, now: number): { stepped: boolean; settled: Settled | null } {
  let settled: Settled | null = null;
  if (now >= s.round.end) settled = settleRound(s, tape, now);
  const stepped = stepRound(s.round, tape, now);
  if (stepped) {
    const left = Math.max(0, (s.round.end - now) / 60_000);
    const st = standings(s.round, tape);
    const sim = simulate(st.map((x) => ({ id: x.id, equity: x.equity, weights: x.weights })), tape, left, 2000, hashStr(`${s.round.id}:${s.round.step}`), START_CASH);
    s.odds = sim.win;
    s.propFair = sim.profit;
    if (!bettingOpen(s, now) && !s.closedAt) {
      s.closedAt = prices(s.pool);
      s.closedFair = { ...s.odds };
    }
  }
  return { stepped, settled };
}

function bettorFor(s: ArenaState, token: string | null, name?: unknown): Bettor | null {
  if (!token || token.length < 16 || token.length > 80) return null;
  let b = s.bettors[token];
  if (!b) {
    if (Object.keys(s.bettors).length >= (s.league ? MAX_LEAGUE_MEMBERS : 500)) {
      // Forget the quietest bettor (fewest points) to keep the record small.
      const [k] = Object.entries(s.bettors).sort((x, y) => x[1].points - y[1].points)[0]!;
      delete s.bettors[k];
    }
    b = { pid: hashStr(token).toString(36), name: cleanName(name) || "Guest", points: s.league?.start ?? START_POINTS, round: s.round.id, shares: {}, spent: 0, won: 0, played: 0 };
    s.bettors[token] = b;
  } else if (typeof name === "string" && cleanName(name)) b.name = cleanName(name);
  if (b.round !== s.round.id) {
    b.round = s.round.id;
    b.shares = {};
    b.spent = 0;
  }
  return b;
}

/** Bet `points` on an agent finishing the round on top. Returns the shares bought. */
export type BetKind = "win" | "profit" | "loss";

/**
 * Bet `points` on an agent: "win" (finishes the round on top), "profit" (finishes above $10,000) or "loss" (does
 * not). Returns the shares bought; each pays 1 point if it comes true.
 */
export function placeBet(s: ArenaState, token: string | null, name: unknown, agent: unknown, points: unknown, now: number, kind: unknown = "win"): number {
  const b = bettorFor(s, token, name);
  if (!b) throw new ApiError(400, "Open the arena page to get your points first");
  if (!bettingOpen(s, now)) throw new ApiError(400, "Betting is closed for this round. The next one starts soon");
  const id = String(agent ?? "");
  if (!(id in s.pool.q)) throw new ApiError(400, "No such agent in this round");
  const k: BetKind = kind === "profit" || kind === "loss" ? kind : "win";
  const pts = Math.floor(Number(points));
  if (!Number.isFinite(pts) || pts < 1) throw new ApiError(400, "Bet at least 1 point");
  if (pts > b.points) throw new ApiError(400, `You have ${b.points} points`);
  let sh: number;
  let key: string;
  if (k === "win") {
    sh = buy(s.pool, id, pts);
    key = id;
  } else {
    const pool = ((s.props ??= {})[id] ??= openPool({ yes: 0.5, no: 0.5 }, PROP_B));
    sh = buy(pool, k === "profit" ? "yes" : "no", pts);
    key = `${k === "profit" ? "py" : "pn"}:${id}`;
  }
  if (sh <= 0) throw new ApiError(400, "That bet did not go through");
  b.points -= pts;
  b.spent += pts;
  b.shares[key] = (b.shares[key] ?? 0) + sh;
  return sh;
}

/** The pool and outcome a bet key trades in: "<agent>" is the winner market, "py:<agent>" / "pn:<agent>" its prop. */
function poolOf(s: ArenaState, key: string): { pool: Pool; id: string } | null {
  const m = /^p(y|n):(.+)$/.exec(key);
  if (!m) return key in s.pool.q ? { pool: s.pool, id: key } : null;
  const pool = s.props?.[m[2]!];
  return pool ? { pool, id: m[1] === "y" ? "yes" : "no" } : null;
}

/** What each of a bettor's holdings would pay if sold back to its market now (whole points, rounded down). */
export function cashValues(s: ArenaState, b: Bettor): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [key, sh] of Object.entries(b.shares)) {
    const at = sh > 0.01 ? poolOf(s, key) : null;
    if (at) out[key] = Math.floor(sellValue(at.pool, at.id, sh));
  }
  return out;
}

/**
 * Cash out: sell every share of one holding back to its market while betting is open, for the LMSR's price now.
 * Rounded down to whole points, so the house never pays a fraction it did not take in.
 */
export function cashOut(s: ArenaState, token: string | null, key: unknown, now: number): number {
  const b = token ? s.bettors[token] : undefined;
  if (!b || b.round !== s.round.id) throw new ApiError(400, "You have no bets in this round");
  if (!bettingOpen(s, now)) throw new ApiError(400, "Betting is closed: holdings now ride to the end of the round");
  const k = String(key ?? "");
  const sh = b.shares[k] ?? 0;
  const at = sh > 0.01 ? poolOf(s, k) : null;
  if (!at) throw new ApiError(400, "You hold no shares of that");
  const pts = Math.floor(sell(at.pool, at.id, sh));
  delete b.shares[k];
  b.points += pts;
  return pts;
}

const TAGS = ["crypto", "gold", "stock", "prediction", "all"];

/** Build an agent: an archetype, its knobs, a name, a persona, a universe. Joins the next round. */
export function addAgent(s: ArenaState, token: string | null, body: Record<string, unknown>): AgentSpec {
  if (!token || token.length < 16) throw new ApiError(400, "Open the arena page first");
  const archetype = String(body.archetype ?? "") as Archetype;
  if (!(archetype in ARCHETYPES) || archetype === "claude") throw new ApiError(400, "Pick a strategy");
  const name = String(body.name ?? "").replace(/[^\p{L}\p{N} .'&!?-]/gu, "").replace(/\s+/g, " ").trim().slice(0, 20);
  if (name.length < 2) throw new ApiError(400, "Give your agent a name (2 to 20 characters)");
  const taken = new Set([...HOUSE, CLAUDE_AGENT, ...s.customs.filter((c) => c.by !== token)].map((a) => a.name.toLowerCase()));
  if (taken.has(name.toLowerCase())) throw new ApiError(400, "That name is taken");
  const persona = String(body.persona ?? "").replace(/\s+/g, " ").trim().slice(0, 90) || ARCHETYPES[archetype].logic.split(".")[0]! + ".";
  const universeIn = Array.isArray(body.universe) ? body.universe.map(String) : ARCHETYPES[archetype].universe;
  const known = new Set([...TAGS, "BTC", "ETH", "SOL", "PAXG", "NVDA", "AAPL", "SPY"]);
  const universe = [...new Set(universeIn.filter((u) => known.has(u)))].slice(0, 8);
  if (!universe.length) throw new ApiError(400, "Pick at least one market for it to trade");
  const params = paramsOf({ archetype, params: (body.params ?? {}) as Record<string, number> } as AgentSpec);
  const mine = s.customs.filter((c) => c.by === token);
  // One builder keeps at most MAX_PER_BUILDER agents: a new one replaces their oldest.
  if (mine.length >= MAX_PER_BUILDER) s.customs = s.customs.filter((c) => c !== mine[0]);
  if (s.customs.length >= MAX_CUSTOM) s.customs.shift();
  const color = typeof body.color === "string" && COLORS.includes(body.color) ? body.color : COLORS[hashStr(name) % COLORS.length]!;
  const spec: AgentSpec = { id: `u-${hashStr(`${token}:${name}`).toString(36)}`, name, archetype, params, persona, color, universe, custom: true, by: token };
  s.customs = s.customs.filter((c) => c.id !== spec.id);
  s.customs.push(spec);
  return spec;
}

// ---------------------------------------------------------------- the page's view

function publicSpec(a: AgentSpec) {
  const info = ARCHETYPES[a.archetype];
  return {
    id: a.id, name: a.name, color: a.color, persona: a.persona, archetype: a.archetype, style: info.label, logic: info.logic, formula: info.formula,
    params: Object.entries(paramsOf(a)).map(([k, v]) => ({ key: k, label: info.params[k]?.label ?? k, value: v })),
    universe: a.universe, custom: !!a.custom,
  };
}

export function view(s: ArenaState, tape: Tape, now: number, token: string | null, notes: string[] = []) {
  const st = standings(s.round, tape);
  const px = prices(s.pool);
  const me = token ? s.bettors[token] ?? null : null;
  const ret1h = (a: Tape["assets"][string]) => {
    const p = a.px;
    return p.length > 60 ? p[p.length - 1]! / p[p.length - 61]! - 1 : p.length > 1 ? p[p.length - 1]! / p[0]! - 1 : 0;
  };
  return {
    now,
    round: { id: s.round.id, start: s.round.start, end: s.round.end, step: s.round.step, open: bettingOpen(s, now), closesAt: s.round.end - CLOSE_BEFORE_MS, len: ROUND_MS, stepMs: STEP_MS },
    tape: Object.values(tape.assets).map((a) => ({
      id: a.id, label: a.label, kind: a.kind, source: a.source, last: last(a), chg: ret1h(a),
      spark: downsample(a.px.slice(-120), 60).map((x) => Math.round(x * 1e6) / 1e6),
    })),
    agents: st.map((x, i) => {
      const run = s.round.runs[x.id]!;
      return {
        ...publicSpec(run.spec),
        rank: i + 1,
        mine: !!token && run.spec.by === token,
        equity: Math.round(x.equity * 100) / 100,
        ret: x.ret,
        // An annualised Sharpe from a handful of points is noise: none until about three minutes of steps.
        sharpe: run.eq.length >= 20 ? x.stats.sharpe : null,
        maxDd: x.stats.maxDd,
        hit: x.stats.hit,
        trades: run.nTrades,
        weights: Object.fromEntries(Object.entries(x.weights).filter(([, w]) => Math.abs(w) > 0.005).map(([k, w]) => [k, Math.round(w * 1000) / 1000])),
        why: run.why,
        whyAt: run.whyAt,
        curve: downsample(run.eq, 90),
        recent: run.trades.slice(-8).reverse().map((t) => ({ t: t.t, asset: tape.assets[t.asset]?.label ?? t.asset, side: t.side, px: t.px, notional: Math.round(t.qty * t.px), why: t.why })),
        price: px[x.id] ?? null,
        fair: s.odds[x.id] ?? null,
        /** "Finishes the round in profit?": the prop market's YES price and the simulation's. */
        prop: { yes: s.props?.[x.id] ? prices(s.props[x.id]!).yes ?? null : null, fair: s.propFair?.[x.id] ?? null },
      };
    }),
    market: { b: s.pool.b, propB: PROP_B, open: bettingOpen(s, now) },
    me: me ? { pid: me.pid, name: me.name, points: me.points, shares: me.round === s.round.id ? me.shares : {}, value: me.round === s.round.id ? cashValues(s, me) : {}, spent: me.spent, won: me.won } : null,
    bettors: Object.values(s.bettors).sort((a, b) => b.points - a.points).slice(0, s.league ? 50 : 8).map((b) => ({ pid: b.pid, name: b.name, points: b.points, won: b.won, played: b.played ?? 0 })),
    league: s.league ? { code: s.league.code, name: s.league.name, start: s.league.start, members: Object.keys(s.bettors).length, created: s.league.created, mine: !!token && hashStr(token).toString(36) === s.league.owner } : null,
    history: s.history.slice(-8).reverse(),
    season: s.season ? { agents: careerRows(s.season), calib: calibView(s.season.calib) } : { agents: [], calib: calibView(newSeason().calib) },
    notes: [...new Set([...notes, ...s.notes])].slice(0, 3),
    builder: {
      archetypes: (Object.keys(ARCHETYPES) as Archetype[]).filter((k) => k !== "claude").map((k) => ({ key: k, label: ARCHETYPES[k].label, logic: ARCHETYPES[k].logic, formula: ARCHETYPES[k].formula, universe: ARCHETYPES[k].universe, params: Object.entries(ARCHETYPES[k].params).map(([key, p]) => ({ key, ...p })) })),
      markets: [...TAGS, ...Object.keys(tape.assets).filter((id) => !id.startsWith("P:"))],
      colors: COLORS,
      mine: token ? s.customs.filter((c) => c.by === token).map((c) => c.name) : [],
      max: MAX_PER_BUILDER,
    },
    claude: aiEnabled(),
  };
}

// ---------------------------------------------------------------- entry points for the routes

export async function arenaNow(token: string | null, league: unknown = null): Promise<ReturnType<typeof view>> {
  const now = Date.now();
  const code = codeFrom(league);
  const peek = await load(now, code);
  const got = await getTape(now, peek.sampled);
  if (!got) throw new ApiError(503, "Live prices are unreachable right now. Try again in a minute");
  return withLock(lockOf(code), async () => {
    const s = await load(now, code);
    s.sampled = got.sampled;
    s.notes = got.notes;
    const { stepped, settled } = advance(s, got.tape, now);
    const fresh = !!token && !s.bettors[token];
    if (token) bettorFor(s, token);
    if (stepped || settled || fresh) await save(s);
    return view(s, got.tape, now, token, got.notes);
  });
}

export async function arenaBet(token: string | null, name: unknown, agent: unknown, points: unknown, kind: unknown = "win", league: unknown = null) {
  const now = Date.now();
  const code = codeFrom(league);
  const peek = await load(now, code);
  const got = await getTape(now, peek.sampled);
  if (!got) throw new ApiError(503, "Live prices are unreachable right now");
  return withLock(lockOf(code), async () => {
    const s = await load(now, code);
    advance(s, got.tape, now);
    const shares = placeBet(s, token, name, agent, points, now, kind);
    await save(s);
    return { shares, view: view(s, got.tape, now, token, got.notes) };
  });
}

export async function arenaSell(token: string | null, key: unknown, league: unknown = null) {
  const now = Date.now();
  const code = codeFrom(league);
  const peek = await load(now, code);
  const got = await getTape(now, peek.sampled);
  if (!got) throw new ApiError(503, "Live prices are unreachable right now");
  return withLock(lockOf(code), async () => {
    const s = await load(now, code);
    advance(s, got.tape, now);
    const points = cashOut(s, token, key, now);
    await save(s);
    return { points, view: view(s, got.tape, now, token, got.notes) };
  });
}

export async function arenaBuild(token: string | null, body: Record<string, unknown>) {
  const now = Date.now();
  const code = codeFrom(body.league);
  const peek = await load(now, code);
  const got = await getTape(now, peek.sampled);
  return withLock(lockOf(code), async () => {
    const s = await load(now, code);
    const spec = addAgent(s, token, body);
    await save(s);
    // Instant feedback: how this agent would have done over the last day, against the house.
    const bt = got ? backtest([spec, ...HOUSE], got.tape, { warm: 240, every: 5 }) : null;
    return { agent: publicSpec(spec), joins: s.round.id + 1, startsAt: s.round.end, backtest: bt ? { ...bt, rows: bt.rows.map((r) => ({ ...r, mine: r.id === spec.id })) } : null };
  });
}

/** The house's backtest over the last day of real prices, cached for ten minutes. */
export async function arenaBacktest() {
  const raw = await kvGet(BT_KEY);
  if (raw) {
    const kept = JSON.parse(raw) as { at: number; data: ReturnType<typeof backtest> & { luck?: Record<string, Luck & { adj: number }> } };
    if (Date.now() - kept.at < 10 * 60_000) return kept.data;
  }
  const now = Date.now();
  const s = await load(now);
  const got = await getTape(now, s.sampled);
  if (!got) throw new ApiError(503, "Live prices are unreachable right now");
  const specs = [...HOUSE, ...s.customs];
  const bt = backtest(specs, got.tape, { warm: 240, every: 5 });
  const tested = luckTest(bt.rows, specs, got.tape, { warm: 240, every: 5, n: 500 });
  const adj = holm(Object.fromEntries(Object.entries(tested).map(([id, l]) => [id, l.p])));
  const data = { ...bt, luck: Object.fromEntries(Object.entries(tested).map(([id, l]) => [id, { ...l, adj: adj[id]! }])) };
  await kvSet(BT_KEY, JSON.stringify({ at: now, data }), { px: 15 * 60_000 });
  return data;
}

/**
 * The builder's robustness map: the chosen archetype replayed over the last day on a grid of its two first knobs,
 * before it is sent in. Inputs are clamped exactly as a build would clamp them; results are cached ten minutes.
 */
export async function arenaSweep(body: Record<string, unknown>) {
  const archetype = String(body.archetype ?? "") as Archetype;
  if (!(archetype in ARCHETYPES) || archetype === "claude") throw new ApiError(400, "Pick a strategy");
  const universeIn = Array.isArray(body.universe) ? body.universe.map(String) : ARCHETYPES[archetype].universe;
  const known = new Set([...TAGS, "BTC", "ETH", "SOL", "PAXG", "NVDA", "AAPL", "SPY"]);
  const universe = [...new Set(universeIn.filter((u) => known.has(u)))].slice(0, 8).sort();
  if (!universe.length) throw new ApiError(400, "Pick at least one market for it to trade");
  const params = paramsOf({ archetype, params: (body.params ?? {}) as Record<string, number> } as AgentSpec);
  const key = `arena:sweep:v1:${hashStr(JSON.stringify([archetype, params, universe])).toString(36)}`;
  const cached = await kvGet(key);
  if (cached) return JSON.parse(cached) as NonNullable<ReturnType<typeof sweep>>;
  const now = Date.now();
  const s = await load(now);
  const got = await getTape(now, s.sampled);
  if (!got) throw new ApiError(503, "Live prices are unreachable right now");
  const spec: AgentSpec = { id: "sweep", name: "Sweep", archetype, params, persona: "", color: "#fff", universe, custom: true };
  const out = sweep(spec, got.tape, { warm: 240, every: 5, k: 5 });
  if (!out) throw new ApiError(400, "This strategy has no knobs to test, or there is not enough history yet");
  await kvSet(key, JSON.stringify(out), { px: 10 * 60_000 });
  return out;
}

export { START_CASH, statsOf };

/**
 * The Claude agent's turn to think (call after a response with next/server's after()): claimed under the arena lock
 * so only one request asks, asked outside it, and left in its memory for the engine's next step. A no-op when the AI
 * is off, Claude is not in this round, or it thought recently.
 */
export async function maybeClaudeThinks(caller: typeof askClaudeTrader = askClaudeTrader): Promise<void> {
  if (!aiEnabled()) return;
  const now = Date.now();
  const raw = await kvGet(TAPE_KEY);
  if (!raw) return;
  const { tape } = JSON.parse(raw) as { tape: Tape };
  const claim = await withLock("arena", async () => {
    const s = await load(now);
    const run = s.round.runs[CLAUDE_AGENT.id];
    if (!run || now > s.round.end) return null;
    if (s.round.step - s.claude.lastStep < CLAUDE_EVERY && s.claude.lastStep > 0) return null;
    if (now - s.claude.asking < 60_000) return null;
    s.claude.asking = now;
    await save(s);
    const st = standings(s.round, tape);
    return { round: s.round.id, step: s.round.step, view: { tape, equity: st.find((x) => x.id === CLAUDE_AGENT.id)?.equity ?? START_CASH, weights: st.find((x) => x.id === CLAUDE_AGENT.id)?.weights ?? {}, minutesLeft: (s.round.end - now) / 60_000, standings: st.map((x) => ({ name: x.name, ret: x.ret })) } };
  }).catch(() => null);
  if (!claim) return;
  const out = await caller(claim.view);
  await withLock("arena", async () => {
    const s = await load(Date.now());
    s.claude.asking = 0;
    if (s.round.id === claim.round && out) {
      const run = s.round.runs[CLAUDE_AGENT.id];
      if (run) run.memo.next = JSON.stringify(out);
      s.claude.lastStep = claim.step;
    }
    await save(s);
  }).catch(() => undefined);
}
