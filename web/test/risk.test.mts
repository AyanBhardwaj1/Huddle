// Risk: slip payouts per scenario, VaR/ES, and the market maker's book (docs/prd/05-risk.md).
import { test } from "node:test";
import assert from "node:assert/strict";
import * as R from "../lib/arena/risk.ts";
import * as M from "../lib/arena/market.ts";
import * as P from "../lib/arena/practice.ts";

const tape = P.synthTape(5, 300);
const holders: M.Holder[] = [
  { id: "a", equity: 10_000, weights: { BTC: 1 } },
  { id: "b", equity: 10_010, weights: { ETH: -0.5, SOL: 0.5 } },
  { id: "c", equity: 10_000, weights: {} },
  { id: "d", equity: 9_990, weights: { PAXG: 1 } },
];

test("risk: the scenario loop reproduces the fair odds exactly", () => {
  const sim = M.simulate(holders, tape, 10, 2000, 7);
  let wins = { a: 0, b: 0, c: 0, d: 0 } as Record<string, number>;
  M.eachScenario(holders, tape, 10, 2000, 7, (eq) => {
    const top = Math.max(...eq);
    const who = holders.filter((_, j) => Math.abs(eq[j]! - top) <= 1e-9);
    for (const h of who) wins[h.id]! += 1 / who.length;
  });
  for (const h of holders) assert.ok(Math.abs((wins[h.id]! + 0.5) / (2000 + 2) - sim.win[h.id]!) < 1e-12, h.id);
});

test("risk: slips settle like the round: one bet is two-point, a win on everyone and a profit+loss pair are riskless", () => {
  const sims = 4000;
  const [one, all, pair, none] = R.payouts(holders, tape, 10, [{ a: 300 }, { a: 100, b: 100, c: 100, d: 100 }, { "py:b": 50, "pn:b": 50 }, {}], sims, 3, 10_000);
  const sim = M.simulate(holders, tape, 10, sims, 3);
  // One win bet: pays 300 or 0, with a's win probability (up to the fair odds' smoothing).
  assert.deepEqual([...new Set(one!)].sort((x, y) => x - y), [0, 300]);
  const pa = one!.filter((x) => x > 0).length / sims;
  assert.ok(Math.abs(pa - sim.win.a!) < 0.002, `${pa} vs ${sim.win.a}`);
  for (const x of all!) assert.ok(Math.abs(x - 100) < 1e-9, "a win on every agent always pays one share's worth");
  for (const x of pair!) assert.equal(x, 50);
  for (const x of none!) assert.equal(x, 0);
  // A dead heat splits: two agents in cash at the same equity share the win.
  assert.equal(R.slipPayout({ c: 90 }, ["a", "c", "e"], [9_000, 10_000, 10_000.001], 10_000), 45);
  assert.equal(R.slipPayout({ "py:c": 10, "pn:a": 7 }, ["a", "c"], [9_000, 10_000.01], 10_000), 17);
});

test("risk: VaR and ES on known distributions", () => {
  // 100 futures: 90 pay 200, 10 pay nothing. Basis 150: worst 5% all pay 0 → VaR = ES = 150.
  const r = R.riskOf([...Array(90).fill(200), ...Array(10).fill(0)], 150);
  assert.equal(r.var95, 150);
  assert.equal(r.es95, 150);
  assert.equal(r.pZero, 0.1);
  assert.equal(r.pBelow, 0.1);
  assert.equal(r.ev, 180);
  assert.deepEqual(r.shape.map((b) => [b.lo, b.p]), [[-150, 0.1], [50, 0.9]]);
  // 3 of 100 pay nothing: VaR at the 5th worst future is 150 − 200 → 0, but ES averages the 0s in: 150·3/5 − 50·2/5.
  const t = R.riskOf([...Array(97).fill(200), ...Array(3).fill(0)], 150);
  assert.equal(t.var95, 0);
  assert.ok(Math.abs(t.es95 - (150 - (2 * 200) / 5)) < 1e-9, `${t.es95}`);
  assert.ok(t.es95 >= t.var95);
  // Continuous: uniform 0..999, basis 500 → VaR ≈ 500 − 49, ES ≈ 500 − 24.5; ten bins.
  const u = R.riskOf(Array.from({ length: 1000 }, (_, i) => i), 500);
  assert.equal(u.var95, 451);
  assert.ok(Math.abs(u.es95 - 475.5) < 1e-9);
  assert.equal(u.shape.length, 10);
  assert.ok(Math.abs(u.shape.reduce((a, b) => a + b.p, 0) - 1) < 1e-9);
  assert.deepEqual(u.q.map(Math.round), [50, 250, 500, 749, 949]);
  assert.equal(R.riskOf([], 0).n, 0);
});

