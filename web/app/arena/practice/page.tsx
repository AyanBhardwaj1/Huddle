"use client";
// The practice arena (docs/prd/04-offline.md): the whole arena running on this device. The house agents, the engine,
// the LMSR market and the Monte Carlo fair odds all run here, bar by bar, on a day of real prices saved the last
// time this device was online (or a seeded synthetic day). No server, no account, works offline.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Wordmark } from "@/components/huddle";
import { cx } from "@/components/phone/ui";
import { HOUSE } from "@/lib/arena/agents";
import { START_CASH } from "@/lib/arena/core";
import { standings } from "@/lib/arena/engine";
import { prices } from "@/lib/arena/market";
import * as P from "@/lib/arena/practice";

const STATE_KEY = "huddle:practice:v1";
const TAPE_KEY = "huddle:tape:v1";
const NEXT_KEY = "huddle:tape:next";
const SPEEDS = [
  { label: "Slow", ms: 2000 },
  { label: "Fast", ms: 500 },
  { label: "Turbo", ms: 120 },
] as const;

const pct = (x: number, d = 2) => `${x > 0 ? "+" : x < 0 ? "−" : ""}${Math.abs(x * 100).toFixed(d)}%`;
const odds = (p: number | undefined) => (p === undefined ? "–" : p < 0.005 ? "<1%" : p > 0.995 ? ">99%" : `${Math.round(p * 100)}%`);
const NAME = Object.fromEntries(HOUSE.map((s) => [s.id, s]));

function readJson(key: string): unknown {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}
function writeJson(key: string, x: unknown): boolean {
  try {
    localStorage.setItem(key, JSON.stringify(x));
    return true;
  } catch {
    return false;
  }
}

type Loaded = { tape: ReturnType<typeof P.expand>; c: P.CompactTape; source: P.Practice["source"] };

