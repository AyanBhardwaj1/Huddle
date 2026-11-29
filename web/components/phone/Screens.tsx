"use client";
// Phone screens and chrome: join, buy-in, the scorebug header, the tab bar, the caption pill,
// the leaderboard, results + scorecard, the end of the game and the money sheet.
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { Qr } from "@/components/Qr";
import {
  Aurora, Avatar, Burst, GOLD_BURST, Icon, Kinetic, Mark, Roll, Wordmark, ordinal, useCoins, useFlip, useNewIds,
  useReplayClass, usd, usdShort, signedUsd, parseDollars, withAlpha, Sparkline, type IconName,
} from "@/components/huddle";
import { SIDE, SOLANA_ADDRESS, profitOf, ranked, scoreSides, type Lobby } from "./derive";
import type { Trail, TrailEntry } from "./Trail";
import { CodeTiles, Empty, InlineError, Money, SectionTitle, Sheet, cx, d } from "./ui";

/** The server's lobby limit (lib/lobby.ts MAX_PLAYERS): a full lobby says so before anyone types a name. */
const MAX_PARTY = 12;

// ------------------------------------------------------------------ backdrop

/** The drifting colour field behind the app; a moment market tints it with the game's colour. */
export function Backdrop({ tint }: { tint?: string | null }) {
  const blobs = tint
    ? [
        { c: withAlpha(tint, 0.2), x: "-20vmax", y: "-14vmax", s: "64vmax", mx: "10vmax", my: "8vmax", dur: "18s" },
        { c: "rgba(31,214,127,0.10)", x: "40vw", y: "40vh", s: "60vmax", mx: "-9vmax", my: "-7vmax", dur: "22s", d: "-5s" },
        { c: "rgba(217,179,108,0.08)", x: "20vw", y: "10vh", s: "40vmax", mx: "6vmax", my: "5vmax", dur: "26s", d: "-9s" },
      ]
    : undefined;
  return <Aurora key={tint ? "tint" : "default"} blobs={blobs} fixed className="hd-fade" />;
}

// ------------------------------------------------------------------ join

