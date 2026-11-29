# Complex micromarkets: the math

Huddle's **Call it!** moments are micromarkets. Each one is a question that lives for 15 to 25 seconds, opens at a model price, and settles within a play or two. This document covers `web/lib/micro/`, the engine that extends them in five ways:

| Piece | File | What it adds |
|---|---|---|
| Joint outcome space | `space.ts` | Several linked questions on one moment (convert? then TD?), with a joint prior fitted by maximum entropy |
| Combinatorial LMSR | `combo.ts` | One market maker for every leg, parlay and conditional, with closed-form trades, legs that resolve one at a time, model re-anchoring and a proven loss bound |
| Ladders | `ladder.ts` | Ready-made linked micromarkets per sport, built from the existing nflverse, StatsBomb and NBA models |
| Liquidity-sensitive LMSR | `lslmsr.ts` | Depth that grows with the money, plus a built-in spread |
| Bayesian hazard | `hazard.ts`, `live.ts` | Timed windows ("goal in 5 min?") priced from tonight's game, not only from the league average |
| Forecast blending | `blend.ts` | Log pool and Hedge weights over the model, Gemini and the room, plus a calibration breakdown |
| Kelly with impact | `kelly.ts` | Bet sizing that accounts for the market maker moving the price against you |
| Live micromarkets | `derive.ts`, `../espn.ts` | Moments inside any live game (halftime lead, overtime, a comeback, the next goal), derived from Gemini's live price and, in play, ESPN's score and clock |

Every module is pure, with no I/O, and its state is JSON, so it sits in the lobby next to the binary markets. `web/test/micro.test.mts` checks every identity below numerically, and fuzzes the loss bounds with thousands of random trades.

**What runs in the product:**

| Where | What |
|---|---|
| *3rd down*, *Timeout*, *Free throws*, *Corner* moments (market mode) | A **ladder**: linked legs on one combinatorial market maker. The phone shows the legs, the parlay, and "next leg if this one hits", plus what you collect in each scenario. The TV shows a ladder card, and the box lists the other legs and the parlay on its odds page. Section 11. |
| *Next goal*, *From deep*, the engine's start-of-quarter three | Bayesian hazard prices that learn tonight's scoring rate. Section 6. |
| `/live` and `GET /api/live` | Every Gemini sports market, de-vigged, with the micromarkets inside each game and a linked two-leg ladder. In-play games use ESPN's score and clock. "Open in my party" turns any of them into a question for your friends (`POST /api/lobby/CODE/custom`). Section 12. |
| `/solo` | One phone, no box, no friends: a replayed real game against the market maker, set up in one tap. |
| `/host` | Run a party from a phone or a laptop with no box, or drive the real box with `?box=1`. A *Live sports night* party gets a Live moments panel to open any live game's moments inline. |
| The box's **Live pick** (*Live sports night*) | Opens the busiest in-play game's two-leg ladder when its first leg is still a real question (15% to 85%), otherwise its most uncertain moment (closest to 50%). Section 12. |
| *Live sports night* on the TV and the box | The TV's side column shows the games in progress (ESPN score and clock, Gemini's de-vigged win price). The box's odds page lists the same games as Gemini rows, from the kept live board, with no reflash. |
| Live questions while they trade | The Gemini-implied price is re-derived every 15 s from Gemini's odds and ESPN's score, shown beside the room's and recorded for the scorecard. |
| TV scorecard | Adds the Hedge blend of Room, Model and Gemini (its Brier score and the weights it ends on), and from 5 questions Murphy's breakdown of the room's score: calibration error, sorting skill, the night's coin-flip noise. Section 7. |
| Phone stake tray | The model's half-Kelly stake against the market maker's impact, when the model and the room disagree by 3+ points. Section 8. |
| Live-board questions (`/custom`, Live pick) | Trade on the **liquidity-sensitive LMSR** (section 5): seeded to open as deep as the game's $b$ with a 4% spread, so a quiet room still moves the price and a busy one cannot be pushed around. The phone's "get $X" previews run the same `sharesForSpend` on the market maker's state from the public view. |
| `/math` | Six labs running this engine in the browser: linked legs with the house's bound, a learning scoring rate, Kelly with impact, the liquidity-sensitive maker next to a fixed-depth one, in-play pricing from a live price, and the fit of a real total-points ladder. |

---

## 1. The joint outcome space

Take $k$ linked YES/NO questions. A **state** $s \in \{0,\dots,2^k-1\}$ is one full answer sheet: bit $i$ is set when question $i$ resolves YES. An **event** $A$ is a set of states, stored as a 0/1 mask, and its probability is $P(A)=\sum_{s\in A}p_s$. Legs, parlays ("all of them"), "at least two of three" and conditionals are all events, and all of them are priced by one distribution.

