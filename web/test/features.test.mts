// Tests for the Huddle features merged into Live Lines: captions, prior-start LMSR, Gemini mid rule,
// replay questions on a fake clock, pool and head-to-head settlement.
// Run with `npm test` (test/register.mjs resolves the app's "@/..." and extensionless imports).
import { test } from "node:test";
import assert from "node:assert/strict";

// Gemini is unreachable in tests (connection refused right away), so games fall back to their bundled snapshot.
process.env.GEMINI_API_BASE = "http://127.0.0.1:9";
delete process.env.KV_REST_API_URL;
delete process.env.UPSTASH_REDIS_REST_URL;

const realNow = Date.now;
let clock = realNow();
Date.now = () => clock;
const advance = (ms: number) => {
  clock += ms;
};

const { captionLine, money } = await import("../lib/announcer.ts");
const { quoteFromPrices, refForHint, toEvent } = await import("../lib/gemini.ts");
const { settlePool, fillOffer, settlePairs, takerStakeFor } = await import("../lib/modes.ts");
const { buildScorecard } = await import("../lib/scorecard.ts");
const lmsr = await import("../lib/lmsr.ts");
const lobby = await import("../lib/lobby.ts");
const { kioskScreen, kioskTouch } = await import("../lib/kiosk.ts");
const solana = await import("../lib/solana.ts");
const moneyLib = await import("../lib/money.ts");

test("Solana Pay transfer request URL follows the spec; unconfigured solana falls back to demo", async () => {
  const ref = await solana.newReference();
  const url = solana.transferRequestUrl({ recipient: "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin", cents: 500, mint: "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU", reference: ref, message: "Huddle lobby ABCD" });
  const u = new URL(url);
  assert.equal(u.protocol, "solana:");
  assert.equal(u.pathname, "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin");
  assert.equal(u.searchParams.get("amount"), "5");
  assert.equal(u.searchParams.get("spl-token"), "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU");
  assert.equal(u.searchParams.get("reference"), ref);
  assert.equal(u.searchParams.get("label"), "Huddle");
  assert.ok(!url.includes("+"), "spaces are %20");
  assert.equal(solana.transferRequestUrl({ recipient: "x", cents: 1050, mint: "m", reference: "r" }).match(/amount=([^&]+)/)![1], "10.5");
  assert.equal(await solana.isSolanaAddress(ref), true);
  assert.equal(await solana.isSolanaAddress("0xabc"), false);
  // No MONEY_MODE in tests: demo, no problems reported.
  assert.equal(moneyLib.MONEY_MODE, "demo");
  assert.ok(solana.solanaProblems().length >= 2);
});

type L = Awaited<ReturnType<typeof lobby.createLobby>>;
let kioskN = 100;

async function setup(game: string, mode?: "market" | "pool" | "h2h") {
  const kiosk = String(kioskN++);
  const l = await lobby.createLobby(kiosk, game, mode);
  const tokens: string[] = [];
  for (const name of ["Sam", "Alex"]) {
    let t = "";
    await lobby.mutate(l.code, (x, now) => {
      const p = lobby.join(x, name, now);
      t = p.token;
      lobby.creditDeposit(x, p.id, 5000, "demo", `demo-${p.id}`, now);
    });
    tokens.push(t);
  }
  return { code: l.code, kiosk, tokens };
}

const totalMoney = (l: L) => Object.values(l.players).reduce((a, p) => a + p.balance + p.withdrawn, 0) + l.housePnl;
const deposited = (l: L) => Object.values(l.players).reduce((a, p) => a + p.deposited, 0);

// ---------------------------------------------------------------- captions

test("captions: one line per event, numbers only from the event, deterministic", () => {
  const a = captionLine({ type: "result", outcome: "yes", winners: [{ name: "Sam", cents: 320 }] }, "nfl", "x");
  const b = captionLine({ type: "result", outcome: "yes", winners: [{ name: "Sam", cents: 320 }] }, "nfl", "x");
  assert.equal(a, b);
  assert.match(a!, /Sam/);
  assert.match(a!, /\$3\.20/);
  assert.equal(money(500), "$5");
  const start = captionLine({ type: "start", text: "Do the Cowboys convert on 3rd & 3?", yesPct: 53, modelPct: 53, gemini: { label: "Dallas", pct: 79.5 }, lockIn: 15 }, "nfl", "s")!;
  for (const n of start.match(/\d+(\.\d+)?/g) ?? []) assert.ok(["3", "3", "53", "80", "15"].includes(n), `invented number ${n} in "${start}"`);
  const upset = captionLine({ type: "result", outcome: "no", winners: [{ name: "Alex", cents: 900 }], atLockPct: 18 }, "soccer", "u")!;
  assert.match(upset, /18%/);
  // Never nudges anyone to chase losses.
  for (const p of ["nfl", "soccer", "calm"] as const) {
    for (const seed of ["a", "b", "c", "d"]) {
      const lines = [
        captionLine({ type: "result", outcome: "no", winners: [] }, p, seed),
        captionLine({ type: "lock", yesPct: 40 }, p, seed),
        captionLine({ type: "end", leader: { name: "Sam", cents: 250 }, verdict: "The room beat the model by 0.04 tonight" }, p, seed),
      ];
      for (const s of lines) assert.doesNotMatch(s ?? "", /win it back|chase|double down|bet more|cooked/i);
    }
  }
});

test("captions land in the lobby: join, start, lock, result, end", async () => {
  const { code, tokens } = await setup("football");
  await lobby.mutate(code, (l, now) => lobby.openMarket(l, now));
  await lobby.mutate(code, (l, now) => lobby.buy(l, lobby.requirePlayer(l, tokens[0]), "yes", 600, now));
  await lobby.mutate(code, (l) => lobby.lockMarket(l));
  await lobby.mutate(code, (l, now) => lobby.resolveMarket(l, "yes", now));
  await lobby.mutate(code, (l) => lobby.endSession(l));
  const l = (await lobby.getLobby(code))!;
  const v = lobby.publicView(l, null, "http://x");
  const kinds = (l.captions ?? []).map((c) => c.kind);
  for (const k of ["join", "start", "trade", "lock", "result", "end"]) assert.ok(kinds.includes(k), `no ${k} caption in ${kinds}`);
  assert.ok(v.captions.length <= 10);
  assert.ok(v.captions.every((c, i, a) => i === 0 || c.id > a[i - 1].id), "caption ids increase");
  assert.match(v.captions.find((c) => /takes|collects|cashes|pockets/.test(c.text))!.text, /Sam/);
});

// ---------------------------------------------------------------- prior-start LMSR

test("LMSR opens at the model prior and stays consistent", async () => {
  const b = 10;
  for (const p of [0.05, 0.22, 0.5, 0.83, 0.95]) {
    const qy = b * Math.log(p);
    const qn = b * Math.log(1 - p);
    assert.ok(Math.abs(lmsr.priceYes(qy, qn, b) - p) < 1e-12);
    assert.ok(Math.abs(lmsr.cost(qy, qn, b)) < 1e-9, "opening cost is zero");
    const s = lmsr.sharesForSpend("yes", 2, qy, qn, b);
    assert.ok(Math.abs(lmsr.costToBuy("yes", s, qy, qn, b) - 2) < 1e-9);
  }
  const { code } = await setup("football");
  const l = await lobby.mutate(code, (x, now) => lobby.openMarket(x, now));
  const v = lobby.publicView(l, null, "http://x");
  assert.equal(v.market!.yesCents, 5); // question 1 prior 0.05
  assert.equal(v.market!.model, 0.05);
  assert.equal(v.market!.mode, "market");
  assert.equal(v.game!.kind, "clip");
});

// ---------------------------------------------------------------- Gemini

test("Gemini mid rule: mid inside 10 cents, else last trade, else nothing", () => {
  assert.deepEqual(quoteFromPrices({ bestBid: "0.79", bestAsk: "0.80", lastTradePrice: "0.80" }), { prob: 0.795, source: "mid" });
  assert.deepEqual(quoteFromPrices({ bestBid: "0.40", bestAsk: "0.60", lastTradePrice: "0.55" }), { prob: 0.55, source: "last" });
  assert.deepEqual(quoteFromPrices({ bestBid: "0.46", bestAsk: "0.54" }), { prob: 0.5, source: "mid" });
  assert.deepEqual(quoteFromPrices({ bestBid: "0.40", bestAsk: "0.60" }), { prob: null, source: "unavailable" });
  assert.deepEqual(quoteFromPrices({ bestAsk: "0.3" }), { prob: null, source: "unavailable" });
  assert.deepEqual(quoteFromPrices({ bestBid: "1.5", bestAsk: "0.6", lastTradePrice: "0.2" }), { prob: 0.2, source: "last" });
  const ev = toEvent({ ticker: "NFL-2611221800-TEN-DAL-M", title: "Tennessee vs Dallas", contracts: [{ ticker: "DAL", label: "Dallas", prices: { bestBid: "0.79", bestAsk: "0.80" } }] });
  assert.equal(ev.kind, "moneyline");
  const total = toEvent({ ticker: "NFL-2611221800-TEN-DAL-T", contracts: [{ ticker: "O53", label: "More than 53.5 points scored", prices: { bestBid: "0.5", bestAsk: "0.6" } }] });
  const snap = { at: 1, asOf: "t", live: true, ok: true, events: [ev, total] };
  assert.equal(refForHint(snap, { kind: "moneyline" }, "DAL")!.prob, 0.795);
  assert.equal(refForHint(snap, { kind: "moneyline" }, "TEN"), null);
  assert.equal(refForHint(snap, { kind: "total", line: 53.5 })!.prob, 0.55);
  assert.equal(refForHint(snap, { kind: "total", line: 44.5 }), null);
});

test("scorecard: Brier for room, model and Gemini", () => {
  const sc = buildScorecard([
    { room: 0.8, model: 0.6, gemini: 0.7, outcome: 1 },
    { room: 0.3, model: 0.5, gemini: null, outcome: 0 },
  ]);
  assert.equal(sc.n, 2);
  assert.equal(sc.room, Math.round(((0.04 + 0.09) / 2) * 1000) / 1000);
  assert.equal(sc.model, Math.round(((0.16 + 0.25) / 2) * 1000) / 1000);
  assert.equal(sc.gemini, 0.09);
  assert.match(sc.verdict, /room beat the model/);
});

// ---------------------------------------------------------------- replay on a fake clock

test("replay: pregame Gemini question, engine questions on the game clock, settles exactly", async () => {
  const { code, kiosk, tokens } = await setup("nfl-replay");
  let l = (await lobby.getLobby(code))!;
  let v = lobby.publicView(l, tokens[0], "http://x");
  assert.equal(v.game!.kind, "replay");
  assert.equal(v.game!.score!.started, false);
  const total = v.questionCount;
  assert.ok(total >= 5, `expected a full script, got ${total}`);

  // Kiosk "Start": the pregame moneyline opens, priced from the model calibrated to Gemini, with Gemini's quote.
  await kioskTouch(kiosk, "start", "http://x");
  l = (await lobby.getLobby(code))!;
  v = lobby.publicView(l, tokens[0], "http://x");
  assert.equal(v.phase, "open");
  assert.match(v.market!.text, /Cowboys beat the Titans/);
  assert.ok(v.market!.gemini && Math.abs(v.market!.gemini.prob - 0.795) < 1e-9, "Gemini moneyline attached");
  assert.ok(Math.abs(v.market!.model! - 0.795) < 0.02, `model calibrated to Gemini, got ${v.market!.model}`);
  assert.equal(v.market!.yesCents, Math.round(v.market!.model! * 100));
  await lobby.mutate(code, (x, now) => lobby.buy(x, lobby.requirePlayer(x, tokens[0]), "yes", 500, now));
  await lobby.mutate(code, (x, now) => lobby.buy(x, lobby.requirePlayer(x, tokens[1]), "no", 300, now));

  // 20 s later it locks, is parked until the final whistle, and the clock starts on the first live question.
  advance(20_500);
  l = (await lobby.getLobby(code))!;
  v = lobby.publicView(l, tokens[0], "http://x");
  assert.equal(v.phase, "open");
  assert.ok(v.parked, "pregame question parked");
  assert.match(v.market!.text, /convert on 3rd & 3/);
  assert.equal(v.game!.score!.started, true);
  const screen = await kioskScreen(kiosk, "http://x");
  // A hardware moment (inside info) may briefly show as a message on the flashed firmware.
  assert.equal(screen.legacyOf ?? screen.screen, "market");
  // Replays ask as the plays come (calls add more): numbered without a fixed total, like the phone and TV.
  if (!screen.legacyOf) assert.equal(screen.title, "Question 2");
  void total;

  // Play the whole game, one poll per second, both players buying every question.
  const asked = new Set<string>([v.market!.text]);
  let lastKey = "";
  for (let s = 0; s < 330; s++) {
    advance(1000);
    l = (await lobby.getLobby(code))!;
    if (l.phase === "open" && l.market && l.market.questionId !== lastKey) {
      lastKey = l.market.questionId;
      asked.add(l.market.text);
      await lobby.mutate(code, (x, now) => lobby.buy(x, lobby.requirePlayer(x, tokens[0]), "yes", 200, now));
      await lobby.mutate(code, (x, now) => lobby.buy(x, lobby.requirePlayer(x, tokens[1]), "no", 200, now));
    }
    const sc = await kioskScreen(kiosk, "http://x");
    assert.ok(["lobby", "market", "locked", "result", "ended"].includes(sc.legacyOf ?? sc.screen), sc.screen);
  }
  l = (await lobby.getLobby(code))!;
  v = lobby.publicView(l, tokens[0], "http://x");
  assert.equal(v.game!.score!.status, "final");
  assert.equal(`${v.game!.score!.homeScore}-${v.game!.score!.awayScore}`, "14-9");
  assert.equal(v.parked, null, "pregame settled at the final whistle");
  assert.ok(v.results.some((r) => /Cowboys beat the Titans/.test(r.text) && r.outcome === "yes"), "Cowboys won 14-9");
  assert.ok(asked.size >= 6, `asked ${asked.size}: ${[...asked].join(" | ")}`);
  assert.ok(l.results.length >= 6);
  assert.ok(v.scorecard.n >= 6 && v.scorecard.room !== null && v.scorecard.model !== null && v.scorecard.gemini !== null);
  assert.equal(totalMoney(l), deposited(l), "no cent created or lost");
  assert.ok(l.qIndex <= total);
});

