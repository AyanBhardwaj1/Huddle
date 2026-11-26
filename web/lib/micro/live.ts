// Timed micromarkets priced from tonight's game, not just the league: the Gamma-Poisson posterior of
// hazard.ts fed with the game state (goals so far and the minute; made threes and the clock).
import { NBA } from "../replay/nba";
import { defaultGoalRates, SOCCER_TABLE } from "../replay/soccer";
import type { GameState } from "../replay/types";
import { meanRate, observe, pAnyIn, poissonAnyIn, ratePrior, type RatePosterior } from "./hazard";

/** Prior strength: the league rate counts as this many minutes of play (one full match; half an NBA game). */
export const GOAL_TAU_MIN = 90;
export const THREE_TAU_MIN = 24;

export interface WindowPrice {
  p: number;
  /** The same window at the league rate with no uncertainty (what the old model said). */
  league: number;
  post: RatePosterior;
  /** Events and minutes of tonight's game folded in. */
  seen: { events: number; minutes: number };
  /** Posterior mean rate scaled to a full game (goals per 90, threes per 48). */
  perGame: number;
  leaguePerGame: number;
}

/** P(a goal in the next `minutes`), learning tonight's scoring rate from the score and the clock. */
export function goalWindow(state: GameState | null | undefined, minutes: number): WindowPrice {
  const r = defaultGoalRates(SOCCER_TABLE);
  const perMin = (r.home + r.away) / 90;
  const live = state && state.status !== "pre" && typeof state.minute === "number";
  const played = live ? Math.min(120, Math.max(0, state.minute!)) : 0;
  const goals = live ? state.score.home + state.score.away : 0;
  const post = observe(ratePrior(perMin, GOAL_TAU_MIN), goals, played);
  return {
    p: pAnyIn(post, minutes), league: poissonAnyIn(perMin, minutes), post,
    seen: { events: goals, minutes: played }, perGame: meanRate(post) * 90, leaguePerGame: perMin * 90,
  };
}

/** P(a made three in the next `seconds` of game clock), learning tonight's rate from made threes so far. */
export function threeWindow(state: GameState | null | undefined, seconds: number): WindowPrice {
  const perMin = NBA.threesPerMinute;
  const live = state && state.status !== "pre" && typeof state.secondsRemaining === "number";
  const played = live ? Math.max(0, (NBA.gameSeconds - state.secondsRemaining!) / 60) : 0;
  const threes = live ? (state.counters.threes_home ?? 0) + (state.counters.threes_away ?? 0) : 0;
  const post = observe(ratePrior(perMin, THREE_TAU_MIN), threes, played);
  return {
    p: pAnyIn(post, seconds / 60), league: poissonAnyIn(perMin, seconds / 60), post,
    seen: { events: threes, minutes: played }, perGame: meanRate(post) * 48, leaguePerGame: perMin * 48,
  };
}
