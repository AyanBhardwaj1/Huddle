# Huddle extras: data contract

What the backend adds on top of Dev's lobby API. Everything here is **optional and additive**: old clients
and the ESP32 kiosk keep working unchanged (`GET /api/kiosk/state` and `POST /api/kiosk/touch` are not changed:
same screens, same fields).

All money is integer **cents**. Probabilities are 0..1 unless the field name ends in `Cents`/`Pct`.

## `GET /api/lobby/:code` (publicView) new fields

```ts
game.kind?: 'clip' | 'replay'
game.persona?: 'nfl' | 'soccer' | 'calm'          // announcer voice for captions / TTS
game.score?: {                                    // replay games only
  home: string; away: string;                     // team names, e.g. "Dallas Cowboys"
  homeScore: number; awayScore: number;
  clock: string;                                  // "9:06" (NFL) or "27'" (soccer)
  // extras: homeShort, awayShort, period, status ('pre'|'live'|'final'), started (clock running), lastPlay (ticker text)
}
mode?: 'market' | 'pool' | 'h2h'                  // lobby default for the next questions

market.mode?: 'market' | 'pool' | 'h2h'           // default 'market' (LMSR)
market.pool?: { yesCents: number; noCents: number }           // pool mode only
market.offers?: {                                             // h2h mode only
  id: string; by: string /* maker player id */; side: 'yes'|'no'; cents: number /* maker stake */;
  odds: number /* decimal odds for the maker's side */; open: boolean;
  // extras: name (maker name), filled, remaining (maker cents left), takeCents (taker stake that takes all that is left)
}[]
market.model?: number | null                      // model YES probability the market opened at (null = no model, 50/50)
market.gemini?: { prob: number; label: string; asOf: string; url?: string; live: boolean } | null
                                                  // label in our names: "Chargers", "Chargers to win the 1st half",
                                                  // "Tie in the 2nd half", "Over 39.5 points" (never Gemini's "Los Angeles C")
                                                  // Gemini's YES probability for comparable questions; live=false means
                                                  // the API was unreachable and this is the bundled last-seen snapshot (asOf is real)
// extras: market.priceAtLock (YES price when trading locked), market.voided, market.rationale (why the model says what it says)
market.gemini.source?: 'live' | 'snapshot' | 'replay'  // replay = Gemini's real price at this moment of the replayed real game
market.geminiAtOpen?: number | null               // Gemini's YES probability when the question opened (null = not comparable)
market.trail?: { at: number /* wall ms */; room: number; gemini: number | null }[]
                                                  // room (YES price) vs Gemini over time: a point when either moves,
                                                  // always one at open and one at lock (max 120). Draw both lines on the TV.

game.sport?: 'nfl' | 'soccer' | 'nba' | null
game.league?: string | null                       // "NFL", "NBA", "Premier League" (real replayed games)
game.date?: string | null                         // local date of the real game, "2026-11-15"
game.real?: boolean                               // true = real play-by-play (ESPN), not a hand-written demo
game.source?: { provider: 'ESPN'; event: string; url: string | null } | null

gemini?: {                                        // game-level Gemini block, null when the game has no Gemini mapping
  event: string;                                  // ticker base, e.g. "NFL-2611152125-SF-DAL"
  url: string | null;                             // the moneyline's page on gemini.com
  source: 'live' | 'snapshot' | 'replay';
  live: boolean;                                  // true only for prices fetched from Gemini just now
  asOf: string;                                   // ISO; for 'replay' it is the real time of the play on screen
  note: string;                                   // one sentence to show as is, e.g. "Gemini's real price at this moment
                                                  // of the game (Nov 15, 6:02 PM ET). The market settled Nov 15."
  settled: boolean;                               // the game's Gemini markets have settled
  moneyline: { home: { code: string|null; prob: number|null }; away: {...}; draw: number|null } | null
  total: { line: number; over: number|null } | null   // the total line nearest 50%
  track: { t: number /* replay ms */; p: number /* Gemini home-win prob */ }[]
                                                  // replayed real games: Gemini's home-win probability from kickoff
                                                  // to now (<= 80 points; empty before the clock starts)
} | null

captions?: { id: number; at: number; text: string }[]          // newest last, about 10 kept; ids only increase
scorecard?: { room: number|null; model: number|null; gemini: number|null; n: number; verdict: string }
                                                  // Brier scores (lower is better) over resolved questions. The verdict
                                                  // says how many Gemini priced ("Gemini priced 3 of 8: the room out-called
                                                  // Gemini on those."); a game Gemini listed but never priced (epl-mun-avl)
                                                  // gets "Gemini listed this game but never priced it, ..." instead
parked?: { text; yesCents; model; gemini; volume; mode; myPosition } | null
                                                  // replay: the pregame question, locked, settling at the final whistle
me.stake?: { yes: number; no: number }            // pool mode: my cents on each side
players[].withdrawn: number                       // cents already cashed out
players[].open: number                            // cents in the running (or parked pregame) question at value:
                                                  // market mode shares at the current price, pool/h2h stake at
                                                  // cost (h2h includes unmatched offers); 0 once it settles
                                                  // Boards rank by balance + withdrawn + open (lib/standings.ts
                                                  // standings(): shared rank on a tie, `lead` only for a sole leader)
market.losers: { name: string; cents: number }[]  // "Cooked": backed it, got nothing back (cents = stake), biggest
                                                  // first; empty until it settles and when voided
```

Scorebug order: US leagues (NFL, NBA, MLS) put the away team first like the game card, soccer elsewhere the home
team: `awayFirst(game.sport, game.league)` in `lib/matchup.ts`. `game.score` keeps the real home/away; the kiosk
JSON's `score` is in drawing order instead (`swapped: true` when the real away team is in `home*`).

In pool and h2h mode `market.yesCents/noCents/priceYes/history` still work: pool shows the share of the pot on
YES (the model prior while empty), h2h shows the YES probability implied by the last matched offer.
`me.position` in pool/h2h mode holds **dollars staked** per side (not $1 shares).

### On-chain activity and "Pay on the box" (Solana money)

```ts
chain: null | {                      // null until something happened on chain for this lobby
  settlement: 'vault' | 'treasury';  // vault = the party's huddle_vault program account holds the money
  program: string | null;            // huddle_vault program id (vault only)
  party: string | null;              // Party PDA, vault: its token vault PDA (vault only)
  vault: string | null;
  partyExplorer: string | null;      // explorer link of the Party account
  status: 'open' | 'closing' | 'finalized' | 'settled' | null;
  settled: boolean;                  // finalize landed: show "Settled on Solana" with settleTx.explorer
  settledAt: number | null;
  settleTx: { sig: string; explorer: string } | null;   // the finalize transaction
  payout: { cents: number; to: string; sig: string; explorer: string } | null;  // the viewer's own payout
  events: {                          // newest last, at most 20 (40 kept on the lobby)
    kind: 'deposit'|'faucet'|'cashout'|'create'|'sweep'|'topup'|'close'|'state'|'finalize'|'withdraw'|'host';
    label: string;                   // "Deposit", "Into the vault", "Final balance verified", "Settled on Solana", "Paid out"...
    sig: string; explorer: string; at: number; cents: number | null; name: string | null /* player */;
    via: 'server' | 'sync' | 'box' | 'quicknode' | null;  // who found it
    streamed: boolean;               // a QuickNode Stream delivered this transaction too
  }[];
}
boxPay: null | { name: string; cents: number; url: string; until: number; paidAt: number | null; mine: boolean }
money.settlement: 'vault' | 'treasury' | null   // solana only
money.boxPay: boolean                           // the phone may offer "Pay on the box"
```

