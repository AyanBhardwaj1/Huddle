// Ladder moments in the lobby: one "Call it!" opens linked micromarkets (convert? then TD this drive?) that
// share one combinatorial market maker (lib/micro/combo.ts). Leg 0 is the question every screen already shows;
// phones also trade the next legs, the parlay, and "next leg if this one hits". When the host settles a leg,
// trading reopens on the next one at its conditional price; payouts come from the joint state at the end.
//
// The state is plain JSON on the Market (Market.ladder). Money is in cents at the edges, dollars inside.
import * as combo from "./micro/combo";
import { and, lit, type Mask } from "./micro/space";
import { nbaFreeThrowLadder, nbaTimeoutLadder, nflThirdDownLadder, soccerCornerLadder, type Ladder } from "./micro/ladder";
import type { GameState } from "./replay/types";
import type { Side } from "./lmsr";

/** A leg as a ladder is built from (lib/micro/ladder.ts Leg). */
export interface LadderLegInput {
  text: string;
  short: string;
  tag?: string;
  prior: number;
}

export interface LadderLeg {
  text: string;
  short: string;
  tag: string;
  /** Model probability when the ladder opened (marginal). */
  prior: number;
  outcome: Side | null;
  /** Room's price of this leg when trading on it last locked (for the scorecard). */
  priceAtLock: number | null;
  /** Model probability when this leg became the active one (conditional on earlier legs). */
  modelWhenActive: number | null;
}

export interface LadderBet {
  at: number;
  playerId: string;
  name: string;
  target: string;
  label: string;
  cents: number;
  /** Dollars paid out per share if it wins. */
  shares: number;
}

export interface LadderState {
  kind: string;
  rationale: string;
  legs: LadderLeg[];
  /** Index of the leg the main card shows and the host settles next. */
  active: number;
  combo: combo.ComboMarket;
  /** Dollars each player is owed in each joint state (2^k entries). */
  holdings: Record<string, number[]>;
  /** Cents each player paid in (refunded if the ladder is voided). */
  spent: Record<string, number>;
  /** Cents each player's holdings are worth at market prices (boards rank by it). */
  marks: Record<string, number>;
  bets: LadderBet[];
  parlayAtOpen: number;
  independentParlay: number;
  /** Seconds of trading after each leg settles. */
  stepSecs: number;
  /**
   * Replay games: the last leg settles itself from the play-by-play (lobby tick). td_drive: YES once the offense
   * has scored 6+ more points, NO when the ball changes hands or the game ends. period_win: at the end of the
   * period, YES if the team outscored the other in it.
   */
  auto?: { kind: "td_drive"; offense: "home" | "away"; score: number; period?: number } | { kind: "period_win"; team: "home" | "away"; period: number };
}

/** Which moments open a ladder, and how to build it from the game state. */
export const LADDER_MOMENTS: Record<string, (ctx: { state?: GameState | null; leg0: { text: string; short: string; prior: number } }) => Ladder> = {
  third_down: ({ state, leg0 }) => {
    const l = nflThirdDownLadder({
      distance: state?.distance ?? undefined,
      yardline: state?.yardline ?? undefined,
      secondsRemaining: state?.secondsRemaining ?? undefined,
    });
    return withLeg0(l, leg0);
  },
  free_throws: ({ leg0 }) => {
    const name = /^Will (.+) make both/.exec(leg0.text)?.[1];
    return nbaFreeThrowLadder({ player: name });
  },
  corner: () => soccerCornerLadder(),
  timeout: ({ state, leg0 }) => withLeg0(nbaTimeoutLadder(state), leg0),
};

/** Keep the moment's own wording for leg 0 (the kiosk and TV already show it); the price comes from the ladder model. */
function withLeg0(l: Ladder, leg0: { text: string; short: string; prior: number }): Ladder {
  return { ...l, legs: [{ ...l.legs[0]!, text: leg0.text, short: leg0.short }, ...l.legs.slice(1)] };
}

export function hasLadder(kind: string): boolean {
  return kind in LADDER_MOMENTS;
}

export function createLadderState(l: Ladder, b: number, stepSecs = 20): LadderState {
  return {
    kind: l.kind,
    rationale: l.rationale,
    legs: l.legs.map((g, i) => ({ text: g.text, short: g.short, tag: g.tag ?? g.short.replace(/\?$/, ""), prior: g.prior, outcome: null, priceAtLock: null, modelWhenActive: i === 0 ? g.prior : null })),
    active: 0,
    combo: combo.createCombo(l.joint, b),
    holdings: {},
    spent: {},
    marks: {},
    bets: [],
    parlayAtOpen: l.parlay,
    independentParlay: l.independentParlay,
    stepSecs,
  };
}

// ---------------------------------------------------------------- targets

export interface Target {
  id: string;
  label: string;
  /** Event the shares pay on. */
  event: Mask;
  /** Conditional bets: refunded unless this happens. */
  given?: Mask;
}

