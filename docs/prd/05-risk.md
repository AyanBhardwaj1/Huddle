# PRD 5: Risk (what your bets can do, and what the house can lose)

## Problem

The bet slip says what a bet costs and what the simulation thinks it is worth on average. It does not say what can
happen. Two bets on agents that hold the same coins are one bet twice; a slip of "wins" and "flat or down" bets can
hedge itself into nothing. And the market maker on the other side has a book of its own that nobody can see.

## Who it is for

Bettors who hold more than one position, anyone deciding whether to cash out, and the curious who want to see the
house's side of an LMSR.

## What we build

- **Your risk, per scenario.** The fair-odds simulation already draws thousands of futures for the round's
  remaining minutes. For each one we settle your whole slip exactly as the round would (winner shares split across
  a tie, both sides of every "in profit" prop) and get the distribution of what your slip pays. From it:
  - expected payout, next to what cashing out everything now would get you;
  - the chance it pays nothing;
  - 95% value at risk and expected shortfall, measured against cashing out now: how much worse than cashing out
    the worst one in twenty futures is, and how bad those futures are on average;
  - the shape: each distinct payout and its probability (or binned when there are many).
- **What-if on the bet slip.** Before you place a bet, the same numbers for your slip with that bet added, so you
  can see whether it adds risk or hedges what you hold. The added shares are the routed fill (book and market
  maker), not a guess.
- **The house book.** For the round's winner market: what the market maker makes or loses if each agent wins
  (points collected minus shares it must pay), its worst case next to the LMSR bound b ln N, and its expected
  result under the fair odds. Shown to everyone.

## Technical design

- `lib/arena/market.ts`: the simulation's scenario loop is factored into `eachScenario`, so the fair odds and the
  risk numbers come from the same generator, seed and covariance. `simulate` is unchanged in output.
- `lib/arena/risk.ts`, pure: `slipPayout` (settles a slip in one scenario: winners within half a cent split,
  props against the bankroll), `payouts` (one pass over the scenarios for several slips at once, so the before and
  after of a what-if see the same futures), `riskOf` (EV, sd, P(zero), VaR and ES at 95% against a basis, the
  quantiles, the shape), `makerPnl` and `houseBook`.
- `POST /api/arena/risk {league?, key?, points?}`: your slip's report, and with a key and points the report with
  that bet added, using a dry run of the smart router. 1,500 scenarios, seeded by the round and step so a report
  is stable between polls. The view carries `house` for everyone.

## Done means

- Unit tests: `eachScenario` reproduces `simulate` exactly; a single win bet's payout is two-point with the right
  probabilities; a slip of a win on every agent pays the same in every scenario (no risk); a "profit" plus "loss"
  pair on one agent pays a constant; VaR and ES on known distributions; the house P&L per outcome matches the LMSR
  cost difference and never goes below −b ln N; the routed what-if shares equal what the bet then gets.
- Live: a slip with two bets shows the distribution, the what-if moves when the amount changes, and the house card
  matches the market's prices.

## Not now

- Correlation of your slip with other bettors' (a crowd risk view).
- Risk limits that block a bet.
