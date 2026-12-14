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
import * as LS from "@/lib/micro/lslmsr";
import * as PM from "@/lib/micro/pmamm";
import { callPoints, crowdCall, extremize, fitSharpen } from "@/lib/calls";
import * as lmsr from "@/lib/lmsr";
import { deriveInPlay, fitTotal, totalsMicros } from "@/lib/micro/derive";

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
          <a href="/arena">Arena</a>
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
        <nav className="mx-toc" aria-label="Labs">
          <ol>
            {[
              ["lab1-h", "Linked legs on one market maker"],
              ["lab2-h", "A scoring rate that learns"],
              ["lab3-h", "How much to bet"],
              ["lab4-h", "Depth that grows with the money"],
              ["lab5-h", "Pricing the rest of a game, live"],
              ["lab6-h", "The market’s whole distribution of points"],
              ["lab7-h", "Depth that runs out at the lock"],
              ["lab8-h", "Why an honest call scores best"],
              ["lab9-h", "Sharpen the crowd"],
            ].map(([id, t], i) => (
              <li key={id}>
                <a href={`#${id}`}>
                  <span className="hd-num">{i + 1}</span> {t}
                </a>
              </li>
            ))}
          </ol>
        </nav>
        <LadderLab />
        <RateLab />
        <KellyLab />
        <DepthLab />
        <InPlayLab />
        <TotalsLab />
        <ExpiryLab />
        <CallLab />
        <SharpenLab />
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

// ---------------------------------------------------------------- 4. depth that grows with the money

function DepthLab() {
  const [vig, setVig] = useState(0.04);
  const [seedB, setSeedB] = useState(10);
  const alpha = LS.alphaForVig(vig, 2);
  return <DepthMarket key={`${vig}-${seedB}`} alpha={alpha} seedB={seedB} controls={{ vig, setVig, seedB, setSeedB }} />;
}

function DepthMarket({ alpha, seedB, controls }: { alpha: number; seedB: number; controls: { vig: number; setVig: (v: number) => void; seedB: number; setSeedB: (v: number) => void } }) {
  const [m, setM] = useState(() => LS.createLs([0.5, 0.5], alpha, seedB / alpha));
  const [lm, setLm] = useState<[number, number]>([0, 0]);
  const [volume, setVolume] = useState(0);
  const buy = (mm: LS.LsMarket, q: [number, number], i: 0 | 1, d: number): [LS.LsMarket, [number, number]] => {
    const x = lmsrShares(i, d, q[0], q[1], seedB);
    return [LS.spend(mm, i, d).market, i === 0 ? [q[0] + x, q[1]] : [q[0], q[1] + x]];
  };
  const act = (i: 0 | 1 | "both") => {
    let mm = m;
    let q = lm;
    if (i === "both") {
      for (let n = 0; n < 10; n++) {
        [mm, q] = buy(mm, q, 0, 5);
        [mm, q] = buy(mm, q, 1, 5);
      }
      setVolume((v) => v + 100);
    } else {
      [mm, q] = buy(mm, q, i, 5);
      setVolume((v) => v + 5);
    }
    setM(mm);
    setLm(q);
  };
  // What a $5 Yes bet would move each market by, right now (not placed).
  const pNow = LS.probabilities(m)[0]!;
  const lsMove = LS.probabilities(LS.spend(m, 0, 5).market)[0]! - pNow;
  const fixedNow = priceYesL(lm[0], lm[1], seedB);
  const x = lmsrShares(0, 5, lm[0], lm[1], seedB);
  const fixedMove = priceYesL(lm[0] + x, lm[1], seedB) - fixedNow;
  const pr = LS.prices(m);
  const k = controls;
  return (
    <section className="mx-lab hd-card" aria-labelledby="lab4-h">
      <p className="mx-kicker">Lab 4 · Depth that grows with the money</p>
      <h2 id="lab4-h" className="mx-h2">Why live questions use a liquidity-sensitive market maker</h2>
      <p className="mx-p">
        A fixed depth is a guess about how much a moment will draw. The liquidity-sensitive version sets the depth to α times the shares outstanding: in a quiet room $5 moves the price a lot, in a busy room it barely does. The cost is a small spread, since the two prices add up to a little over 100%.
      </p>
      <div className="mx-grid">
        <div className="mx-controls">
          <Slider id="vig" label="Spread (prices sum to at most 1 + this)" value={k.vig} min={0.01} max={0.1} step={0.01} onChange={k.setVig} fmt={(v) => pct(v)} />
          <Slider id="seedB" label="Opening depth" value={k.seedB} min={3} max={30} step={1} onChange={k.setSeedB} fmt={(v) => `${v}`} />
          <p className="mx-note">Changing these resets the market. α = {alpha.toFixed(4)}.</p>
        </div>
        <div className="mx-board">
          <div className="mx-stats">
            <Stat label="Yes now" value={pct(pNow, 1)} sub={`after $${volume} of bets`} />
            <Stat label="$5 on Yes moves it" value={`${(lsMove * 100).toFixed(1)} pts`} gold sub={`depth ${LS.bOf(m).toFixed(1)}, was ${seedB}`} />
            <Stat label="Same $5, fixed depth" value={`${(fixedMove * 100).toFixed(1)} pts`} sub={`depth stays ${seedB}`} />
            <Stat label="Prices sum to" value={pct(pr[0]! + pr[1]!, 2)} sub="the spread, widest at 50/50" />
          </div>
          <p className="mx-formula">b(q) = α·Σq · p_i = π_i + α·H(π) · worst case for the house: C(q0) − min q0 = ${LS.lossBound(m).toFixed(2)}</p>
          <div className="mx-bets" role="group" aria-label="Place bets">
            <button type="button" className="mx-bet hd-press" onClick={() => act(0)}>
              $5 on Yes
            </button>
            <button type="button" className="mx-bet hd-press" onClick={() => act(1)}>
              $5 on No
            </button>
            <button type="button" className="mx-bet gold hd-press" onClick={() => act("both")}>
              Busy room: $50 each way
            </button>
          </div>
        </div>
      </div>
    </section>
  );
}

