"use client";
// The AI Agent Arena: AI trading agents with different brains trade live markets in 15-minute rounds. Watch every
// agent's equity, positions and reasons; bet arena points on who finishes on top (an LMSR market, next to Monte
// Carlo fair odds); see how they all did over the last day; build your own agent and send it into the next round.
// Engine and math: lib/arena (docs/arena.md).
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Wordmark } from "@/components/huddle";
import { cx } from "@/components/phone/ui";
import { moveTo, sizeBet } from "@/lib/arena/market";
import { Qr } from "@/components/Qr";
import { canon, verifyProofAsync, type Entry, type Step } from "@/lib/arena/ledger-core";

type View = {
  now: number;
  round: { id: number; start: number; end: number; step: number; open: boolean; closesAt: number; len: number; stepMs: number };
  tape: { id: string; label: string; kind: string; source: string; last: number | null; chg: number; spark: number[] }[];
  agents: Agent[];
  market: { b: number; propB?: number; open: boolean };
  me: { pid: string; name: string; points: number; shares: Record<string, number>; value?: Record<string, number>; spent: number; won: number; orders?: MyOrder[]; locked?: number } | null;
  book?: Record<string, { bids: [number, number][]; asks: [number, number][] }>;
  trades?: { key: string; px: number; lots: number; buyer: string; seller: string; t: number; mine: boolean }[];
  bettors: { pid: string; name: string; points: number; won?: number; played?: number }[];
  league?: { code: string; name: string; start: number; members: number; created: number; mine: boolean } | null;
  house?: House;
  history: { id: number; winner: string; name: string; color: string; ret: number; at: number; priced: number | null; tied?: string[] }[];
  season: Season;
  notes: string[];
  builder: {
    archetypes: { key: string; label: string; logic: string; formula: string; universe: string[]; params: { key: string; label: string; min: number; max: number; step: number; def: number; hint: string }[] }[];
    markets: string[];
    colors: string[];
    mine: string[];
    max: number;
  };
  claude: boolean;
};
type Agent = {
  id: string; name: string; color: string; persona: string; archetype: string; style: string; logic: string; formula: string;
  params: { key: string; label: string; value: number }[]; universe: string[]; custom: boolean;
  rank: number; mine: boolean; equity: number; ret: number; sharpe: number | null; maxDd: number; hit: number | null; trades: number;
  weights: Record<string, number>; why: string; whyAt: number; curve: number[];
  recent: { t: number; asset: string; side: "buy" | "sell"; px: number; notional: number; why: string }[];
  price: number | null; fair: number | null;
  prop: { yes: number | null; fair: number | null };
};
type MyOrder = { id: number; key: string; side: "bid" | "ask"; px: number; lots: number; left: number };
type RouteSum = { total: number; ammOnly: number; gain: number; book: { lots: number; points: number }; amm: { points: number; shares: number } };
/** "Trend Rider wins" / "… in profit" / "… flat or down" for a bet key. */
function keyLabel(v: View, key: string): string {
  const m = /^p(y|n):(.+)$/.exec(key);
  const ag = v.agents.find((x) => x.id === (m ? m[2] : key));
  return `${ag?.name ?? key} ${m ? (m[1] === "y" ? "in profit" : "flat or down") : "wins"}`;
}
/** Where a routed bet went, in one sentence. */
function routeLine(r: RouteSum | null | undefined, unit: "shares" | "points"): string {
  if (!r || r.book.lots === 0) return "";
  const via = `${r.book.lots} lot${r.book.lots === 1 ? "" : "s"} from the order book${r.amm.points >= 1 || r.amm.shares >= 1 ? " and the rest through the market maker" : ""}`;
  return ` Routed ${via}: ${r.gain > 0 ? `${Math.floor(r.gain)} more ${unit}` : "the same"} than the market maker alone.`;
}
type Forecast = { brier: number | null; log: number | null; top: number | null };
type Season = {
  agents: { id: string; name: string; color: string; rounds: number; wins: number; winRate: number; meanRet: number; sdRet: number | null; t: number | null; best: number; worst: number; beatMonkey: number | null }[];
  calib: { rounds: number; market: Forecast; fair: Forecast; leader: "market" | "fair" | "even" | null };
};
type Diversity = {
  ids: string[];
  corr: (number | null)[][];
  effN: number | null;
  active: number;
  twins: Record<string, { id: string; rho: number } | null>;
  blend: { ret: number; sharpe: number; maxDd: number } | null;
  avg: { sharpe: number; maxDd: number } | null;
};
type Sweep = {
  axes: { key: string; label: string; values: number[] }[];
  grid: number[][];
  near: [number, number];
  chosen: { ret: number; sharpe: number; maxDd: number; trades: number };
  profitable: number;
  median: number;
  trades: number[][];
  best: { at: [number, number]; ret: number; trades: number };
  rank: number;
  cells: number;
};
type Luck = { p: number; adj: number; n: number; median: number; p90: number };
type Backtest = { diversity?: Diversity; luck?: Record<string, Luck>; rows: { id: string; name: string; color: string; mine?: boolean; stats: { ret: number; sharpe: number; maxDd: number; trades: number; hit: number | null }; curve: number[] }[]; bars: number; from: number; to: number };

const TOKEN_KEY = "huddle:arena-token";
const LEAGUES_KEY = "huddle:arena-leagues";
/** The league this page plays in (from ?league=CODE), or null for the public arena. Set once on load. */
let LEAGUE: string | null = null;
type Recent = { code: string; name: string };
function recentLeagues(): Recent[] {
  try {
    const j = JSON.parse(localStorage.getItem(LEAGUES_KEY) ?? "[]") as Recent[];
    return Array.isArray(j) ? j.filter((x) => x && typeof x.code === "string").slice(0, 8) : [];
  } catch {
    return [];
  }
}
function rememberLeague(r: Recent) {
  try {
    localStorage.setItem(LEAGUES_KEY, JSON.stringify([r, ...recentLeagues().filter((x) => x.code !== r.code)].slice(0, 8)));
  } catch {
    /* private mode */
  }
}
const NAME_KEY = "huddle:arena-name";
const pct = (x: number, d = 1) => `${x > 0 ? "+" : x < 0 ? "−" : ""}${Math.abs(x * 100).toFixed(d)}%`;
const odds = (p: number | null) => (p === null ? "–" : p < 0.005 ? "<1%" : p > 0.995 ? ">99%" : `${Math.round(p * 100)}%`);
const money = (x: number) => `$${x.toLocaleString("en-US", { maximumFractionDigits: 0 })}`;
const fmtPx = (x: number | null, kind: string) => (x === null ? "–" : kind === "prediction" ? `${Math.round(x * 100)}%` : x >= 1000 ? x.toLocaleString("en-US", { maximumFractionDigits: 0 }) : x >= 10 ? x.toFixed(2) : x.toFixed(3));
const clock = (ms: number) => {
  const s = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};

function token(): string {
  try {
    let t = localStorage.getItem(TOKEN_KEY);
    if (!t) {
      t = `${crypto.randomUUID()}${crypto.randomUUID()}`.replace(/-/g, "").slice(0, 40);
      localStorage.setItem(TOKEN_KEY, t);
    }
    return t;
  } catch {
    return "";
  }
}

async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  // Every arena read and write goes to this page's league: the query for the view, the body for actions.
  if (LEAGUE && (path === "/api/arena" || path === "/api/arena/statement")) path += `?league=${LEAGUE}`;
  if (LEAGUE && typeof init.body === "string" && /^\/api\/arena\/(bet|sell|agents|order|cancel|risk)$/.test(path)) {
    init = { ...init, body: JSON.stringify({ ...JSON.parse(init.body), league: LEAGUE }) };
  }
  const r = await fetch(path, { ...init, headers: { "content-type": "application/json", "x-arena-token": token(), ...(init.headers ?? {}) } });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error((j as { error?: string }).error || `HTTP ${r.status}`);
  return j as T;
}

/** A line through `ys`, scaled to the box; a dashed baseline at `base` when given. */
function Spark({ ys, w = 120, h = 34, color = "currentColor", base, className, fill = false, label }: { ys: number[]; w?: number; h?: number; color?: string; base?: number; className?: string; fill?: boolean; label?: string }) {
  if (ys.length < 2) return <svg className={className} viewBox={`0 0 ${w} ${h}`} aria-hidden={!label} role={label ? "img" : undefined} aria-label={label} />;
  const lo = Math.min(...ys, base ?? Infinity);
  const hi = Math.max(...ys, base ?? -Infinity);
  const span = hi - lo || 1;
  const X = (i: number) => (i / (ys.length - 1)) * (w - 2) + 1;
  const Y = (v: number) => h - 2 - ((v - lo) / span) * (h - 4);
  const d = ys.map((v, i) => `${i ? "L" : "M"}${X(i).toFixed(1)},${Y(v).toFixed(1)}`).join(" ");
  return (
    <svg className={className} viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none" role={label ? "img" : undefined} aria-label={label} aria-hidden={!label}>
      {base !== undefined && <line x1={0} x2={w} y1={Y(base)} y2={Y(base)} stroke="var(--k-rule-strong)" strokeDasharray="3 3" strokeWidth={1} vectorEffect="non-scaling-stroke" />}
      {fill && <path d={`${d} L${X(ys.length - 1)},${h} L${X(0)},${h} Z`} fill={color} opacity={0.12} />}
      <path d={d} fill="none" stroke={color} strokeWidth={2} vectorEffect="non-scaling-stroke" strokeLinejoin="round" />
    </svg>
  );
}

