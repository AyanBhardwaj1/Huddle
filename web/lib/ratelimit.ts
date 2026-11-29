// A soft fixed-window rate limit on the routes that change a lobby, kept in the same store as the lobbies (Upstash
// Redis in production, memory in development and tests), so it holds across serverless instances. Phones poll with
// GET and are never limited; a person tapping buttons stays far under these numbers.
import { ApiError } from "./lobby";
import { kvGet, kvSet } from "./store";

/** Actions per window, per route group and per caller (player token, else IP). */
export const LIMITS: Record<string, { n: number; ms: number }> = {
  trade: { n: 30, ms: 10_000 }, // buys, ladder bets, offers, takes, calls
  join: { n: 12, ms: 60_000 }, // joins from one address (a room of friends shares one Wi-Fi)
  host: { n: 30, ms: 10_000 }, // custom questions, moments, kiosk touches
};

function callerOf(req: Request): string {
  const token = req.headers.get("x-player-token");
  if (token) return `t:${token.slice(0, 64)}`;
  const ip = req.headers.get("x-real-ip") || req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "local";
  return `ip:${ip.slice(0, 64)}`;
}

/** Count this request; throws a 429 once the caller passes the group's limit in the current window. Never throws on a store error. */
export async function rateLimit(req: Request, group: keyof typeof LIMITS, now: number = Date.now()): Promise<void> {
  const lim = LIMITS[group]!;
  const win = Math.floor(now / lim.ms);
  const key = `rl:${group}:${callerOf(req)}:${win}`;
  let n = 0;
  try {
    n = Number((await kvGet(key)) ?? 0) + 1;
    await kvSet(key, String(n), { px: lim.ms * 2 });
  } catch {
    return; // a store hiccup never blocks play
  }
  if (n > lim.n) throw new ApiError(429, "Slow down a little: too many taps in a few seconds");
}
