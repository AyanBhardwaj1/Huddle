// The practice arena: compact tapes, bar-by-bar replay, settlement, the crowd, determinism (docs/prd/04-offline.md).
import { test } from "node:test";
import assert from "node:assert/strict";
import * as P from "../lib/arena/practice.ts";
import { rets, sd } from "../lib/arena/core.ts";

test("practice: compact tapes round-trip, and synthetic days have the volatility they were built with", () => {
  const t = P.synthTape(42, 400);
  const c = P.compact(t);
  assert.ok(P.isCompact(c));
  assert.ok(P.isCompact(JSON.parse(JSON.stringify(c))));
  const back = P.expand(c);
  for (const id of Object.keys(t.assets)) {
    assert.deepEqual(back.assets[id]!.t, t.assets[id]!.t);
    back.assets[id]!.px.forEach((x, i) => assert.ok(Math.abs(x / t.assets[id]!.px[i]! - 1) < 1e-6));
  }
  assert.ok(JSON.stringify(c).length < JSON.stringify(t).length * 0.6, "compact is smaller");
  assert.ok(!P.isCompact({ v: 1, at: 0, assets: [{ id: "X", t0: 0, px: [1, -2] }] }), "rejects bad prices");
  // Per-minute vol close to what was asked for (BTC 0.0011, gold 0.00025), and the same seed gives the same day.
  const big = P.synthTape(7, 3000);
  const v = (id: string) => sd(rets(big.assets[id]!.px));
  assert.ok(Math.abs(v("BTC") / 0.0011 - 1) < 0.25, `BTC vol ${v("BTC")}`);
  assert.ok(Math.abs(v("PAXG") / 0.00025 - 1) < 0.25, `gold vol ${v("PAXG")}`);
  assert.deepEqual(P.synthTape(7, 50), P.synthTape(7, 50));
  assert.notDeepEqual(P.synthTape(7, 50), P.synthTape(8, 50));
});

test("practice: the view at a bar never shows a later price", () => {
  const t = P.synthTape(3, 300);
  const v = P.viewAt(t, 150);
  for (const a of Object.values(v.assets)) {
    assert.equal(a.px.length, 151);
    assert.equal(a.t.at(-1), P.timeAt(t, 150));
  }
  assert.equal(P.barsOf(t), 300);
});

test("practice: rounds play bar by bar, close, settle on their last bar, pay the winner's shares, and wrap the tape", () => {
  const t = P.synthTape(11, P.WARM + 40);
  const p = P.newPractice(t, 5, "synthetic", 15);
  assert.equal(p.points, P.PRACTICE_START);
  const ids = Object.keys(p.pool.q);
  assert.ok(ids.length >= 8);
  assert.ok(!ids.includes("steam-chaser"), "no prediction markets on this tape, so no Steam Chaser");
  assert.ok(Math.abs(Object.values(p.odds).reduce((a, x) => a + x, 0) - 1) < 1e-9);
  const pick = ids[0]!;
  const sh = P.bet(p, pick, 100);
  assert.ok(sh > 100, "shares at a price under 1");
  assert.equal(p.points, 900);
  assert.equal(p.spent, 100);
  // Cash-out of a slice: buy a second agent and sell it straight back for a little under the price paid.
  P.bet(p, ids[1]!, 50);
  const back = P.cashOut(p, ids[1]!);
  assert.ok(back <= 50 && back >= 40, `cashed out ${back}`);
  assert.throws(() => P.bet(p, pick, 10_000), /practice points/);
  assert.throws(() => P.bet(p, "nobody", 10), /No such agent/);
  let settled: P.PracticeResult | null = null;
  let bars = 0;
  while (!settled) {
    settled = P.tick(p, t);
    bars++;
    if (!settled && !P.bettingOpen(p)) assert.throws(() => P.bet(p, pick, 1), /closed/);
    assert.ok(bars <= 15);
  }
  assert.equal(bars, 15, "settles exactly on the round's last bar");
  assert.equal(settled.id, 1);
  assert.equal(settled.spent, 150, "points staked over the round, cashed out or not");
  const expectWon = settled.winner === pick ? Math.floor(sh) : settled.name.includes("tie") ? settled.won : 0;
  assert.equal(settled.won, expectWon);
  assert.equal(p.round.id, 2);
  assert.deepEqual(p.shares, {});
  assert.ok(p.crowd.length === 0 && p.history.length === 1);
  // The crowd moves the market while nobody else is here.
  const before = JSON.stringify(p.pool.q);
  for (let i = 0; i < 5; i++) P.tick(p, t);
  assert.notEqual(JSON.stringify(p.pool.q), before);
  // Round 2 started on bar WARM+15; round 3 would run past the end (WARM+40 bars), so it laps back to WARM.
  while (p.round.id < 3) P.tick(p, t);
  assert.equal(p.laps, 1);
  assert.equal(p.startBar, P.WARM);
  // Nobody goes below the floor.
  assert.ok(p.points >= P.PRACTICE_FLOOR);
});

test("practice: same tape and seed give the same day; a saved state survives JSON and is checked before use", () => {
  const t = P.synthTape(21, P.WARM + 60);
  const run = (seed: number) => {
    const p = P.newPractice(t, seed, "synthetic");
    P.bet(p, Object.keys(p.pool.q)[2]!, 60);
    for (let i = 0; i < 35; i++) P.tick(p, t);
    return p;
  };
  assert.deepEqual(run(9), run(9));
  assert.notDeepEqual(run(9).pool, run(10).pool, "a different crowd");
  const saved = JSON.parse(JSON.stringify(run(9)));
  assert.ok(P.fits(saved, t));
  P.tick(saved, t);
  assert.ok(!P.fits({ ...saved, bar: 99_999 }, t));
  assert.ok(!P.fits(null, t));
  assert.throws(() => P.newPractice(P.synthTape(1, 50), 1, "synthetic"), /Not enough/);
});
