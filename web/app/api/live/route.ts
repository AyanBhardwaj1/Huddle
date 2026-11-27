// GET /api/live                      Gemini's live sports moneylines with the micromarkets our models derive from them
//     ?league=NBA,NHL                one or more of NFL NBA EPL NHL NCAAF NCAAM MLB MLS UCL (default: all but MLB)
//     ?limit=40                      at most this many games (default 48, max 120), games in progress first
// Each game: de-vigged win probabilities, a few micromarkets (lib/micro/derive.ts) and a two-leg ladder priced
// from the same model. Games in progress (ESPN scoreboard, lib/espn.ts) are priced in play from the score and the
// clock. Gemini is cached 2 min (lib/gemini.ts discoverMarkets), ESPN 30 s; never 5xx for either.
import { handle, json } from "@/lib/http";
import { liveBoard } from "@/lib/liveBoard";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

export async function GET(req: Request) {
  return handle(async () => {
    const u = new URL(req.url);
    const asked = (u.searchParams.get("league") ?? "").split(",").map((s) => s.trim().toUpperCase()).filter(Boolean);
    const limit = Math.min(120, Math.max(1, Number(u.searchParams.get("limit")) || 48));
    const b = await liveBoard({ leagues: asked, limit });
    return json({ ...b, count: b.games.length });
  });
}
