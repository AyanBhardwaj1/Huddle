// The arena's exchange (docs/prd/02-exchange.md): a limit order book next to the LMSR market maker. Pure.
//
// Contracts trade in lots of LOT shares at whole-point prices 1..99 per lot, so a lot that comes true pays LOT
// points and every book trade is in whole points. Matching is price-time priority (best price, then oldest) at the
// resting order's price, and an order never fills against its own owner (self-trade prevention: it skips them).
//
// The routers split a bet between the book and the market maker for the best total. They are exact: in an LMSR,
// buying outcome i moves only its own price, and moving it from p to t costs b ln((1 − p)/(1 − t)) (`moveTo`), so
// the points the market maker absorbs before its price reaches the best ask are known in closed form.
import { buy, moveTo, prices, sell, sellValue, sharesFor, type Pool } from "./market";

export const LOT = 100;
export const MAX_LOTS = 1000;
export type Side = "bid" | "ask";

export interface Order {
  id: number;
  /** A bet key: "<agent>" (wins the round), "py:<agent>" (ends in profit) or "pn:<agent>" (flat or down). */
  key: string;
  side: Side;
  /** Points per lot, 1..99. */
  px: number;
  lots: number;
  left: number;
  owner: string;
  /** The owner's name when placed, for the trade tape. */
  name: string;
  t: number;
}

export interface Fill {
  key: string;
  px: number;
  lots: number;
  buyer: string;
  seller: string;
  /** Names for the tape (never tokens). */
  buyerName: string;
  sellerName: string;
  /** Which side was resting. */
  maker: Side;
  t: number;
}

export interface Book {
  seq: number;
  orders: Order[];
  tape: Fill[];
}

export const newBook = (): Book => ({ seq: 0, orders: [], tape: [] });

/** Resting orders on one side of one outcome, best first (bids high to low, asks low to high), then oldest first. */
export function sideOf(book: Book, key: string, side: Side, exclude?: string): Order[] {
  return book.orders
    .filter((o) => o.key === key && o.side === side && o.left > 0 && o.owner !== exclude)
    .sort((a, b) => (side === "bid" ? b.px - a.px : a.px - b.px) || a.t - b.t || a.id - b.id);
}

/** Aggregated depth for display: [price, lots] levels, best first. */
export function depth(book: Book, key: string, levels = 5): { bids: [number, number][]; asks: [number, number][] } {
  const agg = (side: Side) => {
    const m = new Map<number, number>();
    for (const o of sideOf(book, key, side)) m.set(o.px, (m.get(o.px) ?? 0) + o.left);
    return [...m.entries()].slice(0, levels);
  };
  return { bids: agg("bid"), asks: agg("ask") };
}

/**
 * Match an incoming limit order against the resting book (mutating it). Fills trade at the resting order's price;
 * whatever is left of the incoming order rests. Returns the fills; the caller moves points and shares.
 */
export function match(book: Book, incoming: Order): Fill[] {
  const opp: Side = incoming.side === "bid" ? "ask" : "bid";
  const fills: Fill[] = [];
  for (const o of sideOf(book, incoming.key, opp, incoming.owner)) {
    if (incoming.left <= 0) break;
    const crosses = incoming.side === "bid" ? incoming.px >= o.px : incoming.px <= o.px;
    if (!crosses) break;
    const lots = Math.min(incoming.left, o.left);
    incoming.left -= lots;
    o.left -= lots;
    const bid = incoming.side === "bid" ? incoming : o;
    const ask = incoming.side === "bid" ? o : incoming;
    fills.push({ key: incoming.key, px: o.px, lots, buyer: bid.owner, seller: ask.owner, buyerName: bid.name, sellerName: ask.name, maker: opp, t: incoming.t });
  }
  book.orders = book.orders.filter((o) => o.left > 0);
  if (incoming.left > 0) book.orders.push(incoming);
  return fills;
}

export type Leg =
  | { src: "amm"; points: number; shares: number }
  | { src: "book"; order: number; px: number; lots: number; shares: number; points: number };

export interface Route {
  legs: Leg[];
  /** Shares bought (routeBuy) or points received (routeSell). */
  total: number;
  /** The same trade against the market maker alone, to show what routing gained. */
  ammOnly: number;
  /** Points spent (routeBuy) or shares sold (routeSell). */
  used: number;
}

