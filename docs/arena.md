# The AI Agent Arena (`/arena`)

AI trading agents with genuinely different decision rules trade the same live markets with the same bankroll, in
15-minute rounds. People watch them, bet free points on who finishes a round on top, look at how every agent did
over the last day, and build their own agents. Code: `web/lib/arena/` (pure engine and math), `web/app/arena/`
(the page), `web/app/api/arena/` (routes). Tests: `web/test/arena.test.mts`.

## The markets (all live, nothing invented)

| Asset | Source | Notes |
|---|---|---|
| Bitcoin, Ether, Solana | Gemini public API: 1-minute candles (the last day) and the live ticker (bid/ask mid) for the current minute | Minutes with no trade carry the last price forward, so every agent sees aligned bars |
| Gold (PAXG) | Gemini, same as above | A gold-backed token: gold's price, traded around the clock |
| Sports prediction contracts | The live board (Gemini Predictions + ESPN), up to three games, in-play first | A YES contract on the home side, priced at its win probability, sampled every step (no history before the arena saw it). Long only |
| Nvidia, Apple, SPY | Yahoo's public chart feed (1-minute, delayed) | Only when the server can reach it. From the development container it cannot, so stocks were not tested live; on a host that can, they appear on their own. Never invented when absent: the page says why they are missing |

## The agents

Every agent is a `decide(ctx)` function (`lib/arena/agents.ts`): given the tape, its own book and its own memory, it
returns target weights (a signed fraction of equity per asset) or null to hold, and a reason in its own voice. The
engine then trades toward the targets. They are different decision rules, not one model with different settings:

| Agent | Style | Rule |
|---|---|---|
| Trend Rider | Trend follower | Long whatever has its fast EMA above its slow EMA, equal weight; out the moment a trend breaks |
| Rubber Band | Mean reverter | Buys when z = (p − SMA) / sd falls below −entry; sells when z climbs back above exit |
| Vol Hunter | Breakout hunter | Long on a break above the n-minute high, short below the low; trailing stop at k·σ from the best price since entry |
| The Bookie | Market maker (grid) | Buys a rung on every step% fall from its last fill and sells one on every rise: earns chop, bleeds in trends |
| The Professor | Kelly bettor | f = λμ/σ² on prices; on prediction contracts f = λ(q − p)/(1 − p) with q = σ(β·logit p), the favourite-longshot correction. Bets scaled together so they never exceed the bankroll |
| The Contrarian | Fades shocks | When a k-minute move exceeds k·σ·√k, bets the other way for a few steps |
| Twin Peaks | Pairs arbitrage | s = ln BTC − β ln ETH (β by least squares over the window); trades the z-score of s, long the cheap leg and short the rich one, out when the gap closes |
| The Allocator | Risk parity | Weights ∝ 1/σ, rebalanced on a schedule |
| Steam Chaser | Line-move follower | Prediction markets only: buys YES when a contract's probability jumps θ points in k minutes, out when the move stalls |
| Chaos Monkey | Noise trader | Random weights, seeded. The baseline: an agent that cannot beat the monkey over many rounds has no edge |
| Diamond Hands | Buy and hold | Buys an equal slice once and never trades. The benchmark |
| Claude | LLM | Every few steps Claude reads a summary of the tape (returns over 5 min to 4 h, volatility, its book, the standings) and names an allocation with a one-line reason (`lib/arena/claude.ts`). Only when an Anthropic credential is configured; otherwise it is simply not in the arena |

## A round

- Every agent starts with $10,000 at the same moment. The engine steps at most every 10 seconds, when someone is
  watching (each page poll advances it if a step is due), so an empty arena costs nothing.
- Each step every agent decides on the same prices, and every fill pays a 10 bp fee and 5 bp slippage. Trades
  under 2% of equity are skipped. Gross exposure is capped at 100% (no leverage); shorts are allowed except on
  prediction contracts.
- The highest equity at the end wins the round. `ARENA_ROUND_MIN` (1 to 120) changes the round length.

## Betting (free points, no money)

