// Friends vs. the model vs. Gemini (ported from Huddle packages/shared/src/math/scorecard.ts).
// Brier score per forecaster over resolved questions: mean of (p - outcome)^2 where p is the probability
// given to YES and outcome is 1 for YES, 0 for NO. Lower is better. Pure module.

import { brierDecomposition, hedgeForecast, hedgeWeights, type Resolved } from "./micro/blend";

export interface ScoreEntry {
  /** Room: the YES price when trading locked. */
  room: number;
  /** Model: the YES prior the question opened at (null when there was no model). */
  model: number | null;
  /** Gemini's YES probability at lock (null when not comparable). */
  gemini: number | null;
  /** 1 = YES happened, 0 = NO. */
  outcome: 0 | 1;
  /** The game has a Gemini market but Gemini never priced it (listed, never traded): nothing to compare. */
  geminiUnpriced?: boolean;
  /** "Your call": the crowd's log-pooled call (lib/calls.ts), when anyone called; null or missing otherwise. */
  crowd?: number | null;
}

export interface Scorecard {
  room: number | null;
  model: number | null;
  gemini: number | null;
  /** The crowd's free calls, on the questions anyone called (null when nobody did). */
  crowd?: number | null;
  n: number;
  verdict: string;
  /**
   * The Hedge blend (lib/micro/blend.ts): before each question, weight Room, Model and Gemini by exp(-log loss so
   * far) and average them. Its Brier over the night, and the weights it ends on. Null until a question settles.
   */
  blend?: number | null;
  weights?: { room: number; model: number; gemini: number } | null;
  /**
   * Murphy's decomposition of the room's Brier score (5 bins): reliability (miscalibration, lower is better),
   * resolution (how well the room separated YES from NO, higher is better), uncertainty (the night's base rate).
   * Null under 5 questions, where it is mostly noise.
   */
  murphy?: { reliability: number; resolution: number; uncertainty: number } | null;
}

export function brier(pairs: { p: number; o: 0 | 1 }[]): number | null {
  if (!pairs.length) return null;
  return pairs.reduce((a, { p, o }) => a + (p - o) ** 2, 0) / pairs.length;
}

const r3 = (x: number | null) => (x === null ? null : Math.round(x * 1000) / 1000);

export function buildScorecard(entries: ScoreEntry[]): Scorecard {
  const withModel = entries.filter((e) => typeof e.model === "number");
  const withGemini = entries.filter((e) => typeof e.gemini === "number");
  const room = brier(entries.map((e) => ({ p: e.room, o: e.outcome })));
  const model = brier(withModel.map((e) => ({ p: e.model as number, o: e.outcome })));
  const gemini = brier(withGemini.map((e) => ({ p: e.gemini as number, o: e.outcome })));
  const withCrowd = entries.filter((e) => typeof e.crowd === "number");
  const crowd = brier(withCrowd.map((e) => ({ p: e.crowd as number, o: e.outcome })));
  const roomC = brier(withCrowd.map((e) => ({ p: e.room, o: e.outcome })));
  // Compare like with like: the room against the model on the questions the model priced.
  const roomM = brier(withModel.map((e) => ({ p: e.room, o: e.outcome })));
  const roomG = brier(withGemini.map((e) => ({ p: e.room, o: e.outcome })));
  const modelG = brier(withGemini.filter((e) => typeof e.model === "number").map((e) => ({ p: e.model as number, o: e.outcome })));

  let verdict = "No resolved questions yet.";
  const n = entries.length;
  if (room !== null) verdict = `Room Brier ${room.toFixed(2)} over ${n} question${n === 1 ? "" : "s"}.`;
  if (roomM !== null && model !== null) {
    const diff = Math.abs(roomM - model);
    if (diff < 0.005) verdict = "The room and the model are dead even tonight.";
    else if (roomM < model) verdict = `The room beat the model by ${diff.toFixed(2)} tonight.`;
    else verdict = `The model beat the room by ${diff.toFixed(2)} tonight.`;
  }
  // Gemini is only compared on the questions it priced, and the verdict says how many those were.
  const g = withGemini.length;
  if (n && g && gemini !== null && roomG !== null) {
    const best = Math.min(roomG, modelG ?? Infinity);
    const who = modelG === null || roomG <= modelG ? "the room" : "the model";
    const tail =
      gemini < best - 0.005 ? "Gemini called those best" : gemini > best + 0.005 ? `${who} out-called Gemini on those` : `${who} and Gemini were level on those`;
    verdict += ` Gemini priced ${g} of ${n}: ${tail}.`;
  } else if (n && entries.every((e) => e.geminiUnpriced)) {
    verdict += " Gemini listed this game but never priced it, so there is no Gemini comparison.";
  } else if (n && entries.some((e) => e.geminiUnpriced === false)) {
    verdict += ` Gemini priced none of the ${n} questions.`;
  }
  // Wisdom of crowds vs the market: the free calls against the room's money price, on the questions anyone called.
  if (withCrowd.length >= 2 && crowd !== null && roomC !== null) {
    const c = withCrowd.length;
    verdict += Math.abs(crowd - roomC) < 0.005
      ? ` The free calls and the market were level over ${c}.`
      : crowd < roomC
        ? ` The free calls beat the money market over ${c}.`
        : ` The money market beat the free calls over ${c}.`;
  }
  const hist: Resolved[] = [];
  let sq = 0;
  let nb = 0;
  for (const e of entries) {
    const fc = [e.room, e.model, e.gemini];
    const p = hedgeForecast(fc, hedgeWeights(hist, 3));
    if (p !== null) {
      sq += (p - e.outcome) ** 2;
      nb++;
    }
    hist.push({ forecasts: fc, outcome: e.outcome });
  }
  const w = hist.length ? hedgeWeights(hist, 3) : null;
  return {
    room: r3(room), model: r3(model), gemini: r3(gemini), crowd: r3(crowd), n: entries.length, verdict,
    blend: nb ? r3(sq / nb) : null,
    murphy: entries.length >= 5 ? (({ reliability, resolution, uncertainty }) => ({ reliability: r3(reliability)!, resolution: r3(resolution)!, uncertainty: r3(uncertainty)! }))(brierDecomposition(entries.map((e) => ({ p: e.room, o: e.outcome })), 5)) : null,
    weights: w ? { room: r3(w[0]!)!, model: r3(w[1]!)!, gemini: r3(w[2]!)! } : null,
  };
}
