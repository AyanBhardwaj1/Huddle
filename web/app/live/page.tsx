"use client";
// Live odds board: every sports market Gemini is trading, de-vigged, with the micromarkets inside each game
// (halftime lead, a goal in the first 10', overtime...) and a linked two-leg ladder, all derived from the live
// price by the scoring models in lib/micro/derive.ts. Polls /api/live every 30 s; the league filter is in the URL.
import { useEffect, useMemo, useRef, useState } from "react";
import { api, usePoll } from "@/components/client";
import { Icon, Wordmark } from "@/components/huddle";
import { cx } from "@/components/phone/ui";
import type { Derived } from "@/lib/micro/derive";
import { ladderBody, questionFor, whereLine } from "@/lib/micro/derive";
import { Slip, SLIP_MAX, type SlipLeg } from "./Slip";

interface Team { code: string; name: string; short: string; prob: number | null }
interface Game {
  id: string; league: string; title: string; startTime: string | null; live: boolean; url: string | null; volume: number | null;
  home: Team; away: Team; draw: number | null; derived: Derived | null;
  score: { home: number; away: number; display: string; state: string; lines?: { home: number[]; away: number[] } } | null;
  total?: { kind: "points"; mu: number; sigma: number } | { kind: "goals"; lambda: number; scored: number } | null;
}
interface LiveData { asOf: string; live: boolean; source: string; note: string; leagues: string[]; count: number; games: Game[] }

const pct = (p: number) => `${Math.round(p * 100)}%`;

interface Party {
  code: string;
  /** A question can open right now (between questions). */
  ready: boolean;
}

/** The party this browser hosts (/host keeps its web box id in localStorage), polled every 5 s. */
function useMyParty(): Party | null {
  const [box, setBox] = useState<string | null>(null);
  useEffect(() => {
    try {
      setBox(localStorage.getItem("huddle:host-box"));
    } catch {
      /* private mode */
    }
  }, []);
  const { data } = usePoll(box ? () => api<{ screen: string; code?: string; footer?: string }>(`/api/kiosk/state?kiosk=${encodeURIComponent(box)}`) : null, 5000);
  if (!data || data.screen === "select") return null;
  const code = data.code ?? /·\s*([A-Z]{3,6})\s*$/.exec(data.footer ?? "")?.[1];
  if (!code) return null;
  return { code, ready: data.screen === "lobby" || data.screen === "result" };
}

type Opener = (text: string, prior: number, rationale: string, ref: { event: string; micro: string; league: string }, rule?: unknown) => Promise<void>;
type LadderOpener = (body: ReturnType<typeof ladderBody>) => Promise<void>;