test("replay: host taps still work (lock now, resolve by hand)", async () => {
  const { code, kiosk } = await setup("soccer-replay");
  await kioskTouch(kiosk, "start", "http://x");
  let l = (await lobby.getLobby(code))!;
  assert.equal(l.phase, "open");
  assert.match(l.market!.text, /Ronaldo/);
  await kioskTouch(kiosk, "lock", "http://x");
  l = (await lobby.getLobby(code))!;
  assert.equal(l.phase, "locked");
  await kioskTouch(kiosk, "resolve:no", "http://x");
  l = (await lobby.getLobby(code))!;
  assert.equal(l.phase, "result");
  assert.equal(l.market!.outcome, "no");
  // The engine does not resolve it a second time when the penalty result arrives.
  advance(60_000);
  l = (await lobby.getLobby(code))!;
  assert.equal(l.results.filter((r) => /Ronaldo/.test(r.text)).length, 1);
  assert.equal(totalMoney(l), deposited(l));
});

// ---------------------------------------------------------------- pool and head-to-head

test("pool settlement sums exactly (dust to house, refund when nobody won)", () => {
  const stakes = [
    { player: "a", side: "yes" as const, cents: 333 },
    { player: "b", side: "yes" as const, cents: 500 },
    { player: "c", side: "no" as const, cents: 701 },
  ];
  const s = settlePool(stakes, "yes");
  const paid = Object.values(s.payouts).reduce((a, b) => a + b, 0);
  assert.equal(paid + s.dust, 1534);
  assert.ok(s.dust >= 0 && s.dust < 2);
  assert.equal(s.payouts.a, Math.floor((333 * 1534) / 833));
  const r = settlePool(stakes.filter((x) => x.side === "yes"), "no");
  assert.equal(r.refunded, true);
  assert.deepEqual(r.payouts, { a: 333, b: 500 });
});

test("h2h fills: partial takes, exact pair settlement", () => {
  const offer = { cents: 1000, filled: 0, odds: 1.3 };
  assert.equal(takerStakeFor(1000, 1.3), 300);
  const f1 = fillOffer(offer, 100);
  assert.deepEqual(f1, { takerCents: 100, makerCents: 333, newFilled: 333, complete: false });
  const f2 = fillOffer({ ...offer, filled: f1.newFilled }, 5000);
  assert.equal(f2.makerCents, 667);
  assert.equal(f2.takerCents, takerStakeFor(667, 1.3));
  assert.equal(f2.complete, true);
  const pairs = [
    { offerId: "o", maker: "m", taker: "t1", side: "yes" as const, makerCents: 333, takerCents: 100 },
    { offerId: "o", maker: "m", taker: "t2", side: "yes" as const, makerCents: 667, takerCents: f2.takerCents },
  ];
  const yes = settlePairs(pairs, "yes");
  const no = settlePairs(pairs, "no");
  const sum = (o: Record<string, number>) => Object.values(o).reduce((a, b) => a + b, 0);
  assert.equal(sum(yes), 1000 + 100 + f2.takerCents);
  assert.equal(sum(no), sum(yes));
  assert.equal(yes.m, sum(yes));
});

test("pool lobby: stakes via /buy, winners split the pot, money conserved", async () => {
  const { code, tokens } = await setup("football", "pool");
  await lobby.mutate(code, (l, now) => lobby.openMarket(l, now));
  await lobby.mutate(code, (l, now) => lobby.buy(l, lobby.requirePlayer(l, tokens[0]), "yes", 300, now));
  await lobby.mutate(code, (l, now) => lobby.buy(l, lobby.requirePlayer(l, tokens[1]), "no", 700, now));
  let l = (await lobby.getLobby(code))!;
  let v = lobby.publicView(l, tokens[0], "http://x");
  assert.equal(v.market!.mode, "pool");
  assert.deepEqual(v.market!.pool, { yesCents: 300, noCents: 700 });
  assert.equal(v.market!.yesCents, 30);
  assert.deepEqual(v.me!.stake, { yes: 300, no: 0 });
  l = await lobby.mutate(code, (x, now) => lobby.resolveMarket(x, "yes", now));
  v = lobby.publicView(l, tokens[0], "http://x");
  assert.deepEqual(v.market!.winners, [{ name: "Sam", cents: 1000 }]);
  assert.equal(totalMoney(l), deposited(l));
});

test("h2h lobby: offer, partial take, unmatched released at lock, winner takes both stakes", async () => {
  const { code, tokens } = await setup("football", "h2h");
  await lobby.mutate(code, (l, now) => lobby.openMarket(l, now));
  await assert.rejects(lobby.mutate(code, (l, now) => lobby.buy(l, lobby.requirePlayer(l, tokens[0]), "yes", 300, now)), /head-to-head/);
  let offerId = "";
  await lobby.mutate(code, (l, now) => {
    offerId = lobby.makeOffer(l, lobby.requirePlayer(l, tokens[0]), "yes", 1000, 2.5, now).id;
  });
  await assert.rejects(lobby.mutate(code, (l, now) => lobby.takeOffer(l, lobby.requirePlayer(l, tokens[0]), offerId, 100, now)), /own offer/);
  await lobby.mutate(code, (l, now) => lobby.takeOffer(l, lobby.requirePlayer(l, tokens[1]), offerId, 600, now));
  let l = (await lobby.getLobby(code))!;
  let v = lobby.publicView(l, null, "http://x");
  const o = v.market!.offers![0];
  assert.equal(o.filled, 400);
  assert.equal(o.remaining, 600);
  assert.equal(o.takeCents, 900);
  assert.equal(v.market!.yesCents, 40); // backing YES at 2.50 implies 40%
  l = await lobby.mutate(code, (x) => lobby.lockMarket(x));
  assert.equal(l.players[l.order[0]].balance, 5000 - 400, "unmatched 600 released to the maker");
  l = await lobby.mutate(code, (x, now) => lobby.resolveMarket(x, "no", now));
  v = lobby.publicView(l, null, "http://x");
  assert.deepEqual(v.market!.winners, [{ name: "Alex", cents: 1000 }]);
  assert.equal(l.players[l.order[1]].balance, 5000 + 400);
  assert.equal(totalMoney(l), deposited(l));
});

// ---------------------------------------------------------------- "Call it" moments

test("moments: table per sport, short Latin-1 labels, momentsFor ids", async () => {
  for (const sport of ["nfl", "soccer"] as const) {
    const kinds = lobby.MOMENT_KINDS[sport];
    assert.ok(kinds.length >= 3 && kinds.length <= 4);
    for (const k of kinds) {
      assert.ok(k.label.length <= 11 && /^[\x20-\x7E\xA0-\xFF]+$/.test(k.label), k.label);
      const w = k.write({ state: null });
      assert.ok(w.prior > 0 && w.prior < 1, `${k.kind} prior ${w.prior}`);
    }
  }
  const { code } = await setup("soccer-replay");
  const l = (await lobby.getLobby(code))!;
  assert.deepEqual(lobby.momentsFor(l).map((m) => m.id), ["moment:penalty", "moment:corner", "moment:free_kick", "moment:next_goal"]);
});

test("moments: clip game opens at the model prior, host resolves, scripted question count unchanged", async () => {
  const { code, tokens } = await setup("football");
  let l = await lobby.mutate(code, (x, now) => lobby.openMoment(x, "moment:red_zone", now));
  let v = lobby.publicView(l, null, "http://x");
  assert.equal(v.phase, "open");
  assert.match(v.market!.text, /red-zone/);
  assert.ok(v.market!.model! > 0.4 && v.market!.model! < 0.75);
  assert.equal(v.market!.yesCents, Math.round(v.market!.model! * 100));
  assert.ok(v.market!.lockIn <= 25 && v.market!.lockIn >= 24);
  assert.equal(v.market!.moment, "red_zone");
  assert.match(l.captions!.at(-1)!.text, /^Red zone! /);
  await assert.rejects(lobby.mutate(code, (x, now) => lobby.openMoment(x, "big_play", now)), /current question/);
  await lobby.mutate(code, (x, now) => lobby.buy(x, lobby.requirePlayer(x, tokens[0]), "yes", 300, now));
  advance(26_000);
  l = (await lobby.getLobby(code))!;
  assert.equal(l.phase, "locked");
  l = await lobby.mutate(code, (x, now) => lobby.resolveMarket(x, "yes", now));
  assert.equal(l.qIndex, 0, "a called moment does not use up a scripted question");
  await assert.rejects(lobby.mutate(code, (x, now) => lobby.openMoment(x, "penalty", now)), /does not offer/);
  const screen = await kioskScreen(l.kioskId, "http://x");
  assert.equal(screen.screen, "result");
  assert.ok(screen.buttons.some((b) => b.id === "next"));
  assert.equal(totalMoney(l), deposited(l));
});

test("moments: replay game uses the engine's matching candidate, resolved by the play-by-play", async () => {
  const { code, kiosk, tokens } = await setup("soccer-replay");
  await kioskTouch(kiosk, "start", "http://x"); // Ronaldo penalty question opens (engine)
  await kioskTouch(kiosk, "lock", "http://x");
  await kioskTouch(kiosk, "resolve:yes", "http://x");
  // Wait for the corner at 100 s (replay time); the host calls it before the engine's own auto-open.
  let l = (await lobby.getLobby(code))!;
  const run = l.replay!;
  const cornerAt = run.startedAt! + 100_000;
  clock = cornerAt - 1000;
  l = (await lobby.getLobby(code))!;
  if (l.phase === "open") await kioskTouch(kiosk, "lock", "http://x");
  l = (await lobby.getLobby(code))!;
  if (l.phase === "locked") await kioskTouch(kiosk, "resolve:no", "http://x");
  // A template moment (no engine match) in a replay game: host-resolved; it also restarts the result hold.
  l = await lobby.mutate(code, (x, now) => lobby.openMoment(x, "free_kick", now));
  assert.equal(l.market!.source!.kind, "moment");
  await kioskTouch(kiosk, "resolve:no", "http://x");
  // The corner is awarded 1 s later, inside the 5 s result hold, so the host's call is what opens it.
  clock = cornerAt + 200;
  l = (await lobby.getLobby(code))!;
  assert.equal(l.phase, "result");
  l = await lobby.mutate(code, (x, now) => lobby.openMoment(x, "corner", now));
  assert.equal(l.market!.source!.kind, "replay");
  assert.match(l.market!.text, /corner/);
  await lobby.mutate(code, (x, now) => lobby.buy(x, lobby.requirePlayer(x, tokens[1]), "yes", 300, now));
  advance(30_000); // the corner outcome (shot on target) arrives at 124 s
  l = (await lobby.getLobby(code))!;
  assert.equal(l.phase, "result");
  assert.equal(l.market!.outcome, "yes");
  assert.equal(totalMoney(l), deposited(l));
});

