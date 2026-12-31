// The AI Agent Arena: books and fills, indicators, every agent's logic on tapes built to suit or punish it, the
// engine, the backtest, the betting market and the Monte Carlo fair odds.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as C from "../lib/arena/core.ts";
import { ARCHETYPES, HOUSE, type AgentSpec } from "../lib/arena/agents.ts";
import * as E from "../lib/arena/engine.ts";
import * as M from "../lib/arena/market.ts";

const T0 = 1_800_000_000_000;

function asset(id: string, px: number[], kind: C.AssetKind = "crypto"): C.Asset {
  return { id, label: id, kind, source: "test", px, t: px.map((_, i) => T0 + i * 60_000) };
}
function tapeOf(...a: C.Asset[]): C.Tape {
  return { at: T0, assets: Object.fromEntries(a.map((x) => [x.id, x])) };
}
/** Geometric random walk with drift `mu` and noise `sig` per bar. */
function walk(n: number, mu: number, sig: number, seed: number, p0 = 100): number[] {
  const r = C.rng(seed);
  const out = [p0];
  for (let i = 1; i < n; i++) out.push(out[i - 1]! * Math.exp(mu + sig * C.gauss(r)));
  return out;
}
/** A price that oscillates around 100 (good for mean reversion and grids, bad for trend followers). */
function chop(n: number, amp: number, seed: number): number[] {
  const r = C.rng(seed);
  return Array.from({ length: n }, (_, i) => 100 * (1 + amp * Math.sin(i / 3) + 0.0005 * C.gauss(r)));
}
const spec = (archetype: AgentSpec["archetype"], universe: string[], params: Record<string, number> = {}): AgentSpec => ({
  id: `t-${archetype}`, name: archetype, archetype, params, persona: "", color: "#fff", universe,
});
/** Run one agent through the tape bar by bar from `warm`, return its final equity / start. */
function run(s: AgentSpec, tape: C.Tape, warm = 60): { ret: number; trades: C.Trade[] } {
  const ids = Object.keys(tape.assets);
  const len = tape.assets[ids[0]!]!.px.length;
  const r = E.newRun(s, T0);
  let step = 0;
  for (let i = warm; i < len; i++) {
    const v: C.Tape = { at: T0 + i * 60_000, assets: Object.fromEntries(ids.map((id) => [id, { ...tape.assets[id]!, px: tape.assets[id]!.px.slice(0, i + 1) }])) };
    E.stepRun(r, v, T0 + i * 60_000, ++step, 7);
  }
  return { ret: r.eq[r.eq.length - 1]! / C.START_CASH - 1, trades: r.trades };
}

test("books: fills pay fee and slippage, never overspend, shorts and covers mark to market", () => {
  const tape = tapeOf(asset("A", [100]), asset("B", [50]));
  const b = C.newBook();
  const f = C.rebalance(b, tape, { A: 0.5, B: 0.5 }, "go", T0);
  assert.equal(f.length, 2);
  assert.ok(b.cash >= 0 && b.cash < 30, `cash left ${b.cash}`);
  const eq = C.equityOf(b, tape);
  assert.ok(eq < C.START_CASH && eq > C.START_CASH * 0.997, "costs are about 15 bps");
  // Short A: cash grows, equity falls if A rises.
  const s = C.newBook();
  C.rebalance(s, tape, { A: -0.5 }, "short", T0);
  assert.ok(s.cash > C.START_CASH && s.pos.A!.qty < 0);
  const up = tapeOf(asset("A", [100, 110]), asset("B", [50]));
  assert.ok(C.equityOf(s, up) < C.equityOf(s, tape), "a short loses when the price rises");
  // Back to flat.
  C.rebalance(s, up, { A: 0 }, "cover", T0, { flatten: true });
  assert.equal(s.pos.A, undefined);
  // Prediction contracts cannot be shorted; gross is capped at 1.
  const pt = tapeOf(asset("P", [0.4], "prediction"), asset("A", [100]));
  assert.deepEqual(C.clampTargets({ P: -0.3 }, pt), { P: 0 });
  const g = C.clampTargets({ A: 0.8, P: 0.8 }, pt);
  assert.ok(Math.abs(g.A! + g.P! - 1) < 1e-12);
});

test("indicators: EMA, z-score, channel, RSI and stats on known series", () => {
  const up = Array.from({ length: 50 }, (_, i) => 100 + i);
  assert.ok(C.ema(up, 5)! > C.ema(up, 20)!, "on a rising series the fast average leads");
  assert.ok(C.zscore([...Array(30).fill(100), 90], 31)! < -3);
  assert.deepEqual(C.channel([1, 5, 3, 9], 3), { hi: 5, lo: 1 });
  assert.equal(C.rsi(up, 14), 100);
  const s = C.statsOf([100, 110, 99, 120], [], 1);
  assert.ok(Math.abs(s.ret - 0.2) < 1e-12);
  assert.ok(Math.abs(s.maxDd - 0.1) < 1e-12);
});

