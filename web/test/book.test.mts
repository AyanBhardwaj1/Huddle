// The arena's exchange: matching, routing (docs/prd/02-exchange.md).
import { test } from "node:test";
import assert from "node:assert/strict";
import * as B from "../lib/arena/book.ts";
import * as M from "../lib/arena/market.ts";

let seq = 0;
const ord = (side: B.Side, px: number, lots: number, owner: string, key = "a"): B.Order => ({ id: ++seq, key, side, px, lots, left: lots, owner, name: owner, t: seq });

test("book: price-time priority, trades at the resting price, partial fills rest, self-trades are skipped", () => {
  const bk = B.newBook();
  B.match(bk, ord("ask", 40, 5, "ann"));
  B.match(bk, ord("ask", 35, 2, "bob"));
  B.match(bk, ord("ask", 35, 3, "cat")); // same price as bob, later
  B.match(bk, ord("bid", 20, 4, "dan"));
  assert.deepEqual(B.depth(bk, "a"), { bids: [[20, 4]], asks: [[35, 5], [40, 5]] });
  // A bid at 38 for 6 lots: bob's 2 then cat's 3 at 35 (oldest first), the last lot rests at 38.
  const f = B.match(bk, ord("bid", 38, 6, "eve"));
  assert.deepEqual(f.map((x) => [x.seller, x.px, x.lots]), [["bob", 35, 2], ["cat", 35, 3]]);
  assert.ok(f.every((x) => x.buyer === "eve" && x.maker === "ask"));
  assert.deepEqual(B.depth(bk, "a"), { bids: [[38, 1], [20, 4]], asks: [[40, 5]] });
  // Ann's own bid at 45 skips her own ask and rests above it (no self-trade).
  assert.equal(B.match(bk, ord("bid", 45, 1, "ann")).length, 0);
  // A seller hitting the bids gets the best bid first.
  const g = B.match(bk, ord("ask", 10, 3, "fay"));
  assert.deepEqual(g.map((x) => [x.buyer, x.px, x.lots]), [["ann", 45, 1], ["eve", 38, 1], ["dan", 20, 1]]);
  assert.equal(B.sideOf(bk, "a", "bid").reduce((s, o) => s + o.left, 0), 3);
  // Other outcomes are separate books.
  assert.deepEqual(B.depth(bk, "b"), { bids: [], asks: [] });
});

test("routing: buys never do worse than the market maker alone, and strictly better against a cheap ask", () => {
  const pool = M.openPool({ a: 0.3, b: 0.3, c: 0.4 }, 600);
  // No book: identical to the market maker.
  const r0 = B.routeBuy(pool, "a", [], 200);
  assert.ok(Math.abs(r0.total - r0.ammOnly) < 1e-9 && r0.legs.length === 1 && r0.legs[0]!.src === "amm");
  // An ask at 20 points a lot (0.20 a share) is cheaper than the market maker's 0.30: take it all first.
  const cheap = [ord("ask", 20, 3, "ann")];
  const r1 = B.routeBuy(pool, "a", cheap, 200);
  assert.equal(r1.legs[0]!.src, "book");
  assert.equal((r1.legs[0] as Extract<B.Leg, { src: "book" }>).lots, 3);
  assert.ok(r1.total > r1.ammOnly + 50, `routing gained ${r1.total - r1.ammOnly} shares`);
  assert.equal(r1.used, 200, "every point spent");
  // An ask above the market maker's price: buy from the market maker up to that price, then the ask, then again.
  const p = M.prices(pool).a!;
  const dear = [ord("ask", 33, 4, "bob")];
  const r2 = B.routeBuy(pool, "a", dear, 400);
  assert.equal(r2.legs[0]!.src, "amm");
  const firstAmm = r2.legs[0] as Extract<B.Leg, { src: "amm" }>;
  assert.ok(Math.abs(firstAmm.points - Math.floor(M.moveTo(p, 0.33, 600).points)) <= 1, "stops where its price meets the ask");
  assert.ok(r2.legs.some((l) => l.src === "book"));
  assert.ok(r2.total >= r2.ammOnly - 1e-9, "never worse");
  // Brute force: no split of the 400 points between the ask lots and the market maker beats the router.
  let best = 0;
  for (let lots = 0; lots <= 4; lots++) best = Math.max(best, lots * 100 + M.sharesFor(pool, "a", 400 - lots * 33));
  assert.ok(r2.total >= best - 1, `router ${r2.total.toFixed(1)} vs best split ${best.toFixed(1)}`);
  // The pool passed in is untouched (the router plans on a copy).
  assert.ok(Math.abs(M.prices(pool).a! - p) < 1e-12);
  // An ask it cannot afford a whole lot of is ignored.
  const r3 = B.routeBuy(pool, "a", [ord("ask", 25, 5, "cat")], 20);
  assert.ok(r3.legs.every((l) => l.src === "amm"));
});

