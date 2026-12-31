// POST /api/arena/risk {league?, key?, points?}  (header x-arena-token)
// Your slip's risk at settlement from the fair-odds simulation's own futures (docs/prd/05-risk.md): expected
// payout, P(nothing), 95% VaR and ES against cashing out now, and its shape; with {key, points}, the same with that
// bet added (a dry run of the smart router). Also the market maker's book.
import { handle, json } from "@/lib/http";
import { rateLimit } from "@/lib/ratelimit";
import { arenaRisk } from "@/lib/arena/service";

export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  return handle(async () => {
    await rateLimit(req, "join");
    const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
    return json(await arenaRisk(req.headers.get("x-arena-token"), body));
  });
}