test("agents: each archetype behaves like itself on a tape that suits it", () => {
  // Trend follower makes money on a steady uptrend; buy and hold too.
  const trendy = tapeOf(asset("BTC", walk(400, 0.002, 0.002, 1)));
  assert.ok(run(spec("trend", ["crypto"]), trendy).ret > 0.2);
  assert.ok(run(spec("hodl", ["crypto"]), trendy).ret > 0.3);
  // Mean reversion and the grid make money in chop; the trend follower bleeds there.
  const choppy = tapeOf(asset("ETH", chop(500, 0.02, 2)));
  const mr = run(spec("meanrev", ["crypto"], { n: 20, entry: 1.2, exit: 0 }), choppy);
  assert.ok(mr.ret > 0 && mr.trades.length > 4, `mean reversion ${mr.ret}`);
  assert.ok(run(spec("grid", ["ETH"], { step: 0.5 }), choppy).ret > 0, "the grid earns the chop");
  assert.ok(run(spec("trend", ["crypto"], { fast: 3, slow: 8 }), choppy).ret < run(spec("meanrev", ["crypto"], { n: 20, entry: 1.2, exit: 0 }), choppy).ret);
  // Breakout hunter goes short on a breakdown.
  const down = tapeOf(asset("SOL", [...Array(60).fill(100).map((x, i) => x + Math.sin(i) * 0.2), ...walk(120, -0.004, 0.001, 3, 99)]));
  const bo = run(spec("breakout", ["crypto"], { n: 20 }), down, 30);
  assert.ok(bo.trades.some((t) => t.side === "sell" && /short/i.test(t.why)), "shorted the breakdown");
  assert.ok(bo.ret > 0);
  // Pairs: when ETH lags BTC then catches up, the pair trade earns the convergence.
  const n = 400;
  const btc = walk(n, 0, 0.002, 4);
  const eth = btc.map((p, i) => (p / 20) * (1 + 0.02 * Math.sin(i / 8)));
  const pr = run(spec("pairs", ["BTC", "ETH"], { n: 120, entry: 1.5, exit: 0.3 }), tapeOf(asset("BTC", btc), asset("ETH", eth)), 130);
  assert.ok(pr.trades.length >= 2 && pr.ret > 0, `pairs ${pr.ret}`);
  // Kelly: long a drifting asset, flat on noise; buys a favourite in a prediction market (longshot bias).
  const k = run(spec("kelly", ["crypto"], { n: 120, lambda: 0.3 }), trendy, 130);
  assert.ok(k.ret > 0 && k.trades[0]!.side === "buy");
  const kp = ARCHETYPES.kelly.decide({ spec: spec("kelly", ["prediction"]), tape: tapeOf(asset("P", [0.8], "prediction")), book: C.newBook(), memo: {}, now: T0, step: 1, rand: C.rng(1) });
  assert.ok((kp.targets?.P ?? 0) > 0, "favourite looks underpriced");
  // Steam chaser follows a sharp probability move.
  const steam = ARCHETYPES.steam.decide({ spec: spec("steam", ["prediction"]), tape: tapeOf(asset("P", [0.4, 0.41, 0.42, 0.47], "prediction")), book: C.newBook(), memo: {}, now: T0, step: 1, rand: C.rng(1) });
  assert.ok((steam.targets?.P ?? 0) > 0 && /steam/i.test(steam.why));
  // The contrarian fades a spike.
  const spike = tapeOf(asset("BTC", [...walk(100, 0, 0.001, 5), 115]));
  const fd = ARCHETYPES.fader.decide({ spec: spec("fader", ["crypto"]), tape: spike, book: C.newBook(), memo: {}, now: T0, step: 1, rand: C.rng(1) });
  assert.ok((fd.targets?.BTC ?? 0) < 0, "short the spike");
  // Risk parity puts more in the calm asset.
  const par = ARCHETYPES.parity.decide({ spec: spec("parity", ["all"]), tape: tapeOf(asset("CALM", walk(300, 0, 0.001, 6)), asset("WILD", walk(300, 0, 0.01, 7))), book: C.newBook(), memo: {}, now: T0, step: 1, rand: C.rng(1) });
  assert.ok(par.targets!.CALM! > 3 * par.targets!.WILD!);
  // Chaos is seeded: same seed, same trades.
  const ch1 = run(spec("chaos", ["all"]), trendy);
  const ch2 = run(spec("chaos", ["all"]), trendy);
  assert.equal(ch1.ret, ch2.ret);
});

test("agents: bad params are clamped, unknown assets ignored, a throwing agent just holds", () => {
  const t = tapeOf(asset("BTC", walk(200, 0, 0.002, 8)));
  const r = run(spec("trend", ["crypto", "NOPE"], { fast: 999, slow: -5 }), t);
  assert.ok(Number.isFinite(r.ret));
  const bad = E.newRun({ ...spec("claude", ["all"]) }, T0);
  bad.memo.next = "{not json";
  E.stepRun(bad, t, T0, 1, 1);
  assert.equal(bad.eq.length, 2);
  assert.equal(bad.book.cash, C.START_CASH);
});

test("engine: a round steps on a timer, standings sort by equity, the backtest replays history", () => {
  const tape = tapeOf(asset("BTC", walk(600, 0.0005, 0.002, 9, 40_000)), asset("ETH", walk(600, 0.0002, 0.003, 10, 2_000)), asset("SOL", walk(600, -0.0003, 0.004, 11, 150)), asset("PAXG", walk(600, 0, 0.0007, 12, 2_400), "gold"));
  const r = E.newRound(1, T0, HOUSE);
  assert.equal(E.stepRound(r, tape, T0 + 1_000), true);
  assert.equal(E.stepRound(r, tape, T0 + 2_000), false, "too soon");
  assert.equal(E.stepRound(r, tape, T0 + 1_000 + E.STEP_MS), true);
  const st = E.standings(r, tape);
  assert.equal(st.length, HOUSE.length);
  for (let i = 1; i < st.length; i++) assert.ok(st[i - 1]!.equity >= st[i]!.equity);
  assert.ok(Object.values(r.runs).every((x) => x.eq.length === 3));
  assert.equal(E.stepRound(r, tape, r.end + E.STEP_MS * 2), false, "the round is over");
  const bt = E.backtest(HOUSE, tape, { warm: 200, every: 5 });
  assert.equal(bt.rows.length, HOUSE.length);
  assert.equal(bt.bars, 400);
  for (let i = 1; i < bt.rows.length; i++) assert.ok(bt.rows[i - 1]!.stats.ret >= bt.rows[i]!.stats.ret);
  assert.ok(bt.rows.every((x) => x.curve.length <= 120 && Number.isFinite(x.stats.sharpe)));
});

