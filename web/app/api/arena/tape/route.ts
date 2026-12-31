// GET /api/arena/tape: the last day of real 1-minute prices the server already has, in compact form, for the
// practice arena to save on the device and replay offline (docs/prd/04-offline.md). Same cache as the live arena.
import { handle, json } from "@/lib/http";
import { rateLimit } from "@/lib/ratelimit";
import { ApiError } from "@/lib/lobby";
import { getTape } from "@/lib/arena/service";
import { compact } from "@/lib/arena/practice";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  return handle(async () => {
    await rateLimit(req, "join");
    const got = await getTape(Date.now(), null);
    if (!got) throw new ApiError(503, "Live prices are unreachable right now");
    const res = json(compact(got.tape));
    res.headers.set("cache-control", "private, max-age=300");
    return res;
  });
}
