"use client";
// "Your call": a free probability call on the open question, scored with the Brier rule when it settles
// (lib/calls.ts). Open: a slider and a button. Locked: your call next to the crowd's and the room's price.
// Settled: your points. Works for players who have not bought in, so the whole room can play.
import { useEffect, useState } from "react";
import { cx } from "./ui";
import type { Lobby, Mkt } from "./derive";

const pct = (p: number) => `${Math.round(p * 100)}%`;
const signed = (n: number) => `${n > 0 ? "+" : n < 0 ? "−" : ""}${Math.abs(n)}`;

export function CallPanel({ l, m, busy, onCall }: { l: Lobby; m: Mkt; busy: boolean; onCall: (p: number) => Promise<boolean> }) {
  const calls = m.calls;
  const open = l.phase === "open";
  const mine = calls?.mine ?? null;
  // Start at the room's price, or at 50% in Calls only (where that "price" is only the opening prior).
  const start = m.mode === "calls" ? 50 : m.yesCents;
  const [v, setV] = useState<number>(mine !== null ? Math.round(mine * 100) : start);
  const [saving, setSaving] = useState(false);
  // A new question (or ladder leg) starts the slider at the room's price.
  useEffect(() => {
    if (mine === null) setV(start);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [m.text]);
  if (!calls) return null;
  const round = calls.round;
  const me = l.myCalls;

  if (open) {
    const aiIn = !!calls.ai;
    const changed = mine === null || Math.round(mine * 100) !== v;
    return (
      <section className="ph-call hd-rise" aria-labelledby="call-h">
        <header className="ph-call-head">
          <h2 id="call-h" className="ph-h3">Your call</h2>
          <span className="ph-hint">Free · {calls.count ? `${calls.count} in` : "be the first"}{aiIn ? " · Claude has called it" : ""}</span>
        </header>
        <div className="ph-call-row">
          <input
            type="range"
            min={1}
            max={99}
            step={1}
            value={v}
            onChange={(e) => setV(Number(e.target.value))}
            className="ph-call-range"
            aria-label="Your chance of YES"
            aria-valuetext={`${v}% chance of YES`}
          />
          <b className="ph-call-v hd-num" aria-hidden="true">{v}%</b>
        </div>
        <button
          type="button"
          className={cx("ph-call-go hd-press", !changed && "is-set")}
          disabled={busy || saving || !changed}
          onClick={async () => {
            setSaving(true);
            await onCall(v / 100).finally(() => setSaving(false));
          }}
        >
          {saving ? "Saving…" : mine !== null && !changed ? `Locked in at ${pct(mine)}` : mine !== null ? `Change to ${v}%` : `Call it at ${v}%`}
        </button>
        <p className="ph-hint ph-call-rule">Say what you really think: honest calls score best. 50% scores 0, a sure thing you get right +100.</p>
        <SurvivorLine l={l} v={v} />
      </section>
    );
  }

  if (l.phase === "locked" && (mine !== null || calls.count > 0)) {
    return (
      <section className="ph-call is-quiet" aria-label="Calls">
        <p className="ph-call-line">
          {mine !== null && (
            <span>
              You <b className="hd-num">{pct(mine)}</b>
            </span>
          )}
          {calls.crowd !== null && (
            <span>
              Crowd <b className="hd-num">{pct(calls.crowd)}</b>
            </span>
          )}
          {calls.sharp && (
            <span title={`The crowd pushed ×${calls.sharp.d.toFixed(2)}: the factor the room learned from tonight's settled questions`}>
              Sharpened <b className="hd-num">{pct(calls.sharp.p)}</b>
            </span>
          )}
          {calls.ai?.p != null && (
            <span>
              Claude <b className="hd-num">{pct(calls.ai.p)}</b>
            </span>
          )}
          {m.mode !== "calls" && (
            <span>
              Room <b className="hd-num">{m.yesCents}%</b>
            </span>
          )}
        </p>
        {calls.ai?.why && <p className="ph-hint">Claude: “{calls.ai.why}”</p>}
      </section>
    );
  }

  if (round && (round.mine || me)) {
    return (
      <section className="ph-call is-quiet" aria-label="Your call result">
        {round.mine ? (
          <p className="ph-call-line">
            <span>
              Your {pct(round.mine.p)} call <b className={cx("hd-num", round.mine.pts >= 0 ? "is-up" : "is-down")}>{signed(round.mine.pts)} pts</b>
            </span>
            {round.crowd !== null && (
              <span>
                Crowd said <b className="hd-num">{pct(round.crowd)}</b>
              </span>
            )}
            {round.ai && (
              <span>
                Claude said <b className="hd-num">{pct(round.ai.p)}</b> ({signed(round.ai.pts)})
              </span>
            )}
          </p>
        ) : null}
        {me && (
          <p className="ph-hint">
            Tonight: {signed(me.pts)} pts over {me.n} call{me.n === 1 ? "" : "s"}
            {me.streak >= 2 ? ` · ${me.streak} right in a row` : ""}
            {me.beat ? ` · beat the room's price ${me.beat}×` : ""}
          </p>
        )}
        <SurvivorResult l={l} won={round.won ?? null} meWon={!!round.meWon} meKnocked={!!round.meKnocked} />
      </section>
    );
  }
  return null;
}

/**
 * Last one standing on the phone: whether you are still in this round, and which side your slider picks (over 50%
 * is YES, under is NO, exactly 50% picks nothing and puts you out if it settles).
 */
function SurvivorLine({ l, v }: { l: Lobby; v: number }) {
  const s = l.survivor;
  if (!s?.live || !s.me) return null;
  if (!s.me.in) return <p className="ph-hint ph-survivor is-out">Out of round {s.round} on its question {s.me.on}. Back in when the next round starts.</p>;
  const pick = v > 50 ? "Yes" : v < 50 ? "No" : null;
  return (
    <p className={cx("ph-hint ph-survivor", !pick && "is-risk")}>
      Still standing, {s.aliveCount} left. {pick ? `This call picks ${pick}.` : "50% picks nothing: you’d be out."}
    </p>
  );
}

/** After a result: whether that question crowned you, knocked you out, or left you standing. */
function SurvivorResult({ l, won, meWon, meKnocked }: { l: Lobby; won: string | null; meWon: boolean; meKnocked: boolean }) {
  const s = l.survivor;
  if (!s || !l.me) return null;
  if (meWon) return <p className="ph-hint ph-survivor is-won">You’re the last one standing. Round {s.round} is yours.</p>;
  if (won) return <p className="ph-hint ph-survivor is-out">{won} is the last one standing. A new round starts on the next question.</p>;
  if (meKnocked) return <p className="ph-hint ph-survivor is-out">That one knocked you out of Last one standing. Back in next round.</p>;
  if (s.live && s.me?.in) return <p className="ph-hint ph-survivor">Still standing, {s.aliveCount} left.</p>;
  return null;
}