test("market: LMSR opens at the prior, buying moves the price, cost matches the integral; fair odds behave", () => {
  const p = M.openPool({ a: 0.5, b: 0.3, c: 0.2 }, 100);
  const pr = M.prices(p);
  assert.ok(Math.abs(pr.a! - 0.5) < 1e-9 && Math.abs(pr.c! - 0.2) < 1e-9);
  const before = M.prices(p).c!;
  const sh = M.buy(p, "c", 50);
  assert.ok(sh > 50, "a 20% outcome pays more than one share per point");
  assert.ok(M.prices(p).c! > before);
  assert.ok(Math.abs(Object.values(M.prices(p)).reduce((s, x) => s + x, 0) - 1) < 1e-12);
  // Spending is path independent: two buys of 25 cost what one of 50 does.
  const p2 = M.openPool({ a: 0.5, b: 0.3, c: 0.2 }, 100);
  const s1 = M.buy(p2, "c", 25);
  const s2 = M.buy(p2, "c", 25);
  assert.ok(Math.abs(s1 + s2 - sh) < 1e-6);

  // Fair odds: a leader far ahead with no risk wins nearly always; a long-short pair splits with the market.
  const tape = tapeOf(asset("BTC", walk(300, 0, 0.002, 13)), asset("ETH", walk(300, 0, 0.003, 14)));
  const lead = M.fairOdds([{ id: "cash", equity: 10_500, weights: {} }, { id: "long", equity: 10_000, weights: { BTC: 1 } }], tape, 5, 2000);
  assert.ok(lead.cash! > 0.9);
  const even = M.fairOdds([{ id: "long", equity: 10_000, weights: { BTC: 1 } }, { id: "short", equity: 10_000, weights: { BTC: -1 } }], tape, 10, 4000);
  assert.ok(Math.abs(even.long! - 0.5) < 0.05, `long vs short ${even.long}`);
  const L = M.cholesky([[4, 2], [2, 3]]);
  assert.ok(Math.abs(L[0]![0]! - 2) < 1e-12 && Math.abs(L[1]![0]! - 1) < 1e-12 && Math.abs(L[1]![1]! - Math.sqrt(2)) < 1e-12);
});

test("service: bets move the market, close before the end, settle to the winner; bailouts; the builder validates", async () => {
  const S = await import("../lib/arena/service.ts");
  const tape = tapeOf(asset("BTC", walk(400, 0.001, 0.002, 21, 40_000)), asset("ETH", walk(400, 0, 0.003, 22, 2_000)), asset("SOL", walk(400, -0.001, 0.004, 23, 150)), asset("PAXG", walk(400, 0, 0.0007, 24, 2_400), "gold"));
  const s = S.initial(T0);
  const tok = "token-aaaaaaaaaaaaaaaaaaaaaaaa";
  const other = "token-bbbbbbbbbbbbbbbbbbbbbbbb";
  // Too-short tokens never get points.
  assert.throws(() => S.placeBet(s, "short", "x", "trend-rider", 10, T0), /arena page/);
  const p0 = M.prices(s.pool)["trend-rider"]!;
  const sh = S.placeBet(s, tok, "Sam", "trend-rider", 100, T0 + 1000);
  assert.ok(sh > 100 && M.prices(s.pool)["trend-rider"]! > p0, "bought shares, moved the price");
  assert.equal(s.bettors[tok]!.points, S.START_POINTS - 100);
  assert.throws(() => S.placeBet(s, tok, "Sam", "nobody", 10, T0), /No such agent/);
  assert.throws(() => S.placeBet(s, tok, "Sam", "trend-rider", 5000, T0), /You have 900 points/);
  S.placeBet(s, other, "Alex", "rubber-band", 1000, T0 + 2000);
  // Betting closes two minutes before the end.
  assert.equal(S.bettingOpen(s, s.round.end - S.CLOSE_BEFORE_MS - 1), true);
  assert.throws(() => S.placeBet(s, tok, "Sam", "trend-rider", 10, s.round.end - 60_000), /closed/);
  // Run the round and settle: the winner's shareholders are paid 1 point a share; broke bettors are topped up.
  for (let t = T0 + E.STEP_MS; t < s.round.end; t += E.STEP_MS) S.advance(s, tape, t);
  const top = E.standings(s.round, tape)[0]!.id;
  const before = { sam: s.bettors[tok]!.points, alex: s.bettors[other]!.points };
  const r = S.advance(s, tape, s.round.end + 1);
  assert.equal(r.settled?.winner, top);
  assert.equal(s.round.id, 2);
  assert.equal(s.bettors[tok]!.points, before.sam + (top === "trend-rider" ? Math.floor(sh) : 0));
  assert.ok(s.bettors[other]!.points >= S.BAILOUT, "Alex went all in: at least the bailout");
  assert.deepEqual(s.bettors[tok]!.shares, {}, "a new round starts with no shares");
  assert.equal(s.history.length, 1);

  // The builder: a valid agent joins the next round; bad input is refused; two per builder, the oldest replaced.
  const a = S.addAgent(s, tok, { name: "Night Owl", archetype: "meanrev", params: { n: 9999 }, universe: ["crypto", "NOPE"] });
  assert.equal(a.params.n, 240, "params clamped");
  assert.deepEqual(a.universe, ["crypto"]);
  assert.throws(() => S.addAgent(s, tok, { name: "X", archetype: "meanrev" }), /name/);
  assert.throws(() => S.addAgent(s, tok, { name: "Trend Rider", archetype: "meanrev" }), /taken/);
  assert.throws(() => S.addAgent(s, tok, { name: "Sneaky", archetype: "claude" }), /strategy/);
  assert.throws(() => S.addAgent(s, tok, { name: "Nowhere", archetype: "trend", universe: ["NOPE"] }), /market/);
  S.addAgent(s, tok, { name: "Second", archetype: "trend" });
  S.addAgent(s, tok, { name: "Third", archetype: "grid" });
  assert.deepEqual(s.customs.filter((c) => c.by === tok).map((c) => c.name), ["Second", "Third"]);
  assert.ok(!(a.id in s.round.runs), "built agents wait for the next round");
  S.advance(s, tape, s.round.end + 1);
  assert.ok("Third" === s.round.runs[s.customs.at(-1)!.id]?.spec.name, "and then they are in it");
  // The view never leaks builders' tokens.
  const v = S.view(s, tape, s.round.start + 1000, tok);
  assert.ok(!JSON.stringify(v).includes(tok));
  assert.ok(v.agents.some((x) => x.mine));
});

