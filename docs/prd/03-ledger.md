# PRD 3: Ledger (every point accounted for)

## Problem

Points move in many ways now: bets through the market maker, trades on the book, locked bids, cancels, cash-outs,
payouts, ties, bailouts, a league's starting stake. A balance is just a number. When a player asks "where did my
points go?" there is no answer, and when the code has a bug that creates or loses points nobody would notice.

## Who it is for

Every player, through a statement they can read and check. And the project, which gets a reconciliation test that
catches any code path that moves points without saying so.

## What we build

- **A journal.** Every change to a member's points or locked points is one entry: when, which round, what kind
  (join, bet, cash-out, order, fill, cancel, payout, bailout), a plain memo, and its postings. Postings are double
  entry: member accounts (`m:<id>` for spendable points, `m:<id>:locked` for points in open bids) and house accounts
  (`house:amm`, `house:payout`, `house:grant`), and every entry's postings sum to zero.
- **A hash chain.** Each entry carries the hash of the one before it: `hash = SHA-256(prev ‖ canonical entry)`.
  Changing any old entry breaks every hash after it.
- **Round seals.** When a round settles, its entries are sealed with a Merkle root (SHA-256, pairs hashed in
  order, an odd last node carried up). Seals are public in the arena's view.
- **Your statement.** A "Statement" tab: every entry that touched you, with the running balance, the round seals,
  and a "Verify in my browser" button that recomputes each entry's hash and its Merkle proof against the published
  root with the browser's own SHA-256 (WebCrypto), without trusting the server's word. Download as CSV.
- **Reconciliation.** For every member, the sum of their journal postings equals their balance. Tests run random
  sequences of every operation and check this after each one.

## Technical design

- `lib/arena/ledger-core.ts` (pure, shared with the browser): entry shape, the canonical serialisation (fixed field
  order, integers and fixed decimals only), Merkle tree and proofs over a hash function passed in.
- `lib/arena/ledger.ts` (server): SHA-256 from `node:crypto`; `journal(s, kind, memo, fn)` snapshots every member's
  spendable and locked points, runs the operation, and writes one entry whose member postings are the changes and
  whose house posting balances them. Book trades between two members therefore balance by themselves (house posting
  zero), and nothing can move points without an entry, because the entry is derived from what actually changed.
- Storage: new entries buffer in the arena record (`jbuf`, with `jhead` and `jseq`) and are flushed to
  `arena:ledger:<arena>` (the last 4,000 entries and 100 seals) under the same lock as the arena, so the two never
  disagree. Polls that change nothing write nothing.
- API: `GET /api/arena/statement[?league=CODE]` returns your entries (newest 300), the seals, and for each sealed
  entry its Merkle proof; `?format=csv` downloads it.

## Done means

- Unit tests: canonical form is stable; any edit to an entry breaks the chain; Merkle proofs verify for every leaf
  of trees of 1 to 40 leaves and fail for a wrong leaf; postings always sum to zero; reconciliation holds after a
  randomised sequence of joins, bets, orders, fills, cancels, cash-outs, settlements and bailouts.
- Live: place a bet, cash out, rest and cancel a bid, wait for a settlement, and see each on the statement; the
  browser verification passes; editing a downloaded entry and re-verifying fails.

## Not now

- Shares in the journal (positions are memo only; the journal is in points).
- Publishing seals outside the site (a public chain or a transparency log).