function lmsrShares(i: 0 | 1, dollars: number, qy: number, qn: number, b: number): number {
  const [mine, other] = i === 0 ? [qy, qn] : [qn, qy];
  const em = Math.exp(dollars / b);
  return b * Math.log(em + Math.exp((other - mine) / b) * (em - 1));
}

function priceYesL(qy: number, qn: number, b: number): number {
  return 1 / (1 + Math.exp((qn - qy) / b));
}

// ---------------------------------------------------------------- 5. pricing the rest of a game in play

function InPlayLab() {
  const [p, setP] = useState(0.7);
  const [lead, setLead] = useState(6);
  const [left, setLeft] = useState(0.4);
  const d = deriveInPlay("NBA", { home: p, away: 1 - p }, { home: "Home", away: "Away" }, {
    period: left > 0.75 ? 1 : left > 0.5 ? 2 : left > 0.25 ? 3 : 4,
    clockSecs: Math.round(((left * 4) % 1 || 1) * 720),
    homeScore: 50 + lead,
    awayScore: 50,
  });
  return (
    <section className="mx-lab hd-card" aria-labelledby="lab5-h">
      <p className="mx-kicker">Lab 5 · Pricing the rest of a game, live</p>
      <h2 id="lab5-h" className="mx-h2">One live price, a dozen moments</h2>
      <p className="mx-p">
        The live board reads Gemini’s win price and ESPN’s score and clock. It treats the rest of the margin as a random walk, picks the drift so the walk agrees with the market’s own price, then reads every moment off it. “Takes the lead at some point” is a first-passage probability, not just a final one.
      </p>
      <div className="mx-grid">
        <div className="mx-controls">
          <Slider id="lp" label="Live price: home wins" value={p} min={0.05} max={0.95} step={0.01} onChange={setP} fmt={(v) => pct(v)} />
          <Slider id="ll" label="Home lead (points)" value={lead} min={-20} max={20} step={1} onChange={setLead} fmt={(v) => (v > 0 ? `+${v}` : `${v}`)} />
          <Slider id="lt" label="Game left" value={left} min={0.02} max={1} step={0.01} onChange={setLeft} fmt={(v) => pct(v)} />
        </div>
        <div className="mx-board">
          <div className="mx-stats">
            {(d?.micros ?? []).map((m) => (
              <Stat key={m.id} label={m.label} value={pct(m.p)} sub={m.how} />
            ))}
          </div>
          <p className="mx-formula">{d?.model}</p>
          {d?.ladder && (
            <p className="mx-bound">
              Ladder: {d.ladder.legs[0]}, then {d.ladder.legs[1].toLowerCase()}. Both <b className="hd-num">{pct(d.ladder.joint)}</b>, against{" "}
              <b className="hd-num">{pct(d.ladder.independent)}</b> if they were independent.
            </p>
          )}
        </div>
      </div>
    </section>
  );
}

