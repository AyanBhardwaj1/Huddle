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
import { flushLedger, journal, post, readLedger, statement, type Seal } from "./ledger";
import { type Entry } from "./ledger-core";
import { houseBook, payouts, riskOf, type RiskReport, type Slip } from "./risk";
import { LOT, MAX_LOTS, depth, match, newBook, routeBuy, routeSell, sideOf, type Book, type Fill, type Leg, type Order, type Route, type Side } from "./book";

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
  /** The exchange: resting limit orders and recent book trades (docs/prd/02-exchange.md). */
  book?: Book;
  /** The ledger (docs/prd/03-ledger.md): entries not yet flushed, the chain head and count, the latest seals. */
  jbuf?: Entry[];
  jhead?: string;
  jseq?: number;
  seals?: Seal[];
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
      if (s.v === 1) return openLedger(s, now);
    } catch {
      /* a broken record starts over */
    }
  }
  if (code) throw new ApiError(404, `No league ${code}. Check the code, or start a new league`);
  return initial(now);
}

/** An arena that predates the ledger opens it with one entry: every member's balance as it stands. */
export function openLedger(s: ArenaState, now: number): ArenaState {
  if (s.jseq !== undefined || !Object.keys(s.bettors).length) return s;
  const legs: [string, number][] = [];
  for (const [tok, b] of Object.entries(s.bettors)) {
    legs.push([`m:${b.pid}`, b.points]);
    const locked = (s.book?.orders ?? []).filter((o) => o.owner === tok && o.side === "bid").reduce((x, o) => x + o.left * o.px, 0);
    if (locked) legs.push([`m:${b.pid}:locked`, locked]);
  }
  post(s, "join", "opening balances (the ledger starts here)", now, legs);
  return s;
}

async function save(s: ArenaState): Promise<void> {
  // The ledger first, under the same lock: if the state write fails after it, the next write re-flushes nothing new.
  if (s.jbuf?.length) await flushLedger(s, Date.now());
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
  // Open orders go back to their owners before anything pays (a no-op if betting already closed them).
  cancelAll(s, now);
  if (s.book) s.book.tape = [];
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
  journal(s, "payout", `round ${s.round.id} settled: ${out?.name ?? "no winner"}`.slice(0, 120), now, () => payRound(s, st, tied));
  const f = freshRound(s.round.id + 1, now, roster(s));
  s.round = f.round;
  s.pool = f.pool;
  s.odds = f.odds;
  s.props = f.props;
  s.propFair = f.propFair;
  s.closedAt = null;
  s.closedFair = null;
  s.claude.lastStep = 0;
  const floor = s.league ? Math.max(20, Math.round(s.league.start / 5)) : BAILOUT;
  journal(s, "bailout", `round ${s.round.id} starts: anyone under ${floor} points is topped up`, now, () => {
    for (const b of Object.values(s.bettors)) {
      if (b.round !== s.round.id) {
        b.round = s.round.id;
        b.shares = {};
        b.spent = 0;
      }
      if (b.points < floor) b.points = floor;
    }
  });
  return out;
}

/** Pay a settled round: winner shares (split across a tie) and both sides of every prop. */
function payRound(s: ArenaState, st: ReturnType<typeof standings>, tied: ReturnType<typeof standings>) {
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
      cancelAll(s, now);
      s.closedAt = prices(s.pool);
      s.closedFair = { ...s.odds };
    }
  }
  return { stepped, settled };
}