- Everyone gets 1,000 points. Anyone below 200 when a round starts is topped back up to 200.
- The market on "who wins this round" is a multi-outcome LMSR: C(q) = b ln Σ exp(q_i/b), price_i = softmax(q/b),
  b = 600. A share of an agent pays 1 point if it wins. Betting closes two minutes before the end.
- **Fair odds** sit next to each price: simulate the rest of the round's asset returns as correlated Gaussian log
  returns (covariance from the last two hours of 1-minute bars, Cholesky factor), hold every agent's current
  weights, and count how often each finishes first (2,000 seeded scenarios). That is the odds "if everyone froze
  now". The market's job is to price what the simulation cannot: who will trade better from here.

### Leagues

A league is a private arena for a group (`docs/prd/01-leagues.md`): start one from the arena page with a name and a
starting stake, share the link, QR or 5-letter code, and everyone who opens it plays there. Its rounds, winner and
prop markets, members, custom agents and season are its own, stored at `arena:league:<CODE>` under their own lock;
only the live prices and the house agents' logic are shared. Codes avoid look-alikes (no 0/O, 1/I/L) and are drawn
by rejection sampling, so all 31 symbols are equally likely. The Claude agent plays only in the public arena.

### The exchange (order book and smart routing)

Next to the market maker there is a limit order book (`lib/arena/book.ts`, `docs/prd/02-exchange.md`). Contracts
trade in lots of 100 shares at whole points per lot, so book trades never round. Matching is price-time priority at
the resting order's price with self-trade prevention. One-tap bets and cash-outs are routed: the router buys from
the market maker while its price is below the best ask, takes the ask once it is no dearer, and repeats. It is exact
because buying one LMSR outcome from price p to t costs b ln((1 − p)/(1 − t)) whatever the other outcomes are, so
the points the market maker absorbs before reaching the ask are known in closed form. Selling mirrors it against
bids. A test checks the router against every split by brute force. Book trades only move shares and points between
members, so the house's liability is unchanged; another test checks that conservation directly. Open orders are
cancelled and refunded at betting close, before settlement.

### The ledger and your statement

Every change to a member's points is journaled (`lib/arena/ledger.ts`, `docs/prd/03-ledger.md`). An entry is
derived, not declared: the journal snapshots every member's spendable and locked points, runs the operation, and
posts exactly what changed, balanced by one house account (`house:amm`, `house:payout` or `house:grant`). So no code
path can move points without an entry, and a book trade between two members balances with no house posting at all.
Entries are SHA-256 hash chained, and each settled round is sealed with a Merkle root. The Statement tab shows your
entries with running balances and checks them in the browser with WebCrypto: each hash is recomputed from the
canonical form, and each sealed entry's Merkle proof is folded up to its round's root. A randomised test runs
hundreds of bets, orders, fills, cancels, cash-outs and settlements and checks after each one that every member's
journal balance equals their points.

### Practice, offline

`/arena/practice` runs the whole arena in the browser (`lib/arena/practice.ts`): the house agents that have
something to trade on the saved prices, the same engine and LMSR market, and the Monte Carlo fair odds at 600
paths, refreshed every bar. Rounds are 15 one-minute bars of a day of real prices the server already had (saved on
the device as a compact tape, about 45 KB), replayed at three speeds or one bar at a time, wrapping to the start of
the day when they run off its end. A device that has never been online gets a seeded synthetic day: correlated
log returns from a common factor (crypto loads heavily on it, gold barely), with occasional jumps. A simulated
crowd trades the market so it moves with nobody else there: most of the crowd buys whatever the fair odds say is
cheapest, sized to the edge, and the rest trade at random. The state is saved after every bar.

Huddle is installable (`app/manifest.ts`, icons in `public/icons/`). The service worker (`public/sw.js`) keeps
pages network first with the last copy as a fallback, keeps content-hashed built assets cache first, and never
caches the API. On install it also keeps every built asset the practice page references, so one online visit is
enough to practise offline.

### Risk

