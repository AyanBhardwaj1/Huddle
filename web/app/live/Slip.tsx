"use client";
// The parlay slip on /live: collect up to four moments from any games, see the combined price, and open them in
// your party as one multi-leg ladder (independent legs on one market maker; the host settles each in turn).
import { useState } from "react";
import { Icon } from "@/components/huddle";

export interface SlipLeg {
  key: string;
  /** Full question, e.g. "Broncos at Steelers: Steelers win the rest of the 1st quarter". */
  text: string;
  /** Short name for tight spots, e.g. "Steelers 1st Q". */
  tag: string;
  prior: number;
}

export const SLIP_MAX = 4;

const pct = (p: number) => `${Math.round(p * 100)}%`;

export function Slip({
  legs,
  onRemove,
  onClear,
  onOpen,
  canOpen,
  busy,
}: {
  legs: SlipLeg[];
  onRemove: (key: string) => void;
  onClear: () => void;
  onOpen: () => void;
  canOpen: boolean;
  busy: boolean;
}) {
  // Phones: a compact bar until you ask to see the legs (wide screens always show them, see live.css).
  const [expanded, setExpanded] = useState(false);
  if (!legs.length) return null;
  const all = legs.reduce((a, g) => a * g.prior, 1);
  const pays = all > 0 ? 1 / all : 0;
  return (
    <aside className={`lv-slip hd-rise${expanded ? " expanded" : ""}`} aria-labelledby="lv-slip-h">
      <div className="lv-slip-head">
        <h2 id="lv-slip-h" className="ph-h3">
          Your slip <span className="hd-num">{legs.length}/{SLIP_MAX}</span>
          {legs.length >= 2 && <span className="hd-num lv-slip-all">{(all * 100).toFixed(1)}%</span>}
        </h2>
        <button type="button" className="lv-slip-clear lv-slip-toggle" aria-expanded={expanded} aria-controls="lv-slip-legs" onClick={() => setExpanded((x) => !x)}>
          {expanded ? "Hide legs" : "Show legs"}
        </button>
        <button type="button" className="lv-slip-clear" onClick={onClear}>
          Clear
        </button>
      </div>
      <ol className="lv-slip-legs" id="lv-slip-legs">
        {legs.map((g) => (
          <li key={g.key}>
            <span className="lv-slip-text">{g.text}</span>
            <b className="hd-num">{pct(g.prior)}</b>
            <button type="button" className="lv-slip-x" onClick={() => onRemove(g.key)} aria-label={`Remove ${g.text} from the slip`}>
              <Icon name="x" size={14} />
            </button>
          </li>
        ))}
      </ol>
      <p className="lv-slip-sum">
        {legs.length >= 2 ? (
          <>
            All of them: <b className="hd-num">{(all * 100).toFixed(1)}%</b>, so $1 on the whole slip pays about <b className="hd-num">${pays.toFixed(2)}</b>. Different games move on their own, so the legs are priced as independent.
          </>
        ) : (
          <>Add one more moment to make it a parlay.</>
        )}
      </p>
      <button type="button" className="hd-btn hd-btn-prime lv-slip-open" disabled={!canOpen || legs.length < 2 || busy} onClick={onOpen}>
        {busy ? "Opening…" : canOpen ? "Open as a parlay in my party" : "Host a party to open it"}
      </button>
    </aside>
  );
}