test("moments in a replay: no made-up situation; a call nobody settles is refunded and the replay goes on", async () => {
  const { code, kiosk } = await setup("soccer-replay");
  await kioskTouch(kiosk, "start", "http://x"); // the engine's penalty question
  await kioskTouch(kiosk, "lock", "http://x");
  await kioskTouch(kiosk, "resolve:yes", "http://x");
  let l = (await lobby.getLobby(code))!;
  // Far from any penalty: the call is refused with a reason instead of inventing "Will the penalty be scored?".
  clock = l.replay!.startedAt! + 30_000;
  l = (await lobby.getLobby(code))!;
  if (l.phase === "open") await kioskTouch(kiosk, "lock", "http://x");
  l = (await lobby.getLobby(code))!;
  if (l.phase === "locked") await kioskTouch(kiosk, "resolve:no", "http://x");
  l = (await lobby.getLobby(code))!;
  if (l.replay!.state.lastEvent?.type !== "penalty_awarded") {
    await assert.rejects(lobby.mutate(code, (x, now) => lobby.openMoment(x, "penalty", now)), /No penalty/);
  }
  // A template call the plays cannot settle: the phone says who settles it; refunded 45 s after the lock.
  l = await lobby.mutate(code, (x, now) => lobby.openMoment(x, "free_kick", now));
  assert.equal(l.market!.source!.kind, "moment");
  await kioskTouch(kiosk, "lock", "http://x");
  l = (await lobby.getLobby(code))!;
  assert.equal(l.phase, "locked");
  assert.equal(lobby.publicView(l, null, "http://x").market?.hostSettles, true);
  advance(46_000);
  l = (await lobby.getLobby(code))!;
  assert.notEqual(l.phase, "locked");
  assert.equal(l.market!.voided || l.market!.source?.kind !== "moment", true);
});

test("end caption names the same winner as the boards (balance + withdrawn)", async () => {
  const { code } = await lobby.createLobby(String(kioskN++), "football");
  const ids: string[] = [];
  for (const [name, dep] of [["Ana", 2000], ["Ben", 1500], ["Cy", 500]] as const) {
    await lobby.mutate(code, (x, now) => {
      const p = lobby.join(x, name, now);
      ids.push(p.id);
      lobby.creditDeposit(x, p.id, dep, "demo", `demo-${p.id}`, now);
    });
  }
  // Cy is up the most (+$3, worth $8) but Ana is worth the most ($20): the podium says Ana, so must the caption.
  await lobby.mutate(code, (x) => {
    x.players[ids[2]].balance = 800;
    x.housePnl -= 300;
  });
  const l = await lobby.mutate(code, (x, now) => lobby.endSession(x, now));
  const last = l.captions![l.captions!.length - 1].text;
  assert.match(last, /Ana/);
});

test.after(() => {
  Date.now = realNow;
});

// ---------------------------------------------------------------- ladder moments (lib/ladderLobby.ts)

test("ladder: 3rd down opens convert -> TD on one market maker; legs settle in turn and pay from the joint state", async () => {
  const { code, tokens } = await setup("football");
  let l = await lobby.mutate(code, (x, now) => lobby.openMoment(x, "moment:third_down", now));
  let v = lobby.publicView(l, tokens[0], "http://x");
  const lad = v.market!.ladder!;
  assert.ok(lad, "third down opens a ladder");
  assert.equal(lad.legs.length, 2);
  assert.match(lad.legs[1]!.text, /Touchdown/);
  assert.equal(v.market!.yesCents, Math.round(lad.legs[0]!.price * 100));
  assert.ok(lad.parlay! > lad.independentParlay, "the legs are positively linked");
  assert.deepEqual(lad.options.map((o) => o.id), ["leg:1:yes", "leg:1:no", "parlay", "if:1"]);

  const tdBefore = lad.legs[1]!.price;
  // Sam backs the conversion on the main card; that lifts "TD this drive" too (one market maker).
  await lobby.mutate(code, (x, now) => lobby.buy(x, lobby.requirePlayer(x, tokens[0]), "yes", 500, now));
  v = lobby.publicView((await lobby.getLobby(code))!, tokens[0], "http://x");
  assert.ok(v.market!.ladder!.legs[1]!.price > tdBefore);
  // Alex: the parlay and "TD if they convert"; Sam: TD No.
  await lobby.mutate(code, (x, now) => lobby.buyLadder(x, lobby.requirePlayer(x, tokens[1]), "parlay", 200, now));
  await lobby.mutate(code, (x, now) => lobby.buyLadder(x, lobby.requirePlayer(x, tokens[1]), "if:1", 300, now));
  await lobby.mutate(code, (x, now) => lobby.buyLadder(x, lobby.requirePlayer(x, tokens[0]), "leg:1:no", 100, now));
  await assert.rejects(lobby.mutate(code, (x, now) => lobby.buyLadder(x, lobby.requirePlayer(x, tokens[0]), "leg:7:yes", 100, now)), /No such leg/);
  l = (await lobby.getLobby(code))!;
  assert.equal(totalMoney(l) + l.market!.volume, deposited(l), "money in the ladder is out of the balances");
  v = lobby.publicView(l, tokens[1], "http://x");
  assert.ok(v.players.find((p) => p.name === "Alex")!.open > 0, "open ladder bets count on the board");
  assert.ok(v.market!.ladder!.mine!.scenarios!.length === 4);

  // Leg 0: they convert. Trading reopens on the TD leg at its conditional price.
  advance(21_000);
  l = await lobby.mutate(code, (x, now) => lobby.resolveMarket(x, "yes", now));
  assert.equal(l.phase, "open");
  assert.match(l.market!.text, /Touchdown/);
  v = lobby.publicView(l, tokens[1], "http://x");
  assert.equal(v.market!.ladder!.active, 1);
  assert.equal(v.market!.ladder!.legs[0]!.outcome, "yes");
  assert.ok(v.market!.model! > lad.legs[1]!.prior, "the model's TD price is now conditional on the conversion");
  assert.deepEqual(v.market!.ladder!.options.map((o) => o.id), [], "only the TD leg is left: it trades on the main card");
  await lobby.mutate(code, (x, now) => lobby.buy(x, lobby.requirePlayer(x, tokens[1]), "yes", 100, now));

  // Leg 1: touchdown. Result: Alex's parlay, conditional and TD shares pay; Sam's TD-No loses.
  advance(21_000);
  l = (await lobby.getLobby(code))!;
  assert.equal(l.phase, "locked");
  const alexBefore = Object.values(l.players).find((p) => p.name === "Alex")!.balance;
  l = await lobby.mutate(code, (x, now) => lobby.resolveMarket(x, "yes", now));
  assert.equal(l.phase, "result");
  const alex = Object.values(l.players).find((p) => p.name === "Alex")!;
  assert.ok(alex.balance - alexBefore > 600, `Alex collects (${alex.balance - alexBefore})`);
  assert.equal(totalMoney(l), deposited(l), "every cent is accounted for");
  assert.equal(l.scoreEntries!.length, 2, "each leg is scored");
  assert.match(l.results.at(-1)!.text, /Convert YES · TD YES/);
  assert.match(l.events.filter((e) => e.kind === "result").at(-1)!.text, /Alex wins/, "ladder winners are named");
  const fin = lobby.publicView(l, null, "http://x");
  // Sam's $5 on the conversion paid more than his $1 on TD-No lost: both players are up, nobody is cooked.
  assert.deepEqual(fin.market!.losers, []);
  assert.deepEqual(fin.market!.winners.map((x) => x.name).sort(), ["Alex", "Sam"]);
});

test("ladder: a void refunds every ladder bet; pool lobbies keep plain moments", async () => {
  const { code, tokens } = await setup("football");
  await lobby.mutate(code, (x, now) => lobby.openMoment(x, "third_down", now));
  await lobby.mutate(code, (x, now) => lobby.buyLadder(x, lobby.requirePlayer(x, tokens[0]), "parlay", 400, now));
  let l = await lobby.mutate(code, (x, now) => lobby.voidMarket(x, "test", now));
  assert.equal(totalMoney(l), deposited(l));
  assert.equal(Object.values(l.players).find((p) => p.name === "Sam")!.balance, 5000);
  const pool = await setup("football", "pool");
  l = await lobby.mutate(pool.code, (x, now) => lobby.openMoment(x, "third_down", now));
  assert.equal(l.market!.ladder, undefined);
});

test("ladder on the box: the odds page lists the other leg and the parlay", async () => {
  const { code } = await setup("football");
  const l = await lobby.mutate(code, (x, now) => lobby.openMoment(x, "third_down", now));
  const s = await kioskScreen(l.kioskId, "http://x");
  const labels = (s.odds ?? []).map((o) => o.label);
  assert.ok(labels.some((x) => /Touchdown on this drive/.test(x)), labels.join(" | "));
  assert.ok(labels.some((x) => /^All of it: Convert \+ TD/.test(x)), labels.join(" | "));
});

test("live board micromarket: the host opens a question on a real game at the model's price", async () => {
  const { code, tokens } = await setup("football");
  let l = await lobby.mutate(code, (x, now) => lobby.openCustom(x, { text: "Bulldogs take the lead at some point", prior: 0.6, rationale: "First passage", lockSecs: 20, label: "Live" }, now));
  const v = lobby.publicView(l, null, "http://x");
  assert.equal(v.market!.text, "Bulldogs take the lead at some point?");
  assert.equal(v.market!.yesCents, 60);
  assert.equal(v.market!.moment, "live");
  await lobby.mutate(code, (x, now) => lobby.buy(x, lobby.requirePlayer(x, tokens[0]), "yes", 200, now));
  await assert.rejects(lobby.mutate(code, (x, now) => lobby.openCustom(x, { text: "Another one", prior: 0.5 }, now)), /current question/);
  l = await lobby.mutate(code, (x, now) => lobby.resolveMarket(x, "yes", now));
  assert.equal(totalMoney(l), deposited(l));
  await assert.rejects(lobby.mutate(code, (x, now) => lobby.openCustom(x, { text: "x", prior: 0.5 }, now)), /Write the question/);
  await assert.rejects(lobby.mutate(code, (x, now) => lobby.openCustom(x, { text: "Valid question here", prior: 1.2 }, now)), /probability/);
});

test("live board question: the Gemini-implied price rides along while it is open", async () => {
  process.env.ESPN_API_BASE = "http://127.0.0.1:9";
  const { code } = await setup("live-night");
  let l = await lobby.mutate(code, (x, now) => lobby.openCustom(x, { text: "Rebels win the rest of the 4th quarter", prior: 0.53, ref: { event: "NCAAF-X-A-B", micro: "seg", league: "NCAAF" } }, now));
  let v = lobby.publicView(l, null, "http://x");
  assert.equal(v.market!.gemini!.prob, 0.53);
  assert.equal(v.market!.gemini!.label, "it");
  assert.match(l.captions!.at(-1)!.text, /Gemini has it at 53%/);
  assert.equal(v.market!.geminiAtOpen, 0.53);
  const at = l.market!.liveRef!.at;
  advance(16_000);
  // Gemini is unreachable in tests: the board has no such game, so the last price stays and the clock moves on.
  l = (await lobby.getLobby(code))!;
  assert.ok(l.market!.liveRef!.at > at);
  assert.equal(l.market!.gemini!.prob, 0.53);
  v = lobby.publicView(l, null, "http://x");
  assert.equal(v.market!.moment, "live");
});