The stored lobby (what `GET /api/kiosk/state`'s backend reads) has `Lobby.boxPay?: { playerId: string; name: string;
cents: number; url: string /* solana: transfer-request URL */; reference: string; at: number; until: number /* ms
epoch, ~90 s */; paidAt?: number | null } | null`. The box draws `url` as a QR with the name and amount and clears it on
touch `pay:close`. The server sets `paidAt` when the payment is credited and clears `boxPay` about 4 s later, or at
`until` when nobody paid.

## "Call it" moments (kiosk hardware)

The host taps a moment on the kiosk the instant it happens; a market opens immediately with a model-priced
question and a short trading window (15-25 s). Between questions only (phase `lobby` or `result`).

```ts
// lib/lobby.ts (server)
export const MOMENT_KINDS: Record<'nfl' | 'soccer', MomentKind[]>   // re-exported from lib/moments.ts
//   nfl:    third_down "3rd down", red_zone "Red zone", big_play "Big play", next_score "Next score"
//   soccer: penalty "Penalty!", corner "Corner", free_kick "Free kick", next_goal "Next goal"
export function momentsFor(l: Lobby): { id: string /* "moment:<kind>" */; label: string /* Latin-1, <= 11 chars */ }[]
export function openMoment(l: Lobby, kind: string /* "penalty" or "moment:penalty" */, now: number): void  // throws ApiError(400)
```

Kiosk wiring (UI agent, in `lib/kiosk.ts`): show `momentsFor(l)` as buttons on the lobby/result screens and on a
tap `moment:<kind>` call `await mutate(code, (l, now) => openMoment(l, arg, now))`. The market then behaves like
any other: `market` screen, auto-lock at `lockAt`, host taps **It was YES/NO** (resolveAt is null), except in
replay games where a matching engine question exists (3rd down, red zone, penalty, corner): then the
play-by-play resolves it. A called moment does not use up one of the game's scripted questions (`qIndex` is
unchanged after it resolves). The caption leads with the call: "Penalty called! Will Ronaldo score this penalty? ...".

- `game.moments` in `config/games.json`: the kinds a game offers (and `game.sport`: `nfl` | `soccer`).
- publicView: `moments: { id, label, enabled }[]` (enabled = no question running) and `market.moment`
  (the kind, when the market came from a call).
- HTTP for screens other than the ESP32: `GET /api/lobby/:code/moment` lists them; `POST /api/lobby/:code/moment {kind}`
  opens one (x-kiosk-key if set).

## Micromarkets (Nov 27): ladders, live questions, the live board

Math and proofs: [`docs/micromarkets.md`](../docs/micromarkets.md). Everything below is additive: the ESP32 needs no
reflash (ladder legs and live games reach the box as ordinary `odds` rows and screen titles).

**Ladder moments.** In Market mode, *3rd down*, *Timeout*, *Free throws* and *Corner* open linked legs on one
combinatorial market maker (`lib/ladderLobby.ts`). The main card (and the box's market/locked screens) is the
active leg; when the host (or, in replayed NFL/NBA games, the play-by-play) settles it, trading reopens on the next
leg for the moment's window, at its conditional price. Payouts come from the joint result at the last leg.

- publicView `market.ladder`: `{kind, rationale, active, legs: [{text, short, tag, prior, outcome, price}],
  parlay, parlayAtOpen, independentParlay, options: [{id, label, price, pays, gets: {"100","200","500": cents back}}],
  bets: [{name, label, cents, at}], volume, mine: {spent, mark, scenarios: [{label, prob, cents}]} | null, houseBound}`
- publicView `market.trades[].label`: set for ladder bets other than the main card's Yes/No ("Parlay: Convert + TD").
- Box: title `Ladder 1 of 2` (`Closed  ·  ladder 1 of 2` when locked), odds page rows for the other open legs and `All of it: Convert + TD`
  (`All 3 legs` with three or more); the box's trade list keeps main-card Yes/No trades only.

**Live questions.** A question on a real game from the live board, priced at the model's fair value, trading on the
liquidity-sensitive LMSR (`market.ls = {alpha, q, q0}` in publicView so phones preview payouts exactly). With a `ref`,
the Gemini-implied price is re-derived every 15 s and shown as `market.gemini` (`label: "it"`).

**Live sports night** (`game.livePick` in `config/games.json`): the box offers a **Live pick** call
(`moment:live_pick`), which opens the busiest in-play game's two-leg ladder, or its most uncertain moment. The
box's odds page lists the games in progress (`source: "gemini"`); the call is greyed out when nothing is pickable.
publicView `game.livePick` tells the TV to show "On right now".

**Live score.** A question on a real game in progress (a one-game live ladder, a live-board question with `ref`)
follows that game's score from the live board every 15 s while open or locked: publicView `market.score`
(`"Broncos 5, Steelers 14 (2:00 - 2nd)"` or null), shown under the question on phones and in the TV's meta line,
and `market.scoreLines` (by period, away first: `"Q1 0-14  ·  Q2 5-10"`, or null) under the TV's question.
The box gets it in its usual `score` object (scorebug: `homeShort`/`awayShort` are the team codes, away team first
for US leagues, `clock` "2:00", `period` "2nd", `status` live/final/pre). Game cards gain `livePick` and `about`
(the game's one-liner, also for cards that say "Coming soon"); the firmware ignores both.

**Self-settling legs.** Ladders from the live board send `rules` (one per leg: `{kind: "segment", team, period,
base: {home, away}}`, `{kind: "win", team}` or `{kind: "next", team, base}`) with `event` and `where` in the
`/custom` ladder body. Once a leg locks, the score settles it (`lib/micro/derive.ts settleLiveLeg`), and the next
leg opens. publicView `market.scoreSettles` is true for such ladders. While the score is fresh, the box's locked
screen says "The live score settles it, or tap it now" and keeps its `resolve:*` buttons (a "win" leg waits for
the final whistle; the host can call it sooner). The subtitle falls back to "Watch the play, then tap what
happened" if the score has not been read for two minutes, or if both teams scored between two reads of a
next-goal leg. The tip pill of a linked ladder is `{label: "All legs", text: "30% vs 27% apart"}`. A single
live-board question (`/custom` with `ref`) settles itself when it is sent with its moment's `rule` (micros in
`/api/live` carry it: also `{kind: "margin", max}`, `{kind: "ot", regulation}`, `{kind: "more", base, regulation?}`,
`{kind: "total", n, regulation?}`, `{kind: "segTotal", period, base, n}`; `next` may carry `regulation`). Rules are
anchored to the score at the first read, except pregame ones (`pre: true`, written from 0-0 before kickoff).

| Route | Body | Returns |
|---|---|---|
| `POST /api/lobby/:code/ladder` (x-player-token) | `{target, cents}`; target `leg:<i>:yes\|no`, `parlay`, `if:<i>` | `{shares, price, priceAfter, label}`. `if:<i>` is refunded unless leg i-1 hits |
| `POST /api/lobby/:code/custom` (x-kiosk-key if set) | `{text, prior, rationale?, lockSecs? (10..120), label?, ref?: {event, micro, league}}` | `{market: {text, yesCents, lockIn}}`: a live question, between questions only |
| `POST /api/lobby/:code/custom` (x-kiosk-key if set) | `{ladder: {game?, legs: [{text, tag?, prior}] (2..4), joint?, rationale?}}` | a live ladder; `joint` only for two legs of one game (otherwise independent legs: a parlay slip) |
| `POST /api/lobby/:code/moment` | `{kind: "live_pick"}` | Live pick from a screen other than the box (games with `livePick`) |
| `GET /api/live` `?league=NFL,NBA&limit=48` | | `{asOf, live, source, note, leagues, count, inPlay, games: [{id, league, title, startTime, live, url, volume, home: {code, name, prob, short}, away, draw, score: {home, away, display, state, period, homeColor, awayColor} \| null, derived: {sport, fair, model, micros: [{id, label, p, how}], ladder} \| null, total: {kind: "points", mu, sigma} \| {kind: "goals", lambda, scored} \| null}]}`. Games in progress first. Served from the kept board when it is under 30 s old (rebuilt after the response). Gemini discovery cached 2 min; in-play moneylines and total ladders re-read every 20-30 s; ESPN scores every 30 s. Never 5xx for an upstream |

Pages: `/host` (run a party from a phone or laptop; `?box=1&key=..` drives a physical box), `/solo` (one phone vs the
market on a replayed game), `/live` (the live board, "Open in my party", the parlay slip), `/math` (six labs).

## New routes

| Route | Body | Returns |
|---|---|---|
| `POST /api/lobby/:code/offer` (x-player-token) | `{side, cents, odds}` (odds 1.01..50, cents 25..5000) | `{ok, offer}`. The stake leaves the balance; unmatched stake comes back at lock |
| `POST /api/lobby/:code/take` (x-player-token) | `{offerId, cents}` | `{ok, offerId, takerCents, makerCents, complete}`. Partial takes OK; cents above what is left are not used |
| `POST /api/lobby/:code/buy` | `{side, cents}` | unchanged; in **pool** mode it stakes `cents` on `side` (`shares` = dollars staked). Refused in h2h mode |
| `POST /api/lobby/:code/mode` (x-kiosk-key if set) | `{mode}` | `{ok, mode}`; between questions only |
| `POST /api/lobby` (x-kiosk-key if set) | `{game, kiosk?, mode?}` | `{ok, code, kiosk, mode}`: same as tapping a game tile, plus a mode |
| `POST /api/kiosk/touch` | `{kiosk, id, mode?}` | unchanged; `mode` is honoured on `game:<id>` taps (the ESP32 never sends it) |
| `GET /api/tts?text=...&persona=nfl` or `?code=ABCD&id=<caption id>` | | `audio/mpeg` (ElevenLabs, cached by hash); `&format=wav` gives 22 kHz mono WAV. **204** when `ELEVENLABS_API_KEY` is unset, or ElevenLabs rejected it (401/403) in the last 5 minutes (`x-tts: rejected-key`); 502/504 when ElevenLabs fails. On anything but 200, read the caption with Web Speech |
| `GET /api/kiosk/audio?kiosk=1&after=<id>` | | `{id, url, text, kind}` (`kind`: `sound` or `voice`; `url: null` = nothing to play). The WAV sound effects of lobby events; with `ELEVENLABS_API_KEY` set (and not rejected by ElevenLabs in the last 5 minutes), every caption is also an item whose `url` is `/api/tts?code=..&id=..&format=wav` and whose `text` is the spoken line (the announcer on the speaker). Ids only increase (captions share the event id counter), and a caption always follows its event's sound. Items older than 8 s (a last-call tick: 1.2 s), and voice lines more than 2.5 s late with a newer voice line waiting, are skipped and `id` moves past them, so a speaker that fell behind never plays a backlog (`lib/speaker.ts`). `after=-1`: latest id, no sound |
| `GET /sounds/<name>.wav` | | `join tap start lastcall lock win lose siren cheer coin`: mono 16-bit PCM, 22.05 kHz (lastcall 8 kHz), each under 60 KB. `scripts/make-sounds.mjs` remakes them (ElevenLabs Sound Effects with a key, procedural without) |
| `GET/POST /api/lobby/:code/moment` | `{kind}` | list / open a "Call it" moment (see above) |
| `GET /api/gemini/markets` `?league=NFL,NBA,EPL&team=DAL` | | Market discovery: `{asOf, live, source: 'live'\|'snapshot'\|'unavailable', note, leagues, count, games: [{base, league, title, startTime, isLive, url, home: {code, name, prob}, away, draw, volume}], ours: [{gameId, title, event, real, date, settled, hasPriceHistory, liveNow, upcoming: [game...]}]}`. Full-game moneylines Gemini is trading, soonest first (default leagues NFL, NBA, EPL; also NHL NCAAF NCAAM MLB MLS UCL). `ours` lists the Gemini games our teams play next. Cached 2 min; when Gemini is down it serves the last good list (`live: false`, real `asOf`), never a 5xx |
| `POST /api/lobby/:code/deposit` | `{cents}` | demo: `{credited}`; coinbase: `{url}`; **solana**: `{url: "solana:<treasury>?amount=5&spl-token=<mint>&reference=<key>&label=Huddle&message=..", solanaPay: true, reference, recipient, mint, amount}`. Show `url` as a QR and an "Open in wallet" link, then poll `/deposit/sync` every 3 s |
| `POST /api/lobby/:code/deposit/sync` | `{reference?}` | `{credited, pending}`. Solana: finds the payment by its reference on chain, checks USDC reached the treasury, credits once per signature (see [Solana money](#solana-money-money_modesolana)). Solana adds `payments: [{signature, cents, explorer}]` (credited now) and `refunded` (cents, only when a stuck cash-out came back). `pending: -1` = polled within 2.5 s, ask again |
| `POST /api/lobby/:code/deposit/instant` (x-player-token) | `{cents, nonce}` | solana lobbies only ("Pay instantly", no wallet app; same amount limits as `/deposit`): the player's **embedded devnet wallet** (keypair derived from the treasury secret + lobby code + player id, HMAC-SHA512; nothing stored) pays in **one** treasury-paid transaction: create its USDC token account (idempotent), mintTo it `cents` of test USDC, transferChecked to the treasury with a fresh reference (read-only non-signer). Credited by the usual path (once per signature; vault sweep; QuickNode). `{credited, cents, signature, explorer, wallet, walletExplorer}`, plus `pending: true` (credited 0) when unconfirmed after ~20 s (`/deposit/sync` finishes it). Same `nonce` again never pays twice. When the player has no wallet yet, `me.solanaAddress` becomes the embedded wallet and `me.wallet` is `"huddle"` (payouts go there); a wallet-app payment or a pasted cash-out address makes it `"own"` |
| `POST /api/lobby/:code/faucet` (x-player-token) | `{address}` | solana only: $20 test USDC + 0.005 SOL (only if the wallet has less) to that wallet in **one** transaction, once per player per lobby. `{cents, usdcSig, solSig, explorer}`; `solSig` is the same signature as `usdcSig`, or `null` when no SOL was sent. 400 with a readable `error` for a bad address |
| `POST /api/lobby/:code/deposit/box` (x-player-token) | `{cents}` | solana only: same transfer request as `/deposit` (fresh reference, recorded like any deposit request) **and** shown on the box: sets `lobby.boxPay` (shape above) for ~90 s. `{url, reference, recipient, mint, amount, until}`. Credited once by `/deposit/sync`, the QuickNode webhook, or the lobby read path (checks the chain at most every 3 s while `boxPay` is open) |
| `POST /api/lobby/:code/settle` | | `SETTLEMENT=vault`: runs the vault forward now and waits (sweeps credited deposits; after the session ended: top-up, close, signed balances, finalize, payouts). Idempotent; reads do the same in the background. `{ran, status, chain, error?}` |
| `POST /api/quicknode/webhook` | the Stream's filter output, or a QuickNode Webhooks payload (`[{block, transactions:[{raw}]}]`) | QuickNode Streams destination. Auth: `x-huddle-token: <QUICKNODE_STREAM_TOKEN>` (custom header), or QuickNode's `X-QN-Nonce` / `X-QN-Timestamp` / `X-QN-Signature` = hex HMAC-SHA256(token, nonce + timestamp + body), timestamp within 10 min. 401 otherwise, 503 when the token is unset. `{records, credited, deposits, vaultEvents}` |
| `POST /api/lobby/:code/cashout` | `{address?}` | `SETTLEMENT=vault`: 400 until the session ended (the money is in the vault); then pays the player's settled amount from the vault to `address` or the paying wallet, or returns the payout already made (`{cents, vault: true, to, txHash, explorer}`). Otherwise solana: sends the whole balance as test USDC to `address` (a Solana **wallet** address), or to the wallet the player deposited from / used the faucet with. `{cents, mode: "solana", to, txHash, explorer}`, plus `pending: true` when the send could not be confirmed (see below). 400 before anything moves for a token account, the treasury, the mint or a program; 502 (balance put back) when it surely failed |

`money` in the lobby view (solana mode): `{mode: "solana", payouts: "solana", asset: "test USDC on Solana devnet",
solanaPay: true, faucet: true, depositOptions: [500, 1000, 2000]}`. In demo/coinbase it is unchanged (plus
`solanaPay: false, faucet: false`). Phones should show a Solana address field when `payouts === "solana"`
(optional: without one, cash-out goes to the paying wallet). `me.solanaAddress` (string | null: the wallet cash-out
goes to by default, learned from the first payment or the faucet; prefill the field with it) and `me.fauceted`
(boolean: hide the faucet button once used) are in every lobby view.

### Per-game money choice (demo or Solana)

`MONEY_MODE=solana` only **offers** Solana; each lobby picks its own money (`lobby.money`, `lib/money.ts`
`lobbyMoneyMode`). New lobbies play **demo** money. The host switches in the lobby phase, before anyone has paid in:
box touch `money:toggle` (or `money:demo` / `money:solana`), `POST /api/lobby/:code/money {mode: "demo"|"solana"|"toggle"}`
(x-kiosk-key when `KIOSK_KEY` is set; `{ok, money}`), or the TV lobby's "Demo money | Solana" pill. After a deposit:
400 "Money is already in: start a new game to switch". Everything follows the lobby: `/deposit` (instant demo credit vs
Solana Pay URL), `/deposit/sync`, `/deposit/box`, `/faucet`, `/cashout`, `/settle` and vault settlement
(`isVault(lobby)`: `SETTLEMENT=vault` applies to Solana lobbies only), the box-pay read check, and the QuickNode
webhook (deliveries for a demo lobby are ignored). Coinbase stays server-wide.
- Lobby view `money`: per lobby (`mode`, `depositOptions`, `solanaPay`, `faucet`, `boxPay`, `asset`, `settlement`), plus
  `offered: ["demo"] | ["demo","solana"]` and `locked` (money is in). `/api/health` `money` is the server's capability
  (with `offered`).
- Box JSON: optional `money {mode, offered, locked}` on every lobby screen; the lobby row gets a `money:toggle` button
  ("Money: Demo" / "Money: Solana") only where Solana is offered and nobody has paid in (still at most 4 buttons:
  Start, money, moments, Cancel).

### Solana money (`MONEY_MODE=solana`)

Everything on chain is test USDC (a 6-decimal SPL token) on **devnet**, or on a local `solana-test-validator`. The
treasury wallet receives deposits and pays every fee and token-account rent; players never need SOL except the
deposit's own transfer fee, which the faucet covers.

- **Deposit URL** (Solana Pay transfer request, checked against the spec and parsed the way Phantom/Solflare parse it):
  `solana:<treasury wallet>?amount=<dollars>&spl-token=<USDC_MINT>&reference=<fresh pubkey>&label=Huddle&message=Huddle%20lobby%20ABCD&memo=huddle-ABCD`.
  `amount` is a plain decimal in dollars with no exponent and no trailing zeros (`5`, `10.5`, `0.25`); text is
  percent-encoded with `%20` for spaces (never `+`). The recipient is the treasury *wallet*; the wallet pays its
  associated USDC account with a `transferChecked`, adds the reference as a read-only non-signer key, and puts the memo
  in an SPL Memo instruction. The response's `amount` field stays `"5.00"` (two decimals) for display.
- **Crediting**: `/deposit/sync` looks up the player's open references (newest 4, under an hour old, or only
  `reference` when given) with `getSignaturesForAddress`, and credits the increase of `USDC_MINT` held by
  treasury-owned accounts in each successful transaction (over/under-payments credit what arrived, rounded down to the
  cent). Each signature is credited once per lobby (`deposits["sol-<signature>"]`) **and** claimed globally in the
  store (`solsig:<signature>`), so one transaction carrying references from two lobbies is credited only once. Paid
  references are dropped. Poll every 3 s while a QR is showing; it is cheap when nothing changed.
- **Cash-out**: one transaction (create the recipient's USDC account if missing + `transferChecked`). If the treasury is
  short and is the mint authority (the test mint), the shortfall is minted in the same transaction. When the RPC drops
  mid-send the outcome is unknown: the response is `ok` with `pending: true`, the withdrawal is recorded with
  `status: "pending"` and the signature, and the next `/cashout` or `/deposit/sync` from that player settles it (marked
  `sent` once confirmed, or the money comes back to the balance once the transaction's blockhash has expired unseen).
  It is never paid twice and never refunded while it could still land.
- **`/api/health` → `solana`**: `{requested, active, ready, network, rpc, problems[], nextSteps[], treasury: {address,
  mint, rpc} | null, checks}`. `active` = `MONEY_MODE=solana` with its env complete; `ready` = live checks passed: RPC
  reachable and not mainnet, treasury has at least 0.02 SOL, `USDC_MINT` exists with 6 decimals, and the treasury
  can mint or holds at least $100. `checks` has the numbers (`cluster`, `treasurySol`, `treasuryUsdcCents`,
  `mint.treasuryIsMintAuthority`); it is cached for 15 s. Problems also appear in `warnings`.
  `solana.vault`: `{requested, active, ready, programId, deployed, executable, boxSigner, explorer, problems,
  nextSteps}` (`ready` = `SETTLEMENT=vault`, Solana ready and the program is deployed and executable).
  `quicknode: {webhook, configured}`.

### Vault settlement (`SETTLEMENT=vault`, with `MONEY_MODE=solana`)

The party's money sits in its own account of the Anchor program `huddle_vault`
(`GRpABdrQhDya9n2zuf19w2idbL3CRSqmWYTJs52taRHu`, source in `programs/huddle_vault`; built
`target/deploy/huddle_vault.so`), not in the treasury, and the end of the game settles through the program
(`lib/vault.ts`). Without `SETTLEMENT=vault` everything above (plain treasury) is unchanged.

| Step | On chain | When |
|---|---|---|
| Party | `create_party`: Party PDA `["party", treasury, sha256("huddle-party-v1\|CODE\|createdAt")]`, token vault PDA `["vault", party]` owned by the Party PDA, `box_signer` = a server-only key (`HUDDLE_BOX_SIGNER_SECRET_KEY`, else derived from the treasury key), bond 0, challenge 0 s, trusted-host mode | first credited deposit |
| Deposit | The player pays the usual Solana Pay transfer request to the **treasury wallet** (any wallet works: the spec only lets a transfer request name a wallet, whose associated token account receives the tokens, and the vault is a PDA-owned account that no wallet can derive). Once it is credited, **one** treasury-paid transaction: treasury -> the player's seat token account -> program `deposit` -> vault -> close the empty seat token account. The seat (the program's `member`) is a key derived from the treasury key, the party and the player id; its Member PDA `["member", party, seat]` records the deposit | right after the credit (background), or `/settle` |
| Top-up | If the room won more than it put in (LMSR house loss), the treasury deposits the difference as a house seat whose final balance is 0 | after the session ends |
| Close | `request_close` signed by the host (the treasury) | after the session ends |
| Balances | Per seat: an Ed25519 program instruction carrying the box signature over `"HUDDLE_STATE_V1" \|\| party \|\| seat \|\| nonce u64 LE \|\| balance u64 LE \|\| state_hash` (127 bytes, `state_hash` = sha256 of the lobby, player and final ledger line), then `submit_state`, which checks that signature through the instructions sysvar. Two seats per transaction | |
| Finalize | `finalize` (the "Settled on Solana" link) | |
| Payouts | Per player, **one** transaction: `withdraw` (vault -> seat, the only place the program pays) + transfer to the player's own wallet (the one they paid from, or the address given to `/cashout`) + close the seat token account. Then `withdraw_host` returns the house share and rounding dust to the treasury | players without a known wallet are paid when they cash out |

- The treasury pays every fee and all rent (seat token accounts are closed again, their rent comes back). Players only
  pay the fee of their own Solana Pay transfer (the faucet's SOL covers it).
- Every step first reads the Party / Member accounts, so retries and parallel calls never repeat a step (a KV lock also
  lets one run at a time). An unclear send keeps its signature and is checked before anything is resent.
- Cash-out before the end answers 400 ("Your money is in this party's vault on Solana..."). Settlement starts by
  itself: any `GET /api/lobby/:code` after the session ended runs it in the background (at most every 5 s), and
  `POST /api/lobby/:code/settle` runs it and waits.
- Every signature is in `lobby.vault` (`created`, `sweeps`, `topUp`, `closed`, `states`, `finalized`, `payouts`,
  `hostPayout`) and in `chain.events` with an explorer link.

### QuickNode Stream setup

The Stream is the instant deposit feed; `/deposit/sync` polling stays as the fallback.

| | |
|---|---|
| Network | Solana **Devnet** |
| Dataset | **Block** (`getBlock`-shaped blocks; the filter also accepts "Programs + Logs") |
| Filter | `web/quicknode/filter.js`, with `HUDDLE_PROGRAM_ID` and `WATCH_ACCOUNTS` (the treasury's USDC token account) filled in. `node scripts/solana-go-live.mjs` writes the filled copy to `web/.solana/quicknode-filter.js` |
| Filter logic | Keep successful transactions that touch the vault program or the treasury's USDC token account; return per transaction `{signature, slot, blockTime, accounts, watched, huddle: [decoded vault instructions]}`; `null` when a batch has none (no delivery) |
| Destination | Webhook `POST https://huddle-live-eight.vercel.app/api/quicknode/webhook`, compression none (gzip also works) |
| Auth | Custom header `x-huddle-token: <QUICKNODE_STREAM_TOKEN>` (from `web/.solana/quicknode.token`), or set `QUICKNODE_STREAM_TOKEN` to the Stream's own security token and the `X-QN-Signature` HMAC is checked |