function bettorFor(s: ArenaState, token: string | null, name?: unknown, now = Date.now()): Bettor | null {
  if (!token || token.length < 16 || token.length > 80) return null;
  let b = s.bettors[token];
  if (!b) {
    const start = s.league?.start ?? START_POINTS;
    b = journal(s, "join", `joined with ${start} points`, now, () => {
      if (Object.keys(s.bettors).length >= (s.league ? MAX_LEAGUE_MEMBERS : 500)) {
        // Forget the quietest bettor (fewest points) to keep the record small (journaled: their points go back).
        const [k] = Object.entries(s.bettors).sort((x, y) => x[1].points - y[1].points)[0]!;
        delete s.bettors[k];
        if (s.book) s.book.orders = s.book.orders.filter((o) => o.owner !== k);
      }
      const nb: Bettor = { pid: hashStr(token).toString(36), name: cleanName(name) || "Guest", points: start, round: s.round.id, shares: {}, spent: 0, won: 0, played: 0 };
      s.bettors[token] = nb;
      return nb;
    });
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
  bettorFor(s, token, name, now);
  return journal(
    s,
    "bet",
    (sh) => {
      const r = lastRoute;
      const k = kind === "profit" ? "ends in profit" : kind === "loss" ? "ends flat or down" : "wins";
      return `${r?.used ?? Math.floor(Number(points))} points on ${nameOf(s, String(agent))} ${k}: ${Math.floor(sh)} shares${r && r.legs.some((l) => l.src === "book") ? ` (${r.legs.filter((l) => l.src === "book").reduce((a, l) => a + (l.src === "book" ? l.lots : 0), 0)} lots from the book)` : ""}`;
    },
    now,
    () => placeBetRaw(s, token, name, agent, points, now, kind),
  );
}

function placeBetRaw(s: ArenaState, token: string | null, name: unknown, agent: unknown, points: unknown, now: number, kind: unknown): number {
  const b = bettorFor(s, token, name, now);
  if (!b) throw new ApiError(400, "Open the arena page to get your points first");
  if (!bettingOpen(s, now)) throw new ApiError(400, "Betting is closed for this round. The next one starts soon");
  const id = String(agent ?? "");
  if (!(id in s.pool.q)) throw new ApiError(400, "No such agent in this round");
  const k: BetKind = kind === "profit" || kind === "loss" ? kind : "win";
  const pts = Math.floor(Number(points));
  if (!Number.isFinite(pts) || pts < 1) throw new ApiError(400, "Bet at least 1 point");
  if (pts > b.points) throw new ApiError(400, `You have ${b.points} points`);
  const key = k === "win" ? id : `${k === "profit" ? "py" : "pn"}:${id}`;
  if (k !== "win") (s.props ??= {})[id] ??= openPool({ yes: 0.5, no: 0.5 }, PROP_B);
  const at = poolOf(s, key)!;
  // Smart routing: the book's asks where they are cheaper than the market maker, the market maker elsewhere.
  const route = routeBuy(at.pool, at.id, sideOf(bookOf(s), key, "ask", token!), pts);
  const sh = execBuy(s, token!, b, key, at, route.legs, now);
  if (sh <= 0) throw new ApiError(400, "That bet did not go through");
  b.points -= route.used;
  b.spent += route.used;
  b.shares[key] = (b.shares[key] ?? 0) + sh;
  lastRoute = { ...route, total: sh };
  return sh;
}

const nameOf = (s: ArenaState, id: string) => s.round.runs[id]?.spec.name ?? id;
/** "Trend Rider wins" / "Trend Rider in profit" / "Trend Rider flat or down" for a bet key. */
function labelOf(s: ArenaState, key: string): string {
  const m = /^p(y|n):(.+)$/.exec(key);
  return m ? `${nameOf(s, m[2]!)} ${m[1] === "y" ? "in profit" : "flat or down"}` : `${nameOf(s, key)} wins`;
}

/** The route of the last placeBet or cashOut (for the response; the state never holds it). */
let lastRoute: Route | null = null;
export const takeRoute = (): Route | null => {
  const r = lastRoute;
  lastRoute = null;
  return r;
};

function bookOf(s: ArenaState): Book {
  return (s.book ??= newBook());
}

function tapeFill(s: ArenaState, f: Fill) {
  const bk = bookOf(s);
  bk.tape.push(f);
  if (bk.tape.length > 40) bk.tape.splice(0, bk.tape.length - 40);
}

/** Run a buy route: take each ask leg from its order (paying its owner), buy the rest from the market maker. */
function execBuy(s: ArenaState, token: string, b: Bettor, key: string, at: { pool: Pool; id: string }, legs: Leg[], now: number): number {
  let sh = 0;
  for (const l of legs) {
    if (l.src === "amm") sh += buy(at.pool, at.id, l.points);
    else {
      const o = bookOf(s).orders.find((x) => x.id === l.order)!;
      o.left -= l.lots;
      const seller = s.bettors[o.owner];
      if (seller) seller.points += l.lots * o.px;
      sh += l.lots * LOT;
      tapeFill(s, { key, px: o.px, lots: l.lots, buyer: token, seller: o.owner, buyerName: b.name, sellerName: o.name, maker: "ask", t: now });
    }
  }
  bookOf(s).orders = bookOf(s).orders.filter((o) => o.left > 0);
  return sh;
}

// ---------------------------------------------------------------- limit orders

export const MAX_ORDERS_EACH = 20;
export const MAX_ORDERS = 400;

/**
 * A limit order: `lots` lots of `key` at `px` points a lot. A bid locks lots × px points; an ask locks the
 * lots × LOT shares it sells. It trades at once against crossing orders (at their price, best and oldest first,
 * never against your own), and the rest rests. Returns the order as it stands and its fills.
 */
export function placeOrder(s: ArenaState, token: string | null, body: Record<string, unknown>, now: number): { order: Order | null; fills: Fill[] } {
  bettorFor(s, token, body.name, now);
  return journal(
    s,
    "order",
    (r) => {
      const filled = r.fills.reduce((a, f) => a + f.lots, 0);
      const n = Number(body.lots);
      return `${body.side === "ask" ? "ask" : "bid"} ${n} lot${n === 1 ? "" : "s"} of ${labelOf(s, String(body.key))} at ${Number(body.px)}: ${filled} filled${r.order ? `, ${r.order.left} resting` : ""}`;
    },
    now,
    () => placeOrderRaw(s, token, body, now),
  );
}

function placeOrderRaw(s: ArenaState, token: string | null, body: Record<string, unknown>, now: number): { order: Order | null; fills: Fill[] } {
  const b = bettorFor(s, token, body.name, now);
  if (!b) throw new ApiError(400, "Open the arena page to get your points first");
  if (!bettingOpen(s, now)) throw new ApiError(400, "Betting is closed for this round. The next one starts soon");
  const key = String(body.key ?? "");
  const m = /^p(y|n):(.+)$/.exec(key);
  if (m && m[2]! in s.pool.q) (s.props ??= {})[m[2]!] ??= openPool({ yes: 0.5, no: 0.5 }, PROP_B);
  if (!poolOf(s, key)) throw new ApiError(400, "No such market in this round");
  const side: Side = body.side === "ask" ? "ask" : body.side === "bid" ? "bid" : (() => { throw new ApiError(400, "Side must be bid or ask"); })();
  const px = Number(body.px);
  const lots = Number(body.lots);
  if (!Number.isInteger(px) || px < 1 || px > 99) throw new ApiError(400, "Price must be 1 to 99 points a lot");
  if (!Number.isInteger(lots) || lots < 1 || lots > MAX_LOTS) throw new ApiError(400, `Lots must be 1 to ${MAX_LOTS}`);
  const bk = bookOf(s);
  if (bk.orders.filter((o) => o.owner === token).length >= MAX_ORDERS_EACH) throw new ApiError(400, `You have ${MAX_ORDERS_EACH} open orders: cancel one first`);
  if (bk.orders.length >= MAX_ORDERS) throw new ApiError(400, "The book is full this round");
  if (side === "bid") {
    if (lots * px > b.points) throw new ApiError(400, `That bid locks ${lots * px} points; you have ${b.points}`);
    b.points -= lots * px;
    b.spent += lots * px;
  } else {
    const have = b.shares[key] ?? 0;
    if (lots * LOT > have + 1e-9) throw new ApiError(400, `You hold ${Math.floor(have)} shares: ${Math.floor(have / LOT)} lot${Math.floor(have / LOT) === 1 ? "" : "s"} to sell`);
    b.shares[key] = have - lots * LOT;
    if (b.shares[key]! < 1e-9) delete b.shares[key];
  }
  const o: Order = { id: ++bk.seq, key, side, px, lots, left: lots, owner: token!, name: b.name, t: now };
  const fills = match(bk, o);
  for (const f of fills) {
    const buyer = s.bettors[f.buyer];
    const seller = s.bettors[f.seller];
    if (buyer) buyer.shares[key] = (buyer.shares[key] ?? 0) + f.lots * LOT;
    if (seller) seller.points += f.lots * f.px;
    // An incoming bid locked its own price; it traded at the (lower or equal) resting price.
    if (side === "bid" && buyer) buyer.points += f.lots * (px - f.px);
    tapeFill(s, f);
  }
  return { order: o.left > 0 ? o : null, fills };
}

function refund(s: ArenaState, o: Order) {
  const b = s.bettors[o.owner];
  if (!b) return;
  if (o.side === "bid") b.points += o.left * o.px;
  else b.shares[o.key] = (b.shares[o.key] ?? 0) + o.left * LOT;
}

export function cancelOrder(s: ArenaState, token: string | null, id: unknown, now = Date.now()): Order {
  const bk = bookOf(s);
  const o = bk.orders.find((x) => x.id === Number(id) && x.owner === token);
  if (!o) throw new ApiError(404, "No such open order");
  return journal(s, "cancel", `cancelled ${o.side === "bid" ? "bid" : "ask"} #${o.id}: ${o.left} lot${o.left === 1 ? "" : "s"} of ${labelOf(s, o.key)} at ${o.px}`, now, () => {
    refund(s, o);
    bk.orders = bk.orders.filter((x) => x !== o);
    return o;
  });
}

/** Cancel every open order and give back what it locked (betting close and settlement). */
export function cancelAll(s: ArenaState, now = Date.now()) {
  if (!s.book?.orders.length) return;
  journal(s, "cancel", `betting closed: ${s.book.orders.length} open order${s.book.orders.length === 1 ? "" : "s"} returned`, now, () => {
    for (const o of s.book!.orders) refund(s, o);
    s.book!.orders = [];
  });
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
    if (at) out[key] = routeSell(at.pool, at.id, s.book ? sideOf(s.book, key, "bid", tokenOf(s, b)) : [], sh).total;
  }
  return out;
}