test("ladder in a replayed NFL game: the play-by-play settles the conversion, then the drive", async () => {
  const { code, kiosk, tokens } = await setup("nfl-replay");
  await kioskTouch(kiosk, "start", "http://x"); // the pregame question
  let l = (await lobby.getLobby(code))!;
  // Walk the replay until a 3rd down is on the field and the engine has the matching question.
  let opened = false;
  for (let i = 0; i < 400 && !opened; i++) {
    advance(1500);
    l = (await lobby.getLobby(code))!;
    if (l.phase === "open" && l.market?.source?.kind === "replay" && !l.market.ladder) {
      await kioskTouch(kiosk, "lock", "http://x");
      l = (await lobby.getLobby(code))!;
    }
    if (l.phase !== "lobby" && l.phase !== "result") continue;
    try {
      l = await lobby.mutate(code, (x, now) => lobby.openMoment(x, "third_down", now));
      opened = !!l.market?.ladder && l.market.source?.kind === "replay";
      // A 3rd down the engine had no question for: a host-settled ladder. Call it off and keep watching.
      if (!opened && (l.phase === "open" || l.phase === "locked")) l = await lobby.mutate(code, (x, now) => lobby.voidMarket(x, "test", now));
    } catch {
      /* no 3rd down on the field yet */
    }
  }
  assert.ok(opened, "a 3rd down with the engine's question shows up in the replay");
  assert.equal(l.market!.source!.kind, "replay");
  assert.ok(l.market!.ladder!.auto, "the drive leg settles itself");
  await lobby.mutate(code, (x, now) => lobby.buyLadder(x, lobby.requirePlayer(x, tokens[0]), "parlay", 200, now));
  await lobby.mutate(code, (x, now) => lobby.buy(x, lobby.requirePlayer(x, tokens[1]), "no", 200, now));
  // Let the plays run: the conversion settles, then the drive (TD, or the ball changes hands).
  let legsDone = 0;
  for (let i = 0; i < 300; i++) {
    advance(1000);
    l = (await lobby.getLobby(code))!;
    legsDone = l.market?.ladder?.legs.filter((g) => g.outcome).length ?? legsDone;
    if (l.phase === "result" || l.phase === "lobby") break;
  }
  assert.equal(legsDone, 2, `both legs settled from the plays (phase ${l.phase})`);
  assert.ok(l.market!.outcome, "the ladder paid out");
  assert.equal(totalMoney(l), deposited(l), "every cent is accounted for");
});

test("live ladder: two legs from the live board on one market maker, settled by the host", async () => {
  const { code, tokens } = await setup("live-night");
  const { ladderBody, deriveMicros } = await import("../lib/micro/derive.ts");
  const d = deriveMicros("NFL", { home: 0.32, away: 0.68 }, { home: "Steelers", away: "Broncos" })!;
  const body = ladderBody({ home: { short: "Steelers" }, away: { short: "Broncos" } }, d.ladder!, d.model);
  let l = await lobby.mutate(code, (x, now) => lobby.openLiveLadder(x, body, now));
  let v = lobby.publicView(l, tokens[0], "http://x");
  assert.match(v.market!.text, /^Broncos at Steelers: Steelers lead at half\?$/);
  const lad = v.market!.ladder!;
  assert.ok(Math.abs(lad.legs[1]!.price - 0.32) < 0.02, "the win leg opens at the live price");
  assert.ok(Math.abs((lad.parlay ?? 0) - d.ladder!.joint) < 0.02, "the parlay opens at the live joint");
  await lobby.mutate(code, (x, now) => lobby.buyLadder(x, lobby.requirePlayer(x, tokens[0]), "parlay", 300, now));
  advance(31_000);
  l = await lobby.mutate(code, (x, now) => lobby.resolveMarket(x, "yes", now));
  assert.equal(l.phase, "open");
  advance(31_000);
  l = await lobby.mutate(code, (x, now) => lobby.resolveMarket(x, "no", now));
  assert.equal(l.phase, "result");
  assert.equal(totalMoney(l), deposited(l));
  await assert.rejects(lobby.mutate(code, (x, now) => lobby.openLiveLadder(x, { legs: [body.legs[0]], joint: 0.2 }, now)), /two legs/);
});

test("live questions trade on a liquidity-sensitive market maker; phones preview exactly what the server pays", async () => {
  const { code, tokens } = await setup("live-night");
  const { stakeReturn } = await import("../components/phone/derive.ts");
  let l = await lobby.mutate(code, (x, now) => lobby.openCustom(x, { text: "Bulldogs take the lead at some point", prior: 0.6 }, now));
  assert.ok(l.market!.ls, "live questions use LS-LMSR");
  let v = lobby.publicView(l, tokens[0], "http://x");
  assert.equal(v.market!.yesCents, 60);
  const preview = stakeReturn(v.market!, "yes", 500)!;
  let got = 0;
  l = await lobby.mutate(code, (x, now) => {
    got = lobby.buy(x, lobby.requirePlayer(x, tokens[0]), "yes", 500, now).shares;
  });
  assert.equal(preview, Math.floor(got * 100), "the chip's 'get $X' is what the share count pays");
  // Depth grows with the money: the same $5 moves a busy market less.
  const p1 = lobby.yesPrice(l.market!);
  for (let i = 0; i < 6; i++) l = await lobby.mutate(code, (x, now) => void lobby.buy(x, lobby.requirePlayer(x, tokens[1]), i % 2 ? "yes" : "no", 700, now));
  const before = lobby.yesPrice(l.market!);
  l = await lobby.mutate(code, (x, now) => void lobby.buy(x, lobby.requirePlayer(x, tokens[0]), "yes", 500, now));
  assert.ok(lobby.yesPrice(l.market!) - before < p1 - 0.6, "a later $5 moves the price less than the first");
  l = await lobby.mutate(code, (x, now) => lobby.resolveMarket(x, "yes", now));
  assert.equal(totalMoney(l), deposited(l));
  v = lobby.publicView(l, null, "http://x");
  assert.ok(v.market!.winners.length > 0);
});

test("ladder in a replayed NBA game: timeout -> the ball team scores next -> wins the quarter, all from the plays", async () => {
  const { code, kiosk, tokens } = await setup("nba-okc-lac");
  await kioskTouch(kiosk, "start", "http://x");
  let l = (await lobby.getLobby(code))!;
  let opened = false;
  for (let i = 0; i < 500 && !opened; i++) {
    advance(1500);
    l = (await lobby.getLobby(code))!;
    if (l.phase === "open" && l.market?.source?.kind === "replay" && !l.market.ladder) {
      await kioskTouch(kiosk, "lock", "http://x");
      l = (await lobby.getLobby(code))!;
    }
    if (l.phase !== "lobby" && l.phase !== "result") continue;
    try {
      l = await lobby.mutate(code, (x, now) => lobby.openMoment(x, "timeout", now));
      opened = !!l.market?.ladder && l.market.source?.kind === "replay";
      if (!opened && (l.phase === "open" || l.phase === "locked")) l = await lobby.mutate(code, (x, now) => lobby.voidMarket(x, "test", now));
    } catch {
      /* no engine question for it yet */
    }
  }
  assert.ok(opened, "a timeout with the engine's next-score question shows up");
  assert.equal(l.market!.ladder!.auto!.kind, "period_win");
  assert.match(l.market!.ladder!.legs[1]!.text, /win the (1st|2nd|3rd|4th) quarter/);
  await lobby.mutate(code, (x, now) => lobby.buyLadder(x, lobby.requirePlayer(x, tokens[0]), "parlay", 200, now));
  let legsDone = 0;
  for (let i = 0; i < 600; i++) {
    advance(1000);
    l = (await lobby.getLobby(code))!;
    legsDone = l.market?.ladder?.legs.filter((g) => g.outcome).length ?? legsDone;
    if (l.phase === "result" || l.phase === "lobby") break;
  }
  assert.equal(legsDone, 2, `both legs settled from the plays (phase ${l.phase})`);
  assert.equal(totalMoney(l), deposited(l));
});

test("live sports night on the box: the odds page lists the games in progress from the kept live board", async () => {
  const { kvSet } = await import("../lib/store.ts");
  const game = {
    id: "NFL-X-DEN-PIT", league: "NFL", title: "Denver vs Pittsburgh", startTime: null, live: true, url: null, volume: 1000,
    home: { code: "PIT", name: "Pittsburgh Steelers", prob: 0.46, short: "Steelers" }, away: { code: "DEN", name: "Denver Broncos", prob: 0.54, short: "Broncos" }, draw: null,
    score: { home: 7, away: 0, display: "5:55 - 1st", state: "in" },
    derived: { sport: "football", fair: { home: 0.46, away: 0.54, draw: 0, overround: 0 }, model: "m", micros: [], ladder: null },
  };
  await kvSet("live:board:last", JSON.stringify({ at: Date.now(), board: { asOf: "", live: true, source: "live", note: "", leagues: ["NFL"], games: [game] } }), { px: 60_000 });
  const { code, kiosk } = await setup("live-night");
  await kioskTouch(kiosk, "start", "http://x");
  const s = await kioskScreen(kiosk, "http://x");
  assert.ok(code);
  const row = (s.odds ?? []).find((o) => o.source === "gemini");
  assert.ok(row, JSON.stringify(s.odds));
  assert.match(row!.label, /^Broncos 0-7 Steelers \(5:55 - 1st\): Steelers win$/);
  assert.equal(row!.p, 46);
  assert.match(s.oddsNote ?? "", /Games in progress/);
});

test("live parlay slip: up to four moments from different games, independent legs, settled one at a time", async () => {
  const { code, tokens } = await setup("live-night");
  const legs = [
    { text: "Broncos at Steelers: Steelers outscore Broncos the rest of the 1st quarter", tag: "Steelers 1st Q", prior: 0.55 },
    { text: "Chelsea at Forest: a goal in the next 10 minutes", tag: "Goal in 10", prior: 0.3 },
    { text: "Leafs at Bruins: tied after regulation", tag: "Tied", prior: 0.2 },
  ];
  let l = await lobby.mutate(code, (x, now) => lobby.openLiveLadder(x, { legs, rationale: "slip" }, now));
  const v = lobby.publicView(l, tokens[0], "http://x");
  const lad = v.market!.ladder!;
  assert.equal(lad.legs.length, 3);
  assert.ok(Math.abs((lad.parlay ?? 0) - 0.55 * 0.3 * 0.2) < 0.01, `independent legs: parlay is the product (${lad.parlay})`);
  assert.match(l.market!.source!.kind === "moment" ? l.market!.source.label : "", /Live parlay/);
  await lobby.mutate(code, (x, now) => lobby.buyLadder(x, lobby.requirePlayer(x, tokens[0]), "parlay", 100, now));
  for (const [i, out] of (["yes", "yes", "yes"] as const).entries()) {
    advance(31_000);
    l = await lobby.mutate(code, (x, now) => lobby.resolveMarket(x, out, now));
    if (i === 0) {
      // Once a leg settles, the other games may already be decided: only the current leg trades.
      await assert.rejects(lobby.mutate(code, (x, now) => lobby.buyLadder(x, lobby.requirePlayer(x, tokens[1]), "leg:2:yes", 100, now)), /Only the current leg/);
      await assert.rejects(lobby.mutate(code, (x, now) => lobby.buyLadder(x, lobby.requirePlayer(x, tokens[1]), "parlay", 100, now)), /Only the current leg/);
      await lobby.mutate(code, (x, now) => lobby.buyLadder(x, lobby.requirePlayer(x, tokens[1]), "leg:1:yes", 100, now));
    }
  }
  assert.equal(l.phase, "result");
  const sam = Object.values(l.players).find((p) => p.name === "Sam")!;
  assert.ok(sam.balance > 5000 + 500, `a $1 three-leg parlay at about 3% pays big (${sam.balance - 4900})`);
  assert.equal(totalMoney(l), deposited(l));
  await assert.rejects(lobby.mutate(code, (x, now) => lobby.openLiveLadder(x, { legs: [...legs, ...legs] }, now)), /at most four/);
});

test("ladder chips preview exactly what the bet pays (price impact included)", async () => {
  const { code, tokens } = await setup("football");
  let l = await lobby.mutate(code, (x, now) => lobby.openMoment(x, "third_down", now));
  for (const id of ["parlay", "if:1", "leg:1:no"]) {
    l = (await lobby.getLobby(code))!;
    const opt = lobby.publicView(l, tokens[0], "http://x").market!.ladder!.options.find((o) => o.id === id)!;
    let shares = 0;
    await lobby.mutate(code, (x, now) => {
      shares = lobby.buyLadder(x, lobby.requirePlayer(x, tokens[0]), id, 200, now).shares;
    });
    assert.equal(opt.gets["200"], Math.floor(shares * 100 + 1e-6), id);
  }
});

test("live sports night on the box: Live pick is greyed out when the kept board has nothing to pick", async () => {
  const { kvSet } = await import("../lib/store.ts");
  await kvSet("live:board:last", JSON.stringify({ at: Date.now(), board: { asOf: "", live: true, source: "live", note: "", leagues: [], games: [] } }), { px: 60_000 });
  const { kiosk } = await setup("live-night");
  const s = await kioskScreen(kiosk, "http://x");
  const call = (s.calls ?? []).find((c) => c.id === "moment:live_pick");
  assert.ok(!call || call.enabled === false, JSON.stringify(s.calls));
  assert.ok(!s.buttons.some((b) => b.id === "moment:live_pick"));
});

