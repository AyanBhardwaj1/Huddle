// GET /api/arena/statement[?league=CODE][&format=csv]  (header x-arena-token, or ?t= for a CSV download link)
// Your arena ledger statement (docs/prd/03-ledger.md): every journal entry that touched your points, with running
// balances, the round seals (Merkle roots) and an inclusion proof for each sealed entry, so a browser can check them.
import { handle, json } from "@/lib/http";
import { rateLimit } from "@/lib/ratelimit";
import { arenaStatement } from "@/lib/arena/service";

export const dynamic = "force-dynamic";

const cell = (x: unknown) => {
  const v = String(x ?? "");
  return /[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
};

export async function GET(req: Request) {
  return handle(async () => {
    await rateLimit(req, "join");
    const u = new URL(req.url);
    const token = req.headers.get("x-arena-token") ?? u.searchParams.get("t");
    const st = await arenaStatement(token, u.searchParams.get("league"));
    if (u.searchParams.get("format") !== "csv") return json(st);
    const rows = [["entry", "time_utc", "round", "kind", "memo", "points", "locked", "balance", "locked_balance", "hash", "prev", "sealed"]];
    for (const l of [...st.lines].reverse()) rows.push([String(l.entry.n), new Date(l.entry.t).toISOString(), String(l.entry.round), l.entry.kind, l.entry.memo, String(l.cash), String(l.locked), String(l.balance), String(l.lockedBalance), l.entry.hash, l.entry.prev, l.proof ? "yes" : "no"]);
    const body = rows.map((r) => r.map(cell).join(",")).join("\n") + "\n";
    return new Response(body, { headers: { "content-type": "text/csv; charset=utf-8", "content-disposition": `attachment; filename="huddle-statement-${st.league ?? "public"}.csv"`, "cache-control": "no-store" } });
  });
}