const tokenOf = (s: ArenaState, b: Bettor) => Object.keys(s.bettors).find((k) => s.bettors[k] === b);

/**
 * Cash out: sell every share of one holding back to its market while betting is open, for the LMSR's price now.
 * Rounded down to whole points, so the house never pays a fraction it did not take in.
 */
export function cashOut(s: ArenaState, token: string | null, key: unknown, now: number): number {
  return journal(s, "cashout", (pts) => `cashed out ${labelOf(s, String(key))} for ${pts} points`, now, () => cashOutRaw(s, token, key, now));
}

function cashOutRaw(s: ArenaState, token: string | null, key: unknown, now: number): number {
  const b = token ? s.bettors[token] : undefined;
  if (!b || b.round !== s.round.id) throw new ApiError(400, "You have no bets in this round");
  if (!bettingOpen(s, now)) throw new ApiError(400, "Betting is closed: holdings now ride to the end of the round");
  const k = String(key ?? "");
  const sh = b.shares[k] ?? 0;
  const at = sh > 0.01 ? poolOf(s, k) : null;
  if (!at) throw new ApiError(400, "You hold no shares of that");
  // Smart routing again: bids that pay more than the market maker take whole lots, the market maker the rest.
  const route = routeSell(at.pool, at.id, sideOf(bookOf(s), k, "bid", token!), sh);
  let book = 0;
  let amm = 0;
  for (const l of route.legs) {
    if (l.src === "amm") amm += sell(at.pool, at.id, l.shares);
    else {
      const o = bookOf(s).orders.find((x) => x.id === l.order)!;
      o.left -= l.lots;
      const buyer = s.bettors[o.owner];
      if (buyer) buyer.shares[k] = (buyer.shares[k] ?? 0) + l.lots * LOT;
      book += l.lots * o.px;
      tapeFill(s, { key: k, px: o.px, lots: l.lots, buyer: o.owner, seller: token!, buyerName: o.name, sellerName: b.name, maker: "bid", t: now });
    }
  }
  bookOf(s).orders = bookOf(s).orders.filter((o) => o.left > 0);
  const pts = book + Math.floor(amm);
  delete b.shares[k];
  b.points += pts;
  lastRoute = { ...route, total: pts };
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
    me: me ? { pid: me.pid, name: me.name, points: me.points, shares: me.round === s.round.id ? me.shares : {}, value: me.round === s.round.id ? cashValues(s, me) : {}, spent: me.spent, won: me.won, orders: (s.book?.orders ?? []).filter((o) => o.owner === token).map((o) => ({ id: o.id, key: o.key, side: o.side, px: o.px, lots: o.lots, left: o.left })), locked: (s.book?.orders ?? []).filter((o) => o.owner === token && o.side === "bid").reduce((a, o) => a + o.left * o.px, 0) } : null,
    book: Object.fromEntries([...new Set((s.book?.orders ?? []).map((o) => o.key))].map((k) => [k, depth(s.book!, k)])),
    house: houseView(s),
    seals: (s.seals ?? []).slice(-3).reverse().map((x) => ({ round: x.round, root: x.root, count: x.count })),
    trades: (s.book?.tape ?? []).slice(-12).reverse().map((f) => ({ key: f.key, px: f.px, lots: f.lots, buyer: f.buyerName, seller: f.sellerName, t: f.t, mine: !!token && (f.buyer === token || f.seller === token) })),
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
    if (token) bettorFor(s, token, undefined, now);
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
    const route = takeRoute();
    await save(s);
    return { shares, route: route && routeSummary(route), view: view(s, got.tape, now, token, got.notes) };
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
    const route = takeRoute();
    await save(s);
    return { points, route: route && routeSummary(route), view: view(s, got.tape, now, token, got.notes) };
  });
}

