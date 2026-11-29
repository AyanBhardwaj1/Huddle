import { NextResponse } from "next/server";
import { ApiError } from "./lobby";

export function json(data: unknown, status = 200): NextResponse {
  return NextResponse.json(data, { status, headers: { "Cache-Control": "no-store" } });
}

/** Looks like plumbing, not a sentence for a player: network, storage and parser internals. */
const INTERNAL = /fetch failed|ECONN|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket|redis|upstash|\bkv\b|JSON|Unexpected token|Cannot read|is not a function|undefined|null|stack/i;

/**
 * What a 500 tells the player. Money errors (Solana, Coinbase) are plain Errors written for people, so their first
 * line is shown, trimmed. In production, runtime failures (TypeError and friends) and anything that reads like
 * plumbing become a plain apology; the full detail is always in the log.
 */
export function publicMessage(e: unknown, msg: string): string {
  const line = (msg || "Server error").split("\n")[0]!.slice(0, 200);
  if (process.env.NODE_ENV !== "production") return line;
  const plain = e instanceof Error && e.constructor === Error;
  return plain && !INTERNAL.test(line) ? line : "Something went wrong. Try again.";
}

/** Wraps a route body: ApiError becomes a JSON error with its status, anything else a 500. */
export async function handle(fn: () => Promise<Response>): Promise<Response> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof ApiError) return json({ error: e.message }, e.status);
    const msg = e instanceof Error ? e.message : String(e);
    console.error("[api]", msg);
    return json({ error: publicMessage(e, msg) }, 500);
  }
}

/** Largest JSON body a route reads (a custom question or a four-leg ladder is well under 4 KB). */
export const MAX_BODY_BYTES = 32 * 1024;

export async function readBody(req: Request): Promise<Record<string, unknown>> {
  const declared = Number(req.headers.get("content-length") ?? 0);
  if (declared > MAX_BODY_BYTES) throw new ApiError(413, "Request too large");
  let text = "";
  try {
    text = await req.text();
  } catch {
    return {};
  }
  if (text.length > MAX_BODY_BYTES) throw new ApiError(413, "Request too large");
  try {
    const b = JSON.parse(text);
    return b && typeof b === "object" && !Array.isArray(b) ? (b as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** The site's public origin. PUBLIC_BASE_URL wins (set it when phones reach the site by a different name). */
export function baseUrl(req: Request): string {
  const fixed = (process.env.PUBLIC_BASE_URL || "").trim();
  if (fixed) return fixed.replace(/\/+$/, "");
  const host = req.headers.get("x-forwarded-host") || req.headers.get("host") || "localhost:3000";
  const proto = req.headers.get("x-forwarded-proto") || (/^(localhost|127\.|10\.|192\.168\.|172\.)/.test(host) ? "http" : "https");
  return `${proto}://${host}`;
}

/** End user's IP, which Coinbase Onramp asks for. Vercel sets x-real-ip / x-forwarded-for itself. */
export function clientIp(req: Request): string | null {
  const ip = req.headers.get("x-real-ip") || req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "";
  return ip && ip !== "::1" && ip !== "127.0.0.1" ? ip : null;
}

export function playerToken(req: Request): string | null {
  return req.headers.get("x-player-token");
}

/** If KIOSK_KEY is set, kiosk actions need it (header x-kiosk-key, or ?key= for the web kiosk). */
export function checkKioskKey(req: Request): void {
  const key = (process.env.KIOSK_KEY || "").trim();
  if (!key) return;
  const got = req.headers.get("x-kiosk-key") || new URL(req.url).searchParams.get("key");
  if (got !== key) throw new ApiError(401, "Wrong kiosk key");
}