test("live ladder on one game shows its score and keeps it fresh from the live board while the ladder runs", async () => {
  const { kvSet } = await import("../lib/store.ts");
  const game = (score: { home: number; away: number; display: string }) => ({
    id: "NFL-SC-DEN-PIT", league: "NFL", title: "Denver vs Pittsburgh", startTime: null, live: true, url: null, volume: 1000,
    home: { code: "PIT", name: "Pittsburgh Steelers", prob: 0.63, short: "Steelers" }, away: { code: "DEN", name: "Denver Broncos", prob: 0.37, short: "Broncos" }, draw: null,
    score: { ...score, state: "in" },
    derived: { sport: "football", fair: { home: 0.63, away: 0.37, draw: 0, overround: 0 }, model: "m", micros: [], ladder: null },
  });
  const keep = (g: unknown) => kvSet("live:board:last", JSON.stringify({ at: Date.now(), board: { asOf: new Date(Date.now()).toISOString(), live: true, source: "live", note: "", leagues: ["NFL"], games: [g] } }), { px: 60_000 });
  const { code, tokens } = await setup("live-night");
  const body = {
    game: "Broncos at Steelers", event: "NFL-SC-DEN-PIT", where: "Broncos 5, Steelers 14 (3:48 - 2nd)", joint: 0.3,
    legs: [{ text: "Steelers win the rest of the 2nd quarter", tag: "Win the Q", prior: 0.37 }, { text: "Steelers win", tag: "Win", prior: 0.63 }],
  };
  await lobby.mutate(code, (x, now) => lobby.openLiveLadder(x, body, now));
  let v = lobby.publicView((await lobby.getLobby(code))!, tokens[0], "http://x");
  assert.equal(v.market!.score, "Broncos 5, Steelers 14 (3:48 - 2nd)");
  await keep({ ...game({ home: 21, away: 5, display: "1:02 - 2nd" }), score: { home: 21, away: 5, display: "1:02 - 2nd", state: "in", period: 2, lines: { home: [14, 7], away: [0, 5] } } });
  advance(16_000);
  v = lobby.publicView((await lobby.getLobby(code))!, tokens[0], "http://x");
  assert.equal(v.market!.score, "Broncos 5, Steelers 21 (1:02 - 2nd)");
  assert.equal(v.market!.scoreLines, "Q1 0-14  ·  Q2 5-7", "by period, away first");
});

test("live sports night on the box: the scorebug shows the real game the ladder is on", async () => {
  const { kvSet } = await import("../lib/store.ts");
  const g = {
    id: "NFL-BUG-DEN-PIT", league: "NFL", title: "Denver vs Pittsburgh", startTime: null, live: true, url: null, volume: 1000,
    home: { code: "PIT", name: "Pittsburgh Steelers", prob: 0.63, short: "Steelers" }, away: { code: "DEN", name: "Denver Broncos", prob: 0.37, short: "Broncos" }, draw: null,
    score: { home: 14, away: 5, display: "2:00 - 2nd", state: "in" },
    derived: { sport: "football", fair: { home: 0.63, away: 0.37, draw: 0, overround: 0 }, model: "m", micros: [], ladder: null },
  };
  await kvSet("live:board:last", JSON.stringify({ at: Date.now(), board: { asOf: new Date(Date.now()).toISOString(), live: true, source: "live", note: "", leagues: ["NFL"], games: [g] } }), { px: 60_000 });
  const { code, kiosk } = await setup("live-night");
  await lobby.mutate(code, (x, now) => lobby.openLiveLadder(x, {
    game: "Broncos at Steelers", event: g.id, where: "Broncos 5, Steelers 14 (2:00 - 2nd)", joint: 0.3,
    legs: [{ text: "Steelers win the rest of the 2nd quarter", tag: "Win the Q", prior: 0.37 }, { text: "Steelers win", tag: "Win", prior: 0.63 }],
  }, now));
  const s = await kioskScreen(kiosk, "http://x");
  assert.deepEqual(
    { l: s.score?.homeShort, ls: s.score?.homeScore, r: s.score?.awayShort, rs: s.score?.awayScore, c: s.score?.clock, p: s.score?.period, st: s.score?.status },
    { l: "DEN", ls: 5, r: "PIT", rs: 14, c: "2:00", p: "2nd", st: "live" },
    "away team drawn first, as on the TV",
  );
});

test("live ladder settles itself from the score: the quarter, then the game, with nobody tapping", async () => {
  const { kvSet } = await import("../lib/store.ts");
  const keep = (score: { home: number; away: number; display: string; state: string; period?: number }) => kvSet("live:board:last", JSON.stringify({
    at: Date.now(),
    board: { asOf: new Date(Date.now()).toISOString(), live: true, source: "live", note: "", leagues: ["NFL"], games: [{
      id: "NFL-AUTO-DEN-PIT", league: "NFL", title: "Denver vs Pittsburgh", startTime: null, live: true, url: null, volume: 1000,
      home: { code: "PIT", name: "Pittsburgh Steelers", prob: 0.63, short: "Steelers" }, away: { code: "DEN", name: "Denver Broncos", prob: 0.37, short: "Broncos" }, draw: null,
      score, derived: { sport: "football", fair: { home: 0.63, away: 0.37, draw: 0, overround: 0 }, model: "m", micros: [], ladder: null },
    }] },
  }), { px: 600_000 });
  await keep({ home: 14, away: 5, display: "3:48 - 2nd", state: "in", period: 2 });
  const { code, tokens, kiosk } = await setup("live-night");
  await lobby.mutate(code, (x, now) => lobby.openLiveLadder(x, {
    game: "Broncos at Steelers", event: "NFL-AUTO-DEN-PIT", where: "Broncos 5, Steelers 14 (3:48 - 2nd)", joint: 0.3,
    legs: [{ text: "Steelers win the rest of the 2nd quarter", tag: "Win the Q", prior: 0.37 }, { text: "Steelers win", tag: "Win", prior: 0.63 }],
    rules: [{ kind: "segment", team: "home", period: 2, base: { home: 14, away: 5 } }, { kind: "win", team: "home" }],
  }, now));
  await lobby.mutate(code, (x, now) => lobby.buyLadder(x, lobby.requirePlayer(x, tokens[0]), "parlay", 200, now));
  advance(31_000); // locked
  let l = (await lobby.getLobby(code))!;
  assert.equal(l.phase, "locked");
  // The box says the score settles it, and keeps the result buttons so the host can call it sooner...
  const box = await kioskScreen(kiosk, "http://x");
  assert.equal(box.screen, "locked");
  assert.ok((box.buttons ?? []).some((b) => b.id === "resolve:yes"), JSON.stringify(box.buttons));
  assert.match(box.subtitle ?? "", /live score settles it/);
  // ...and stops saying so when the score has not been read for over two minutes.
  await lobby.mutate(code, (x) => {
    x.market!.scoreRef!.bugAt! -= 200_000;
  });
  assert.ok(lobby.selfSettling((await lobby.getLobby(code, { gemini: false }))!, Date.now()) === false);
  await keep({ home: 17, away: 5, display: "Halftime", state: "in", period: 2 });
  advance(16_000);
  l = (await lobby.getLobby(code))!;
  assert.equal(l.market!.ladder!.legs[0]!.outcome, "yes", "Steelers outscored Broncos 3-0 in the rest of the quarter");
  assert.ok(l.captions!.some((c) => c.text === "From the live score: Broncos 5, Steelers 17 (Halftime)"), JSON.stringify(l.captions!.map((c) => c.text)));
  assert.equal(l.phase, "open", "trading reopens on the next leg");
  advance(31_000);
  await keep({ home: 27, away: 12, display: "Final", state: "post", period: 4 });
  advance(16_000);
  l = (await lobby.getLobby(code))!;
  assert.equal(l.phase, "result");
  assert.equal(l.market!.outcome, "yes");
  assert.equal(totalMoney(l), deposited(l));
});

test("team colours for the box's scorebug stay readable on black", async () => {
  const { readableColor } = await import("../lib/espn.ts");
  assert.equal(readableColor("000000", "ffb612"), "#ffb612", "Steelers: black primary, gold alternate");
  assert.equal(readableColor("FB4F14", "002244"), "#fb4f14", "Broncos orange is fine as it is");
  assert.equal(readableColor("0a2343", "fc4c02"), "#fc4c02", "navy is too dark on black: the alternate");
  assert.equal(readableColor("000000", "101010"), undefined, "nothing readable: the box keeps its default");
  assert.equal(readableColor(undefined, undefined), undefined);
});

test("ESPN down: the last scoreboard (up to 5 min) stands in, so games in progress keep their score", async () => {
  const { scoreboard } = await import("../lib/espn.ts");
  const body = { events: [{ competitions: [{ status: { type: { state: "in", shortDetail: "3:48 - 2nd" }, period: 2, displayClock: "3:48" }, competitors: [
    { homeAway: "home", score: "14", team: { abbreviation: "PIT", name: "Steelers", color: "000000", alternateColor: "ffb612" } },
    { homeAway: "away", score: "5", team: { abbreviation: "DEN", name: "Broncos", color: "fb4f14" } },
  ] }] }] };
  const ok = (async () => new Response(JSON.stringify(body), { status: 200 })) as unknown as typeof fetch;
  const down = (async () => { throw new Error("offline"); }) as unknown as typeof fetch;
  const first = await scoreboard("NCAAM", ok);
  assert.equal(first[0]?.homeScore, 14);
  assert.equal(first[0]?.home.color, "#ffb612");
  advance(60_000); // past the 30 s cache
  const again = await scoreboard("NCAAM", down);
  assert.equal(again[0]?.homeScore, 14, "kept, not []");
  const fiveXX = (async () => new Response("", { status: 503 })) as unknown as typeof fetch;
  assert.equal((await scoreboard("NCAAM", fiveXX))[0]?.awayScore, 5);
});

test("Gemini unreachable: an empty fresh board never replaces the kept one with games", async () => {
  const { kvSet, kvDel } = await import("../lib/store.ts");
  const { boardFast } = await import("../lib/liveBoard.ts");
  const g = { id: "NFL-KEPT", league: "NFL", title: "A vs B", startTime: null, live: true, url: null, volume: 1, home: { code: "B", name: "B", prob: 0.5, short: "B" }, away: { code: "A", name: "A", prob: 0.5, short: "A" }, draw: null, score: null, derived: null };
  await kvSet("live:board:last", JSON.stringify({ at: Date.now() - 60_000, board: { asOf: "", live: true, source: "live", note: "", leagues: ["NFL"], games: [g] } }), { px: 600_000 });
  await kvDel("live:board:warming").catch(() => undefined);
  const b = await boardFast(20_000, 2_500); // stale: rebuilds, and the rebuild finds nothing (Gemini is down here)
  assert.equal(b?.games[0]?.id, "NFL-KEPT");
});

test("Gemini-odds mode: a live question trades at the live price as it moves", async () => {
  const { kvSet } = await import("../lib/store.ts");
  const keep = (p: number) => kvSet("live:board:last", JSON.stringify({
    at: Date.now(),
    board: { asOf: new Date(Date.now()).toISOString(), live: true, source: "live", note: "", leagues: ["NFL"], games: [{
      id: "NFL-MIR", league: "NFL", title: "A vs B", startTime: null, live: true, url: null, volume: 1,
      home: { code: "B", name: "B", prob: 0.5, short: "B" }, away: { code: "A", name: "A", prob: 0.5, short: "A" }, draw: null,
      score: { home: 7, away: 3, display: "5:00 - 2nd", state: "in", period: 2 },
      derived: { sport: "football", fair: { home: 0.5, away: 0.5, draw: 0, overround: 0 }, model: "m", micros: [{ id: "close", label: "Close", p, how: "" }], ladder: null },
    }] },
  }), { px: 600_000 });
  await keep(0.4);
  const { code } = await setup("live-night");
  await lobby.mutate(code, (x) => lobby.setMode(x, "mirror"));
  await lobby.mutate(code, (x, now) => lobby.openCustom(x, { text: "A one-score game?", prior: 0.4, lockSecs: 60, ref: { event: "NFL-MIR", micro: "close", league: "NFL" } }, now));
  await keep(0.55);
  advance(16_000);
  const l = (await lobby.getLobby(code))!;
  assert.equal(l.market!.gemini!.prob, 0.55);
  assert.equal(lobby.publicView(l, null, "http://x").market!.yesCents, 55, "the trading price follows the live board");
  assert.equal(lobby.publicView(l, null, "http://x").market!.score, "A 3, B 7 (5:00 - 2nd)");
});