test("service: a dead heat splits the payout instead of going to the first name in the alphabet", async () => {
  const S = await import("../lib/arena/service.ts");
  // A flat tape: nobody who trades can beat the agents that stay in cash (fees), so several tie at $10,000.
  const flat = tapeOf(asset("BTC", Array(300).fill(40_000)), asset("ETH", Array(300).fill(2_000)), asset("SOL", Array(300).fill(150)), asset("PAXG", Array(300).fill(2_400), "gold"));
  const s = S.initial(T0);
  const tok = "token-cccccccccccccccccccccccc";
  const sh = S.placeBet(s, tok, "Sam", "vol-hunter", 100, T0 + 1000);
  for (let t = T0 + E.STEP_MS; t < s.round.end; t += E.STEP_MS) S.advance(s, flat, t);
  const st = E.standings(s.round, flat);
  const tied = st.filter((x) => Math.abs(x.equity - st[0]!.equity) < 0.005);
  assert.ok(tied.length > 1 && tied.some((x) => x.id === "vol-hunter"), "Vol Hunter never trades on a flat tape: it is in the tie");
  const before = s.bettors[tok]!.points;
  S.advance(s, flat, s.round.end + 1);
  assert.equal(s.bettors[tok]!.points - before, Math.floor(sh / tied.length));
  assert.equal(s.history[0]!.tied?.length, tied.length);
  assert.match(s.history[0]!.name, /tie/);
});


test("props: 'in profit?' markets per agent pay YES or NO on final equity; the simulation prices them", async () => {
  const S = await import("../lib/arena/service.ts");
  // Everything rises steadily: buy and hold ends in profit; an agent that never trades ends exactly flat (NO).
  const up = (p0: number) => Array.from({ length: 400 }, (_, i) => p0 * Math.exp(0.0006 * i));
  const tape = tapeOf(asset("BTC", up(40_000)), asset("ETH", up(2_000)), asset("SOL", up(150)), asset("PAXG", up(2_400), "gold"));
  const s = S.initial(T0);
  const tok = "token-dddddddddddddddddddddddd";
  const yes = S.placeBet(s, tok, "Sam", "diamond-hands", 100, T0 + 1000, "profit");
  const no = S.placeBet(s, tok, "Sam", "steam-chaser", 100, T0 + 1000, "loss");
  assert.ok(yes > 100 && no > 100, "both opened at 50%: about 2 shares a point");
  assert.ok(M.prices(s.props!["diamond-hands"]!).yes! > 0.5);
  // The tape advances a minute per step (a frozen tape never makes anyone money).
  const at = (k: number): C.Tape => ({ at: T0, assets: Object.fromEntries(Object.entries(tape.assets).map(([id, a]) => [id, { ...a, px: a.px.slice(0, 200 + k), t: a.t.slice(0, 200 + k) }])) });
  let k = 0;
  for (let t = T0 + E.STEP_MS; t < s.round.end; t += E.STEP_MS) S.advance(s, at(++k), t);
  const last = at(k);
  assert.ok(s.propFair!["diamond-hands"]! > 0.5, "the simulation agrees a long book in a rising market ends up");
  const st = E.standings(s.round, last);
  assert.ok(st.find((x) => x.id === "diamond-hands")!.equity > C.START_CASH);
  assert.equal(st.find((x) => x.id === "steam-chaser")!.equity, C.START_CASH, "no prediction contracts on this tape: it never trades");
  const before = s.bettors[tok]!.points;
  S.advance(s, last, s.round.end + 1);
  // Both props came true; the win market paid nothing (no win bets).
  assert.equal(s.bettors[tok]!.points - before, Math.floor(yes + no));
  assert.deepEqual(Object.keys(s.props!).sort(), Object.keys(s.round.runs).sort(), "new round, fresh props for everyone");
});