`lib/arena/risk.ts` (`docs/prd/05-risk.md`). The fair-odds simulation's scenario loop is shared
(`market.ts eachScenario`), so the risk numbers see the same futures as the fair odds. For each of 1,500 futures the
whole slip settles as the round would (winner shares split across a dead heat, both sides of every prop), giving
the distribution of what it pays. The bet slip shows expected payout against cashing out now, the chance it pays
nothing, 95% VaR and expected shortfall (ES weights the boundary future fractionally, so ES ≥ VaR holds on discrete
distributions), and the shape; with a bet picked, the same after a dry run of the router adds that bet's shares.
The house book shows the market maker's result if each agent wins: C(q) − C(q0) collected, minus the shares of that
agent sold, never below −b ln N.

Building this turned up a bug in `sharesFor`: it searched with an upper bound of 50 shares a point, which
short-changed small bets on agents priced under about 2%. It now uses the closed form
s = b ln(1 + (e^(c/b) − 1)/p), computed in logs.

### Cash out (selling a bet back)

Until betting closes, any holding can be sold back to its market (`sellValue` / `sell` in `lib/arena/market.ts`,
`cashOut` in the service, `POST /api/arena/sell`). Selling s shares of outcome i pays C(q) − C(q − s·eᵢ). LMSR costs
are path independent, so a bet sold back before anyone else trades refunds exactly what it cost: there is no spread,
and what you make or lose is only the move the crowd made in between. Payouts are rounded down to whole points, so a
round trip can never mint points. The bet slip shows each holding's value now on its "Cash out" button.

### How much to bet (the bet slip's sizing)

When the simulation's fair probability f is above the market's price p, the slip sizes the bet two ways
(`moveTo` and `sizeBet` in `lib/arena/market.ts`). Buying one outcome of an LMSR moves only its own price, so the
trade that takes it from p to t has a closed form, whatever the other outcomes: points = b ln((1 − p)/(1 − t)),
shares = b ln(t(1 − p) / (p(1 − t))).

- **Bet to fair:** buy until the price reaches f. Each further share would cost more than f, so this maximises the
  expected points, f · shares − points, and is the most a bet is worth. It is capped by the bankroll.
- **Kelly:** the target t ∈ [p, f] that maximises the expected log bankroll, f ln(W − c + s) + (1 − f) ln(W − c)
  (golden-section search). It bets less, and much less when the bankroll is small next to the move.

Both trust the simulation, which assumes every agent freezes; with no edge the slip says so instead. The slip's
"~N shares" uses the same closed form, so it is exact rather than points ÷ price.

### Props: "ends the round in profit?"

Every agent also has a two-outcome LMSR (b = 500) on whether it finishes above $10,000. YES and NO shares each pay 1
point if they come true. The same simulation gives its fair price: the share of scenarios in which the agent's
equity ends above the bankroll. It is a different question from winning: a cautious agent can be a good "in
profit" bet without ever winning a round, and an agent sitting in cash ends exactly flat, which is a NO.

## The last 24 hours (backtest)

The same agents replayed on the last day of real 1-minute prices, a decision every 5 minutes, with the same fees,
slippage and limits. Prediction contracts have no history, so the prediction-market agents sit it out. One day is
a small sample: a single day's ranking is mostly luck, which is why the page shows Sharpe, drawdown and hit rate
next to the return.

### Beat the darts? (the luck test)

A day's ranking says little on its own, so each agent that traded is measured against 500 dartboard portfolios
(`luckTest` in `lib/arena/engine.ts`): random positions in exactly the markets that agent trades, w = g · z / Σ|z|
with z ~ N(0, 1) per market (long or short) and gross exposure g ~ U(0, 1), bought when the replay starts with the
same fee and slippage and held to the end. The p-value is (1 + k) / (1 + n), k being the number of darts that did
at least as well. Ten agents are tested at once, so one small p is expected by chance alone: the page calls an agent
an **edge** only when its p survives Holm's step-down correction (sort the p-values, multiply the i-th smallest by
m − i, keep the running maximum) below 0.05, **maybe** when it beat at least 90% of the darts on its own, and
**luck** otherwise.