/** Where a routed bet or cash-out went: points or shares through the book and the market maker, and the gain. */
function routeSummary(r: Route) {
  const book = r.legs.filter((l) => l.src === "book");
  const amm = r.legs.filter((l) => l.src === "amm");
  return {
    total: r.total,
    ammOnly: r.ammOnly,
    gain: r.total - r.ammOnly,
    book: { lots: book.reduce((a, l) => a + (l.src === "book" ? l.lots : 0), 0), points: book.reduce((a, l) => a + l.points, 0) },
    amm: { points: Math.round(amm.reduce((a, l) => a + l.points, 0) * 100) / 100, shares: Math.round(amm.reduce((a, l) => a + l.shares, 0) * 100) / 100 },
  };
}

/** The market maker's book on the winner market (docs/prd/05-risk.md), whole points. */
function houseView(s: ArenaState) {
  const ids = Object.keys(s.pool.q);
  const h = houseBook(s.pool, Object.fromEntries(ids.map((id) => [id, 1 / ids.length])), s.odds);
  return { ifWins: Object.fromEntries(ids.map((id) => [id, Math.round(h.ifWins[id]!)])), worst: Math.round(h.worst), worstId: h.worstId, best: Math.round(h.best), expected: Math.round(h.expected), bound: Math.round(h.bound), collected: Math.round(h.collected) };
}