export default function LivePage() {
  const [league, setLeague] = useState<string>("ALL");
  const [query, setQuery] = useState("");
  useEffect(() => {
    const sp = new URLSearchParams(window.location.search);
    const q = sp.get("league");
    if (q) setLeague(q.toUpperCase());
    setQuery(sp.get("q") ?? "");
  }, []);
  const search = (v: string) => {
    setQuery(v);
    const u = new URL(window.location.href);
    if (v.trim()) u.searchParams.set("q", v);
    else u.searchParams.delete("q");
    window.history.replaceState(null, "", u);
  };
  const pick = (l: string) => {
    setLeague(l);
    const u = new URL(window.location.href);
    if (l === "ALL") u.searchParams.delete("league");
    else u.searchParams.set("league", l);
    window.history.replaceState(null, "", u);
  };
  const { data, error } = usePoll(() => api<LiveData>(`/api/live?limit=120`), 30_000);
  const games = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return (data?.games ?? [])
      .filter((g) => league === "ALL" || (league === "LIVE" ? g.live : g.league === league))
      .filter((g) => !needle || [g.home.name, g.away.name, g.home.code, g.away.code, g.title].some((x) => x.toLowerCase().includes(needle)));
  }, [data, league, query]);
  // Each game's home win price over the polls since this page opened (a 30 s step): the line on its card.
  const trail = useRef(new Map<string, number[]>());
  useEffect(() => {
    for (const g of data?.games ?? []) {
      const p = g.derived?.fair.home;
      if (typeof p !== "number") continue;
      const xs = trail.current.get(g.id) ?? [];
      if (xs[xs.length - 1] !== p || xs.length === 0) xs.push(p);
      trail.current.set(g.id, xs.slice(-40));
    }
  }, [data]);
  const leagues = useMemo(() => {
    const order = ["NFL", "NBA", "EPL", "NHL", "NCAAF", "NCAAM", "MLS", "UCL", "MLB"];
    return [...new Set((data?.games ?? []).map((g) => g.league))].sort((a, b) => order.indexOf(a) - order.indexOf(b));
  }, [data]);
  const liveN = games.filter((g) => g.live).length;
  const party = useMyParty();
  const [note, setNote] = useState<{ text: string; ok: boolean } | null>(null);
  // The parlay slip: moments from any games, opened in the party as one multi-leg ladder.
  const [slip, setSlip] = useState<SlipLeg[]>([]);
  const [slipBusy, setSlipBusy] = useState(false);
  // The slip survives a reload in this browser (a convenience: prices are re-read when it is opened).
  const loaded = useRef(false);
  useEffect(() => {
    try {
      const saved = JSON.parse(localStorage.getItem("huddle:slip") ?? "[]") as SlipLeg[];
      if (Array.isArray(saved)) setSlip(saved.filter((x) => x && typeof x.key === "string" && typeof x.prior === "number").slice(0, SLIP_MAX));
    } catch {
      /* nothing saved */
    }
    loaded.current = true;
  }, []);
  useEffect(() => {
    if (!loaded.current) return;
    try {
      localStorage.setItem("huddle:slip", JSON.stringify(slip));
    } catch {
      /* private mode */
    }
  }, [slip]);
  const toggleSlip = (leg: SlipLeg) =>
    setSlip((x) => (x.some((y) => y.key === leg.key) ? x.filter((y) => y.key !== leg.key) : x.length >= SLIP_MAX ? x : [...x, leg]));
  // Each leg at its price on the board right now (a leg added minutes ago has moved with the game).
  const slipNow = slip.map((leg) => {
    const [gameId, microId] = leg.key.split(":");
    const p = data?.games.find((g) => g.id === gameId)?.derived?.micros.find((m) => m.id === microId)?.p;
    return typeof p === "number" ? { ...leg, prior: p } : leg;
  });
  const openSlip = async () => {
    if (!party || slip.length < 2) return;
    setSlipBusy(true);
    try {
      await api(`/api/lobby/${party.code}/custom`, {
        body: { ladder: { legs: slipNow.map((g) => ({ text: g.text, tag: g.tag, prior: g.prior })), rationale: `A ${slip.length}-leg slip from the live board, legs priced from Gemini's live odds.` } },
      });
      setNote({ text: `Parlay open in party ${party.code}: ${slip.length} legs. Settle each one from your host screen as it happens.`, ok: true });
      setSlip([]);
    } catch (e) {
      setNote({ text: (e as Error).message, ok: false });
    } finally {
      setSlipBusy(false);
    }
  };
  const openLadder: LadderOpener = async (body) => {
    if (!party) return;
    try {
      await api(`/api/lobby/${party.code}/custom`, { body: { ladder: body } });
      const settles = "rules" in body && !!body.rules;
      setNote({ text: `Ladder open in party ${party.code}: ${body.legs[0].text}, then ${body.legs[1].text.toLowerCase()}. ${settles ? "Each step settles itself from the live score (or tap it on your host screen)." : "Settle each step from your host screen."}`, ok: true });
    } catch (e) {
      setNote({ text: (e as Error).message, ok: false });
    }
  };
  const open: Opener = async (text, prior, rationale, ref, rule) => {
    if (!party) return;
    try {
      await api(`/api/lobby/${party.code}/custom`, { body: { text, prior, rationale, lockSecs: 30, label: "Live", ref, ...(rule ? { rule } : {}) } });
      setNote({ text: `Open in party ${party.code}: “${text}?” at ${pct(prior)}. ${rule ? "It settles itself from the live score (or tap it on your host screen)." : "Settle it from your host screen."}`, ok: true });
    } catch (e) {
      setNote({ text: (e as Error).message, ok: false });
    }
  };
  const time = useMemo(() => new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" }), []);

  return (
    <div className="ph-screen lv">
      <header className="lv-top">
        <a href="/" className="lv-brand" aria-label="Huddle home">
          <Wordmark lit={3} />
        </a>
        <span className="lv-role">Live odds</span>
        <a className="hd-btn hd-btn-secondary lv-host" href="/host">
          Host a party <Icon name="arrowRight" size={16} />
        </a>
      </header>

      <main className="lv-main" id="main">
        <section className="lv-hero" aria-labelledby="lv-h">
          <h1 id="lv-h" className="lv-h">Every game has a hundred smaller games inside it.</h1>
          <p className="lv-lead">
            Gemini prices who wins. Our models turn that one live number into the moments inside the game: who leads at the half, a goal in the first ten minutes, overtime. Linked moments are priced together, so a two-step ladder is never just the product of its steps.{" "}
            <a className="lv-inline" href="/math">See how the math works</a>.
          </p>
          <p className="lv-status" role="status" aria-live="polite">
            {data ? (
              <>
                <span className={cx("lv-dot", data.live && "on")} aria-hidden="true" />
                {data.live ? "Live from Gemini Prediction Markets" : data.note} · updated {time.format(new Date(data.asOf))}
                {liveN > 0 && ` · ${liveN} in progress`}
              </>
            ) : error ? (
              <>Can’t reach the odds right now. Retrying…</>
            ) : (
              <>Loading live prices…</>
            )}
          </p>
        </section>

        <p className={cx("lv-party", party && "on")}>
          {party ? (
            <>
              <Icon name="bolt" size={16} /> Hosting party <b className="hd-num">{party.code}</b>.{" "}
              {party.ready ? "Tap “Open in my party” on any moment below to trade it with your friends." : "Finish the current question to open another one."}{" "}
              <a href="/host">Back to host screen</a>
            </>
          ) : (
            <>
              Watching with friends? <a href="/host">Host a party</a> and any moment below opens on everyone’s phone at the model’s price.
            </>
          )}
        </p>
        <p className="lv-note" role="status" aria-live="polite" data-ok={note?.ok ? "1" : "0"}>
          {note?.text}
        </p>

        <div className="lv-search">
          <label htmlFor="lv-q" className="sr-only">Find a team</label>
          <Icon name="search" size={16} />
          <input
            id="lv-q"
            name="team-search"
            type="search"
            className="hd-field lv-q"
            placeholder="Find a team… (Steelers, Lakers, Arsenal)"
            value={query}
            onChange={(e) => search(e.target.value)}
            autoComplete="off"
            spellCheck={false}
            enterKeyHint="search"
          />
        </div>

        <nav className="lv-chips" aria-label="Leagues">
          {["ALL", "LIVE", ...leagues].map((l) => (
            <button key={l} type="button" className={cx("lv-chip", league === l && "on", l === "LIVE" && "is-live")} aria-pressed={league === l} onClick={() => pick(l)}>
              {l === "ALL" ? "All" : l === "LIVE" ? "In progress" : l}
              <span className="hd-num">
                {l === "ALL" ? data?.games.length ?? 0 : l === "LIVE" ? data?.games.filter((g) => g.live).length ?? 0 : data?.games.filter((g) => g.league === l).length ?? 0}
              </span>
            </button>
          ))}
        </nav>

        {!data && !error && <div className="lv-grid">{[0, 1, 2, 3, 4, 5].map((i) => <div key={i} className="lv-card lv-skel" />)}</div>}
        {data && games.length === 0 && (
          <p className="lv-empty">
            {query.trim() ? `No game matches “${query.trim()}”${league === "ALL" ? "" : ` in ${league === "LIVE" ? "games in progress" : league}`}.` : `No ${league === "ALL" ? "" : `${league} `}markets open on Gemini right now. Check back closer to game time.`}
          </p>
        )}
        <ul className="lv-grid" aria-label="Games">
          {games.map((g) => (
            <GameCard
              key={g.id}
              g={g}
              time={time}
              open={party?.ready ? open : null}
              openLadder={party?.ready ? openLadder : null}
              trail={trail.current.get(g.id) ?? []}
              inSlip={(k) => slip.some((x) => x.key === k)}
              onSlip={toggleSlip}
              slipFull={slip.length >= SLIP_MAX}
            />
          ))}
        </ul>

        <Slip legs={slipNow} onRemove={(k) => setSlip((x) => x.filter((y) => y.key !== k))} onClear={() => setSlip([])} onOpen={openSlip} canOpen={!!party?.ready} busy={slipBusy} />

        <footer className="lv-foot ph-hint">
          Prices are Gemini’s, with the bookmaker margin removed. Micromarkets are our models’ fair values, not offers: open one in a Huddle party to trade it with friends.
        </footer>
      </main>
    </div>
  );
}

