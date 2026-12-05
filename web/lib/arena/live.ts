// The arena's live tape: real prices only, labelled with where they came from.
//
// - Crypto and gold: Gemini's public 1-minute candles (the last day) and its live ticker for the current minute.
// - Prediction markets: the live sports board (Gemini Predictions + ESPN, lib/liveBoard.ts): each game in play is a
//   YES contract on the home side, priced at its win probability, sampled every step.
// - Stocks: Yahoo's public chart feed (1-minute bars, delayed), when the server can reach it. Not reachable from
//   every network; when it is not, stocks are simply absent (never invented).
import { boardFast } from "../liveBoard";
import type { Asset, Tape } from "./core";

export interface FetchLike {
  (url: string, init?: { signal?: AbortSignal; headers?: Record<string, string> }): Promise<{ ok: boolean; json(): Promise<unknown> }>;
}

const GEMINI = (process.env.GEMINI_API_BASE || "https://api.gemini.com").replace(/\/$/, "");
export const CRYPTO: { id: string; symbol: string; label: string; kind: "crypto" | "gold" }[] = [
  { id: "BTC", symbol: "btcusd", label: "Bitcoin", kind: "crypto" },
  { id: "ETH", symbol: "ethusd", label: "Ether", kind: "crypto" },
  { id: "SOL", symbol: "solusd", label: "Solana", kind: "crypto" },
  { id: "PAXG", symbol: "paxgusd", label: "Gold (PAXG)", kind: "gold" },
];
export const STOCKS: { id: string; label: string }[] = [
  { id: "NVDA", label: "Nvidia" },
  { id: "AAPL", label: "Apple" },
  { id: "SPY", label: "S&P 500 (SPY)" },
];
const MIN = 60_000;
export const PRED_KEEP = 240;

