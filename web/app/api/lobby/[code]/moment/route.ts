// POST /api/lobby/ABCD/moment  {"kind":"penalty"}  (or "moment:penalty")  -> {"ok":true,"market":{text,yesCents,model,lockIn}}
// "Call it": opens a market for a moment right now (between questions only). Same as the kiosk's moment:<kind>
// buttons; needs x-kiosk-key when KIOSK_KEY is set. GET lists the moments the lobby's game offers.
import { checkKioskKey, handle, json, readBody } from "@/lib/http";
import { ApiError, getLobby, LIVE_PICK, momentsFor, mutate, openCustom, openMoment } from "@/lib/lobby";
import { getGame } from "@/lib/games";
import { pickLiveMoment } from "@/lib/liveBoard";
import * as lmsr from "@/lib/lmsr";
import { rateLimit } from "@/lib/ratelimit";

export const dynamic = "force-dynamic";

export async function GET(_req: Request, { params }: { params: Promise<{ code: string }> }) {
  return handle(async () => {
    const { code } = await params;
    const l = await getLobby(code);
    if (!l) throw new ApiError(404, "Lobby not found");
    return json({ ok: true, moments: momentsFor(l) });
  });
}

export async function POST(req: Request, { params }: { params: Promise<{ code: string }> }) {
  return handle(async () => {
    await rateLimit(req, "host");
    checkKioskKey(req);
    const { code } = await params;
    const body = await readBody(req);
    const kind = String(body.kind ?? body.id ?? "").replace(/^moment:/, "");
    // "Live pick": a micromarket from a real game in progress (network first, then the lobby lock).
    const pick = kind === LIVE_PICK ? await pickLiveMoment() : null;
    if (kind === LIVE_PICK && !pick) throw new ApiError(400, "No live game to pick from right now");
    const l = await mutate(code, (lobby, now) => {
      if (pick) {
        if (!getGame(lobby.gameId)?.livePick) throw new ApiError(400, "This game does not offer live picks");
        openCustom(lobby, { text: pick.text, prior: pick.prior, rationale: pick.rationale, lockSecs: 30, label: "Live pick", ref: pick.ref }, now);
      } else openMoment(lobby, kind, now);
    });
    const m = l.market!;
    return json({
      ok: true,
      market: { text: m.text, yesCents: lmsr.toCents(lmsr.priceYes(m.yes, m.no, m.b)), model: m.model ?? null, lockIn: Math.max(0, Math.ceil((m.lockAt - Date.now()) / 1000)) },
    });
  });
}
