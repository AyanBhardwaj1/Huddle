"use client";
// Standalone host: everything the box on the table does, on a phone or a laptop. It drives a "web box" through
// the same kiosk API the ESP32 uses (/api/kiosk/state + /api/kiosk/touch), so every screen the box can show
// (pick a game, how to play, lobby, live question, result, Call it! moments) works here too.
//   /host            a private web box for this browser (id kept in localStorage)
//   /host?box=1      control a physical box from your phone (add &key=... when KIOSK_KEY is set)
// On a laptop the TV board for the party sits next to the controls.
import { useEffect, useMemo, useRef, useState } from "react";
import { api, usePoll, useQueryParam, type KioskScreen } from "@/components/client";
import type { KioskCard } from "@/lib/kiosk";
import { Qr } from "@/components/Qr";
import { Icon, Wordmark } from "@/components/huddle";
import { cx } from "@/components/phone/ui";
import { ladderBody, questionFor, whereLine, type DerivedLadder } from "@/lib/micro/derive";

const BOX_KEY = "huddle:host-box";

function newBoxId(): string {
  const a = new Uint8Array(12);
  crypto.getRandomValues(a);
  return `web-${Array.from(a, (b) => "abcdefghijklmnopqrstuvwxyz0123456789"[b % 36]).join("")}`;
}

function useBoxId(): { box: string | null; physical: boolean; reset: () => void } {
  const param = useQueryParam("box");
  const [own, setOwn] = useState<string | null>(null);
  useEffect(() => {
    let id: string | null = null;
    try {
      id = localStorage.getItem(BOX_KEY);
    } catch {
      /* private mode */
    }
    if (!id) {
      id = newBoxId();
      try {
        localStorage.setItem(BOX_KEY, id);
      } catch {
        /* the id lives for this page view */
      }
    }
    setOwn(id);
  }, []);
  const reset = () => {
    const id = newBoxId();
    try {
      localStorage.setItem(BOX_KEY, id);
    } catch {
      /* ignore */
    }
    setOwn(id);
  };
  return { box: param || own, physical: !!param, reset };
}

type Btn = KioskScreen["buttons"][number];

