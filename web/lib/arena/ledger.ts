// The arena ledger, server side (docs/prd/03-ledger.md): a double-entry journal of every change to a member's
// points, hash chained, buffered in the arena record and flushed to its own key under the arena's lock, with a
// Merkle seal per settled round.
//
// Entries are derived, not declared: journal() snapshots every member's spendable and locked points, runs the
// operation, and posts exactly what changed, balanced by one house account. So no code path can move points
// without an entry, and book trades between two members balance on their own (the house posting is zero).
import { createHash } from "node:crypto";
import { kvGet, kvSet } from "../store";
import { GENESIS, canon, merkleProof, merkleRoot, type Entry, type Kind, type Step } from "./ledger-core";

export const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

export interface Seal {
  round: number;
  root: string;
  count: number;
  first: number;
  last: number;
  /** The chain head after the round's last entry. */
  head: string;
  t: number;
}

/** The ledger fields an arena record carries (kept structural so this file does not import the service). */
export interface Journaled {
  round: { id: number };
  bettors: Record<string, { pid: string; points: number }>;
  book?: { orders: { owner: string; side: string; left: number; px: number }[] };
  league?: { code: string };
  jbuf?: Entry[];
  jhead?: string;
  jseq?: number;
  seals?: Seal[];
}

const HOUSE: Record<Kind, string> = { join: "house:grant", bailout: "house:grant", bet: "house:amm", cashout: "house:amm", order: "house:amm", cancel: "house:amm", payout: "house:payout" };
export const KEEP_ENTRIES = 4000;
export const KEEP_SEALS = 100;

function snapshot(s: Journaled): Map<string, { pid: string; cash: number; locked: number }> {
  const locked = new Map<string, number>();
  for (const o of s.book?.orders ?? []) if (o.side === "bid") locked.set(o.owner, (locked.get(o.owner) ?? 0) + o.left * o.px);
  const out = new Map<string, { pid: string; cash: number; locked: number }>();
  for (const [tok, b] of Object.entries(s.bettors)) out.set(tok, { pid: b.pid, cash: b.points, locked: locked.get(tok) ?? 0 });
  return out;
}

/** Append one entry (if anything changed) to the arena's buffer, chained to the head. */
export function post(s: Journaled, kind: Kind, memo: string, t: number, legs: [string, number][]): Entry | null {
  const sum = new Map<string, number>();
  for (const [a, x] of legs) if (x) sum.set(a, (sum.get(a) ?? 0) + x);
  const member = [...sum.entries()].filter(([, x]) => x !== 0);
  if (!member.length) return null;
  const total = member.reduce((a, [, x]) => a + x, 0);
  if (total !== 0) member.push([HOUSE[kind], -total]);
  member.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const e: Omit<Entry, "hash"> = { n: (s.jseq ?? 0) + 1, t, round: s.round.id, kind, memo: memo.slice(0, 120), post: member, prev: s.jhead ?? GENESIS };
  const full: Entry = { ...e, hash: sha256(canon(e)) };
  (s.jbuf ??= []).push(full);
  s.jseq = full.n;
  s.jhead = full.hash;
  return full;
}

/** Run `fn` and journal what it changed in members' points as one entry. Returns fn's result. */
export function journal<T>(s: Journaled, kind: Kind, memo: string | ((out: T) => string), t: number, fn: () => T): T {
  const before = snapshot(s);
  const out = fn();
  const after = snapshot(s);
  const legs: [string, number][] = [];
  for (const tok of new Set([...before.keys(), ...after.keys()])) {
    const a = before.get(tok);
    const b = after.get(tok);
    const pid = (b ?? a)!.pid;
    const dc = (b?.cash ?? 0) - (a?.cash ?? 0);
    const dl = (b?.locked ?? 0) - (a?.locked ?? 0);
    if (dc) legs.push([`m:${pid}`, dc]);
    if (dl) legs.push([`m:${pid}:locked`, dl]);
  }
  post(s, kind, typeof memo === "function" ? memo(out) : memo, t, legs);
  return out;
}

