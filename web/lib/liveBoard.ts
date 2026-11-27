// The live board's data, shared by GET /api/live, the /live page and the box's "Live pick" call:
// Gemini's live sports moneylines (lib/gemini.ts), ESPN's live score and clock (lib/espn.ts), and the
// micromarkets the scoring models derive from them (lib/micro/derive.ts).
import { DISCOVERY_LEAGUES, discoverMarkets, fetchMoneyline, fetchTotals, type DiscoveredGame } from "./gemini";
import { findGame, scoreboard, ESPN_PATH, type LiveState } from "./espn";
import { deriveInPlay, deriveMicros, type LegRule, fitGoals, fitTotal, goalsMicros, ladderBody, questionFor, totalsMicros, whereLine, type Derived } from "./micro/derive";
import { kvGet, kvSet } from "./store";
export { questionFor };

/** Leagues whose totals are points (football, basketball): their total ladder prices the points moments. */
const POINTS_SPORT = new Set(["NFL", "NCAAF", "NBA", "NCAAM"]);
/** Leagues whose totals are goals (soccer, hockey): their ladder is fitted as a Poisson count. */
const GOALS_SPORT = new Set(["EPL", "MLS", "UCL", "NHL"]);

/** How many games in progress get a fresh moneyline per board (busiest first). */
const FRESH_IN_PLAY = 12;

export const LIVE_DEFAULT_LEAGUES = DISCOVERY_LEAGUES.filter((l) => l !== "MLB");

export interface LiveGame {
  id: string;
  league: string;
  title: string;
  startTime: string | null;
  /** In progress right now (ESPN), not just trading today. */
  live: boolean;
  url: string | null;
  volume: number | null;
  home: { code: string; name: string; prob: number | null; short: string };
  away: { code: string; name: string; prob: number | null; short: string };
  draw: number | null;
  score: { home: number; away: number; display: string; state: string; period?: number; homeColor?: string; awayColor?: string; lines?: { home: number[]; away: number[] } } | null;
  derived: Derived | null;
  /** The market's total, fitted from its ladder: points (mean, sd of the final total) or goals (expected still to come). */
  total?: { kind: "points"; mu: number; sigma: number } | { kind: "goals"; lambda: number; scored: number } | null;
}

export interface LiveBoard {
  asOf: string;
  /** When the scores were read (ESPN, at the board's build); asOf is Gemini's discovery time, which is cached. */
  scoresAt?: string;
  live: boolean;
  source: string;
  note: string;
  leagues: string[];
  games: LiveGame[];
}

export async function liveBoard(opts: { leagues?: string[]; limit?: number } = {}): Promise<LiveBoard> {
  const d = await discoverMarkets({ leagues: opts.leagues?.length ? opts.leagues : [...LIVE_DEFAULT_LEAGUES] });
  const present = [...new Set(d.games.map((g) => g.league))].filter((l) => ESPN_PATH[l]);
  const boards: Record<string, LiveState[]> = Object.fromEntries(await Promise.all(present.map(async (l) => [l, await scoreboard(l)] as const)));
  // Games in progress move fast: re-read the busiest ones' moneylines from their event pages (20 s cache), so
  // in-play pricing is never two minutes behind the market.
  const priced = d.games.filter((g) => g.home && g.away && (g.home.prob !== null || g.away.prob !== null));
  const inPlay = priced
    .filter((g) => findGame(boards[g.league] ?? [], g.home!, g.away!)?.state === "in")
    .sort((a, b) => (b.volume ?? 0) - (a.volume ?? 0))
    .slice(0, FRESH_IN_PLAY);
  const [mlList, totList] = await Promise.all([
    Promise.all(inPlay.map(async (g) => [g.base, await fetchMoneyline(g.base, { timeoutMs: 4000 }).catch(() => null)] as const)),
    // Football and basketball: the live total-points ladder prices the points moments.
    Promise.all(inPlay.filter((g) => POINTS_SPORT.has(g.league) || GOALS_SPORT.has(g.league)).map(async (g) => [g.base, await fetchTotals(g.base, { timeoutMs: 4000 }).catch(() => null)] as const)),
  ]);
  const fresh = new Map(mlList.filter((x): x is readonly [string, Record<string, number>] => !!x[1]));
  const totals = new Map(totList.filter((x): x is readonly [string, { line: number; p: number }[]] => !!x[1]));
  const games = priced
    .map((g) => {
      const ml = fresh.get(g.base);
      if (!ml) return g;
      const h = ml[g.home!.code.toUpperCase()];
      const a = ml[g.away!.code.toUpperCase()];
      return { ...g, home: { ...g.home!, prob: h ?? g.home!.prob }, away: { ...g.away!, prob: a ?? g.away!.prob }, draw: ml.D ?? g.draw };
    })
    .map((g) => toLiveGame(g, boards[g.league] ?? [], totals.get(g.base) ?? null))
    // In progress first, then the busiest markets, then the soonest.
    .sort((a, b) => Number(b.live) - Number(a.live) || (b.volume ?? 0) - (a.volume ?? 0) || (a.startTime ?? "").localeCompare(b.startTime ?? ""))
    .slice(0, opts.limit ?? 48);
  return { asOf: d.asOf, scoresAt: new Date().toISOString(), live: d.live, source: d.source, note: d.note, leagues: [...new Set(d.games.map((g) => g.league))], games };
}