test("routing: sells go to a bid that pays more than the market maker, and never get less than it alone", () => {
  const pool = M.openPool({ a: 0.3, b: 0.7 }, 500);
  M.buy(pool, "a", 300);
  const p = M.prices(pool).a!;
  const r0 = B.routeSell(pool, "a", [], 450);
  assert.equal(r0.total, r0.ammOnly);
  // A bid well above the market maker's price takes whole lots first; the leftover shares go to the market maker.
  const hi = Math.min(99, Math.ceil(p * 100) + 15);
  const r1 = B.routeSell(pool, "a", [ord("bid", hi, 3, "ann")], 450);
  assert.equal(r1.legs[0]!.src, "book");
  assert.equal((r1.legs[0] as Extract<B.Leg, { src: "book" }>).lots, 3);
  assert.ok(r1.total > r1.ammOnly, `routing gained ${r1.total - r1.ammOnly} points`);
  assert.ok(Math.abs(r1.used - 450) < 1e-9);
  // A bid below the market maker's price: sell to the market maker down to the bid, then the bid.
  const lo = Math.max(1, Math.floor(p * 100) - 6);
  const r2 = B.routeSell(pool, "a", [ord("bid", lo, 10, "bob")], 900);
  assert.equal(r2.legs[0]!.src, "amm");
  assert.ok(r2.total >= r2.ammOnly, "never worse");
  // Under one lot left: no bid can take it.
  const r3 = B.routeSell(pool, "a", [ord("bid", 99, 10, "cat")], 60);
  assert.ok(r3.legs.every((l) => l.src === "amm"));
});

