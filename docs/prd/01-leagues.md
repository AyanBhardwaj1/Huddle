# PRD 1: Leagues (private arenas)

## Problem

The arena is one public room. Your points sit next to strangers', the leaderboard is whoever played most, and
there is no way to say "this is our group, this week". A watch party without the box has nothing to gather around.

## Who it is for

A group of 2 to 50 friends who want their own running competition: same agents, same live prices, their own
markets, their own leaderboard, and a link to send in the group chat.

## What we build

- **Create a league** from the arena page: a name and a starting stake (100 to 10,000 points). You get a 5-letter
  code, a link (`/arena?league=CODE`) and a QR code to show on a laptop or TV.
- **Join** by opening the link, scanning the QR or typing the code. Joining is just playing: the first request
  with your device token makes you a member with the league's starting stake.
- **Everything is separate per league**: rounds, the winner market and the prop markets (so prices reflect only
  your friends' bets), cash-outs, bailouts, the season and its forecast scores, and custom agents built in it.
- **Shared**: the live prices and the house agents' logic. Every league's round runs the same agents over the same
  tape, so leagues are comparable, but each has its own clock (a round starts when the league is created).
- **The league table**: every member ranked by points, with points won last round and rounds played. The top of
  the table is the point of the whole thing.
- **Recent leagues** on this device, so you can switch between your groups and the public arena.

## Technical design

- State: one record per league at `arena:league:<CODE>`, the same `ArenaState` shape as the public arena plus a
  `league` header `{code, name, start, owner, created}`. The public arena stays at `arena:state:v1`. The lock is
  per record (`arena` or `arena:<CODE>`), so leagues never wait on each other.
- Codes: 5 characters from an alphabet without look-alikes (no 0/O, 1/I/L), drawn from `crypto.getRandomValues`,
  retried on a collision (`kvSet` with `nx`). That is 31⁵ ≈ 28.6 million codes.
- Lifetime: a league record expires 30 days after its last write (`px` on every save).
- Limits: at most 200 members per league (the quietest member is forgotten past that, as in the public arena), 12
  custom agents, names cleaned like player names. League creation is rate limited like other host actions.
- The Claude agent thinks only in the public arena (one model call per step at most, not one per league).
- API: `POST /api/arena/leagues {name, start}` creates; `GET /api/arena?league=CODE` reads; `bet`, `sell` and
  `agents` take `league` in their body. An unknown code is a 404 with a plain message.

## Done means

- Unit tests: two leagues and the public arena do not share pools, bettors or seasons; a league uses its own
  starting stake and bailout; an unknown code is refused; codes avoid look-alikes; the member cap holds.
- Live: create a league in one browser, join it from a second, bet in both, and see one table with both players
  and prices that moved only on their bets; the public arena unaffected.

## Not now

- Invitations by name, kicking members, league admins. Anyone with the code can play.
- League-only house agents or custom round lengths (same clock length everywhere for now).
