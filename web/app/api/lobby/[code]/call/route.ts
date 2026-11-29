// POST /api/lobby/ABCD/call  {"p": 0.62}  (or 62)  (header x-player-token)
// "Your call": state the chance of YES on the open question. Free (no money), open to everyone in the room
// including players who have not bought in; scored with the Brier rule when it settles (lib/calls.ts).
import { handle, json, playerToken, readBody } from "@/lib/http";
import { mutate, requirePlayer, setCall } from "@/lib/lobby";
import { rateLimit } from "@/lib/ratelimit";

export async function POST(req: Request, { params }: { params: Promise<{ code: string }> }) {
  return handle(async () => {
    await rateLimit(req, "trade");
    const { code } = await params;
    const body = await readBody(req);
    const token = playerToken(req);
    let p = 0;
    await mutate(code, (l, now) => {
      p = setCall(l, requirePlayer(l, token), body.p, now);
    });
    return json({ ok: true, p });
  });
}