test("live ladder: a result the score already shows never trades; the rules anchor to the score at the open", async () => {
  const { kvSet } = await import("../lib/store.ts");
  const keep = (score: Record<string, unknown>) => kvSet("live:board:last", JSON.stringify({
    at: Date.now(),
    board: { asOf: new Date(Date.now()).toISOString(), live: true, source: "live", note: "", leagues: ["NFL"], games: [{
      id: "NFL-FIN", league: "NFL", title: "A vs B", startTime: null, live: true, url: null, volume: 1,
      home: { code: "B", name: "B", prob: 0.6, short: "B" }, away: { code: "A", name: "A", prob: 0.4, short: "A" }, draw: null,
      score, derived: { sport: "football", fair: { home: 0.6, away: 0.4, draw: 0, overround: 0 }, model: "m", micros: [], ladder: null },
    }] },
  }), { px: 600_000 });
  const body = (base: { home: number; away: number }) => ({
    game: "A at B", event: "NFL-FIN", joint: 0.3,
    legs: [{ text: "B win the rest of the 4th quarter", tag: "Win the Q", prior: 0.4 }, { text: "B win", tag: "Win", prior: 0.6 }],
    rules: [{ kind: "segment", team: "home", period: 4, base }, { kind: "win", team: "home" }],
  });
  // The board moved on before the open (a B field goal): the leg is the rest of the quarter from 10-7, not 7-7.
  await keep({ home: 10, away: 7, display: "1:00 - 4th", state: "in", period: 4 });
  const a = await setup("live-night");
  await lobby.mutate(a.code, (x, now) => lobby.openLiveLadder(x, body({ home: 7, away: 7 }), now));
  let l = (await lobby.getLobby(a.code))!;
  assert.deepEqual((l.market!.scoreRef!.rules![0] as { base: unknown }).base, { home: 10, away: 7 });
  // The final whistle while leg 1 is still trading: both legs settle at once, nothing reopens.
  await keep({ home: 10, away: 7, display: "Final", state: "post", period: 4 });
  advance(16_000);
  l = (await lobby.getLobby(a.code))!;
  assert.equal(l.phase, "result");
  assert.deepEqual(l.market!.ladder!.legs.map((g) => g.outcome), ["no", "yes"], "no more points from 10-7: the quarter leg is No; B won");
  assert.equal(totalMoney(l), deposited(l));
});

test("a single live question settles itself from the score (the rule it was opened with, anchored at the open)", async () => {
  const { kvSet } = await import("../lib/store.ts");
  const keep = (score: Record<string, unknown>) => kvSet("live:board:last", JSON.stringify({
    at: Date.now(),
    board: { asOf: new Date(Date.now()).toISOString(), live: true, source: "live", note: "", leagues: ["EPL"], games: [{
      id: "EPL-ONE", league: "EPL", title: "Chelsea vs Forest", startTime: null, live: true, url: null, volume: 1,
      home: { code: "CHE", name: "Chelsea", prob: 0.3, short: "Chelsea" }, away: { code: "NFO", name: "Forest", prob: 0.4, short: "Forest" }, draw: 0.3,
      score, derived: { sport: "soccer", fair: { home: 0.3, away: 0.4, draw: 0.3, overround: 0 }, model: "m", ladder: null,
        micros: [{ id: "more", label: "Another goal before the end", p: 0.6, how: "", rule: { kind: "more", base: 1 } }] },
    }] },
  }), { px: 600_000 });
  await keep({ home: 1, away: 1, display: "70'", state: "in", period: 2 }); // a goal since the board priced it (base 1)
  const { code } = await setup("live-night");
  await lobby.mutate(code, (x, now) => lobby.openCustom(x, { text: "Another goal before the end?", prior: 0.6, lockSecs: 30, ref: { event: "EPL-ONE", micro: "more", league: "EPL" }, rule: { kind: "more", base: 1 } }, now));
  let l = (await lobby.getLobby(code))!;
  assert.equal(l.phase, "open", "anchored at 1-1: the 70th-minute goal does not settle it");
  assert.deepEqual(l.market!.scoreRef!.rules, [{ kind: "more", base: 2 }]);
  assert.equal(lobby.publicView(l, null, "http://x").market!.scoreSettles, true);
  advance(31_000);
  await keep({ home: 2, away: 1, display: "84'", state: "in", period: 2 });
  advance(16_000);
  l = (await lobby.getLobby(code))!;
  assert.equal(l.phase, "result");
  assert.equal(l.results.at(-1)!.outcome, "yes");
});

test("box scorebug on a live soccer question: home team first, the minute as the clock", async () => {
  const { kvSet } = await import("../lib/store.ts");
  await kvSet("live:board:last", JSON.stringify({
    at: Date.now(),
    board: { asOf: new Date(Date.now()).toISOString(), live: true, source: "live", note: "", leagues: ["EPL"], games: [{
      id: "EPL-BUG", league: "EPL", title: "Chelsea vs Forest", startTime: null, live: true, url: null, volume: 1,
      home: { code: "CHE", name: "Chelsea", prob: 0.3, short: "Chelsea" }, away: { code: "NFO", name: "Forest", prob: 0.4, short: "Forest" }, draw: 0.3,
      score: { home: 1, away: 2, display: "68'", state: "in", period: 2, homeColor: "#034694", awayColor: "#dd0000" },
      derived: { sport: "soccer", fair: { home: 0.3, away: 0.4, draw: 0.3, overround: 0 }, model: "m", ladder: null, micros: [{ id: "next", label: "Chelsea score next", p: 0.4, how: "" }] },
    }] },
  }), { px: 600_000 });
  const { code, kiosk } = await setup("live-night");
  await lobby.mutate(code, (x, now) => lobby.openCustom(x, { text: "Chelsea score next?", prior: 0.4, lockSecs: 30, ref: { event: "EPL-BUG", micro: "next", league: "EPL" } }, now));
  await lobby.getLobby(code);
  const s = await kioskScreen(kiosk, "http://x");
  assert.deepEqual(
    { l: s.score?.homeShort, ls: s.score?.homeScore, r: s.score?.awayShort, rs: s.score?.awayScore, c: s.score?.clock, p: s.score?.period, col: s.score?.homeColor },
    { l: "CHE", ls: 1, r: "NFO", rs: 2, c: "68'", p: "", col: "#034694" },
  );
});

test("live ladder rules from a request keep hockey's regulation-only next goal, and pregame rules are not re-anchored", async () => {
  const { kvSet } = await import("../lib/store.ts");
  const keep = (id: string, league: string, score: Record<string, unknown>) => kvSet("live:board:last", JSON.stringify({
    at: Date.now(),
    board: { asOf: new Date(Date.now()).toISOString(), live: true, source: "live", note: "", leagues: [league], games: [{
      id, league, title: "A vs B", startTime: null, live: true, url: null, volume: 1,
      home: { code: "B", name: "B", prob: 0.5, short: "B" }, away: { code: "A", name: "A", prob: 0.5, short: "A" }, draw: null,
      score, derived: { sport: "x", fair: { home: 0.5, away: 0.5, draw: 0, overround: 0 }, model: "m", micros: [], ladder: null },
    }] },
  }), { px: 600_000 });
  const legs = [{ text: "B score next", tag: "Next", prior: 0.45 }, { text: "B win", tag: "Win", prior: 0.5 }];
  // Hockey, 2-2 into overtime: B's OT winner is not "the next goal" the model priced.
  await keep("NHL-OT", "NHL", { home: 2, away: 2, display: "End of 3rd", state: "in", period: 3, lines: { home: [1, 1, 0], away: [1, 0, 1] } });
  const h = await setup("live-night");
  await lobby.mutate(h.code, (x, now) => lobby.openLiveLadder(x, { game: "A at B", event: "NHL-OT", joint: 0.3, legs, rules: [{ kind: "next", team: "home", base: { home: 2, away: 2 }, regulation: 3 }, { kind: "win", team: "home" }] }, now));
  let l = (await lobby.getLobby(h.code))!;
  assert.equal((l.market!.scoreRef!.rules![0] as { regulation?: number }).regulation, 3);
  advance(31_000);
  await keep("NHL-OT", "NHL", { home: 3, away: 2, display: "Final/OT", state: "post", period: 4, lines: { home: [1, 1, 0, 1], away: [1, 0, 1, 0] } });
  advance(16_000);
  l = (await lobby.getLobby(h.code))!;
  assert.deepEqual(l.market!.ladder!.legs.map((g) => g.outcome), ["no", "yes"]);
  // Pregame "lead at half" opened before kickoff, first read at 7-0: still the whole first half from 0-0.
  await keep("NFL-PRE", "NFL", { home: 7, away: 0, display: "9:00 - 1st", state: "in", period: 1 });
  const p = await setup("live-night");
  await lobby.mutate(p.code, (x, now) => lobby.openLiveLadder(x, { game: "A at B", event: "NFL-PRE", joint: 0.3, legs, rules: [{ kind: "segment", team: "home", period: 2, base: { home: 0, away: 0 }, pre: true }, { kind: "win", team: "home" }] }, now));
  l = (await lobby.getLobby(p.code))!;
  assert.deepEqual((l.market!.scoreRef!.rules![0] as { base: unknown }).base, { home: 0, away: 0 });
});

test("your call: free probability calls, scored with the Brier rule, crowd pooled after the lock, ladder legs scored one by one", async () => {
  const calls = await import("../lib/calls.ts");
  assert.equal(calls.callPoints(0.5, 1), 0);
  assert.equal(calls.callPoints(0.99, 1), 100);
  assert.equal(calls.callPoints(0.9, 0), -224);
  assert.equal(calls.normCall(62), 0.62);
  assert.equal(calls.normCall("0.004"), 0.01);
  assert.equal(calls.normCall("x"), null);
  // Streaks: calls in a row on the right side of 50%.
  const recs: Record<string, import("../lib/calls.ts").CallRecord> = {};
  calls.scoreCalls(recs, { a: { p: 0.7 } }, 1, 0.5);
  calls.scoreCalls(recs, { a: { p: 0.2 } }, 0, 0.5);
  assert.equal(recs.a!.streak, 2);
  calls.scoreCalls(recs, { a: { p: 0.5 } }, 1, 0.5);
  assert.deepEqual([recs.a!.streak, recs.a!.best], [0, 2], "a 50% call breaks the streak");
  // Proper: the expected score is highest at your true belief (here 70%).
  const exp = (q: number) => 0.7 * calls.callPoints(q, 1) + 0.3 * calls.callPoints(q, 0);
  assert.ok(exp(0.7) > exp(0.9) && exp(0.7) > exp(0.5));

  const { code, tokens } = await setup("football");
  let l = await lobby.mutate(code, (x, now) => lobby.openMarket(x, now));
  await lobby.mutate(code, (x, now) => lobby.setCall(x, lobby.requirePlayer(x, tokens[0]), 80, now));
  await lobby.mutate(code, (x, now) => lobby.setCall(x, lobby.requirePlayer(x, tokens[1]), 0.3, now));
  l = (await lobby.getLobby(code))!;
  let v = lobby.publicView(l, tokens[0], "http://x");
  assert.equal(v.market!.calls.count, 2);
  assert.equal(v.market!.calls.mine, 0.8);
  assert.equal(v.market!.calls.crowd, null, "no crowd number while trading is open (it would anchor the room)");
  const before = Object.values(l.players).reduce((a, p) => a + p.balance, 0);
  l = await lobby.mutate(code, (x, now) => lobby.resolveMarket(x, "yes", now));
  v = lobby.publicView(l, tokens[0], "http://x");
  assert.deepEqual(v.market!.calls.round!.mine, { p: 0.8, pts: 84 });
  assert.ok(Math.abs(v.market!.calls.round!.crowd! - 1 / (1 + Math.exp(-(Math.log(4) + Math.log(0.3 / 0.7)) / 2))) < 1e-9);
  assert.deepEqual(v.callers.map((c) => [c.pts, c.me]), [[84, true], [-96, false]]);
  assert.equal(v.myCalls!.n, 1);
  assert.equal(Object.values(l.players).reduce((a, p) => a + p.balance, 0), before, "calls move no money");
  await assert.rejects(lobby.mutate(code, (x, now) => lobby.setCall(x, lobby.requirePlayer(x, tokens[0]), 0.5, now)), /Calls close/);
  // A ladder: each leg's calls are scored when that leg settles, then the next leg starts fresh.
  l = await lobby.mutate(code, (x, now) => lobby.openMoment(x, "third_down", now));
  await lobby.mutate(code, (x, now) => lobby.setCall(x, lobby.requirePlayer(x, tokens[0]), 0.6, now));
  advance(31_000);
  l = await lobby.mutate(code, (x, now) => lobby.resolveMarket(x, "no", now));
  assert.equal(l.market!.ladder!.active, 1);
  assert.deepEqual(l.market!.calls ?? {}, {});
  assert.equal(l.calls![l.order[0]]!.n, 2);
  // A void scores nobody.
  await lobby.mutate(code, (x, now) => lobby.setCall(x, lobby.requirePlayer(x, tokens[0]), 0.9, now));
  l = await lobby.mutate(code, (x, now) => lobby.voidMarket(x, "test", now));
  assert.equal(l.calls![l.order[0]]!.n, 2);
});