/**
 * Parse a target id:
 *   leg:<i>:yes|no      a leg
 *   parlay              every open leg YES (and the settled ones as they went)
 *   if:<i>              leg i YES, refunded unless leg i-1 is YES
 */
export function parseTarget(s: LadderState, id: string): Target {
  const k = s.combo.k;
  // A slip of moments from different games: once a leg has settled, another game may already be decided while the
  // host settles in order, so only the current leg (the main card) trades from then on.
  if (s.kind === "live.parlay" && s.legs.some((g) => g.outcome) && !new RegExp(`^leg:${s.active}:(yes|no)$`).test(id)) {
    throw new Error("Only the current leg trades now: the other games may already be decided");
  }
  const leg = /^leg:(\d):(yes|no)$/.exec(id);
  if (leg) {
    const i = Number(leg[1]);
    if (i >= k) throw new Error("No such leg");
    if (s.legs[i]!.outcome) throw new Error("That leg is settled");
    const yes = leg[2] === "yes";
    return { id, label: `${s.legs[i]!.short.replace(/\?$/, "")}: ${yes ? "Yes" : "No"}`, event: lit(k, i, yes) };
  }
  if (id === "parlay") {
    const open = s.legs.map((g, i) => (g.outcome ? -1 : i)).filter((i) => i >= 0);
    if (open.length < 2) throw new Error("The parlay needs two open legs");
    const tags = s.legs.filter((g) => !g.outcome).map((g) => g.tag);
    return { id, label: tags.length > 2 ? `Parlay: all ${tags.length} legs` : `Parlay: ${tags.join(" + ")}`, event: and(...open.map((i) => lit(k, i))) };
  }
  const cond = /^if:(\d)$/.exec(id);
  if (cond) {
    const i = Number(cond[1]);
    if (i < 1 || i >= k) throw new Error("No such leg");
    if (s.legs[i]!.outcome || s.legs[i - 1]!.outcome) throw new Error("Both legs must still be open");
    return { id, label: `${s.legs[i]!.tag} if ${softCase(s.legs[i - 1]!.tag)} hits`, event: lit(k, i), given: lit(k, i - 1) };
  }
  throw new Error("Unknown bet");
}

/** "Convert" -> "convert" inside a sentence, but never a team name ("Steelers 2nd Q" stays as it is). */
const GENERIC = new Set(["Convert", "On", "Score", "Lead", "Win", "Goal", "Tied", "A", "An", "Another", "Both", "Goes", "Decided", "Make", "Ball"]);
function softCase(tag: string): string {
  const first = tag.split(" ")[0] ?? "";
  return GENERIC.has(first) ? first.toLowerCase() + tag.slice(first.length) : tag;
}

export function priceOf(s: LadderState, t: Target): number {
  return t.given ? combo.priceGiven(s.combo, t.event, t.given) ?? 0 : combo.price(s.combo, t.event);
}

/** Price of the active leg's YES (the main card's number). */
export function activePrice(s: LadderState): number {
  return combo.price(s.combo, lit(s.combo.k, s.active));
}

// ---------------------------------------------------------------- trading

export function ladderBuy(s: LadderState, player: { id: string; name: string }, targetId: string, cents: number, now: number): { shares: number; price: number; priceAfter: number; label: string } {
  const t = parseTarget(s, targetId);
  const dollars = cents / 100;
  const before = priceOf(s, t);
  if (!(before > 0.001)) throw new Error("That can no longer happen");
  const fill = t.given ? combo.spendGiven(s.combo, t.event, t.given, dollars) : combo.spend(s.combo, t.event, dollars);
  s.combo = fill.market;
  s.holdings[player.id] = combo.addPayoff(s.holdings[player.id], fill.payoff);
  s.spent[player.id] = (s.spent[player.id] ?? 0) + cents;
  s.bets.push({ at: now, playerId: player.id, name: player.name, target: t.id, label: t.label, cents, shares: fill.shares });
  if (s.bets.length > 80) s.bets.splice(0, s.bets.length - 80);
  remark(s);
  return { shares: fill.shares, price: before, priceAfter: priceOf(s, t), label: t.label };
}

/** Shares a conditional bet buys for `dollars` (combo.spendGiven's closed form, without placing it). */
function sharesGiven(s: LadderState, t: Target, dollars: number): number {
  const pab = combo.priceGiven(s.combo, t.event, t.given!);
  if (pab === null || pab <= 0) return 0;
  return s.combo.b * (Math.log(Math.exp(dollars / s.combo.b) - 1 + pab) - Math.log(pab));
}

/** Recompute every player's mark-to-market value (cents). */
export function remark(s: LadderState): void {
  for (const [pid, h] of Object.entries(s.holdings)) s.marks[pid] = Math.max(0, Math.round(combo.positionStats(s.combo, h).mark * 100));
}