// ---------------------------------------------------------------- 6. the market's whole distribution of points

/** A real snapshot of Gemini's total-points ladder (Broncos at Steelers, Nov 27, early 1st quarter): mid prices. */
const SNAPSHOT = [
  { line: 28.5, p: 0.9 },
  { line: 31.5, p: 0.815 },
  { line: 34.5, p: 0.735 },
  { line: 37.5, p: 0.61 },
  { line: 40.5, p: 0.52 },
  { line: 43.5, p: 0.405 },
];

function TotalsLab() {
  const [pts, setPts] = useState(SNAPSHOT);
  const [scored, setScored] = useState(14);
  const [period, setPeriod] = useState(2);
  const [clock, setClock] = useState(5);
  const fit = fitTotal(pts);
  const micros = fit ? totalsMicros("NFL", fit, { period, clockSecs: clock * 60, homeScore: scored, awayScore: 0 }) : [];
  // Probit plot: z = Phi^-1(1 - p) on x, the line on y; the fit is a straight line through them.
  const W = 320;
  const Hh = 180;
  const zs = pts.map((x) => normalInvL(1 - x.p));
  const zmin = Math.min(-2, ...zs);
  const zmax = Math.max(2, ...zs);
  const ymin = Math.min(...pts.map((x) => x.line)) - 4;
  const ymax = Math.max(...pts.map((x) => x.line)) + 4;
  const X = (z: number) => ((z - zmin) / (zmax - zmin)) * (W - 30) + 20;
  const Y = (y: number) => Hh - 20 - ((y - ymin) / (ymax - ymin)) * (Hh - 30);
  return (
    <section className="mx-lab hd-card" aria-labelledby="lab6-h">
      <p className="mx-kicker">Lab 6 · The market’s whole distribution of points</p>
      <h2 id="lab6-h" className="mx-h2">Six prices, one bell curve</h2>
      <p className="mx-p">
        Gemini sells “more than 40.5 points”, “more than 43.5”, and so on: each price is one point on the market’s distribution of the final total. In probit space they fall on a straight line whose intercept is the expected total and whose slope is its spread. Drag a price and watch the fit, and the moments priced from it, move.
      </p>
      <div className="mx-grid">
        <div className="mx-controls">
          {pts.map((x, i) => (
            <Slider
              key={x.line}
              id={`t${i}`}
              label={`More than ${x.line} points`}
              value={x.p}
              min={0.05}
              max={0.95}
              step={0.005}
              onChange={(v) => setPts((a) => a.map((y, j) => (j === i ? { ...y, p: v } : y)))}
              fmt={(v) => pct(v, 1)}
            />
          ))}
          <button type="button" className="mx-bet" onClick={() => setPts(SNAPSHOT)}>
            Back to the snapshot
          </button>
        </div>
        <div className="mx-board">
          <svg className="mx-probit" viewBox={`0 0 ${W} ${Hh}`} role="img" aria-label={fit ? `Fit: expected total ${fit.mu.toFixed(1)}, spread ${fit.sigma.toFixed(1)}` : "Not enough prices to fit"}>
            <line x1={X(0)} x2={X(0)} y1={10} y2={Hh - 20} className="mx-axis" />
            {fit && <line x1={X(zmin)} y1={Y(fit.mu + fit.sigma * zmin)} x2={X(zmax)} y2={Y(fit.mu + fit.sigma * zmax)} className="mx-fit" />}
            {pts.map((x, i) => (
              <circle key={x.line} cx={X(zs[i]!)} cy={Y(x.line)} r={4.5} className="mx-pt" />
            ))}
            <text x={W - 8} y={Hh - 6} textAnchor="end" className="mx-ax-label">
              z = Φ⁻¹(1 − p)
            </text>
            <text x={6} y={14} className="mx-ax-label">
              line
            </text>
          </svg>
          <div className="mx-stats">
            <Stat label="Expected total" value={fit ? fit.mu.toFixed(1) : "–"} gold />
            <Stat label="Give or take" value={fit ? fit.sigma.toFixed(1) : "–"} sub="sd of the final total" />
            {micros.map((m) => (
              <Stat key={m.id} label={m.label} value={pct(m.p)} sub={m.how} />
            ))}
          </div>
          <div className="mx-controls mx-controls-row">
            <Slider id="sc" label="Points scored so far" value={scored} min={0} max={40} step={1} onChange={setScored} fmt={(v) => `${v}`} />
            <Slider id="pe" label="Quarter" value={period} min={1} max={4} step={1} onChange={setPeriod} fmt={(v) => `Q${v}`} />
            <Slider id="cl" label="Minutes left in it" value={clock} min={1} max={15} step={1} onChange={setClock} fmt={(v) => `${v}:00`} />
          </div>
        </div>
      </div>
    </section>
  );
}