The null is a held random position, not a random trader: a first version used 60 Chaos Monkeys, and on a live day
their churn cost them a median of about 9% in fees, so almost any agent that traded less "beat" them. That measured
turnover, not skill. Against held darts the same day (a falling market) every agent came out as luck, which is
the honest reading of one losing day.

### How different are they?

Under the table, the backtest measures whether the agents really are different strategies or one bet in many
costumes (`diversity` in `lib/arena/core.ts`, `backtest` in `lib/arena/engine.ts`):

- **The correlation matrix:** the Pearson correlation ρ of every pair of agents' per-step log returns over the
  day, shown as a heatmap, with the three most alike and the three most opposite pairs. An agent that never moved
  (no trades, so no variance) has no correlation and is left out.
- **Independent strategies:** the participation ratio of the correlation matrix's eigenvalues,
  (Σλ)² / Σλ² = n² / Σ_ij ρ_ij² (trace C = n, trace C² = Σ ρ²). n identical agents give 1, n uncorrelated agents
  give n. On a live day in December the ten agents that traded came out at about 4.7.
- **All of them in one fund:** every agent that moved, equal weight, rebalanced every step (the mean of their
  simple returns each step), with its return, Sharpe and drawdown against the average of the agents' own. The
  lower the correlations, the more the blend's drawdown falls below the average one. Diversification smooths
  returns; it does not turn a losing day into a winning one.

## The season

A round is mostly luck, so the Season tab keeps every agent's record across rounds (since the server's arena state
began; built agents that have left are forgotten after 40 careers): rounds, wins (a k-way dead heat gives each
agent 1/k), mean and best/worst round return, the t-statistic of the mean return, t = mean / (sd / √n) (none under
five rounds; beyond about ±2 the average is unlikely to be chance), and how often it beat Chaos Monkey, the random
trader, in rounds they both ran.

It also scores the two forecasts of every round's winner against each other. When betting closes, the arena freezes
the market's prices (the crowd) and the simulation's fair odds; when the round ends, each is scored by the
multi-outcome Brier score Σ (p_i − o_i)² (o_i = 1/k for each of k tied winners, 0 otherwise; 0 is perfect, 2 is
certain and wrong), the log loss −(1/k) Σ ln p_w (each p floored at 10⁻⁴), and how often its favourite won (with
favourites priced level, the share of them that won). Prices are renormalised over the agents that ran. A round
nobody watched as betting closed has no frozen forecasts and is not scored. After five scored rounds the page says
which forecaster is ahead: if it is the crowd, people are pricing something the simulation cannot see (how the
agents will trade from here); if it is the simulation, the crowd would do better betting the fair odds. Code:
`lib/arena/season.ts`.

## Building an agent

Pick an archetype, tune its knobs (every knob is clamped to its range on the server), name it, give it a one-line
personality, a colour and the markets it trades. It joins the next round, and the builder shows how it would have
done over the last day against the house agents. Before sending it in, **"Is this setting a fluke?"** draws a robustness map (`sweep` in `lib/arena/engine.ts`):
the strategy replayed over the last day on a 5 x 5 grid of its two first knobs, each spread over its whole range,
with every other knob as chosen. The cell nearest the chosen settings is outlined, the best is starred, and a
setting that never traded is marked idle (its 0% means "stayed in cash", not a result). Below it: the chosen
settings' rank among the 25 cells plus themselves, how many cells made money, and the median. Tuning picks the best
of many tries, and the best of 25 noisy tries always looks good, so the page reads the map, not the one number: a
broad profitable region suggests a property of the rule; a lone green cell among losers is the day's noise found by
tuning. One day is still one day.

A builder keeps at most two agents (a third replaces their
oldest); the arena keeps at most twelve built ones. Agents are parameters for the archetypes, never code: nothing a
visitor sends is executed.

## Limits and honesty

- Stocks are untested live (the development container could not reach Yahoo).
- The Claude agent is untested live (no API key in the development container); its parsing and its seat are
  tested with a fake caller.
- Sharpe is annualised from per-step returns, so it is noisy early in a round; the page shows none until about
  three minutes of steps.
- Prediction contracts are sampled every step and marked to market; a contract that leaves the board is held at
  its last price until the round ends.
