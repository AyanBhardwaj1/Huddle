// POST /api/lobby/ABCD/ladder  {"target":"leg:1:yes"|"leg:1:no"|"parlay"|"if:1","cents":200}  (header x-player-token)
// A bet on a ladder moment's other legs, the parlay of the open legs, or "next leg if this one hits"
// (refunded if it does not). Prices come from the ladder's combinatorial market maker (lib/ladderLobby.ts).
import { handle, json, playerToken, readBody } from "@/lib/http";
import { buyLadder, mutate, requirePlayer } from "@/lib/lobby";
import { rateLimit } from "@/lib/ratelimit";

export async function POST(req: Request, { params }: { params: Promise<{ code: string }> }) {
  return handle(async () => {
    await rateLimit(req, "trade");
    const { code } = await params;
    const body = await readBody(req);
    const token = playerToken(req);
    const target = String(body.target ?? "").slice(0, 16);
    let result = { shares: 0, price: 0, priceAfter: 0, label: "" };
    await mutate(code, (l, now) => {
      result = buyLadder(l, requirePlayer(l, token), target, Number(body.cents), now);
    });
    return json({ ok: true, ...result });
  });
}
