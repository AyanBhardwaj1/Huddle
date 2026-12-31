# Huddle product requirements (Dec 31, 2026 onward)

Huddle began as a watch-party box with phones. These documents turn it into an app that stands on its own on a
phone or laptop: no box needed, deep enough to be interesting to someone who knows markets, and simple enough for
a group of friends on a couch. The box keeps working (everything it shows is still screen JSON from the site), and
every feature below is usable without it.

Each document is short and has the same parts: the problem, who it is for, what we build, the technical design,
what "done" means (tests and a live check), and what we leave out. They are written before the work and updated
when the work teaches us something.

| # | Document | Theme | State |
|---|---|---|---|
| 1 | [Leagues](01-leagues.md): private arenas for a group of friends | multiplayer | built |
| 2 | [Exchange](02-exchange.md): a limit order book next to the market maker, with smart routing | fintech | planned |
| 3 | [Ledger](03-ledger.md): every point accounted for, double entry, a tamper-evident statement | fintech | planned |
| 4 | [Offline](04-offline.md): installable app, practice mode that runs in the browser with no server | local | planned |
| 5 | [Risk](05-risk.md): what your book can lose, and why | fintech | planned |

Principles for all of them:

- **Points, not money.** The arena and its leagues use free points. Real money stays where it already is (the
  lobby's Solana and Coinbase paths), behind its own switches.
- **One source of truth.** Every write happens under a lock on the server; the client never decides a balance.
- **Pure math in `lib/`.** Market, matching and risk code is dependency-free and unit tested, so it can run on the
  server, in the browser and in a worker.
- **No new paid services and no new secrets.**
