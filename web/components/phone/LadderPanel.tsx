"use client";
// The ladder under a moment's main card: the legs in order (settled ones ticked off), the other bets the one
// market maker offers (next leg, the parlay, "next leg if this one hits") with what $1 pays, and what you
// collect in each way the play can go.
import { useRef, useState } from "react";
import { Icon, usd, usdShort } from "@/components/huddle";
import type { Mkt } from "./derive";
import { cx, d } from "./ui";

type Ladder = NonNullable<Mkt["ladder"]>;

const pct = (p: number) => `${Math.round(p * 100)}%`;
const AMOUNTS = [100, 200, 500];

export function LadderPanel({
  ladder,
  live,
  settles = false,
  balance,
  busy,
  onBet,
}: {
  ladder: Ladder;
  live: boolean;
  /** The legs settle themselves from the live score (live ladders on a real game). */
  settles?: boolean;
  balance: number;
  busy: boolean;
  onBet: (target: string, cents: number) => Promise<boolean>;
}) {
  const [open, setOpen] = useState<string | null>(null);
  // Three or four legs make a long list: the parlay and the next leg first, the rest behind "More bets".
  const [more, setMore] = useState(false);
  const next = ladder.active + 1;
  const rank = (id: string) => (id === "parlay" ? 0 : id === `leg:${next}:yes` ? 1 : id === `if:${next}` ? 2 : id === `leg:${next}:no` ? 3 : 4);
  const ordered = [...ladder.options].sort((a, b) => rank(a.id) - rank(b.id));
  const LIMIT = 4;
  const collapsible = ordered.length > LIMIT + 1;
  const shown = collapsible && !more ? ordered.slice(0, LIMIT) : ordered;
  const hidden = collapsible ? ordered.length - LIMIT : 0;
  const [placing, setPlacing] = useState<number | null>(null);
  const inFlight = useRef(false);
  // Legs on one game all start "Broncos at Steelers: ": say it once in the header instead.
  const pre = /^([^:?]{3,40}): /.exec(ladder.legs[0]?.text ?? "")?.[0] ?? "";
  const shared = pre && ladder.legs.every((g) => g.text.startsWith(pre)) ? pre : "";
  const legText = (t: string) => (shared ? t.charAt(shared.length).toUpperCase() + t.slice(shared.length + 1) : t);
  const corr = ladder.parlay !== null && ladder.independentParlay > 0 ? ladder.parlayAtOpen / ladder.independentParlay : null;

  const place = async (target: string, cents: number) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setPlacing(cents);
    const ok = await onBet(target, cents).finally(() => {
      inFlight.current = false;
    });
    setPlacing(null);
    if (ok) setOpen(null);
  };

  return (
    <section className="ph-ladder hd-rise" aria-labelledby="ladder-h" data-testid="ladder">
      <header className="ph-ladder-head">
        <h2 id="ladder-h" className="ph-h3">
          <Icon name="bolt" size={15} /> The ladder
        </h2>
        <span className="ph-hint">{shared ? shared.slice(0, -2) : "One market prices every step"}</span>
      </header>

      <ol className="ph-ladder-steps">
        {ladder.legs.map((g, i) => {
          const state = g.outcome ? g.outcome : i === ladder.active ? "now" : "next";
          return (
            <li key={g.text} className={cx("ph-step", `is-${state}`)} style={d(i * 60)}>
              <span className="ph-step-dot" aria-hidden="true">
                {g.outcome === "yes" ? <Icon name="check" size={13} strokeWidth={3} /> : g.outcome === "no" ? <Icon name="x" size={13} strokeWidth={3} /> : i + 1}
              </span>
              <span className="ph-step-text">{legText(g.text)}</span>
              <span className="ph-step-p hd-num">{g.outcome ? (g.outcome === "yes" ? "Yes" : "No") : pct(g.price)}</span>
            </li>
          );
        })}
      </ol>
      {settles && <p className="ph-hint ph-ladder-auto">Each step settles from the live score.</p>}

      {ladder.options.length > 0 && (
        <ul className="ph-ladder-opts" aria-label="More bets on this play">
          {shown.map((o, i) => {
            const isOpen = open === o.id;
            const parlay = o.id === "parlay";
            return (
              <li key={o.id} className={cx("ph-lopt", parlay && "is-parlay", isOpen && "is-open")} style={d(120 + i * 50)}>
                <button
                  type="button"
                  className="ph-lopt-row hd-press"
                  disabled={!live}
                  aria-expanded={isOpen}
                  aria-controls={`lopt-${o.id}`}
                  onClick={() => setOpen(isOpen ? null : o.id)}
                >
                  <span className="ph-lopt-label">
                    {o.label}
                    {o.id.startsWith("if:") && <span className="ph-lopt-sub">Refunded if it doesn’t happen</span>}
                    {parlay && corr !== null && corr > 1.05 && (
                      <span className="ph-lopt-sub">Linked legs: {pct(ladder.parlayAtOpen)} vs {pct(ladder.independentParlay)} if they were independent</span>
                    )}
                  </span>
                  <span className="ph-lopt-price">
                    <b className="hd-num">{pct(o.price)}</b>
                    <span className="hd-num">$1 pays {usd(Math.round(o.pays * 100))}</span>
                  </span>
                </button>
                {isOpen && live && (
                  <div id={`lopt-${o.id}`} className="ph-chips n3 ph-lopt-chips" role="group" aria-label={`Stake on ${o.label}`}>
                    {AMOUNTS.map((c) => (
                      <button
                        key={c}
                        type="button"
                        className={cx("ph-chip hd-pop hd-press", placing === c && "busy", placing !== null && placing !== c && "dim")}
                        disabled={busy || placing !== null || c > balance}
                        onClick={() => place(o.id, c)}
                        aria-label={`Pay ${usd(c)} on ${o.label}, get ${usd(o.gets?.[c] ?? Math.floor(c * o.pays))} if it hits`}
                      >
                        <span className="hd-num ph-chip-amt">{usdShort(c)}</span>
                        <span className="ph-chip-get">{placing === c ? "Placing…" : `get ${usd(o.gets?.[c] ?? Math.floor(c * o.pays))}`}</span>
                      </button>
                    ))}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {hidden > 0 && (
        <button type="button" className="ph-ladder-more" aria-expanded={more} onClick={() => setMore((x) => !x)}>
          {more ? "Fewer bets" : `More bets (${hidden})`}
        </button>
      )}

      {ladder.mine && ladder.mine.spent > 0 && ladder.mine.scenarios && (
        <div className="ph-ladder-mine">
          <p className="ph-ladder-mine-line">
            You put in <b className="hd-num">{usd(ladder.mine.spent)}</b> ·{" "}
            {ladder.legs.every((g) => g.outcome) ? "paid" : "worth"} <b className="hd-num">{usd(ladder.mine.mark)}</b>
            {ladder.legs.every((g) => g.outcome) ? "" : " now"}
          </p>
          <table className="ph-scen">
            <caption className="sr-only">What you collect in each way the play can go</caption>
            <thead>
              <tr>
                <th scope="col">If</th>
                <th scope="col">Chance</th>
                <th scope="col">You get</th>
              </tr>
            </thead>
            <tbody>
              {ladder.mine.scenarios
                .slice()
                .sort((a, b) => b.prob - a.prob)
                .map((s) => (
                  <tr key={s.label} className={s.cents > 0 ? "win" : undefined}>
                    <th scope="row">{s.label}</th>
                    <td className="hd-num">{pct(s.prob)}</td>
                    <td className="hd-num">{usd(s.cents)}</td>
                  </tr>
                ))}
            </tbody>
          </table>
        </div>
      )}

      {ladder.bets.length > 0 && (
        <p className="ph-ladder-feed ph-hint" aria-live="polite">
          {ladder.bets[0]!.name} put {usd(ladder.bets[0]!.cents)} on {ladder.bets[0]!.label}
        </p>
      )}
    </section>
  );
}
