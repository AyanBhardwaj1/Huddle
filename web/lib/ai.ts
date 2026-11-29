// Claude in the room: an AI caller in "Your call" (lib/calls.ts). When a question opens, Claude states its chance of
// YES with a one-line reason; it is scored by the same Brier rule as everyone, so the room can see who beats the AI.
//
// Research on LLM forecasters (2025-2026) finds them competitive early in a market's life and on uncertain
// questions, and well behind liquid markets near resolution. A ten-second moment is the hard case, so the AI is a
// rival to beat, not an oracle: its number is hidden until the lock (like the crowd's) so it cannot anchor anyone.
//
// Off unless an Anthropic credential is configured (ANTHROPIC_API_KEY or ANTHROPIC_AUTH_TOKEN), and HUDDLE_AI=off
// turns it off anyway. No credential means no AI seat: nothing is faked. One request per question, low effort,
// structured output, server-side refusal fallback on; any failure (timeout, refusal, bad JSON) just means no AI call.
import Anthropic from "@anthropic-ai/sdk";

export const AI_MODEL = (process.env.HUDDLE_AI_MODEL || "").trim() || "claude-opus-5-5";
/** The AI's id in a market's calls and the room's call records. */
export const AI_ID = "ai";
export const AI_NAME = "Claude (AI)";

export function aiEnabled(): boolean {
  if ((process.env.HUDDLE_AI || "").trim().toLowerCase() === "off") return false;
  return !!(process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN);
}

/** What the AI is told about a question (all of it is already on the room's screens). */
export interface AiInput {
  question: string;
  game: string;
  sport?: string | null;
  /** The real game's score line, when the question is on a game in progress. */
  score?: string | null;
  /** The room's price when the question opened, and the model's, as probabilities of YES. */
  market: number;
  model?: number | null;
  /** The pricing note shown on the TV ("From the live odds: ...", "Last play: ..."). */
  note?: string | null;
  /** Seconds the question is open. */
  window: number;
}

export interface AiCall {
  p: number;
  why: string;
}

export type AiCaller = (input: AiInput) => Promise<AiCall | null>;

const SYSTEM = [
  "You are one of the players in a sports watch party, calling the chance that a yes/no question about the next few",
  "moments of a game resolves YES. You are scored with the Brier rule, so give your honest, calibrated probability:",
  "not 0 or 1, and not 50% unless you really have no idea. The room's market price and a statistical model's price are",
  "given; use them as evidence, and move away from them only for a reason you can state. Reply with JSON only:",
  '{"p": <probability of YES between 0.01 and 0.99>, "why": "<one plain sentence, under 110 characters, for a TV screen>"}.',
].join(" ");

const SCHEMA = {
  type: "object",
  properties: {
    p: { type: "number" },
    why: { type: "string" },
  },
  required: ["p", "why"],
  additionalProperties: false,
};

export function describe(input: AiInput): string {
  const pct = (p: number) => `${Math.round(p * 100)}%`;
  return [
    `Game: ${input.game}${input.sport ? ` (${input.sport})` : ""}.`,
    input.score ? `Score now: ${input.score}.` : "",
    `Question: ${input.question}`,
    `Open for ${Math.round(input.window)} seconds.`,
    `Room's market price: ${pct(input.market)} YES.`,
    typeof input.model === "number" ? `Statistical model: ${pct(input.model)} YES.` : "",
    input.note ? `Pricing note: ${input.note}` : "",
  ]
    .filter(Boolean)
    .join("\n");
}

/** Read the model's JSON: a probability (clamped to 1%..99%) and a short reason; null when it is not usable. */
export function parseCall(text: string): AiCall | null {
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
  const o = raw as { p?: unknown; why?: unknown };
  let p = Number(o?.p);
  if (!Number.isFinite(p)) return null;
  if (p > 1 && p <= 100) p /= 100;
  if (p < 0 || p > 1) return null;
  p = Math.round(Math.min(0.99, Math.max(0.01, p)) * 100) / 100;
  const why = String(o?.why ?? "").replace(/\s+/g, " ").trim().slice(0, 140);
  return { p, why };
}

let client: Anthropic | null = null;

/** Ask Claude for its call. Null on any failure: the game never waits on, or breaks because of, the AI. */
export const askClaude: AiCaller = async (input) => {
  if (!aiEnabled()) return null;
  try {
    client ??= new Anthropic({ timeout: 20_000, maxRetries: 1 });
    const res = await client.beta.messages.create({
      model: AI_MODEL,
      max_tokens: 4000,
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      output_config: { effort: "low", format: { type: "json_schema", schema: SCHEMA } },
      system: SYSTEM,
      messages: [{ role: "user", content: describe(input) }],
    });
    if (res.stop_reason === "refusal") return null;
    const text = res.content.find((b): b is Anthropic.Beta.BetaTextBlock => b.type === "text")?.text ?? "";
    return parseCall(text);
  } catch (e) {
    if (e instanceof Anthropic.APIError) console.error("[ai]", e.status, e.message);
    else console.error("[ai]", e instanceof Error ? e.message : e);
    return null;
  }
};