test("season: careers add up across rounds, ties split wins, the monkey is the baseline, forecasts are scored", async () => {
  const Z = await import("../lib/arena/season.ts");
  // Brier and log loss on known numbers.
  assert.ok(Math.abs(Z.brier({ a: 1, b: 0 }, ["a", "b"], ["a"])) < 1e-12, "a certain, right forecast scores 0");
  assert.ok(Math.abs(Z.brier({ a: 0, b: 1 }, ["a", "b"], ["a"]) - 2) < 1e-12, "a certain, wrong forecast scores 2");
  assert.ok(Math.abs(Z.brier({ a: 0.5, b: 0.5 }, ["a", "b"], ["a", "b"])) < 1e-12, "even odds on a dead heat are perfect");
  assert.ok(Math.abs(Z.logLoss({ a: 0.25, b: 0.75 }, ["a", "b"], ["a"]) + Math.log(0.25)) < 1e-12);
  assert.ok(Z.logLoss({ a: 0, b: 1 }, ["a", "b"], ["a"]) <= -Math.log(1e-4) + 1e-9, "a miss is floored, not infinite");
  // Prices for agents that did not run are ignored (renormalised over the ones that did).
  assert.ok(Math.abs(Z.brier({ a: 0.4, b: 0.4, gone: 0.2 }, ["a", "b"], ["a"]) - 0.5) < 1e-12);

  const s = Z.newSeason();
  const ag = (id: string, ret: number) => ({ id, name: id.toUpperCase(), color: "#fff", ret });
  Z.recordRound(s, { id: 1, agents: [ag("x", 0.02), ag("chaos-monkey", 0.01), ag("y", -0.01)], winners: ["x"] }, { x: 0.6, "chaos-monkey": 0.2, y: 0.2 }, { x: 0.2, "chaos-monkey": 0.4, y: 0.4 });
  Z.recordRound(s, { id: 2, agents: [ag("x", 0), ag("chaos-monkey", -0.01), ag("y", 0)], winners: ["x", "y"] }, null, null);
  const rows = Z.careerRows(s);
  const x = rows.find((r) => r.id === "x")!;
  const y = rows.find((r) => r.id === "y")!;
  assert.equal(rows[0]!.id, "x", "most wins first");
  assert.equal(x.rounds, 2);
  assert.equal(x.wins, 1.5, "an outright win plus half of a dead heat");
  assert.equal(y.wins, 0.5);
  assert.ok(Math.abs(x.meanRet - 0.01) < 1e-12);
  assert.ok(Math.abs(x.sdRet! - Math.sqrt(2) * 0.01) < 1e-12, "sample sd of 0.02 and 0");
  assert.equal(x.t, null, "no t-stat under five rounds");
  assert.equal(x.beatMonkey, 1, "beat the monkey both rounds");
  assert.equal(y.beatMonkey, 0.5);
  assert.equal(rows.find((r) => r.id === "chaos-monkey")!.beatMonkey, null, "the monkey is not measured against itself");
  // Only the round with both forecasts counts: the market had x at 0.6, the simulation at 0.2.
  const c = Z.calibView(s.calib);
  assert.equal(c.rounds, 1);
  assert.ok(Math.abs(c.market.brier! - (0.4 ** 2 + 0.2 ** 2 + 0.2 ** 2)) < 1e-12);
  assert.ok(c.fair.brier! > c.market.brier!);
  assert.equal(c.market.top, 1);
  assert.equal(c.fair.top, 0, "the simulation's favourites (a tie between the monkey and y) both lost");
  assert.equal(c.leader, null, "no verdict under five rounds");
  // Level favourites: a uniform forecast's "favourite" is a random pick; a forecast that named exactly the tied winners scores 1.
  const t = Z.newSeason();
  const five = ["a", "b", "c", "d", "e"].map((id) => ag(id, 0));
  Z.recordRound(t, { id: 1, agents: five, winners: ["a", "b"] }, Object.fromEntries(five.map((a) => [a.id, 0.2])), { a: 0.5, b: 0.5 });
  assert.ok(Math.abs(Z.calibView(t.calib).market.top! - 2 / 5) < 1e-12);
  assert.equal(Z.calibView(t.calib).fair.top, 1);
  assert.ok(Math.abs(Z.calibView(t.calib).fair.brier!) < 1e-12, "half and half on a two-way dead heat is a perfect forecast");
  for (let i = 3; i < 8; i++) Z.recordRound(s, { id: i, agents: [ag("x", 0.01 * i), ag("y", 0)], winners: ["x"] }, { x: 0.7, y: 0.3 }, { x: 0.5, y: 0.5 });
  assert.equal(Z.calibView(s.calib).leader, "market");
  assert.ok(Z.careerRows(s).find((r) => r.id === "x")!.t! > 0);
  // The record stays small: the careers gone longest are forgotten first.
  for (let i = 0; i < Z.MAX_CAREERS + 5; i++) Z.recordRound(s, { id: 100 + i, agents: [ag(`u${i}`, 0)], winners: [`u${i}`] }, null, null);
  assert.equal(Object.keys(s.careers).length, Z.MAX_CAREERS);
  assert.ok(!("x" in s.careers) && `u${Z.MAX_CAREERS + 4}` in s.careers);
});

test("service: settling a round writes the season, with both forecasts taken when betting closed", async () => {
  const S = await import("../lib/arena/service.ts");
  const tape = tapeOf(asset("BTC", walk(400, 0.0005, 0.002, 7, 40_000)), asset("ETH", walk(400, -0.0003, 0.003, 8, 2_000)), asset("SOL", walk(400, 0.0002, 0.004, 9, 150)), asset("PAXG", walk(400, 0, 0.0005, 10, 2_400), "gold"));
  const s = S.initial(T0);
  for (let t = T0 + E.STEP_MS; t < s.round.end; t += E.STEP_MS) S.advance(s, tape, t);
  assert.ok(s.closedAt && s.closedFair, "both forecasts are frozen when betting closes");
  const ids = Object.keys(s.round.runs);
  S.advance(s, tape, s.round.end + 1);
  assert.equal(s.closedFair, null, "and cleared for the next round");
  const v = S.view(s, tape, s.round.start, null);
  assert.equal(v.season.agents.length, ids.length);
  assert.equal(v.season.agents.reduce((a, r) => a + r.wins, 0), 1, "one round, one win shared out");
  assert.equal(v.season.calib.rounds, 1);
  assert.ok(v.season.calib.market.brier! >= 0 && v.season.calib.fair.brier! >= 0);
});