test("exchange in the arena: escrow, fills, refunds, routing through a friend's ask, cancel at close, conservation", async () => {
  const S = await import("../lib/arena/service.ts");
  const T0 = Date.UTC(2026, 11, 31, 18, 0, 0);
  const s = S.makeLeague("token-ex-owner-aaaaaaaaaaaaaaaa", { name: "Exchange", start: 5000 }, T0, "EXCHG");
  const ann = "token-ex-ann-aaaaaaaaaaaaaaaaaaa";
  const bob = "token-ex-bob-bbbbbbbbbbbbbbbbbbb";
  const cat = "token-ex-cat-ccccccccccccccccccc";
  const t = T0 + 1000;
  // Everyone's wealth if `id` wins: points + locked bid points + the agent's shares and lots (each share pays 1).
  const wealth = (id: string) => {
    let w = 0;
    for (const [tok, b] of Object.entries(s.bettors)) {
      w += b.points + (b.shares[id] ?? 0);
      for (const o of s.book?.orders ?? []) if (o.owner === tok) w += o.side === "bid" ? o.left * o.px : o.key === id ? o.left * 100 : 0;
    }
    return w;
  };
  // Ann buys 400 shares' worth from the market maker, then offers 3 lots below its price.
  S.placeBet(s, ann, "Ann", "trend-rider", 200, t);
  const annShares = s.bettors[ann]!.shares["trend-rider"]!;
  assert.ok(annShares > 300);
  const ammPx = M.prices(s.pool)["trend-rider"]!;
  const askPx = Math.max(1, Math.floor(ammPx * 100) - 8);
  assert.throws(() => S.placeOrder(s, ann, { key: "trend-rider", side: "ask", lots: 50, px: askPx }, t), /You hold/);
  assert.throws(() => S.placeOrder(s, ann, { key: "trend-rider", side: "ask", lots: 1, px: 100 }, t), /1 to 99/);
  assert.throws(() => S.placeOrder(s, ann, { key: "nobody", side: "ask", lots: 1, px: 10 }, t), /No such market/);
  const placed = S.placeOrder(s, ann, { key: "trend-rider", side: "ask", lots: 3, px: askPx }, t);
  assert.equal(placed.fills.length, 0);
  assert.ok(Math.abs(s.bettors[ann]!.shares["trend-rider"]! - (annShares - 300)) < 1e-9, "300 shares locked in the ask");
  // Bob's one-tap bet routes through Ann's cheaper ask first.
  const bobBefore = s.bettors[bob]?.points ?? 5000;
  const sh = S.placeBet(s, bob, "Bob", "trend-rider", 300, t);
  const r = S.takeRoute()!;
  assert.equal(r.legs[0]!.src, "book", "Ann's cheaper ask first");
  assert.ok(r.total > r.ammOnly, `routing got ${(r.total - r.ammOnly).toFixed(1)} more shares than the market maker alone`);
  assert.equal(S.takeRoute(), null, "read once");
  assert.ok(sh > 300, "bought Ann's 3 lots and more from the market maker");
  assert.equal(s.bettors[bob]!.points, bobBefore - 300);
  assert.equal(s.bettors[ann]!.points, 5000 - 200 + 3 * askPx, "Ann was paid at her price");
  assert.equal(s.book!.orders.length, 0, "her ask is filled and gone");
  assert.equal(s.book!.tape.length, 1);
  assert.equal(s.book!.tape[0]!.sellerName, "Ann");
  // A resting bid locks its points; a crossing ask fills at the bid's price.
  S.placeOrder(s, cat, { key: "trend-rider", side: "bid", lots: 2, px: 30, name: "Cat" }, t);
  assert.equal(s.bettors[cat]!.points, 5000 - 60);
  const sold = S.placeOrder(s, bob, { key: "trend-rider", side: "ask", lots: 1, px: 25 }, t);
  assert.deepEqual(sold.fills.map((f) => [f.buyer, f.px, f.lots]), [[cat, 30, 1]], "trades at the resting bid's price");
  assert.equal(s.bettors[cat]!.shares["trend-rider"], 100);
  // Ann's ask at 20 crosses Cat's last resting lot at 30 and fills at once, at 30 (the resting price).
  const crossed = S.placeOrder(s, ann, { key: "trend-rider", side: "ask", lots: 1, px: 20 }, t);
  assert.deepEqual(crossed.fills.map((f) => [f.buyer, f.px]), [[cat, 30]]);
  assert.equal(crossed.order, null, "nothing left to rest");
  // A crossing bid above a resting ask gets the difference back.
  S.placeOrder(s, ann, { key: "trend-rider", side: "ask", lots: 1, px: 20 }, t);
  const catPts = s.bettors[cat]!.points;
  const hit = S.placeOrder(s, cat, { key: "trend-rider", side: "bid", lots: 1, px: 35 }, t);
  assert.equal(hit.fills[0]!.px, 20);
  assert.equal(s.bettors[cat]!.points, catPts - 20, "locked 35, paid 20, got 15 back");
  // Self-trade prevention: Cat's own resting bid is skipped by Cat's own ask.
  S.placeOrder(s, cat, { key: "trend-rider", side: "bid", lots: 1, px: 30 }, t);
  const own = S.placeOrder(s, cat, { key: "trend-rider", side: "ask", lots: 1, px: 10 }, t);
  assert.equal(own.fills.length, 0);
  // Cancel gives back exactly what was locked.
  const before = s.bettors[cat]!.points;
  const bidId = s.book!.orders.find((o) => o.owner === cat && o.side === "bid")!.id;
  S.cancelOrder(s, cat, bidId);
  assert.equal(s.bettors[cat]!.points, before + 30);
  assert.throws(() => S.cancelOrder(s, ann, bidId), /No such open order/);
  // Book trades only move what members already had: wealth if trend-rider wins is unchanged by them.
  const wb = wealth("trend-rider");
  S.placeOrder(s, ann, { key: "trend-rider", side: "bid", lots: 4, px: 12 }, t);
  S.placeOrder(s, bob, { key: "trend-rider", side: "ask", lots: 2, px: 11 }, t);
  assert.ok(Math.abs(wealth("trend-rider") - wb) < 1e-6, "book trades conserve points and shares");
  // A routed cash-out sells to a bid that pays more than the market maker.
  const pNow = M.prices(s.pool)["trend-rider"]!;
  S.placeOrder(s, ann, { key: "trend-rider", side: "bid", lots: 1, px: Math.min(99, Math.ceil(pNow * 100) + 20) }, t);
  const bobHeld = s.bettors[bob]!.shares["trend-rider"]!;
  const ammAlone = Math.floor(M.sellValue(s.pool, "trend-rider", bobHeld));
  const got = S.cashOut(s, bob, "trend-rider", t);
  assert.ok(got > ammAlone, `routed ${got} vs market maker alone ${ammAlone}`);
  // Betting closes: every order is cancelled and refunded before the round settles.
  S.placeOrder(s, ann, { key: "trend-rider", side: "bid", lots: 1, px: 5 }, t);
  const annPts = s.bettors[ann]!.points;
  const locked = s.book!.orders.filter((o) => o.owner === ann && o.side === "bid").reduce((a, o) => a + o.left * o.px, 0);
  S.cancelAll(s);
  assert.equal(s.book!.orders.length, 0);
  assert.equal(s.bettors[ann]!.points, annPts + locked);
  assert.throws(() => S.placeOrder(s, ann, { key: "trend-rider", side: "bid", lots: 1, px: 5 }, s.round.end - 1000), /closed/);
});