**Where the joint comes from.** The models give us marginals $P(X_i)=p_i$ and a few links, such as $P(\text{TD}\mid\text{convert})$. A link is a pairwise joint $P(X_i\wedge X_j)=p_{ij}$, entered directly, as $p_i\cdot P(X_j\mid X_i)$, or from a correlation $\varphi$:

$$p_{ij}=p_ip_j+\varphi\sqrt{p_i(1-p_i)p_j(1-p_j)}\quad\text{clamped to the Fréchet bounds}\quad\max(0,p_i+p_j-1)\le p_{ij}\le\min(p_i,p_j).$$

Many joints satisfy these constraints. We pick the **maximum-entropy** one, which adds no dependence the constraints do not ask for. It is found by **iterative proportional fitting**. For each constraint $(E,t)$ in turn, rescale

$$p_s\leftarrow p_s\cdot\begin{cases}t/P(E)&s\in E\\(1-t)/(1-P(E))&s\notin E\end{cases}$$

IPF is the I-projection, $\arg\min_P \mathrm{KL}(P\,\|\,Q)$ over the constraint set. We start it at the independent joint $Q=\prod_i p_i^{x_i}(1-p_i)^{1-x_i}$. Since $\log Q$ is linear in the indicators, $\sum_sP_s\log Q_s$ depends only on $P$'s marginals, which the constraints fix. Minimising $\mathrm{KL}(P\|Q)=-H(P)-\sum P\log Q$ is then the same as maximising $H(P)$. The test perturbs the fitted joint along a direction that keeps every constraint and checks that entropy goes down. Contradictory constraints (A = B, B = C, A and C disjoint) make IPF cycle instead of converge, and `fit` reports `converged: false`.

Diagnostics: `phi` (indicator correlation), `mutualInfo` (nats of information one leg carries about another) and `entropy`.

## 2. Combinatorial LMSR

Let $\pi$ be the prior over states and $q_s$ the shares the house owes in state $s$:

$$C(q)=b\ln\sum_s\pi_se^{q_s/b},\qquad p_s=\frac{\partial C}{\partial q_s}=\frac{\pi_se^{q_s/b}}{Z}.$$

At $q=0$ the prices equal the prior, so every leg opens at its model price. A trade is any vector $\delta$, and it costs $C(q+\delta)-C(q)$.

**Buying $x$ shares of event $A$** adds $x$ to $q_s$ for $s\in A$:

$$\text{cost}=b\ln\frac{Z_Ae^{x/b}+Z_{\bar A}}{Z}=b\ln\!\left(1-P(A)+P(A)e^{x/b}\right).$$

**Spending $m$ dollars on $A$** inverts it in closed form:

$$x=b\left[\ln\!\left(e^{m/b}-1+P(A)\right)-\ln P(A)\right].$$

For $k=1$ with the prior $(1-p,p)$ this is exactly the binary `lmsr.ts` market opened at YES shares $b\ln p$ and NO shares $b\ln(1-p)$. Writing $r=e^{(q_o-q_m)/b}$ and $P=1/(1+r)$ gives $\ln((e^{m/b}-1)(1+r)+1)=\ln(e^{m/b}+r(e^{m/b}-1))$, the formula already in `sharesForSpend`. The tests check that the two agree to $10^{-9}$.

**No free money.** Buying $x$ of $A$ and then $x$ of $\bar A$ shifts every $q_s$ by $x$, and $C(q+x\mathbf 1)=C(q)+x$. A guaranteed $x$ payout costs exactly $x$. More generally, prices are a probability distribution, so no portfolio across legs, parlays and conditionals locks in a riskless profit. That is the point of one market maker instead of independent ones: when the room buys "convert", "TD this drive" rises with it.

Worked example (`nflThirdDownLadder`, 3rd & 4 at the opponent 38, $b=10$):

| | Convert | TD this drive | Parlay |
|---|---|---|---|
| Opens (model) | 43.9% | 19.3% | 16.8% (independent legs would say 8.5%) |
| After $10 on "convert" | 79.4% | 31.3% | |
| After $5 on "TD if convert" | 79.4% (unchanged) | 50.6% | |
| Convert happens (leg resolves) | 100% | 62.6% = P(TD given convert) | |

## 3. Conditional trades

"$x$ shares of A **if** B" pays \$1 per share on $A\wedge B$, nothing on $\bar A\wedge B$, and **refunds the cost** if $B$ fails. We need the trade vector $\delta$ with net payoff $\delta_s-c$ equal to $x-c$, $-c$ and $0$ on those three regions. That means $\delta=x$ on $AB$, $0$ on $\bar AB$, $c$ on $\bar B$, with $c=C(q+\delta)-C(q)$, a fixed point. Put $u=e^{c/b}$:

$$uZ=Z_{AB}e^{x/b}+Z_{\bar AB}+uZ_{\bar B}\;\Rightarrow\;u=\frac{Z_{AB}e^{x/b}+Z_{\bar AB}}{Z_B},\qquad c=b\ln\!\left(1-P(A|B)+P(A|B)e^{x/b}\right).$$