export default function HostPage() {
  const { box, physical, reset } = useBoxId();
  const key = useQueryParam("key");
  const headers = useMemo(() => { const h: Record<string, string> = {}; if (key) h["x-kiosk-key"] = key; return h; }, [key]);
  const { data, error: pollError, lastOk } = usePoll(box ? () => api<KioskScreen>(`/api/kiosk/state?kiosk=${encodeURIComponent(box)}`, { headers }) : null, 1000);
  const [override, setOverride] = useState<KioskScreen | null>(null);
  const [pending, setPending] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [origin, setOrigin] = useState("");
  useEffect(() => setOrigin(window.location.origin), []);
  useEffect(() => setOverride(null), [data]);

  const s = override ?? data;
  // Only the lobby screens carry the code; the live screens name it in the footer ("Huddle · ABCD"). Keep the last
  // one seen so the TV board and the code chip stay up for the whole game.
  const [lastCode, setLastCode] = useState<string | null>(null);
  const seen = s?.code ?? /·\s*([A-Z]{3,6})\s*$/.exec(s?.footer ?? "")?.[1] ?? null;
  useEffect(() => {
    if (s?.screen === "select") setLastCode(null);
    else if (seen) setLastCode(seen);
  }, [s?.screen, seen]);
  const code = s?.screen === "select" ? null : seen ?? lastCode;
  const joinUrl = code && origin ? `${origin}/l/${code}` : null;

  async function touch(id: string) {
    if (!box || pending) return;
    setPending(id);
    try {
      setOverride(await api<KioskScreen>("/api/kiosk/touch", { body: { kiosk: box, id }, headers }));
    } catch (e) {
      const d = (e as { data?: KioskScreen & { error?: string } }).data;
      if (d?.screen) setOverride(d);
      setToast((e as Error).message);
      if (toastTimer.current) clearTimeout(toastTimer.current);
      toastTimer.current = setTimeout(() => setToast(null), 4000);
    } finally {
      setPending(null);
    }
  }

  const stale = lastOk > 0 && Date.now() - lastOk > 6000;
  const showTv = !!code && s?.screen !== "select";

  return (
    <div className="ph-screen hs">
      <a href="#host-main" className="sr-only hs-skip">Skip to the controls</a>
      <header className="hs-top">
        <a href="/" className="hs-brand" aria-label="Huddle home">
          <Wordmark lit={3} />
        </a>
        <span className="hs-role">{physical ? `Hosting box ${box}` : "Host"}</span>
        {code && (
          <span className="hs-code hd-num" translate="no" aria-label={`Party code ${code.split("").join(" ")}`}>
            {code}
          </span>
        )}
      </header>

      {stale && (
        <p className="hs-banner" role="status">
          <Icon name="wifiOff" size={16} /> Reconnecting…
        </p>
      )}
      {pollError && !s && !/kiosk key/i.test(pollError.message) && (
        <p className="hs-banner" role="alert">
          <Icon name="warn" size={16} /> Can’t reach Huddle: {pollError.message}
        </p>
      )}
      {((pollError && /kiosk key/i.test(pollError.message)) || (toast && /kiosk key/i.test(toast))) && <KeyPrompt />}

      <div className={cx("hs-grid", showTv && "with-tv")}>
        <main id="host-main" className="hs-main" aria-busy={!s}>
          {!s ? <HostSkeleton /> : <Console s={s} code={code} joinUrl={joinUrl} pending={pending} onTouch={touch} />}
          {!physical && s?.screen === "select" && (
            <p className="hs-foot ph-hint">
              No box on the table? This page is the box. Got one? Open <code translate="no">/host?box=1</code> to run it from your phone.
              {" "}
              <button type="button" className="hs-link" onClick={reset}>
                Start a fresh party room
              </button>
            </p>
          )}
        </main>
        {showTv && code && (
          <aside className="hs-tv" aria-label="TV board">
            <div className="hs-tv-head">
              <span>TV board</span>
              <a className="hs-link" href={`/watch/${code}`} target="_blank" rel="noreferrer">
                Open full screen <Icon name="external" size={14} />
              </a>
            </div>
            <iframe className="hs-tv-frame" src={`/watch/${code}`} title="TV board for this party" loading="lazy" />
          </aside>
        )}
      </div>

      <p className="hs-toast" role="status" aria-live="polite" data-on={toast ? "1" : "0"}>
        {toast && (
          <>
            <Icon name="warn" size={16} /> {toast}
          </>
        )}
      </p>
    </div>
  );
}

/**
 * This deployment protects its boxes with KIOSK_KEY: ask for it once and keep it in the address (?key=...),
 * the same way the box preview (/kiosk) takes it.
 */
function KeyPrompt() {
  const [v, setV] = useState("");
  return (
    <form
      className="hs-banner hs-key"
      onSubmit={(e) => {
        e.preventDefault();
        const u = new URL(window.location.href);
        u.searchParams.set("key", v.trim());
        window.location.replace(u.toString());
      }}
    >
      <label htmlFor="hs-key">This box needs its kiosk key (from the person who set it up).</label>
      <span className="hs-key-row">
        <input id="hs-key" name="kiosk-key" className="hd-field" value={v} onChange={(e) => setV(e.target.value)} autoComplete="off" spellCheck={false} placeholder="Kiosk key…" />
        <button type="submit" className="hd-btn hd-btn-prime" disabled={!v.trim()}>
          Use key
        </button>
      </span>
    </form>
  );
}

function HostSkeleton() {
  return (
    <div className="hs-skel" aria-label="Loading…">
      <span />
      <span />
      <span />
    </div>
  );
}