Click by click (QuickNode's dashboard; names as in QuickNode's Streams docs, Nov 18 2026):

1. Sign up at https://www.quicknode.com (the Free plan includes Streams) and open the dashboard.
2. Run `node scripts/solana-go-live.mjs` first (see Human steps), so the program, the mint, the token and the filled
   filter exist.
3. **Streams** > **+ New Stream**. Name it `huddle-devnet`. Chain **Solana**, network **Devnet**. Start at the latest
   block. If a batch size is asked, use 5 (QuickNode requires at least 5 on sub-second chains). **Next**.
4. Dataset **Block**. **Fetch payload** shows a sample block.
5. **Customize your payload**: delete the sample and paste all of `web/.solana/quicknode-filter.js` (or
   `web/quicknode/filter.js` with the two values at the top filled in). **Run test**: it returns `null` for a block
   without Huddle traffic; to see a record, make a deposit on devnet and test with that transaction's block (slot).
6. Destination **Webhook**. URL `https://huddle-live-eight.vercel.app/api/quicknode/webhook`. Compression **None**.
   Under **Custom headers** add `x-huddle-token` with the contents of `web/.solana/quicknode.token`
   (`cat web/.solana/quicknode.token | pbcopy`; it is already in Vercel as `QUICKNODE_STREAM_TOKEN`).
