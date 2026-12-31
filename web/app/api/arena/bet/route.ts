// POST /api/arena/bet  {"agent": "trend-rider", "points": 100, "kind": "win" | "profit" | "loss", "name": "Sam"}  (header x-arena-token)
// Bet arena points on an agent finishing the round on top (LMSR market, lib/arena/market.ts). Free points, no money.
import { handle, json, readBody } from "@/lib/http";
import { rateLimit } from "@/lib/ratelimit";
import { arenaBet } from "@/lib/arena/service";

export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  return handle(async () => {
    await rateLimit(req, "host");
    const body = await readBody(req);
    return json(await arenaBet(req.headers.get("x-arena-token"), body.name, body.agent, body.points, body.kind, body.league));
  });
}