This is the LMSR restricted to $B$. After the trade $Z_B'=uZ_B$ and $Z_{\bar B}'=uZ_{\bar B}$, so **$P(B)$ does not move**. A conditional trade carries information only about $A$ inside $B$. The inverse is $x=b[\ln(e^{m/b}-1+P(A|B))-\ln P(A|B)]$.

## 4. Resolution, re-anchoring and the loss bound

**Legs resolve one at a time.** When question $i$ settles, the states that disagree drop out. The remaining legs are then priced as conditionals on the result automatically, and the ladder moves on.

**Re-anchoring.** When the model updates mid-market (a timeout, an injury, the clock), swap $\pi\to\pi'$ and hold $q$ fixed. Prices move by the model's update on top of what the room traded.

Both are **jumps** of the cost function at fixed shares. Nobody pays for a jump: $J=C'(q)-C(q)$. For a resolution $J=b\ln P(\text{result})\le0$. For a re-anchor $J=b\ln\mathbb E_p[\pi'/\pi]$, which can have either sign. Let the drift be $D=\sum J$.

**Theorem.** In every state $s$ still possible, whatever was traded,

$$\text{house loss}(s)\le b\ln\frac1{w_s}+D,$$

where $w_s$ is the current, unnormalised prior weight.

*Proof.* Traders pay the sum of $C$-differences over the segments between jumps, which telescopes to $C_T(q_T)-C_0(0)-D$, and $C_0(0)=b\ln\sum\pi=0$. The house owes $q_{T,s}$, so the loss is $q_{T,s}-C_T(q_T)+D$. Then $C_T(q_T)=b\ln\sum_{s'}w_{s'}e^{q_{s'}/b}\ge b\ln(w_se^{q_s/b})=q_s+b\ln w_s$. ∎

Consequences:

- Before anything happens, the worst case is the **subsidy** $b\ln(1/\min_s\pi_s)$. `bForSubsidy` picks $b$ for a dollar budget.
- Settling legs only *tightens* the bound, because resolution jumps are $\le0$. In the example above it falls from \$37.13 to \$15.51 when "convert" happens.
- Re-anchoring costs the house at most what $D$ records, and the bound tracks it.

The fuzz test runs 150 random markets ($k\le3$), each through 40 random buys, sells, conditionals, re-anchors and resolutions. After every step it checks the bound in every live state.

`housePnl`, `houseWorstCase` and `positionStats` (mark-to-market, best and worst state for a trader's payoff vector) handle the bookkeeping.

## 5. Liquidity-sensitive LMSR

A fixed $b$ is a guess about how much money a moment will draw. Too small and the first \$5 slams the price to 95%. Too large and a busy room cannot move it. Othman, Pennock, Reeves and Sandholm (2013) let the depth grow with the shares outstanding:

$$b(q)=\alpha\sum_iq_i,\qquad C(q)=b(q)\ln\sum_ie^{q_i/b(q)}.$$

**Prices.** Let $\pi=\mathrm{softmax}(q/b)$, $S=\sum q$ and $Z=\sum e^{q_j/b}$. Differentiating, with $\partial b/\partial q_i=\alpha$:

$$p_i=\alpha\ln Z+\pi_i-\alpha\sum_j\pi_j\frac{q_j}{b}=\pi_i+\alpha\Big(\ln Z-\sum_j\pi_j\frac{q_j}b\Big)=\pi_i+\alpha H(\pi),$$

since $\ln\pi_j=q_j/b-\ln Z$. The prices sum to $1+n\alpha H(\pi)\le1+\alpha n\ln n$. That is a spread which is widest when the market is unsure and vanishes as it becomes certain. `alphaForVig(v, n)` sets $\alpha=v/(n\ln n)$.

**Loss bound.** Traders hold $q-q^0$. If outcome $i$ wins the house's P&L is $C(q)-C(q^0)-(q_i-q^0_i)$, and $C(q)\ge\max_jq_j\ge q_i$, so the loss is at most $C(q^0)-\min_iq^0_i$. A small seed makes that small. Fuzzed in the tests.

**Seeding at a prior.** $q^0_i=\text{seed}\cdot\alpha(\ln p_i+c)$ with $c=(1/\alpha-\sum\ln p_i)/n$ makes $\sum_iw_i=1$, so $b_0=\alpha\cdot\text{seed}$ and $\mathrm{softmax}(q^0/b_0)=p$.

**Trading.** There is no closed form. $x\mapsto C(q+xe_i)-C(q)$ is increasing with derivative $p_i\in[\pi_i,1+\alpha\ln n]$, so Newton's method with a bisection safeguard converges in a few steps.

## 6. Bayesian hazard for timed windows (wired in)

"Goal in the next 5 minutes?" used to be $1-e^{-\lambda w}$ at the league rate, so a 3-3 thriller and a 0-0 grind got the same price. Now the rate is uncertain and learns from tonight's game:

$$\lambda\sim\Gamma(a_0=\lambda_0\tau,\;b_0=\tau)\quad\xrightarrow{\;k\text{ events in }t\text{ minutes}\;}\quad\lambda\mid\text{data}\sim\Gamma(a_0+k,\;b_0+t).$$

$\tau$ is the prior's strength in pseudo-minutes: one full match for goals, half a game for NBA threes. The posterior mean $(a_0+k)/(b_0+t)$ is a credibility-weighted average of the league rate and tonight's rate.

Integrating $\lambda$ out, the count in the next $w$ minutes is **negative binomial**:

$$P(N=n)=\frac{\Gamma(n+a)}{n!\,\Gamma(a)}r^a(1-r)^n,\quad r=\frac b{b+w},\qquad P(N\ge1)=1-\Big(\frac b{b+w}\Big)^a.$$

Facts used and tested:

- **Jensen:** $1-e^{-x}$ is concave, so uncertainty about the rate gives a slightly *lower* P(any) than Poisson at the same mean. As $\tau\to\infty$ it tends to Poisson.
- **Silence is information.** Each quiet minute adds to $b$ and lowers the rate. `windowFairValue` is the fair value of a window after $e$ quiet minutes, $1-(\tfrac{b+e}{b+w})^a$, and it decreases to 0 as the window runs out. It is the anchor curve a live window market would re-anchor to (section 4).
- **Competing hazards:** with rates $\lambda_h,\lambda_a$, $P(\text{none in }w)=e^{-(\lambda_h+\lambda_a)w}$, and the rest splits in proportion to the rates. `firstToScoreBayes` averages that over both Gamma posteriors on a deterministic quantile grid.
- Special functions are written out in full: Lanczos $\ln\Gamma$, the regularised incomplete gamma (series plus Lentz continued fraction), and Gamma quantiles by bisection.

**Live numbers** (soccer *Next goal*, 5-minute window, league 2.45 goals a match):

| Game state | Rate a match | P(goal in 5) |
|---|---|---|
| Clip game, no state | 2.45 | 12.4% |
| 0-0 after 30' | 1.84 | 9.5% |
| 0-0 after 70' | 1.38 | 7.3% |
| 3-3 after 50' | 5.43 | 25.7% |

The kiosk's rationale says so: "Matches average 2.5 goals; 5 goals in 40 minutes tonight moves the rate to 5.2 a match (Bayesian update), so a goal in the next 5 minutes is about 25%." The NBA *From deep* moment and the engine's start-of-quarter three question do the same with made threes and the game clock.

## 7. Forecast blending

**Log pool.** $\operatorname{logit}p=\sum_iw_i\operatorname{logit}p_i$. It is the only pooling rule that is externally Bayesian: pooling and then updating on shared evidence gives the same answer as updating and then pooling. Weights summing above 1 extremize, which corrects for forecasters who share information and so are individually under-confident.

**Hedge weights.** $w_i\propto e^{-\eta L_i}$, where $L_i$ is forecaster $i$'s cumulative log loss. With $\eta=1$ the **mixture** $\sum_iw_ip_i$ is the Bayesian model average, and its total log loss satisfies

$$L_{\text{mix}}=-\ln\sum_i\tfrac1Ne^{-L_i}\le\min_iL_i+\ln N$$

on **any** sequence of results (log loss is 1-exp-concave, so the bound telescopes). For Room, Model and Gemini that is at most $\ln3\approx1.1$ nats behind the night's best, however many questions are played. Tested over 40 random nights of 60 questions. The log pool with the same weights is sharper but carries no such guarantee, so both are offered. A forecaster that skipped a question (Gemini had no market for it) is charged the mixture's loss on it, so skipping is neither rewarded nor punished.

**Calibration.** `calibration` builds a reliability diagram. `brierDecomposition` gives Murphy's identity $\text{BS}=\text{reliability}-\text{resolution}+\text{uncertainty}$, which is exact when forecasts are constant within bins, as tested. Reliability measures miscalibration. Resolution measures how well the forecasts separate the YES questions from the NO ones. It is a sharper end-of-night scorecard than one Brier number.

## 8. Kelly sizing with price impact

At a fixed price $c$ with belief $p$, Kelly stakes the fraction $f^*=(p-c)/(1-c)$ of the bankroll on YES. Against an LMSR the average price rises with size, so the real objective is

$$G(m)=p\ln(W-m+x(m))+(1-p)\ln(W-m),$$

where $x(m)$ is `sharesForSpend`. $G'(0)=(p-c)/(cW)$ is positive exactly when there is an edge, and $G$ is concave, so the optimum is unique. It is found by ternary search. With $c_m$ the marginal price after spending $m$ ($x'(m)=1/c_m$), the first-order condition is

$$c_m=\frac{p(W-m)}{p(W-m)+(1-p)(W-m+x(m))}<p.$$

So you stop buying **while the price is still below your belief**: impact and risk both cut the size. As $b\to\infty$ the result tends to plain Kelly (tested: 40% of the bankroll at $p=0.7$, $c=0.5$). `riskNeutralSpend` is the risk-neutral limit, which buys until the price reaches your belief, $\Delta=b\operatorname{logit}p-(q_\text{mine}-q_\text{other})$.

## 9. The ladders

| Ladder | Legs | Link | Parlay vs independent |
|---|---|---|---|
| NFL third down | Convert? → TD this drive? | $P(\text{TD}\mid\text{convert})$ = drive model from the new first-down spot; after a miss the drive lives only through a 4th-down try (go rate × conversion) | 16.8% vs 8.5% (+99%) at 3rd & 4, opp 38 |
| NBA free throws | 1st? → 2nd? | Shooters differ: a Beta($0.78\kappa$, $0.22\kappa$) prior over true rates makes $P(2\text{nd}\mid1\text{st})=(\alpha+1)/(\kappa+1)$, 80% at $\kappa=12$ | 62.2% vs 60.8% (+2%) |
| Soccer corner | On target? → Goal? | A goal needs a shot on target (30% of those go in) | 2.2% vs 0.2% |

A combo market needs mass on every state, because the model is never certain: a deflected corner can go in without a shot on target. We floor each state at 0.5% by **mixing with the independent joint**, $(1-\varepsilon)P+\varepsilon Q$, using the smallest $\varepsilon$ that works. Both distributions have the same marginals, so the legs keep their model prices exactly and only the correlation shrinks. A link at a Fréchet edge is first pulled 0.5% inside its bounds, so that IPF converges instead of approaching a zero state only in the limit.

## 10. Still on the bench

This is tested in the engine but not yet used by the lobby:

1. **Re-anchored windows.** On each read, `reanchor` a window market to `windowFairValue`, so "goal in 5" decays as the minutes pass, with the drift booked against the house bound.

The kiosk firmware needs no change for any of these: it only draws the screen JSON the site sends.

## 11. Ladders in the lobby (`lib/ladderLobby.ts`)

A ladder moment is an ordinary `Market` with a `ladder` field holding the `ComboMarket`, each player's **payoff vector** over the $2^k$ joint states, what they paid, and their mark-to-market value.

- **The main card is the active leg.** The lobby keeps the market's display shares at $(b\ln p, b\ln(1-p))$ with $p$ = the active leg's combo price. Every existing view (kiosk, TV chart, sparkline, `yesPrice`) keeps working unchanged, and a Yes/No buy on the main card is a combo buy of `leg:<active>:yes|no`.
- **Bets:** `leg:i:yes|no`, `parlay` (all open legs YES) and `if:i` (leg $i$ YES, refunded unless leg $i-1$ is YES, section 3). They go through `POST /api/lobby/CODE/ladder`.
- **Settling a leg** (`stepLadder` in `lobby.ts`). The host's result calls `resolveQuestion`, and the scorecard records the leg (room at lock vs the model's conditional). If legs remain, the next one becomes the main question at its conditional price, and trading **reopens** for the moment's window. That is the ladder "moving on". The model's price for the next leg is the prior joint restricted to what happened.
- **Replayed NBA games.** A *Timeout* call on the engine's next-score question gets "wins the quarter" (`nbaTimeoutLadder`: a next score moves the quarter margin about 2.25 points, priced with the quarter model at the current quarter lead and clock). The play-by-play settles the next score (engine), then the quarter at its end from the period scores.
- **Replayed NFL games.** A *3rd down* call on the engine's own conversion question gets the TD leg too. The play-by-play settles the conversion (the engine's resolver), then the lobby's tick settles the drive: YES once the offense has scored 6+ more points than when the ladder opened, NO when the ball changes hands or the game ends. The engine lets go of the question after leg 0 (`run.current` cleared), so it never settles leg 1 with leg 0's resolver.
- **Payout** happens once, at the last leg: each player gets $\lfloor 100\cdot h_{s^*}\rfloor$ cents, where $h$ is their payoff vector and $s^*$ the state that happened. A void refunds what everyone paid. The fuzz test and the lobby test check that every cent is accounted for: balances + house P&L = deposits.
- **Boards** rank by worth, using each player's ladder holdings marked at the combo prices (`openValue` in `standings.ts`).