7. **Check Connection** (a 200 means the token matched; a 401 means the header is wrong), then **Create a Stream**.
8. Check: deposit from a phone. Within a few seconds the deposit shows in `chain.events` with `via: "quicknode"` (or
   `streamed: true` when polling got there first), and Vercel's logs show `POST /api/quicknode/webhook 200`.
   If QuickNode pauses the Stream after failed deliveries, fix the cause and resume it in the dashboard.

Not confirmed from QuickNode's docs: the exact devnet network string for the REST API and whether a filtered delivery
is wrapped in `{data, metadata}` (the webhook accepts both), so use the dashboard rather than the REST API.

Head-to-head odds: decimal odds for the maker's side. Backing YES with $10 at 1.30 means a taker matches it with
$3; the winner of each matched pair gets both stakes ($13).

Pool: winners split the whole pot pro rata to their stake (rounded down to the cent; dust to the house). If nobody
backed the winner, everyone is refunded.

## Modes: how to pick

1. `mode` in a game's `config/games.json` entry (default for that game), else `market`.
2. Per lobby: `POST /api/lobby {game, mode}`, or `{mode}` on the `game:<id>` kiosk touch.
3. Between questions: `POST /api/lobby/:code/mode {mode}`.

Modes: `market`, `pool`, `mirror` (Gemini odds), `h2h`, and `calls` (Calls only: no money; buying, offers and
ladders are refused, phones skip the buy-in, every question is a free "Your call" round; the box offers it as its
fifth mode, `mode:calls`).