export const ledgerKey = (s: Journaled) => `arena:ledger:${s.league?.code ?? "public"}`;

interface Stored {
  entries: Entry[];
  seals: Seal[];
}

export async function readLedger(s: Journaled): Promise<Stored> {
  const raw = await kvGet(ledgerKey(s));
  const kept: Stored = raw ? (JSON.parse(raw) as Stored) : { entries: [], seals: [] };
  // Entries still in the buffer belong at the end (a read between writes sees them too).
  const last = kept.entries[kept.entries.length - 1]?.n ?? 0;
  return { entries: [...kept.entries, ...(s.jbuf ?? []).filter((e) => e.n > last)], seals: kept.seals };
}

/** Seal every finished round that has entries and no seal yet (rounds before the arena's current one). */
export function sealRounds(st: Stored, current: number, t: number): Seal[] {
  const sealed = new Set(st.seals.map((x) => x.round));
  const made: Seal[] = [];
  const rounds = [...new Set(st.entries.map((e) => e.round))].filter((r) => r < current && !sealed.has(r)).sort((a, b) => a - b);
  for (const r of rounds) {
    const es = st.entries.filter((e) => e.round === r);
    const seal: Seal = { round: r, root: merkleRoot(es.map((e) => e.hash), sha256), count: es.length, first: es[0]!.n, last: es[es.length - 1]!.n, head: es[es.length - 1]!.hash, t };
    st.seals.push(seal);
    made.push(seal);
  }
  st.seals.sort((a, b) => a.round - b.round);
  if (st.seals.length > KEEP_SEALS) st.seals.splice(0, st.seals.length - KEEP_SEALS);
  return made;
}

/** Move buffered entries to the ledger's own key and seal finished rounds. Call under the arena's lock. */
export async function flushLedger(s: Journaled, t: number): Promise<void> {
  const st = await readLedger(s);
  sealRounds(st, s.round.id, t);
  // Keep whole rounds where possible: trim from the oldest entries.
  if (st.entries.length > KEEP_ENTRIES) st.entries.splice(0, st.entries.length - KEEP_ENTRIES);
  await kvSet(ledgerKey(s), JSON.stringify(st), s.league ? { px: 30 * 24 * 3600_000 } : {});
  s.jbuf = [];
  s.seals = st.seals.slice(-5);
}

/** A member's statement: their entries (newest first) with running balances, and Merkle proofs for sealed ones. */
export function statement(st: Stored, pid: string, limit = 300) {
  const mine = st.entries.filter((e) => e.post.some(([a]) => a === `m:${pid}` || a === `m:${pid}:locked`));
  let cash = 0;
  let locked = 0;
  const lines = mine.map((e) => {
    const dc = e.post.find(([a]) => a === `m:${pid}`)?.[1] ?? 0;
    const dl = e.post.find(([a]) => a === `m:${pid}:locked`)?.[1] ?? 0;
    cash += dc;
    locked += dl;
    return { e, dc, dl, cash, locked };
  });
  const byRound = new Map<number, Entry[]>();
  for (const e of st.entries) {
    if (!byRound.has(e.round)) byRound.set(e.round, []);
    byRound.get(e.round)!.push(e);
  }
  const sealOf = new Map(st.seals.map((x) => [x.round, x]));
  return {
    pid,
    // The ledger keeps a window; balances before the oldest kept entry are not shown, so "from" says where it starts.
    from: st.entries[0]?.n ?? 0,
    lines: lines.slice(-limit).reverse().map(({ e, dc, dl, cash, locked }) => {
      const seal = sealOf.get(e.round);
      const es = byRound.get(e.round)!;
      const proof: Step[] | null = seal && es.length === seal.count ? merkleProof(es.map((x) => x.hash), es.indexOf(e), sha256) : null;
      return { entry: e, cash: dc, locked: dl, balance: cash, lockedBalance: locked, proof };
    }),
    seals: st.seals.slice(-20).reverse(),
  };
}
