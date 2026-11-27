// Live scores from ESPN's public scoreboards (site.api.espn.com, no key), for pricing micromarkets in play:
// the score and the clock turn a live win price into "outscore them the rest of the quarter", "takes the lead",
// "another goal". Cached 30 s per league; never throws (no state = pregame pricing).
import { kvGet, kvSet } from "./store";

export interface LiveState {
  state: "pre" | "in" | "post";
  period: number;
  /** Seconds left in the current period (0 when unknown). */
  clockSecs: number;
  /** Soccer: the match minute. */
  minute: number | null;
  display: string;
  homeScore: number;
  awayScore: number;
  home: { abbr: string; name: string; color?: string; lines?: number[] };
  away: { abbr: string; name: string; color?: string; lines?: number[] };
}

/** A team colour that shows on a black screen: the primary, or the alternate when the primary is too dark. */
export function readableColor(primary?: string, alternate?: string): string | undefined {
  const lum = (h?: string) => {
    if (!h || !/^[0-9a-f]{6}$/i.test(h)) return -1;
    const [r, g, b] = [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16) / 255);
    return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
  };
  const pick = lum(primary) >= 0.2 ? primary : lum(alternate) >= 0.2 ? alternate : undefined;
  return pick ? `#${pick.toLowerCase()}` : undefined;
}

export const ESPN_PATH: Record<string, string> = {
  NFL: "football/nfl",
  NCAAF: "football/college-football?groups=80&limit=300",
  NBA: "basketball/nba",
  NCAAM: "basketball/mens-college-basketball?groups=50&limit=400",
  NHL: "hockey/nhl",
  EPL: "soccer/eng.1",
  MLS: "soccer/usa.1",
  UCL: "soccer/uefa.champions",
};

const BASE = (process.env.ESPN_API_BASE || "https://site.api.espn.com/apis/site/v2/sports").replace(/\/$/, "");
const CACHE_MS = 30_000;

type Raw = {
  events?: {
    competitions?: {
      status?: { period?: number; displayClock?: string; clock?: number; type?: { state?: string; shortDetail?: string } };
      competitors?: { homeAway?: string; score?: string; team?: { abbreviation?: string; name?: string; shortDisplayName?: string; displayName?: string; color?: string; alternateColor?: string }; linescores?: { value?: number }[] }[];
    }[];
  }[];
};

/** Parse one scoreboard payload (pure; exported for tests). */
/** Points per period (ESPN linescores; a hockey shootout is its own entry): settles a period exactly, read late or not. */
function linesOf(c: { linescores?: { value?: number }[] }): { lines?: number[] } {
  const v = (c.linescores ?? []).map((x) => Number(x?.value));
  return v.length && v.every((x) => Number.isFinite(x) && x >= 0) ? { lines: v.slice(0, 12) } : {};
}

export function parseScoreboard(raw: Raw): LiveState[] {
  const out: LiveState[] = [];
  for (const e of raw.events ?? []) {
    const c = e.competitions?.[0];
    if (!c) continue;
    const st = c.status ?? {};
    const side = (s: string) => c.competitors?.find((x) => x.homeAway === s);
    const h = side("home");
    const a = side("away");
    if (!h?.team || !a?.team) continue;
    const state = st.type?.state === "in" ? "in" : st.type?.state === "post" ? "post" : "pre";
    const clock = st.displayClock ?? "";
    const mm = /^(\d+):(\d{2})/.exec(clock);
    const minuteMatch = /^(\d+)'/.exec(clock);
    out.push({
      state,
      period: Number(st.period) || 0,
      clockSecs: mm ? Number(mm[1]) * 60 + Number(mm[2]) : Number.isFinite(st.clock) ? Number(st.clock) : 0,
      minute: minuteMatch ? Number(minuteMatch[1]) : null,
      display: st.type?.shortDetail ?? clock,
      homeScore: Number(h.score) || 0,
      awayScore: Number(a.score) || 0,
      home: { abbr: (h.team.abbreviation ?? "").toUpperCase(), name: h.team.name ?? h.team.shortDisplayName ?? "", color: readableColor(h.team.color, h.team.alternateColor), ...linesOf(h) },
      away: { abbr: (a.team.abbreviation ?? "").toUpperCase(), name: a.team.name ?? a.team.shortDisplayName ?? "", color: readableColor(a.team.color, a.team.alternateColor), ...linesOf(a) },
    });
  }
  return out;
}

export async function scoreboard(league: string, f: typeof fetch = fetch): Promise<LiveState[]> {
  const path = ESPN_PATH[league.toUpperCase()];
  if (!path) return [];
  const key = `espn:sb:${league.toUpperCase()}`;
  // The last scoreboard (up to 5 min old) is the fallback when ESPN fails: without it, games in progress would be
  // priced as if they had not started.
  let stale: LiveState[] = [];
  try {
    const hit = await kvGet(key);
    if (hit) {
      const c = JSON.parse(hit) as { at: number; s: LiveState[] };
      if (Date.now() - c.at < CACHE_MS) return c.s;
      stale = c.s;
    }
  } catch {
    /* miss */
  }
  try {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), 6000);
    const [sportPath, query] = path.split("?");
    const r = await f(`${BASE}/${sportPath}/scoreboard${query ? `?${query}` : ""}`, { signal: ctl.signal, cache: "no-store" }).finally(() => clearTimeout(t));
    if (!r.ok) return stale;
    const s = parseScoreboard((await r.json()) as Raw);
    await kvSet(key, JSON.stringify({ at: Date.now(), s }), { px: 5 * 60_000 }).catch(() => undefined);
    return s;
  } catch {
    return stale;
  }
}

/** Find a game by the two teams: abbreviations first, then nicknames. */
export function findGame(states: LiveState[], home: { code: string; name: string }, away: { code: string; name: string }): LiveState | null {
  const nick = (s: string) => s.trim().toLowerCase().split(/\s+/).slice(-1)[0] ?? "";
  for (const s of states) if (s.home.abbr === home.code.toUpperCase() && s.away.abbr === away.code.toUpperCase()) return s;
  for (const s of states) if (nick(s.home.name) === nick(home.name) && nick(s.away.name) === nick(away.name)) return s;
  return null;
}
