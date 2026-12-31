// POST /api/arena/cancel  {"id": 17, "league"?: "CODE"}  (header x-arena-token)
// Cancel one of your open limit orders; what it locked (points or shares) comes back.
import { handle, json, readBody } from "@/lib/http";
import { rateLimit } from "@/lib/ratelimit";
import { arenaCancel } from "@/lib/arena/service";

export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  return handle(async () => {
    await rateLimit(req, "trade");
    const body = await readBody(req);
    return json(await arenaCancel(req.headers.get("x-arena-token"), body));
  });
}
