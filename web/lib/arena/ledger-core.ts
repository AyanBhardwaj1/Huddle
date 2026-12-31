// The arena ledger's shared core (docs/prd/03-ledger.md): the entry shape, its canonical form and Merkle proofs,
// with the hash function passed in so the same code runs on the server (node:crypto) and in the browser
// (WebCrypto). Pure: no imports.

export type Kind = "join" | "bet" | "cashout" | "order" | "cancel" | "payout" | "bailout";

export interface Entry {
  /** Position in the arena's journal, from 1. */
  n: number;
  t: number;
  round: number;
  kind: Kind;
  memo: string;
  /** Double-entry postings [account, points], sorted by account; they sum to zero. */
  post: [string, number][];
  /** The previous entry's hash (64 zeros before the first). */
  prev: string;
  hash: string;
}

export const GENESIS = "0".repeat(64);

/**
 * The exact string that is hashed: fixed field order, integers only, the memo JSON-escaped, so the server and a
 * browser produce byte-for-byte the same input. hash = H(canon(entry)), and canon includes prev, which chains them.
 */
export function canon(e: Omit<Entry, "hash">): string {
  const post = e.post.map(([a, x]) => `${a}=${Math.round(x)}`).join(",");
  return `huddle-ledger-v1|${e.n}|${e.t}|${e.round}|${e.kind}|${JSON.stringify(e.memo)}|${post}|${e.prev}`;
}

export type Step = { h: string; side: "L" | "R" };

/** Merkle root over leaf hashes: pairs hashed left to right as H(left ‖ right); an odd last node is carried up. */
export function merkleRoot(leaves: string[], h: (s: string) => string): string {
  if (!leaves.length) return GENESIS;
  let level = leaves;
  while (level.length > 1) {
    const next: string[] = [];
    for (let i = 0; i < level.length; i += 2) next.push(i + 1 < level.length ? h(level[i]! + level[i + 1]!) : level[i]!);
    level = next;
  }
  return level[0]!;
}

/** The sibling hashes from leaf `i` up to the root (carried-up levels add no step). */
export function merkleProof(leaves: string[], i: number, h: (s: string) => string): Step[] {
  const out: Step[] = [];
  let level = leaves;
  let idx = i;
  while (level.length > 1) {
    const sib = idx % 2 === 0 ? idx + 1 : idx - 1;
    if (sib < level.length) out.push({ h: level[sib]!, side: idx % 2 === 0 ? "R" : "L" });
    const next: string[] = [];
    for (let k = 0; k < level.length; k += 2) next.push(k + 1 < level.length ? h(level[k]! + level[k + 1]!) : level[k]!);
    level = next;
    idx = Math.floor(idx / 2);
  }
  return out;
}

export function verifyProof(leaf: string, proof: Step[], root: string, h: (s: string) => string): boolean {
  let x = leaf;
  for (const p of proof) x = p.side === "R" ? h(x + p.h) : h(p.h + x);
  return x === root;
}

/** The same check with an asynchronous hash (the browser's crypto.subtle). */
export async function verifyProofAsync(leaf: string, proof: Step[], root: string, h: (s: string) => Promise<string>): Promise<boolean> {
  let x = leaf;
  for (const p of proof) x = p.side === "R" ? await h(x + p.h) : await h(p.h + x);
  return x === root;
}

/** Balances by account from a list of entries. */
export function balances(entries: Entry[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const e of entries) for (const [a, x] of e.post) out[a] = (out[a] ?? 0) + x;
  return out;
}
