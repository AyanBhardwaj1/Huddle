// GET /api/arena[?league=CODE]  (header x-arena-token: the viewer's own random token, for their points and bets)
// The AI Agent Arena's live view: the tape, every agent's equity, positions, trades and reasons, the market on who
// wins the round with its Monte Carlo fair odds, and the viewer's points. Each poll steps the engine when due.
import { after } from "next/server";
import { handle, json } from "@/lib/http";
import { arenaNow, maybeClaudeThinks } from "@/lib/arena/service";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  return handle(async () => {
    const token = req.headers.get("x-arena-token");
    const league = new URL(req.url).searchParams.get("league");
    const v = await arenaNow(token, league);
    // Claude thinks after the response (it can take a few seconds); a no-op when it is off or not due.
    after(() => maybeClaudeThinks());
    return json(v);
  });
}
