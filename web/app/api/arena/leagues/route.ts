// POST /api/arena/leagues  {"name": "Sunday crew", "start": 1000}  (header x-arena-token)
// Start a private league: its own rounds, markets, members and season, on the same live prices. Returns
// {league: {code, name, start, owner, created}}; play it at /arena?league=CODE (docs/prd/01-leagues.md).
import { handle, json, readBody } from "@/lib/http";
import { rateLimit } from "@/lib/ratelimit";
import { arenaLeague } from "@/lib/arena/service";

export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  return handle(async () => {
    await rateLimit(req, "host");
    const body = await readBody(req);
    return json(await arenaLeague(req.headers.get("x-arena-token"), body));
  });
}
