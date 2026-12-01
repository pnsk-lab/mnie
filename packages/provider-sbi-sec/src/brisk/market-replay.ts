import type { MarketReplayRequest, MarketReplaySnapshot } from '@mnie/types'
import type { BriskBoardOrders, BriskBoardRow } from './protocol'
import type { BriskRealtimeConnection } from './realtime'

export const parseMarketReplayRequest = (input: unknown): MarketReplayRequest => {
  if (
    typeof input !== 'object' ||
    input === null ||
    !('instrumentId' in input) ||
    typeof input.instrumentId !== 'string' ||
    !input.instrumentId.trim()
  ) {
    throw new Error('instrumentId is required for market replay')
  }
  if ('venue' in input && input.venue !== undefined && input.venue !== 'XTKS') {
    throw new Error('market replay is only available for XTKS')
  }
  const { instrumentId } = input
  if (
    'frame' in input &&
    input.frame === 'latest' &&
    (!('tradingDate' in input) || input.tradingDate === undefined)
  ) {
    return { instrumentId, frame: 'latest' }
  }
  if (
    !('frame' in input) ||
    typeof input.frame !== 'number' ||
    !Number.isSafeInteger(input.frame) ||
    input.frame < 0
  ) {
    throw new Error('frame must be a non-negative safe integer, or latest without a trading date')
  }
  if (
    !('tradingDate' in input) ||
    typeof input.tradingDate !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}$/.test(input.tradingDate)
  ) {
    throw new Error('a tradingDate in YYYY-MM-DD format is required for a numbered frame')
  }
  return { instrumentId, frame: input.frame, tradingDate: input.tradingDate }
}

export const formatPrice10 = (price10: number | null | undefined): string | undefined => {
  if (price10 === null || price10 === undefined || price10 <= 0) return undefined
  const whole = Math.trunc(price10 / 10)
  const frac = Math.abs(price10 % 10)
  return frac === 0 ? String(whole) : `${whole}.${frac}`
}

const mapOrders = ({ quantity, orderCount }: BriskBoardOrders) => ({
  quantity: quantity.toString(),
  orderCount: orderCount.toString(),
})

const mapRow = (row: BriskBoardRow) => ({
  bid: mapOrders(row.bid),
  ask: mapOrders(row.ask),
  closingBid: mapOrders(row.bidClose),
  closingAsk: mapOrders(row.askClose),
})

export const readMarketReplay = (
  connection: Pick<BriskRealtimeConnection, 'boot' | 'quote' | 'orderBook'>,
  request: MarketReplayRequest,
): MarketReplaySnapshot => {
  const { tradingDate } = connection.boot
  if (request.frame !== 'latest' && request.tradingDate !== tradingDate) {
    throw new Error(
      `market replay trading date ${request.tradingDate} is unavailable (loaded ${tradingDate})`,
    )
  }
  const { instrumentId } = request
  const quote = connection.quote(
    instrumentId,
    request.frame === 'latest' ? undefined : request.frame,
  )
  const book = connection.orderBook(instrumentId, quote.frame)
  return {
    instrumentId,
    venue: 'XTKS',
    tradingDate,
    frame: quote.frame,
    latestFrame: quote.maxFrame,
    currency: 'JPY',
    quote: {
      sourceTimeUs: quote.sourceTimeUs,
      lastPrice: formatPrice10(quote.lastPrice10),
      displayedLastPrice: formatPrice10(quote.displayedLastPrice10),
      bidPrice: formatPrice10(quote.bidPrice10),
      askPrice: formatPrice10(quote.askPrice10),
      openPrice: formatPrice10(quote.openPrice10),
      indicativePrice: formatPrice10(quote.indicativePrice10),
      volume: String(quote.volume),
      isPredicted: quote.isLastPricePredicted,
    },
    orderBook: {
      market: mapRow(book.market),
      levels: book.levels.map((row) => {
        const price = formatPrice10(row.price10)
        if (price === undefined) throw new Error('invalid market replay price level')
        return { price, ...mapRow(row) }
      }),
    },
  }
}
