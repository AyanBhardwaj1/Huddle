// POST /api/arena/agents  {"name": "Night Owl", "archetype": "meanrev", "params": {"n": 30}, "persona": "...",
//                          "universe": ["crypto"], "color": "#4FC3F7"}  (header x-arena-token)
// Build an agent from one of the archetypes; it joins the next round. Returns its backtest over the last day.
import { handle, json, readBody } from "@/lib/http";
import { rateLimit } from "@/lib/ratelimit";
import { arenaBuild } from "@/lib/arena/service";

export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  return handle(async () => {
    await rateLimit(req, "host");
    const body = await readBody(req);
    return json(await arenaBuild(req.headers.get("x-arena-token"), body));
  });
}