// ---------------------------------------------------------------- 7. pm-AMM

function ExpiryLab() {
  const [p, setP] = useState(0.5);
  const [stake, setStake] = useState(5);
  const [left, setLeft] = useState(30);
  const WINDOW = 30_000;
  const b = 10;
  const pm = useMemo(() => PM.createPm(p, b * Math.LN2, 0, WINDOW, 0), [p]);
  const at = (secs: number) => PM.buy(pm, "yes", stake, WINDOW - secs * 1000).price;
  const lmsrAfter = useMemo(() => {
    const q0 = Math.min(0.99, Math.max(0.01, p));
    const yes = b * Math.log(q0);
    const no = b * Math.log(1 - q0);
    const sh = lmsr.sharesForSpend("yes", stake, yes, no, b);
    return lmsr.priceYes(yes + sh, no, b);
  }, [p, stake]);
  const W = 520;
  const Hh = 180;
  const secs = Array.from({ length: 30 }, (_, i) => 30 - i);
  const maxMove = Math.max(0.02, ...secs.map((s) => at(s) - p), lmsrAfter - p);
  const X = (s: number) => 20 + ((30 - s) / 29) * (W - 40);
  const Y = (d: number) => Hh - 24 - (d / maxMove) * (Hh - 40);
  const path = secs.map((s, i) => `${i ? "L" : "M"}${X(s).toFixed(1)},${Y(at(s) - p).toFixed(1)}`).join(" ");
  const now = at(left);
  const dollars = (v: number) => `$${v}`;
  return (
    <section className="mx-lab hd-card" aria-labelledby="lab7-h">
      <p className="mx-kicker">Lab 7 · Depth that runs out at the lock</p>
      <h2 id="lab7-h" className="mx-h2">The last seconds are the shallowest</h2>
      <p className="mx-p">
        A called moment is open for 30 seconds. With an ordinary market maker, a bet moves the price the same in the last second as in the first, and the last second is when the play may already be happening on the TV. The pm-AMM shrinks its depth with the square root of the time left, so the same bet pushes the price further the later it comes, and a late “sure thing” buys little.
      </p>
      <div className="mx-grid">
        <div className="mx-controls">
          <Slider id="pp" label="Price at the open" value={p} min={0.1} max={0.9} step={0.01} onChange={setP} fmt={(v) => pct(v)} />
          <Slider id="ps" label="A YES bet of" value={stake} min={1} max={20} step={1} onChange={setStake} fmt={dollars} />
          <Slider id="pl" label="Seconds left to the lock" value={left} min={1} max={30} step={1} onChange={setLeft} fmt={(v) => `${v} s`} />
        </div>
        <div className="mx-board">
          <svg className="mx-probit" viewBox={`0 0 ${W} ${Hh}`} role="img" aria-label={`A ${dollars(stake)} YES bet takes the price to ${pct(now)} with ${left} seconds left, against ${pct(lmsrAfter)} at any time with fixed depth`}>
            <line x1={20} x2={W - 20} y1={Y(lmsrAfter - p)} y2={Y(lmsrAfter - p)} className="mx-axis" strokeDasharray="4 4" />
            <path d={path} className="mx-fit" fill="none" />
            <circle cx={X(left)} cy={Y(now - p)} r={5} className="mx-pt" />
            <text x={22} y={Hh - 6} className="mx-ax-label">open</text>
            <text x={W - 22} y={Hh - 6} textAnchor="end" className="mx-ax-label">lock</text>
            <text x={W - 22} y={Math.max(14, Y(lmsrAfter - p) - 6)} textAnchor="end" className="mx-ax-label">fixed depth</text>
          </svg>
          <div className="mx-stats">
            <Stat label={`Price after ${dollars(stake)} now`} value={pct(now)} gold sub={`from ${pct(p)}, ${left} s before the lock`} />
            <Stat label="With fixed depth" value={pct(lmsrAfter)} sub="LMSR, the same at any time" />
            <Stat label="Liquidity left" value={pct(PM.liquidityAt(pm, WINDOW - left * 1000) / pm.L)} sub="square root of the time left" />
            <Stat label="House worst case" value={dollars(Number((b * Math.LN2).toFixed(2)))} sub="the opening reserve, like b ln 2" />
          </div>
        </div>
      </div>
    </section>
  );
}