export default function PracticePage() {
  const [data, setData] = useState<Loaded | null>(null);
  const [newer, setNewer] = useState<P.CompactTape | null>(null);
  const [online, setOnline] = useState(true);
  const [err, setErr] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState(1);
  const [stake, setStake] = useState(50);
  const [, setVersion] = useState(0);
  const prac = useRef<P.Practice | null>(null);
  const lastSave = useRef(0);
  const bump = () => setVersion((n) => n + 1);

  const save = useCallback((force = false) => {
    const now = Date.now();
    if (!prac.current || (!force && now - lastSave.current < 1000)) return;
    lastSave.current = now;
    writeJson(STATE_KEY, prac.current);
  }, []);

  const start = useCallback((d: Loaded, keep: boolean) => {
    const saved = keep ? readJson(STATE_KEY) : null;
    prac.current = P.fits(saved, d.tape) ? saved : P.newPractice(d.tape, (Math.random() * 2 ** 31) | 0, d.source);
    save(true);
    bump();
  }, [save]);

  // Load: the tape practice is running on (saved), then, if online, the server's latest day of real prices.
  useEffect(() => {
    setOnline(navigator.onLine);
    const on = () => setOnline(true);
    const off = () => setOnline(false);
    addEventListener("online", on);
    addEventListener("offline", off);
    let cancelled = false;
    (async () => {
      const kept = readJson(TAPE_KEY);
      let d: Loaded | null = null;
      if (P.isCompact(kept)) d = { c: kept, tape: P.expand(kept), source: kept.assets.some((a) => a.source === "synthetic") ? "synthetic" : "saved" };
      let fresh: P.CompactTape | null = null;
      try {
        const r = await fetch("/api/arena/tape", { cache: "no-store" });
        const j = await r.json();
        if (r.ok && P.isCompact(j) && P.barsOf(P.expand(j)) > P.WARM + 20) fresh = j;
      } catch {
        /* offline: practise on what is saved */
      }
      if (cancelled) return;
      if (fresh) {
        if (!d || d.source === "synthetic" || !P.fits(readJson(STATE_KEY), d.tape)) {
          d = { c: fresh, tape: P.expand(fresh), source: "saved" };
          writeJson(TAPE_KEY, fresh);
        } else if (fresh.at - d.c.at > 30 * 60_000) {
          writeJson(NEXT_KEY, fresh);
          setNewer(fresh);
        }
      }
      if (!d) {
        const next = readJson(NEXT_KEY);
        if (P.isCompact(next)) d = { c: next, tape: P.expand(next), source: "saved" };
      }
      if (!d) {
        // Never been online: a seeded synthetic day, kept so the practice can resume on it.
        const c = P.compact(P.synthTape((Math.random() * 2 ** 31) | 0, 900, Date.now()));
        writeJson(TAPE_KEY, c);
        d = { c, tape: P.expand(c), source: "synthetic" };
      }
      setData(d);
      try {
        start(d, true);
      } catch (e) {
        setErr(e instanceof Error ? e.message : "Could not start practice");
      }
    })();
    return () => {
      cancelled = true;
      removeEventListener("online", on);
      removeEventListener("offline", off);
    };
  }, [start]);

  const step = useCallback(() => {
    const p = prac.current;
    if (!p || !data) return;
    const r = P.tick(p, data.tape);
    if (r) {
      const net = r.won - r.spent;
      setMsg(r.spent ? { ok: net >= 0, text: `Round ${r.id}: ${r.name} won (${pct(r.ret)}). You staked ${r.spent} and got ${r.won} back: ${net >= 0 ? "+" : "−"}${Math.abs(net)}.` } : { ok: true, text: `Round ${r.id}: ${r.name} won (${pct(r.ret)}).` });
    }
    save(!!r);
    bump();
  }, [data, save]);

  useEffect(() => {
    if (!playing) return;
    const t = setInterval(step, SPEEDS[speed]!.ms);
    return () => clearInterval(t);
  }, [playing, speed, step]);
  useEffect(() => {
    const flush = () => save(true);
    addEventListener("pagehide", flush);
    return () => removeEventListener("pagehide", flush);
  }, [save]);

  const p = prac.current;
  const rows = useMemo(() => {
    if (!p || !data) return [];
    const v = P.viewAt(data.tape, p.bar);
    const px = prices(p.pool);
    return standings(p.round, v, 1).map((s, i) => ({ ...s, rank: i + 1, price: px[s.id] ?? 0, fair: p.odds[s.id] ?? 0, shares: p.shares[s.id] ?? 0, value: P.cashValue(p, s.id), style: NAME[s.id]?.persona ?? "" }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [p, data, p?.bar, p?.round.id, p?.points]);

  function act(fn: () => string) {
    try {
      setMsg({ ok: true, text: fn() });
    } catch (e) {
      setMsg({ ok: false, text: e instanceof Error ? e.message : "Could not do that" });
    }
    save(true);
    bump();
  }

  function reset(useNewer: boolean) {
    if (!data) return;
    let d = data;
    if (useNewer && newer) {
      writeJson(TAPE_KEY, newer);
      d = { c: newer, tape: P.expand(newer), source: "saved" };
      setData(d);
      setNewer(null);
    }
    setPlaying(false);
    setMsg(null);
    start(d, false);
  }

  const open = p ? P.bettingOpen(p) : false;
  const barInRound = p ? p.bar - p.startBar : 0;
  const atStake = rows.reduce((a, r) => a + r.value, 0);
  const net = p ? p.history.reduce((a, h) => a + h.won - h.spent, 0) : 0;
  const when = data ? new Date(P.timeAt(data.tape, p?.bar ?? 0)) : null;

  return (
    <div className="ph-screen ar">
      <header className="ar-top">
        <a href="/" className="ar-brand" aria-label="Huddle home">
          <Wordmark lit={3} />
        </a>
        <span className="ar-role">Practice arena</span>
        <nav className="ar-nav" aria-label="Elsewhere">
          <a href="/arena">Live arena</a>
        </nav>
      </header>
      <main className="ar-main" id="main">
        <section className="ar-hero" aria-labelledby="pr-h">
          <div>
            <p className="ar-kicker">
              <span className={cx("pr-dot", online ? "on" : "off")} aria-hidden="true" /> {online ? "Online" : "Offline"} · runs on this device
            </p>
            <h1 id="pr-h" className="ar-h">Practise on the bots.</h1>
            <p className="ar-lead">
              The house agents, engine and market of the live arena, all running in your browser. Rounds of {p?.roundBars ?? 15} one-minute bars, replayed as fast as you like. Practice points only, saved on this device, and it keeps working with no connection.
            </p>
          </div>
          {p && (
            <div className="ar-clock" aria-live="off">
              <span>Round {p.round.id}</span>
              <b className="hd-num">
                {barInRound}/{p.roundBars}
              </b>
              <span className={cx(!open && "closed")}>{open ? `Betting closes in ${P.closeBar(p) - p.bar} bar${P.closeBar(p) - p.bar === 1 ? "" : "s"}` : "Betting closed for this round"}</span>
            </div>
          )}
        </section>

        {err && <p className="ar-err">{err}</p>}
        {!p && !err && <p className="ar-muted">Starting the engine…</p>}

        {p && data && (
          <>
            <section className="ar-card pr-controls" aria-label="Replay controls">
              <div className="pr-row">
                <button className="ar-btn pr-play" onClick={() => setPlaying(!playing)} aria-pressed={playing}>
                  {playing ? "Pause" : "Play"}
                </button>
                <button className="ar-chip" onClick={step} disabled={playing}>
                  Next bar
                </button>
                <div className="ar-chips pr-speeds" role="group" aria-label="Speed">
                  {SPEEDS.map((s, i) => (
                    <button key={s.label} className="ar-chip" aria-pressed={speed === i} onClick={() => setSpeed(i)}>
                      {s.label}
                    </button>
                  ))}
                </div>
              </div>
              <p className="ar-hint">
                {data.source === "synthetic" ? "A synthetic market (this device has not saved real prices yet)" : `Real prices from ${data.c.assets.map((a) => a.label).slice(0, 4).join(", ")}${data.c.assets.length > 4 ? " and more" : ""}, saved ${new Date(data.c.at).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })}`}
                {when && ` · now replaying ${when.toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })}`}
                {p.laps > 0 && ` · lap ${p.laps + 1}`}
              </p>
              {newer && (
                <p className="ar-hint">
                  Newer prices are saved.{" "}
                  <button className="pr-link" onClick={() => reset(true)}>
                    Start over on them
                  </button>
                </p>
              )}
            </section>

            <div className="ar-grid pr-grid">
              <section className="ar-card" aria-labelledby="pr-board">
                <h2 id="pr-board" className="ar-card-h">
                  Standings <small>return · market vs fair · your shares</small>
                </h2>
                <ol className="pr-agents">
                  {rows.map((r) => (
                    <li key={r.id} className="pr-agent" style={{ ["--ag" as string]: r.color }}>
                      <span className="ar-rank hd-num">{r.rank}</span>
                      <span className="pr-who">
                        <span className="ar-name">
                          <span className="ar-dot" aria-hidden="true" />
                          {r.name}
                        </span>
                        <span className="ar-style">{r.style}</span>
                      </span>
                      <span className="ar-num">
                        <b className={r.ret > 0 ? "up" : r.ret < 0 ? "down" : ""}>{pct(r.ret)}</b>
                        <small>${Math.round(r.equity).toLocaleString("en-US")}</small>
                      </span>
                      <span className="ar-odds" title="Market price to win the round, and the fair odds from 600 simulated futures run on this device">
                        <b>{odds(r.price)}</b>
                        <small className={r.fair - r.price > 0.03 ? "up" : r.fair - r.price < -0.03 ? "down" : ""}>fair {odds(r.fair)}</small>
                      </span>
                      <span className="pr-acts">
                        {r.shares > 0 && (
                          <button className="ar-chip pr-cash" disabled={!open} onClick={() => act(() => `Cashed out ${r.name} for ${P.cashOut(p, r.id)} points`)} title={`${Math.floor(r.shares)} shares, pays ${Math.floor(r.shares)} if ${r.name} wins`}>
                            {Math.floor(r.shares)} sh · cash {r.value}
                          </button>
                        )}
                        <button className="ar-chip" disabled={!open || p.points < 1} onClick={() => act(() => `${Math.floor(P.bet(p, r.id, Math.min(stake, p.points)))} shares of ${r.name} for ${Math.min(stake, p.points)} points`)}>
                          Bet {Math.min(stake, Math.max(1, p.points))}
                        </button>
                      </span>
                    </li>
                  ))}
                </ol>
              </section>

              <aside className="ar-side" aria-label="Your practice points">
                <section className="ar-card" aria-labelledby="pr-me">
                  <h2 id="pr-me" className="ar-card-h">
                    Your practice points <small>best {p.best.toLocaleString("en-US")}</small>
                  </h2>
                  <dl className="ar-st-kv">
                    <div>
                      <dt>Spendable</dt>
                      <dd className="hd-num">{p.points.toLocaleString("en-US")}</dd>
                    </div>
                    <div>
                      <dt>Bets worth now</dt>
                      <dd className="hd-num">{atStake.toLocaleString("en-US")}</dd>
                    </div>
                    <div>
                      <dt>Net over {p.history.length} round{p.history.length === 1 ? "" : "s"}</dt>
                      <dd className={cx("hd-num", net > 0 ? "up" : net < 0 ? "down" : "")}>
                        {net > 0 ? "+" : net < 0 ? "−" : ""}
                        {Math.abs(net)}
                      </dd>
                    </div>
                  </dl>
                  <div className="ar-chips" role="group" aria-label="Stake per bet">
                    {[10, 50, 100, 250].map((x) => (
                      <button key={x} className="ar-chip" aria-pressed={stake === x} onClick={() => setStake(x)}>
                        {x}
                      </button>
                    ))}
                  </div>
                  {msg && (
                    <p className={msg.ok ? "ar-ok" : "ar-err"} role="status">
                      {msg.text}
                    </p>
                  )}
                  <p className="ar-hint">The market maker starts every round at even odds. A simulated crowd trades it: most of them buy whatever the fair odds say is cheap, some at random. Beat them.</p>
                  <button className="pr-link" onClick={() => reset(false)}>
                    Reset practice
                  </button>
                </section>

                <section className="ar-card" aria-labelledby="pr-crowd">
                  <h2 id="pr-crowd" className="ar-card-h">
                    The crowd <small>this round</small>
                  </h2>
                  {p.crowd.length === 0 ? (
                    <p className="ar-empty">Quiet so far.</p>
                  ) : (
                    <ul className="ar-list">
                      {[...p.crowd].reverse().slice(0, 8).map((c, i) => (
                        <li key={`${c.bar}-${i}`}>
                          <span className="grow">
                            {c.sharp ? "A sharp" : "Someone"} bought {NAME[c.id]?.name ?? c.id}
                          </span>
                          <span className="hd-num ar-muted">{c.points} pts</span>
                        </li>
                      ))}
                    </ul>
                  )}
                </section>

                {p.history.length > 0 && (
                  <section className="ar-card" aria-labelledby="pr-hist">
                    <h2 id="pr-hist" className="ar-card-h">
                      Rounds <small>newest first</small>
                    </h2>
                    <ul className="ar-list">
                      {[...p.history].reverse().slice(0, 8).map((h) => (
                        <li key={h.id}>
                          <span className="ar-dot" style={{ ["--ag" as string]: h.color }} aria-hidden="true" />
                          <span className="grow">
                            R{h.id} · {h.name} {pct(h.ret)}
                          </span>
                          <span className={cx("hd-num", h.won - h.spent > 0 ? "up" : h.won - h.spent < 0 ? "down" : "ar-muted")}>{h.spent ? `${h.won - h.spent >= 0 ? "+" : "−"}${Math.abs(h.won - h.spent)}` : "–"}</span>
                        </li>
                      ))}
                    </ul>
                  </section>
                )}
              </aside>
            </div>
            <p className="ar-hint">
              Every agent starts each round with ${START_CASH.toLocaleString("en-US")}. Install Huddle from your browser menu to keep this on your home screen.
            </p>
          </>
        )}
      </main>
    </div>
  );
}