## Replay games (`kind: 'replay'`)

`nfl-replay` (Titans at Cowboys) and `soccer-replay` (Portugal v Spain) are kiosk tiles 2 and 3.
The host's **Start** tap opens the pregame question (games with a Gemini mapping: "Will the Cowboys beat the
Titans?", model calibrated to Gemini, `market.gemini` attached). It trades 20 s, then it is *parked*
(`parked` field) and settles at the final whistle, and the game clock starts on the first live question.
After that the question engine asks one question at a time from the plays (3rd/4th-down conversions, red-zone
touchdowns or field goals, drive results, points or a turnover on a drive, next score a touchdown, more points
before the end of a quarter, penalties, corners, cards, shots on target, next goal, period winners), locks it at
its lock time or lock event and resolves it from the play-by-play. Variety: one family of question (e.g. the
touchdown questions) is never asked twice in a row and at most 3 times a game (`lib/replay/run.ts`
`MAX_PER_FAMILY`). Event and caption text is Latin-1, at most 150 (events) / 180 (captions) characters, cut at a
sentence or word. The next question opens by itself 5 s after a result.
**Lock now**, **It was YES/NO** and **Next question** taps still work. `questionCount` is the length of the
script when nobody taps; `qIndex` counts questions asked.

### Real games (built from ESPN play-by-play and Gemini price history)

| Game id (kiosk tile) | Real game | Gemini event | Gemini prices |
|---|---|---|---|
| `nfl-sf-dal` (tile 1) | 49ers 46, Cowboys 40, NFL, Nov 15 2026 | `NFL-2611152125-SF-DAL` | pregame + in-game history (moneyline, total 56.5, 1st quarter and 1st half winners) |
| `nba-okc-lac` (tile 2) | Clippers 113, Thunder 112, NBA, Nov 13 2026 | `NBA-2611140330-OKC-LAC` | pregame + history (moneyline, total 220.5) |
| `epl-mun-avl` (tile 3) | Man United 4, Aston Villa 4, Premier League, Nov 8 2026 | `EPL-2611081630-AVL-MUN` | listed and settled, but it never traded: no prices, the model prices alone |
| `nfl-lac-bal` | Chargers 23, Ravens 20, NFL Monday night, Nov 16 2026 | `NFL-2611170115-LAC-BAL` | pregame + history (moneyline, total, quarter and half winners) |
| `nfl-mia-ind` | Colts 24, Dolphins 22, NFL, Nov 15 2026 | `NFL-2611151800-MIA-IND` | pregame + history (moneyline, total, 3rd quarter and 1st half winners) |