test("diversity: correlations, effective number of strategies, closest twins and the equal-weight blend", () => {
  assert.ok(Math.abs(C.corr([1, 2, 3, 4], [2, 4, 6, 8])! - 1) < 1e-12);
  assert.ok(Math.abs(C.corr([1, 2, 3, 4], [8, 6, 4, 2])! + 1) < 1e-12);
  assert.equal(C.corr([1, 1, 1, 1], [1, 2, 3, 4]), null, "a flat series has no correlation");
  // Three copies of one bet count as one strategy; three unrelated ones count as about three.
  const r = C.rng(5);
  const a = Array.from({ length: 4000 }, () => C.gauss(r));
  const b = Array.from({ length: 4000 }, () => C.gauss(r));
  const c = Array.from({ length: 4000 }, () => C.gauss(r));
  assert.ok(Math.abs(C.diversity([a, a, a]).effN! - 1) < 1e-9);
  assert.ok(Math.abs(C.diversity([a, b, c]).effN! - 3) < 0.05);
  const flat = Array(4000).fill(0);
  const d = C.diversity([a, b, flat]);
  assert.equal(d.active, 2, "an agent that never moved is left out");
  assert.equal(d.corr[2]![2], null);
  assert.ok(Math.abs(d.effN! - 2) < 0.05);

  // In a backtest, two agents with the same rule are each other's twin at ρ = 1, and the blend is reported.
  const tape = tapeOf(asset("BTC", walk(700, 0.0004, 0.004, 11, 40_000)), asset("ETH", walk(700, -0.0002, 0.005, 12, 2_000)), asset("SOL", walk(700, 0.0001, 0.006, 13, 150)));
  const specs = [
    { ...spec("trend", ["crypto"]), id: "t1", name: "T1" },
    { ...spec("trend", ["crypto"]), id: "t2", name: "T2" },
    { ...spec("hodl", ["crypto"]), id: "h", name: "H" },
    { ...spec("meanrev", ["crypto"]), id: "m", name: "M" },
  ];
  const bt = E.backtest(specs, tape, { warm: 240, every: 5 });
  const dv = bt.diversity!;
  assert.deepEqual(dv.ids, bt.rows.map((x) => x.id), "the matrix follows the table's order");
  assert.equal(dv.twins.t1?.id, "t2");
  assert.equal(dv.twins.t1?.rho, 1);
  assert.ok(dv.effN! < dv.active, "two clones cannot be two independent strategies");
  assert.ok(dv.blend && Number.isFinite(dv.blend.ret) && dv.blend.maxDd >= 0);
  const i = dv.ids.indexOf("t1");
  assert.ok(dv.corr.every((row, j) => row[i] === dv.corr[i]![j]), "symmetric");
});

test("luck test: random portfolios in the same markets set the bar; Holm's correction for testing many agents", () => {
  const h = E.holm({ a: 0.01, b: 0.04, c: 0.03 });
  assert.ok(Math.abs(h.a! - 0.03) < 1e-12 && Math.abs(h.c! - 0.06) < 1e-12 && Math.abs(h.b! - 0.06) < 1e-12, "step-down, kept in order");
  assert.equal(E.holm({ x: 0.9, y: 0.8 }).x, 1, "capped at 1");

  // A steady climb: holding all three coins at full size beats random positions in them (some short, most smaller).
  const up = (seed: number, p0: number) => walk(700, 0.0015, 0.0008, seed, p0);
  const tape = tapeOf(asset("BTC", up(21, 40_000)), asset("ETH", up(22, 2_000)), asset("SOL", up(23, 150)));
  const specs = [
    { ...spec("hodl", ["crypto"]), id: "h", name: "H" },
    { ...spec("breakout", ["crypto"]), id: "b", name: "B" },
  ];
  const bt = E.backtest(specs, tape, { warm: 240, every: 5 });
  const luck = E.luckTest(bt.rows, specs, tape, { warm: 240, every: 5, n: 40 });
  assert.equal(luck.h!.n, 40);
  assert.ok(luck.h!.p < 0.05, `holding a rally beats random darts (p = ${luck.h!.p})`);
  assert.ok(Math.abs(luck.h!.median) < Math.abs(bt.rows.find((r) => r.id === "h")!.stats.ret) / 2, "darts are long or short at random, so their median is near flat");
  assert.ok(luck.h!.median < bt.rows.find((r) => r.id === "h")!.stats.ret);
  assert.ok(luck.h!.p90 >= luck.h!.median);
  assert.deepEqual(E.luckTest(bt.rows, specs, tape, { warm: 240, every: 5, n: 40 }), luck, "seeded: the same day gives the same verdict");
  for (const l of Object.values(luck)) assert.ok(l.p > 0 && l.p <= 1, "p is never 0: (1 + k) / (1 + n)");
  // An agent that never traded is not tested.
  const idle = E.luckTest([{ ...bt.rows[0]!, id: "z", stats: { ...bt.rows[0]!.stats, trades: 0 } }], [{ ...spec("hodl", ["crypto"]), id: "z" }], tape, { n: 5 });
  assert.deepEqual(idle, {});
});

test("sweep: a 5 x 5 grid of the first two knobs, the chosen settings placed on it, ranked against it", () => {
  assert.deepEqual(E.axisValues(10, 50, 5, 5), [10, 20, 30, 40, 50]);
  assert.deepEqual(E.axisValues(1, 3, 1, 5), [1, 2, 3], "snapped to the step and de-duplicated");
  assert.deepEqual(E.axisValues(0.5, 1, 0.25, 3), [0.5, 0.75, 1]);
  const tape = tapeOf(asset("BTC", chop(700, 0.02, 31)), asset("ETH", chop(700, 0.015, 32)));
  const info = ARCHETYPES.meanrev;
  const [k1, k2] = Object.keys(info.params);
  const xs = E.axisValues(info.params[k1!]!.min, info.params[k1!]!.max, info.params[k1!]!.step, 5);
  const ys = E.axisValues(info.params[k2!]!.min, info.params[k2!]!.max, info.params[k2!]!.step, 5);
  const s = { ...spec("meanrev", ["crypto"]), params: { [k1!]: xs[1]!, [k2!]: ys[3]! } };
  const sw = E.sweep(s, tape, { warm: 240, every: 5, k: 5 })!;
  assert.equal(sw.axes.length, 2);
  assert.equal(sw.grid.length, xs.length);
  assert.ok(sw.grid.every((row) => row.length === ys.length));
  assert.deepEqual(sw.near, [1, 3]);
  assert.ok(Math.abs(sw.grid[1]![3]! - sw.chosen.ret) < 1e-4, "settings on the grid replay to the same result as their cell");
  assert.ok(sw.rank >= 1 && sw.rank <= sw.cells);
  assert.equal(sw.best.ret, Math.max(...sw.grid.flat()));
  assert.equal(sw.best.trades, sw.trades[sw.best.at[0]]![sw.best.at[1]]);
  assert.ok(sw.trades.flat().every((n, i) => n > 0 || sw.grid.flat()[i] === 0), "a cell that never traded ends exactly flat");
  assert.ok(sw.profitable >= 0 && sw.profitable <= 1);
  assert.equal(sw.cells, xs.length * ys.length);
  assert.equal(E.sweep(spec("hodl", ["crypto"]), tape), null, "nothing to sweep without knobs");
});