test("called moments trade on a pm-AMM: phones preview exactly, a late $5 buys less, money is conserved", async () => {
  const { code, tokens } = await setup("football");
  const { stakeReturn } = await import("../components/phone/derive.ts");
  let l = await lobby.mutate(code, (x, now) => lobby.openMoment(x, "red_zone", now));
  assert.ok(l.market!.pm, "a called moment in Market mode uses the pm-AMM");
  const v = lobby.publicView(l, tokens[0], "http://x");
  const preview = stakeReturn(v.market!, "yes", 500)!;
  let early = 0;
  l = await lobby.mutate(code, (x, now) => {
    early = lobby.buy(x, lobby.requirePlayer(x, tokens[0]), "yes", 500, now).shares;
  });
  assert.equal(preview, Math.floor(early * 100), "the chip's 'get $X' is what the share count pays");
  // Back to the same price, then the same $5 with a tenth of the window left.
  l = await lobby.mutate(code, (x, now) => void lobby.buy(x, lobby.requirePlayer(x, tokens[1]), "no", 500, now));
  const window = l.market!.lockAt - l.market!.openedAt;
  advance(Math.round(window * 0.9));
  let late = 0;
  l = await lobby.mutate(code, (x, now) => {
    late = lobby.buy(x, lobby.requirePlayer(x, tokens[0]), "yes", 500, now).shares;
  });
  assert.ok(late < early, `late $5 buys fewer YES shares (${late} vs ${early}): the price moves against it faster`);
  advance(window);
  l = await lobby.mutate(code, (x, now) => lobby.resolveMarket(x, "yes", now));
  assert.equal(totalMoney(l), deposited(l));
});

test("production: a self-set spending cap (lowering at once, raising after a cooling-off), rate limits, body size", async () => {
  const { code, tokens } = await setup("football");
  await lobby.mutate(code, (x, now) => lobby.openMarket(x, now));
  await lobby.mutate(code, (x, now) => void lobby.setCap(lobby.requirePlayer(x, tokens[0]), 300, now));
  await lobby.mutate(code, (x, now) => void lobby.buy(x, lobby.requirePlayer(x, tokens[0]), "yes", 200, now));
  await assert.rejects(lobby.mutate(code, (x, now) => void lobby.buy(x, lobby.requirePlayer(x, tokens[0]), "yes", 200, now)), /limit you set for tonight: \$1\.00 left/);
  // Raising waits ten minutes; lowering is immediate.
  let l = await lobby.mutate(code, (x, now) => void lobby.setCap(lobby.requirePlayer(x, tokens[0]), 2000, now));
  const me = l.players[l.order[0]]!;
  assert.equal(me.cap, 300);
  assert.equal(me.capPending?.cap, 2000);
  await assert.rejects(lobby.mutate(code, (x, now) => void lobby.buy(x, lobby.requirePlayer(x, tokens[0]), "yes", 200, now)), /limit/);
  l = await lobby.mutate(code, (x, now) => void lobby.setCap(lobby.requirePlayer(x, tokens[0]), 100, now));
  assert.equal(l.players[l.order[0]]!.cap, 100, "lowering applies at once");
  assert.equal(l.players[l.order[0]]!.capPending, null);
  l = await lobby.mutate(code, (x, now) => void lobby.setCap(lobby.requirePlayer(x, tokens[0]), 2000, now));
  advance(lobby.CAP_RAISE_MS + 1000);
  assert.equal(lobby.capOf((await lobby.getLobby(code))!.players[l.order[0]]!, Date.now()), 2000, "the raise applies after the cooling-off");
  assert.equal(lobby.publicView((await lobby.getLobby(code))!, tokens[0], "http://x").me!.limit.staked, 200);
  // Rate limit: the 31st trade request in ten seconds from one player is refused.
  const { rateLimit } = await import("../lib/ratelimit.ts");
  const req = new Request("http://x/api", { method: "POST", headers: { "x-player-token": "rl-test" } });
  for (let i = 0; i < 30; i++) await rateLimit(req, "trade");
  await assert.rejects(rateLimit(req, "trade"), /Slow down/);
  // Body size: a huge body is refused with 413; a non-object body reads as empty.
  const { readBody } = await import("../lib/http.ts");
  await assert.rejects(readBody(new Request("http://x", { method: "POST", body: "x".repeat(40_000) })), /too large/);
  assert.deepEqual(await readBody(new Request("http://x", { method: "POST", body: "[1,2]" })), {});
});

