// POST /api/arena/sweep  {"archetype": "meanrev", "params": {"n": 30, "entry": 2}, "universe": ["crypto"]}
// The builder's robustness map: the strategy replayed over the last day on a 5 x 5 grid of its two first knobs, with
// the chosen settings placed on it. Cached ten minutes per (archetype, params, markets).
import { handle, json, readBody } from "@/lib/http";
import { rateLimit } from "@/lib/ratelimit";
import { arenaSweep } from "@/lib/arena/service";

export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  return handle(async () => {
    await rateLimit(req, "host");
    return json(await arenaSweep(await readBody(req)));
  });
}
