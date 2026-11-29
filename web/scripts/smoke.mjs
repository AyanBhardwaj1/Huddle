#!/usr/bin/env node
// Smoke test a running Huddle site (a Vercel preview, production, or `npm run lan`):
//   npm run smoke -- https://your-site.vercel.app
// Read-only except one demo lobby it creates and leaves (lobbies expire on their own). Exits 1 on any failure.
const base = (process.argv[2] || process.env.SMOKE_URL || "http://localhost:3000").replace(/\/+$/, "");
let failed = 0;

async function check(name, fn) {
  const t0 = Date.now();
  try {
    const note = await fn();
    console.log(`ok   ${name} (${Date.now() - t0} ms)${note ? `: ${note}` : ""}`);
  } catch (e) {
    failed++;
    console.log(`FAIL ${name}: ${e instanceof Error ? e.message : e}`);
  }
}

async function get(path, init) {
  const r = await fetch(base + path, { redirect: "manual", ...init });
  return r;
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

await check("health", async () => {
  const r = await get("/api/health");
  assert(r.ok, `HTTP ${r.status}`);
  const h = await r.json();
  assert(h.ok === true, "ok is not true");
  return `storage ${h.storage}, money ${h.money?.mode ?? "?"}, ai ${h.ai?.enabled ? "on" : "off"}${h.warnings?.length ? `, warnings: ${h.warnings.join("; ")}` : ""}`;
});

for (const page of ["/", "/live", "/host", "/solo", "/math"]) {
  await check(`page ${page}`, async () => {
    const r = await get(page);
    assert(r.status === 200, `HTTP ${r.status}`);
    const html = await r.text();
    assert(html.includes("<html"), "not an HTML page");
  });
}

await check("security headers", async () => {
  const r = await get("/");
  const want = { "x-content-type-options": "nosniff", "x-frame-options": "SAMEORIGIN" };
  for (const [k, v] of Object.entries(want)) assert((r.headers.get(k) || "").toUpperCase() === v.toUpperCase(), `${k} is ${r.headers.get(k)}`);
  assert(!r.headers.get("x-powered-by"), "x-powered-by is set");
});

await check("live board", async () => {
  const r = await get("/api/live?limit=3");
  assert(r.ok, `HTTP ${r.status}`);
  const b = await r.json();
  return `${b.count} games, ${b.inPlay ?? 0} in progress, source ${b.source}`;
});

await check("lobby: create, join, call", async () => {
  // A box id of its own, so it never collides with a real box; SMOKE_KIOSK_KEY when the site sets KIOSK_KEY.
  const kiosk = `smoke-${Date.now().toString(36)}`;
  const headers = { "content-type": "application/json", ...(process.env.SMOKE_KIOSK_KEY ? { "x-kiosk-key": process.env.SMOKE_KIOSK_KEY } : {}) };
  const r = await get("/api/lobby", { method: "POST", headers, body: JSON.stringify({ game: "football", mode: "calls", kiosk }) });
  assert(r.ok, `create HTTP ${r.status}`);
  const { code } = await r.json();
  assert(code, "no code");
  const j = await get(`/api/lobby/${code}/join`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "Smoke" }) });
  assert(j.ok, `join HTTP ${j.status}`);
  const { token } = await j.json();
  const v = await (await get(`/api/lobby/${code}`, { headers: { "x-player-token": token } })).json();
  assert(v.code === code && v.me?.name === "Smoke", "the lobby view does not show the player");
  return `lobby ${code}`;
});

await check("oversized body is refused", async () => {
  const r = await get("/api/lobby/ZZZZ/call", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ p: "x".repeat(40_000) }) });
  assert(r.status === 413, `HTTP ${r.status}`);
});

console.log(failed ? `\n${failed} check(s) failed` : "\nall checks passed");
process.exit(failed ? 1 : 0);