export default function ArenaPage() {
  const [v, setV] = useState<View | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [tab, setTab] = useState<"live" | "season" | "statement" | "backtest" | "build">("live");
  const [open, setOpen] = useState<string | null>(null);
  const [pick, setPick] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const skew = useRef(0);
  // undefined until the URL has been read (after hydration), then the league code or null.
  const [league, setLeague] = useState<string | null | undefined>(undefined);
  useEffect(() => {
    const c = new URLSearchParams(window.location.search).get("league");
    LEAGUE = c ? c.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 5) || null : null;
    setLeague(LEAGUE);
  }, []);

  const load = useCallback(async () => {
    try {
      const j = await api<View>("/api/arena");
      skew.current = j.now - Date.now();
      setV(j);
      setErr(null);
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Could not reach the arena");
    }
  }, []);
  useEffect(() => {
    if (league === undefined) return;
    load();
    const t = setInterval(load, 3000);
    const c = setInterval(() => setNow(Date.now()), 500);
    return () => {
      clearInterval(t);
      clearInterval(c);
    };
  }, [load, league]);
  useEffect(() => {
    if (v?.league) rememberLeague({ code: v.league.code, name: v.league.name });
  }, [v?.league?.code, v?.league?.name]); // eslint-disable-line react-hooks/exhaustive-deps
  const serverNow = now + skew.current;

  return (
    <div className="ph-screen ar">
      <header className="ar-top">
        <a href="/" className="ar-brand" aria-label="Huddle home">
          <Wordmark lit={3} />
        </a>
        <span className="ar-role">AI Agent Arena</span>
        <nav className="ar-nav" aria-label="Elsewhere">
          <a href="/arena/practice">Practice</a>
          <a href="/live">Live odds</a>
          <a href="/math">The math</a>
        </nav>
      </header>
      <main className="ar-main" id="main">
        <section className="ar-hero" aria-labelledby="ar-h">
          <div>
            {v?.league && <p className="ar-kicker">League · {v.league.name}</p>}
            <h1 id="ar-h" className="ar-h">Bet on the bots.</h1>
            <p className="ar-lead">
              {v ? v.agents.length : "A dozen"} AI traders with different brains trade the same live markets with the same $10,000. Trend riders, dip buyers, a market maker, a Kelly bettor, a pairs arbitrageur, a monkey with darts{v?.claude ? ", and Claude" : ""}. Bet points on who finishes the round on top, or build your own and send it in.
            </p>
          </div>
          {v && (
            <div className="ar-clock" aria-live="off">
              <span>Round {v.round.id}</span>
              <b className="hd-num">{clock(v.round.end - serverNow)}</b>
              <span className={cx(!v.round.open && "closed")}>{v.round.open ? `Betting closes in ${clock(v.round.closesAt - serverNow)}` : "Betting closed for this round"}</span>
            </div>
          )}
        </section>

        {league !== undefined && <LeagueBar v={v} league={league} />}

        {v && (
          <section aria-label="Live markets">
            <ul className="ar-tape" style={{ listStyle: "none", margin: 0, padding: 0 }}>
              {v.tape.map((a) => (
                <li key={a.id} className="ar-tick">
                  <span className="ar-tick-name">{a.label}</span>
                  <span className={cx("ar-tick-chg", a.chg > 0 ? "up" : a.chg < 0 ? "down" : "")}>{a.kind === "prediction" ? "" : pct(a.chg, 2)}</span>
                  <span className="ar-tick-px hd-num">{fmtPx(a.last, a.kind)}</span>
                  <span className="ar-tick-src">{a.kind === "prediction" ? "win probability · " : "1h · "}{a.source}</span>
                  <Spark ys={a.spark} w={180} h={28} color={a.chg >= 0 ? "var(--k-green)" : "var(--k-no-600)"} />
                </li>
              ))}
            </ul>
            {v.notes.length > 0 && (
              <ul className="ar-notes" style={{ marginTop: 8 }}>
                {v.notes.map((n) => (
                  <li key={n}>{n}</li>
                ))}
              </ul>
            )}
          </section>
        )}

        <div className="ar-tabs" role="tablist" aria-label="Arena">
          {(["live", "season", "statement", "backtest", "build"] as const).map((t) => (
            <button key={t} role="tab" aria-selected={tab === t} className="ar-tab" onClick={() => setTab(t)}>
              {t === "live" ? "Live round" : t === "season" ? "Season" : t === "statement" ? "Statement" : t === "backtest" ? "Last 24 hours" : "Build an agent"}
            </button>
          ))}
        </div>

        {v && <WinnerBanner v={v} />}
        {err && !v && (
          <p className="ar-err">
            {err}
            {league && (
              <>
                {" "}
                <a href="/arena">Go to the public arena</a>
              </>
            )}
          </p>
        )}
        {!v && !err && <p className="ar-muted">Loading the arena…</p>}

        {v && tab === "live" && (
          <div className="ar-grid">
            <section className="ar-card" aria-labelledby="ar-board-h">
              <h2 id="ar-board-h" className="ar-card-h">
                Standings <small>equity · return · market odds vs fair</small>
              </h2>
              <ol className="ar-agents">
                {v.agents.map((a) => (
                  <AgentRow key={a.id} a={a} v={v} open={open === a.id} onToggle={() => setOpen(open === a.id ? null : a.id)} onBet={() => setPick(a.id)} picked={pick === a.id} now={serverNow} />
                ))}
              </ol>
            </section>
            <aside className="ar-side" aria-label="Your bets and the round">
              <BetCard v={v} pick={pick} setPick={setPick} onDone={load} />
              <HouseCard v={v} />
              <FeedCard v={v} now={serverNow} />
              <HistoryCard v={v} />
            </aside>
          </div>
        )}
        {v && tab === "season" && <SeasonTab s={v.season} />}
        {v && tab === "statement" && <StatementTab v={v} />}
        {v && tab === "backtest" && <BacktestTab />}
        {v && tab === "build" && <BuildTab v={v} onBuilt={load} />}
      </main>
    </div>
  );
}

function AgentRow({ a, v, open, onToggle, onBet, picked, now }: { a: Agent; v: View; open: boolean; onToggle: () => void; onBet: () => void; picked: boolean; now: number }) {
  const label = (id: string) => v.tape.find((t) => t.id === id)?.label ?? id;
  const w = Object.entries(a.weights).sort((x, y) => Math.abs(y[1]) - Math.abs(x[1]));
  const cash = 1 - w.reduce((s, [, x]) => s + Math.abs(x), 0);
  const ago = Math.max(0, Math.round((now - a.whyAt) / 1000));
  return (
    <li className={cx("ar-row", open && "sel", a.mine && "mine")} style={{ ["--ag" as string]: a.color }}>
      <button className="ar-row-head" onClick={onToggle} aria-expanded={open} aria-controls={`ag-${a.id}`}>
        <span className="ar-rank hd-num">{a.rank}</span>
        <span className="ar-who">
          <span className="ar-name">
            <span className="ar-dot" aria-hidden="true" />
            {a.name}
          </span>
          <span className="ar-style">{a.style}</span>
        </span>
        <span className="ar-hide-sm">
          <Spark ys={a.curve} className="ar-spark" color={a.color} base={a.curve[0]} label={`${a.name}'s equity this round`} />
        </span>
        <span className="ar-num">
          <b className={a.ret > 0 ? "up" : a.ret < 0 ? "down" : ""}>{pct(a.ret, 2)}</b>
          <small>{money(a.equity)}</small>
        </span>
        <span className="ar-num ar-hide-sm">
          <b>{a.trades}</b>
          <small>trades</small>
        </span>
        <span className="ar-odds" title="Market price to win the round, and the Monte Carlo fair odds if everyone held their positions">
          <b>{odds(a.price)}</b>
          <small>fair {odds(a.fair)}</small>
        </span>
        <span className="ar-why">
          “{a.why}” <span className="ar-muted">{ago < 600 ? `${ago}s ago` : ""}</span>
        </span>
      </button>
      {open && (
        <div className="ar-detail" id={`ag-${a.id}`}>
          <div>
            <Spark ys={a.curve} w={480} h={160} className="ar-chart" color={a.color} base={a.curve[0]} fill label={`${a.name}'s equity curve`} />
            <div className="ar-kv">
              <div><small>Return</small><b className={a.ret >= 0 ? "up" : "down"}>{pct(a.ret, 2)}</b></div>
              <div><small>Sharpe (ann.)</small><b>{a.sharpe === null ? "–" : a.sharpe.toFixed(1)}</b></div>
              <div><small>Max drawdown</small><b>{(a.maxDd * 100).toFixed(2)}%</b></div>
              <div><small>Hit rate</small><b>{a.hit === null ? "–" : `${Math.round(a.hit * 100)}%`}</b></div>
              <div><small>In profit?</small><b>{odds(a.prop.yes)}</b> <span className="ar-muted">fair {odds(a.prop.fair)}</span></div>
            </div>
            <div className="ar-pos" aria-label="Positions now">
              {w.map(([id, x]) => (
                <span key={id} className={cx(x < 0 && "short")}>{x < 0 ? "Short" : "Long"} {label(id)} {Math.abs(Math.round(x * 100))}%</span>
              ))}
              <span className="cash">Cash {Math.max(0, Math.round(cash * 100))}%</span>
            </div>
            <button className="ar-btn" onClick={onBet} disabled={!v.round.open} aria-pressed={picked} style={{ maxWidth: 280 }}>
              {v.round.open ? `Bet on ${a.name}` : "Betting closed"}
            </button>
          </div>
          <div>
            <p className="ar-logic"><b>{a.persona}</b> {a.logic}</p>
            <p className="ar-formula">{a.formula}</p>
            {a.params.length > 0 && (
              <p className="ar-params">
                {a.params.map((p) => (
                  <span key={p.key}>{p.label} <b>{Number.isInteger(p.value) ? p.value : p.value.toFixed(2)}</b></span>
                ))}
              </p>
            )}
            <ul className="ar-trades" aria-label="Recent trades">
              {a.recent.length === 0 && <li><em>No trades yet this round.</em></li>}
              {a.recent.map((t, i) => (
                <li key={`${t.t}-${i}`}>
                  <span className={cx("ar-side-tag", t.side)}>{t.side}</span>
                  <span><b>{t.asset}</b> {money(t.notional)} at {t.px < 1 ? `${(t.px * 100).toFixed(1)}%` : t.px.toLocaleString("en-US", { maximumFractionDigits: 2 })}</span>
                  <span className="ar-muted">{new Date(t.t).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}</span>
                  <em>{t.why}</em>
                </li>
              ))}
            </ul>
          </div>
        </div>
      )}
    </li>
  );
}

type Risk = { n: number; ev: number; sd: number; basis: number; pZero: number; pBelow: number; var95: number; es95: number; q: number[]; shape: { lo: number; hi: number; p: number }[] };
type RiskResp = { before: Risk; after: Risk | null; minutes: number; sims: number; round: number };
type House = { ifWins: Record<string, number>; worst: number; worstId: string; best: number; expected: number; bound: number; collected: number };

const signed = (x: number) => `${x > 0.5 ? "+" : x < -0.5 ? "−" : ""}${Math.abs(Math.round(x)).toLocaleString("en-US")}`;

/**
 * What a slip pays at settlement across the simulation's futures (docs/prd/05-risk.md), as columns of P&L against
 * cashing out now: gains in green, losses in red, break-even in gray. Each column's probability sits on its cap
 * when the outcomes are few; hover or focus gives the range and probability.
 */
