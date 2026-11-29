// "Your call": a free side game on every question. Anyone in the room (bought in or just watching) states a
// probability for YES before the lock, and is scored with a proper scoring rule when it settles, so the best
// strategy is to say exactly what you believe. Money is not involved.
//
// Points are the Brier skill against a coin flip, in hundredths:
//     pts = 100 * (1 - (p - o)^2 / 0.25)
// 50% scores 0, a perfect 99% call scores about +100, a confident 90% miss scores -224. The Brier score is proper
// (the expected score is maximised by stating your true belief), so "shading" a call to look bold only costs.
// The room also sees the crowd's call: the logarithmic pool (mean log-odds) of everyone's calls, the same pool the
// scorecard uses (lib/micro/blend.ts).

/** One player's running record. `last` keeps the latest calls for a calibration chart. */
export interface CallRecord {
  /** Calls scored. */
  n: number;
  /** Sum of points. */
  pts: number;
  /** Sum of Brier scores (mean = brier / n; lower is better). */
  brier: number;
  /** Calls that beat the room's market price at the lock (a lower Brier score than the price's). */
  beat: number;
  /** Latest scored calls, newest last (at most CALL_HISTORY). */
  last: { p: number; o: 0 | 1; pts: number; q?: string }[];
  /** Calls in a row on the right side of 50% (a 50% call breaks it), and the best run tonight. */
  streak?: number;
  best?: number;
}

export const CALL_MIN = 0.01;
export const CALL_MAX = 0.99;
export const CALL_HISTORY = 40;

/** A stated probability, clamped to 1%..99% and rounded to whole percent; null when it is not a number. */
export function normCall(x: unknown): number | null {
  const p = Number(x);
  if (!Number.isFinite(p)) return null;
  // Accept 0..1 or 1..99 (percent).
  const q = p > 1 ? p / 100 : p;
  if (q < 0 || q > 1) return null;
  return Math.round(Math.min(CALL_MAX, Math.max(CALL_MIN, q)) * 100) / 100;
}

export const brier = (p: number, o: 0 | 1) => (p - o) ** 2;

/** Brier skill against a coin flip, in points (see the header). */
export function callPoints(p: number, o: 0 | 1): number {
  return Math.round(100 * (1 - brier(p, o) / 0.25));
}

/**
 * Score every call on a settled question into the room's records. `market` is the room's price at the lock (for
 * "beat the market"). Returns each caller's points on this question.
 */
export function scoreCalls(
  records: Record<string, CallRecord>,
  calls: Record<string, { p: number }>,
  outcome: 0 | 1,
  market: number | null,
  /** The question's id, so head-to-heads can line up the calls two players both made. */
  qid?: string,
): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [id, c] of Object.entries(calls)) {
    const p = normCall(c.p);
    if (p === null) continue;
    const r = (records[id] ??= { n: 0, pts: 0, brier: 0, beat: 0, last: [] });
    const pts = callPoints(p, outcome);
    r.n += 1;
    r.pts += pts;
    r.brier += brier(p, outcome);
    if (market !== null && brier(p, outcome) < brier(market, outcome)) r.beat += 1;
    r.last.push({ p, o: outcome, pts, ...(qid ? { q: qid } : {}) });
    // Streak: the call leaned the right way (over 50% and YES, or under 50% and NO).
    const right = (p > 0.5 && outcome === 1) || (p < 0.5 && outcome === 0);
    r.streak = right ? (r.streak ?? 0) + 1 : 0;
    r.best = Math.max(r.best ?? 0, r.streak);
    if (r.last.length > CALL_HISTORY) r.last.splice(0, r.last.length - CALL_HISTORY);
    out[id] = pts;
  }
  return out;
}

/** The crowd's call: the logarithmic pool (mean of log-odds) of the calls; null with none. */
export function crowdCall(ps: number[]): number | null {
  const xs = ps.map(normCall).filter((p): p is number => p !== null);
  if (!xs.length) return null;
  const lo = xs.reduce((a, p) => a + Math.log(p / (1 - p)), 0) / xs.length;
  return 1 / (1 + Math.exp(-lo));
}

/**
 * Extremizing ("sharpening") a pooled forecast: push its log-odds out by a factor d. Averaging people who each see
 * part of the evidence leaves the pool underconfident, and d > 1 corrects it (Satopaa et al. 2014; Baron et al.
 * 2014, the Good Judgment Project's aggregation). d = 1 leaves it alone; d < 1 pulls an overconfident room back in.
 */
export function extremize(p: number, d: number): number {
  const q = Math.min(0.99, Math.max(0.01, p));
  return 1 / (1 + Math.exp(-d * Math.log(q / (1 - q))));
}

/** The room's sharpening factor, learned only from questions already settled tonight (never from the one open). */
export const SHARPEN_MIN = 0.5;
export const SHARPEN_MAX = 3;
/** Prior weight, in questions, toward d = 1: a couple of lucky calls do not make the room sharpen hard. */
export const SHARPEN_PRIOR = 4;

/**
 * Fit d by least Brier over the settled (pooled call, outcome) pairs, on a 0.05 grid from 0.5 to 3, then shrink it
 * toward 1 with SHARPEN_PRIOR questions' weight. Under two questions there is nothing to learn from: d = 1.
 */