export const RISK_SIMS = 1500;

/**
 * Risk of a slip in this round's remaining minutes (docs/prd/05-risk.md), measured against `basis` (what cashing
 * the slip out gets now), for the slip as it is and, optionally, with one more routed bet.
 */
export function slipRisk(s: ArenaState, tape: Tape, now: number, slip: Slip, basis: number, extra?: { key: string; shares: number; points: number }): { before: RiskReport; after: RiskReport | null; minutes: number; sims: number } {
  const st = standings(s.round, tape);
  const minutes = Math.max(0, (s.round.end - now) / 60_000);
  const after = extra ? { ...slip, [extra.key]: (slip[extra.key] ?? 0) + extra.shares } : null;
  const [p0, p1] = payouts(st.map((x) => ({ id: x.id, equity: x.equity, weights: x.weights })), tape, minutes, after ? [slip, after] : [slip], RISK_SIMS, hashStr(`risk:${s.round.id}:${s.round.step}`), START_CASH);
  return { before: riskOf(p0!, basis), after: after ? riskOf(p1!, basis + extra!.points) : null, minutes, sims: RISK_SIMS };
}

/** POST /api/arena/risk: your slip's risk, and with {key, points} the same with that bet added via a dry-run route. */
export async function arenaRisk(token: string | null, body: Record<string, unknown>) {
  const now = Date.now();
  const code = codeFrom(body.league);
  const s = await load(now, code);
  const got = await getTape(now, s.sampled);
  if (!got) throw new ApiError(503, "Live prices are unreachable right now. Try again in a minute");
  const b = token ? s.bettors[token] : undefined;
  const slip: Slip = b && b.round === s.round.id ? Object.fromEntries(Object.entries(b.shares).filter(([, x]) => x > 0.01)) : {};
  const values = b && b.round === s.round.id ? cashValues(s, b) : {};
  const basis = Object.values(values).reduce((a, x) => a + x, 0);
  let extra: { key: string; shares: number; points: number } | undefined;
  if (body.key !== undefined) {
    const key = String(body.key);
    const pts = Math.floor(Number(body.points));
    if (!Number.isFinite(pts) || pts < 1 || pts > 100_000) throw new ApiError(400, "Points must be a whole number from 1");
    const m = /^p(y|n):(.+)$/.exec(key);
    const agent = m ? m[2]! : key;
    if (!(agent in s.pool.q)) throw new ApiError(400, "No such agent in this round");
    // A dry run of the smart router on the book as it stands (a prop's pool opens at a coin flip if nobody has bet it).
    const at = poolOf(s, key) ?? { pool: openPool({ yes: 0.5, no: 0.5 }, PROP_B), id: m![1] === "y" ? "yes" : "no" };
    const r = routeBuy(at.pool, at.id, sideOf(bookOf(s), key, "ask", token ?? undefined), pts);
    extra = { key, shares: r.total, points: r.used };
  }
  return { ...slipRisk(s, got.tape, now, slip, basis, extra), house: houseView(s), round: s.round.id };
}