function GameCard({
  g, time, open, openLadder, trail, inSlip, onSlip, slipFull,
}: {
  g: Game; time: Intl.DateTimeFormat; open: Opener | null; openLadder: LadderOpener | null; trail: number[];
  inSlip: (key: string) => boolean; onSlip: (leg: SlipLeg) => void; slipFull: boolean;
}) {
  const d = g.derived;
  const usd0 = useMemo(() => new Intl.NumberFormat(undefined, { style: "currency", currency: "USD", maximumFractionDigits: 0 }), []);
  const day = useMemo(() => new Intl.DateTimeFormat(undefined, { weekday: "short" }), []);
  const start = g.startTime ? new Date(g.startTime) : null;
  const fair = d?.fair;
  return (
    <li className={cx("lv-card", g.live && "is-live")}>
      <div className="lv-card-top">
        <span className="lv-league">{g.league}</span>
        {g.score ? (
          <span className={cx(g.score.state === "in" ? "lv-live" : "lv-when")}>
            {g.score.state === "in" && <span className="lv-dot on" aria-hidden="true" />} {g.score.display}
          </span>
        ) : start ? (
          <span className="lv-when">
            {day.format(start)} {time.format(start)}
          </span>
        ) : null}
        {g.volume !== null && g.volume > 0 && <span className="lv-vol hd-num">{usd0.format(g.volume)} traded</span>}
      </div>

      <div className="lv-teams">
        <div className="lv-team">
          <span className="lv-team-name">
            {g.away.short}
            {g.score && <span className="lv-score hd-num">{g.score.away}</span>}
          </span>
          <span className="lv-team-p hd-num">{fair ? pct(fair.away) : "–"}</span>
        </div>
        {fair && fair.draw > 0 && (
          <div className="lv-team is-draw">
            <span className="lv-team-name">Draw</span>
            <span className="lv-team-p hd-num">{pct(fair.draw)}</span>
          </div>
        )}
        <div className="lv-team is-home">
          <span className="lv-team-name">
            {g.score && <span className="lv-score hd-num">{g.score.home}</span>}
            {g.home.short}
          </span>
          <span className="lv-team-p hd-num">{fair ? pct(fair.home) : "–"}</span>
        </div>
      </div>
      {fair && (
        <div className="lv-bar" role="img" aria-label={`${g.away.short} ${pct(fair.away)}${fair.draw ? `, draw ${pct(fair.draw)}` : ""}, ${g.home.short} ${pct(fair.home)}`}>
          <span className="a" style={{ flexGrow: fair.away }} />
          {fair.draw > 0 && <span className="d" style={{ flexGrow: fair.draw }} />}
          <span className="h" style={{ flexGrow: fair.home }} />
        </div>
      )}

      {g.score?.lines && g.score.lines.home.length > 0 && (
        <p className="lv-lines hd-num">
          {g.score.lines.home.map((h, i) => (
            <span key={i}>
              <span className="lv-lines-p">{periodTag(g.league, i, g.score!.lines!.home.length, g.score!.display)}</span> {g.score!.lines!.away[i] ?? 0}-{h}
            </span>
          ))}
        </p>
      )}
      {trail.length >= 2 && <MiniLine points={trail} label={`${g.home.short} win price since you opened this page`} />}
      {g.total && (
        <p className="lv-total">
          {g.total.kind === "points" ? (
            <>
              Market total: <b className="hd-num">{g.total.mu.toFixed(1)}</b> points, give or take <b className="hd-num">{g.total.sigma.toFixed(1)}</b>
            </>
          ) : (
            <>
              Market expects <b className="hd-num">{g.total.lambda.toFixed(2)}</b> more goals{g.total.scored ? ` after ${g.total.scored}` : ""}
            </>
          )}
        </p>
      )}

      {d && d.micros.length > 0 && (
        <ul className="lv-micros" aria-label={`Micromarkets in ${g.title}`}>
          {d.micros.map((m) => (
            <li key={m.id} title={m.how}>
              <span className="lv-m-label">
                {m.label}
                <span className="sr-only">. {m.how}.</span>
              </span>
              <span className="lv-m-track" aria-hidden="true">
                <span style={{ width: `${(m.p * 100).toFixed(2)}%` }} />
              </span>
              <b className="hd-num">{pct(m.p)}</b>
              <span className="lv-m-actions">
                {open && (
                  <button type="button" className="lv-open" onClick={() => open(questionFor(g, m.label), m.p, `${whereLine(g)}: ${m.how}. ${d.model}`, { event: g.id, micro: m.id, league: g.league }, (m as { rule?: unknown }).rule)} aria-label={`Open in my party: ${m.label}, ${pct(m.p)}`}>
                    <Icon name="plus" size={14} /> Open in my party
                  </button>
                )}
                {(() => {
                  const key = `${g.id}:${m.id}`;
                  const on = inSlip(key);
                  return (
                    <button
                      type="button"
                      className={cx("lv-open lv-slip-add", on && "on")}
                      aria-pressed={on}
                      disabled={!on && slipFull}
                      onClick={() => onSlip({ key, text: questionFor(g, m.label), tag: m.label.slice(0, 18), prior: m.p })}
                    >
                      <Icon name={on ? "check" : "ticket"} size={14} /> {on ? "On your slip" : "Add to slip"}
                    </button>
                  );
                })()}
              </span>
            </li>
          ))}
        </ul>
      )}

      {d?.ladder && (
        <div className="lv-ladder">
          <p className="lv-ladder-legs">
            <span>{d.ladder.legs[0]}</span>
            <Icon name="arrowRight" size={14} />
            <span>{d.ladder.legs[1]}</span>
          </p>
          <p className="lv-ladder-nums">
            <span>
              Both <b className="hd-num">{pct(d.ladder.joint)}</b>
            </span>
            <span>
              if independent <b className="hd-num">{pct(d.ladder.independent)}</b>
            </span>
            <span>
              2nd given 1st <b className="hd-num">{pct(d.ladder.given)}</b>
            </span>
          </p>
          {d.ladder.rules && <p className="lv-ladder-auto">Each step settles itself from the live score.</p>}
          {openLadder && (
            <button type="button" className="lv-open lv-open-ladder" onClick={() => openLadder(ladderBody(g, d.ladder!, d.model))}>
              <Icon name="plus" size={14} /> Open this ladder in my party
            </button>
          )}
        </div>
      )}

      <div className="lv-card-foot">
        {d ? <p className="lv-model">{d.model}</p> : g.score?.state === "post" ? <p className="lv-model">Final. Gemini settles this market soon.</p> : null}
        {g.url && (
          <a className="lv-link" href={g.url} target="_blank" rel="noreferrer">
            On Gemini <Icon name="external" size={13} />
          </a>
        )}
      </div>
    </li>
  );
}

