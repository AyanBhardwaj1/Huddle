// POST /api/lobby/ABCD/limit  {"cents": 1000}  or  {"cents": null}  (header x-player-token)
// The player's own spending cap for tonight: stakes past it are refused. Lowering it applies at once; raising or
// removing it waits ten minutes (a cooling-off, so a limit is not undone in the heat of a game).
import { handle, json, playerToken, readBody } from "@/lib/http";
import { mutate, requirePlayer, setCap } from "@/lib/lobby";
import { rateLimit } from "@/lib/ratelimit";

export async function POST(req: Request, { params }: { params: Promise<{ code: string }> }) {
  return handle(async () => {
    await rateLimit(req, "trade");
    const { code } = await params;
    const body = await readBody(req);
    const token = playerToken(req);
    let out: ReturnType<typeof setCap> = { cap: null, pending: null };
    await mutate(code, (l, now) => {
      out = setCap(requirePlayer(l, token), body.cents, now);
    });
    return json({ ok: true, ...out });
  });
}