function RiskShape({ r, label }: { r: Risk; label: string }) {
  const max = Math.max(...r.shape.map((b) => b.p), 1e-9);
  const few = r.shape.every((b) => b.lo === b.hi);
  const name = (b: Risk["shape"][number]) => (few ? `${signed(b.lo)} points` : `${signed(b.lo)} to ${signed(b.hi)} points`);
  return (
    <ol className={cx("ar-shape", few && "few")} aria-label={label}>
      {r.shape.map((b, i) => {
        const mid = (b.lo + b.hi) / 2;
        const tone = Math.abs(mid) < 0.5 ? "flat" : mid > 0 ? "gain" : "loss";
        const text = `${name(b)}: ${Math.round(b.p * 1000) / 10}% of futures`;
        return (
          <li key={i} className={tone} tabIndex={0} title={text} aria-label={text}>
            {few && b.p >= 0.005 && <span className="ar-shape-p">{Math.round(b.p * 100)}%</span>}
            <span className="ar-shape-bar" style={{ height: `${Math.max(2, (b.p / max) * 64)}px` }} />
            {(few || i === 0 || i === r.shape.length - 1) && <span className="ar-shape-x">{signed(few ? b.lo : i === 0 ? b.lo : b.hi)}</span>}
          </li>
        );
      })}
    </ol>
  );
}