export function JoinScreen({
  l,
  busy,
  error,
  onJoin,
}: {
  l: Lobby;
  busy: boolean;
  error: string | null;
  onJoin: (name: string) => void;
}) {
  const [name, setName] = useState("");
  const [tried, setTried] = useState(false);
  const clean = name.trim();
  const ended = l.phase === "ended";
  const players = l.players;
  const submit = (e: FormEvent) => {
    e.preventDefault();
    setTried(true);
    if (clean) onJoin(clean);
  };
  return (
    <div className="ph-screen">
      <Backdrop />
      <div className="ph-col ph-full">
        <header className="ph-brandbar">
          <a href="/" aria-label="Huddle home" className="ph-brand-link">
            <Wordmark className="hd-pop ph-wordmark-lg" lit={Math.min(12, players.length + 1)} />
          </a>
        </header>
        <Kinetic as="h1" text={l.game?.title ? "You’re invited to the huddle." : "Your phone is the controller."} className="hd-q ph-hero-h" delay={120} stagger={60} />
        <p className="hd-rise ph-lead" style={d(520)}>
          Call every play with your friends: one tap per question, the odds live, the pot settled for you.
        </p>

        <section className="ph-party hd-card hd-rise" style={d(300)} aria-label="This party">
          <div className="ph-party-top">
            <div className="ph-party-titles">
              <p className="ph-party-kind">
                {l.phase === "open" || l.phase === "locked" ? (
                  <>
                    <span className="hd-live-dot" aria-hidden="true" /> Live now
                  </>
                ) : ended ? (
                  "Finished"
                ) : (
                  "In the lobby"
                )}
              </p>
              <h2 className="hd-q ph-party-title">{l.game?.title ?? "Huddle"}</h2>
              {l.game?.subtitle && <p className="ph-party-sub">{l.game.subtitle}</p>}
            </div>
            <CodeTiles code={l.code} small delay={420} />
          </div>
          <div className="ph-party-people">
            <div className="ph-stack" aria-hidden="true">
              {players.slice(0, 5).map((p, i) => (
                <span key={p.id} className="ph-stack-av hd-pop" style={d(500 + i * 70)}>
                  <Avatar name={p.name} size="2rem" />
                </span>
              ))}
            </div>
            <p>
              {players.length === 0
                ? "Be the first one in."
                : `${players.slice(0, 2).map((p) => p.name).join(", ")}${players.length > 2 ? ` and ${players.length - 2} more` : ""} ${players.length === 1 ? "is" : "are"} in.`}
            </p>
          </div>
        </section>

        <div className="ph-grow" />

        {ended ? (
          <Empty mark>This party has ended.</Empty>
        ) : l.players.length >= MAX_PARTY ? (
          <Empty mark>This party is full ({MAX_PARTY} players).</Empty>
        ) : (
          <form className="ph-join-form hd-rise" style={d(380)} onSubmit={submit} noValidate>
            <label htmlFor="name" className="ph-label">
              What should we call you?
            </label>
            <input
              id="name"
              name="nickname"
              className="hd-field ph-name"
              value={name}
              onChange={(e) => {
                setName(e.target.value);
                setTried(false);
              }}
              maxLength={14}
              placeholder="e.g. Maya…"
              autoComplete="nickname"
              autoCapitalize="words"
              spellCheck={false}
              enterKeyHint="go"
              aria-invalid={tried && !clean}
              aria-describedby="name-hint"
            />
            <button className="hd-btn hd-btn-prime hd-btn-block" disabled={busy} data-testid="join">
              {busy ? (
                <>
                  <Mark size="1.4rem" spin lit={3} className="ph-btn-mark" /> Joining…
                </>
              ) : (
                <>
                  Join the huddle <Icon name="arrowRight" size={20} />
                </>
              )}
            </button>
            <p id="name-hint" className="ph-hint ph-center">
              {tried && !clean ? <span className="ph-hot">Type a name first.</span> : null}
            </p>
            {error && <InlineError text={error} />}
          </form>
        )}
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ buy-in

/**
 * money-flow buy-in: one big "Buy in $5", then "You're in": gold coins arc from the button into the
 * room's pot while it rolls up, and a small gold burst lands on the pot. The confirmation stays
 * mounted until the player moves on (or a few seconds pass), even though the money has landed.
 */
/** Which money this game plays, as a small chip: "Demo", "Solana · USDC", "USDC on Base". */
function MoneyChip({ l }: { l: Lobby }) {
  const mode = l.money.mode as string;
  const label = mode === "solana" ? "Solana · USDC" : mode === "coinbase" ? "USDC on Base" : "Demo";
  return <span className={`ph-moneychip ${mode}`} data-testid="money-chip">{label}</span>;
}

export function BuyInScreen({
  l,
  done,
  busy,
  error,
  onBuyIn,
  onDone,
  onSkip,
  payment,
}: {
  l: Lobby;
  done: boolean;
  busy: boolean;
  error: string | null;
  onBuyIn: (cents: number) => Promise<boolean>;
  onDone: () => void;
  onSkip: () => void;
  payment: ReactNode;
}) {
  const options = l.money.depositOptions;
  const [amount, setAmount] = useState(options[0] ?? 500);
  const me = l.me!;
  const inPlayers = l.players.filter((p) => p.deposited > 0);
  const others = inPlayers.filter((p) => p.id !== me.id);
  const pot = l.players.reduce((a, p) => a + p.deposited, 0);
  const button = useRef<HTMLButtonElement>(null);
  const potEl = useRef<HTMLSpanElement>(null);
  const [coins, fire] = useCoins();

  // Move on by itself after a moment (a ref, so the 1 s poll re-render does not restart the timer).
  const doneRef = useRef(onDone);
  useEffect(() => {
    doneRef.current = onDone;
  });
  useEffect(() => {
    if (!done) return;
    const t = setTimeout(() => doneRef.current(), 4000);
    return () => clearTimeout(t);
  }, [done]);

  const go = async () => {
    const from = button.current;
    if (await onBuyIn(amount)) fire(from, potEl.current, 3);
  };

  return (
    <div className="ph-screen">
      <Backdrop />
      <div className="ph-col ph-full">
        <header className="ph-brandbar">
          <Wordmark className="ph-wordmark" lit={Math.min(12, l.players.length + 1)} />
          <span className="hd-num ph-code-plain" translate="no">{l.code}</span>
        </header>
        <div className="ph-mt24">
          <p className="hd-fade ph-kicker">{l.game?.title ?? "Huddle"} <MoneyChip l={l} /></p>
          <Kinetic as="h1" text={`Hi ${me.name}. Grab your chips.`} className="hd-q ph-title-h" stagger={50} />
        </div>

        <div className="ph-buyin-mid">
          {done ? (
            <div key="done" className="ph-done hd-card hd-zoom" role="status" data-testid="buy-in-done">
              <span className="ph-done-check hd-pop">
                <Icon name="check" size={30} strokeWidth={2.8} />
              </span>
              <Kinetic as="p" text={`You’re in, ${me.name}.`} className="hd-q ph-done-h" delay={120} stagger={70} />
              <p className="hd-rise ph-lead" style={d(420)}>
                <span className="hd-num ph-ink">{usd(me.balance)}</span> ready to play.
              </p>
            </div>
          ) : (
            <div key="cta">
              <p className="hd-zoom hd-num ph-bigmoney">{usdShort(amount)}</p>
              <p className="hd-rise ph-bigmoney-sub" style={d(160)}>to play tonight</p>
              {options.length > 1 && (
                <div className="ph-seg ph-mt16" role="group" aria-label="Buy-in amount">
                  {options.map((c) => (
                    <button key={c} aria-pressed={amount === c} onClick={() => setAmount(c)} className="hd-press">
                      <span className="hd-num">{usdShort(c)}</span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}

          <div className="ph-pot hd-card hd-rise" style={d(260)}>
            <div className="ph-stack" aria-hidden="true">
              {inPlayers.slice(0, 5).map((p, i) => (
                <span key={p.id} className="ph-stack-av hd-pop" style={d(300 + i * 70)}>
                  <Avatar name={p.name} size="2rem" />
                </span>
              ))}
            </div>
            <p className="ph-pot-text">
              {others.length === 0
                ? me.deposited > 0
                  ? "You’re the first one in."
                  : "Be the first one in."
                : `${others.slice(0, 2).map((p) => p.name).join(", ")}${others.length > 2 ? ` and ${others.length - 2} more` : ""} ${others.length === 1 ? "is" : "are"} in.`}
            </p>
            <span className="ph-pot-num">
              <span className="ph-pot-k">
                <span className="ph-gold-dot" aria-hidden="true" /> Room pot
              </span>
              <span ref={potEl} className="hd-num ph-pot-v">
                <Roll text={usd(pot)} value={pot} duration={900} />
              </span>
              {done && <Burst count={14} seed={7} colours={GOLD_BURST} x="70%" y="60%" spread={6} delay={700} />}
            </span>
          </div>
        </div>

        {payment}

        {done ? (
          <button onClick={onDone} className="hd-btn hd-btn-primary hd-btn-block">
            Let’s go <Icon name="arrowRight" size={20} />
          </button>
        ) : (
          <>
            <button ref={button} disabled={busy} onClick={go} data-testid="buy-in" className="hd-btn hd-btn-prime hd-btn-block">
              {busy ? (
                <>
                  <Mark size="1.4rem" spin lit={3} className="ph-btn-mark" /> Getting your chips…
                </>
              ) : (
                `Buy in ${usdShort(amount)}`
              )}
            </button>
            {error && <InlineError text={error} />}
            <button onClick={onSkip} className="hd-btn hd-btn-quiet ph-center-btn">
              Just watch for now
            </button>
          </>
        )}
        {coins}
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ header

/** The scorebug pill (or the game pill), your balance (tap to add money or cash out) and tonight's P&L. */
export function Header({ l, onMoney }: { l: Lobby; onMoney: () => void }) {
  const me = l.me!;
  const profit = profitOf(l);
  const s = l.game?.score;
  const teams = scoreSides(l);
  const live = l.phase === "open" || (!!s && s.status === "live");
  return (
    <header className="ph-top">
      <div className="ph-top-in">
        <div className="ph-top-brand">
          <Wordmark className="ph-wordmark-sm" />
          <span className="ph-codechip hd-num" translate="no" aria-label={`Party code ${l.code}`}>
            {l.code}
          </span>
        </div>
        <div className="ph-top-row">
          {s && teams ? (
            <div className="ph-bug" role="group" aria-label={`${teams.label}${s.clock ? `, ${s.clock}` : ""}`}>
              <span className="ph-bug-teams" aria-hidden="true">
                <span className="ph-team">{teams.left.short ?? teams.left.name.slice(0, 3)}</span>
                <Score key="l" n={teams.left.score} />
                <Score key="r" n={teams.right.score} />
                <span className="ph-team">{teams.right.short ?? teams.right.name.slice(0, 3)}</span>
              </span>
              <span className="ph-bug-clock" aria-hidden="true">
                {/* Same rule as the TV: before the clock starts (the pregame question) it is Pre-game, not live. */}
                {s.status === "live" && s.started !== false && <span className="hd-live-dot" />}
                <span className="hd-num">{s.status === "final" ? "Final" : s.status === "pre" || s.started === false ? "Pre-game" : s.clock}</span>
              </span>
            </div>
          ) : (
            <div className="ph-bug" role="group" aria-label={l.game?.title ?? "Huddle"}>
              <span className="ph-bug-title">
                <span className="ph-trunc">{l.game?.title ?? "Huddle"}</span>
              </span>
              {live && (
                <span className="ph-bug-clock">
                  <span className="hd-live-dot" aria-hidden="true" /> Live
                </span>
              )}
            </div>
          )}
        </div>
        {/* Calls only, unless this player still has money in from before a mode switch (so they can cash out). */}
        {l.mode === "calls" && me.balance <= 0 ? (
          <div className="ph-top-money">
            <div className="ph-balance ph-balance-static">
              <span className="ph-balance-col">
                <span className="ph-k">Your call points</span>
                <span className={cx("hd-num ph-balance-v", (l.myCalls?.pts ?? 0) < 0 && "down")}>
                  {(l.myCalls?.pts ?? 0) > 0 ? "+" : (l.myCalls?.pts ?? 0) < 0 ? "−" : ""}
                  {Math.abs(l.myCalls?.pts ?? 0)}
                </span>
              </span>
            </div>
            <div className="ph-tonight">
              <span className="ph-k">Calls only</span>
              <span className="hd-num ph-pnl">{l.myCalls?.streak ? `${l.myCalls.streak} in a row` : "No money"}</span>
            </div>
          </div>
        ) : (
        <div className="ph-top-money">
          <button onClick={onMoney} className="ph-balance" aria-label={`Your balance ${usd(me.balance)}. Add money or cash out`} data-testid="balance">
            <span className="ph-balance-col">
              <span className="ph-k">Your balance</span>
              <Money cents={me.balance} className="ph-balance-v" duration={700} />
            </span>
            <span className="ph-plus" aria-hidden="true">
              <Icon name="plus" size={14} strokeWidth={2.6} />
            </span>
          </button>
          <div className="ph-tonight">
            <span className="ph-k">Tonight</span>
            <span className={cx("hd-num ph-pnl", profit > 0 ? "up" : profit < 0 ? "down" : "")}>
              {Math.abs(profit) >= 1 && <Icon name={profit > 0 ? "up" : "down"} size={12} />}
              <Money cents={profit} signed flash={false} duration={700} />
            </span>
          </div>
        </div>
        )}
      </div>
    </header>
  );
}

/** One side of the score: an ink square that beats when it changes. */
function Score({ n }: { n: number }) {
  const beat = useReplayClass(n, "hd-beat");
  return (
    <span className={cx("hd-num ph-score", beat)}>
      <Roll text={String(n)} flash={false} duration={480} />
    </span>
  );
}

// ------------------------------------------------------------------ dock: caption + tabs

export type Tab = "play" | "board" | "results";
const TABS: { id: Tab; label: string; icon: IconName }[] = [
  { id: "play", label: "Play", icon: "bolt" },
  { id: "board", label: "Board", icon: "trophy" },
  { id: "results", label: "Results", icon: "list" },
];

export function Dock({ tab, onTab, caption, badge }: { tab: Tab; onTab: (t: Tab) => void; caption: { id: number; text: string; at: number } | null; badge: boolean }) {
  const i = TABS.findIndex((t) => t.id === tab);
  return (
    <div className="ph-dock">
      {caption && <CaptionPill caption={caption} />}
      <nav className="ph-tabs" aria-label="Sections">
        <span className="ph-tab-pill" style={{ transform: `translateX(${i * 100}%)` }} aria-hidden="true" />
        {TABS.map((t) => (
          <button key={t.id} className={cx("ph-tab", tab === t.id && "on")} aria-current={tab === t.id ? "page" : undefined} onClick={() => onTab(t.id)}>
            <span className="ph-tab-icon">
              <Icon name={t.icon} size={22} />
              {t.id === "play" && badge && tab !== "play" && <span className="ph-tab-badge hd-pop" aria-label="New question" />}
            </span>
            {t.label}
          </button>
        ))}
      </nav>
    </div>
  );
}

/** The announcer's latest line as an ink pill, word by word; the speaker dot pings while it is fresh. */
function CaptionPill({ caption }: { caption: { id: number; text: string; at: number } }) {
  const [fresh, setFresh] = useState(true);
  // The pill floats over the page: after a line has been read it tucks away, so it never sits on the Yes/No tiles.
  const [shown, setShown] = useState(true);
  useEffect(() => {
    setFresh(true);
    setShown(true);
    const t = setTimeout(() => setFresh(false), 6000);
    const h = setTimeout(() => setShown(false), 9000);
    return () => {
      clearTimeout(t);
      clearTimeout(h);
    };
  }, [caption.id]);
  return (
    <p className={cx("ph-caption", !shown && "is-tucked")} aria-live="polite">
      <span className={cx("ph-caption-dot", fresh && "on")} aria-hidden="true">
        <Icon name="speaker" size={15} />
      </span>
      <Kinetic text={caption.text} replay={caption.id} stagger={28} className="ph-caption-text" />
    </p>
  );
}

// ------------------------------------------------------------------ board

/** board-reorder: rows glide to their new place; the leader is ink with a gold rank and a crown. */
export function Leaderboard({ l, title = "Leaderboard" }: { l: Lobby; title?: string }) {
  // Calls only has no money to rank: the board is the callers' points (and Last one standing).
  if (l.mode === "calls") return <CallersBoard l={l} title={title} />;
  return <MoneyBoard l={l} title={title} />;
}

/** Calls only: who is still standing this round, then the callers by points (Brier skill against a coin flip). */
function CallersBoard({ l, title }: { l: Lobby; title: string }) {
  const rows = l.callers ?? [];
  const s = l.survivor;
  return (
    <section aria-labelledby="board-title" className="ph-stackgap">
      {s && (s.live || s.lastWinner) && (
        <div className="ph-survivor-board hd-rise">
          <p className="ph-survivor-h">
            <Icon name="crown" size={16} /> Last one standing
            <span className="ph-hint"> · round {s.round}</span>
          </p>
          <p className="ph-survivor-names">
            {s.live ? `${s.alive.join(" · ")}${s.aliveCount > s.alive.length ? ` +${s.aliveCount - s.alive.length}` : ""}` : `${s.lastWinner} won the last round`}
          </p>
          {s.live && <p className="ph-hint">{s.aliveCount} still in · {s.outCount} out</p>}
        </div>
      )}
      <SectionTitle id="board-title" count={rows.length}>
        {title}
      </SectionTitle>
      {rows.length ? (
        <ol className="ph-board">
          {rows.map((r, i) => (
            <li key={`${r.name}-${i}`} className={cx("ph-row", i === 0 && r.pts > 0 && "lead", r.me && !(i === 0 && r.pts > 0) && "mine", "hd-rise")} style={d(Math.min(i, 8) * 50)}>
              <span className={cx("hd-num ph-rank", i === 0 && r.pts > 0 && "gold")}>{i + 1}</span>
              <Avatar name={r.name} size="2.5rem" />
              <div className="ph-row-main">
                <div className="ph-row-name">
                  <span className="ph-trunc">{r.name}</span>
                  {r.me && <span className="ph-you">You</span>}
                </div>
                <span className="ph-hint">
                  {r.n} call{r.n === 1 ? "" : "s"}
                  {(r.streak ?? 0) >= 2 ? ` · ${r.streak} in a row` : ""}
                </span>
              </div>
              <span className="ph-row-right">
                <span className={cx("hd-num ph-row-bal", r.pts < 0 && "is-down")}>
                  {r.pts > 0 ? "+" : r.pts < 0 ? "−" : ""}
                  {Math.abs(r.pts)} pts
                </span>
              </span>
            </li>
          ))}
        </ol>
      ) : (
        <Empty>No calls scored yet. Make a call on the open question: points land when it settles.</Empty>
      )}
    </section>
  );
}

function MoneyBoard({ l, title }: { l: Lobby; title: string }) {
  const rows = ranked(l);
  const order = rows.map((p) => p.id).join(",");
  const list = useFlip<HTMLOListElement>(order);
  const fresh = useNewIds(rows.map((p) => p.id));
  const meId = l.me?.id;
  const top = Math.max(0, ...rows.map((p) => p.worth));
  return (
    <section aria-labelledby="board-title">
      <SectionTitle id="board-title" count={rows.length}>
        {title}
      </SectionTitle>
      {rows.length ? (
        <ol className="ph-board" ref={list}>
          {rows.map((p, i) => {
            const mine = p.id === meId;
            const lead = p.lead;
            const net = p.worth - p.deposited;
            return (
              <li key={p.id} data-flip={p.id} className={cx("ph-row", lead && "lead", mine && !lead && "mine", fresh.has(p.id) ? "hd-pop" : "hd-rise")} style={d(Math.min(i, 8) * 50)}>
                <span className={cx("hd-num ph-rank", lead && "gold")}>{p.rank}</span>
                <Avatar name={p.name} size="2.5rem" />
                <div className="ph-row-main">
                  <div className="ph-row-name">
                    <span className="ph-trunc">{p.name}</span>
                    {mine && <span className="ph-you">You</span>}
                    {lead && <Icon name="crown" size={16} className="ph-crown" title="Leading" />}
                  </div>
                  <span className="ph-row-bar" aria-hidden="true"><span className="hd-flood" style={{ transform: `scaleX(${top > 0 ? Math.max(0.03, p.worth / top) : 0})`, ...d(i * 60) }} /></span>
                </div>
                <span className="ph-row-right">
                  <Money cents={p.worth} className="ph-row-bal" duration={900} />
                  {p.deposited > 0 && Math.abs(net) >= 1 && l.phase !== "open" && l.phase !== "locked" && (
                    <span className={cx("hd-num ph-row-net", net > 0 ? "up" : "down")}>{signedUsd(net)}</span>
                  )}
                </span>
              </li>
            );
          })}
        </ol>
      ) : (
        <Empty mark>Nobody’s in yet.</Empty>
      )}
    </section>
  );
}

// ------------------------------------------------------------------ results + scorecard

/** "Share my night": the player's card as an image (the phone's share sheet when it takes files, else a new tab). */
function ShareNight({ code, playerId }: { code: string; playerId: string }) {
  const [busy, setBusy] = useState(false);
  const url = `/api/lobby/${code}/card?p=${encodeURIComponent(playerId)}`;
  return (
    <button
      type="button"
      className="hd-btn hd-btn-secondary hd-btn-block"
      disabled={busy}
      onClick={async () => {
        setBusy(true);
        try {
          const blob = await (await fetch(url)).blob();
          const file = new File([blob], "huddle-night.png", { type: "image/png" });
          const nav = navigator as Navigator & { canShare?: (d: { files: File[] }) => boolean };
          if (nav.share && nav.canShare?.({ files: [file] })) await nav.share({ files: [file], title: "My Huddle night" });
          else window.open(url, "_blank", "noopener");
        } catch {
          /* the share sheet was closed */
        } finally {
          setBusy(false);
        }
      }}
    >
      {busy ? "Making your card…" : "Share my night"}
    </button>
  );
}

/**
 * "Your call" record: points, streak, and calibration. Each band shows how often your calls in it came true next to
 * what you said on average; a well-calibrated caller's bars sit on the line.
 */
/**
 * Your calls across nights, on this phone only (local storage, one entry per party code, the latest record of each):
 * all-time calls, points, Brier and best streak. No account and nothing on the server.
 */
function AllNights({ code, mine }: { code: string; mine: NonNullable<Lobby["myCalls"]> }) {
  const [all, setAll] = useState<{ nights: number; n: number; pts: number; brier: number; best: number } | null>(null);
  useEffect(() => {
    try {
      const key = "huddle:nights";
      const store = JSON.parse(localStorage.getItem(key) ?? "{}") as Record<string, { n: number; pts: number; brier: number; best: number; at: number }>;
      store[code] = { n: mine.n, pts: mine.pts, brier: mine.brier, best: mine.best, at: Date.now() };
      // Keep the 60 latest nights.
      const kept = Object.fromEntries(Object.entries(store).sort((a, b) => b[1].at - a[1].at).slice(0, 60));
      localStorage.setItem(key, JSON.stringify(kept));
      const rows = Object.values(kept);
      const n = rows.reduce((a, r) => a + r.n, 0);
      setAll({
        nights: rows.length, n, pts: rows.reduce((a, r) => a + r.pts, 0),
        brier: n ? rows.reduce((a, r) => a + r.brier * r.n, 0) / n : 0,
        best: Math.max(0, ...rows.map((r) => r.best)),
      });
    } catch {
      setAll(null); // private mode or a full store: nothing to show
    }
  }, [code, mine.n, mine.pts, mine.brier, mine.best]);
  if (!all || all.nights < 2) return null;
  return (
    <p className="ph-hint ph-allnights">
      All your nights on this phone: {all.nights} nights · {all.n} calls · {all.pts > 0 ? "+" : all.pts < 0 ? "−" : ""}{Math.abs(all.pts)} pts · Brier {all.brier.toFixed(2)} · best streak {all.best}
    </p>
  );
}

function CalibrationCard({ mine, market = true }: { mine: NonNullable<Lobby["myCalls"]>; market?: boolean }) {
  const bins = mine.bins.filter((b) => b.n > 0);
  const pct = (p: number) => `${Math.round(p * 100)}%`;
  return (
    <section className="ph-calib hd-card hd-rise" aria-labelledby="calib-h">
      <header className="ph-calib-head">
        <h2 id="calib-h" className="ph-h3">Your calls</h2>
        <span className={cx("hd-num ph-calib-pts", mine.pts >= 0 ? "up" : "down")}>
          {mine.pts > 0 ? "+" : mine.pts < 0 ? "−" : ""}
          {Math.abs(mine.pts)} pts
        </span>
      </header>
      <p className="ph-hint">
        {mine.n} call{mine.n === 1 ? "" : "s"} · best streak {mine.best}{market ? ` · beat the room’s price ${mine.beat}×` : ""} · Brier {mine.brier.toFixed(2)} (0 is perfect, 0.25 a coin flip)
      </p>
      {bins.length > 0 && (
        <ul className="ph-calib-bins" aria-label="How often your calls came true">
          {bins.map((b) => (
            <li key={b.lo}>
              <span className="ph-calib-band">{Math.round(b.lo * 100)}–{Math.round(b.hi * 100)}%</span>
              <span className="ph-calib-track" aria-hidden="true">
                <span className="ph-calib-fill" style={{ width: `${(b.happened * 100).toFixed(1)}%` }} />
                <span className="ph-calib-said" style={{ left: `${(b.said * 100).toFixed(1)}%` }} />
              </span>
              <span className="ph-calib-v hd-num">
                {pct(b.happened)} <span className="ph-calib-n">of {b.n}</span>
              </span>
            </li>
          ))}
        </ul>
      )}
      {bins.length > 0 && <p className="ph-hint">Bar: how often they came true. Mark: what you said on average.</p>}
      {typeof mine.lean === "number" && <LeanTip lean={mine.lean} />}
      {mine.rivals.length > 0 && (
        <>
          <h3 className="ph-h3 ph-mt16">Head to head</h3>
          <ul className="ph-rivals" aria-label="Your points against each friend on the questions you both called">
            {mine.rivals.map((r) => {
              const lead = r.mine - r.theirs;
              return (
                <li key={r.name}>
                  <span className="ph-rivals-name">vs {r.name}</span>
                  <span className="ph-hint">{r.shared} shared</span>
                  <span className={cx("hd-num ph-rivals-v", lead > 0 ? "up" : lead < 0 ? "down" : "")}>
                    {lead > 0 ? "You lead" : lead < 0 ? "They lead" : "Level"} {String(r.mine).replace("-", "−")} to {String(r.theirs).replace("-", "−")}
                  </span>
                </li>
              );
            })}
          </ul>
        </>
      )}
    </section>
  );
}

/**
 * Calibration coaching from your own calls: the factor that would have scored them best (shrunk toward 1). Over 1,
 * your calls ran timid; under 1, bold. Shown once it is clearly away from 1.
 */
function LeanTip({ lean }: { lean: number }) {
  if (Math.abs(lean - 1) < 0.15) return <p className="ph-hint ph-lean">Your calls are about as bold as they should be. Keep it up.</p>;
  const ex = (p: number) => Math.round(100 / (1 + Math.exp(-lean * Math.log(p / (1 - p)))));
  return (
    <p className="ph-hint ph-lean">
      {lean > 1
        ? `You run timid: your calls came true more often than you said. Next time a 65% feels right, try ${ex(0.65)}%.`
        : `You run bold: your calls came true less often than you said. Next time an 80% feels right, try ${ex(0.8)}%.`}
    </p>
  );
}

export function ResultsTab({ l, trail = {} }: { l: Lobby; trail?: Trail }) {
  const list = [...l.results].reverse();
  const calls = [...l.results].map((r) => trail[r.text]).filter((t): t is TrailEntry => !!t && t.kind !== "none");
  const won = calls.filter((t) => t.kind === "won").length;
  const net = calls.reduce((a, t) => a + (t.net ?? 0), 0);
  const players = l.players;
  const who = (text: string) => players.find((p) => text.startsWith(p.name + " "));
  return (
    <div className="ph-stackgap">
      {l.myCalls && <CalibrationCard mine={l.myCalls} market={l.mode !== "calls"} />}
      {l.myCalls && <AllNights code={l.code} mine={l.myCalls} />}
      {l.me && (l.myCalls || l.results.length > 0) && <ShareNight code={l.code} playerId={l.me.id} />}
      {calls.length > 0 && (
        <section className="ph-rsum hd-card hd-rise" aria-label="Your night">
          <div className="ph-rsum-col">
            <span className="hd-num ph-rsum-big">
              <Roll text={`${won}/${calls.length}`} flash={false} duration={700} />
            </span>
            <span className="ph-k">called</span>
          </div>
          <div className="ph-rsum-dots" aria-hidden="true">
            {[...l.results].map((r, i) => {
              const t = trail[r.text];
              const k = t?.kind ?? "none";
              return <span key={`${r.text}-${i}`} className={cx("ph-rsum-dot hd-pop", k)} style={d(120 + i * 60)} />;
            })}
          </div>
          <div className="ph-rsum-col end">
            <span className={cx("hd-num ph-rsum-big", net > 0 ? "up" : net < 0 ? "down" : "")}>
              <Money cents={net} signed flash={false} duration={900} />
            </span>
            <span className="ph-k">net</span>
          </div>
        </section>
      )}
      <section aria-labelledby="res-title">
        <SectionTitle id="res-title" count={l.results.length}>
          Results
        </SectionTitle>
        {list.length ? (
          <ul className="ph-results">
            {list.map((r, i) => {
              const t = trail[r.text];
              const paid = r.winners.find((w) => w.name === l.me?.name)?.cents ?? 0;
              const pnl = t && t.kind !== "none" ? t.net : paid > 0 ? paid : null;
              const pts = t?.points.map((p, j) => ({ t: j, p })) ?? [];
              return (
                <li key={`${r.text}-${i}`} className={cx("ph-res hd-card hd-rise", t?.kind)} style={d(i * 60)}>
                  <span className={cx("ph-res-tag", r.outcome)}>
                    <span className="ph-res-tag-k">{SIDE[r.outcome]}</span>
                  </span>
                  <span className="ph-res-text">{r.text}</span>
                  {pnl !== null && (
                    <span className={cx("hd-num ph-res-pnl", pnl > 0 ? "up" : pnl < 0 ? "down" : "")}>
                      <Icon name={t?.kind === "won" || (!t && pnl > 0) ? "check" : t?.kind === "lost" ? "x" : "refresh"} size={13} strokeWidth={3} />
                      {signedUsd(pnl)}
                    </span>
                  )}
                  {pts.length > 1 && (
                    <Sparkline points={pts} className="ph-res-spark" dot={false} stroke={r.outcome === "yes" ? "var(--k-yes)" : "var(--k-no)"} fill={r.outcome === "yes" ? "rgba(31,214,127,0.12)" : "rgba(255,81,72,0.12)"} />
                  )}
                  {r.volume > 0 && <span className="ph-res-meta hd-tnum">{usd(r.volume)}</span>}
                </li>
              );
            })}
          </ul>
        ) : (
          <Empty>No results yet.</Empty>
        )}
      </section>
      {l.scorecard && l.scorecard.n > 0 && <ScorecardBlock l={l} />}
      {l.events.length > 0 && (
        <section aria-labelledby="act-title">
          <SectionTitle id="act-title">Activity</SectionTitle>
          <ul className="ph-activity">
            {[...l.events].reverse().slice(0, 8).map((e, i) => {
              const p = who(e.text);
              return (
                <li key={e.id} className="hd-rise" style={d(i * 40)}>
                  {p ? <Avatar name={p.name} size="1.5rem" /> : <span className="ph-act-dot" aria-hidden="true"><Icon name="bolt" size={12} /></span>}
                  <span>{e.text}</span>
                </li>
              );
            })}
          </ul>
        </section>
      )}
    </div>
  );
}

/** Friends vs Model vs Gemini: Brier bars (shorter wins), the best gets a gold crown. */
export function ScorecardBlock({ l }: { l: Lobby }) {
  const s = l.scorecard!;
  const rows = [
    { id: "room", label: "Friends", v: s.room, cls: "room" },
    { id: "model", label: "Model", v: s.model, cls: "model" },
    { id: "gemini", label: "Gemini", v: s.gemini, cls: "gemini" },
  ];
  const vals = rows.map((r) => r.v).filter((v): v is number => v !== null);
  const best = vals.length ? Math.min(...vals) : null;
  const max = Math.max(0.25, ...vals);
  return (
    <section aria-labelledby="sc-title" className="ph-score-card hd-card">
      <SectionTitle id="sc-title" aside={`${s.n} ${s.n === 1 ? "question" : "questions"}`}>
        Who called it best
      </SectionTitle>
      <ul className="ph-sc-rows">
        {rows.map((r, i) => (
          <li key={r.id} className="ph-sc-row">
            <span className="ph-sc-label">
              {r.label}
              {best !== null && r.v === best && <Icon name="crown" size={15} className="ph-crown hd-pop" style={d(400 + i * 160)} title="Best" />}
            </span>
            <span className="ph-sc-track">
              {r.v !== null && <span className={cx("ph-sc-bar hd-flood", r.cls)} style={{ transform: `scaleX(${Math.max(0.04, r.v / max)})`, ...d(i * 160) }} />}
            </span>
            <span className="hd-num ph-sc-v">{r.v === null ? "–" : r.v.toFixed(3)}</span>
          </li>
        ))}
      </ul>
      {s.verdict && <Kinetic as="p" text={s.verdict} className="hd-q ph-verdict" stagger={40} />}
      {s.blend != null && s.weights && s.n >= 2 && (
        <p className="ph-hint ph-sc-blend">
          Blend of all three, weighted by how each has called it: <b className="hd-num">{s.blend.toFixed(3)}</b>
          {s.murphy ? (
            <>
              . The room’s calibration error is <b className="hd-num">{s.murphy.reliability.toFixed(3)}</b>
            </>
          ) : null}
          .
        </p>
      )}
    </section>
  );
}

// ------------------------------------------------------------------ end of game

export function EndOfGame({ l, cashOut, cashed }: { l: Lobby; cashOut: ReactNode; cashed: { cents: number; explorer?: string } | null }) {
  // Calls only (and nothing left in from before a mode switch): the night is points, not money.
  if (l.mode === "calls" && !cashed && (l.me?.balance ?? 0) <= 0 && (l.me?.withdrawn ?? 0) <= 0) return <CallsEnd l={l} />;
  return <MoneyEnd l={l} cashOut={cashOut} cashed={cashed} />;
}

/** The end of a Calls only night: your call points, where you finished among the callers, Last one standing. */
function CallsEnd({ l }: { l: Lobby }) {
  const mine = l.myCalls;
  const pts = mine?.pts ?? 0;
  const board = l.callers ?? [];
  const at = board.findIndex((r) => r.me);
  const rank = at >= 0 ? board.findIndex((r) => r.pts === board[at]!.pts) + 1 : 0;
  const tied = at >= 0 && board.filter((r) => r.pts === board[at]!.pts).length > 1;
  const crowned = !!l.survivor && (l.survivor.myWins ?? 0) > 0;
  const verdict = !mine ? "You watched this one." : rank === 1 && !tied && pts > 0 ? "You called it best." : pts > 0 ? "Sharp night." : pts < 0 ? "Cooked tonight." : "Dead even.";
  return (
    <div className="ph-stackgap">
      <section className="ph-ft hd-card" aria-labelledby="ft-title">
        <p id="ft-title" className="ph-kicker ph-center">Full time</p>
        <div className="ph-ft-rule" />
        <div className={cx("hd-num hd-zoom ph-night", pts > 0 ? "up hd-shine" : pts < 0 ? "down" : "")} style={d(300)} data-testid="my-night">
          {pts > 0 ? "+" : pts < 0 ? "−" : ""}
          {Math.abs(pts)} pts
        </div>
        <Kinetic as="p" text={verdict} className="hd-q ph-ft-verdict" delay={500} stagger={60} />
        {rank > 0 && (
          <p className="hd-rise ph-hint ph-center" style={d(800)}>
            You finished {tied ? "tied " : ""}{ordinal(rank)} of {board.length} callers
            {mine ? ` · ${mine.n} call${mine.n === 1 ? "" : "s"} · best streak ${mine.best}` : ""}
          </p>
        )}
        {crowned && (
          <p className="hd-rise ph-hint ph-survivor is-won ph-center" style={d(900)}>
            Last one standing {l.survivor!.myWins === 1 ? "once" : `${l.survivor!.myWins} times`} tonight.
          </p>
        )}
        {rank === 1 && !tied && pts > 0 ? <Burst count={40} seed={11} y="45%" spread={16} delay={600} /> : pts > 0 ? <Burst count={14} seed={5} y="45%" spread={10} delay={600} /> : null}
      </section>
      <section className="hd-card ph-cash" aria-labelledby="cash-title">
        <h2 id="cash-title" className="ph-h2">No money tonight</h2>
        <p className="ph-lead">Calls only: nothing to cash out. Thanks for playing.</p>
      </section>
    </div>
  );
}

function MoneyEnd({ l, cashOut, cashed }: { l: Lobby; cashOut: ReactNode; cashed: { cents: number; explorer?: string } | null }) {
  const me = l.me!;
  const profit = profitOf(l);
  // Only players who bought in are ranked: a watcher with $0 is not "2nd of 12".
  const rows = ranked(l, true);
  const mine = rows.find((p) => p.id === me.id);
  const rank = mine?.rank ?? 0;
  const tied = !!mine && rows.some((p) => p.id !== me.id && p.rank === mine.rank);
  const teams = scoreSides(l);
  const verdict = mine?.lead && profit > 0 ? "You won the room." : rank === 1 && tied && profit > 0 ? "Tied for the top." : profit > 0 ? "Up on the night." : profit < 0 ? "Cooked tonight." : "Broke even.";
  const pot = useRef<HTMLSpanElement>(null);
  const amount = useRef<HTMLDivElement>(null);
  const [coins, fire] = useCoins();
  useEffect(() => {
    if (!cashed) return;
    const t = setTimeout(() => fire(pot.current, amount.current, 5), 200);
    return () => clearTimeout(t);
  }, [cashed, fire]);

  return (
    <div className="ph-stackgap">
      <section className="ph-ft hd-card" aria-labelledby="ft-title">
        <p id="ft-title" className="ph-kicker ph-center">Full time</p>
        {teams && (
          <p className="ph-ft-score" aria-label={teams.label}>
            <span className="ph-team big" aria-hidden="true">{teams.left.short ?? teams.left.name}</span>
            <span className="hd-num ph-score big hd-pop" aria-hidden="true">{teams.left.score}</span>
            <span className="hd-num ph-score big hd-pop" style={d(90)} aria-hidden="true">{teams.right.score}</span>
            <span className="ph-team big" aria-hidden="true">{teams.right.short ?? teams.right.name}</span>
          </p>
        )}
        <div className="ph-ft-rule" />
        <div className={cx("hd-num hd-zoom ph-night", profit > 0 ? "up hd-shine" : profit < 0 ? "down" : "")} style={d(300)} data-testid="my-night">
          {Math.abs(profit) >= 1 && <Icon name={profit > 0 ? "up" : "down"} size="0.3em" />}
          <Money cents={profit} signed flash={false} duration={1200} />
        </div>
        <Kinetic as="p" text={verdict} className="hd-q ph-ft-verdict" delay={500} stagger={60} />
        {rank > 0 && (
          <p className="hd-rise ph-hint ph-center" style={d(800)}>
            You finished {tied ? "tied " : ""}{ordinal(rank)} of {rows.length}
          </p>
        )}
        {mine?.lead && profit > 0 ? <Burst count={40} seed={11} y="45%" spread={16} delay={600} /> : profit > 0 ? <Burst count={14} seed={5} y="45%" spread={10} delay={600} /> : null}
      </section>

      <section className="hd-card ph-cash" aria-labelledby="cash-title">
        <h2 id="cash-title" className="ph-h2">{cashed ? "Paid out" : me.balance > 0 ? "Cash out" : "All settled"}</h2>
        {cashed ? (
          <div className="ph-paid hd-rise">
            <span ref={pot} className="ph-paid-k">
              <span className="ph-gold-dot" aria-hidden="true" /> Your winnings are in
            </span>
            <div ref={amount} className="hd-stamp" style={d(150)}>
              <span className="hd-num ph-paid-v" data-testid="my-payout" data-amount={cashed.cents}>
                <Roll text={usd(cashed.cents)} flash={false} duration={1200} />
              </span>
            </div>
            {cashed.explorer && (
              <a href={cashed.explorer} target="_blank" rel="noreferrer" className="hd-btn hd-btn-quiet ph-center-btn">
                View receipt <Icon name="external" size={15} />
              </a>
            )}
          </div>
        ) : me.balance > 0 ? (
          <>
            <p className="ph-lead">
              You have <span className="hd-num ph-ink">{usd(me.balance)}</span> to take home.
            </p>
            <span ref={pot} />
            <p className="ph-tapconfirm hd-pop" data-testid="tap-collect" style={{ display: "flex", alignItems: "center", gap: 10, fontWeight: 700, padding: 12, margin: "4px 0 12px" }}>
              <Icon name="nfc" size={22} /> Tap your phone on the box to collect
            </p>
            {cashOut}
          </>
        ) : (
          <p className="ph-lead">
            {me.withdrawn > 0 ? (
              <>
                You took home <span className="hd-num ph-ink">{usd(me.withdrawn)}</span>. Thanks for playing.
              </>
            ) : (
              "Nothing left to cash out. Thanks for playing."
            )}
          </p>
        )}
        {l.chain?.settlement === "vault" && (
          <p className="ph-hint ph-center" data-testid="chain-settled">
            {l.chain.settleTx ? (
              <>
                <a href={l.chain.settleTx.explorer} target="_blank" rel="noreferrer">
                  Settled on Solana <Icon name="external" size={13} />
                </a>
                {l.chain.payout?.explorer && l.chain.payout.cents > 0 && (
                  <>
                    {" · "}
                    <a href={l.chain.payout.explorer} target="_blank" rel="noreferrer">
                      Your payout <Icon name="external" size={13} />
                    </a>
                  </>
                )}
              </>
            ) : (
              "Settling on Solana…"
            )}
          </p>
        )}
      </section>

      {rows.length > 0 && <Podium l={l} />}
      <Leaderboard l={l} title="Final leaderboard" />
      {l.scorecard && l.scorecard.n > 0 && <ScorecardBlock l={l} />}
      {coins}
    </div>
  );
}

/** The podium as the box draws it: brand gradient 1st, ink 2nd, card 3rd. */
function Podium({ l }: { l: Lobby }) {
  const rows = ranked(l, true).slice(0, 3);
  const order = [1, 0, 2].filter((i) => rows[i]);
  return (
    <section aria-label="Podium" className="ph-podium">
      {order.map((i, k) => {
        const p = rows[i];
        return (
          <div key={p.id} className={cx("ph-pod", `p${i + 1}`, "hd-rise")} style={d(200 + k * 120)}>
            <Avatar name={p.name} size="2.75rem" />
            <span className="ph-pod-name ph-trunc">{p.name}</span>
            <span className="hd-num ph-pod-v">{usd(p.worth)}</span>
            <span className="ph-pod-block">
              <span className="hd-num">{p.rank}</span>
            </span>
          </div>
        );
      })}
    </section>
  );
}

// ------------------------------------------------------------------ money

export function PayLink({ url, cents, onCheck, onClose, checking, onBox, onBoxBusy }: { url: string; cents: number; onCheck: () => void; onClose: () => void; checking: boolean; onBox?: () => void; onBoxBusy?: boolean }) {
  return (
    <div className="ph-paylink hd-card hd-rise" role="group" aria-label={`Pay ${usd(cents)}`}>
      <span className="ph-paylink-qr">
        <Qr text={url} size={148} />
      </span>
      <div className="ph-paylink-body">
        <b className="ph-h3">Add {usd(cents)}</b>
        <p className="ph-hint">Scan with your wallet app.</p>
        <a className="hd-btn hd-btn-primary ph-btn-sm" href={url}>
          <Icon name="wallet" size={18} /> Open in wallet
        </a>
        {onBox && (
          <button className="hd-btn hd-btn-secondary ph-btn-sm" onClick={onBox} disabled={onBoxBusy} data-testid="pay-on-box">
            {onBoxBusy ? "Sending to the box…" : "Pay on the box"}
          </button>
        )}
        <button className="hd-btn hd-btn-secondary ph-btn-sm" onClick={onCheck} disabled={checking}>
          {checking ? "Checking…" : "Check for my payment"}
        </button>
        <button className="hd-btn hd-btn-quiet ph-btn-sm" onClick={onClose}>
          Done
        </button>
      </div>
    </div>
  );
}

/** Cash-out control: an optional Solana address field (solana payouts) and one button. */
export function CashOut({
  l,
  busy,
  prime,
  onCashOut,
}: {
  l: Lobby;
  busy: boolean;
  prime: boolean;
  onCashOut: (address: string) => void;
}) {
  const [address, setAddress] = useState("");
  const kind = (l.money.payouts as string) === "solana" ? "solana" : l.money.payouts === "onchain" ? "evm" : null;
  const ok = kind === "solana" ? address === "" || SOLANA_ADDRESS.test(address) : kind === "evm" ? /^0x[0-9a-fA-F]{40}$/.test(address) : true;
  const me = l.me!;
  return (
    <div className="ph-cashout">
      {kind && (
        <label className="ph-field-label" htmlFor="payout">
          {kind === "solana" ? "Your Solana address (optional)" : "Payout address"}
          <input
            id="payout"
            name="payout-address"
            className="hd-field"
            value={address}
            onChange={(e) => setAddress(e.target.value.trim())}
            placeholder={
              kind === "solana"
                ? me.solanaAddress
                  ? `Leave empty to pay ${me.solanaAddress.slice(0, 4)}…${me.solanaAddress.slice(-4)}`
                  : "Paste it, or leave empty to pay the wallet you paid from…"
                : "0x…"
            }
            autoComplete="off"
            spellCheck={false}
            aria-invalid={address.length > 0 && !ok}
          />
          {address.length > 0 && !ok && <span className="ph-hot">That address doesn’t look right. Paste it again.</span>}
        </label>
      )}
      <button
        className={cx("hd-btn hd-btn-block", prime ? "hd-btn-prime" : "hd-btn-secondary")}
        disabled={busy || me.balance <= 0 || !ok}
        onClick={() => onCashOut(address)}
        data-testid="cash-out"
      >
        {busy ? "Cashing out…" : (
          <>
            Cash out <Money cents={me.balance} flash={false} duration={500} />
          </>
        )}
      </button>
    </div>
  );
}

/** "Other amount": a $-prefixed decimal field (numeric keypad) checked against the server's limits. */
function OtherAmount({ min, max, busy, onDeposit }: { min: number; max: number; busy: boolean; onDeposit: (cents: number, el: HTMLElement) => void }) {
  const [text, setText] = useState("");
  const [touched, setTouched] = useState(false);
  const cents = parseDollars(text);
  const problem =
    text.trim() === ""
      ? null
      : cents == null
        ? "Enter dollars and cents, like 12.50"
        : cents < min
          ? `At least ${usd(min)}`
          : cents > max
            ? `At most ${usd(max)}`
            : null;
  const ok = cents != null && !problem;
  const showErr = touched && !!problem;
  return (
    <form
      className="ph-other ph-mt8"
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        setTouched(true);
        if (!ok || busy) return;
        const btn = e.currentTarget.querySelector("button") as HTMLElement;
        onDeposit(cents!, btn);
        setText("");
        setTouched(false);
      }}
    >
      <label htmlFor="ph-other-amt" className="ph-other-label">
        Other amount <span className="ph-other-range">{usdShort(min)} to {usdShort(max)}</span>
      </label>
      <div className={cx("ph-other-row", showErr && "bad")}>
        <span className="ph-other-field">
          <span className="ph-other-dollar" aria-hidden="true">$</span>
          <input
            id="ph-other-amt"
            data-testid="deposit-other"
            className="hd-num"
            inputMode="decimal"
            enterKeyHint="go"
            autoComplete="off"
            placeholder="0.00"
            value={text}
            aria-invalid={showErr || undefined}
            aria-describedby={showErr ? "ph-other-err" : undefined}
            onChange={(e) => setText(e.target.value.replace(/[^\d.,$]/g, "").slice(0, 9))}
            onBlur={() => setTouched(true)}
          />
        </span>
        <button type="submit" className="ph-other-go hd-press" disabled={busy || !ok} data-testid="deposit-other-go">
          Add{ok ? ` ${usd(cents!)}` : ""}
        </button>
      </div>
      {showErr && (
        <p id="ph-other-err" className="ph-other-err hd-rise" role="alert">
          {problem}
        </p>
      )}
    </form>
  );
}

/** The Solana mark: three slanted bars in the Solana gradient. */
function SolMark({ size = 22 }: { size?: number }) {
  return (
    <svg className="ph-sol-mark" width={size} height={size} viewBox="0 0 24 24" aria-hidden="true">
      <defs>
        <linearGradient id={`ph-sol-g${size}`} x1="0" y1="1" x2="1" y2="0">
          <stop offset="0" stopColor="#9945FF" />
          <stop offset="1" stopColor="#14F195" />
        </linearGradient>
      </defs>
      <path fill={`url(#ph-sol-g${size})`} d="M5.5 16.5h14l-3 3h-14zM5.5 10.5h14l-3 3h-14zM8.5 4.5h14l-3 3h-14z" />
    </svg>
  );
}

function SolPaying() {
  return (
    <div className="ph-sol ph-sol-busy hd-rise" role="status">
      <SolMark />
      <span>Paying on Solana…</span>
    </div>
  );
}

function SolDone({ done }: { done: { cents: number; explorer: string; pending: boolean } }) {
  return (
    <div className="ph-sol ph-sol-ok hd-rise" role="status" data-testid="instant-done">
      <span className="ph-sol-check" aria-hidden="true">
        <svg width="20" height="20" viewBox="0 0 24 24">
          <path d="M5 12.5l4.5 4.5L19 7.5" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </span>
      <span className="ph-sol-text">
        <b className="hd-num">{usd(done.cents)}</b> {done.pending ? "confirming" : "paid"}
      </span>
      <a className="ph-sol-link" href={done.explorer} target="_blank" rel="noreferrer" data-testid="view-on-solana">
        <SolMark size={14} /> View on Solana
      </a>
    </div>
  );
}

/** Tonight's spending limit: a cap on stakes. Lowering applies at once; raising waits ten minutes. */
function LimitControl({ limit, busy, onLimit }: { limit: { cap: number | null; staked: number; pending: { cap: number | null; at: number } | null }; busy: boolean; onLimit: (cents: number | null) => Promise<boolean> }) {
  const [editing, setEditing] = useState(false);
  const left = limit.cap === null ? null : Math.max(0, limit.cap - limit.staked);
  const mins = limit.pending ? Math.max(1, Math.ceil((limit.pending.at - Date.now()) / 60_000)) : 0;
  return (
    <section className="ph-limit ph-mt16" aria-labelledby="limit-h">
      <h3 id="limit-h" className="ph-h3">Tonight’s limit</h3>
      <p className="ph-hint">
        {limit.cap === null ? "No limit set. " : `${usd(limit.staked)} of ${usd(limit.cap)} used, ${usd(left!)} left. `}
        {limit.pending ? `${limit.pending.cap === null ? "Removing it" : `Raising it to ${usd(limit.pending.cap)}`} in ${mins} min.` : "Lowering applies now; raising waits ten minutes."}
      </p>
      {editing || limit.cap === null ? (
        <div className="ph-limit-row" role="group" aria-label="Pick a limit">
          {[500, 1000, 2000, 5000].map((c) => (
            <button key={c} type="button" className="ph-chip hd-press" disabled={busy} onClick={async () => { if (await onLimit(c)) setEditing(false); }}>
              {usd(c)}
            </button>
          ))}
          {limit.cap !== null && (
            <button type="button" className="ph-chip hd-press" disabled={busy} onClick={async () => { if (await onLimit(null)) setEditing(false); }}>
              No limit
            </button>
          )}
        </div>
      ) : (
        <button type="button" className="ph-link-btn" onClick={() => setEditing(true)}>Change limit</button>
      )}
    </section>
  );
}

export function MoneySheet({
  l,
  open,
  onClose,
  busy,
  onDeposit,
  payment,
  cashOut,
  checkButton,
  onInstant,
  instantDone,
  onLimit,
}: {
  l: Lobby;
  open: boolean;
  onClose: () => void;
  busy: boolean;
  onDeposit: (cents: number, el: HTMLElement) => void;
  payment: ReactNode;
  cashOut: ReactNode;
  checkButton: ReactNode;
  /** Solana lobbies: "Pay instantly" from the embedded devnet wallet (the primary action). */
  onInstant?: (cents: number, el: HTMLElement) => void;
  instantDone?: { cents: number; explorer: string; pending: boolean; at: number } | null;
  /** Set (or clear with null) tonight's spending limit. */
  onLimit?: (cents: number | null) => Promise<boolean>;
}) {
  const me = l.me!;
  const [withWallet, setWithWallet] = useState(false);
  const instant = !!onInstant && !withWallet;
  const add = instant ? onInstant! : onDeposit;
  return (
    <Sheet open={open} onClose={onClose} title="Your money">
      <div className="ph-sheet-body">
        <p className="ph-lead">
          Balance <span className="hd-num ph-ink">{usd(me.balance)}</span>
          {me.deposited > 0 && <> · in for <span className="hd-tnum">{usd(me.deposited)}</span></>}
        </p>
        {l.phase !== "ended" && (
          <>
            <h3 className="ph-h3 ph-mt16">{instant ? "Pay instantly" : onInstant ? "Pay with my wallet" : "Add money"}</h3>
            <div className={cx("ph-chips n3 ph-mt8", instant && "ph-sol-chips")}>
              {l.money.depositOptions.map((c) => (
                <button key={c} className="ph-chip hd-press" disabled={busy} onClick={(e) => add(c, e.currentTarget)} data-testid={instant ? "pay-instant" : undefined}>
                  <span className="hd-num ph-chip-amt">{usdShort(c)}</span>
                  <span className="ph-chip-get">{instant ? "pay" : "add"}</span>
                </button>
              ))}
            </div>
            <OtherAmount min={l.money.depositMin} max={l.money.depositMax} busy={busy} onDeposit={add} />
            {instant && busy && <SolPaying />}
            {instant && !busy && instantDone && <SolDone key={instantDone.at} done={instantDone} />}
            {!instant && payment}
            {!instant && checkButton}
            {onInstant && (
              <button className="hd-btn hd-btn-quiet ph-btn-sm ph-mt8" onClick={() => setWithWallet((w) => !w)} data-testid="pay-mode">
                {withWallet ? "Pay instantly instead" : (
                  <>
                    <Icon name="wallet" size={16} /> Pay with my wallet
                  </>
                )}
              </button>
            )}
          </>
        )}
        {me.balance > 0 && l.money.settlement === "vault" && l.phase !== "ended" && (
          <p className="ph-hint ph-mt16">Pays out to your wallet when the game ends.</p>
        )}
        {me.balance > 0 && !(l.money.settlement === "vault" && l.phase !== "ended") && (
          <>
            <h3 className="ph-h3 ph-mt16">Cash out</h3>
            {cashOut}
          </>
        )}
        {onLimit && l.phase !== "ended" && <LimitControl limit={me.limit} busy={busy} onLimit={onLimit} />}
      </div>
    </Sheet>
  );
}
