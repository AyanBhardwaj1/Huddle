"use client";
// The math, hands on: three small labs that run the real engine (lib/micro) in the browser.
//   1. Linked legs: a 3rd down ladder on one combinatorial market maker. Trade legs, the parlay, a conditional,
//      settle the first leg, and watch the house's P&L stay inside its proven bound.
//   2. A scoring rate that learns: Gamma-Poisson pricing of "a goal in the next N minutes" from tonight's game.
//   3. How much to bet: Kelly sizing against a market maker that moves the price on you.
// Derivations: docs/micromarkets.md.
import { useMemo, useState } from "react";
import { Wordmark } from "@/components/huddle";
import { cx } from "@/components/phone/ui";
import * as combo from "@/lib/micro/combo";
import { and, lit, not, type Mask } from "@/lib/micro/space";
import { meanRate, observe, pAnyIn, poissonAnyIn, rateInterval, ratePrior } from "@/lib/micro/hazard";
import { kellyFixed, kellyLmsr } from "@/lib/micro/kelly";

const pct = (p: number, dp = 0) => `${(p * 100).toFixed(dp)}%`;
const usd = (d: number) => `${d < 0 ? "−" : ""}$${Math.abs(d).toFixed(2)}`;

export default function MathPage() {
  return (
    <div className="ph-screen mx">
      <header className="mx-top">
        <a href="/" className="mx-brand" aria-label="Huddle home">
          <Wordmark lit={3} />
        </a>
        <span className="mx-role">The math</span>
        <nav className="mx-nav" aria-label="Elsewhere">
          <a href="/live">Live odds</a>
          <a href="/host">Host</a>
        </nav>
      </header>
      <main className="mx-main" id="main">
        <section className="mx-hero" aria-labelledby="mx-h">
          <h1 id="mx-h" className="mx-h">The math behind a ten-second market.</h1>
          <p className="mx-lead">
            Each lab below runs the same engine the party uses, right in your browser. Move the sliders, place bets against the market maker, and see why linked moments have to be priced together.
          </p>
        </section>
        <LadderLab />
        <RateLab />
        <KellyLab />
        <footer className="mx-foot ph-hint">
          Every formula is derived in <code>docs/micromarkets.md</code> and checked by the test suite, including thousands of random trades against the house’s loss bound.
        </footer>
      </main>
    </div>
  );
}

// ---------------------------------------------------------------- 1. linked legs

type Bet = { id: string; label: string; cost: number; payoff: number[] };

function LadderLab() {
  const [p1, setP1] = useState(0.44);
  const [tdIf, setTdIf] = useState(0.38);
  const [tdIfMiss, setTdIfMiss] = useState(0.04);
  const [b, setB] = useState(10);
  // The joint prior (bit 0 = convert, bit 1 = TD), kept off zero so every state stays tradeable.
  const prior = useMemo(() => {
    const raw = [(1 - p1) * (1 - tdIfMiss), p1 * (1 - tdIf), (1 - p1) * tdIfMiss, p1 * tdIf].map((x) => Math.max(0.002, x));
    const s = raw.reduce((a, x) => a + x, 0);
    return raw.map((x) => x / s);
  }, [p1, tdIf, tdIfMiss]);
  const key = `${p1}-${tdIf}-${tdIfMiss}-${b}`;
  return <LadderMarket key={key} prior={prior} b={b} controls={{ p1, setP1, tdIf, setTdIf, tdIfMiss, setTdIfMiss, b, setB }} />;
}