export function fitSharpen(hist: { p: number; o: 0 | 1 }[]): number {
  if (hist.length < 2) return 1;
  // Start from d = 1 and move only for a strictly better fit, so a flat loss (say every call at 50%) stays at 1.
  const lossAt = (d: number) => hist.reduce((a, { p, o }) => a + (extremize(p, d) - o) ** 2, 0);
  let best = 1;
  let bestLoss = lossAt(1);
  for (let i = 0; i <= (SHARPEN_MAX - SHARPEN_MIN) / 0.05 + 1e-9; i++) {
    const d = SHARPEN_MIN + i * 0.05;
    const loss = lossAt(d);
    if (loss < bestLoss - 1e-9) {
      bestLoss = loss;
      best = d;
    }
  }
  const n = hist.length;
  return Math.round((1 + ((best - 1) * n) / (n + SHARPEN_PRIOR)) * 100) / 100;
}

/** The room's factor so far from its settled entries (scorecard rows): the crowd's call where anyone called. */
export function sharpenFromEntries(entries: { room: number; outcome: 0 | 1; crowd?: number | null; calls?: boolean }[]): number {
  return fitSharpen(
    entries.flatMap((e) => {
      const c = typeof e.crowd === "number" ? e.crowd : e.calls ? e.room : null;
      return c === null ? [] : [{ p: c, o: e.outcome }];
    }),
  );
}

/**
 * Calibration: calls in five bins (0-20%, ..., 80-100%), each with how often it happened. A well-calibrated caller's
 * 70-80% calls come true about 75% of the time.
 */
export function calibration(last: CallRecord["last"]): { lo: number; hi: number; n: number; said: number; happened: number }[] {
  const bins = [0, 0.2, 0.4, 0.6, 0.8].map((lo) => ({ lo, hi: lo + 0.2, n: 0, said: 0, happened: 0 }));
  for (const c of last) {
    const b = bins[Math.min(4, Math.floor(c.p * 5))]!;
    b.n += 1;
    b.said += c.p;
    b.happened += c.o;
  }
  return bins.map((b) => ({ lo: b.lo, hi: b.hi, n: b.n, said: b.n ? b.said / b.n : 0, happened: b.n ? b.happened / b.n : 0 }));
}

/** The room's callers, best first: points, then fewer calls (sharper per call), then name. */
export function callBoard(records: Record<string, CallRecord>, name: (id: string) => string): { id: string; name: string; pts: number; n: number; brier: number; beat: number; streak: number; best: number }[] {
  return Object.entries(records)
    .filter(([, r]) => r.n > 0)
    .map(([id, r]) => ({ id, name: name(id), pts: r.pts, n: r.n, brier: r.brier / r.n, beat: r.beat, streak: r.streak ?? 0, best: r.best ?? 0 }))
    .sort((a, b) => b.pts - a.pts || a.n - b.n || a.name.localeCompare(b.name));
}

/**
 * Head to head: for each other caller, both players' points on the questions they both called (from the recent
 * history each record keeps). Most shared calls first.
 */
export function rivals(records: Record<string, CallRecord>, me: string, name: (id: string) => string): { name: string; shared: number; mine: number; theirs: number }[] {
  const mine = new Map((records[me]?.last ?? []).filter((c) => c.q).map((c) => [c.q!, c.pts]));
  if (!mine.size) return [];
  const out: { name: string; shared: number; mine: number; theirs: number }[] = [];
  for (const [id, r] of Object.entries(records)) {
    if (id === me) continue;
    let shared = 0;
    let a = 0;
    let b = 0;
    for (const c of r.last) {
      if (!c.q || !mine.has(c.q)) continue;
      shared++;
      a += mine.get(c.q)!;
      b += c.pts;
    }
    if (shared) out.push({ name: name(id), shared, mine: a, theirs: b });
  }
  return out.sort((x, y) => y.shared - x.shared || Math.abs(y.mine - y.theirs) - Math.abs(x.mine - x.theirs));
}

/**
 * Last one standing (a survivor pool over the night's questions). Every call is also a pick: over 50% picks YES,
 * under 50% picks NO, exactly 50% picks nothing. A round starts on the first settled question anyone called, with
 * everyone who called it (at least two). Each settled question then knocks out whoever was still standing and picked wrong, picked
 * nothing, or did not call. If that would knock out everyone left, nobody goes out (the usual survivor rule). When
 * one is left they win the round, and the next called question starts a new one. Claude's calls are not in it.
 */
export interface Survivor {
  /** Round number, from 1. */
  round: number;
  /** Still standing in this round (player ids). Empty between rounds. */
  alive: string[];
  /** Knocked out this round: player id -> the round's question number it happened on (1 = the round's first). */
  out: Record<string, number>;
  /** Questions settled in this round. */
  n: number;
  /** Past round winners, latest last (player ids). */
  winners: string[];
}

export function stepSurvivor(s: Survivor | undefined, calls: Record<string, { p: number }>, outcome: 0 | 1, aiId: string): Survivor {
  const st: Survivor = s ? { ...s, alive: [...s.alive], out: { ...s.out }, winners: [...s.winners] } : { round: 0, alive: [], out: {}, n: 0, winners: [] };
  const right = (id: string) => {
    const c = calls[id];
    return !!c && (outcome === 1 ? c.p > 0.5 : c.p < 0.5);
  };
  if (!st.alive.length) {
    // A new round: everyone who called this question is in it.
    // It takes two to make it a contest.
    const callers = Object.keys(calls).filter((id) => id !== aiId);
    if (callers.length < 2) return st;
    st.round += 1;
    st.alive = callers;
    st.out = {};
    st.n = 0;
  }
  st.n += 1;
  const survivors = st.alive.filter(right);
  // Everyone left would go out at once: they all survive this one.
  if (survivors.length === 0) return st;
  for (const id of st.alive) if (!survivors.includes(id)) st.out[id] = st.n;
  st.alive = survivors;
  if (survivors.length === 1) {
    st.winners.push(survivors[0]!);
    st.alive = [];
  }
  return st;
}
