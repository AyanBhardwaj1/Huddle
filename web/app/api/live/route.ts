// GET /api/live                      Gemini's live sports moneylines with the micromarkets our models derive from them
//     ?league=NBA,NHL                one or more of NFL NBA EPL NHL NCAAF NCAAM MLB MLS UCL (default: all but MLB)
//     ?limit=40                      at most this many games (default 48, max 120), live games first
// Each game: de-vigged win probabilities, a few micromarkets (lib/micro/derive.ts) and a two-leg ladder priced
// from the same model. Games in progress (ESPN scoreboard, lib/espn.ts) are priced in play from the score and the
// clock. Gemini is cached 2 min (lib/gemini.ts discoverMarkets), ESPN 30 s; never 5xx for either.
import { handle, json } from "@/lib/http";
import { DISCOVERY_LEAGUES, discoverMarkets } from "@/lib/gemini";
import { deriveInPlay, deriveMicros } from "@/lib/micro/derive";
import { findGame, scoreboard, ESPN_PATH } from "@/lib/espn";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

const DEFAULT = DISCOVERY_LEAGUES.filter((l) => l !== "MLB");

export async function GET(req: Request) {
  return handle(async () => {
    const u = new URL(req.url);
    const asked = (u.searchParams.get("league") ?? "").split(",").map((s) => s.trim().toUpperCase()).filter(Boolean);
    const limit = Math.min(120, Math.max(1, Number(u.searchParams.get("limit")) || 48));
    const d = await discoverMarkets({ leagues: asked.length ? asked : [...DEFAULT] });
    // ESPN's scoreboards give the score and the clock: games in progress are priced in play.
    const present = [...new Set(d.games.map((g) => g.league))].filter((l) => ESPN_PATH[l]);
    const boards = Object.fromEntries(await Promise.all(present.map(async (l) => [l, await scoreboard(l)] as const)));
    const games = d.games
      .filter((g) => g.home && g.away && (g.home.prob !== null || g.away.prob !== null))
      .map((g) => {
        const names = { home: short(g.home!.name), away: short(g.away!.name) };
        const st = findGame(boards[g.league] ?? [], g.home!, g.away!);
        const q = { home: g.home!.prob, away: g.away!.prob, draw: g.draw };
        const derived = st?.state === "post" ? null : st?.state === "in" ? deriveInPlay(g.league, q, names, st) : deriveMicros(g.league, q, names);
        return {
          id: g.base, league: g.league, title: g.title, startTime: g.startTime, live: st ? st.state === "in" : false, url: g.url ?? null, volume: g.volume,
          home: { ...g.home!, short: names.home }, away: { ...g.away!, short: names.away }, draw: g.draw,
          score: st && st.state !== "pre" ? { home: st.homeScore, away: st.awayScore, display: st.display, state: st.state } : null,
          derived,
        };
      })
      // Live first, then the busiest markets, then the soonest.
      .sort((a, b) => Number(b.live) - Number(a.live) || (b.volume ?? 0) - (a.volume ?? 0) || (a.startTime ?? "").localeCompare(b.startTime ?? ""))
      .slice(0, limit);
    const leagues = [...new Set(d.games.map((g) => g.league))];
    return json({ asOf: d.asOf, live: d.live, source: d.source, note: d.note, leagues, count: games.length, games });
  });
}

/** "Boston Bruins" -> "Bruins", "St. John's Red Storm" -> "Red Storm" (the nickname reads best in a label). */
function short(name: string): string {
  const w = name.trim().split(/\s+/);
  if (w.length <= 1) return name;
  const two = ["Red Storm", "Blue Devils", "Tar Heels", "Red Wings", "Maple Leafs", "Blue Jackets", "Golden Knights", "Trail Blazers", "Black Bears", "Demon Deacons", "River Hawks", "Golden Bears", "Crimson Tide", "Sun Devils"];
  const last2 = w.slice(-2).join(" ");
  if (two.includes(last2)) return last2;
  return w[w.length - 1]!;
}