/** The home side's win price over this visit (no axes: direction and size of the move are the point). */
function MiniLine({ points, label }: { points: number[]; label: string }) {
  const w = 120;
  const h = 28;
  const lo = Math.min(...points);
  const hi = Math.max(...points);
  const span = Math.max(0.02, hi - lo);
  const xy = points.map((p, i) => `${((i / (points.length - 1)) * w).toFixed(1)},${(h - 2 - ((p - lo) / span) * (h - 4)).toFixed(1)}`).join(" ");
  const first = points[0]!;
  const last = points[points.length - 1]!;
  const move = Math.round((last - first) * 100);
  return (
    <p className="lv-mini">
      <svg width={w} height={h} viewBox={`0 0 ${w} ${h}`} role="img" aria-label={`${label}: ${Math.round(first * 100)}% to ${Math.round(last * 100)}%`}>
        <polyline points={xy} fill="none" stroke="currentColor" strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" />
      </svg>
      <span className={cx("hd-num", move > 0 && "up", move < 0 && "down")}>
        {move > 0 ? "+" : move < 0 ? "−" : "±"}
        {Math.abs(move)} pts
      </span>
    </p>
  );
}

/** "Q1", "P2", "H1", "OT", "SO": the period's short tag for the by-period line. */
function periodTag(league: string, i: number, n: number, display = ""): string {
  const L = league.toUpperCase();
  const reg = L === "NHL" ? 3 : /^(EPL|UCL|MLS|NCAAM)$/.test(L) ? 2 : 4;
  // A regular-season shootout is the last entry and ESPN says so ("Final/SO"); playoff overtimes are 2OT, 3OT...
  if (i >= reg) return L === "NHL" && i === n - 1 && i >= reg + 1 && /SO/.test(display) ? "SO" : i === reg ? "OT" : `${i - reg + 1}OT`;
  return `${L === "NHL" ? "P" : reg === 2 ? "H" : "Q"}${i + 1}`;
}
