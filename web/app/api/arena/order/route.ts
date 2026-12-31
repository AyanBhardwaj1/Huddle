// POST /api/arena/order  {"key": "trend-rider" | "py:<agent>" | "pn:<agent>", "side": "bid" | "ask", "lots": 3,
//                         "px": 42, "league"?: "CODE"}  (header x-arena-token)
// A limit order on the arena's book (docs/prd/02-exchange.md): lots of 100 shares at whole points a lot. Trades at
// once against crossing orders, the rest rests until filled, cancelled or betting closes. Free points, no money.
import { handle, json, readBody } from "@/lib/http";
import { rateLimit } from "@/lib/ratelimit";
import { arenaOrder } from "@/lib/arena/service";

export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  return handle(async () => {
    await rateLimit(req, "trade");
    const body = await readBody(req);
    return json(await arenaOrder(req.headers.get("x-arena-token"), body));
  });
}