// ---------------------------------------------------------------- 8. your call (proper scoring)

function CallLab() {
  const [belief, setBelief] = useState(0.7);
  const [said, setSaid] = useState(0.9);
  const exp = (q: number) => belief * callPoints(q, 1) + (1 - belief) * callPoints(q, 0);
  const W = 520;
  const Hh = 180;
  const qs = Array.from({ length: 99 }, (_, i) => (i + 1) / 100);
  const ys = qs.map(exp);
  const ymin = Math.min(...ys);
  const ymax = Math.max(...ys);
  const X = (q: number) => 20 + q * (W - 40);
  const Y = (v: number) => Hh - 22 - ((v - ymin) / Math.max(1, ymax - ymin)) * (Hh - 40);
  const path = qs.map((q, i) => `${i ? "L" : "M"}${X(q).toFixed(1)},${Y(ys[i]!).toFixed(1)}`).join(" ");
  return (
    <section className="mx-lab hd-card" aria-labelledby="lab8-h">
      <p className="mx-kicker">Lab 8 · Why an honest call scores best</p>
      <h2 id="lab8-h" className="mx-h2">Your call, scored by a proper rule</h2>
      <p className="mx-p">
        Every phone can call the chance of YES on any question, for free. A call of p scores 100 × (1 − (p − outcome)² / 0.25) points: 50% scores 0, a right sure thing +100. Set what you really believe, then try calling something bolder: the expected score always peaks at your true belief, so shading a call only costs.
      </p>
      <div className="mx-grid">
        <div className="mx-controls">
          <Slider id="cb" label="What you really believe" value={belief} min={0.01} max={0.99} step={0.01} onChange={setBelief} fmt={(v) => pct(v)} />
          <Slider id="cs" label="What you call" value={said} min={0.01} max={0.99} step={0.01} onChange={setSaid} fmt={(v) => pct(v)} />
        </div>
        <div className="mx-board">
          <svg className="mx-probit" viewBox={`0 0 ${W} ${Hh}`} role="img" aria-label={`Expected points: ${exp(said).toFixed(0)} for calling ${pct(said)}, ${exp(belief).toFixed(0)} for calling your true ${pct(belief)}`}>
            <path d={path} className="mx-fit" fill="none" />
            <line x1={X(belief)} x2={X(belief)} y1={10} y2={Hh - 20} className="mx-axis" />
            <circle cx={X(said)} cy={Y(exp(said))} r={5} className="mx-pt" />
            <text x={22} y={Hh - 6} className="mx-ax-label">call 1%</text>
            <text x={W - 22} y={Hh - 6} textAnchor="end" className="mx-ax-label">99%</text>
          </svg>
          <div className="mx-stats">
            <Stat label={`Expected points calling ${pct(said)}`} value={exp(said).toFixed(0)} gold />
            <Stat label={`Calling your true ${pct(belief)}`} value={exp(belief).toFixed(0)} sub="the most you can expect" />
            <Stat label="Cost of shading" value={(exp(belief) - exp(said)).toFixed(0)} sub="points given away on average" />
          </div>
        </div>
      </div>
    </section>
  );
}