function LadderMarket({
  prior,
  b,
  controls,
}: {
  prior: number[];
  b: number;
  controls: { p1: number; setP1: (v: number) => void; tdIf: number; setTdIf: (v: number) => void; tdIfMiss: number; setTdIfMiss: (v: number) => void; b: number; setB: (v: number) => void };
}) {
  const [m, setM] = useState(() => combo.createCombo(prior, b));
  const [bets, setBets] = useState<Bet[]>([]);
  const [err, setErr] = useState<string | null>(null);
  const C = lit(2, 0);
  const T = lit(2, 1);
  const options: { id: string; label: string; ev: Mask; given?: Mask }[] = [
    { id: "c", label: "Convert", ev: C },
    { id: "nc", label: "No convert", ev: not(C) },
    { id: "t", label: "TD this drive", ev: T },
    { id: "nt", label: "No TD", ev: not(T) },
    { id: "parlay", label: "Parlay: convert + TD", ev: and(C, T) },
    { id: "if", label: "TD if they convert", ev: T, given: C },
  ];
  const place = (o: (typeof options)[number], dollars: number) => {
    try {
      const f = o.given ? combo.spendGiven(m, o.ev, o.given, dollars) : combo.spend(m, o.ev, dollars);
      setM(f.market);
      setBets((x) => [{ id: `${x.length}`, label: o.label, cost: f.cost, payoff: f.payoff }, ...x].slice(0, 8));
      setErr(null);
    } catch (e) {
      setErr((e as Error).message);
    }
  };
  const settle = (yes: boolean) => {
    try {
      setM(combo.resolveQuestion(m, 0, yes).market);
      setErr(null);
    } catch (e) {
      setErr((e as Error).message);
    }
  };
  const probs = combo.stateProbs(m);
  const pnl = combo.housePnl(m);
  const worst = combo.houseWorstCase(m);
  const bound = combo.lossBound(m);
  const pC = combo.price(m, C);
  const pT = combo.price(m, T);
  const parlay = combo.price(m, and(C, T));
  const cond = combo.priceGiven(m, T, C);
  const names = ["No convert, no TD", "Convert, no TD", "No convert, TD", "Convert and TD"];
  const settled = m.resolved[0];
  const k = controls;

  return (
    <section className="mx-lab hd-card" aria-labelledby="lab1-h">
      <p className="mx-kicker">Lab 1 · Linked legs on one market maker</p>
      <h2 id="lab1-h" className="mx-h2">3rd &amp; 4. Do they convert? Then: touchdown this drive?</h2>
      <p className="mx-p">
        Two questions, four ways the drive can go. One logarithmic market scoring rule prices all four at once, so a bet on “convert” also moves “TD”, a parlay is never just the product of its legs, and a bet on “TD if they convert” is refunded if they don’t.
      </p>

      <div className="mx-grid">
        <div className="mx-controls">
          <Slider id="p1" label="Model: they convert" value={k.p1} min={0.1} max={0.9} step={0.01} onChange={k.setP1} fmt={(v) => pct(v)} />
          <Slider id="tdIf" label="Model: TD if they convert" value={k.tdIf} min={0.05} max={0.9} step={0.01} onChange={k.setTdIf} fmt={(v) => pct(v)} />
          <Slider id="tdIfMiss" label="Model: TD if they miss (4th-down try)" value={k.tdIfMiss} min={0.005} max={0.3} step={0.005} onChange={k.setTdIfMiss} fmt={(v) => pct(v, 1)} />
          <Slider id="b" label="Depth b (bigger = prices move less)" value={k.b} min={2} max={40} step={1} onChange={k.setB} fmt={(v) => `${v}`} />
          <p className="mx-note">Changing the model resets the market.</p>
        </div>

        <div className="mx-board">
          <div className="mx-stats">
            <Stat label="Convert" value={settled === null ? pct(pC) : settled ? "Yes" : "No"} />
            <Stat label="TD this drive" value={pct(pT)} />
            <Stat label="Parlay" value={pct(parlay)} sub={settled === null ? `${pct(pC * pT)} if independent` : undefined} gold />
            <Stat label="TD if convert" value={cond === null ? "–" : pct(cond)} />
          </div>

          <table className="mx-table">
            <caption className="sr-only">The four ways the drive can go: market probability and the house’s profit if it happens</caption>
            <thead>
              <tr>
                <th scope="col">If the drive goes</th>
                <th scope="col">Market says</th>
                <th scope="col">House P&amp;L</th>
              </tr>
            </thead>
            <tbody>
              {names.map((n, s) => (
                <tr key={n} className={cx(m.alive[s] !== 1 && "dead")}>
                  <th scope="row">{n}</th>
                  <td>
                    <span className="mx-bar" aria-hidden="true">
                      <span style={{ width: `${(probs[s]! * 100).toFixed(2)}%` }} />
                    </span>
                    <span className="hd-num">{m.alive[s] === 1 ? pct(probs[s]!, 1) : "ruled out"}</span>
                  </td>
                  <td className={cx("hd-num", (pnl[s] ?? 0) < 0 && "neg")}>{m.alive[s] === 1 ? usd(pnl[s]!) : "–"}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="mx-bound">
            Worst case for the house now: <b className="hd-num">{usd(worst.pnl)}</b>. Proven limit: never worse than <b className="hd-num">−${bound.toFixed(2)}</b>, whatever anyone trades.
          </p>
        </div>
      </div>

      <div className="mx-bets" role="group" aria-label="Place a $5 bet">
        {options.map((o) => (
          <button key={o.id} type="button" className={cx("mx-bet hd-press", o.id === "parlay" && "gold")} onClick={() => place(o, 5)} disabled={settled !== null && (o.id === "c" || o.id === "nc" || o.id === "if")}>
            $5 on {o.label}
          </button>
        ))}
      </div>
      <div className="mx-settle">
        <span>Settle the first leg:</span>
        <button type="button" className="mx-bet yes hd-press" onClick={() => settle(true)} disabled={settled !== null}>
          They converted
        </button>
        <button type="button" className="mx-bet no hd-press" onClick={() => settle(false)} disabled={settled !== null}>
          They missed
        </button>
        {settled !== null && <span className="mx-note">TD is now priced given that result, and the house’s limit tightened.</span>}
      </div>
      <p className="mx-err" role="status" aria-live="polite">
        {err}
      </p>
      {bets.length > 0 && (
        <ul className="mx-log" aria-label="Your bets">
          {bets.map((x) => (
            <li key={x.id}>
              {x.label}: paid <b className="hd-num">{usd(x.cost)}</b>, pays{" "}
              {x.payoff.map((v, s) => (v > 0.005 ? `${usd(v)} if “${names[s]}”` : null)).filter(Boolean).join(", ")}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

// ---------------------------------------------------------------- 2. a scoring rate that learns

function RateLab() {
  const [minute, setMinute] = useState(40);
  const [goals, setGoals] = useState(3);
  const [w, setW] = useState(5);
  const [tau, setTau] = useState(90);
  const league = 2.45 / 90;
  const post = observe(ratePrior(league, tau), goals, minute);
  const p = pAnyIn(post, w);
  const naive = poissonAnyIn(league, w);
  const iv = rateInterval(post);
  return (
    <section className="mx-lab hd-card" aria-labelledby="lab2-h">
      <p className="mx-kicker">Lab 2 · A scoring rate that learns</p>
      <h2 id="lab2-h" className="mx-h2">Goal in the next {w} minutes?</h2>
      <p className="mx-p">
        A fixed league rate prices a 3-3 thriller and a 0-0 grind the same. Here the rate is uncertain, a Gamma prior centred on 2.45 goals a match, and every minute of tonight’s game updates it. Integrating the rate out gives a negative binomial, so quiet minutes count as evidence too.
      </p>
      <div className="mx-grid">
        <div className="mx-controls">
          <Slider id="min" label="Minutes played" value={minute} min={0} max={88} step={1} onChange={setMinute} fmt={(v) => `${v}'`} />
          <Slider id="goals" label="Goals so far" value={goals} min={0} max={8} step={1} onChange={setGoals} fmt={(v) => `${v}`} />
          <Slider id="w" label="Window" value={w} min={1} max={15} step={1} onChange={setW} fmt={(v) => `${v} min`} />
          <Slider id="tau" label="Trust in the league rate (pseudo-minutes)" value={tau} min={10} max={400} step={10} onChange={setTau} fmt={(v) => `${v}`} />
        </div>
        <div className="mx-board">
          <div className="mx-stats">
            <Stat label={`Goal in ${w} min (learning)`} value={pct(p, 1)} gold />
            <Stat label="League rate only" value={pct(naive, 1)} />
            <Stat label="Tonight’s rate" value={`${(meanRate(post) * 90).toFixed(2)}`} sub="goals per 90" />
            <Stat label="90% band" value={`${(iv.lo * 90).toFixed(1)} to ${(iv.hi * 90).toFixed(1)}`} sub="goals per 90" />
          </div>
          <p className="mx-formula">
            λ ~ Gamma(a = {(post.a).toFixed(2)}, b = {post.b.toFixed(0)} min) · P(at least one) = 1 − (b / (b + {w}))<sup>a</sup>
          </p>
        </div>
      </div>
    </section>
  );
}

// ---------------------------------------------------------------- 3. how much to bet

function KellyLab() {
  const [belief, setBelief] = useState(0.62);
  const [b, setB] = useState(10);
  const [bank, setBank] = useState(20);
  const naive = Math.max(0, kellyFixed(belief, 0.5)) * bank;
  const full = kellyLmsr(belief, bank, 0, 0, b, 1);
  const half = kellyLmsr(belief, bank, 0, 0, b, 0.5);
  return (
    <section className="mx-lab hd-card" aria-labelledby="lab3-h">
      <p className="mx-kicker">Lab 3 · How much to bet</p>
      <h2 id="lab3-h" className="mx-h2">You think it’s {pct(belief)}. The room says 50%.</h2>
      <p className="mx-p">
        Kelly’s rule maximises the long-run growth of your bankroll. Plain Kelly assumes the price stays put. Against a market maker every dollar moves the price, so the right stake is smaller: you stop while the price is still below what you believe.
      </p>
      <div className="mx-grid">
        <div className="mx-controls">
          <Slider id="belief" label="Your probability" value={belief} min={0.5} max={0.95} step={0.01} onChange={setBelief} fmt={(v) => pct(v)} />
          <Slider id="kb" label="Market depth b" value={b} min={2} max={60} step={1} onChange={setB} fmt={(v) => `${v}`} />
          <Slider id="bank" label="Your bankroll" value={bank} min={5} max={100} step={5} onChange={setBank} fmt={(v) => `$${v}`} />
        </div>
        <div className="mx-board">
          <div className="mx-stats">
            <Stat label="Plain Kelly" value={usd(naive)} sub="price stays at 50%" />
            <Stat label="Kelly with impact" value={usd(full.spend)} sub={`price ends at ${pct(full.priceAfter)}`} />
            <Stat label="Half-Kelly (what Huddle hints)" value={usd(half.spend)} gold sub={`price ends at ${pct(half.priceAfter)}`} />
            <Stat label="Growth per bet" value={`${(full.growth * 100).toFixed(2)}%`} sub="expected log, full Kelly" />
          </div>
          <p className="mx-formula">maximise p·ln(W − m + x(m)) + (1 − p)·ln(W − m), x(m) = shares the market maker gives for m dollars</p>
        </div>
      </div>
    </section>
  );
}

// ---------------------------------------------------------------- bits

function Slider({ id, label, value, min, max, step, onChange, fmt }: { id: string; label: string; value: number; min: number; max: number; step: number; onChange: (v: number) => void; fmt: (v: number) => string }) {
  return (
    <div className="mx-slider">
      <label htmlFor={`s-${id}`}>
        <span>{label}</span>
        <output htmlFor={`s-${id}`} className="hd-num">
          {fmt(value)}
        </output>
      </label>
      <input id={`s-${id}`} name={id} type="range" min={min} max={max} step={step} value={value} onChange={(e) => onChange(Number(e.target.value))} />
    </div>
  );
}

function Stat({ label, value, sub, gold }: { label: string; value: string; sub?: string; gold?: boolean }) {
  return (
    <div className={cx("mx-stat", gold && "gold")}>
      <span className="mx-stat-label">{label}</span>
      <b className="hd-num">{value}</b>
      {sub && <span className="mx-stat-sub">{sub}</span>}
    </div>
  );
}

