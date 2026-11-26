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

Every module is pure, with no I/O, and its state is JSON, so it can sit in the lobby next to today's binary markets. `web/test/micro.test.mts` (28 tests) checks every identity below numerically, and fuzzes the loss bounds with thousands of random trades.

**What is wired in today:** the *Next goal* (soccer) and *From deep* (NBA) moments, and the engine's start-of-quarter three question, are priced by the Bayesian hazard model (section 6). The other pieces are a tested engine with a stable API. The phones, TV and firmware still trade one binary question at a time, and the last section lists what wiring the rest would take.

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

## 10. Wiring the rest

The engine's state is JSON and every trade is a closed form (LS-LMSR aside), so it fits the lobby's serverless model. What wiring it in would take:

1. **Ladder moments.** A `Market` gains `combo?: ComboMarket` and `legs`. *3rd down* on the kiosk would open the ladder instead of a single question. Phones show one card per leg, plus "Parlay" and "If they convert…" buttons. Resolving a leg calls `resolveQuestion` and the next leg stays open.
2. **Re-anchored windows.** On each read, `reanchor` a window market to `windowFairValue`, so "goal in 5" decays as the minutes pass, with the drift booked against the house bound.
3. **LS-LMSR** for moments whose volume we cannot guess (`b` currently comes from `games.json`).
4. **Scorecard.** Add the Hedge mixture as a fourth forecaster, plus the Murphy breakdown on the TV's end card.
5. **Kelly hint** on the phone's trade sheet: "Model says 62%, half-Kelly: \$4".

The kiosk firmware needs no change for any of these: it only draws the screen JSON the site sends.
