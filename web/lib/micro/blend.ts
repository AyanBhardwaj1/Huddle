// Forecast aggregation for micromarkets: who to believe when the model, Gemini and the room disagree.
//
// Logarithmic opinion pool (a weighted average in log-odds space, the only pooling rule that is
// "externally Bayesian": pooling then updating on shared evidence equals updating then pooling):
//
//   logit p = sum_i w_i logit p_i                       sum_i w_i = 1, or > 1 to extremize
//
// Weights are learned online with exponential weights (Hedge) on log loss:
//
//   w_i proportional to exp(-eta * L_i),   L_i = sum_t -ln p_i,t(outcome_t)
//
// With eta = 1 the linear mixture sum_i w_i p_i is the Bayesian model average, and because log loss is
// 1-exp-concave its total loss is at most the best single forecaster's plus ln N, on any sequence of results
// (hedgeForecast). The log pool with the same weights is sharper but has no such guarantee; we offer both.
// See docs/micromarkets.md, section 7.
//
// Pure module.

const EPS = 1e-6;

export const logit = (p: number): number => {
  const q = Math.min(1 - EPS, Math.max(EPS, p));
  return Math.log(q / (1 - q));
};

export const sigmoid = (z: number): number => 1 / (1 + Math.exp(-z));

/** Weighted log-odds average. Weights need not sum to 1 (a sum above 1 extremizes). Missing forecasts are skipped. */
export function logPool(ps: (number | null | undefined)[], ws: number[]): number | null {
  let z = 0;
  let wsum = 0;
  let total = 0;
  ps.forEach((p, i) => {
    if (typeof p !== "number" || !Number.isFinite(p)) return;
    z += ws[i]! * logit(p);
    wsum += ws[i]!;
  });
  for (const w of ws) total += w;
  if (wsum <= 0) return null;
  // Renormalise over the forecasts present, keeping the overall extremization factor.
  return sigmoid((z / wsum) * total);
}

/** Linear pool, for comparison (always less sharp than the log pool). */
export function linearPool(ps: number[], ws: number[]): number {
  const s = ws.reduce((a, b) => a + b, 0);
  return ps.reduce((a, p, i) => a + p * ws[i]!, 0) / s;
}

export function logLoss(p: number, outcome: 0 | 1): number {
  return -Math.log(outcome ? Math.max(EPS, p) : Math.max(EPS, 1 - p));
}

export function brierLoss(p: number, outcome: 0 | 1): number {
  return (p - outcome) ** 2;
}

export interface Resolved {
  /** One forecast per forecaster (null = it did not price this question). */
  forecasts: (number | null)[];
  outcome: 0 | 1;
}

/** The Hedge mixture forecast: sum_i w_i p_i over the forecasters present (renormalised). */
export function hedgeForecast(ps: (number | null)[], ws: number[]): number | null {
  let s = 0;
  let wsum = 0;
  ps.forEach((p, i) => {
    if (typeof p !== "number") return;
    s += ws[i]! * p;
    wsum += ws[i]!;
  });
  return wsum > 0 ? s / wsum : null;
}

/**
 * Hedge weights after the resolved questions. A forecaster that skipped a question is charged the loss of the
 * mixture forecast on it (so skipping is neither rewarded nor punished).
 */
export function hedgeWeights(history: Resolved[], nForecasters: number, eta = 1): number[] {
  const loss = new Array(nForecasters).fill(0);
  let w = new Array(nForecasters).fill(1 / nForecasters);
  for (const h of history) {
    const pooled = hedgeForecast(h.forecasts, w) ?? 0.5;
    h.forecasts.forEach((p, i) => {
      loss[i] += logLoss(typeof p === "number" ? p : pooled, h.outcome);
    });
    const m = Math.min(...loss);
    const e = loss.map((l) => Math.exp(-eta * (l - m)));
    const s = e.reduce((a, b) => a + b, 0);
    w = e.map((x) => x / s);
  }
  return w;
}

/** Regret bound of the eta = 1 mixture on log loss: ln(N) nats in total, however many questions. */
export function hedgeRegretBound(nForecasters: number, eta = 1): number {
  return Math.log(nForecasters) / eta;
}

export interface CalibrationBin {
  lo: number;
  hi: number;
  n: number;
  meanForecast: number;
  hitRate: number;
}

/** Reliability diagram: bucket forecasts and compare the average forecast with how often YES happened. */
export function calibration(pairs: { p: number; o: 0 | 1 }[], bins = 5): CalibrationBin[] {
  const out: CalibrationBin[] = [];
  for (let b = 0; b < bins; b++) {
    const lo = b / bins;
    const hi = (b + 1) / bins;
    const inBin = pairs.filter(({ p }) => p >= lo && (b === bins - 1 ? p <= hi : p < hi));
    if (!inBin.length) continue;
    out.push({
      lo, hi, n: inBin.length,
      meanForecast: inBin.reduce((a, x) => a + x.p, 0) / inBin.length,
      hitRate: inBin.reduce((a, x) => a + x.o, 0) / inBin.length,
    });
  }
  return out;
}

/**
 * Murphy's decomposition of the Brier score: BS = reliability - resolution + uncertainty.
 * Reliability (lower is better) is miscalibration; resolution (higher is better) is how much the forecasts
 * separate YES questions from NO ones; uncertainty is the base rate's own variance.
 */
export function brierDecomposition(pairs: { p: number; o: 0 | 1 }[], bins = 5): { brier: number; reliability: number; resolution: number; uncertainty: number } {
  const n = pairs.length;
  if (!n) return { brier: 0, reliability: 0, resolution: 0, uncertainty: 0 };
  const base = pairs.reduce((a, x) => a + x.o, 0) / n;
  const cal = calibration(pairs, bins);
  const reliability = cal.reduce((a, c) => a + c.n * (c.meanForecast - c.hitRate) ** 2, 0) / n;
  const resolution = cal.reduce((a, c) => a + c.n * (c.hitRate - base) ** 2, 0) / n;
  const brier = pairs.reduce((a, x) => a + (x.p - x.o) ** 2, 0) / n;
  return { brier, reliability, resolution, uncertainty: base * (1 - base) };
}