function toLiveGame(g: DiscoveredGame, board: LiveState[], ladder: { line: number; p: number }[] | null = null): LiveGame {
  const names = { home: shortName(g.home!.name), away: shortName(g.away!.name) };
  const st = findGame(board, g.home!, g.away!);
  const q = { home: g.home!.prob, away: g.away!.prob, draw: g.draw };
  let derived = st?.state === "post" ? null : st?.state === "in" ? deriveInPlay(g.league, q, names, st) : deriveMicros(g.league, q, names);
  // Hockey overtime and shootouts are sudden death: the regulation goal model says nothing useful there.
  // Soccer extra time (cup ties) is outside the 90-minute model, and its moments would settle on regulation goals.
  const soccerET = /^(EPL|UCL|MLS)$/.test(g.league) && st?.state === "in" && st.period > 2;
  const hockeyOT = (g.league === "NHL" && st?.state === "in" && st.period > 3) || soccerET;
  if (derived && hockeyOT) derived = { ...derived, micros: [], ladder: null, model: soccerET ? "Extra time: no moments priced until it is decided." : "Overtime: sudden death. No moments priced until it is decided." };
  // The market's total ladder: points moments (football, basketball) or goals moments (soccer, hockey).
  let total: LiveGame["total"] = null;
  if (derived && ladder && !hockeyOT) {
    if (POINTS_SPORT.has(g.league)) {
      const fit = fitTotal(ladder);
      if (fit) {
        derived.micros.push(...totalsMicros(g.league, fit, st?.state === "in" ? st : null));
        total = { kind: "points", mu: fit.mu, sigma: fit.sigma };
      }
    } else {
      const scored = st?.state === "in" ? st.homeScore + st.awayScore : 0;
      const fit = fitGoals(ladder, scored);
      if (fit) {
        total = { kind: "goals", lambda: fit.lambda, scored };
        const goals = goalsMicros(fit.lambda, scored, g.league === "NHL" ? "hockey" : "soccer");
        // The market's own total beats the moneyline's estimate of "another goal": replace it.
        derived.micros = [...derived.micros.filter((m) => !goals.some((x) => x.id === m.id)), ...goals];
      }
    }
  }
  return {
    id: g.base, league: g.league, title: g.title, startTime: g.startTime, live: st ? st.state === "in" : false, url: g.url ?? null, volume: g.volume,
    home: { ...g.home!, short: names.home }, away: { ...g.away!, short: names.away }, draw: g.draw,
    score: st && st.state !== "pre" ? { home: st.homeScore, away: st.awayScore, display: st.display, state: st.state, period: st.period, homeColor: st.home.color, awayColor: st.away.color, ...(st.home.lines && st.away.lines ? { lines: { home: st.home.lines, away: st.away.lines } } : {}) } : null,
    derived,
    total,
  };
}

/**
 * The box's "Live pick": the most uncertain micromarket (closest to 50%) in the busiest game in progress, or in
 * the busiest upcoming game when nothing is live. Null when Gemini has nothing to price.
 */
export function pickFrom(games: LiveGame[]): { text: string; prior: number; rationale: string; game: string; ref: { event: string; micro: string; league: string }; where: string; rule?: LegRule } | null {
  const ranked = [...games].filter((g) => g.derived && g.derived.micros.length).sort((a, b) => Number(b.live) - Number(a.live) || (b.volume ?? 0) - (a.volume ?? 0));
  const g = ranked[0];
  if (!g?.derived) return null;
  const m = [...g.derived.micros].filter((x) => x.p > 0.08 && x.p < 0.92).sort((a, b) => Math.abs(a.p - 0.5) - Math.abs(b.p - 0.5))[0];
  if (!m) return null;
  const where = whereLine(g);
  return { text: questionFor(g, m.label), prior: m.p, rationale: `${where}: ${m.how}. ${g.derived.model}`, game: g.title, ref: { event: g.id, micro: m.id, league: g.league }, where: g.score ? where : "", ...(m.rule ? { rule: m.rule } : {}) };
}


