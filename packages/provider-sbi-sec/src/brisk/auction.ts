import { renewalWidth10 } from './special-quote'
import { price10ToTick, roundUpPrice10, snapshotPrices10 } from './tick-prices'

interface AuctionBoard {
  market: readonly bigint[]
  levels: ReadonlyMap<number, readonly bigint[]>
  firstTick: number
  lastTick: number
}

export function indicativeAuction(
  board: AuctionBoard,
  referenceTick: number,
  lowerTick: number,
  upperTick: number,
  includeClosingOrders: boolean,
  allowUncrossed: boolean,
) {
  const noCross = { tick: 0, volume: 0n, imbalanceSide: 1, uncrossed: false }
  if (board.lastTick < board.firstTick) return noCross
  const tick = Math.min(board.lastTick, Math.max(board.firstTick, referenceTick))
  const quantity = (row: readonly bigint[] | undefined, bid: boolean) =>
    (row?.[bid ? 10 : 3] ?? 0n) + (includeClosingOrders ? (row?.[bid ? 9 : 2] ?? 0n) : 0n)
  const bidsAt = (price: number) => quantity(board.levels.get(price), true)
  const asksAt = (price: number) => quantity(board.levels.get(price), false)
  let bids = quantity(board.market, true)
  let asks = quantity(board.market, false)
  for (const [price, row] of board.levels) {
    if (price >= tick && price <= upperTick) bids += quantity(row, true)
    if (price <= tick && price >= lowerTick) asks += quantity(row, false)
  }
  if (!bids && !asks) return noCross

  const result = (price: number, buy: bigint, sell: bigint, uncrossed = false) => {
    const volume = buy < sell ? buy : sell
    if (!volume && (price !== tick || uncrossed)) return noCross
    return { tick: price, volume, imbalanceSide: buy < sell ? 1 : buy > sell ? 0 : 2, uncrossed }
  }

  if (bids <= asks && bids > 0n && bids >= asks - asksAt(tick)) {
    return result(tick, bids, asks)
  }
  if (bids > asks && asks > 0n && asks >= bids - bidsAt(tick)) {
    return result(tick, bids, asks)
  }
  if (bids > asks) {
    bids -= bidsAt(tick)
    let price = tick
    for (; price < upperTick - 1; price += 1) {
      const nextBids = bids - bidsAt(price + 1)
      asks += asksAt(price + 1)
      if (asks >= nextBids) return result(price + 1, bids, asks)
      bids = nextBids
    }
    if (!allowUncrossed) return noCross
    if (price < upperTick) asks += asksAt(++price)
    if (!bids || !asks) return noCross
    return result(price, bids, asks, true)
  }

  asks -= asksAt(tick)
  let price = tick
  for (; price > lowerTick + 1; price -= 1) {
    const nextAsks = asks - asksAt(price - 1)
    bids += bidsAt(price - 1)
    if (nextAsks <= bids) return result(price - 1, bids, asks)
    asks = nextAsks
  }
  if (!allowUncrossed) return noCross
  if (price > lowerTick) bids += bidsAt(--price)
  if (!bids || !asks) return noCross
  return result(price, bids, asks, true)
}

export function auctionQuotes(
  board: AuctionBoard,
  master: { tickType: number; limitDown10: number; limitUp10: number },
  referencePrice10: number,
  afterMorningClose: boolean,
) {
  const referenceTick = price10ToTick(master.tickType, referencePrice10)
  const lowerTick = price10ToTick(master.tickType, master.limitDown10)
  const upperTick = price10ToTick(master.tickType, master.limitUp10)
  const current = indicativeAuction(board, referenceTick, lowerTick, upperTick, false, false)
  const closing = indicativeAuction(
    board,
    referenceTick,
    lowerTick,
    upperTick,
    true,
    afterMorningClose,
  )
  const open = indicativeAuction(board, referenceTick, lowerTick, upperTick, false, true)
  const [indicativePrice10, closingIndicativePrice10, indicativeOpenPrice10] = snapshotPrices10(
    master.tickType,
    0,
    [current.tick, closing.tick, open.tick],
  )
  if (
    indicativePrice10 === undefined ||
    closingIndicativePrice10 === undefined ||
    indicativeOpenPrice10 === undefined
  ) {
    throw new Error('missing BRiSK indicative price')
  }
  return {
    indicativePrice10,
    indicativeOpenPrice10,
    indicativeOpenVolume: Number(open.volume),
    indicativeOpenImbalanceSide: open.imbalanceSide,
    indicativeVolume: Number(current.volume),
    indicativeImbalanceSide: current.imbalanceSide,
    closingIndicativePrice10,
    closingIndicativeVolume: Number(closing.volume),
    closingIndicativeImbalanceSide: closing.imbalanceSide,
  }
}

export function closingSpecialFill(
  board: AuctionBoard,
  master: { tickType: number; limitDown10: number; limitUp10: number },
  referencePrice10: number,
  indicativePrice10: number,
  isPreClosing: boolean,
  afterMorningClose = false,
) {
  const none = {
    closingSpecialFillPrice10: 0,
    closingSpecialFillSide: 1,
    outsideRenewalRange: false,
    specialFillVolume: 0,
  }
  if (!isPreClosing || !indicativePrice10) return none
  const { tickType, limitDown10, limitUp10 } = master
  const width = renewalWidth10(referencePrice10) * (afterMorningClose ? 2 : 1)
  const lower = Math.max(0, referencePrice10 - width)
  const upper = referencePrice10 + width
  const roundedUpper = roundUpPrice10(tickType, upper)
  const below = indicativePrice10 < lower
  if (!below && indicativePrice10 <= roundedUpper) return none
  const price10 = Math.max(limitDown10, Math.min(limitUp10, below ? lower : roundedUpper))
  const tick = price10ToTick(tickType, price10)
  const quantity = (row: readonly bigint[], bid: boolean) =>
    (row[bid ? 10 : 3] ?? 0n) + (row[bid ? 9 : 2] ?? 0n)
  let bids = quantity(board.market, true)
  let asks = quantity(board.market, false)
  for (const [price, row] of board.levels) {
    if (price >= tick) bids += quantity(row, true)
    if (price <= tick) asks += quantity(row, false)
  }
  return bids > 0n && asks > 0n
    ? {
        closingSpecialFillPrice10: price10,
        closingSpecialFillSide: below ? 1 : 0,
        outsideRenewalRange: true,
        specialFillVolume: Number(bids < asks ? bids : asks),
      }
    : { ...none, outsideRenewalRange: true }
}