test("risk: the house book matches the LMSR cost difference and never loses more than b ln N", () => {
  const ids = ["a", "b", "c", "d", "e"];
  const even = Object.fromEntries(ids.map((id) => [id, 1 / ids.length]));
  const pool = M.openPool(even, 600);
  const fresh = R.houseBook(pool, even, even);
  assert.ok(Math.abs(fresh.worst) < 1e-9 && Math.abs(fresh.collected) < 1e-9);
  let paid = 0;
  const sold: Record<string, number> = {};
  const r = (() => { let x = 9; return () => ((x = (x * 16807) % 2147483647) / 2147483647); })();
  for (let i = 0; i < 300; i++) {
    const id = ids[Math.floor(r() * (i < 200 ? 2 : 5))]!;
    const pts = 5 + Math.floor(r() * 200);
    sold[id] = (sold[id] ?? 0) + M.buy(pool, id, pts);
    paid += pts;
  }
  const h = R.houseBook(pool, even, { a: 0.5, b: 0.3, c: 0.1, d: 0.05, e: 0.05 });
  assert.ok(Math.abs(h.collected - paid) < 0.01, `collected ${h.collected} vs paid ${paid}`);
  for (const id of ids) assert.ok(Math.abs(h.ifWins[id]! - (h.collected - (sold[id] ?? 0))) < 1e-6, id);
  assert.ok(h.worst >= -h.bound - 1e-9, `${h.worst} vs −${h.bound}`);
  assert.ok(Math.abs(h.bound - 600 * Math.log(5)) < 1e-9);
  assert.equal(h.worstId, Object.entries(h.ifWins).sort((x, y) => x[1] - y[1])[0]![0]);
  // Pushed all the way onto one outcome, the loss approaches the bound and stops there.
  const one = M.openPool(even, 600);
  let got = 0;
  for (let i = 0; i < 50; i++) got += M.buy(one, "a", 400);
  const w = R.houseBook(one, even, even);
  assert.ok(w.ifWins.a! < -0.95 * w.bound && w.ifWins.a! >= -w.bound - 1e-9);
  assert.ok(got > 0);
});

test("risk: the service's what-if adds the routed shares the bet then gets", async () => {
  const S = await import("../lib/arena/service.ts");
  const T0 = Date.UTC(2026, 11, 31, 20);
  const s = S.makeLeague("token-risk-owner-aaaaaaaaaaaaaaaa", { name: "Risk", start: 2000 }, T0, "RISKY");
  const tok = "token-risk-member-bbbbbbbbbbbbbbbb";
  const t = P.synthTape(9, 400);
  S.advance(s, t, T0 + 1000);
  const ids = Object.keys(s.pool.q);
  S.placeBet(s, tok, "Rae", ids[0], 120, T0 + 2000);
  S.placeBet(s, tok, "Rae", ids[1], 80, T0 + 2000, "profit");
  const b = s.bettors[tok]!;
  const slip = { ...b.shares };
  const basis = Object.values(S.cashValues(s, b)).reduce((a, x) => a + x, 0);
  const shares = M.sharesFor(s.pool, ids[2]!, 50);
  const r = S.slipRisk(s, t, T0 + 3000, slip, basis, { key: ids[2]!, shares, points: 50 });
  assert.ok(r.before.basis === basis && r.after!.basis === basis + 50);
  assert.ok(r.after!.ev > r.before.ev, "more shares, more expected payout");
  const got = S.placeBet(s, tok, "Rae", ids[2], 50, T0 + 3000);
  assert.ok(Math.abs(got - shares) < 1e-6, "the dry run matches the fill");
  // Same round and step: the same futures, so the report is stable between polls.
  assert.deepEqual(S.slipRisk(s, t, T0 + 3000, slip, basis).before, S.slipRisk(s, t, T0 + 3000, slip, basis).before);
  const v = S.view(s, t, T0 + 3000, tok);
  assert.equal(v.house.collected, Math.round(120 + 50), "the winner market collected both win bets");
  assert.ok(v.house.worst >= -v.house.bound);
});

test("market: shares for points are exact at any price (longshots were short-changed by a bounded search)", () => {
  const ids = ["a", "b", "c"];
  for (const [prior, pts] of [[{ a: 0.98, b: 0.01, c: 0.01 }, 100], [{ a: 0.5, b: 0.25, c: 0.25 }, 50], [{ a: 1 - 2e-12, b: 1e-12, c: 1e-12 }, 133], [{ a: 0.4, b: 0.3, c: 0.3 }, 1e6]] as const) {
    const pool = M.openPool(prior as Record<string, number>, 600);
    for (const id of ids) {
      const sh = M.sharesFor(pool, id, pts);
      assert.ok(Number.isFinite(sh) && sh > 0, `${id} ${pts}`);
      const c = M.costOf(pool, id, sh);
      assert.ok(Math.abs(c / pts - 1) < 1e-9, `${id} at ${(prior as Record<string, number>)[id]}: ${pts} points bought shares costing ${c}`);
    }
  }
  // A small bet on a 1% longshot: 10 points buy 600 ln(1 + (e^(10/600) − 1) / 0.01) ≈ 590 shares. The old search
  // stopped at 50 shares a point plus 10 (510), so it charged 10 points for 510 shares.
  const p = M.openPool({ a: 0.98, b: 0.01, c: 0.01 }, 600);
  const exact = 600 * Math.log(1 + Math.expm1(10 / 600) / 0.01);
  assert.ok(Math.abs(M.sharesFor(p, "b", 10) - exact) < 1e-6 && exact > 580);
  assert.equal(M.sharesFor(p, "zz", 100), 0);
  assert.equal(M.sharesFor(p, "a", 0), 0);
});
