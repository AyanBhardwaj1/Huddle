// POST /api/lobby/ABCD/custom  {"text":"Bulldogs take the lead at some point","prior":0.6,"rationale":"...","lockSecs":30,"label":"Live",
//                               "ref":{"event":"NCAAF-...","micro":"comeback","league":"NCAAF"}}
// With ref, the question follows the live board while open: the Gemini-implied price sits beside the room's.
// Opens a micromarket from the live odds board (/live) in this party, priced at the model's fair value (between
// questions only; the host taps the result). Needs x-kiosk-key when KIOSK_KEY is set, like the moment buttons.
import { checkKioskKey, handle, json, readBody } from "@/lib/http";
import { mutate, openCustom, openLiveLadder } from "@/lib/lobby";
import * as lmsr from "@/lib/lmsr";
import { rateLimit } from "@/lib/ratelimit";

export const dynamic = "force-dynamic";

export async function POST(req: Request, { params }: { params: Promise<{ code: string }> }) {
  return handle(async () => {
    await rateLimit(req, "host");
    checkKioskKey(req);
    const { code } = await params;
    const body = await readBody(req);
    // {"ladder":{"game":"Broncos at Steelers","legs":[{"text":"Steelers lead at half","tag":"Lead at half","prior":0.37},{...}],"joint":0.23}}
    const lad = body.ladder as Record<string, unknown> | undefined;
    const l = await mutate(code, (lobby, now) =>
      lad
        ? openLiveLadder(lobby, { game: lad.game, legs: lad.legs, joint: lad.joint, rationale: lad.rationale, event: lad.event, where: lad.where, rules: lad.rules }, now)
        : openCustom(lobby, { text: body.text, prior: body.prior, rationale: body.rationale, lockSecs: body.lockSecs, label: body.label, ref: body.ref, where: body.where, rule: body.rule }, now),
    );
    const m = l.market!;
    return json({ ok: true, market: { text: m.text, yesCents: lmsr.toCents(lmsr.priceYes(m.yes, m.no, m.b)), lockIn: Math.max(0, Math.ceil((m.lockAt - Date.now()) / 1000)) } });
  });
}
