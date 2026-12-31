# PRD 4: Offline (an installable app with a practice arena that needs no server)

## Problem

Huddle only works with a connection to the site, and the arena only works when the site can reach live prices. On
a plane, on bad venue Wi-Fi, or when someone just wants to learn how the markets behave before betting with
friends, there is nothing to open.

## Who it is for

Anyone with the app on their phone or laptop: a new player learning the arena alone, a host checking the app works
before a party, someone with no signal.

## What we build

- **Installable.** A web app manifest and icons, so "Add to Home Screen" or "Install" opens Huddle full screen with
  its own icon, starting in the arena.
- **Works offline.** A service worker keeps the app's code and pages on the device. With no network, pages that
  were opened before still open, and anything else falls back to a page that points to practice mode.
- **Practice arena** at `/arena/practice`. The whole arena runs on the device: the same house agents and engine
  (`lib/arena`), the same LMSR market and Monte Carlo fair odds, in rounds of 15 one-minute bars replayed at 1×,
  4× or 16× speed, or one bar at a time. You bet practice points (separate from your real arena points) on who wins
  the round and can cash out until betting closes. A simulated crowd trades the market, some toward the fair odds
  and some at random, so prices move without anyone else there.
- **Real data when it has seen it.** When online, the page saves the last day of real prices the server already
  has (`GET /api/arena/tape`, compact form) on the device. Offline, it replays that day. A device that has never
  been online gets a seeded synthetic market (correlated random walks with realistic volatility), labelled as
  such.
- **It remembers.** The practice state is saved on the device after every bar, so closing the tab or losing power
  resumes where you were. A reset button starts over.

## Technical design

- `lib/arena/practice.ts`, pure and browser-safe: compact tape encoding (`t0` and a price list per asset), a
  bar-by-bar view of the tape, `newPractice`, `tick` (step every agent on the next bar, let the crowd trade, refresh
  the fair odds, settle at the end of a round), `bet`, `cashOut`, and `synthTape(seed)`.
- Determinism: the same tape and seed give the same practice day. The crowd and the simulation draw from seeded
  generators keyed by the round and bar.
- Fair odds use fewer paths on the device (600) than on the server (2,000), refreshed every bar.
- Service worker (`public/sw.js`): network first for pages (falling back to the cached copy, then to the offline
  page), cache first for `/_next/static/` (content hashed), never cached for `/api/`. Versioned cache name, old
  caches deleted on activate. Registered only in production builds.
- Storage: `localStorage` keys `huddle:practice:v1` (state) and `huddle:tape:v1` (compact tape, about 150 KB).

## Done means

- Unit tests: compact encoding round-trips; ticks advance the bar and the round, settle exactly at the round's
  last bar, pay the winner's shares and wrap at the end of the tape; the same seed gives the same results; bets and
  cash-outs keep the practice points consistent; the synthetic tape has the volatility it was asked for.
- Live: open practice online (real tape saved), switch the browser offline, reload: the page loads from the
  service worker and practice keeps running on the saved tape. The manifest is valid and the app is installable.

## Not now

- Running the engine in a Web Worker (it takes a few milliseconds a bar; the main thread is fine).
- Offline leagues or syncing practice results to the server.