async function getJson(f: FetchLike, url: string, ms = 3500): Promise<unknown | null> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), ms);
  try {
    const r = await f(url, { signal: ac.signal, headers: { accept: "application/json", "user-agent": "huddle-arena/1.0" } });
    return r.ok ? await r.json() : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** Gemini candles ([[t, o, h, l, c, v], ...], newest first) to {t, c} oldest first. */
export function parseCandles(raw: unknown): { t: number; c: number }[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((r) => (Array.isArray(r) ? { t: Number(r[0]), c: Number(r[4]) } : null))
    .filter((x): x is { t: number; c: number } => !!x && Number.isFinite(x.t) && Number.isFinite(x.c) && x.c > 0)
    .sort((a, b) => a.t - b.t);
}

/** Yahoo chart JSON (chart.result[0].timestamp in s, indicators.quote[0].close) to {t, c} oldest first. */
export function parseYahoo(raw: unknown): { t: number; c: number }[] {
  const res = (raw as { chart?: { result?: { timestamp?: number[]; indicators?: { quote?: { close?: (number | null)[] }[] } }[] } })?.chart?.result?.[0];
  const ts = res?.timestamp ?? [];
  const cl = res?.indicators?.quote?.[0]?.close ?? [];
  const out: { t: number; c: number }[] = [];
  ts.forEach((s, i) => {
    const c = cl[i];
    if (typeof c === "number" && Number.isFinite(c) && c > 0) out.push({ t: s * 1000, c });
  });
  return out;
}

/**
 * Put series on one minute grid ending at `end`, carrying the last price forward over minutes with no trade (and
 * the first price back to the start), so every agent sees aligned bars.
 */
export function onGrid(series: { t: number; c: number }[], start: number, end: number): { t: number[]; px: number[] } {
  const t: number[] = [];
  const px: number[] = [];
  if (!series.length) return { t, px };
  let j = 0;
  let cur = series[0]!.c;
  for (let m = start; m <= end; m += MIN) {
    while (j < series.length && series[j]!.t <= m) cur = series[j++]!.c;
    t.push(m);
    px.push(cur);
  }
  return { t, px };
}

/** The current minute's live price from Gemini's ticker (null when unreachable). */
async function ticker(f: FetchLike, symbol: string): Promise<number | null> {
  const j = (await getJson(f, `${GEMINI}/v1/pubticker/${symbol}`, 2500)) as { last?: string; bid?: string; ask?: string } | null;
  const bid = Number(j?.bid);
  const ask = Number(j?.ask);
  if (Number.isFinite(bid) && Number.isFinite(ask) && bid > 0 && ask > 0) return (bid + ask) / 2;
  const last = Number(j?.last);
  return Number.isFinite(last) && last > 0 ? last : null;
}

export interface Sampled {
  /** Prediction contracts' sampled prices, kept between fetches (the feed has no history for them). */
  pred: Record<string, { label: string; source: string; t: number[]; px: number[] }>;
}

/**
 * Build a fresh tape: a day of crypto and gold candles on one grid with the live price as the last bar, stocks when
 * reachable, and the prediction contracts sampled now (appended to what was kept before).
 */
export async function fetchTape(now: number, kept: Sampled | null, opts: { fetch?: FetchLike; stocks?: boolean; predictions?: boolean } = {}): Promise<{ tape: Tape; sampled: Sampled; notes: string[] }> {
  const f = opts.fetch ?? (fetch as unknown as FetchLike);
  const end = Math.floor(now / MIN) * MIN;
  const start = end - 24 * 60 * MIN;
  const notes: string[] = [];
  const assets: Record<string, Asset> = {};

  const crypto = await Promise.all(
    CRYPTO.map(async (c) => {
      const [candles, live] = await Promise.all([getJson(f, `${GEMINI}/v2/candles/${c.symbol}/1m`), ticker(f, c.symbol)]);
      return { c, series: parseCandles(candles), live };
    }),
  );
  for (const { c, series, live } of crypto) {
    if (!series.length && live === null) continue;
    const s = live !== null ? [...series, { t: end, c: live }] : series;
    const g = onGrid(s, start, end);
    if (g.px.length) assets[c.id] = { id: c.id, label: c.label, kind: c.kind, source: "Gemini", px: g.px, t: g.t };
  }
  if (!Object.keys(assets).length) notes.push("Gemini prices are unreachable right now.");

  if (opts.stocks !== false && process.env.ARENA_STOCKS !== "off") {
    const st = await Promise.all(
      STOCKS.map(async (s) => ({ s, series: parseYahoo(await getJson(f, `https://query1.finance.yahoo.com/v8/finance/chart/${s.id}?range=1d&interval=1m`, 3000)) })),
    );
    let any = false;
    for (const { s, series } of st) {
      if (series.length < 30) continue;
      // Stocks trade in market hours: keep their own minutes (no carrying a closed market across the night).
      const lastT = series[series.length - 1]!.t;
      const g = onGrid(series, Math.max(series[0]!.t - (series[0]!.t % MIN), lastT - 390 * MIN), lastT - (lastT % MIN));
      assets[s.id] = { id: s.id, label: s.label, kind: "stock", source: "Yahoo (delayed)", px: g.px, t: g.t };
      any = true;
    }
    if (!any) notes.push("Stock prices are not reachable from this server, so tonight's arena trades crypto, gold and prediction markets.");
  }

  const pred: Sampled["pred"] = {};
  if (opts.predictions !== false) {
    const board = await boardFast().catch(() => null);
    const games = (board?.games ?? [])
      .filter((g) => g.home.prob !== null && g.home.prob > 0.02 && g.home.prob < 0.98)
      .sort((a, b) => Number(b.live) - Number(a.live) || (b.volume ?? 0) - (a.volume ?? 0))
      .slice(0, 3);
    for (const g of games) {
      const id = `P:${g.id}`.slice(0, 40);
      const prev = kept?.pred[id];
      const t = prev ? [...prev.t] : [];
      const px = prev ? [...prev.px] : [];
      const p = g.home.prob!;
      if (t.length && t[t.length - 1]! === end) px[px.length - 1] = p;
      else {
        t.push(end);
        px.push(p);
      }
      if (px.length > PRED_KEEP) {
        t.splice(0, px.length - PRED_KEEP);
        px.splice(0, px.length - PRED_KEEP);
      }
      const label = `${g.home.short} win${g.live ? " (live)" : ""}`.slice(0, 32);
      pred[id] = { label, source: "Gemini Predictions", t, px };
      assets[id] = { id, label, kind: "prediction", source: "Gemini Predictions", px, t };
    }
    if (!games.length) notes.push("No sports prediction markets are priced right now.");
  }
  return { tape: { at: now, assets }, sampled: { pred }, notes };
}