function Console({ s, code, joinUrl, pending, onTouch }: { s: KioskScreen; code: string | null; joinUrl: string | null; pending: string | null; onTouch: (id: string) => void }) {
  // Moment buttons can come as screen buttons (lobby, result) or as `calls`: show each once, in the Call it! card.
  const isCall = (id: string) => id.startsWith("moment:");
  const calls = [
    ...(s.calls ?? []).filter((c) => isCall(c.id)),
    ...s.buttons.filter((b) => isCall(b.id) && !(s.calls ?? []).some((c) => c.id === b.id)).map((b) => ({ id: b.id, label: b.label, enabled: true })),
  ];
  // "How do you want to play?": the four modes as cards (the join code comes on the next step).
  const isModePick = s.screen === "message" && s.buttons.some((b) => b.id.startsWith("mode:")) && s.buttons.every((b) => b.id.startsWith("mode:"));
  const buttons = isModePick ? [] : s.buttons.filter((b) => !isCall(b.id));
  const modeCall = (s.calls ?? []).find((c) => c.id.startsWith("mode:"));
  return (
    <div className="hs-console">
      <section className="hs-card hd-card hd-rise" aria-labelledby="hs-title">
        <p className="hs-kicker">{kicker(s)}</p>
        <h1 id="hs-title" className="hs-title">{s.title}</h1>
        {s.subtitle && !isModePick && <p className="hs-sub">{s.subtitle}</p>}

        {s.screen === "select" && <GamePicker s={s} pending={pending} onTouch={onTouch} />}
        {isModePick && <ModePicker s={s} pending={pending} onTouch={onTouch} />}
        {(s.screen === "lobby" || (s.screen === "message" && s.code && !isModePick)) && joinUrl && <JoinPanel s={s} joinUrl={joinUrl} />}
        {(s.screen === "market" || s.screen === "locked") && <LivePanel s={s} />}
        {(s.screen === "market" || s.screen === "locked" || s.screen === "result") && <Standings s={s} />}
        {s.screen === "result" && <ResultPanel s={s} />}
        {(s.screen === "ended" || s.screen === "message") && s.lines && s.lines.length > 0 && (
          <ul className="hs-lines">
            {s.lines.map((x) => (
              <li key={x}>{x}</li>
            ))}
          </ul>
        )}

        {buttons.length > 0 && (
          <div className={cx("hs-actions", buttons.length > 2 && "many")}>
            {buttons.map((b) => (
              <ActionButton key={b.id} b={b} pending={pending} onTouch={onTouch} />
            ))}
          </div>
        )}
        {modeCall && s.screen === "lobby" && (
          <button type="button" className="hs-link hs-mode" onClick={() => onTouch(modeCall.id)} disabled={!!pending}>
            {modeCall.label} · change
          </button>
        )}
      </section>

      {(s.screen === "lobby" || s.screen === "result") && code && calls.some((c) => c.id === "moment:live_pick") && <LiveMoments code={code} />}

      {(s.screen === "lobby" || s.screen === "result") && !calls.some((c) => c.id === "moment:live_pick") && (
        <a className="hs-card hd-card hd-rise hs-livelink" href="/live">
          <span>
            <b>Watching a live game?</b>
            <span className="ph-hint">Open a moment from any game on Gemini right now: halftime leads, comebacks, the next goal, priced from the live odds.</span>
          </span>
          <Icon name="arrowRight" size={18} />
        </a>
      )}

      {calls.length > 0 && (
        <section className="hs-card hd-card hd-rise hs-calls" aria-labelledby="hs-calls-h">
          <h2 id="hs-calls-h" className="ph-h3">
            <Icon name="bolt" size={16} /> Call it!
          </h2>
          <p className="ph-hint">Something just happened on TV? Tap it and a market opens on every phone, priced by the model.</p>
          <div className="hs-call-grid">
            {calls.map((c) => (
              <button
                key={c.id}
                type="button"
                className={cx("hs-call hd-press", pending === c.id && "busy")}
                disabled={!c.enabled || !!pending}
                onClick={() => onTouch(c.id)}
              >
                {pending === c.id ? "Opening…" : c.label}
              </button>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}

/** A Calls only night (no money): the box screen says so in its title or summary line. */
function callsOnly(s: KioskScreen): boolean {
  return /Calls only/.test(`${s.title ?? ""} ${s.traded ?? ""}`);
}

function kicker(s: KioskScreen): string {
  switch (s.screen) {
    case "select":
      return "Step 1 of 3 · Pick a game";
    case "message":
      return s.code ? "Step 2 of 3 · How to play" : "Heads up";
    case "lobby":
      return "Step 3 of 3 · Get everyone in";
    case "market":
      return callsOnly(s) ? "Live · calls open" : "Live · trading open";
    case "locked":
      return callsOnly(s) ? "Calls are in" : "Trading closed";
    case "result":
      return "Result";
    case "ended":
      return "Game over";
    default:
      return "";
  }
}

const DESTRUCTIVE: Record<string, string> = {
  end: "End the game for everyone? Players can still cash out on their phones.",
  cancel: "Cancel this party? Everyone in it is sent back to the start.",
};

function ActionButton({ b, pending, onTouch }: { b: Btn; pending: string | null; onTouch: (id: string) => void }) {
  const cls =
    b.style === "yes" ? (b.id.startsWith("resolve") ? "hs-yes" : "hd-btn-prime") : b.style === "no" ? "hs-no" : b.style === "primary" ? "hd-btn-prime" : "hd-btn-secondary";
  return (
    <button
      type="button"
      className={cx("hd-btn hd-press", cls)}
      disabled={!!pending}
      aria-busy={pending === b.id}
      onClick={() => {
        // Ending or cancelling stops the party for everyone: ask first (the box's own buttons are one tap away anyway).
        const ask = DESTRUCTIVE[b.id.split(":")[0]!];
        if (ask && !window.confirm(ask)) return;
        onTouch(b.id);
      }}
    >
      {pending === b.id ? "Working…" : b.label}
    </button>
  );
}

const MODES: Record<string, { title: string; line: string }> = {
  "mode:market": { title: "Market", line: "Prices move with every bet. Ladders, parlays and live moments live here." },
  "mode:pool": { title: "Pool", line: "Everyone’s stake goes in one pot; the winners split it." },
  "mode:mirror": { title: "Gemini odds", line: "Bet at Gemini’s live price. A winning share pays\u00a0$1." },
  "mode:h2h": { title: "Head to head", line: "Post an offer at your odds, or take a friend’s." },
  "mode:calls": { title: "Calls only", line: "No money at all. Everyone calls the chances; honest calls score best, and a wrong side knocks you out of Last one standing." },
};

function ModePicker({ s, pending, onTouch }: { s: KioskScreen; pending: string | null; onTouch: (id: string) => void }) {
  const order = ["mode:market", "mode:pool", "mode:mirror", "mode:h2h", "mode:calls"];
  const modes = s.buttons.filter((b) => MODES[b.id]).sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
  return (
    <ul className="hs-modes" aria-label="Ways to play">
      {modes.map((b) => (
        <li key={b.id}>
          <button type="button" className={cx("hs-mode-card hd-press", b.id === "mode:market" && "rec", pending === b.id && "busy")} disabled={!!pending} onClick={() => onTouch(b.id)}>
            <span className="hs-mode-title">
              {MODES[b.id]!.title}
              {b.id === "mode:market" && <span className="hs-tag">Most to do</span>}
            </span>
            <span className="hs-mode-line">{pending === b.id ? "Setting up…" : MODES[b.id]!.line}</span>
          </button>
        </li>
      ))}
    </ul>
  );
}

function GamePicker({ s, pending, onTouch }: { s: KioskScreen; pending: string | null; onTouch: (id: string) => void }) {
  const cards = s.cards ?? (s.tiles ?? []).map((t) => ({ id: t.id, title: t.label, sub: t.sub, enabled: t.enabled }));
  // Live sports night first: it works with whatever game is on TV tonight.
  const live = cards.filter((c) => c.enabled).sort((a, b) => Number(!!(b as KioskCard).livePick) - Number(!!(a as KioskCard).livePick));
  const soon = cards.filter((c) => !c.enabled);
  return (
    <>
      <ul className="hs-games" aria-label="Games">
        {live.map((c) => {
          const card = c as KioskCard;
          return (
            <li key={c.id}>
              <button
                type="button"
                className={cx("hs-game hd-press", card.livePick && "is-live", pending === c.id && "busy")}
                style={{ ["--team" as string]: card.color ?? "var(--k-green)" }}
                disabled={!!pending}
                onClick={() => onTouch(c.id)}
              >
                <span className="hs-game-meta">
                  {card.league && <span>{card.league}</span>}
                  {card.date && <span>{card.date}</span>}
                  {card.gemini && <span className="hs-tag">Gemini odds</span>}
                  {card.livePick && <span className="hs-tag hs-tag-live">On right now</span>}
                </span>
                <span className="hs-game-title">{c.title}</span>
                <span className="hs-game-sub">{pending === c.id ? "Setting up…" : c.sub}</span>
              </button>
            </li>
          );
        })}
      </ul>
      {soon.length > 0 && (
        <p className="ph-hint hs-soon">
          Quick demos coming soon: {soon.map((c) => ((c as KioskCard).about ? `${c.title.toLowerCase()} (${(c as KioskCard).about!.toLowerCase()})` : c.title.toLowerCase())).join(", ")}.
        </p>
      )}
    </>
  );
}

function JoinPanel({ s, joinUrl }: { s: KioskScreen; joinUrl: string }) {
  const [copied, setCopied] = useState(false);
  const roster = s.roster ?? (s.players ?? []).map((name) => ({ name, cents: 0, deposited: 0 }));
  return (
    <div className="hs-join">
      <div className="hs-qr">
        <Qr text={joinUrl} size={176} />
      </div>
      <div className="hs-join-side">
        <p className="ph-hint">Scan to join, or go to</p>
        <p className="hs-url" translate="no">
          {joinUrl.replace(/^https?:\/\//, "")}
        </p>
        <div className="hs-join-btns">
          <button
            type="button"
            className="hd-btn hd-btn-secondary"
            onClick={async () => {
              try {
                if (navigator.share) await navigator.share({ title: "Join my Huddle", url: joinUrl });
                else {
                  await navigator.clipboard.writeText(joinUrl);
                  setCopied(true);
                  setTimeout(() => setCopied(false), 2000);
                }
              } catch {
                /* share sheet dismissed */
              }
            }}
          >
            <Icon name="send" size={16} /> {copied ? "Link copied" : "Share link"}
          </button>
          <a className="hd-btn hd-btn-quiet" href={joinUrl} target="_blank" rel="noreferrer">
            Play on this device <Icon name="external" size={14} />
          </a>
        </div>
        <h2 className="ph-label hs-in">{roster.length ? `${roster.length} in` : "Nobody in yet"}</h2>
        {roster.length > 0 ? (
          <ul className="hs-roster">
            {roster.map((p) => (
              <li key={p.name}>
                <span className="hs-av" aria-hidden="true">{p.name.slice(0, 1).toUpperCase()}</span>
                <span className="hs-name">{p.name}</span>
                <span className="hd-num hs-cash">{p.deposited === undefined ? "" : p.deposited > 0 ? `$${(p.deposited / 100).toFixed(2)}` : "no money yet"}</span>
              </li>
            ))}
          </ul>
        ) : (
          <p className="ph-hint">Names show up here as people join.</p>
        )}
      </div>
    </div>
  );
}

function LivePanel({ s }: { s: KioskScreen }) {
  const yes = s.yes ?? 50;
  // Calls only: no price. While open the calls stay hidden (nobody anchors, the host included); once locked the bar
  // is the crowd's pooled call.
  if (callsOnly(s) && s.screen === "market") {
    return (
      <div className="hs-live">
        {s.question && <p className="hs-q">{s.question}</p>}
        <p className="hs-bar-legend hd-num">
          <span>Calls hidden until the lock</span>
          {typeof s.lockIn === "number" && <span className="hs-clock">{s.lockIn}s to lock</span>}
        </p>
        <p className="ph-hint">{s.traded}</p>
      </div>
    );
  }
  return (
    <div className="hs-live">
      {s.question && <p className="hs-q">{s.question}</p>}
      <div className="hs-bar" role="img" aria-label={`Yes ${yes} percent, No ${100 - yes} percent`}>
        <span className="hs-bar-yes" style={{ width: `${yes}%` }} />
      </div>
      <div className="hs-bar-legend hd-num">
        <span className="y">{callsOnly(s) ? `Crowd ${yes}%` : `Yes ${yes}%`}</span>
        {typeof s.lockIn === "number" && s.screen === "market" && <span className="hs-clock">{s.lockIn}s to lock</span>}
        <span className="n">No {100 - yes}%</span>
      </div>
      <p className="ph-hint">
        {s.traded}
        {typeof s.model === "number" ? ` · model ${s.model}%` : ""}
      </p>
      {s.odds && s.odds.length > 1 && (
        <ul className="hs-odds" aria-label="More odds right now">
          {s.odds.slice(1, 5).map((o) => (
            <li key={o.label}>
              <span>{o.label}</span>
              <b className="hd-num">{o.p}%</b>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function ResultPanel({ s }: { s: KioskScreen }) {
  return (
    <div className="hs-result">
      <p className={cx("hs-verdict hd-pop", s.result === "YES" ? "y" : "n")}>{s.result === "YES" ? "Yes" : "No"}</p>
      {s.question && <p className="hs-q">{s.question}</p>}
      {s.lines && (
        <ul className="hs-lines">
          {s.lines.map((x) => (
            <li key={x}>{x}</li>
          ))}
        </ul>
      )}
    </div>
  );
}

interface LiveGameRow {
  id: string;
  league: string;
  live: boolean;
  home: { short: string };
  away: { short: string };
  score: { home: number; away: number; display: string } | null;
  derived: { model: string; micros: { id: string; label: string; p: number; how: string }[]; ladder: DerivedLadder | null } | null;
}

/**
 * Live sports night: pick a real game on Gemini and open one of its moments in this party, without leaving the
 * host screen. Games in progress first (ESPN), refreshed every 30 s.
 */
function LiveMoments({ code }: { code: string }) {
  const { data } = usePoll(() => api<{ games: LiveGameRow[] }>("/api/live?limit=40"), 30_000);
  const [pick, setPick] = useState<string>("");
  const [busy, setBusy] = useState<string | null>(null);
  const [note, setNote] = useState<{ text: string; ok: boolean } | null>(null);
  const games = (data?.games ?? []).filter((g) => g.derived && g.derived.micros.length);
  const g = games.find((x) => x.id === pick) ?? games[0];
  const open = async (id: string, label: string, p: number, how: string, rule?: unknown) => {
    if (!g?.derived) return;
    setBusy(label);
    try {
      await api(`/api/lobby/${code}/custom`, { body: { text: questionFor(g, label), prior: p, rationale: `${whereLine(g)}: ${how}. ${g.derived.model}`, lockSecs: 30, label: "Live", ref: { event: g.id, micro: id, league: g.league }, ...(rule ? { rule } : {}) } });
      setNote({ text: `Open on every phone at ${Math.round(p * 100)}%.`, ok: true });
    } catch (e) {
      setNote({ text: (e as Error).message, ok: false });
    } finally {
      setBusy(null);
    }
  };
  return (
    <section className="hs-card hd-card hd-rise hs-livem" aria-labelledby="hs-livem-h">
      <h2 id="hs-livem-h" className="ph-h3">
        <span className="hs-live-dot" aria-hidden="true" /> Live moments
      </h2>
      <p className="ph-hint">A real game on TV? Pick it, then open a moment priced from Gemini’s live odds{g?.score ? " and the score" : ""}.</p>
      {!data ? (
        <p className="ph-hint">Loading live games…</p>
      ) : games.length === 0 ? (
        <p className="ph-hint">No games on Gemini right now. Try the Call it! buttons.</p>
      ) : (
        <>
          <label className="sr-only" htmlFor="hs-game-pick">Game</label>
          <select id="hs-game-pick" className="hd-field hs-select" value={g?.id ?? ""} onChange={(e) => setPick(e.target.value)}>
            {games.map((x) => (
              <option key={x.id} value={x.id}>
                {x.live ? "● " : ""}
                {x.league}: {x.away.short} at {x.home.short}
                {x.score ? ` (${x.score.away}-${x.score.home}, ${x.score.display})` : ""}
              </option>
            ))}
          </select>
          {g?.derived && (
            <ul className="hs-livem-list">
              {g.derived.micros.map((m) => (
                <li key={m.id}>
                  <span className="hs-livem-label">
                    {m.label}
                    {"rule" in m && m.rule ? <span className="hs-auto" title="Settles itself from the live score">Auto-settles</span> : null}
                  </span>
                  <b className="hd-num">{Math.round(m.p * 100)}%</b>
                  <button type="button" className="hs-call hs-livem-open hd-press" disabled={!!busy} onClick={() => open(m.id, m.label, m.p, m.how, "rule" in m ? m.rule : undefined)}>
                    {busy === m.label ? "Opening…" : "Open"}
                  </button>
                </li>
              ))}
            </ul>
          )}
          {g?.derived?.ladder && (
            <div className="hs-livem-ladder">
              <span className="hs-livem-label">
                <b>Ladder:</b> {g.derived.ladder.legs[0]}, then {g.derived.ladder.legs[1].toLowerCase()}. Both {Math.round(g.derived.ladder.joint * 100)}% (not {Math.round(g.derived.ladder.independent * 100)}%: linked)
              </span>
              <button
                type="button"
                className="hs-call hs-livem-open hd-press"
                disabled={!!busy}
                onClick={async () => {
                  if (!g?.derived?.ladder) return;
                  setBusy("ladder");
                  try {
                    await api(`/api/lobby/${code}/custom`, { body: { ladder: ladderBody(g, g.derived.ladder, g.derived.model) } });
                    setNote({ text: g.derived.ladder.rules ? "Ladder open on every phone. Each step settles itself from the live score, or tap it here." : "Ladder open on every phone. Settle each step here.", ok: true });
                  } catch (e) {
                    setNote({ text: (e as Error).message, ok: false });
                  } finally {
                    setBusy(null);
                  }
                }}
              >
                {busy === "ladder" ? "Opening…" : "Open ladder"}
              </button>
            </div>
          )}
          <p className="hs-livem-note" role="status" aria-live="polite" data-ok={note?.ok ? "1" : "0"}>
            {note?.text}
          </p>
        </>
      )}
    </section>
  );
}

/** Who is up (phones and small laptops have no TV board beside the controls). */
function Standings({ s }: { s: KioskScreen }) {
  const rows = s.standings ?? s.leaderboard ?? [];
  const trades = s.trades ?? [];
  if (!rows.length && !trades.length) return null;
  const money = (c: number) => `$${(c / 100).toFixed(2)}`;
  return (
    <div className="hs-standings">
      {rows.length > 0 && (
        <>
          <h2 className="ph-label">Who’s up</h2>
          <ol className="hs-roster">
            {rows.slice(0, 6).map((p, i) => (
              <li key={p.name}>
                <span className="hs-av hd-num" aria-hidden="true">{p.rank ?? i + 1}</span>
                <span className="hs-name">{p.name}</span>
                <span className={cx("hd-num hs-cash", p.pnl > 0 && "up", p.pnl < 0 && "down")}>
                  {money(p.cents)}
                  <span className="hs-pnl">
                    {p.pnl > 0 ? "+" : p.pnl < 0 ? "−" : ""}
                    {money(Math.abs(p.pnl))}
                  </span>
                </span>
              </li>
            ))}
          </ol>
        </>
      )}
      {trades.length > 0 && (
        <p className="ph-hint hs-trades" aria-live="polite">
          Latest: {trades.slice(0, 3).map((t) => `${t.name} ${money(t.cents)} on ${t.side === "yes" ? "Yes" : "No"}`).join(" · ")}
        </p>
      )}
    </div>
  );
}
