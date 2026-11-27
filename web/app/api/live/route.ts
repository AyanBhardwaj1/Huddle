// GET /api/live                      Gemini's live sports moneylines with the micromarkets our models derive from them
//     ?league=NBA,NHL                one or more of NFL NBA EPL NHL NCAAF NCAAM MLB MLS UCL (default: all but MLB)
//     ?limit=40                      at most this many games (default 48, max 120), games in progress first
// Each game: de-vigged win probabilities, a few micromarkets (lib/micro/derive.ts) and a two-leg ladder priced
// from the same model. Games in progress (ESPN scoreboard, lib/espn.ts) are priced in play from the score and the
// clock. Gemini is cached 2 min (lib/gemini.ts discoverMarkets), ESPN 30 s; never 5xx for either.
//
// The default leagues are served from the kept board (lib/liveBoard.ts) when it is under 30 s old, and rebuilt in
// the background after the response: a cold board takes several seconds (discovery, fresh moneylines, totals).
import { after } from "next/server";
import { handle, json } from "@/lib/http";
import { boardFast, liveBoard, LIVE_DEFAULT_LEAGUES, warmLiveBoard, type LiveBoard } from "@/lib/liveBoard";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

const FRESH_MS = 30_000;

export async function GET(req: Request) {
  return handle(async () => {
    const u = new URL(req.url);
    const known = new Set<string>(LIVE_DEFAULT_LEAGUES);
    const asked = (u.searchParams.get("league") ?? "").split(",").map((s) => s.trim().toUpperCase()).filter(Boolean);
    const limit = Math.min(120, Math.max(1, Number(u.searchParams.get("limit")) || 48));
    // Default leagues (or a subset of them): the kept board, filtered. Anything else (MLB): a board of its own.
    let b: LiveBoard | null = null;
    if (asked.every((l) => known.has(l))) {
      b = await boardFast(FRESH_MS, 8_000);
      try {
        after(() => warmLiveBoard());
      } catch {
        /* outside a request (tests) */
      }
    }
    if (!b) b = await liveBoard({ leagues: asked, limit: 120 });
    const games = b.games.filter((g) => !asked.length || asked.includes(g.league)).slice(0, limit);
    // inPlay: games in progress on the whole board (the home page's "N games on now"), before the limit.
    const inPlay = b.games.filter((g) => g.live && (!asked.length || asked.includes(g.league))).length;
    return json({ ...b, games, count: games.length, inPlay });
  });
}
