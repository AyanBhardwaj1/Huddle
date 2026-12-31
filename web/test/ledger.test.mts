// The arena ledger: canonical form, chain, Merkle seals and proofs, and reconciliation (docs/prd/03-ledger.md).
import { test } from "node:test";
import assert from "node:assert/strict";
import * as L from "../lib/arena/ledger-core.ts";
import * as G from "../lib/arena/ledger.ts";
import * as M from "../lib/arena/market.ts";
import * as E from "../lib/arena/engine.ts";
import { rng } from "../lib/arena/core.ts";

const h = G.sha256;

test("ledger core: canonical form is fixed, the chain breaks on any edit, postings balance", () => {
  const e: Omit<L.Entry, "hash"> = { n: 1, t: 1798700000000, round: 3, kind: "bet", memo: 'say "hi" | 100', post: [["house:amm", 100], ["m:abc", -100]], prev: L.GENESIS };
  assert.equal(L.canon(e), `huddle-ledger-v1|1|1798700000000|3|bet|"say \\"hi\\" | 100"|house:amm=100,m:abc=-100|${L.GENESIS}`);
  // A known vector, so a browser implementation can be checked against the server's.
  assert.equal(h("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  const s: G.Journaled = { round: { id: 1 }, bettors: { tokA: { pid: "a", points: 1000 }, tokB: { pid: "b", points: 1000 } } };
  G.journal(s, "bet", "A bets 100", 1, () => (s.bettors.tokA!.points -= 100));
  G.journal(s, "order", "A pays B 40 on the book", 2, () => {
    s.bettors.tokA!.points -= 40;
    s.bettors.tokB!.points += 40;
  });
  G.journal(s, "bet", "nothing changed", 3, () => undefined);
  assert.equal(s.jbuf!.length, 2, "no entry when nothing moved");
  for (const x of s.jbuf!) assert.equal(x.post.reduce((a, [, v]) => a + v, 0), 0, "every entry balances");
  assert.deepEqual(s.jbuf![1]!.post, [["m:a", -40], ["m:b", 40]], "a trade between members needs no house posting");
  assert.deepEqual(s.jbuf![0]!.post, [["house:amm", 100], ["m:a", -100]]);
  // The chain: each prev is the last hash; editing an old entry changes its hash and breaks the next link.
  const [e1, e2] = s.jbuf!;
  assert.equal(e2!.prev, e1!.hash);
  assert.equal(h(L.canon(e1!)), e1!.hash);
  const forged = { ...e1!, post: [["house:amm", 10], ["m:a", -10]] as [string, number][] };
  assert.notEqual(h(L.canon(forged)), e1!.hash);
});

test("ledger core: Merkle proofs verify for every leaf of 1 to 40 leaves and fail for a wrong one", async () => {
  for (let n = 1; n <= 40; n++) {
    const leaves = Array.from({ length: n }, (_, i) => h(`leaf-${n}-${i}`));
    const root = L.merkleRoot(leaves, h);
    for (let i = 0; i < n; i++) {
      const proof = L.merkleProof(leaves, i, h);
      assert.ok(L.verifyProof(leaves[i]!, proof, root, h), `n=${n} i=${i}`);
      assert.ok(proof.length <= Math.ceil(Math.log2(n)), "log-size proofs");
      if (n > 1) assert.ok(!L.verifyProof(h("forged"), proof, root, h));
    }
  }
  // The async path (as the browser runs it) agrees.
  const leaves = ["a", "b", "c", "d", "e"].map(h);
  const root = L.merkleRoot(leaves, h);
  assert.ok(await L.verifyProofAsync(leaves[4]!, L.merkleProof(leaves, 4, h), root, async (x) => h(x)));
  assert.equal(L.merkleRoot([leaves[0]!], h), leaves[0], "one leaf is its own root");
});

test("reconciliation: after random joins, bets, orders, fills, cancels, cash-outs and settlements, the journal is the balance", async () => {
  const S = await import("../lib/arena/service.ts");
  const T0 = Date.UTC(2026, 11, 31, 20, 0, 0);
  const walk = (n: number, seed: number, p0: number) => {
    const r = rng(seed);
    const px = [p0];
    for (let i = 1; i < n; i++) px.push(px[i - 1]! * Math.exp(0.003 * (r() * 2 - 1)));
    return px;
  };
  const tape = { t: Array.from({ length: 400 }, (_, i) => T0 - (399 - i) * 60_000), assets: Object.fromEntries([["BTC", 40_000, 1], ["ETH", 2_000, 2], ["SOL", 150, 3], ["PAXG", 2_400, 4]].map(([id, p0, sd]) => [id as string, { id: id as string, label: id as string, kind: id === "PAXG" ? "gold" : "crypto", source: "test", px: walk(400, sd as number, p0 as number) }])) } as unknown as Parameters<typeof S.advance>[1];
  const s = S.makeLeague("token-ledger-owner-aaaaaaaaaaaa", { name: "Ledger", start: 3000 }, T0, "LDGER");
  const toks = Array.from({ length: 6 }, (_, i) => `token-ledger-${i}-${"x".repeat(20)}`);
  const r = rng(7);
  const pick = <T,>(xs: T[]) => xs[Math.floor(r() * xs.length)]!;
  const check = (where: string) => {
    const bal = L.balances(s.jbuf ?? []);
    let total = 0;
    for (const [tok, b] of Object.entries(s.bettors)) {
      assert.equal(bal[`m:${b.pid}`] ?? 0, b.points, `${where}: ${b.name}'s spendable points`);
      const locked = (s.book?.orders ?? []).filter((o) => o.owner === tok && o.side === "bid").reduce((a, o) => a + o.left * o.px, 0);
      assert.equal(bal[`m:${b.pid}:locked`] ?? 0, locked, `${where}: ${b.name}'s locked points`);
    }
    for (const x of Object.values(bal)) total += x;
    assert.equal(total, 0, `${where}: the books balance`);
    for (let i = 1; i < (s.jbuf ?? []).length; i++) assert.equal(s.jbuf![i]!.prev, s.jbuf![i - 1]!.hash, `${where}: chain`);
  };
  let t = T0 + 1000;
  let ops = 0;
  for (let round = 0; round < 3; round++) {
    for (let k = 0; S.bettingOpen(s, t + 1000) && k < 150; k++) {
      ops++;
      t += 4000;
      const tok = pick(toks);
      const agent = pick(Object.keys(s.pool.q));
      const kind = pick(["win", "win", "profit", "loss"] as const);
      const key = kind === "win" ? agent : `${kind === "profit" ? "py" : "pn"}:${agent}`;
      const op = r();
      try {
        if (op < 0.35) S.placeBet(s, tok, `P${tok[13]}`, agent, 1 + Math.floor(r() * 300), t, kind);
        else if (op < 0.6) S.placeOrder(s, tok, { key, side: "bid", lots: 1 + Math.floor(r() * 3), px: 1 + Math.floor(r() * 98) }, t);
        else if (op < 0.78) {
          const held = Math.floor((s.bettors[tok]?.shares[key] ?? 0) / 100);
          if (held) S.placeOrder(s, tok, { key, side: "ask", lots: 1 + Math.floor(r() * held), px: 1 + Math.floor(r() * 98) }, t);
        } else if (op < 0.9) {
          const mine = (s.book?.orders ?? []).filter((o) => o.owner === tok);
          if (mine.length) S.cancelOrder(s, tok, pick(mine).id, t);
        } else {
          const held = Object.keys(s.bettors[tok]?.shares ?? {}).filter((k) => (s.bettors[tok]!.shares[k] ?? 0) > 0.01);
          if (held.length) S.cashOut(s, tok, pick(held), t);
        }
      } catch (e) {
        assert.ok(e instanceof Error && /points|hold|closed|order|market|Lots|Price|Bet at least/i.test(e.message), `unexpected: ${e}`);
      }
      S.takeRoute();
      check(`op ${ops}`);
    }
    // Run to the end of the round: betting closes (orders cancelled), the round settles, bailouts.
    const end = s.round.end;
    for (; t < end; t += E.STEP_MS) {
      S.advance(s, tape, t);
      check(`step at ${t}`);
    }
    S.advance(s, tape, t);
    check(`after round ${round + 1}`);
  }
  const kinds = new Set((s.jbuf ?? []).map((e) => e.kind));
  for (const k of ["join", "bet", "order", "cancel", "payout"]) assert.ok(kinds.has(k as L.Kind), `saw a ${k} entry`);
  assert.ok(ops > 50, `ran ${ops} operations`);
  // Seals: round 1 and 2 sealed with roots that match their entries; statements prove inclusion.
  const st = { entries: [...(s.jbuf ?? [])], seals: [] as G.Seal[] };
  G.sealRounds(st, s.round.id, t);
  assert.ok(st.seals.length >= 2);
  const me = s.bettors[toks[0]!]!;
  const stmt = G.statement(st, me.pid);
  assert.equal(stmt.lines[0]!.balance, me.points, "the statement's latest balance is the balance");
  const sealOf = new Map(st.seals.map((x) => [x.round, x]));
  for (const l of stmt.lines) if (l.proof) assert.ok(L.verifyProof(l.entry.hash, l.proof, sealOf.get(l.entry.round)!.root, h));
  assert.ok(stmt.lines.some((l) => l.proof), "some lines are sealed");
});

test("ledger: an arena that predates the ledger opens it with every member's balance", async () => {
  const S = await import("../lib/arena/service.ts");
  const s = S.initial(Date.UTC(2026, 11, 31));
  s.bettors["token-old-member-aaaaaaaaaaaaaaaa"] = { pid: "old", name: "Old", points: 777, round: 1, shares: {}, spent: 0, won: 0 };
  S.openLedger(s, 1);
  assert.equal(s.jbuf!.length, 1);
  assert.deepEqual(s.jbuf![0]!.post, [["house:grant", -777], ["m:old", 777]]);
  S.openLedger(s, 2);
  assert.equal(s.jbuf!.length, 1, "only once");
  void M;
});