const clonePool = (p: Pool): Pool => ({ b: p.b, q: { ...p.q } });

function pushAmm(legs: Leg[], points: number, shares: number) {
  const last = legs[legs.length - 1];
  if (last?.src === "amm") {
    last.points += points;
    last.shares += shares;
  } else legs.push({ src: "amm", points, shares });
}

/**
 * Spend `points` (whole) on outcome `id` for the most shares: the market maker while its price is below the best
 * ask, the ask once it is no dearer, and again. `asks` are the resting asks best first (the caller leaves out the
 * buyer's own). Never worse than the market maker alone: each point goes where its marginal share is cheaper.
 */
export function routeBuy(pool: Pool, id: string, asks: Order[], points: number): Route {
  const budget = Math.max(0, Math.floor(points));
  const ammOnly = sharesFor(pool, id, budget);
  const p0 = clonePool(pool);
  const legs: Leg[] = [];
  const left = new Map(asks.map((o) => [o.id, o.left]));
  let rem = budget;
  let total = 0;
  for (let guard = 0; rem >= 1 && guard < 400; guard++) {
    const p = prices(p0)[id] ?? 0;
    const ask = asks.find((o) => (left.get(o.id) ?? 0) > 0 && o.px <= rem);
    const a = ask ? ask.px / LOT : null;
    // Points the market maker takes before its price reaches the ask (closed form), whole points only.
    const room = a === null ? rem : a > p ? Math.floor(moveTo(p, a, p0.b).points) : 0;
    if (ask && room < 1) {
      const lots = Math.min(left.get(ask.id)!, Math.floor(rem / ask.px));
      left.set(ask.id, left.get(ask.id)! - lots);
      legs.push({ src: "book", order: ask.id, px: ask.px, lots, shares: lots * LOT, points: lots * ask.px });
      rem -= lots * ask.px;
      total += lots * LOT;
      continue;
    }
    const spend = Math.min(rem, room);
    const sh = buy(p0, id, spend);
    pushAmm(legs, spend, sh);
    rem -= spend;
    total += sh;
  }
  // What a whole lot could not use goes to the market maker.
  if (rem >= 1) {
    const sh = buy(p0, id, rem);
    pushAmm(legs, rem, sh);
    total += sh;
    rem = 0;
  }
  return { legs, total, ammOnly, used: budget - rem };
}

/**
 * Sell `shares` of outcome `id` for the most points: to the best bid while it pays more than the market maker's
 * price, to the market maker until its price falls to that bid, and again. Book legs pay whole points; the market
 * maker's points are summed and rounded down once at the end (`total`).
 */
export function routeSell(pool: Pool, id: string, bids: Order[], shares: number): Route {
  const ammOnly = Math.floor(sellValue(pool, id, shares));
  const p0 = clonePool(pool);
  const legs: Leg[] = [];
  const left = new Map(bids.map((o) => [o.id, o.left]));
  let rem = shares;
  let bookPts = 0;
  let ammPts = 0;
  for (let guard = 0; rem > 1e-9 && guard < 400; guard++) {
    const p = prices(p0)[id] ?? 0;
    const bid = rem >= LOT ? bids.find((o) => (left.get(o.id) ?? 0) > 0) : undefined;
    const t = bid ? bid.px / LOT : null;
    // Shares the market maker buys back before its price falls to the bid: the move from t up to p, in reverse.
    const room = t === null ? rem : t < p ? moveTo(t, p, p0.b).shares : 0;
    if (bid && room < 1e-9) {
      const lots = Math.min(left.get(bid.id)!, Math.floor(rem / LOT));
      left.set(bid.id, left.get(bid.id)! - lots);
      legs.push({ src: "book", order: bid.id, px: bid.px, lots, shares: lots * LOT, points: lots * bid.px });
      rem -= lots * LOT;
      bookPts += lots * bid.px;
      continue;
    }
    // Sell to the market maker while it pays more than the bid (all of it when there is no bid).
    const amt = Math.min(rem, room);
    const pts = sell(p0, id, amt);
    pushAmm(legs, pts, amt);
    ammPts += pts;
    rem -= amt;
  }
  for (const l of legs) if (l.src === "amm") l.points = Math.round(l.points * 100) / 100;
  return { legs, total: bookPts + Math.floor(ammPts), ammOnly, used: shares - rem };
}