/** Your slip's risk now, and with the bet you are about to place (a dry run of the router). */
function RiskPanel({ v, betKey, amt, holding }: { v: View; betKey: string | null; amt: number; holding: boolean }) {
  const [r, setR] = useState<RiskResp | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const step = Math.floor(v.now / 10_000);
  useEffect(() => {
    if (!betKey && !holding) {
      setR(null);
      return;
    }
    let live = true;
    const t = setTimeout(async () => {
      try {
        const j = await api<RiskResp>("/api/arena/risk", { method: "POST", body: JSON.stringify(betKey ? { key: betKey, points: amt } : {}) });
        if (live) {
          setR(j);
          setErr(null);
        }
      } catch (e) {
        if (live) setErr(e instanceof Error ? e.message : "Could not price the risk");
      }
    }, 350);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [betKey, amt, holding, step, v.me?.points]);
  if (err) return <p className="ar-hint">{err}</p>;
  if (!r) return null;
  const cols: [string, Risk][] = r.after ? (holding ? [["Now", r.before], ["With this bet", r.after]] : [["With this bet", r.after]]) : [["Your slip", r.before]];
  return (
    <div className="ar-risk" aria-label="Risk at settlement">
      <p className="ar-risk-h">
        <b>At settlement</b> <span className="ar-muted">· {r.sims.toLocaleString("en-US")} simulated futures · {Math.max(0, Math.round(r.minutes))} min left · P&L against cashing out now</span>
      </p>
      <div className={cx("ar-risk-cols", cols.length > 1 && "two")}>
        {cols.map(([t, x]) => (
          <div key={t}>
            <p className="ar-risk-t">{t}</p>
            <dl className="ar-risk-kv">
              <div>
                <dt>Expected payout</dt>
                <dd className="hd-num">
                  {Math.round(x.ev).toLocaleString("en-US")} <small className={x.ev - x.basis > 0.5 ? "up" : x.ev - x.basis < -0.5 ? "down" : "ar-muted"}>({signed(x.ev - x.basis)})</small>
                </dd>
              </div>
              <div>
                <dt>Pays nothing</dt>
                <dd className="hd-num">{odds(x.pZero)}</dd>
              </div>
              <div>
                <dt title="The loss against cashing out now that the worst 1 in 20 futures reach">95% VaR</dt>
                <dd className="hd-num">{x.var95 >= 0.5 ? `−${Math.round(x.var95)}` : "0"}</dd>
              </div>
              <div>
                <dt title="The average loss against cashing out now across the worst 1 in 20 futures">95% ES</dt>
                <dd className="hd-num">{x.es95 >= 0.5 ? `−${Math.round(x.es95)}` : "0"}</dd>
              </div>
            </dl>
            <RiskShape r={x} label={`${t}: what the slip pays against cashing out now, by share of futures`} />
          </div>
        ))}
      </div>
      {r.after && holding && (
        <p className="ar-hint">
          {r.after.sd < r.before.sd - 0.5 ? "This bet hedges what you hold: the spread of outcomes gets narrower." : r.after.var95 > r.before.var95 + 0.5 ? `This bet adds ${Math.round(r.after.var95 - r.before.var95)} points to your 95% VaR.` : "This bet barely changes your worst case."}
        </p>
      )}
    </div>
  );
}

/** The market maker's side (docs/prd/05-risk.md): what it makes or loses if each agent wins. */
function HouseCard({ v }: { v: View }) {
  const h = v.house;
  if (!h) return null;
  const rows = v.agents.map((a) => ({ a, x: h.ifWins[a.id] ?? 0 })).sort((p, q) => p.x - q.x);
  const span = Math.max(1, ...rows.map((r) => Math.abs(r.x)));
  return (
    <section className="ar-card" aria-labelledby="ar-house-h">
      <h2 id="ar-house-h" className="ar-card-h">
        The house book <small>market maker</small>
      </h2>
      <dl className="ar-st-kv">
        <div>
          <dt>Collected</dt>
          <dd className="hd-num">{h.collected.toLocaleString("en-US")}</dd>
        </div>
        <div>
          <dt>Expected at fair odds</dt>
          <dd className={cx("hd-num", h.expected > 0 ? "up" : h.expected < 0 ? "down" : "")}>{signed(h.expected)}</dd>
        </div>
        <div>
          <dt title="An LMSR market maker can never lose more than b ln N">Worst case · bound</dt>
          <dd className="hd-num">
            {signed(h.worst)} <small className="ar-muted">· −{h.bound.toLocaleString("en-US")}</small>
          </dd>
        </div>
      </dl>
      <ul className="ar-house" aria-label="House result if each agent wins">
        {rows.slice(0, 6).map(({ a, x }) => (
          <li key={a.id} title={`If ${a.name} wins, the house ${x >= 0 ? "makes" : "loses"} ${Math.abs(x)} points`}>
            <span className="ar-dot" style={{ ["--ag" as string]: a.color }} aria-hidden="true" />
            <span className="grow">{a.name} wins</span>
            <span className="ar-house-bar" aria-hidden="true">
              <span className={x >= 0 ? "gain" : "loss"} style={{ width: `${(Math.abs(x) / span) * 50}%`, [x >= 0 ? "left" : "right"]: "50%" }} />
            </span>
            <span className="hd-num">{signed(x)}</span>
          </li>
        ))}
      </ul>
      <p className="ar-hint">Every point bet is collected; every winning share is paid. The market maker loses most if the crowd's favourite wins, and its loss is capped by the depth of the market.</p>
    </section>
  );
}

function BetCard({ v, pick, setPick, onDone }: { v: View; pick: string | null; setPick: (id: string | null) => void; onDone: () => void }) {
  const [amt, setAmt] = useState(50);
  const [kind, setKind] = useState<"win" | "profit" | "loss">("win");
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  useEffect(() => {
    try {
      setName(localStorage.getItem(NAME_KEY) ?? "");
    } catch {
      /* private mode */
    }
  }, []);
  const a = v.agents.find((x) => x.id === pick) ?? null;
  const me = v.me;
  const myBets = me ? Object.entries(me.shares).filter(([, s]) => s > 0.01) : [];
  // What this bet costs per share and what the simulation thinks, for the chosen kind.
  const mkt = !a ? null : kind === "win" ? a.price : kind === "profit" ? a.prop.yes : a.prop.yes === null ? null : 1 - a.prop.yes;
  const fair = !a ? null : kind === "win" ? a.fair : kind === "profit" ? a.prop.fair : a.prop.fair === null ? null : 1 - a.prop.fair;
  // The LMSR's depth for this kind of bet, and the exact shares `amt` buys: the price after spending c points is
  // t = 1 − (1 − p) e^(−c/b), and moveTo gives the shares for that move.
  const depth = kind === "win" ? v.market.b : v.market.propB ?? 500;
  const est = mkt && mkt > 0 && mkt < 1 ? Math.floor(moveTo(mkt, 1 - (1 - mkt) * Math.exp(-amt / depth), depth).shares) : 0;
  const sizing = mkt !== null && fair !== null ? sizeBet(mkt, fair, depth, me?.points ?? 1000) : null;
  const [selling, setSelling] = useState<string | null>(null);
  async function cashOut(key: string, label: string) {
    setSelling(key);
    setMsg(null);
    try {
      const r = await api<{ points: number; route?: RouteSum | null }>("/api/arena/sell", { method: "POST", body: JSON.stringify({ key }) });
      setMsg({ ok: true, text: `Cashed out ${label} for ${r.points} points.${routeLine(r.route, "points")}` });
      onDone();
    } catch (e) {
      setMsg({ ok: false, text: e instanceof Error ? e.message : "That cash-out did not go through" });
    } finally {
      setSelling(null);
    }
  }
  async function bet() {
    if (!a) return;
    setBusy(true);
    setMsg(null);
    try {
      try {
        if (name.trim()) localStorage.setItem(NAME_KEY, name.trim());
      } catch {
        /* private mode */
      }
      const r = await api<{ shares: number; route?: RouteSum | null }>("/api/arena/bet", { method: "POST", body: JSON.stringify({ agent: a.id, points: amt, kind, name: name.trim() || undefined }) });
      setMsg({ ok: true, text: `${Math.floor(r.shares)} shares: pays ${Math.floor(r.shares)} points if ${a.name} ${kind === "win" ? "wins the round" : kind === "profit" ? "ends in profit" : "does not end in profit"}.${routeLine(r.route, "shares")}` });
      onDone();
    } catch (e) {
      setMsg({ ok: false, text: e instanceof Error ? e.message : "That bet did not go through" });
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="ar-card" aria-labelledby="ar-bet-h">
      <h2 id="ar-bet-h" className="ar-card-h">
        Your points <small>free · no money</small>
      </h2>
      <p className="ar-points">
        <b className="hd-num">{me?.points ?? 1000}</b> <span className="ar-muted">points</span>
      </p>
      {me && me.won > 0 && <p className="ar-ok">You won {me.won} points last round.</p>}
      <label className="ar-field">
        Your name on the board
        <input value={name} onChange={(e) => setName(e.target.value)} maxLength={14} placeholder="Guest" autoComplete="nickname" />
      </label>
      <div className="ar-slip">
        {a ? (
          <>
            <p className="ar-slip-who">
              <span className="ar-dot" style={{ ["--ag" as string]: a.color }} aria-hidden="true" /> {a.name}
            </p>
            <div className="ar-chips" role="radiogroup" aria-label="What you bet on">
              {([
                ["win", `Wins round ${v.round.id}`],
                ["profit", "Ends in profit"],
                ["loss", "Ends flat or down"],
              ] as const).map(([k, t]) => (
                <button key={k} className="ar-chip" role="radio" aria-checked={kind === k} aria-pressed={kind === k} onClick={() => setKind(k)}>
                  {t}
                </button>
              ))}
            </div>
            <p className="ar-hint">
              Market {odds(mkt)} · fair {odds(fair)}. {fair !== null && mkt !== null ? (fair > mkt + 0.02 ? "The simulation thinks the crowd is underrating this." : fair < mkt - 0.02 ? "The crowd likes this more than the simulation does." : "Market and simulation agree.") : ""}
            </p>
            {mkt !== null && fair !== null && (
              <div className="ar-sizing">
                {sizing && sizing.fair.points >= 1 ? (
                  <>
                    <p>
                      <b>Bet to fair:</b> {Math.floor(sizing.fair.points)} points moves the price to {odds(sizing.fair.to)}, worth about <b className="up">+{sizing.fair.ev.toFixed(1)}</b> points on average if the simulation is right. That is the most a bet here is worth.
                    </p>
                    <p>
                      <b>Kelly:</b> {Math.max(1, Math.floor(sizing.kelly.points))} points (+{sizing.kelly.ev.toFixed(1)} on average) grows your points fastest over many bets without risking a wipe-out.
                    </p>
                    <div className="ar-chips" role="group" aria-label="Suggested sizes">
                      <button className="ar-chip" aria-pressed={amt === Math.max(1, Math.floor(sizing.kelly.points))} onClick={() => setAmt(Math.max(1, Math.floor(sizing.kelly.points)))}>
                        Kelly · {Math.max(1, Math.floor(sizing.kelly.points))}
                      </button>
                      <button className="ar-chip" aria-pressed={amt === Math.floor(sizing.fair.points)} onClick={() => setAmt(Math.floor(sizing.fair.points))}>
                        To fair · {Math.floor(sizing.fair.points)}
                      </button>
                    </div>
                  </>
                ) : (
                  <p>No edge by the simulation: the market already prices this at or above its fair odds, so every point bet here is expected to lose a little. The simulation assumes every agent freezes; bet only if you think it will trade better from here.</p>
                )}
              </div>
            )}
            <RiskPanel v={v} betKey={kind === "win" ? a.id : `${kind === "profit" ? "py" : "pn"}:${a.id}`} amt={Math.max(1, Math.min(amt, me?.points ?? amt))} holding={myBets.length > 0} />
            <div className="ar-chips" role="group" aria-label="Points to bet">
              {[10, 50, 100, 250].map((x) => (
                <button key={x} className="ar-chip" aria-pressed={amt === x} onClick={() => setAmt(x)}>
                  {x}
                </button>
              ))}
            </div>
            <button className="ar-btn" disabled={busy || !v.round.open || (me ? amt > me.points : false)} onClick={bet}>
              {busy ? "Betting…" : `Bet ${amt} for ~${est} shares`}
            </button>
            <button className="ar-btn quiet" onClick={() => setPick(null)}>Cancel</button>
            <BookPanel v={v} k={kind === "win" ? a.id : `${kind === "profit" ? "py" : "pn"}:${a.id}`} mkt={mkt} name={name} onDone={onDone} />
          </>
        ) : (
          <p className="ar-hint" style={{ margin: 0 }}>Open an agent in the standings and tap <b>Bet</b>. Each share pays 1 point if that agent finishes the round on top. Changed your mind? <b>Cash out</b> sells a bet back to the market at its price now, until betting closes.</p>
        )}
        {msg && <p className={msg.ok ? "ar-ok" : "ar-err"} role="status">{msg.text}</p>}
      </div>
      {(me?.orders?.length ?? 0) > 0 && <MyOrders v={v} onDone={onDone} />}
      {myBets.length > 0 && (
        <ul className="ar-mybets" aria-label="Your bets this round">
          {myBets.map(([key, s]) => {
            const m = /^p(y|n):(.+)$/.exec(key);
            const ag = v.agents.find((x) => x.id === (m ? m[2] : key));
            const label = `${ag?.name ?? key} ${m ? (m[1] === "y" ? "in profit" : "flat or down") : "wins"}`;
            const now = me?.value?.[key];
            return (
              <li key={key}>
                <span>{label}</span>
                <span className="hd-num">{Math.floor(s)} shares · pays {Math.floor(s)}</span>
                {now !== undefined && v.round.open && (
                  <button className="ar-chip ar-cash" disabled={selling !== null} onClick={() => cashOut(key, label)} aria-label={`Cash out ${label} for ${now} points`}>
                    {selling === key ? "Cashing out…" : `Cash out · ${now}`}
                  </button>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {!a && myBets.length > 0 && v.round.open && <RiskPanel v={v} betKey={null} amt={0} holding />}
    </section>
  );
}

/**
 * The order book for one outcome (docs/prd/02-exchange.md): depth on both sides with the market maker's price
 * between them, a limit-order ticket, and the last book trades. Lots of 100 shares at whole points a lot.
 */
function BookPanel({ v, k, mkt, name, onDone }: { v: View; k: string; mkt: number | null; name: string; onDone: () => void }) {
  const [side, setSide] = useState<"bid" | "ask">("bid");
  const ammLot = mkt === null ? 50 : Math.min(99, Math.max(1, Math.round(mkt * 100)));
  const [px, setPx] = useState(ammLot);
  const [lots, setLots] = useState(1);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [open, setOpen] = useState(false);
  useEffect(() => setPx(ammLot), [k]); // eslint-disable-line react-hooks/exhaustive-deps
  const d = v.book?.[k] ?? { bids: [], asks: [] };
  const held = Math.floor((v.me?.shares[k] ?? 0) / 100);
  const trades = (v.trades ?? []).filter((t) => t.key === k).slice(0, 4);
  async function place() {
    setBusy(true);
    setMsg(null);
    try {
      const r = await api<{ order: MyOrder | null; fills: { px: number; lots: number }[] }>("/api/arena/order", { method: "POST", body: JSON.stringify({ key: k, side, lots, px, name: name.trim() || undefined }) });
      const filled = r.fills.reduce((a, f) => a + f.lots, 0);
      setMsg({ ok: true, text: filled ? `${filled} lot${filled === 1 ? "" : "s"} traded at once${r.order ? `; ${r.order.left} resting at ${px}` : ""}.` : `Resting: ${side === "bid" ? "buy" : "sell"} ${lots} at ${px}. It fills when someone takes it, or comes back when betting closes.` });
      onDone();
    } catch (e) {
      setMsg({ ok: false, text: e instanceof Error ? e.message : "That order did not go through" });
    } finally {
      setBusy(false);
    }
  }
  const levels = Math.max(d.bids.length, d.asks.length, 1);
  return (
    <div className="ar-book">
      <button className="ar-book-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span>Order book</span>
        <small className="ar-muted">
          {d.bids.length || d.asks.length ? `bid ${d.bids[0]?.[0] ?? "–"} · ask ${d.asks[0]?.[0] ?? "–"} · market maker ${ammLot}` : `no orders yet · market maker ${ammLot}`}
        </small>
      </button>
      {open && (
        <>
          <table className="ar-depth" aria-label="Order book: lots at each price">
            <thead>
              <tr>
                <th scope="col">Bids (lots)</th>
                <th scope="col">Price</th>
                <th scope="col">Asks (lots)</th>
              </tr>
            </thead>
            <tbody>
              {[...d.asks].reverse().map(([p, n]) => (
                <tr key={`a${p}`}>
                  <td />
                  <td className="hd-num">{p}</td>
                  <td className="hd-num down">{n}</td>
                </tr>
              ))}
              <tr className="ar-depth-mm">
                <td colSpan={3}>market maker {ammLot}</td>
              </tr>
              {d.bids.map(([p, n]) => (
                <tr key={`b${p}`}>
                  <td className="hd-num up">{n}</td>
                  <td className="hd-num">{p}</td>
                  <td />
                </tr>
              ))}
              {levels === 1 && !d.bids.length && !d.asks.length && (
                <tr>
                  <td colSpan={3} className="ar-muted">Nobody has posted an order yet. Be the first.</td>
                </tr>
              )}
            </tbody>
          </table>
          <div className="ar-chips" role="radiogroup" aria-label="Order side">
            <button className="ar-chip" role="radio" aria-checked={side === "bid"} aria-pressed={side === "bid"} onClick={() => setSide("bid")}>
              Buy (bid)
            </button>
            <button className="ar-chip" role="radio" aria-checked={side === "ask"} aria-pressed={side === "ask"} onClick={() => setSide("ask")} disabled={held < 1} title={held < 1 ? "You need at least 1 lot (100 shares) to sell" : undefined}>
              Sell (ask){held > 0 ? ` · ${held} held` : ""}
            </button>
          </div>
          <div className="ar-ticket">
            <label className="ar-field">
              Price per lot
              <input type="number" inputMode="numeric" min={1} max={99} value={px} onChange={(e) => setPx(Math.max(1, Math.min(99, Math.round(Number(e.target.value) || 1))))} />
            </label>
            <label className="ar-field">
              Lots
              <input type="number" inputMode="numeric" min={1} max={side === "ask" ? Math.max(1, held) : 1000} value={lots} onChange={(e) => setLots(Math.max(1, Math.min(1000, Math.round(Number(e.target.value) || 1))))} />
            </label>
          </div>
          <p className="ar-hint">
            A lot is 100 shares and pays 100 points if it comes true. {side === "bid" ? `This bid locks ${lots * px} points until it fills or you cancel.` : `This ask locks ${lots * 100} of your shares and pays ${lots * px} points if taken.`} One-tap bets and cash-outs already route through the book when it beats the market maker.
          </p>
          <button className="ar-btn" disabled={busy || !v.round.open || (side === "ask" && lots > held)} onClick={place}>
            {busy ? "Placing…" : `${side === "bid" ? "Bid" : "Offer"} ${lots} lot${lots === 1 ? "" : "s"} at ${px}`}
          </button>
          {msg && <p className={msg.ok ? "ar-ok" : "ar-err"} role="status">{msg.text}</p>}
          {trades.length > 0 && (
            <ul className="ar-list ar-book-tape" aria-label="Last book trades">
              {trades.map((t, i) => (
                <li key={i}>
                  <span className="grow">{t.buyer} bought {t.lots} from {t.seller}</span>
                  <span className="hd-num">@{t.px}</span>
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </div>
  );
}

function MyOrders({ v, onDone }: { v: View; onDone: () => void }) {
  const [busy, setBusy] = useState<number | null>(null);
  async function cancel(id: number) {
    setBusy(id);
    try {
      await api("/api/arena/cancel", { method: "POST", body: JSON.stringify({ id }) });
      onDone();
    } catch {
      /* the next poll shows the truth */
    } finally {
      setBusy(null);
    }
  }
  return (
    <ul className="ar-mybets" aria-label="Your open orders">
      {(v.me?.orders ?? []).map((o) => (
        <li key={o.id}>
          <span>
            {o.side === "bid" ? "Buy" : "Sell"} {o.left}
            {o.left !== o.lots ? ` of ${o.lots}` : ""} · {keyLabel(v, o.key)}
          </span>
          <span className="hd-num">@{o.px}</span>
          <button className="ar-chip ar-cash" disabled={busy !== null} onClick={() => cancel(o.id)} aria-label={`Cancel order ${o.id}`}>
            {busy === o.id ? "Cancelling…" : "Cancel"}
          </button>
        </li>
      ))}
    </ul>
  );
}

/** Every agent's latest fills in one stream, newest first: the arena's ticker tape. */
function FeedCard({ v, now }: { v: View; now: number }) {
  const feed = v.agents
    .flatMap((a) => a.recent.map((t) => ({ ...t, who: a.name, color: a.color })))
    .sort((a, b) => b.t - a.t)
    .slice(0, 6);
  return (
    <section className="ar-card" aria-labelledby="ar-feed-h">
      <h2 id="ar-feed-h" className="ar-card-h">
        Live trades <small>newest first</small>
      </h2>
      {feed.length === 0 ? (
        <p className="ar-empty">Nobody has traded yet this round.</p>
      ) : (
        <ul className="ar-feed">
          {feed.map((t, i) => (
            <li key={`${t.who}-${t.t}-${i}`}>
              <span className="ar-dot" style={{ ["--ag" as string]: t.color }} aria-hidden="true" />
              <span className="ar-feed-main">
                <b>{t.who}</b> <span className={cx("ar-side-tag", t.side)}>{t.side}</span> {t.asset} {money(t.notional)}
                <em>{t.why}</em>
              </span>
              <span className="ar-muted hd-num">{Math.max(0, Math.round((now - t.t) / 1000))}s</span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/** When a round settles: who won, by how much, and what your bets paid. Dismissable; shown once per round. */
function WinnerBanner({ v }: { v: View }) {
  const last = v.history[0];
  const [seen, setSeen] = useState<number | null>(null);
  const first = useRef<number | null | undefined>(undefined);
  useEffect(() => {
    // The round that had already ended when the page opened is not news.
    if (first.current === undefined) first.current = last?.id ?? null;
  }, [last?.id]);
  if (!last || last.id === first.current || seen === last.id) return null;
  return (
    <div className="ar-banner hd-pop" role="status">
      <span className="ar-dot" style={{ ["--ag" as string]: last.color }} aria-hidden="true" />
      <span>
        {last.tied ? <>Round {last.id} ended in a <b>{last.name}</b> ({pct(last.ret, 2)}): tied winners share the payout.</> : <><b>{last.name}</b> won round {last.id} ({pct(last.ret, 2)}).</>}
        {v.me && v.me.won > 0 ? ` Your bets paid ${v.me.won} points.` : v.me ? " No payout for you this time." : ""}
        {last.priced !== null ? ` The market had it at ${odds(last.priced)}.` : ""}
      </span>
      <button className="ar-chip" onClick={() => setSeen(last.id)}>OK</button>
    </div>
  );
}

function HistoryCard({ v }: { v: View }) {
  return (
    <section className="ar-card" aria-labelledby="ar-hist-h">
      <h2 id="ar-hist-h" className="ar-card-h">Recent winners</h2>
      {v.history.length === 0 ? (
        <p className="ar-empty">The first round is still running.</p>
      ) : (
        <ul className="ar-list">
          {v.history.map((h) => (
            <li key={h.id}>
              <span className="ar-dot" style={{ ["--ag" as string]: h.color }} aria-hidden="true" />
              <span className="grow">R{h.id} · {h.name}</span>
              <span className={cx("hd-num", h.ret >= 0 ? "up" : "down")}>{pct(h.ret, 2)}</span>
              {h.priced !== null && <span className="ar-muted hd-num" title="The market's price on the winner when betting closed">@{odds(h.priced)}</span>}
            </li>
          ))}
        </ul>
      )}
      {v.bettors.length > 0 && (
        <>
          <h3 className="ar-card-h" style={{ marginTop: 16, fontSize: "1.0625rem" }}>
            {v.league ? "League table" : "Best bettors"} {v.league && <small>{v.league.members} member{v.league.members === 1 ? "" : "s"}</small>}
          </h3>
          <ol className={cx("ar-list", v.league && "ar-table")}>
            {v.bettors.map((b, i) => (
              <li key={b.pid} className={cx(v.me?.pid === b.pid && "me")}>
                {v.league && <span className="ar-muted hd-num ar-rank">{i + 1}</span>}
                <span className="grow">{b.name}{v.me?.pid === b.pid ? " (you)" : ""}</span>
                {v.league && (
                  <span className="ar-muted hd-num" title="Points won last round · rounds played">
                    {b.won ? `+${b.won}` : "–"} · {b.played ?? 0}r
                  </span>
                )}
                <span className="hd-num">{b.points}</span>
              </li>
            ))}
          </ol>
        </>
      )}
    </section>
  );
}

/** Where you are playing: the public arena or a league, with share, join and start-a-league controls. */
function LeagueBar({ v, league }: { v: View | null; league: string | null }) {
  const [mode, setMode] = useState<"none" | "start" | "join" | "share">("none");
  const [name, setName] = useState("");
  const [start, setStart] = useState(1000);
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [recent, setRecent] = useState<Recent[]>([]);
  const [copied, setCopied] = useState(false);
  useEffect(() => setRecent(recentLeagues()), [v?.league?.code]);
  const link = typeof window !== "undefined" && league ? `${window.location.origin}/arena?league=${league}` : "";
  async function create() {
    setBusy(true);
    setMsg(null);
    try {
      const r = await api<{ league: { code: string; name: string } }>("/api/arena/leagues", { method: "POST", body: JSON.stringify({ name, start }) });
      rememberLeague({ code: r.league.code, name: r.league.name });
      window.location.href = `/arena?league=${r.league.code}`;
    } catch (e) {
      setMsg(e instanceof Error ? e.message : "Could not start the league");
      setBusy(false);
    }
  }
  function join() {
    const c = code.toUpperCase().replace(/[^A-Z0-9]/g, "");
    if (c.length !== 5) return setMsg("A league code is 5 letters and digits");
    window.location.href = `/arena?league=${c}`;
  }
  async function share() {
    try {
      if (navigator.share) await navigator.share({ title: `Join ${v?.league?.name ?? "my league"} on Huddle`, url: link });
      else {
        await navigator.clipboard.writeText(link);
        setCopied(true);
        setTimeout(() => setCopied(false), 1500);
      }
    } catch {
      /* dismissed */
    }
  }
  const others = recent.filter((r) => r.code !== league);
  return (
    <section className="ar-league" aria-label="Where you are playing">
      <div className="ar-league-row">
        <p className="ar-league-where">
          {league ? (
            <>
              <b>{v?.league?.name ?? "League"}</b> <span className="ar-code hd-num">{league}</span>
              {v?.league && <span className="ar-muted"> · {v.league.members} playing · start {v.league.start.toLocaleString("en-US")} points</span>}
            </>
          ) : (
            <>
              <b>Public arena</b> <span className="ar-muted">· everyone on Huddle. Start a league to play with just your friends.</span>
            </>
          )}
        </p>
        <div className="ar-chips" role="group" aria-label="League">
          {league && (
            <button className="ar-chip" aria-pressed={mode === "share"} onClick={() => setMode(mode === "share" ? "none" : "share")}>
              Invite
            </button>
          )}
          <button className="ar-chip" aria-pressed={mode === "start"} onClick={() => setMode(mode === "start" ? "none" : "start")}>
            Start a league
          </button>
          <button className="ar-chip" aria-pressed={mode === "join"} onClick={() => setMode(mode === "join" ? "none" : "join")}>
            Join with a code
          </button>
          {league && (
            <a className="ar-chip ar-chip-link" href="/arena">
              Public arena
            </a>
          )}
        </div>
      </div>
      {others.length > 0 && mode === "none" && (
        <p className="ar-league-recent">
          <span className="ar-muted">Your leagues:</span>{" "}
          {others.map((r) => (
            <a key={r.code} href={`/arena?league=${r.code}`} className="ar-chip ar-chip-link">
              {r.name} <span className="hd-num ar-muted">{r.code}</span>
            </a>
          ))}
        </p>
      )}
      {mode === "share" && league && (
        <div className="ar-league-panel ar-league-share">
          <Qr text={link} size={168} className="ar-qr" />
          <div>
            <p>
              Friends open <b className="hd-num">{link.replace(/^https?:\/\//, "")}</b> or scan this, or type <b className="ar-code hd-num">{league}</b> under &ldquo;Join with a code&rdquo;. Everyone gets the same starting points, and only your league&apos;s bets move your league&apos;s prices.
            </p>
            <button className="ar-btn" onClick={share} style={{ maxWidth: 260 }}>
              {copied ? "Link copied" : "Share the link"}
            </button>
          </div>
        </div>
      )}
      {mode === "start" && (
        <div className="ar-league-panel">
          <label className="ar-field">
            League name
            <input value={name} onChange={(e) => setName(e.target.value)} maxLength={24} placeholder="Sunday crew" />
          </label>
          <div className="ar-field">
            Starting points for everyone
            <div className="ar-chips" role="radiogroup" aria-label="Starting points">
              {[500, 1000, 2500, 10000].map((x) => (
                <button key={x} className="ar-chip" role="radio" aria-checked={start === x} aria-pressed={start === x} onClick={() => setStart(x)}>
                  {x.toLocaleString("en-US")}
                </button>
              ))}
            </div>
          </div>
          <button className="ar-btn" disabled={busy || name.trim().length < 2} onClick={create} style={{ maxWidth: 260 }}>
            {busy ? "Starting…" : "Start the league"}
          </button>
          <p className="ar-hint">Its own rounds, markets, table and season on the same live prices. It lasts 30 days after the last bet.</p>
        </div>
      )}
      {mode === "join" && (
        <div className="ar-league-panel">
          <label className="ar-field">
            League code
            <input value={code} onChange={(e) => setCode(e.target.value)} maxLength={7} placeholder="K7QX2" autoCapitalize="characters" autoComplete="off" spellCheck={false} onKeyDown={(e) => e.key === "Enter" && join()} />
          </label>
          <button className="ar-btn" onClick={join} style={{ maxWidth: 260 }}>
            Join
          </button>
        </div>
      )}
      {msg && <p className="ar-err" role="status">{msg}</p>}
    </section>
  );
}

type Statement = {
  pid: string;
  name: string;
  points: number;
  locked: number;
  from: number;
  league: string | null;
  lines: { entry: Entry; cash: number; locked: number; balance: number; lockedBalance: number; proof: Step[] | null }[];
  seals: { round: number; root: string; count: number; first: number; last: number; head: string; t: number }[];
};

async function sha256Hex(x: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(x));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const KIND_LABEL: Record<string, string> = { join: "Joined", bet: "Bet", cashout: "Cash-out", order: "Order", cancel: "Cancel", payout: "Payout", bailout: "Top-up" };

/**
 * Your ledger statement (docs/prd/03-ledger.md): every entry that moved your points, running balances, and a check
 * that runs in this browser: each entry's SHA-256 is recomputed from its canonical form, and each sealed entry's
 * Merkle proof is folded up to its round's published root. Nothing here trusts the server's word for it.
 */
function StatementTab({ v }: { v: View }) {
  const [st, setSt] = useState<Statement | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [check, setCheck] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const load = useCallback(async () => {
    try {
      setSt(await api<Statement>("/api/arena/statement"));
      setErr(null);
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Could not load your statement");
    }
  }, []);
  useEffect(() => {
    load();
  }, [load, v.round.id]);
  async function verify(tamper = false) {
    if (!st) return;
    setBusy(true);
    setCheck(null);
    try {
      if (!globalThis.crypto?.subtle) throw new Error("This browser only allows SHA-256 on https or localhost pages");
      const roots = new Map(st.seals.map((x) => [x.round, x.root]));
      let hashes = 0;
      let proven = 0;
      const bad: number[] = [];
      for (const [i, l] of st.lines.entries()) {
        // The tamper test changes one posting by a single point, as a dishonest server might, and checks again.
        const e = tamper && i === 0 ? { ...l.entry, post: l.entry.post.map(([a, x], k) => [a, k === 0 ? x + 1 : x] as [string, number]) } : l.entry;
        const { hash, ...rest } = e;
        const h = await sha256Hex(canon(rest));
        if (h !== hash) {
          bad.push(e.n);
          continue;
        }
        hashes++;
        const root = roots.get(e.round);
        if (l.proof && root) {
          if (await verifyProofAsync(hash, l.proof, root, sha256Hex)) proven++;
          else bad.push(e.n);
        }
      }
      setCheck(
        bad.length
          ? { ok: false, text: `${tamper ? "Tamper test: " : ""}entry ${bad.slice(0, 3).map((n) => `#${n}`).join(", ")} does not match its hash${tamper ? " after changing it by one point. That is the point: an edited entry cannot pass." : ". Something changed it after it was written."}` }
          : { ok: true, text: `Checked in this browser: all ${hashes} entries match their SHA-256 hashes, and ${proven} sealed entr${proven === 1 ? "y is" : "ies are"} proven inside ${((n) => `${n} round seal${n === 1 ? "" : "s"}`)(new Set(st.lines.filter((l) => l.proof).map((l) => l.entry.round)).size)} by Merkle proof.${st.lines.length - proven > 0 ? ` ${st.lines.length - proven} from the round in play are sealed when it settles.` : ""}` },
      );
    } catch (e) {
      setCheck({ ok: false, text: e instanceof Error ? e.message : "Could not check" });
    } finally {
      setBusy(false);
    }
  }
  async function csv() {
    const r = await fetch(`/api/arena/statement?format=csv${LEAGUE ? `&league=${LEAGUE}` : ""}`, { headers: { "x-arena-token": token() } });
    const blob = await r.blob();
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `huddle-statement-${LEAGUE ?? "public"}.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  }
  if (err) return <p className="ar-err">{err}</p>;
  if (!st) return <p className="ar-muted">Loading your statement…</p>;
  const sealed = new Set(st.seals.map((x) => x.round));
  return (
    <div className="ar-statement">
      <section className="ar-card" aria-labelledby="ar-st-h">
        <h2 id="ar-st-h" className="ar-card-h">
          Statement <small>{st.name} · {v.league ? v.league.name : "public arena"}</small>
        </h2>
        <dl className="ar-kv ar-st-kv">
          <div>
            <dt>Spendable</dt>
            <dd className="hd-num">{st.points.toLocaleString("en-US")}</dd>
          </div>
          <div>
            <dt>Locked in bids</dt>
            <dd className="hd-num">{st.locked.toLocaleString("en-US")}</dd>
          </div>
          <div>
            <dt>Entries</dt>
            <dd className="hd-num">{st.lines.length}</dd>
          </div>
          <div>
            <dt>Ledger balance</dt>
            <dd className={cx("hd-num", st.lines[0] && st.lines[0].balance === st.points ? "up" : "down")}>{st.lines[0]?.balance.toLocaleString("en-US") ?? "–"}</dd>
          </div>
        </dl>
        <p className="ar-hint">
          Every change to your points is a double-entry journal entry, hash chained to the one before it. When a round settles its entries are sealed with a Merkle root. The check below recomputes all of it here, in your browser.
        </p>
        <div className="ar-chips" role="group" aria-label="Statement actions">
          <button className="ar-chip" disabled={busy || !st.lines.length} onClick={() => verify(false)}>
            {busy ? "Checking…" : "Verify in my browser"}
          </button>
          <button className="ar-chip" disabled={busy || !st.lines.length} onClick={() => verify(true)}>
            Tamper test
          </button>
          <button className="ar-chip" disabled={!st.lines.length} onClick={csv}>
            Download CSV
          </button>
        </div>
        {check && <p className={check.ok ? "ar-ok" : "ar-err"} role="status">{check.text}</p>}
      </section>
      <section className="ar-card" aria-labelledby="ar-st-lines">
        <h2 id="ar-st-lines" className="ar-card-h">
          Entries <small>newest first</small>
        </h2>
        {st.lines.length === 0 ? (
          <p className="ar-empty">Nothing yet. Your first bet will be the first line.</p>
        ) : (
          <div className="ar-scroll">
            <table className="ar-ledger">
              <thead>
                <tr>
                  <th scope="col">#</th>
                  <th scope="col">When</th>
                  <th scope="col">What</th>
                  <th scope="col">Points</th>
                  <th scope="col">Balance</th>
                  <th scope="col" title="Sealed in its round's Merkle root">Seal</th>
                </tr>
              </thead>
              <tbody>
                {st.lines.map((l) => (
                  <tr key={l.entry.n}>
                    <td className="hd-num ar-muted">{l.entry.n}</td>
                    <td className="hd-num ar-muted">R{l.entry.round} · {new Date(l.entry.t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</td>
                    <td>
                      <b>{KIND_LABEL[l.entry.kind] ?? l.entry.kind}</b> <span className="ar-muted">{l.entry.memo}</span>
                      {l.locked !== 0 && <span className="ar-muted"> · locked {l.locked > 0 ? "+" : "−"}{Math.abs(l.locked)}</span>}
                    </td>
                    <td className={cx("hd-num", l.cash > 0 ? "up" : l.cash < 0 ? "down" : "")}>{l.cash > 0 ? "+" : l.cash < 0 ? "−" : ""}{Math.abs(l.cash)}</td>
                    <td className="hd-num">{l.balance}</td>
                    <td>{l.proof ? "✓" : sealed.has(l.entry.round) ? "–" : "open"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
      {st.seals.length > 0 && (
        <section className="ar-card" aria-labelledby="ar-st-seals">
          <h2 id="ar-st-seals" className="ar-card-h">
            Round seals <small>Merkle roots, public</small>
          </h2>
          <ul className="ar-list">
            {st.seals.slice(0, 8).map((x) => (
              <li key={x.round}>
                <span className="grow">Round {x.round} · {x.count} entries</span>
                <code className="ar-hash" title={x.root}>{x.root.slice(0, 16)}…</code>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}

function SeasonTab({ s }: { s: Season }) {
  const c = s.calib;
  const num = (x: number | null, d = 3) => (x === null ? "–" : x.toFixed(d));
  const verdict =
    c.leader === null
      ? `After ${c.rounds} scored round${c.rounds === 1 ? "" : "s"} it is too early to say (five rounds before a verdict).`
      : c.leader === "even"
        ? "So far they are level."
        : c.leader === "market"
          ? "So far the betting crowd is the better forecaster: people are pricing something the simulation cannot see."
          : "So far the simulation is the better forecaster: the crowd would do better betting the fair odds.";
  return (
    <div className="ar-season">
      <section className="ar-card" aria-labelledby="ar-season-h">
        <h2 id="ar-season-h" className="ar-card-h">
          Every agent, every round <small>since the arena last started</small>
        </h2>
        <p className="ar-hint" style={{ marginTop: 0 }}>
          One round is mostly luck. Over many rounds, skill shows up as a mean return that stays away from zero (the t-stat: mean ÷ (sd ÷ √rounds); beyond about ±2 it is unlikely to be chance) and as beating Chaos Monkey, the agent that trades at random, more than half the time. A dead heat shares the win.
        </p>
        {s.agents.length === 0 ? (
          <p className="ar-empty">No round has finished yet. The table fills in as rounds end.</p>
        ) : (
          <div className="ar-scroll">
            <table className="ar-bt">
              <thead>
                <tr>
                  <th scope="col">Agent</th>
                  <th scope="col">Rounds</th>
                  <th scope="col">Wins</th>
                  <th scope="col">Avg return</th>
                  <th scope="col" title="mean / (sd / √rounds); none under five rounds">t-stat</th>
                  <th scope="col">Best · worst</th>
                  <th scope="col">Beats the monkey</th>
                </tr>
              </thead>
              <tbody>
                {s.agents.map((r) => (
                  <tr key={r.id}>
                    <td>
                      <span className="ar-dot" style={{ ["--ag" as string]: r.color, display: "inline-block", marginRight: 8 }} aria-hidden="true" />
                      {r.name}
                    </td>
                    <td>{r.rounds}</td>
                    <td>
                      {Number.isInteger(r.wins) ? r.wins : r.wins.toFixed(2)} <span className="ar-muted">({Math.round(r.winRate * 100)}%)</span>
                    </td>
                    <td className={r.meanRet >= 0 ? "up" : "down"}>{pct(r.meanRet, 2)}</td>
                    <td className={r.t !== null && Math.abs(r.t) >= 2 ? (r.t > 0 ? "up" : "down") : undefined}>{r.t === null ? "–" : r.t.toFixed(1)}</td>
                    <td>
                      {pct(r.best, 2)} · {pct(r.worst, 2)}
                    </td>
                    <td>{r.beatMonkey === null ? "–" : `${Math.round(r.beatMonkey * 100)}%`}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
      <section className="ar-card" aria-labelledby="ar-calib-h">
        <h2 id="ar-calib-h" className="ar-card-h">
          Who forecasts better? <small>the betting crowd vs the simulation</small>
        </h2>
        <p className="ar-hint" style={{ marginTop: 0 }}>
          When betting closes, the arena freezes two forecasts of the winner: the market&apos;s prices (what the crowd paid) and the fair odds (2,000 simulated finishes with everyone frozen). When the round ends, each is scored. Brier is Σ (p − outcome)²: 0 is perfect, lower is better. Log loss is −ln of the probability given to the winner. &ldquo;Favourite won&rdquo; is how often the top pick was right.
        </p>
        {c.rounds === 0 ? (
          <p className="ar-empty">No round has been scored yet: a round counts once someone was watching when its betting closed.</p>
        ) : (
          <>
            <table className="ar-bt ar-calib">
              <thead>
                <tr>
                  <th scope="col">Forecaster</th>
                  <th scope="col">Brier</th>
                  <th scope="col">Log loss</th>
                  <th scope="col">Favourite won</th>
                </tr>
              </thead>
              <tbody>
                {([["Betting crowd", c.market, "market"], ["Simulation", c.fair, "fair"]] as const).map(([label, f, key]) => (
                  <tr key={key} className={cx(c.leader === key && "mine")}>
                    <td>{label}</td>
                    <td>{num(f.brier)}</td>
                    <td>{num(f.log)}</td>
                    <td>{f.top === null ? "–" : `${Math.round(f.top * 100)}%`}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <p className="ar-hint">{verdict}</p>
          </>
        )}
      </section>
    </div>
  );
}

function Curves({ rows }: { rows: Backtest["rows"] }) {
  const all = rows.flatMap((r) => r.curve);
  if (!all.length) return null;
  const lo = Math.min(...all);
  const hi = Math.max(...all);
  const W = 800;
  const H = 220;
  const n = Math.max(...rows.map((r) => r.curve.length));
  const X = (i: number) => (i / Math.max(1, n - 1)) * (W - 8) + 4;
  const Y = (v: number) => H - 8 - ((v - lo) / (hi - lo || 1)) * (H - 16);
  return (
    <svg className="ar-bt-chart" viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" role="img" aria-label="Every agent's equity over the last day">
      <line x1={0} x2={W} y1={Y(10_000)} y2={Y(10_000)} stroke="var(--k-rule-strong)" strokeDasharray="4 4" vectorEffect="non-scaling-stroke" />
      {rows.map((r) => (
        <path key={r.id} d={r.curve.map((v, i) => `${i ? "L" : "M"}${X(i).toFixed(1)},${Y(v).toFixed(1)}`).join(" ")} fill="none" stroke={r.color} strokeWidth={r.mine ? 3.5 : 1.75} opacity={r.mine === false ? 0.45 : 1} vectorEffect="non-scaling-stroke" />
      ))}
    </svg>
  );
}

function BacktestTable({ bt }: { bt: Backtest }) {
  return (
    <>
      <Curves rows={bt.rows} />
      <div className="ar-scroll ar-scroll-bt">
      <table className="ar-bt">
        <thead>
          <tr>
            <th scope="col">Agent</th>
            <th scope="col">Return</th>
            <th scope="col">Sharpe</th>
            <th scope="col">Max drawdown</th>
            <th scope="col">Trades</th>
            <th scope="col">Hit rate</th>
            {bt.luck && <th scope="col" title="How many random portfolios in the same markets it beat over the same day">Beat the darts?</th>}
          </tr>
        </thead>
        <tbody>
          {bt.rows.map((r) => (
            <tr key={r.id} className={cx(r.mine && "mine")}>
              <td>
                <span className="ar-dot" style={{ ["--ag" as string]: r.color, display: "inline-block", marginRight: 8 }} aria-hidden="true" />
                {r.name}
                {r.mine ? " (yours)" : ""}
              </td>
              <td className={r.stats.ret >= 0 ? "up" : "down"}>{pct(r.stats.ret, 2)}</td>
              <td>{r.stats.sharpe.toFixed(1)}</td>
              <td>{(r.stats.maxDd * 100).toFixed(1)}%</td>
              <td>{r.stats.trades}</td>
              <td>{r.stats.hit === null ? "–" : `${Math.round(r.stats.hit * 100)}%`}</td>
              {bt.luck && <td><LuckCell l={bt.luck[r.id]} /></td>}
            </tr>
          ))}
        </tbody>
      </table>
      </div>
      {bt.luck && Object.keys(bt.luck).length > 0 && (
        <p className="ar-hint">
          <b>Beat the darts?</b> Each agent is measured against 500 dartboard portfolios: random positions (long or short, random size) in exactly the markets it trades, bought when it started, paying the same fees, and held all day. &ldquo;Beat 470 of 500&rdquo; is how many finished below it. If an agent cannot beat a random position held all day, its trading added nothing. With this many agents tested at once, one of them beating most darts is expected by chance, so <i>edge</i> needs the result to survive Holm&apos;s correction (adjusted p under 0.05); <i>maybe</i> means it beat at least 90% of them on its own; <i>luck</i> means darts did as well.
        </p>
      )}
    </>
  );
}

function SweepMap({ s }: { s: Sweep }) {
  const [ax, ay] = s.axes;
  const lim = Math.max(0.002, ...s.grid.flat().map((x) => Math.abs(x)));
  const cell = (x: number) => `color-mix(in srgb, ${x >= 0 ? "var(--k-green)" : "var(--k-no)"} ${Math.round((Math.abs(x) / lim) * 75)}%, var(--k-card))`;
  const good = s.profitable >= 0.6;
  const topish = s.rank <= Math.ceil((s.cells + 1) / 4);
  const verdict =
    s.chosen.ret > 0 && good
      ? "Broad: most settings around it made money too, so the result looks like a property of the rule, not of the exact numbers. One day is still one day."
      : s.chosen.ret > 0 && topish
        ? "Fluke risk: your settings did well but most of the grid did not. A setting that only works at one spot is usually the day's noise, picked out by tuning."
        : s.chosen.ret > 0
          ? "Middling: it made money, but so did plenty of other settings, and many did better."
          : good
            ? "Unlucky spot: most of the grid made money, but not your exact settings. Try moving towards the green."
            : "This rule lost money over the last day at almost any setting. Tuning will not save it today; a different day or different markets might.";
  const idleBest = s.best.trades === 0 ? " The best cell never traded at all: on this day, sitting in cash beat every version of the rule." : "";
  return (
    <div className="ar-sweep">
      <p className="ar-hint" style={{ margin: "10px 0 8px" }}>
        Your settings made <b className={s.chosen.ret >= 0 ? "up" : "down"}>{pct(s.chosen.ret, 2)}</b> over the last day ({s.chosen.trades} trades), rank {s.rank} of {s.cells + 1}. {Math.round(s.profitable * s.cells)} of {s.cells} settings made money; the median made {pct(s.median, 2)}.
      </p>
      <div className="ar-scroll">
        <table className="ar-heat ar-sweep-grid" aria-label={`Day return for each ${ax!.label}${ay ? ` and ${ay.label}` : ""}`}>
          <thead>
            <tr>
              <th scope="col" className="ar-sweep-corner">
                {ax!.label} ↓{ay ? <><br />{ay.label} →</> : null}
              </th>
              {(ay ? ay.values : [NaN]).map((y, j) => (
                <th key={j} scope="col">{ay ? y : "Return"}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {ax!.values.map((x, i) => (
              <tr key={x}>
                <th scope="row">{x}</th>
                {s.grid[i]!.map((r, j) => {
                  const mine = s.near[0] === i && s.near[1] === j;
                  const best = s.best.at[0] === i && s.best.at[1] === j;
                  return (
                    <td key={j} className={cx(mine && "mine")} style={{ background: cell(r) }} title={`${ax!.label} ${x}${ay ? `, ${ay.label} ${ay.values[j]}` : ""}: ${pct(r, 2)}${mine ? " (nearest to yours)" : ""}${best ? " (best)" : ""}`}>
                      {s.trades[i]![j] === 0 ? "idle" : pct(r, 1)}
                      {best ? "\u00a0★" : ""}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="ar-hint">
        <span className="ar-sweep-key" aria-hidden="true" /> outlined: the cell nearest your settings · ★ the best cell · &ldquo;idle&rdquo;: never traded. {verdict}
        {idleBest}
      </p>
    </div>
  );
}

function LuckCell({ l }: { l: Luck | undefined }) {
  if (!l) return <span className="ar-muted">–</span>;
  const beat = Math.round((1 - l.p) * (l.n + 1));
  const verdict = l.adj < 0.05 ? "edge" : l.p < 0.1 ? "maybe" : "luck";
  return (
    <span title={`p = ${l.p.toFixed(3)}, Holm-adjusted ${l.adj.toFixed(3)}; the median dartboard portfolio made ${pct(l.median, 2)}, the best 10% at least ${pct(l.p90, 2)}`}>
      <span className="hd-num">
        beat {beat} of {l.n}
      </span>{" "}
      <span className={cx("ar-luck", verdict)}>{verdict}</span>
    </span>
  );
}

function BacktestTab() {
  const [bt, setBt] = useState<Backtest | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    api<Backtest>("/api/arena/backtest").then(setBt, (e) => setErr(e instanceof Error ? e.message : "Could not run the backtest"));
  }, []);
  return (
    <section className="ar-card" aria-labelledby="ar-bt-h">
      <h2 id="ar-bt-h" className="ar-card-h">
        Every agent over the last day <small>{bt ? `${bt.bars} one-minute bars of real prices, a decision every 5 minutes` : ""}</small>
      </h2>
      <p className="ar-hint" style={{ marginTop: 0 }}>
        The same agents, replayed on the last 24 hours of real prices with the same $10,000, fees and slippage. Prediction contracts have no history, so the prediction-market agents sit this one out. One day is a small sample: luck is a big part of any single day.
      </p>
      {err && <p className="ar-err">{err}</p>}
      {!bt && !err && <p className="ar-muted">Replaying the day…</p>}
      {bt && <BacktestTable bt={bt} />}
      {bt?.diversity && <DiversityCard bt={bt} d={bt.diversity} />}
    </section>
  );
}

function DiversityCard({ bt, d }: { bt: Backtest; d: Diversity }) {
  const row = Object.fromEntries(bt.rows.map((r) => [r.id, r]));
  const live = d.ids.map((id, i) => ({ id, i })).filter(({ i }) => d.corr[i]![i] === 1);
  const idle = d.ids.filter((_, i) => d.corr[i]![i] !== 1).map((id) => row[id]?.name ?? id);
  if (live.length < 2) return null;
  const cell = (x: number | null) =>
    x === null ? "transparent" : `color-mix(in srgb, ${x >= 0 ? "var(--k-green)" : "var(--k-no)"} ${Math.round(Math.abs(x) * 70)}%, var(--k-card))`;
  const short = (name: string) => name.replace(/^The /, "").slice(0, 14);
  // The most alike and the most opposite pairs, from the upper triangle of the matrix.
  const pairs = live.flatMap(({ id, i }, a) => live.slice(a + 1).map(({ id: o, i: j }) => ({ a: id, b: o, rho: d.corr[i]![j] ?? 0 }))).sort((x, y) => y.rho - x.rho);
  const alike = pairs.slice(0, 3);
  const apart = pairs.slice(-3).reverse().filter((p) => !alike.includes(p));
  const nm = (id: string) => row[id]?.name ?? id;
  return (
    <div className="ar-div">
      <h3 className="ar-card-h" style={{ fontSize: "1.0625rem" }}>
        How different are they? <small>correlation of returns, step by step</small>
      </h3>
      <p className="ar-hint" style={{ marginTop: 0 }}>
        Each square is the correlation ρ between two agents&apos; returns over the day: green when they win and lose together, red when one gains as the other loses, dark when they are unrelated. From the whole matrix, the effective number of independent strategies is n² ÷ Σρ² (one if every agent made the same bet, n if they share nothing).
      </p>
      <div className="ar-kv ar-div-stats">
        <div>
          <small>Independent strategies</small>
          <b>{d.effN === null ? "–" : d.effN.toFixed(1)}</b> <span className="ar-muted">of {d.active}</span>
        </div>
        {d.blend && d.avg && (
          <>
            <div>
              <small>All of them in one fund</small>
              <b className={d.blend.ret >= 0 ? "up" : "down"}>{pct(d.blend.ret, 2)}</b>
            </div>
            <div>
              <small>Sharpe: blend vs average</small>
              <b>{d.blend.sharpe.toFixed(1)}</b> <span className="ar-muted">vs {d.avg.sharpe.toFixed(1)}</span>
            </div>
            <div>
              <small>Drawdown: blend vs average</small>
              <b>{(d.blend.maxDd * 100).toFixed(1)}%</b> <span className="ar-muted">vs {(d.avg.maxDd * 100).toFixed(1)}%</span>
            </div>
          </>
        )}
      </div>
      <div className="ar-scroll">
        <table className="ar-heat" aria-label="Correlation between every pair of agents">
          <thead>
            <tr>
              <th scope="col"><span className="sr-only">Agent</span></th>
              {live.map(({ id }) => (
                <th key={id} scope="col" title={row[id]?.name}>
                  <span className="ar-dot" style={{ ["--ag" as string]: row[id]?.color }} aria-hidden="true" />
                  <span className="ar-heat-col">{short(row[id]?.name ?? id)}</span>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {live.map(({ id, i }) => (
              <tr key={id}>
                <th scope="row">
                  <span className="ar-dot" style={{ ["--ag" as string]: row[id]?.color, display: "inline-block", marginRight: 8 }} aria-hidden="true" />
                  {row[id]?.name ?? id}
                </th>
                {live.map(({ id: o, i: j }) => {
                  const x = d.corr[i]![j]!;
                  return (
                    <td key={o} style={{ background: cell(x) }} title={`${row[id]?.name} and ${row[o]?.name}: ρ = ${x === null ? "n/a" : x.toFixed(2)}`}>
                      {i === j ? "" : x === null ? "–" : x.toFixed(2).replace(/^(-?)0\./, "$1.")}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="ar-pairs">
        <div>
          <h4>Most alike</h4>
          <ul className="ar-list">
            {alike.map((p) => (
              <li key={`${p.a}:${p.b}`}>
                <span className="grow">{nm(p.a)} &amp; {nm(p.b)}</span>
                <span className="hd-num">ρ {p.rho.toFixed(2)}</span>
              </li>
            ))}
          </ul>
        </div>
        <div>
          <h4>Most opposite</h4>
          <ul className="ar-list">
            {apart.map((p) => (
              <li key={`${p.a}:${p.b}`}>
                <span className="grow">{nm(p.a)} &amp; {nm(p.b)}</span>
                <span className="hd-num">ρ {p.rho.toFixed(2)}</span>
              </li>
            ))}
          </ul>
        </div>
      </div>
      {idle.length > 0 && <p className="ar-hint">Never traded today, so left out: {idle.join(", ")}.</p>}
    </div>
  );
}

function BuildTab({ v, onBuilt }: { v: View; onBuilt: () => void }) {
  const archs = v.builder.archetypes;
  const [kind, setKind] = useState(archs[0]?.key ?? "trend");
  const arch = archs.find((a) => a.key === kind)!;
  const [params, setParams] = useState<Record<string, number>>({});
  const [name, setName] = useState("");
  const [persona, setPersona] = useState("");
  const [color, setColor] = useState(v.builder.colors[0]!);
  const [uni, setUni] = useState<string[]>(arch.universe);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [made, setMade] = useState<{ agent: { name: string }; joins: number; startsAt: number; backtest: Backtest | null } | null>(null);
  const [sw, setSw] = useState<Sweep | null>(null);
  const [swBusy, setSwBusy] = useState(false);
  const [swErr, setSwErr] = useState<string | null>(null);
  // A map drawn for other settings would mislead: clear it whenever the strategy, a knob or the markets change.
  useEffect(() => setSw(null), [kind, params, uni]);
  async function testSettings() {
    setSwBusy(true);
    setSwErr(null);
    try {
      setSw(await api<Sweep>("/api/arena/sweep", { method: "POST", body: JSON.stringify({ archetype: kind, params, universe: uni }) }));
    } catch (e) {
      setSwErr(e instanceof Error ? e.message : "Could not test it");
    } finally {
      setSwBusy(false);
    }
  }
  useEffect(() => {
    setParams(Object.fromEntries(arch.params.map((p) => [p.key, p.def])));
    setUni(arch.universe);
  }, [kind, arch]);
  const markets = useMemo(() => v.builder.markets, [v.builder.markets]);
  async function build() {
    setBusy(true);
    setErr(null);
    try {
      const r = await api<typeof made>("/api/arena/agents", { method: "POST", body: JSON.stringify({ name, archetype: kind, params, persona, universe: uni, color }) });
      setMade(r);
      onBuilt();
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Could not build it");
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="ar-build">
      <section className="ar-card" aria-labelledby="ar-build-h">
        <h2 id="ar-build-h" className="ar-card-h">
          Build an agent <small>joins the next round</small>
        </h2>
        <p className="ar-hint" style={{ marginTop: 0 }}>Pick a brain, tune it, name it, and send it in. You can run {v.builder.max} at a time{v.builder.mine.length ? ` (yours now: ${v.builder.mine.join(", ")})` : ""}.</p>
        <div className="ar-archs" role="group" aria-label="Strategy">
          {archs.map((a) => (
            <button key={a.key} className="ar-arch" aria-pressed={kind === a.key} onClick={() => setKind(a.key)}>
              <b>{a.label}</b>
              <span>{a.logic}</span>
            </button>
          ))}
        </div>
      </section>
      <section className="ar-card" aria-labelledby="ar-tune-h">
        <h2 id="ar-tune-h" className="ar-card-h">{arch.label}</h2>
        <p className="ar-formula" style={{ marginTop: 0 }}>{arch.formula}</p>
        {arch.params.map((p) => (
          <div key={p.key} className="ar-slider">
            <label htmlFor={`p-${p.key}`}>
              {p.label} <output>{params[p.key] ?? p.def}</output>
            </label>
            <input id={`p-${p.key}`} type="range" min={p.min} max={p.max} step={p.step} value={params[p.key] ?? p.def} onChange={(e) => setParams({ ...params, [p.key]: Number(e.target.value) })} />
            <small>{p.hint}</small>
          </div>
        ))}
        <div className="ar-field">
          Markets it trades
          <div className="ar-checks" role="group" aria-label="Markets">
            {markets.map((m) => (
              <button key={m} className="ar-chip" aria-pressed={uni.includes(m)} onClick={() => setUni(uni.includes(m) ? uni.filter((x) => x !== m) : [...uni, m])}>
                {m === "all" ? "Everything" : m === "prediction" ? "Prediction markets" : m === "crypto" ? "All crypto" : m === "gold" ? "Gold" : m === "stock" ? "Stocks" : m}
              </button>
            ))}
          </div>
        </div>
        {arch.params.length > 0 && (
          <div className="ar-field">
            <button className="ar-btn ghost" disabled={swBusy || !uni.length} onClick={testSettings}>
              {swBusy ? "Replaying 25 versions of it…" : "Is this setting a fluke? Test it on the last day"}
            </button>
            {swErr && <p className="ar-err" role="alert">{swErr}</p>}
            {sw && <SweepMap s={sw} />}
          </div>
        )}
        <label className="ar-field">
          Name
          <input value={name} onChange={(e) => setName(e.target.value)} maxLength={20} placeholder="Night Owl" />
        </label>
        <label className="ar-field">
          Personality (one line, shown on its card)
          <textarea value={persona} onChange={(e) => setPersona(e.target.value)} maxLength={90} placeholder="Only trusts what happens after midnight." />
        </label>
        <div className="ar-field">
          Colour
          <div className="ar-swatches" role="group" aria-label="Colour">
            {v.builder.colors.map((c) => (
              <button key={c} className="ar-swatch" style={{ background: c }} aria-pressed={color === c} aria-label={`Colour ${c}`} onClick={() => setColor(c)} />
            ))}
          </div>
        </div>
        <button className="ar-btn" disabled={busy || name.trim().length < 2 || !uni.length} onClick={build}>
          {busy ? "Building and backtesting…" : "Send it into the arena"}
        </button>
        {err && <p className="ar-err" role="alert">{err}</p>}
      </section>
      {made && (
        <section className="ar-card" style={{ gridColumn: "1 / -1" }} aria-labelledby="ar-made-h">
          <h2 id="ar-made-h" className="ar-card-h">
            {made.agent.name} joins round {made.joins} <small>starts in {clock(made.startsAt - Date.now())}</small>
          </h2>
          {made.backtest ? (
            <>
              <p className="ar-hint" style={{ marginTop: 0 }}>
                Here is how it would have done over the last day against the house agents: #{made.backtest.rows.findIndex((r) => r.mine) + 1} of {made.backtest.rows.length}.
              </p>
              <BacktestTable bt={made.backtest} />
            </>
          ) : (
            <p className="ar-hint">No backtest right now (prices unreachable). It still joins the next round.</p>
          )}
        </section>
      )}
    </div>
  );
}