// The box gives up on a request after 6 s (firmware HTTP_TIMEOUT_MS), and a cold board (Gemini discovery for
// every league plus ESPN's scoreboards) can take about that long. So the last good board is kept, the box's
// state poll warms it in the background while "Live pick" is on screen, and a pick waits at most PICK_BUDGET_MS
// for a fresh board before using the kept one.
const LAST_KEY = "live:board:last";
const WARM_LOCK = "live:board:warming";
const WARM_AFTER_MS = 60_000;
const KEEP_MS = 15 * 60_000;
const PICK_BUDGET_MS = 4_500;

async function lastBoard(): Promise<{ at: number; board: LiveBoard } | null> {
  try {
    const hit = await kvGet(LAST_KEY);
    return hit ? (JSON.parse(hit) as { at: number; board: LiveBoard }) : null;
  } catch {
    return null;
  }
}

async function freshBoard(): Promise<LiveBoard> {
  const board = await liveBoard({ limit: 120 });
  if (board.games.length) await kvSet(LAST_KEY, JSON.stringify({ at: Date.now(), board }), { px: KEEP_MS }).catch(() => undefined);
  return board;
}

/** The kept board as it is (no fetch), or null. */
export async function keptBoard(): Promise<LiveBoard | null> {
  return (await lastBoard())?.board ?? null;
}

/** Refresh the kept board when it is over a minute old (called after the box's state poll). Never throws. */
export async function warmLiveBoard(): Promise<void> {
  const last = await lastBoard();
  if (last && Date.now() - last.at < WARM_AFTER_MS) return;
  // The box polls every second: one rebuild at a time (the lock lapses after 20 s if a rebuild dies).
  const mine = await kvSet(WARM_LOCK, "1", { nx: true, px: 20_000 }).catch(() => false);
  if (!mine) return;
  await freshBoard().catch(() => undefined);
}

/**
 * The board, fast: the kept one when it is under `fresh` ms old, else a new one if it comes within `budget` ms,
 * else the kept one whatever its age (up to 15 min). Null when there is none.
 */
export async function boardFast(fresh = WARM_AFTER_MS, budget = PICK_BUDGET_MS): Promise<LiveBoard | null> {
  const last = await lastBoard();
  if (last && Date.now() - last.at < fresh) return last.board;
  // Phones poll every second: when another request is already rebuilding, use the kept board.
  if (last && !(await kvSet(WARM_LOCK, "1", { nx: true, px: 20_000 }).catch(() => false))) return last.board;
  const made = await Promise.race([freshBoard().catch(() => null), new Promise<null>((r) => setTimeout(() => r(null), budget))]);
  // An empty fresh board (Gemini unreachable) never replaces a kept one with games in it.
  if (made && (made.games.length || !last)) return made;
  return last?.board ?? made ?? null;
}

/**
 * The box's Live pick, ladder first: the busiest game in progress whose two-leg ladder is still a real question
 * (first leg between 15% and 85%). Body for openLiveLadder; null when no game qualifies.
 */
export function pickLadderFrom(games: LiveGame[]): ReturnType<typeof ladderBody> | null {
  const g = [...games]
    .filter((x) => x.live && x.derived?.ladder && x.derived.ladder.p1 > 0.15 && x.derived.ladder.p1 < 0.85 && x.derived.ladder.p2 > 0.05 && x.derived.ladder.p2 < 0.95)
    .sort((a, b) => (b.volume ?? 0) - (a.volume ?? 0))[0];
  return g?.derived?.ladder ? ladderBody(g, g.derived.ladder, g.derived.model) : null;
}

export async function pickLiveLadder(): Promise<ReturnType<typeof pickLadderFrom>> {
  const board = await boardFast();
  return board ? pickLadderFrom(board.games) : null;
}

export async function pickLiveMoment(): Promise<ReturnType<typeof pickFrom>> {
  const board = await boardFast();
  return board ? pickFrom(board.games) : null;
}

/** "Boston Bruins" -> "Bruins", "St. John's Red Storm" -> "Red Storm" (the nickname reads best in a label). */
export function shortName(name: string): string {
  const w = name.trim().split(/\s+/);
  if (w.length <= 1) return name;
  const two = ["Red Storm", "Blue Devils", "Tar Heels", "Red Wings", "Maple Leafs", "Blue Jackets", "Golden Knights", "Trail Blazers", "Black Bears", "Demon Deacons", "River Hawks", "Golden Bears", "Crimson Tide", "Sun Devils", "Green Wave", "Golden Gophers", "Nittany Lions", "Fighting Irish", "Horned Frogs", "Mean Green", "Red Raiders", "Yellow Jackets", "Scarlet Knights", "Blue Raiders", "Golden Flashes", "Golden Eagles", "Red Wolves", "Ragin' Cajuns", "Thundering Herd", "Wolf Pack", "Rainbow Warriors", "Mountain Hawks", "Big Red", "Blue Hose", "Golden Griffins", "Purple Eagles"];
  const last2 = w.slice(-2).join(" ");
  if (two.includes(last2)) return last2;
  return w[w.length - 1]!;
}