/** A member's ledger statement (docs/prd/03-ledger.md): entries, running balances, seals and Merkle proofs. */
export async function arenaStatement(token: string | null, league: unknown) {
  const now = Date.now();
  const code = codeFrom(league);
  const s = await load(now, code);
  const b = token ? s.bettors[token] : undefined;
  if (!b) throw new ApiError(404, "You have no points here yet: open the arena first");
  const st = await readLedger(s);
  return { ...statement(st, b.pid), name: b.name, points: b.points, locked: (s.book?.orders ?? []).filter((o) => o.owner === token && o.side === "bid").reduce((a, o) => a + o.left * o.px, 0), league: s.league?.code ?? null };
}

export async function arenaOrder(token: string | null, body: Record<string, unknown>) {
  return arenaWrite(body.league, (s, now) => placeOrder(s, token, body, now), token);
}

export async function arenaCancel(token: string | null, body: Record<string, unknown>) {
  return arenaWrite(body.league, (s) => ({ order: cancelOrder(s, token, body.id) }), token);
}

/** Load, advance, change, save, and return the change with the viewer's new view: one write under the lock. */
async function arenaWrite<T>(league: unknown, fn: (s: ArenaState, now: number) => T, token: string | null) {
  const now = Date.now();
  const code = codeFrom(league);
  const peek = await load(now, code);
  const got = await getTape(now, peek.sampled);
  if (!got) throw new ApiError(503, "Live prices are unreachable right now");
  return withLock(lockOf(code), async () => {
    const s = await load(now, code);
    advance(s, got.tape, now);
    const out = fn(s, now);
    await save(s);
    const strip = (o: unknown) => (o && typeof o === "object" && "owner" in o ? { ...(o as Order), owner: undefined } : o);
    return { ...(out as object), ...(out && typeof out === "object" && "order" in out ? { order: strip((out as { order: unknown }).order) } : {}), ...(out && typeof out === "object" && "fills" in out ? { fills: (out as { fills: Fill[] }).fills.map((f) => ({ key: f.key, px: f.px, lots: f.lots, buyer: f.buyerName, seller: f.sellerName })) } : {}), view: view(s, got.tape, now, token, got.notes) };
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