Each plays in about 6.5 to 7 minutes. Rebuild or add games with `node scripts/build-replays.mjs [id]` (or
`--league nfl|nba|eng.1 --event <ESPN event id> --id replay-x`), then register the file in
`lib/replay/timeline.ts` and add a `config/games.json` entry with `kind: "replay"` and `replay: <id>`; league,
date, source and the Gemini mapping are read from the file. Nothing calls ESPN at runtime.

Gemini on a real game: the markets settled after the game, so the live API has no prices. The replay file holds
Gemini's real 5-minute price history, and **at replay time T the lobby holds Gemini's real price at the moment of
the real game that T shows** (`source: "replay"`, `asOf` = that real time). Questions comparable to a Gemini
market (moneyline, the total line, quarter and half winners, crunch-time "hold on") show it, record it at open
(`geminiAtOpen`) and at lock (scorecard), and draw it in `market.trail`. The pregame question opens at Gemini's
price a minute before kickoff and the pricing models are calibrated to it.

NBA questions (`nba-okc-lac`): pregame winner, free-throw trips ("Will Shai Gilgeous-Alexander make both free
throws?", league 78% per shot), next score out of a timeout (team with the ball ~68%), a made three in the first
two minutes of a quarter, quarter winner with about 2:30 left while the quarter is in doubt, crunch-time hold-on,
late total at the projected pace, next made basket a three (31%), the trailing team taking the lead late in a
close quarter (random-walk margin, asked only between 15% and 60%). Kiosk "Call it" moments for NBA: `free_throws`, `timeout`, `three`.

## Your call, Claude, pm-AMM, limits (Nov 29)

All additive; the box needs no reflash.

**Your call.** A free probability call on the open question (or ladder leg), for every player including those who
have not bought in. Scored when it settles with `100 * (1 - (p - o)^2 / 0.25)` points (lib/calls.ts); a void scores
nobody; ladder legs are scored one by one.

| Route | Body | Returns |
|---|---|---|
| `POST /api/lobby/:code/call` (x-player-token) | `{p}`: 0.01..0.99, or 1..99 percent | `{ok, p}`; 400 "Calls close when trading locks" after the lock |
| `POST /api/lobby/:code/limit` (x-player-token) | `{cents}` (whole cents of stakes for tonight) or `{cents: null}` | `{ok, cap, pending}`: lowering applies at once; raising or removing waits 10 minutes (`pending: {cap, at}`) |

publicView additions:
- `market.calls = {count, mine, crowd, ai, round}`: `count` people who called (not the AI); `mine` this phone's call;
  `crowd` the log-pooled call of the people, null while trading is open; `ai` Claude's call, `{p: null, why: null}`
  while open (it has called, number hidden) and `{p, why}` once locked, null when it has not called; `round` the last
  settled round `{text, outcome, crowd, market, n, mine: {p, pts} | null, ai: {p, pts} | null}`.
- `callers`: the room's callers, best first `[{name, pts, n, brier, beat, streak, best, me}]` (the AI is
  `"Claude (AI)"`).
- `myCalls`: `{pts, n, brier, beat, streak, best, bins: [{lo, hi, n, said, happened}], last, rivals, lean}` or null.
  `lean` is the sharpening factor fitted to this player's own calls (over 1: timid, under 1: bold), null under 5 calls.
- `market.pm`: the pm-AMM state of a called moment in Market mode (`{L, z, openAt, endAt, fee, floor}`), so phones
  preview payouts with `lib/micro/pmamm.ts sharesFor(pm, side, dollars, now)`; null otherwise.
- `me.limit = {cap, staked, pending}`.

**Errors.** Write routes are rate limited (trades and calls 30 per 10 s per player token, joins 60 per minute per
address, host actions 60 per 10 s per address, kiosk touches counted only after the kiosk key check): HTTP 429
`{error: "Slow down a little: ..."}`. Bodies over 32 KB: 413. A 500 carries the error's first line, at most 200
characters, when it is a plain message written for players (Solana, Coinbase); in production, runtime failures
and anything that reads like network or storage internals become "Something went wrong. Try again." (the full detail
is always in the server log). Refunds (voids, unmatched offers) give back room under a
player's spending cap.

**Headers.** Every response: `X-Content-Type-Options: nosniff`, `Referrer-Policy: strict-origin-when-cross-origin`,
`X-Frame-Options: SAMEORIGIN` + `Content-Security-Policy: frame-ancestors 'self'`, HSTS, and a Permissions-Policy
with no camera, microphone, location, payment or USB.

`/api/health` gains `ai: {enabled, model}`.

**Calls only on the box.** Open: `betsIn` counts calls, and the tip pill is `{label: "Calls only", text: "3 in · free
on phones"}`. Locked: the tip pill shows the crowd's call (`{label: "Crowd", text: "58% · 3 calls"}`, or with Claude's).
Result: `winners`/`losers` are the round's calls (`{name: "Priya 70%", cents: 0, label: "+64 pts"}`) and `traded`
replaces `volume` ("Calls only · 3 calls"). Firmware from Nov 29 draws `label` in place of the amount; older
firmware shows the names with $0.00 (a reflash fixes it; nothing else needs one).

**Head to head.** `myCalls.rivals`: up to four other callers with `{name, shared, mine, theirs}`, both totals on the
questions you both called. Phones also keep their own record per party in local storage (`huddle:nights`) for an
all-nights line; nothing about it reaches the server.

