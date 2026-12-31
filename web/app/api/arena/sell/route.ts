// POST /api/arena/sell  {"key": "trend-rider" | "py:trend-rider" | "pn:trend-rider"}  (header x-arena-token)
// Cash out: sell all of one holding back to its LMSR market at today's price while betting is open. Free points.
import { handle, json, readBody } from "@/lib/http";
import { rateLimit } from "@/lib/ratelimit";
import { arenaSell } from "@/lib/arena/service";

export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  return handle(async () => {
    await rateLimit(req, "host");
    const body = await readBody(req);
    return json(await arenaSell(req.headers.get("x-arena-token"), body.key, body.league));
  });
}