/** Settle the active leg. Returns the next leg to trade, or null when the ladder is done. */
export function settleLeg(s: LadderState, outcome: Side, priceAtLock: number): { next: number | null; model: number | null } {
  const i = s.active;
  s.legs[i]!.outcome = outcome;
  s.legs[i]!.priceAtLock = priceAtLock;
  s.combo = combo.resolveQuestion(s.combo, i, outcome === "yes").market;
  remark(s);
  const next = s.legs.findIndex((g) => !g.outcome);
  if (next < 0) return { next: null, model: null };
  s.active = next;
  // The model's conditional for the next leg: the prior joint restricted to what happened.
  const k = s.combo.k;
  const happened = and(...s.legs.map((g, j) => (g.outcome ? lit(k, j, g.outcome === "yes") : lit(k, j, true).map(() => 1))));
  const prior = s.combo.prior;
  let num = 0;
  let den = 0;
  prior.forEach((p, st) => {
    if (happened[st] !== 1) return;
    den += p;
    if ((st >> next) & 1) num += p;
  });
  const model = den > 0 ? num / den : null;
  s.legs[next]!.modelWhenActive = model;
  return { next, model };
}

/** Cents each player is paid once every leg is settled. */
export function payouts(s: LadderState): Record<string, number> {
  const st = combo.finalState(s.combo);
  if (st === null) throw new Error("Ladder not finished");
  const out: Record<string, number> = {};
  for (const [pid, h] of Object.entries(s.holdings)) {
    const cents = Math.floor((h[st] ?? 0) * 100 + 1e-6);
    if (cents > 0) out[pid] = cents;
  }
  return out;
}

/** Void: everyone gets back what they paid. */
export function refunds(s: LadderState): Record<string, number> {
  return { ...s.spent };
}

// ---------------------------------------------------------------- view

export interface LadderOption {
  id: string;
  label: string;
  /** Price 0..1 (what one $1 share costs). */
  price: number;
  /** Dollars back per $1 staked at this price. */
  pays: number;
  /** Exact cents back if it hits, for the phone's stake chips (price impact included): cents staked -> cents back. */
  gets: Record<string, number>;
}

/** The phone's stake chips (components/phone/LadderPanel.tsx). */
export const LADDER_CHIPS = [100, 200, 500];

export function ladderView(s: LadderState, me: string | null) {
  const k = s.combo.k;
  const options: LadderOption[] = [];
  const add = (id: string) => {
    try {
      const t = parseTarget(s, id);
      const p = priceOf(s, t);
      const gets: Record<string, number> = {};
      for (const c of LADDER_CHIPS) {
        const x = t.given ? sharesGiven(s, t, c / 100) : combo.sharesForSpend(s.combo, t.event, c / 100);
        gets[c] = Math.floor(x * 100 + 1e-6);
      }
      options.push({ id, label: t.label, price: p, pays: p > 0 ? 1 / p : 0, gets });
    } catch {
      /* not tradeable now */
    }
  };
  for (let i = 0; i < k; i++) if (i !== s.active) {
    add(`leg:${i}:yes`);
    add(`leg:${i}:no`);
  }
  add("parlay");
  for (let i = 1; i < k; i++) add(`if:${i}`);
  const hold = me ? s.holdings[me] : undefined;
  const probs = combo.stateProbs(s.combo);
  const scenarios = hold
    ? probs
        .map((p, st) => ({ st, p, cents: Math.floor((hold[st] ?? 0) * 100 + 1e-6) }))
        .filter((x) => s.combo.alive[x.st] === 1)
        .map((x) => ({
          label: s.legs.map((g, i) => `${g.tag} ${(x.st >> i) & 1 ? "✓" : "✗"}`).join(" · "),
          prob: x.p,
          cents: x.cents,
        }))
    : null;
  return {
    kind: s.kind,
    rationale: s.rationale,
    active: s.active,
    legs: s.legs.map((g, i) => ({
      text: g.text, short: g.short, tag: g.tag, prior: g.prior, outcome: g.outcome,
      price: g.outcome ? (g.outcome === "yes" ? 1 : 0) : combo.price(s.combo, lit(k, i)),
    })),
    parlay: s.legs.filter((g) => !g.outcome).length >= 2 ? combo.price(s.combo, and(...s.legs.map((g, i) => (g.outcome ? null : lit(k, i))).filter((x): x is Mask => !!x))) : null,
    parlayAtOpen: s.parlayAtOpen,
    independentParlay: s.independentParlay,
    options,
    bets: s.bets.slice(-8).reverse().map((b) => ({ name: b.name, label: b.label, cents: b.cents, at: b.at })),
    volume: Object.values(s.spent).reduce((a, b) => a + b, 0),
    mine: me ? { spent: s.spent[me] ?? 0, mark: s.marks[me] ?? 0, scenarios } : null,
    houseBound: combo.lossBound(s.combo),
  };
}

export type LadderView = ReturnType<typeof ladderView>;