## 12. Micromarkets from a live price (`lib/micro/derive.ts`)

A moneyline is one number. Under a scoring model it pins down a whole distribution, and every micromarket is an event in that distribution.

**De-vig.** Book quotes rarely sum to 1. Two-way: $\hat p_h = p_h/(p_h+p_a)$. A missing side is the complement. Three-way is proportional. A wide book (typically late in a game, when the long shots' quotes go stale) uses the power method instead, blended in linearly from a 4% to a 12% overround so prices never jump: $\hat p_i = p_i^k/\sum_j p_j^k$ with $k$ solving $\sum_j p_j^k = 1$, which takes the excess off the long shots. Chelsea 2-3 Forest at 90'+4', quoted 98/9/23 (130% in all), is 96/0.5/4 by power and an absurd 75/7/18 proportionally.

**Basketball and football: the margin is a random walk.** Write the final home margin as $M \sim N(\mu, \sigma^2)$, with $\sigma$ per league (13.5 NBA and NFL, 11.5 NCAAM, 17 NCAAF), and increments independent over time. Then $\mu = \sigma\,\Phi^{-1}(\hat p_h)$, and:

- lead at half: $\Phi\big(\tfrac{\mu/2}{\sigma/\sqrt2}\big)$; win the first quarter: $1-\Phi\big(\tfrac{0.5-\mu/4}{\sigma/2}\big)$;
- decided by $\le c$: $\Phi\big(\tfrac{c+0.5-\mu}{\sigma}\big)-\Phi\big(\tfrac{-c-0.5-\mu}{\sigma}\big)$; overtime: the density of a tie, $\varphi(\mu/\sigma)/\sigma$ (widened 2.2× in football, where field goals make ties likelier);
- the **ladder** "lead at half → win": $P(X_1>0,\;X_1+X_2>0)$ with $X_1, X_2 \sim N(\mu/2, \sigma^2/2)$ independent, by Simpson's rule over $X_1$. For an even game this is exactly $3/8$, not the $1/4$ of independence (tested).

**In play** (ESPN gives lead $L$ and the clock, so a fraction $f$ of the game is left). The live price is the anchor. Solve $\Phi\big(\tfrac{L+\mu_r}{\sigma\sqrt f}\big)=\hat p_h$ for the remaining drift $\mu_r$, so every in-play number agrees with the market's own price of the game. Then:

- outscore them the rest of the period (length $q$): $1-\Phi\big(\tfrac{0.5-\nu q}{\sigma\sqrt q}\big)$, $\nu=\mu_r/f$;
- **the trailing team takes the lead at some point**: the first-passage probability of a drifting Brownian motion to level $a=|L|+0.5$,
  $$P(\tau_a\le f)=\Phi\Big(\tfrac{-a+\nu' f}{\sigma\sqrt f}\Big)+e^{2\nu' a/\sigma^2}\,\Phi\Big(\tfrac{-a-\nu' f}{\sigma\sqrt f}\Big),$$
  with $\nu'$ the drift in the trailer's favour. The driftless case $2\Phi(-a/\sigma\sqrt f)$ is tested. Scoring in football comes in 3s and 7s, so the continuous walk overstates lead changes there: read it as an upper estimate.

**Points from the total-points ladder** (football and basketball in play). Gemini lists "More than $x$ points scored" for many lines $x$: the market's whole distribution of the final total $T$. Each contract gives $P(T>x)=p$, so with $z=\Phi^{-1}(1-p)$ the points lie on the line $x=\mu+\sigma z$. A least-squares fit in probit space on the informative contracts ($3\%<p<97\%$) gives $\mu$ and $\sigma$ (`fitTotal`; tested to recover a known normal). In play, with $S$ points scored, the rest $R=T-S$ has mean $\mu-S$ and sd $\sigma$ (the live market already conditions on the game so far). A period's share of what remains is $q/f$, so its points are $N\big((\mu-S)\,q/f,\;\sigma^2 q/f\big)$. That prices "$N$+ points in the rest of the 2nd quarter" with $N$ near its mean, and "$N$+ total points" at the market's own median line.

**Goals from the total-goals ladder** (soccer and hockey in play). The same ladder in goals is fitted as a Poisson count: with $S$ goals so far, the remaining goals $R\sim\mathrm{Poisson}(\lambda)$ and $P(T>x)=P(R\ge\lfloor x\rfloor-S+1)$. A golden-section search finds the least-squares $\lambda$ (`fitGoals`). That market-implied rate replaces the moneyline fit for "another goal before the end", and prices "$N$+ total goals" at the line nearest a coin flip. Hockey overtime and shootouts are sudden death, so nothing is priced until they are decided.

**Soccer and hockey: Poisson goals.** Pregame, soccer fits two rates to win/draw/loss (`solvePoissonRates`). Hockey splits a league total (6.1 goals) so that regulation wins plus half the regulation ties match the price. In play, both fit the *remaining* rates so that `poissonMatch(λh, λa, lead)` reproduces the live price, using a grid with two refinements. In soccer a weak prior, $0.02\,\max(0,1-t/30)\,(\lambda_h+\lambda_a-2.7\,t/93)^2$ for $t$ minutes left (nothing before the last half hour), keeps the leader's rate from drifting where win/draw/loss cannot see it (late, with a lead). Micros: a goal in a window, both teams score, 3+ goals, who scores first or next (competing hazards). The ladder "score next → win" is exact: given the remaining counts $(i,j)$, the order of goals is a uniformly random interleaving, so $P(\text{next is home}\mid i,j)=i/(i+j)$, summed over the scores that end in a home win.

**Live pick and keeping up.** `lib/liveBoard.ts` builds the board: Gemini discovery for every league (a heavy list, cached 2 min), ESPN's scoreboards (30 s), and for the 12 busiest games in progress a fresh moneyline from each game's own event page (`fetchMoneyline`, 20 s), so in-play prices follow the market. Then the derivations run, and `pickFrom` chooses the most uncertain moment of the busiest in-play game. The box times out after 6 s, and a cold board can take about that long. So the last good board is kept for 15 minutes in the store, the box's state poll refreshes it in the background (`after()`) while Live pick is on screen, and a pick waits at most 4.5 s before falling back to the kept board. An open live question carries `liveRef` (Gemini event and moment id). Every read at least 15 s after the last refresh re-derives the moment and puts it in `market.gemini` as the Gemini-implied price, so the chart, the announcer ("Gemini has it at 53%") and the scorecard all compare the room with the live price.

**Parlay slip.** On `/live` you can collect up to four moments from any games and open them as one ladder (`openLiveLadder` with 2 to 4 legs and no joint). Moments from different games are priced as independent legs (the joint prior is the product, the max-entropy choice when nothing links them), on one combinatorial market maker. The parlay, every leg and "next leg if this one hits" all trade, and the host settles the legs in order. Two legs of one game come with their joint from the derivation instead (the game's ladder).

**Hosting it.** `/live` shows "Open in my party" when the browser hosts a party (`/host` keeps its box id). The button opens the micromarket in that party at the model's fair value via `POST /api/lobby/CODE/custom`, and the host taps the result. The *Live sports night* game is a party for whatever is on TV.

**Settling itself from the score.** A one-game ladder from the board carries a rule per leg (`LegRule`), written by
the same derivation that priced it, with the score $(h_0, a_0)$ at that moment:

- *segment* ("outscore them the rest of the 2nd quarter"): once period $P$ is over (the next period has started,
  ESPN shows "Halftime" or "End of …", or the game is final), Yes iff $h_P-h_0 > a_P-a_0$, where $h_P$ is the score
  at the end of period $P$ from ESPN's linescores (so a late read, or one in overtime, counts only that period's
  points; the running score when there are no linescores);
- *win*: at the final, Yes iff $h > a$ (a soccer draw is No; ESPN's hockey final already counts the overtime or
  shootout winner);
- *next* ("score next"): the first read where exactly one side has scored since $(h_0, a_0)$; a final with no goal
  is No. In hockey only regulation goals count (the model prices regulation goals, "no more goals" is No), read
  from the linescores once the game is past regulation. If both teams scored between two reads, the order is
  unknown and the host decides.

The rules are re-anchored to the score at the first read after the ladder opens, so a goal between the board's
snapshot and the open cannot decide a leg. The lobby re-reads the score every 15 s while a leg is open or locked
(`market.scoreRef`, stamped with the board's own read time; an older board never overwrites a newer score). A leg
whose result the score already shows never stays on sale: it locks and settles at once, and so does the next leg
if the same score decides it (the final whistle settles "win the quarter" and "win" together). The board can lag
the game by up to about 30 s, so a score in a leg's last seconds of trading can reach a fast phone first; the host
can still void that leg, and can always tap the result sooner (a "win" leg otherwise waits for the final). The TV
and phones show the score next to the question, with the score by period from ESPN's linescores, and the box's
scorebug draws the real game in its teams' colours.

Single live questions settle the same way. Each in-play moment carries its rule from the derivation that priced it:
"outscore them the rest of the period" (segment), "a one-score finish" (final margin within 8, or 5 in
basketball), "goes to overtime" (past regulation), "score next" (next), "another goal before the end" and
"$N$+ total goals" (soccer only: in hockey an overtime goal, or the shootout's +1 on ESPN's final, would count),
"$N$+ total points" (reached at any time is a Yes) and "$N$+ points in the rest of the period" (from the linescores
when the period is over). A question opened from the board is sent with its moment's rule (so it settles on the line
the room was asked), anchored to the score at the first read; pregame rules, written from 0-0, are not
re-anchored. Soccer extra time is not priced, so next goal, another goal and goal totals count regulation goals
only. Moments with no rule (a comeback, a goal in the next ten minutes) are settled by the
host.

## 13. pm-AMM: a market maker for questions that expire (`lib/micro/pmamm.ts`)

A called moment is open for a fixed window and then locks, so its price is a bounded martingale heading for 0 or
1 at a known time. LMSR's depth is the same in the last second as in the first, and the last second is when the
play may already be unfolding on the TV. The pm-AMM of [Paradigm (Moallemi and Robinson, 2024)](https://www.paradigm.xyz/2024/11/pm-amm)
assumes Gaussian score dynamics: the YES price is $P=\Phi(z)$ for a score $z$ that moves like Brownian motion.
The pool holds $x$ YES and $y$ NO tokens with invariant
$$(y-x)\,\Phi\!\Big(\tfrac{y-x}{L}\Big)+L\,\phi\!\Big(\tfrac{y-x}{L}\Big)-y=0,$$
so with $z=(y-x)/L$: $y=L\,(z\Phi(z)+\phi(z))$, $x=y-Lz=L\,(\phi(z)-z(1-\Phi(z)))$, and the pool is worth
$V=Px+(1-P)y=L\,\phi(z)$. In the dynamic version $L_t=L\sqrt{(T-t)/T}$: liquidity shrinks with the square root of
the time left, which spreads the pool's expected loss to better-informed traders (its loss-versus-rebalancing)
evenly over the window instead of piling it up at the end. A trade of $c$ dollars on YES mints $c$ complete sets
into the pool, and the pool pays out YES tokens until the invariant holds again ($z' = g^{-1}((y+c)/L)$ with
$g(z)=z\Phi(z)+\phi(z)$, increasing); the trader receives them.

Called moments in Market mode trade on it, with a 2% fee and the house's worst case sized to the usual $b\ln 2$
(the house is the liquidity provider; it can lose at most the opening reserve of the winning side). The tests
check the invariant, the marginal price $1/P$, $V=L\phi(z)$, the square-root schedule, the bound over 200 random
sessions, and that the same 5 dollars with a tenth of the window left buys fewer shares. The formulas here follow
from the stated model and are verified numerically; the post itself could not be fetched from this environment.

## 14. Your call: a free side game scored by a proper rule (`lib/calls.ts`)

Anyone in the room, bought in or watching, can state the chance of YES on the open question until the lock. When
it settles the call scores $100\,(1-(p-o)^2/0.25)$ points: the Brier score as skill against a coin flip (50% scores
0, a right 99% call +100, a confident 90% miss $-224$). The Brier rule is proper: the expected score
$q\,s(p,1)+(1-q)\,s(p,0)$ is maximised at $p=q$, so stating your true belief is the best play and shading a call
to look bold only costs (tested). The crowd's call is the logarithmic pool (mean log-odds) of everyone's calls,
shown only after the lock so it cannot anchor anyone. Each player keeps a calibration record (five bins: how often
their 60-80% calls came true) and a count of calls that beat the room's market price at the lock. Research on LLM
and human forecasters (2025-2026) keeps finding that liquid markets are hard to beat near resolution; the game
makes that visible: "beat the room's price" is the badge that counts.


**Calls only, and the crowd against the market.** In the Calls only mode there is no money and no trading, so the
room's forecast is the crowd's pooled call itself, and nobody is credited with beating a market price that never
moved. In the money modes the scorecard puts the crowd's free calls next to the room's money price on the questions
anyone called, so a party can see, on its own questions, whether a free log-pooled crowd or a market with stakes
called the night better (the literature has examples both ways; liquidity and incentives usually favour the market).
Head-to-head lines compare two friends only on the questions both called, the fair way to compare forecasters.

**The sharpened crowd.** The log pool of a room's calls is usually underconfident: each friend sees part of the
evidence and averaging pulls toward 50%. `extremize(p, d)` scales the pool's log-odds by d. `fitSharpen` picks d on
a 0.05 grid from 0.5 to 3 by least Brier over the questions already settled tonight, then shrinks it toward 1 as
`1 + (d* - 1) n / (n + 4)`, so two lucky calls cannot make the room sharpen hard, and under two questions d = 1.
The scorecard's `sharp` line is prequential: each question is scored with the d learned before it, so the
comparison with the plain pool has no hindsight. d < 1 is allowed: a room that keeps saying 90% on coin flips is
pulled back in.

**Last one standing.** `stepSurvivor` turns the night's calls into a survivor pool. A call over 50% picks YES and
under 50% picks NO; exactly 50% picks nothing. A round starts on the first settled question at least two people
called, with everyone who called it. Each settled question knocks out whoever is still in and picked wrong, picked
nothing, or did not call, unless that would knock out everyone left, in which case nobody goes out. One left wins
the round, and the next called question starts a new one. Claude's calls are never in it. The pool sits on top of
the proper-scored calls without changing them: a 51% call still scores almost nothing by the Brier rule, so
playing for survival and playing for points pull a little apart, which is the fun of it.

**Your lean.** The same fit on one player's own calls is a calibration coach: `myCalls.lean` is `fitSharpen` over
their scored calls (from five on). Over 1 means their calls came true more often than they said (timid), under 1
less often (bold). The Results tab turns it into one concrete line: "Next time a 65% feels right, try 80%", the
65% pushed through their own factor.