test("bet sizing: the LMSR move to a target price in closed form; bet to fair and Kelly", () => {
  // The closed form agrees with the pool's own cost function, for a multi-outcome market and for a binary prop.
  for (const prior of [{ a: 0.12, b: 0.3, c: 0.58 }, { yes: 0.4, no: 0.6 }]) {
    const pool = M.openPool(prior, 600);
    const id = Object.keys(prior)[0]!;
    const p = M.prices(pool)[id]!;
    const m = M.moveTo(p, 0.25 + p / 2, pool.b);
    assert.ok(Math.abs(M.costOf(pool, id, m.shares) - m.points) < 1e-6, "same cost as C(q') − C(q)");
    const after = { ...pool, q: { ...pool.q, [id]: pool.q[id]! + m.shares } };
    assert.ok(Math.abs(M.prices(after)[id]! - (0.25 + p / 2)) < 1e-9, "and it lands exactly on the target");
  }
  assert.deepEqual(M.moveTo(0.3, 0.2, 600), { points: 0, shares: 0 }, "never sells");

  assert.equal(M.sizeBet(0.3, 0.3, 600, 1000), null, "no edge, no bet");
  assert.equal(M.sizeBet(0.3, 0.25, 600, 1000), null);
  const s = M.sizeBet(0.1, 0.2, 600, 1000)!;
  assert.ok(Math.abs(s.fair.to - 0.2) < 1e-9, "with room in the bankroll, bet until the price is fair");
  assert.ok(Math.abs(s.fair.points - 600 * Math.log(0.9 / 0.8)) < 1e-9);
  assert.ok(s.fair.ev > 0 && s.kelly.ev > 0 && s.kelly.ev <= s.fair.ev + 1e-9, "fair maximises expected points");
  assert.ok(s.kelly.points > 0 && s.kelly.points < s.fair.points, "Kelly bets less");
  // Kelly is the growth optimum: nudging its target either way lowers expected log bankroll.
  const growth = (t: number) => {
    const m = M.moveTo(0.1, t, 600);
    return 0.2 * Math.log(1000 - m.points + m.shares) + 0.8 * Math.log(1000 - m.points);
  };
  assert.ok(growth(s.kelly.to) >= growth(s.kelly.to - 0.005) && growth(s.kelly.to) >= growth(s.kelly.to + 0.005));
  // A small bankroll caps the "to fair" bet at what it can afford, and Kelly shrinks with it.
  const poor = M.sizeBet(0.1, 0.6, 600, 50)!;
  assert.ok(poor.fair.points <= 50 + 1e-9 && poor.fair.to < 0.6);
  assert.ok(poor.kelly.points < poor.fair.points);
});

test("cash out: selling back refunds exactly what a bet cost at the same prices; the crowd's move is the profit or loss", async () => {
  // Market level: LMSR is path independent, so buy then sell at once is a round trip to the same pool.
  const pool = M.openPool({ a: 0.2, b: 0.3, c: 0.5 }, 600);
  const q0 = { ...pool.q };
  const s1 = M.buy(pool, "a", 120);
  assert.ok(Math.abs(M.sellValue(pool, "a", s1) - 120) < 1e-6);
  assert.ok(Math.abs(M.sell(pool, "a", s1) - 120) < 1e-6);
  for (const k of Object.keys(q0)) assert.ok(Math.abs(pool.q[k]! - q0[k]!) < 1e-9, "pool back where it was");
  // If others push the price up in between, the seller makes points; if they push it down, the seller loses some.
  const s2 = M.buy(pool, "a", 100);
  M.buy(pool, "a", 300);
  assert.ok(M.sellValue(pool, "a", s2) > 100, "price went up: cash out for a profit");
  const s3 = M.buy(pool, "b", 100);
  M.buy(pool, "c", 400);
  assert.ok(M.sellValue(pool, "b", s3) < 100, "price went down: cash out for less");
  assert.equal(M.sellValue(pool, "nobody", 10), 0);
  assert.equal(M.sell(pool, "a", 0), 0);

  // Service level: winner and prop holdings, whole points, only while betting is open.
  const S = await import("../lib/arena/service.ts");
  const s = S.initial(T0);
  const tok = "token-cashout-aaaaaaaaaaaaaaaa";
  S.placeBet(s, tok, "Sam", "trend-rider", 100, T0 + 1000);
  S.placeBet(s, tok, "Sam", "trend-rider", 50, T0 + 1000, "profit");
  const b = s.bettors[tok]!;
  assert.equal(b.points, S.START_POINTS - 150);
  const vals = S.cashValues(s, b);
  assert.ok(vals["trend-rider"]! >= 99 && vals["trend-rider"]! <= 100, `floor of an exact refund: ${vals["trend-rider"]}`);
  assert.ok(vals["py:trend-rider"]! >= 49 && vals["py:trend-rider"]! <= 50);
  assert.throws(() => S.cashOut(s, tok, "rubber-band", T0 + 2000), /no shares/);
  assert.throws(() => S.cashOut(s, "token-nobody-bbbbbbbbbbbbbbbbb", "trend-rider", T0 + 2000), /no bets/);
  assert.throws(() => S.cashOut(s, tok, "trend-rider", s.round.end - 60_000), /closed/);
  const got = S.cashOut(s, tok, "trend-rider", T0 + 2000);
  assert.equal(got, vals["trend-rider"]);
  assert.equal(b.points, S.START_POINTS - 150 + got);
  assert.equal(b.shares["trend-rider"], undefined, "holding is gone");
  assert.throws(() => S.cashOut(s, tok, "trend-rider", T0 + 2000), /no shares/, "and cannot be sold twice");
  const prop = S.cashOut(s, tok, "py:trend-rider", T0 + 2000);
  assert.equal(b.points, S.START_POINTS - 150 + got + prop);
  assert.ok(b.points <= S.START_POINTS, "a round trip never mints points");
});

