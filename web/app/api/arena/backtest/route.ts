// GET /api/arena/backtest: every agent replayed over the last day of real 1-minute prices (cached ten minutes).
import { handle, json } from "@/lib/http";
import { rateLimit } from "@/lib/ratelimit";
import { arenaBacktest } from "@/lib/arena/service";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  return handle(async () => {
    await rateLimit(req, "host");
    return json(await arenaBacktest());
  });
}
