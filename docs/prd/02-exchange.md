# PRD 2: Exchange (a limit order book next to the market maker)

## Problem

Every arena bet trades against the house's market maker (an LMSR). That is always available, but it is the only
counterparty: two friends who disagree cannot trade with each other, nobody can say "I'll buy at 30 and no
higher", and a big bet pays the market maker's full slippage even when someone in the league would sell cheaper.

## Who it is for

Players who want to act like traders: set a price and wait, sell a winning position to a friend who wants it more
than the house does, or make a market. Everyone else keeps one-tap betting, which now gets a better price for free.

## What we build

- **Contracts in lots.** A lot is 100 shares of one outcome (an agent wins, ends in profit, ends flat or down) and
  pays 100 points if it comes true. Lot prices are whole points, 1 to 99, so every trade on the book is in whole
  points with no rounding.
- **Limit orders.** Buy (bid) or sell (ask) a number of lots at a price. A bid locks its points; an ask locks the
  shares you already hold. An order that crosses the other side trades at once at the resting order's price
  (price-time priority: best price first, then the oldest); the rest waits on the book. Cancel any time.
- **Smart routing.** A one-tap bet of N points is split between the book and the market maker to get the most
  shares: buy from the market maker while its price is below the best ask, take the ask when it is cheaper, and
  repeat. Cash-out works the same way, against bids. The slip says where each part went and how many more shares
  (or points) routing got compared with the market maker alone.
- **The book on screen.** For the outcome you are looking at: the best bids and asks with their sizes, the market
  maker's price between them, your open orders with a cancel button, and the last trades.
- **Closing.** When betting closes, every open order is cancelled and its points or shares go back, before the
  round settles. Shares bought on the book pay at settlement like any others.

## Technical design

- `lib/arena/book.ts`, pure: `Order {id, key, side, px, lots, left, owner, t}`, `match(book, incoming)` with
  price-time priority and self-trade prevention (an order never fills against its owner; it skips them), and the
  routers `routeBuy(pool, id, asks, points)` / `routeSell(pool, id, bids, shares)`.
- The router is exact, not sampled. In an LMSR, buying outcome i moves only its own price, and taking it from p to t
  costs b ln((1 − p)/(1 − t)) (PRD and `moveTo` in `market.ts`). So the points the market maker can absorb before its
  price reaches the best ask a are b ln((1 − p)/(1 − a)); spend that (whole points), then take the ask, then look
  again. Selling mirrors it: the market maker pays b ln((1 − t)/(1 − p)) to move from p down to t.
- Conservation: the book only moves existing shares and points between members, so the house's liability is
  unchanged by book trades. Tests check that points plus escrow plus the value of shares at 0 or 100 per lot add up
  before and after any sequence of orders, fills and cancels.
- State: `book: {seq, orders, tape}` in the arena record (per league). Limits: 20 open orders per member, 400 per
  arena, 1 to 1,000 lots per order.
- API: `POST /api/arena/order {key, side, lots, px, league?}`, `POST /api/arena/cancel {id, league?}`. `bet` and
  `sell` route automatically and return their legs.

## Done means

- Unit tests: price-time priority, partial fills, trade at the resting price with the difference refunded,
  self-trade prevention, escrow on both sides, cancel refunds, close-time cancel before settlement, conservation,
  and a router that never does worse than the market maker alone and does strictly better when a cheaper ask exists.
- Live: two players in a league; one rests an ask below the market maker's price; the other's one-tap bet routes
  part of its points to that ask and shows the improvement.

## Not now

- Orders that last across rounds, stop orders, an order book for the lobby's watch-party markets.