/** Inverse normal CDF for the plot (Acklam), kept local so the page needs no extra import. */
function normalInvL(p: number): number {
  const q = Math.min(1 - 1e-9, Math.max(1e-9, p));
  const a = [-39.69683028665376, 220.9460984245205, -275.9285104469687, 138.357751867269, -30.66479806614716, 2.506628277459239];
  const b = [-54.47609879822406, 161.5858368580409, -155.6989798598866, 66.80131188771972, -13.28068155288572];
  const c = [-0.007784894002430293, -0.3223964580411365, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783];
  const d = [0.007784695709041462, 0.3224671290700398, 2.445134137142996, 3.754408661907416];
  if (q < 0.02425) {
    const r = Math.sqrt(-2 * Math.log(q));
    return (((((c[0]! * r + c[1]!) * r + c[2]!) * r + c[3]!) * r + c[4]!) * r + c[5]!) / ((((d[0]! * r + d[1]!) * r + d[2]!) * r + d[3]!) * r + 1);
  }
  if (q > 1 - 0.02425) {
    const r = Math.sqrt(-2 * Math.log(1 - q));
    return -(((((c[0]! * r + c[1]!) * r + c[2]!) * r + c[3]!) * r + c[4]!) * r + c[5]!) / ((((d[0]! * r + d[1]!) * r + d[2]!) * r + d[3]!) * r + 1);
  }
  const r = q - 0.5;
  const t = r * r;
  return ((((((a[0]! * t + a[1]!) * t + a[2]!) * t + a[3]!) * t + a[4]!) * t + a[5]!) * r) / (((((b[0]! * t + b[1]!) * t + b[2]!) * t + b[3]!) * t + b[4]!) * t + 1);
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

/** Seeded uniform generator (mulberry32), so the simulated night is the same on every render. */
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Lab 9: why a pooled crowd needs sharpening. Each question has eight pieces of evidence; the truth's log-odds is
 * their sum, and the outcome is drawn from it. Each friend sees only some pieces and calls honestly from those, so
 * every call (and their log pool) sits too close to 50%. The learned factor (lib/calls.ts fitSharpen) recovers it.
 */
function SharpenLab() {
  const [friends, setFriends] = useState(5);
  const [share, setShare] = useState(0.4);
  const [d, setD] = useState(1);
  const sim = useMemo(() => {
    const r = rng(20261129);
    const gauss = () => Math.sqrt(-2 * Math.log(1 - r())) * Math.cos(2 * Math.PI * r());
    const qs: { p: number; o: 0 | 1 }[] = [];
    for (let q = 0; q < 240; q++) {
      const ev = Array.from({ length: 8 }, () => gauss() * 0.45);
      const z = ev.reduce((a, x) => a + x, 0);
      const o = (r() < 1 / (1 + Math.exp(-z)) ? 1 : 0) as 0 | 1;
      const calls = Array.from({ length: friends }, () => {
        const seen = ev.reduce((a, x) => a + (r() < share ? x : 0), 0);
        return 1 / (1 + Math.exp(-seen));
      });
      qs.push({ p: crowdCall(calls) ?? 0.5, o });
    }
    return qs;
  }, [friends, share]);
  const brierAt = (k: number) => sim.reduce((a, { p, o }) => a + (extremize(p, k) - o) ** 2, 0) / sim.length;
  const learned = useMemo(() => fitSharpen(sim), [sim]);
  const W = 520;
  const Hh = 180;
  const ks = Array.from({ length: 51 }, (_, i) => 0.5 + i * 0.05);
  const ys = ks.map(brierAt);
  const ymin = Math.min(...ys);
  const ymax = Math.max(...ys);
  const X = (k: number) => 20 + ((k - 0.5) / 2.5) * (W - 40);
  const Y = (v: number) => Hh - 22 - ((ymax - v) / Math.max(1e-9, ymax - ymin)) * (Hh - 40);
  const path = ks.map((k, i) => `${i ? "L" : "M"}${X(k).toFixed(1)},${Y(ys[i]!).toFixed(1)}`).join(" ");
  const plain = brierAt(1);
  return (
    <section className="mx-lab hd-card" aria-labelledby="lab9-h">
      <p className="mx-kicker">Lab 9 · Why the crowd needs sharpening</p>
      <h2 id="lab9-h" className="mx-h2">Sharpen the crowd</h2>
      <p className="mx-p">
        Each question here has eight pieces of evidence, and each friend sees only some of them. Everyone calls honestly from what they saw, so every call, and the room’s pooled call, sits too close to 50%. Pushing the pool’s log-odds out by a factor d corrects it. In a real room, Huddle learns d from the questions already settled that night (Baron et al. 2014; Satopää et al. 2014).
      </p>
      <div className="mx-grid">
        <div className="mx-controls">
          <Slider id="sf" label="Friends calling" value={friends} min={2} max={12} step={1} onChange={setFriends} fmt={(v) => String(v)} />
          <Slider id="ss" label="How much of the evidence each sees" value={share} min={0.15} max={1} step={0.05} onChange={setShare} fmt={(v) => pct(v)} />
          <Slider id="sd" label="Sharpen by d" value={d} min={0.5} max={3} step={0.05} onChange={setD} fmt={(v) => `×${v.toFixed(2)}`} />
        </div>
        <div className="mx-board">
          <svg className="mx-probit" viewBox={`0 0 ${W} ${Hh}`} role="img" aria-label={`Brier score of the pooled call over 240 questions: ${plain.toFixed(3)} as called, ${brierAt(d).toFixed(3)} sharpened by ${d.toFixed(2)}; the learned factor is ${learned.toFixed(2)}`}>
            <path d={path} className="mx-fit" fill="none" />
            <line x1={X(learned)} x2={X(learned)} y1={10} y2={Hh - 20} className="mx-axis" />
            <circle cx={X(d)} cy={Y(brierAt(d))} r={5} className="mx-pt" />
            <text x={22} y={Hh - 6} className="mx-ax-label">d 0.5 (pull in)</text>
            <text x={W - 22} y={Hh - 6} textAnchor="end" className="mx-ax-label">3 (push out)</text>
            <text x={X(learned) + 6} y={Hh - 30} className="mx-ax-label">learned ×{learned.toFixed(2)}</text>
            <text x={22} y={20} className="mx-ax-label">better ↑ (lower Brier)</text>
          </svg>
          <div className="mx-stats">
            <Stat label="Crowd as called (Brier)" value={plain.toFixed(3)} sub="lower is better" />
            <Stat label={`Sharpened ×${d.toFixed(2)}`} value={brierAt(d).toFixed(3)} gold />
            <Stat label="Learned factor" value={`×${learned.toFixed(2)}`} sub={`scores ${brierAt(learned).toFixed(3)}`} />
          </div>
        </div>
      </div>
    </section>
  );
}