**More fields.** `me.joinedAt` (the phone's hourly reality check on money nights counts from it);
`scorecard.crowd` (the Brier score of the crowd's free calls, next to room, model and Gemini).

**Sharpened crowd.** `market.calls.sharp = {p, d}` once a question locks: the crowd's call with its log-odds scaled by
`d`, the factor the room learned from tonight's settled questions (`lib/calls.ts fitSharpen`); null while open, when
nobody called, or while `d` is 1. The box's locked pill reads "58% · sharp 66% · 3 calls" once `d` is not 1, and
an open Calls-only question with a live round reads `{label: "Standing", text: "2 left · 1 in · skip and you're out"}`. `scorecard.sharp = {brier, plain, d, n}` scores it over the night without hindsight
(null under 3 called questions), and the verdict says whether the room ran under- or overconfident.

**Where the room landed.** `market.calls.spread`: once locked, every call `[{name, p, ai}]` sorted by `p` (at most
40); null while open, so nobody can see the others' calls before the lock.

**Last one standing.** `survivor = {round, live, alive: [names], aliveCount, outCount, n, me, lastWinner, myWins}` or
null before the first round. `me` is `{in: true}`, `{in: false, on}` (the round's question it went out on) or null
when this phone is not in the round. `market.calls.round` gains `knocked` (names that question put out) and `won`
(the name it crowned, or null). Rules in `lib/calls.ts stepSurvivor`. On the box, Calls only results append
"2 still standing" or "Priya last standing" to `traded` (kept within the firmware's 39 characters) and to the v1
subtitle, and `lockYes` is the crowd's call (so "final chance" and the lock bar show what the room said, not the
untraded opening price).

**Share card.** `GET /api/lobby/:code/card?p=<playerId>`: a 1200x630 PNG of that player's night (name, game, call
points, calls, best streak, beat-the-room count, rank among callers, and the money result when the night had money).
Public data only, addressed by the public player id; 404 for an unknown player.

## AI Agent Arena (`/api/arena`)

Every request carries `x-arena-token`: the viewer's own random token (40 characters, kept in local storage). It
holds their points and bets; it is never shown to anyone (the view marks "you" with a public id).

- `GET /api/arena`: the live view, `{now, round: {id, start, end, step, open, closesAt, len, stepMs}, tape: [{id,
  label, kind, source, last, chg, spark}], agents: [{id, name, color, persona, style, logic, formula, params,
  universe, custom, rank, mine, equity, ret, sharpe, maxDd, hit, trades, weights, why, whyAt, curve, recent, price,
  fair}], market, me, bettors, history, notes, builder, claude}`. Each call steps the engine when a step is due
  (every 10 s) and settles a finished round.
- `POST /api/arena/bet {agent, points, kind?, name?}`: buy shares with points. `kind` is `win` (finishes the round
  on top; the default), `profit` (ends above $10,000) or `loss` (does not); each agent's view carries
  `prop: {yes, fair}` for the profit market. Errors: no
  token, betting closed (the last 2 minutes), unknown agent, not enough points.
- Leagues (docs/prd/01-leagues.md): `POST /api/arena/leagues {name, start}` starts a private arena and returns
  `{league: {code, name, start, owner, created}}`. Then `GET /api/arena?league=CODE`, and `league: CODE` in the body
  of `bet`, `sell` and `agents`, play inside it: its own rounds, pools, members (starting at `start` points, topped up
  to start/5), custom agents and season, on the same live prices. The view adds `league: {code, name, start, members,
  created, mine}` (null in the public arena), and `bettors` lists up to 50 members with `won` and `played`. An
  unknown code is a 404; a malformed one is a 404 too, never the public arena. Codes are 5 characters from
  `ABCDEFGHJKMNPQRSTUVWXYZ23456789`; a league expires 30 days after its last write.
- Exchange (docs/prd/02-exchange.md): `POST /api/arena/order {key, side: "bid"|"ask", lots, px, league?}` places
  a limit order of `lots` lots (100 shares each, 1 to 1,000) at `px` points a lot (1 to 99). A bid locks lots × px
  points, an ask locks lots × 100 of your shares. It trades at once against crossing orders at their price (best
  price, then oldest; never against your own) and the rest rests. `{order (null when fully filled), fills: [{key, px,
  lots, buyer, seller}], view}`. `POST /api/arena/cancel {id, league?}` cancels one and returns what it locked.
  Every open order is cancelled and refunded when betting closes. `bet` and `sell` now route between the book and
  the market maker for the best price and return `route: {total, ammOnly, gain, book: {lots, points}, amm: {points,
  shares}}` (null when the book was not used). The view adds `book: {<key>: {bids, asks}}` ([price, lots] levels,
  best first), `trades` (the last 12 book trades, names only) and `me.orders` / `me.locked`; `me.value` is the
  routed cash-out value.
- Ledger (docs/prd/03-ledger.md): `GET /api/arena/statement[?league=CODE][&format=csv]` returns your statement:
  `{pid, name, points, locked, from, league, lines: [{entry: {n, t, round, kind, memo, post: [[account, points]],
  prev, hash}, cash, locked, balance, lockedBalance, proof: [{h, side}] | null}], seals: [{round, root, count, first,
  last, head, t}]}`, newest first. `hash = SHA-256(canon(entry))` with `canon` in `lib/arena/ledger-core.ts`; `proof`
  folds the entry's hash up to its round seal's Merkle `root`. Every entry's postings sum to zero. `format=csv`
  downloads the same lines. The view adds `seals` (the last three roots).
- Practice (docs/prd/04-offline.md): `GET /api/arena/tape` returns the server's last day of 1-minute prices in
  compact form, `{v: 1, at, assets: [{id, label, kind, source, t0, px: [...]}]}` (prices at a fixed one-minute step
  from `t0`), for `/arena/practice` to save on the device. Everything else in practice runs in the browser
  (`lib/arena/practice.ts`); nothing is sent back.
- Risk (docs/prd/05-risk.md): `POST /api/arena/risk {league?, key?, points?}` returns `{before, after, minutes,
  sims, round, house}`. `before` is your slip's report `{n, ev, sd, basis, pZero, pBelow, var95, es95, q: [5%, 25%,
  50%, 75%, 95%], shape: [{lo, hi, p}]}` over 1,500 of the fair-odds simulation's futures, settled as the round
  would; `basis` is what cashing the slip out gets now, and VaR/ES are losses against it. With `key` and `points`,
  `after` is the same with that bet added (a dry run of the smart router; basis plus the points). The view carries
  `house: {ifWins, worst, worstId, best, expected, bound, collected}`: the market maker's result if each agent
  wins, its worst case, its expectation under the fair odds, and the LMSR bound b ln N.
- `POST /api/arena/sell {key}`: cash out one holding while betting is open. `key` is the agent id (a winner bet),
  `py:<agent>` (ends in profit) or `pn:<agent>` (flat or down); every share of it is sold back to its LMSR market for
  C(q) − C(q − shares), rounded down to whole points. `{points, view}`. The view's `me.value` gives each holding's
  cash-out value now, keyed like `me.shares`.
- `POST /api/arena/agents {name, archetype, params, persona, universe, color}`: build an agent (joins the next
  round). Returns `{agent, joins, startsAt, backtest}`. Knobs are clamped; names 2 to 20 characters and unique.
- `GET /api/arena/backtest`: every agent over the last day of real prices (cached ten minutes), with `diversity`
  (correlations, effective strategy count, the equal-weight blend) and `luck` (p-value against 500 dartboard
  portfolios per agent, and its Holm-adjusted value `adj`).
- `POST /api/arena/sweep` `{"archetype", "params", "universe"}`: the builder's robustness map. The strategy is replayed
  over the last day on a 5 x 5 grid of its two first knobs (the other knobs as given). Returns `axes`, `grid` (day
  returns), `trades` per cell, `near` (the cell nearest the given settings), `chosen` (their own replay), `rank`,
  `profitable`, `median` and `best`. Inputs are clamped as a build would clamp them; cached ten minutes per input.

Env: `ARENA_ROUND_MIN` (round length, default 15), `ARENA_STOCKS=off` (skip the Yahoo fetch).

## Env vars

| Var | Needed for | Default |
|---|---|---|
| `ELEVENLABS_API_KEY` | TTS for captions | unset = `/api/tts` returns 204 (Web Speech fallback) |
| `ELEVENLABS_TTS_MODEL` | | `eleven_flash_v2_5` |
| `ELEVENLABS_VOICE_NFL` / `_SOCCER` / `_CALM` | other stock voices | Brian `nPczCjzI2devNBz1zQrb` / George `JBFqnCBsd6RMkjVDRZzb` / Eric `cjVigY5qzO86Huf0OWal` |
| `ELEVENLABS_BASE_URL` | a regional ElevenLabs host, or a local mock for tests | `https://api.elevenlabs.io` |
| `ELEVENLABS_SFX_MODEL` | `scripts/make-sounds.mjs` only (not on Vercel) | `eleven_text_to_sound_v3` (falls back to `_v2`) |
| `GEMINI_API_BASE` | Gemini Prediction Markets | `https://api.gemini.com` (public, no key) |
| `GEMINI_DISABLED=1` | turn Gemini off | |
| `KV_REST_API_URL`, `KV_REST_API_TOKEN` | Upstash Redis on Vercel (lobbies, Gemini and TTS caches) | memory |
| `MONEY_MODE=solana` | offers Solana Pay money (devnet test USDC) as a per-game choice; games start on demo money | `demo`. If the two vars below are missing or malformed it runs demo money and `/api/health` (`solana.problems`, `solana.nextSteps`, `warnings`) says why |
| `SOLANA_TREASURY_SECRET_KEY` | treasury keypair (base58 or JSON byte array); receives deposits, pays cash-outs, fees and the faucet | |
| `USDC_MINT` | the test USDC mint | |
| `SETTLEMENT=vault` | parties settle through the `huddle_vault` program (needs `MONEY_MODE=solana`) | plain treasury |
| `HUDDLE_VAULT_PROGRAM_ID` | the deployed `huddle_vault` | `GRpABdrQhDya9n2zuf19w2idbL3CRSqmWYTJs52taRHu` |
| `HUDDLE_BOX_SIGNER_SECRET_KEY` | the key that signs final balances (optional) | derived from the treasury key |
| `ANTHROPIC_API_KEY` (or `ANTHROPIC_AUTH_TOKEN`) | Claude in "Your call" (`lib/ai.ts`): one call per question | unset = no AI caller (`/api/health` `ai.enabled`) |
| `HUDDLE_AI=off` | turn the AI caller off with a key set | on when a key is set |
| `HUDDLE_AI_MODEL` | the Claude model the AI caller uses | `claude-opus-5-5` |
| `QUICKNODE_STREAM_TOKEN` | the QuickNode webhook's shared secret | unset = webhook closed (503) |
| `QUICKNODE_WEBHOOK_TOKEN` | the security token of a QuickNode Webhook (Solana Wallet Activity Monitor on the treasury's USDC account); accepted next to `QUICKNODE_STREAM_TOKEN` | unset = only the Stream token is accepted |
| `SOLANA_RPC_URL` | a devnet RPC (a keyed provider is fine; its key is redacted in `/api/health`) or `http://127.0.0.1:8899` for a local validator | `https://api.devnet.solana.com` (mainnet URLs and mainnet genesis are refused) |

## Human steps

- **Upstash**: Vercel > Storage > Upstash for Redis > connect to the project (sets `KV_REST_API_*`). Required on Vercel.
- **ElevenLabs**: create an API key at elevenlabs.io (Text to Speech permission) and set `ELEVENLABS_API_KEY` in Vercel.
  **Not set yet** (checked Nov 18 with `vercel env pull` on the `huddle-live` project: only the Upstash vars are
  there), so `/api/tts` answers 204 and the TV uses Web Speech. The request (`POST /v1/text-to-speech/{voice}/stream`,
  `xi-api-key`, `output_format=mp3_44100_128` or `pcm_22050`, `model_id: eleven_flash_v2_5`, `voice_settings`) was
  checked against ElevenLabs' current API reference and is tested against a mock (`test/games-live.test.mts`,
  `test/speaker.test.mts`). Once the key is set: `ELEVENLABS_API_KEY=... node scripts/make-sounds.mjs` in `web/`
  (needs Sound Effects permission), commit `public/sounds`, redeploy.