test("leagues: codes without look-alikes; separate pools, members, stakes and seasons from the public arena", async () => {
  const S = await import("../lib/arena/service.ts");
  for (let i = 0; i < 200; i++) assert.match(S.newCode(), /^[A-HJ-KMNP-Z2-9]{5}$/, "no 0, O, 1, I or L");
  // Every symbol is reachable and the draw is not lopsided (rejection sampling above 248).
  const seen = new Map<string, number>();
  for (let i = 0; i < 3000; i++) for (const c of S.newCode()) seen.set(c, (seen.get(c) ?? 0) + 1);
  assert.equal(seen.size, 31);
  const counts = [...seen.values()];
  assert.ok(Math.max(...counts) / Math.min(...counts) < 1.6, "roughly uniform");
  assert.equal(S.cleanCode("ab-c d2"), "ABCD2", "spaces and dashes as typed are fine");
  assert.equal(S.cleanCode("ABC2"), "", "too short");
  assert.equal(S.cleanCode("abcd2"), "ABCD2");
  assert.equal(S.cleanCode("ABCO2"), "", "an O can never be in a code");
  assert.equal(S.cleanCode(null), null, "no code means the public arena");

  const owner = "token-league-owner-aaaaaaaaaaaa";
  const friend = "token-league-friend-bbbbbbbbbbb";
  assert.throws(() => S.makeLeague(owner, { name: "x" }, T0, "ABCDE"), /name/);
  assert.throws(() => S.makeLeague(owner, { name: "Crew", start: 50 }, T0, "ABCDE"), /100 to 10,000/);
  assert.throws(() => S.makeLeague("short", { name: "Crew" }, T0, "ABCDE"), /arena page/);
  const lg = S.makeLeague(owner, { name: "  Sunday   crew!! ", start: 5000 }, T0, "ABCDE");
  assert.equal(lg.league!.name, "Sunday crew!!");
  const pub = S.initial(T0);
  S.placeBet(lg, friend, "Alex", "trend-rider", 400, T0 + 1000);
  S.placeBet(pub, friend, "Alex", "trend-rider", 400, T0 + 1000);
  assert.equal(lg.bettors[friend]!.points, 5000 - 400, "the league's own starting stake");
  assert.equal(pub.bettors[friend]!.points, S.START_POINTS - 400);
  S.placeBet(lg, owner, "Sam", "rubber-band", 2000, T0 + 1000);
  assert.ok(M.prices(lg.pool)["rubber-band"]! > M.prices(pub.pool)["rubber-band"]!, "only the league's price moved");
  assert.equal(pub.bettors[owner], undefined, "membership is per league");
  // No Claude in leagues, whatever the key says.
  assert.ok(!Object.keys(lg.round.runs).includes("claude"));
  // The view carries the league header, the owner flag and the member table.
  const tape = tapeOf(asset("BTC", walk(400, 0.001, 0.002, 41, 40_000)), asset("ETH", walk(400, 0, 0.003, 42, 2_000)));
  const v = S.view(lg, tape, T0 + 2000, owner);
  assert.equal(v.league!.code, "ABCDE");
  assert.equal(v.league!.mine, true);
  assert.equal(S.view(lg, tape, T0 + 2000, friend).league!.mine, false);
  assert.equal(v.league!.members, 2);
  assert.equal(S.view(pub, tape, T0 + 2000, owner).league, null);
  // Settling a league round counts rounds played and tops members up to a fifth of the stake.
  for (let t = T0 + E.STEP_MS; t < lg.round.end; t += E.STEP_MS) S.advance(lg, tape, t);
  lg.bettors[owner]!.points = 3;
  S.advance(lg, tape, lg.round.end + 1);
  assert.equal(lg.bettors[owner]!.played, 1);
  assert.ok(lg.bettors[owner]!.points >= 1000, "bailout is start / 5 in a league");
  assert.equal(lg.round.id, 2);
  assert.equal(pub.round.id, 1, "and the public arena kept its own clock");
});

test("leagues: create, find by code and refuse unknown codes through the store", async () => {
  const S = await import("../lib/arena/service.ts");
  const owner = "token-league-store-cccccccccccc";
  const { league } = await S.arenaLeague(owner, { name: "Test crew", start: 2000 });
  assert.match(league!.code, /^[A-HJ-KMNP-Z2-9]{5}$/);
  await assert.rejects(() => S.arenaBet(owner, "Sam", "trend-rider", 10, "win", "ZZZZZ"), /No league ZZZZZ/);
  await assert.rejects(() => S.arenaBet(owner, "Sam", "trend-rider", 10, "win", "OOPS1"), /not a league code/);
});