test("Claude in the room: one AI call per question, hidden until the lock, scored like everyone, dropped if late", async () => {
  const ai = await import("../lib/ai.ts");
  assert.deepEqual(ai.parseCall('{"p": 0.634, "why": "Third and short, they convert most of these."}'), { p: 0.63, why: "Third and short, they convert most of these." });
  assert.deepEqual(ai.parseCall("Sure! {\"p\": 72, \"why\": \"x\"}"), { p: 0.72, why: "x" });
  assert.equal(ai.parseCall("no idea"), null);
  assert.equal(ai.aiEnabled(), false, "no credential in tests: no AI seat");
  assert.match(ai.describe({ question: "Do they convert?", game: "Football", market: 0.44, model: 0.5, window: 30 }), /Room's market price: 44% YES/);

  const { code, tokens } = await setup("football");
  await lobby.mutate(code, (x, now) => lobby.openMarket(x, now));
  let asked = 0;
  const fake = async (input: { question: string; market: number }) => {
    asked++;
    assert.ok(input.question.length > 3 && input.market > 0);
    return { p: 0.8, why: "Short yardage." };
  };
  await lobby.maybeAskAi(code, fake);
  await lobby.maybeAskAi(code, fake);
  assert.equal(asked, 1, "one request per question");
  let l = (await lobby.getLobby(code, { gemini: false }))!;
  let v = lobby.publicView(l, tokens[0], "http://x");
  assert.deepEqual(v.market!.calls.ai, { p: null, why: null }, "hidden while trading is open");
  assert.equal(v.market!.calls.count, 0, "the AI is not counted as a person");
  await lobby.mutate(code, (x, now) => lobby.setCall(x, lobby.requirePlayer(x, tokens[0]), 0.6, now));
  l = await lobby.mutate(code, (x, now) => lobby.lockMarket(x, now));
  v = lobby.publicView(l, tokens[0], "http://x");
  assert.deepEqual(v.market!.calls.ai, { p: 0.8, why: "Short yardage." });
  assert.equal(v.market!.calls.crowd, 0.6, "the crowd is people only");
  l = await lobby.mutate(code, (x, now) => lobby.resolveMarket(x, "yes", now));
  v = lobby.publicView(l, tokens[0], "http://x");
  assert.deepEqual(v.market!.calls.round!.ai, { p: 0.8, pts: 84 });
  assert.deepEqual(v.callers.map((c) => c.name), ["Claude (AI)", "Sam"]);
  // A slow AI: the question locks before it answers; the call is dropped.
  await lobby.mutate(code, (x, now) => lobby.openMarket(x, now));
  await lobby.maybeAskAi(code, async () => {
    await lobby.mutate(code, (x, now) => void lobby.lockMarket(x, now));
    return { p: 0.3, why: "late" };
  });
  l = (await lobby.getLobby(code, { gemini: false }))!;
  assert.equal(l.market!.calls?.ai, undefined);
});

test("Calls only: a mode with no money; buying is refused, calls are the game", async () => {
  const { code, tokens } = await setup("football");
  await lobby.mutate(code, (x) => lobby.setMode(x, "calls"));
  let l = await lobby.mutate(code, (x, now) => lobby.openMarket(x, now));
  assert.equal(l.market!.mode, "calls");
  await assert.rejects(lobby.mutate(code, (x, now) => void lobby.buy(x, lobby.requirePlayer(x, tokens[0]), "yes", 100, now)), /Calls only tonight/);
  await lobby.mutate(code, (x, now) => lobby.setCall(x, lobby.requirePlayer(x, tokens[0]), 0.7, now));
  l = await lobby.mutate(code, (x, now) => lobby.resolveMarket(x, "yes", now));
  assert.equal(l.calls![l.order[0]]!.pts, 64);
  assert.equal(totalMoney(l), deposited(l));
  const { kioskScreen } = await import("../lib/kiosk.ts");
  const { MODE_CHOICES } = await import("../lib/kiosk.ts");
  assert.ok(MODE_CHOICES.includes("calls"));
  assert.ok(kioskScreen);
});

test("spending cap: refunds (a void, an unmatched offer) give the room back", async () => {
  const { code, tokens } = await setup("football");
  await lobby.mutate(code, (x, now) => lobby.openMarket(x, now));
  await lobby.mutate(code, (x, now) => void lobby.setCap(lobby.requirePlayer(x, tokens[0]), 300, now));
  await lobby.mutate(code, (x, now) => void lobby.buy(x, lobby.requirePlayer(x, tokens[0]), "yes", 300, now));
  let l = await lobby.mutate(code, (x, now) => lobby.voidMarket(x, "test", now));
  assert.equal(l.players[l.order[0]]!.staked, 0, "a voided stake is refunded and no longer counts");
  // Head to head: an offer nobody takes comes back at the lock.
  await lobby.mutate(code, (x) => lobby.setMode(x, "h2h"));
  await lobby.mutate(code, (x, now) => lobby.openMarket(x, now));
  await lobby.mutate(code, (x, now) => void lobby.makeOffer(x, lobby.requirePlayer(x, tokens[0]), "yes", 300, 2, now));
  await assert.rejects(lobby.mutate(code, (x, now) => void lobby.makeOffer(x, lobby.requirePlayer(x, tokens[0]), "yes", 100, 2, now)), /limit/);
  l = await lobby.mutate(code, (x, now) => lobby.lockMarket(x, now));
  assert.equal(l.players[l.order[0]]!.staked, 0);
  assert.equal(totalMoney(l), deposited(l));
});

test("scorecard: the crowd's free calls sit next to the room's money price", async () => {
  const { buildScorecard } = await import("../lib/scorecard.ts");
  const card = buildScorecard([
    { room: 0.6, model: 0.5, gemini: null, outcome: 1, crowd: 0.8 },
    { room: 0.4, model: 0.5, gemini: null, outcome: 0, crowd: 0.2 },
    { room: 0.5, model: 0.5, gemini: null, outcome: 1 },
  ]);
  assert.equal(card.crowd, 0.04);
  assert.match(card.verdict, /free calls beat the money market over 2/);
  const { code, tokens } = await setup("football");
  await lobby.mutate(code, (x, now) => lobby.openMarket(x, now));
  await lobby.mutate(code, (x, now) => lobby.setCall(x, lobby.requirePlayer(x, tokens[0]), 0.9, now));
  const l = await lobby.mutate(code, (x, now) => lobby.resolveMarket(x, "yes", now));
  assert.ok(Math.abs(l.scoreEntries!.at(-1)!.crowd! - 0.9) < 1e-9);
});

test("Calls only: no market means no 'beat the room', the scorecard's room is the crowd, the box shows names and calls", async () => {
  const { code, kiosk, tokens } = await setup("football");
  await lobby.mutate(code, (x) => lobby.setMode(x, "calls"));
  let s = await kioskScreen(kiosk, "http://x");
  await lobby.mutate(code, (x, now) => lobby.openMarket(x, now));
  await lobby.mutate(code, (x, now) => lobby.setCall(x, lobby.requirePlayer(x, tokens[0]), 0.9, now));
  let l = await lobby.mutate(code, (x, now) => lobby.resolveMarket(x, "yes", now));
  assert.equal(l.calls![l.order[0]]!.beat, 0, "no market price to beat");
  const e = l.scoreEntries!.at(-1)!;
  assert.ok(Math.abs(e.room - 0.9) < 1e-9 && e.crowd === undefined, "the room's forecast is its calls");
  s = await kioskScreen(kiosk, "http://x");
  assert.equal(s.screen, "result");
  assert.match(s.traded ?? "", /Calls only/);
  assert.equal(s.lockYes, 90, "the box's final chance is the crowd's call, not an untraded price");
  assert.equal(s.winners?.[0]?.label, "+96 pts");
  l = await lobby.mutate(code, (x, now) => lobby.endSession(x, now));
  s = await kioskScreen(kiosk, "http://x");
  assert.equal(s.leaderboard?.[0]?.label, "+96 pts");
});

test("500 messages: player-facing errors pass, plumbing is hidden in production", async () => {
  const { publicMessage } = await import("../lib/http.ts");
  const env = process.env as Record<string, string | undefined>;
  const was = env.NODE_ENV;
  env.NODE_ENV = "production";
  try {
    assert.equal(publicMessage(new Error("Your wallet has no USDC yet"), "Your wallet has no USDC yet"), "Your wallet has no USDC yet");
    assert.equal(publicMessage(new TypeError("x is not a function"), "x is not a function"), "Something went wrong. Try again.");
    assert.equal(publicMessage(new Error("fetch failed"), "fetch failed"), "Something went wrong. Try again.");
    assert.equal(publicMessage(new Error("Upstash: connection reset"), "Upstash: connection reset"), "Something went wrong. Try again.");
  } finally {
    env.NODE_ENV = was;
  }
  assert.equal(publicMessage(new TypeError("boom"), "boom"), "boom", "development shows everything");
});

test("head to head: your points against each friend on the questions you both called", async () => {
  const { code, tokens } = await setup("football");
  for (const [a, b, out] of [[0.8, 0.3, "yes"], [0.2, 0.6, "no"]] as const) {
    await lobby.mutate(code, (x, now) => lobby.openMarket(x, now));
    await lobby.mutate(code, (x, now) => lobby.setCall(x, lobby.requirePlayer(x, tokens[0]), a, now));
    await lobby.mutate(code, (x, now) => lobby.setCall(x, lobby.requirePlayer(x, tokens[1]), b, now));
    await lobby.mutate(code, (x, now) => lobby.resolveMarket(x, out, now));
  }
  const v = lobby.publicView((await lobby.getLobby(code))!, tokens[0], "http://x");
  assert.deepEqual(v.myCalls!.rivals, [{ name: "Alex", shared: 2, mine: 84 + 84, theirs: -96 + -44 }]);
});

test("sharpened crowd in a lobby: learned from settled questions only; the spread of calls stays hidden until the lock", async () => {
  const { code, kiosk, tokens } = await setup("football");
  await lobby.mutate(code, (x) => lobby.setMode(x, "calls"));
  const callAll = (ps: number[]) =>
    lobby.mutate(code, (x, now) => {
      ps.forEach((p, i) => lobby.setCall(x, lobby.requirePlayer(x, tokens[i]!), p, now));
    });
  // Four questions where the room leans the right way, but timidly.
  for (const [i, [ps, out]] of ([[[0.6, 0.65], "yes"], [[0.4, 0.35], "no"], [[0.62, 0.6], "yes"], [[0.38, 0.4], "no"]] as const).entries()) {
    await lobby.mutate(code, (x, now) => lobby.openCustom(x, { text: `Question ${i + 1}`, prior: 0.5, lockSecs: 60 }, now));
    await callAll([...ps]);
    await lobby.mutate(code, (x, now) => lobby.resolveMarket(x, out, now));
  }
  await lobby.mutate(code, (x, now) => lobby.openCustom(x, { text: "Question 5", prior: 0.5, lockSecs: 60 }, now));
  await callAll([0.6, 0.62]);
  let v = lobby.publicView((await lobby.getLobby(code))!, tokens[0], "http://x");
  assert.equal(v.market!.calls.spread, null, "nobody sees the others' calls while open");
  assert.equal(v.market!.calls.sharp, null);
  await lobby.mutate(code, (x, now) => lobby.lockMarket(x, now));
  v = lobby.publicView((await lobby.getLobby(code))!, tokens[0], "http://x");
  const sharp = v.market!.calls.sharp!;
  assert.ok(sharp.d > 1, `an underconfident room learns d > 1, got ${sharp.d}`);
  assert.ok(sharp.p > v.market!.calls.crowd!, "the sharpened call sits further from 50% than the crowd's");
  assert.deepEqual(v.market!.calls.spread!.map((c) => c.p), [0.6, 0.62]);
  assert.equal(lobby.sharpenFactor((await lobby.getLobby(code))!), sharp.d);
  // The box's locked pill carries it too.
  const { hwKioskFields } = await import("../lib/hw.ts");
  const tip = hwKioskFields((await lobby.getLobby(code))!).tip;
  assert.equal(tip?.label, "Crowd");
  assert.match(tip?.text ?? "", new RegExp(`sharp ${Math.round(sharp.p * 100)}%`));
  // And the locked headline is the crowd's call, with no money volume in Calls only.
  const scr = await kioskScreen(kiosk, "http://x");
  assert.equal(scr.yes, Math.round(v.market!.calls.crowd! * 100));
  assert.equal((scr as { volume?: number }).volume, undefined);
  assert.match(scr.traded ?? "", /Calls only/);
});

test("last one standing: picks from calls, the all-out rule, a winner, a new round; the lobby view", async () => {
  const { stepSurvivor } = await import("../lib/calls.ts");
  const c = (o: Record<string, number>) => Object.fromEntries(Object.entries(o).map(([k, p]) => [k, { p }]));
  // One caller is no contest.
  assert.equal(stepSurvivor(undefined, c({ a: 0.7 }), 1, "ai").round, 0);
  // Round 1: a, b, c and Claude call; Claude is not in it. b picks wrong, c picks nothing (50%).
  let s = stepSurvivor(undefined, c({ a: 0.7, b: 0.3, c: 0.5, ai: 0.9 }), 1, "ai");
  assert.deepEqual([s.round, s.alive, s.out, s.n], [1, ["a"], { b: 1, c: 1 }, 1].map((x, i) => (i === 1 ? [] : x)));
  assert.deepEqual(s.winners, ["a"], "one left wins the round at once");
  // Round 2 starts on the next called question, with everyone who called it: d alone is right and wins it.
  s = stepSurvivor(s, c({ a: 0.2, b: 0.4, d: 0.9 }), 1, "ai");
  assert.deepEqual([s.round, s.alive, s.out, s.winners], [2, [], { a: 1, b: 1 }, ["a", "d"]]);
  s = stepSurvivor(undefined, c({ a: 0.2, b: 0.4 }), 1, "ai");
  assert.deepEqual(s.alive.sort(), ["a", "b"], "everyone wrong at once: they all survive");
  // Not calling while still in is out.
  s = stepSurvivor(s, c({ a: 0.8 }), 1, "ai");
  assert.deepEqual([s.alive, s.out, s.winners], [[], { b: 2 }, ["a"]]);

  // In a Calls only lobby: three players, three questions.
  const { code, kiosk, tokens } = await setup("football");
  await lobby.mutate(code, (x) => lobby.setMode(x, "calls"));
  await lobby.mutate(code, (x, now) => {
    tokens.push(lobby.join(x, "Jo", now).token);
  });
  const call = (ps: (number | null)[]) =>
    lobby.mutate(code, (x, now) => ps.forEach((p, i) => p !== null && lobby.setCall(x, lobby.requirePlayer(x, tokens[i]!), p, now)));
  await lobby.mutate(code, (x, now) => lobby.openCustom(x, { text: "Question one", prior: 0.5, lockSecs: 60 }, now));
  await call([0.8, 0.7, 0.2]);
  await lobby.mutate(code, (x, now) => lobby.resolveMarket(x, "yes", now));
  let v = lobby.publicView((await lobby.getLobby(code))!, tokens[2], "http://x");
  assert.equal(v.survivor!.aliveCount, 2);
  assert.deepEqual(v.survivor!.me, { in: false, on: 1 });
  assert.equal(v.market!.calls.round!.knocked.length, 1);
  await lobby.mutate(code, (x, now) => lobby.openCustom(x, { text: "Question two", prior: 0.5, lockSecs: 60 }, now));
  await call([0.9, 0.6, null]);
  await lobby.mutate(code, (x, now) => lobby.resolveMarket(x, "no", now));
  v = lobby.publicView((await lobby.getLobby(code))!, tokens[0], "http://x");
  assert.equal(v.survivor!.aliveCount, 2, "both standing were wrong: both survive");
  await lobby.mutate(code, (x, now) => lobby.openCustom(x, { text: "Question three", prior: 0.5, lockSecs: 60 }, now));
  await call([0.9, 0.4, null]);
  await lobby.mutate(code, (x, now) => lobby.resolveMarket(x, "yes", now));
  v = lobby.publicView((await lobby.getLobby(code))!, tokens[0], "http://x");
  assert.equal(v.survivor!.live, false);
  assert.equal(v.market!.calls.round!.won, v.me!.name);
  assert.equal(v.survivor!.myWins, 1);
  // The box's summary line says so (plain text: older firmware shows it too).
  const traded = (await kioskScreen(kiosk, "http://x")).traded ?? "";
  assert.match(traded, /Sam wins/);
  assert.ok(new TextEncoder().encode(traded).length <= 39, "fits the firmware's 40-byte field");
  assert.equal(v.market!.calls.round!.meWon, true, "the phone learns it won by id, not by name");
  // Long or accented names never overflow the box's 40-byte field, and the cut never splits a character.
  const { fitBytes } = await import("../lib/kiosk.ts");
  for (const t of ["13 calls  ·  Christopher Ab wins", "13 calls  ·  Zoë-Éléonore Ç wins", "3 calls  ·  2 standing"]) {
    const f = fitBytes(t);
    assert.ok(new TextEncoder().encode(f).length <= 39, f);
    assert.ok(!f.includes("\uFFFD"));
  }
  assert.equal(fitBytes("3 calls  ·  2 standing"), "3 calls  ·  2 standing");
});

test("last one standing on a ladder: an uncalled last leg does not repeat the first leg's crown", async () => {
  const { code, tokens } = await setup("football");
  await lobby.mutate(code, (x, now) => lobby.openMoment(x, "moment:third_down", now));
  // Leg 1: Sam right, Alex wrong: Sam is crowned on the spot.
  await lobby.mutate(code, (x, now) => {
    lobby.setCall(x, lobby.requirePlayer(x, tokens[0]!), 0.8, now);
    lobby.setCall(x, lobby.requirePlayer(x, tokens[1]!), 0.3, now);
  });
  advance(21_000);
  let l = await lobby.mutate(code, (x, now) => lobby.resolveMarket(x, "yes", now));
  assert.equal(l.phase, "open", "the ladder moves on to its next leg");
  assert.equal(l.survivor!.winners.length, 1);
  // Leg 2: nobody calls. Its result must not show leg 1's crown or knockouts again.
  advance(21_000);
  l = await lobby.mutate(code, (x, now) => lobby.resolveMarket(x, "no", now));
  const v = lobby.publicView(l, tokens[0], "http://x");
  assert.equal(v.market!.calls.round?.won ?? null, null);
  assert.deepEqual(v.market!.calls.round?.knocked ?? [], []);
  assert.equal(l.survivor!.winners.length, 1, "the uncalled leg changed nothing");
});

test("your lean: a timid caller is told to push their calls out, from five calls on", async () => {
  const { code, tokens } = await setup("football");
  for (let i = 0; i < 6; i++) {
    await lobby.mutate(code, (x, now) => lobby.openCustom(x, { text: `Lean question ${i + 1}`, prior: 0.5, lockSecs: 60 }, now));
    // Always leans the right way, but only to 60%.
    await lobby.mutate(code, (x, now) => lobby.setCall(x, lobby.requirePlayer(x, tokens[0]!), i % 2 ? 0.4 : 0.6, now));
    const l = await lobby.mutate(code, (x, now) => lobby.resolveMarket(x, i % 2 ? "no" : "yes", now));
    const lean = lobby.publicView(l, tokens[0], "http://x").myCalls!.lean;
    if (i < 4) assert.equal(lean, null, "under five calls: no advice yet");
    else assert.ok(lean! > 1.15, `a timid caller's lean is over 1, got ${lean}`);
  }
});