- **Gemini**: nothing; the public API needs no key. If it is down, the Titans at Cowboys game uses the bundled
  Nov 16 snapshot (shown with `live: false` and its real `asOf`). Settled markets are never fetched again: the
  stored pregame snapshot is used and `note` says so. Real replayed games need no network for Gemini at all.
- **Solana (optional, devnet only)**, from `web/` (about 5 minutes):
  1. `node scripts/solana-setup.mjs`. It creates the treasury key in `web/.solana/` (gitignored: `treasury.json`,
     `treasury.secret`; the secret is never printed) and prints **`Treasury address: <address>`**. The devnet RPC
     airdrop is closed, so it stops with "NEXT STEP (human)".
  2. Open https://faucet.solana.com, pick **devnet**, paste the printed treasury address, request 1-5 SOL (it may ask
     for a GitHub sign-in). 1 SOL pays for thousands of deposits, cash-outs and faucet drops.
  3. Run `node scripts/solana-setup.mjs` again (add `--write-env-local` to also write `web/.env.local`). It creates a
     6-decimal test USDC mint owned by the treasury (so the faucet and cash-outs can mint), mints the treasury $1,000,
     and prints the env lines plus the exact `vercel env add ...` commands (the secret is piped from
     `web/.solana/treasury.secret`). The same four lines, secret included, are in `web/.solana/vercel.env` for
     Vercel's "Import .env". Re-running is safe: it reuses the key and the mint.
     Alternative mint: Circle's devnet USDC `4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU` (set `USDC_MINT` before
     step 3, fund the treasury at https://faucet.circle.com; the faucet route then sends from the treasury's balance).
  4. In Vercel set `MONEY_MODE=solana`, `SOLANA_TREASURY_SECRET_KEY`, `USDC_MINT` (Production and Preview), redeploy,
     and open `/api/health`: `solana.active` and `solana.ready` must be `true` (otherwise `solana.nextSteps` says what
     is missing). Keep `web/.solana/` backed up privately: it is the treasury.
  5. Players need a wallet on devnet (Phantom: Settings > Developer settings > Testnet mode, Solana devnet; Solflare
     and Backpack have a devnet switch). The faucet button gives them $20 test USDC and SOL for the fee; they deposit
     by scanning the QR or tapping "Open in wallet".
  - Test without phones: `npm run test:localnet` (needs the Agave CLI: it starts `solana-test-validator`, runs the
    setup script, starts `next dev` with `MONEY_MODE=solana` and plays a party: faucet, Solana Pay deposit paid like
    Phantom, sync once, buy, resolve, cash-out checked on chain). `node scripts/solana-wallet.mjs pay '<solana:...>'
    --keypair <file>` pays any deposit QR from the command line (devnet or local).
- **Go live with the vault (devnet), one command**, from `web/` of the Vercel-linked checkout
  (`.claude/worktrees/ubc/web`, which has the treasury in `.solana/`):
  1. `node scripts/solana-go-live.mjs --dry-run`. It prints the treasury address
     (`59seNxDWGMwfyQ1ZtuDdSLeQn9rAc4WNcueUmCRrxdwH`) and exactly how much SOL is missing. On Nov 18 it read devnet's
     rent for the 250,944-byte program: **1.278 SOL to deploy + 0.25 SOL working reserve = 1.53 SOL**. (A local
     validator charges 1.750 SOL for the same deploy, measured; the script always asks the RPC.)
  2. Open https://faucet.solana.com, sign in with GitHub, network **Devnet**, paste the treasury address and request
     **5 SOL** (the maximum; at least 2). Deposits, settlements and payouts cost about 0.01 SOL per party after that.
  3. `node scripts/solana-go-live.mjs`. It deploys `huddle_vault` at `GRpABdrQhDya9n2zuf19w2idbL3CRSqmWYTJs52taRHu`
     from `~/.config/huddle/devnet/huddle_vault-keypair.json` and `target/deploy/huddle_vault.so` (pass `--so` /
     `--program-keypair` if they live elsewhere), prints the program id and deploy signature, creates the test USDC
     mint, generates `QUICKNODE_STREAM_TOKEN`, writes the filled QuickNode filter, sets the Vercel production env
     (`MONEY_MODE`, `SETTLEMENT`, `HUDDLE_VAULT_PROGRAM_ID`, `USDC_MINT`, `SOLANA_TREASURY_SECRET_KEY`,
     `QUICKNODE_STREAM_TOKEN`; secrets piped, never echoed) and runs `vercel deploy --prod --yes`.
  4. Open `/api/health`: `money.settlement` is `"vault"`, `solana.ready` and `solana.vault.ready` are `true`.
  5. Create the QuickNode Stream ([QuickNode Stream setup](#quicknode-stream-setup)).
  - Test without devnet: `npm run test:vault-localnet` (local validator, program deployed, a whole party settled on
    chain; `VAULT_E2E_LOG=1` prints every signature).
- Privy was dropped (direction change): no `@privy-io` dependency and no `components/wallet` module.
