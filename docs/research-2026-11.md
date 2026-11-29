# Research notes: prediction markets, AI forecasting, and what Huddle built from them (Nov 29, 2026)

A short survey done for this round of work, and how each finding turned into a feature. Most sources are
preprints, trade press or vendor posts; treat the numbers as indicative. Where a page could not be opened from
the build environment, that is said.

## 1. Market makers for markets that expire

- **pm-AMM** ([Paradigm, Moallemi and Robinson, Nov 2024](https://www.paradigm.xyz/2024/11/pm-amm)): a constant-function
  market maker for outcome tokens, built on Gaussian score dynamics, whose liquidity providers lose value to
  better-informed traders at a uniform expected rate. The dynamic version shrinks liquidity with the square root of
  the time to expiry, so the loss is spread evenly instead of piling up near the end.
- **Follow-up** ([Uniform-Loss Automated Market Making for Prediction Markets, arXiv 2607.17428, AFT 2026](https://arxiv.org/pdf/2607.17428)):
  a deterministic liquidity schedule can implement any prescribed expected-loss schedule once the value function is
  fixed; the square-root clock is the Gaussian case.
- **Limits** ([SoK: Market Microstructure for Decentralized Prediction Markets, arXiv 2510.15612](https://arxiv.org/pdf/2510.15612)):
  pm-AMM suits markets that resolve at a known time; markets that jump or resolve early fall outside its model.

**Built:** `lib/micro/pmamm.ts` and called moments in Market mode trade on it (docs/micromarkets.md section 13, `/math`
lab 7). A called moment has exactly the pm-AMM's shape: a fixed window and a known lock, and its last seconds are
when the play may already be on the TV, so thin depth there is the point. The Paradigm page could not be fetched
from the build environment (its host is outside the network allowlist); the formulas were derived from the stated
model and are checked numerically in the tests, including the house's loss bound over thousands of random trades.

## 2. AI forecasters against markets

- Liquid markets still tend to beat LLM forecasts: a TU Delft thesis (Feb 2026) on Polymarket found
  [market probabilities more accurate than LLM forecasts](https://repository.tudelft.nl/record/uuid:6add2e07-a494-442a-8e6a-ac352db40b19).
- Agentic systems report parity with superforecasters on some benchmarks
  ([AIA Forecaster, arXiv 2511.07678](https://arxiv.org/html/2511.07678v1)), on small samples.
- Timing matters: models are most competitive early in a market's life and on uncertain questions, much less near
  resolution and on strong-consensus markets ([TimeSeek, arXiv 2604.04220](https://arxiv.org/html/2604.04220v1)).
- LLM forecasts vary a lot between runs ([sequential Bayesian updating, arXiv 2604.18576](https://arxiv.org/html/2604.18576)).
- Benchmarks are moving to commit-reveal and proper scores rather than P&L, which mixes skill with timing and sizing
  ([Foresight Arena, arXiv 2605.00420](https://arxiv.org/html/2605.00420v1)).

**Built:** Claude as one caller in "Your call" (`lib/ai.ts`), scored by the same proper rule as the room, its number
hidden until the lock so it cannot anchor anyone (commit-reveal in spirit). It is a rival to beat, not an oracle,
which matches the evidence: a ten-second moment near resolution is where models do worst. Off without an API key;
nothing is faked.

## 3. Proper scoring as a consumer game

- Proper scoring rules can be read as Bregman divergences, and convexity means more information never hurts an
  honest forecaster ([World Cup prediction tournament, arXiv 2509.08744](https://arxiv.org/html/2509.08744v1)).
- Consumer prediction apps in 2026 are mostly exact-score or pick'em games with points; the closest calibration
  product is a paid trainer ([Prior: Calibration Trainer](https://apps.apple.com/us/app/-/id6761640659)). No free app
  found combined stated probabilities with a documented proper scoring rule.

**Built:** "Your call" (`lib/calls.ts`): a free Brier-scored call on every question for everyone in the room, with
calibration, streaks, "beat the room's price", a log-pooled crowd call shown after the lock, a TV board, a share
card, and **Calls only**, a fifth mode with no money at all. `/math` lab 8 shows why honest calls score best.

## 3b. Aggregating a room: extremizing the crowd

- Averaged probability forecasts are systematically too close to 50%: random error is squeezed at the ends of the
  scale, and each forecaster sees only part of the evidence. Pushing the aggregate toward 0 or 1 fixes much of it
  ([Baron, Mellers, Tetlock, Stone, Ungar 2014, *Decision Analysis*](https://faculty.wharton.upenn.edu/wp-content/uploads/2015/07/2015---two-reasons-to-make-aggregated-probability-forecasts_1.pdf)).
- The logit form: extremize the mean log-odds by one factor, fit from data, a single interpretable parameter that
  resists overfitting ([Satopaa et al. 2014, *IJF*](https://ideas.repec.org/a/eee/intfor/v30y2014i2p344-356.html));
  how much to extremize follows from how diverse the forecasters' information is
  ([Satopaa, Pemantle, Ungar, arXiv 1406.2148](https://arxiv.org/pdf/1406.2148v2)). It is not always > 1: some
  ensembles should be anti-extremized ([arXiv 1705.02391](https://arxiv.org/pdf/1705.02391)).

**Built:** the **sharpened crowd** (`lib/calls.ts` `extremize`, `fitSharpen`): the room's pooled call pushed by a
factor d learned by least Brier from tonight's settled questions only, on 0.5 to 3, shrunk toward 1 with four
questions' weight. It shows beside the crowd once a question locks (phone and TV), and the scorecard scores it
prequentially, with no hindsight, and says whether the room ran under- or overconfident. Calls only also puts
"where the room landed" on the TV: every call on a 0-100% line, hidden until the lock so nobody anchors.

## 4. Parlays, combos and in-play micro-markets

- Multi-leg products took off in 2026: [Kalshi Combos](https://rotogrinders.com/articles/kalshi-fully-launches-combos-feature-for-parlay-style-prediction-markets-4177461)
  (reported $100M volume in a week, 30+ legs) and [Polymarket US combos](https://cdcgaming.com/brief/polymarket-u-s-fully-launches-parlays-as-kalshi-adds-parlay-maker-fees/)
  (2 to 10 legs); one report has parlays near half of volume during the World Cup
  ([Crypto Briefing](https://cryptobriefing.com/retail-bettors-multi-leg-prediction-markets/)).
- In-play growth comes from granularity: next corner, next free kick, next shot on target
  ([SOFTSWISS trends](https://www.softswiss.com/?p=337086), [OLBG](https://www.olbg.com/news/-play-betting-growth-changing-operator-strategy)).

**Built earlier and kept:** linked ladders priced jointly on one combinatorial market maker (a parlay priced from
the joint, not the product), the parlay slip on `/live`, live micro-moments that settle themselves from the score.

## 5. Social features and responsible play

- Kalshi has an Ideas feed with comments; Polymarket added "Squads" chat
  ([FOW](https://www.fow.com/insights/polymarket-introduces-squads-feature-to-discuss-markets-over-chat)); social feeds
  also carried misinformation ([WebProNews](https://www.webpronews.com/polymarkets-social-feed-experiment-is-turning-a-prediction-market-into-a-misinformation-machine/)).
- Responsible-play norms: deposit or spend limits where lowering applies at once and raising waits out a
  cooling-off; reality checks ([UK guidance roundup](https://www.olbg.com/news/casinos-making-responsible-gambling-tools-better),
  [which tools work](https://europeangaming.eu/portal/latest-news/2025/08/13/189190/which-responsible-gambling-tools-actually-work-in-2025/)).
  Micro-betting brings extra obligations ([SOFTSWISS](https://www.softswiss.com/?p=337086)).

**Built (game formats):** **Last one standing**, the office survivor-pool format applied to every question of a
night rather than one pick a week: each free call doubles as a pick, wrong or missing picks knock you out, the
"everyone out at once means nobody is out" rule keeps a round alive, and the last one in is crowned on the TV, the
phones, the share card and the box. It costs nothing and rides on the same proper-scored calls, so a player can
play for survival and for calibration at once.

**Built:** the room is the social layer (a TV, a box and friends' phones, not a public feed), plus streaks, a
callers board and a share card; "Tonight's limit" (lower now, raise after ten minutes); Calls only for groups
that want no money at all.
