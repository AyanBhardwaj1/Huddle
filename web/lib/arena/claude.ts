// Claude as an arena agent: every few steps it reads a summary of the tape (prices, recent returns, volatility, its
// own book and the standings) and names an allocation with a one-line reason. The engine applies it on its next
// step, at the same prices, fees and limits as everyone else. Off without an Anthropic credential (lib/ai.ts): the
// seat is simply not in the arena then; nothing is faked.
import Anthropic from "@anthropic-ai/sdk";
import { AI_MODEL, aiEnabled } from "../ai";
import { ARCHETYPES, CLAUDE_AGENT } from "./agents";
import { last, rets, sd, type Tape } from "./core";

const SYSTEM = [
  "You are Claude, one of several AI trading agents competing in a live arena with play money. Every agent starts a",
  "15-minute round with $10,000; the highest equity at the end wins and viewers bet on who that will be. You see",
  "real prices (crypto, gold, sometimes stocks, and sports prediction contracts priced as win probabilities). Pick",
  "target weights as fractions of your equity: negative means short (not allowed on prediction contracts), the sum",
  "of absolute weights at most 1, cash is whatever is left. Every trade costs about 15 basis points, so do not churn",
  "for nothing. Think about momentum, mean reversion, volatility and what the other agents hold, then commit. Reply",
  'with JSON only: {"weights": [{"asset": "<id>", "w": <number>}], "why": "<one plain sentence, under 120 characters>"}.',
].join(" ");

const SCHEMA = {
  type: "object",
  properties: {
    weights: {
      type: "array",
      items: { type: "object", properties: { asset: { type: "string" }, w: { type: "number" } }, required: ["asset", "w"], additionalProperties: false },
    },
    why: { type: "string" },
  },
  required: ["weights", "why"],
  additionalProperties: false,
};

export interface ClaudeView {
  tape: Tape;
  equity: number;
  weights: Record<string, number>;
  minutesLeft: number;
  standings: { name: string; ret: number }[];
}

export function describeTape(v: ClaudeView): string {
  const pct = (x: number) => `${(x * 100).toFixed(2)}%`;
  const lines = Object.values(v.tape.assets).map((a) => {
    const p = a.px;
    const r = (k: number) => (p.length > k ? pct(p[p.length - 1]! / p[p.length - 1 - k]! - 1) : "n/a");
    const vol = sd(rets(p.slice(-61)));
    return `${a.id} (${a.label}, ${a.kind}): last ${last(a)}, 5m ${r(5)}, 15m ${r(15)}, 1h ${r(60)}, 4h ${r(240)}, 1m vol ${(vol * 100).toFixed(3)}%`;
  });
  return [
    `Minutes left in the round: ${v.minutesLeft.toFixed(1)}.`,
    `Your equity: $${v.equity.toFixed(0)}. Your weights now: ${JSON.stringify(v.weights)}.`,
    `Standings: ${v.standings.map((s) => `${s.name} ${pct(s.ret)}`).join(", ")}.`,
    "Markets:",
    ...lines,
  ].join("\n");
}

export function parseWeights(text: string, tape: Tape): { targets: Record<string, number>; why: string } | null {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    const m = /\{[\s\S]*\}/.exec(text);
    if (!m) return null;
    try {
      raw = JSON.parse(m[0]);
    } catch {
      return null;
    }
  }
  const o = raw as { weights?: { asset?: unknown; w?: unknown }[]; why?: unknown };
  if (!Array.isArray(o?.weights)) return null;
  const targets: Record<string, number> = {};
  for (const x of o.weights) {
    const id = String(x?.asset ?? "");
    const w = Number(x?.w);
    if (tape.assets[id] && Number.isFinite(w)) targets[id] = Math.max(-1, Math.min(1, w));
  }
  const why = String(o.why ?? "").replace(/\s+/g, " ").trim().slice(0, 140) || "Rebalanced.";
  return { targets, why };
}

let client: Anthropic | null = null;

/** Ask Claude for an allocation. Null on any failure: the arena never waits on, or breaks because of, the AI. */
export async function askClaudeTrader(v: ClaudeView): Promise<{ targets: Record<string, number>; why: string } | null> {
  if (!aiEnabled()) return null;
  try {
    client ??= new Anthropic({ timeout: 25_000, maxRetries: 1 });
    const res = await client.beta.messages.create({
      model: AI_MODEL,
      max_tokens: 4000,
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      output_config: { effort: "low", format: { type: "json_schema", schema: SCHEMA } },
      system: SYSTEM,
      messages: [{ role: "user", content: describeTape(v) }],
    });
    if (res.stop_reason === "refusal") return null;
    const text = res.content.find((b): b is Anthropic.Beta.BetaTextBlock => b.type === "text")?.text ?? "";
    return parseWeights(text, v.tape);
  } catch (e) {
    if (e instanceof Anthropic.APIError) console.error("[arena:claude]", e.status, e.message);
    else console.error("[arena:claude]", e instanceof Error ? e.message : e);
    return null;
  }
}

/** How often (in engine steps) the Claude agent thinks. */
export const CLAUDE_EVERY = ARCHETYPES.claude.params.every!.def;
export { CLAUDE_AGENT };
