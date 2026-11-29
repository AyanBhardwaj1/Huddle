// GET /api/lobby/ABCD/card?p=<playerId>  ->  a 1200x630 PNG of that player's night, to share.
// Public data only (what the TV already shows the room): the name, the game, the call points and streak, and the
// money result when the night had money. Addressed by the player's public id, never by the private token.
import { ImageResponse } from "next/og";
import { getLobby } from "@/lib/lobby";
import { getGame } from "@/lib/games";
import { callBoard } from "@/lib/calls";
import { AI_ID, AI_NAME } from "@/lib/ai";
import { rateLimit } from "@/lib/ratelimit";
import { MARK_BODIES, MARK_GREEN, MARK_HEADS } from "@/components/huddle/Mark";

export const dynamic = "force-dynamic";

const INK = "#E9DFC9";
const MUTED = "#8A8479";
const GREEN = "#1FD67F";
const RED = "#FF5148";

export async function GET(req: Request, { params }: { params: Promise<{ code: string }> }) {
  const { code } = await params;
  // Each card is an image render: the host group's per-address limit keeps a loop from hammering it.
  try {
    await rateLimit(req, "host");
  } catch {
    return new Response("Slow down", { status: 429 });
  }
  const pid = new URL(req.url).searchParams.get("p") ?? "";
  const l = await getLobby(code, { gemini: false }).catch(() => null);
  // Own keys only ("__proto__" and friends are not players).
  const p = l && Object.prototype.hasOwnProperty.call(l.players, pid) ? l.players[pid] : undefined;
  if (!l || !p) return new Response("Not found", { status: 404 });
  const game = getGame(l.gameId);
  const rec = l.calls?.[pid];
  const board = callBoard(l.calls ?? {}, (id) => (id === AI_ID ? AI_NAME : l.players[id]?.name ?? "?"));
  const rank = board.findIndex((r) => r.id === pid);
  const net = p.balance + p.withdrawn - p.deposited;
  const money = l.mode !== "calls" && p.deposited > 0;
  const usd = (c: number) => `${c < 0 ? "−" : c > 0 ? "+" : ""}$${(Math.abs(c) / 100).toFixed(2)}`;
  const big = rec ? `${rec.pts > 0 ? "+" : rec.pts < 0 ? "−" : ""}${Math.abs(rec.pts)} pts` : money ? usd(net) : "Joined the huddle";
  const lines = [
    rec ? `${rec.n} call${rec.n === 1 ? "" : "s"} · best streak ${rec.best ?? 0}${l.mode === "calls" ? "" : ` · beat the room’s price ${rec.beat}×`}` : null,
    rank >= 0 ? `#${rank + 1} of ${board.length} callers` : null,
    (() => {
      // Last one standing: rounds this player won tonight.
      const w = (l.survivor?.winners ?? []).filter((id) => id === pid).length;
      return w ? `Last one standing ${w === 1 ? "once" : `${w} times`}` : null;
    })(),
    money && rec ? `Money: ${usd(net)}` : null,
  ].filter(Boolean) as string[];
  const up = rec ? rec.pts >= 0 : net >= 0;
  return new ImageResponse(
    (
      <div style={{ width: "100%", height: "100%", display: "flex", flexDirection: "column", justifyContent: "space-between", padding: 64, background: "#000000", color: INK, fontFamily: "sans-serif" }}>
        <div style={{ display: "flex", alignItems: "center", gap: 18 }}>
          <svg width="64" height="64" viewBox="0 0 40 40">
            <path d={MARK_BODIES} fill={MARK_GREEN} />
            {MARK_HEADS.map(([x, y, r]) => (
              <circle key={`${x},${y}`} cx={x} cy={y} r={r} fill={MARK_GREEN} />
            ))}
          </svg>
          <div style={{ display: "flex", fontSize: 44, fontWeight: 700 }}>huddle</div>
          <div style={{ display: "flex", fontSize: 30, color: MUTED, marginLeft: 12 }}>{game?.title ?? "Game night"}</div>
        </div>
        <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          <div style={{ display: "flex", fontSize: 56, fontWeight: 700 }}>{p.name}</div>
          <div style={{ display: "flex", fontSize: 132, fontWeight: 800, color: up ? GREEN : RED, lineHeight: 1 }}>{big}</div>
          {lines.map((t) => (
            <div key={t} style={{ display: "flex", fontSize: 32, color: MUTED }}>{t}</div>
          ))}
        </div>
        <div style={{ display: "flex", fontSize: 26, color: MUTED }}>Call the next play with your friends.</div>
      </div>
    ),
    { width: 1200, height: 630, headers: { "Cache-Control": "no-store" } },
  );
}
