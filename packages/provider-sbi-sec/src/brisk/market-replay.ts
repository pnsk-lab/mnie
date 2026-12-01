import type {
  MarketAuctionQuote,
  MarketInstrumentStatus,
  MarketOrderBookOrders,
  MarketOrderBookRow,
  MarketQuoteFields,
  MarketQuoteSide,
  MarketReplayRequest,
  MarketReplaySnapshot,
} from '@mnie/types'
import type { BriskBoardOrders, BriskBoardRow, BriskQuote } from './protocol'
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

export const formatPriceTenths = (price10: number): string => {
  const whole = Math.trunc(price10 / 10)
  const frac = Math.abs(price10 % 10)
  return frac === 0 ? String(whole) : `${whole}.${frac}`
}

export const formatPrice10 = (price10: number | null | undefined): string | undefined => {
  if (price10 === null || price10 === undefined || price10 <= 0) return undefined
  return formatPriceTenths(price10)
}

const quoteSide = (side: number): MarketQuoteSide => {
  if (side === 0) return 'buy'
  if (side === 1) return 'sell'
  throw new Error('invalid SBI market quote side')
}

const mapAuction = (
  price10: number,
  volume: number,
  turnover10: number,
  side: number,
): MarketAuctionQuote | undefined => {
  const price = formatPrice10(price10)
  if (price === undefined) return undefined
  return {
    price,
    volume: String(volume),
    turnover: String(turnover10 / 10),
    imbalanceSide: side === 2 ? 'balanced' : quoteSide(side),
  }
}

const instrumentStatuses: Partial<Record<number, MarketInstrumentStatus>> = {
  5: 'afternoon_trading',
  6: 'pre_closing',
  7: 'afternoon_closing',
}

export const mapBriskQuoteFields = (quote: BriskQuote, tradingDate: string): MarketQuoteFields => {
  const vwap = formatPrice10(quote.vwap10)
  const openingAuction = mapAuction(
    quote.indicativeOpenPrice10,
    quote.indicativeOpenVolume,
    quote.indicativeOpenPrice10 * quote.indicativeOpenVolume,
    quote.indicativeOpenImbalanceSide,
  )
  const referencePrice = formatPrice10(quote.referencePrice10)
  const closingSpecialFillPrice = formatPrice10(quote.closingSpecialFillPrice10)
  const indicativeAuction = mapAuction(
    quote.indicativePrice10,
    quote.indicativeVolume,
    quote.indicativeTurnover10,
    quote.indicativeImbalanceSide,
  )
  const closingAuction = mapAuction(
    quote.closingIndicativePrice10,
    quote.closingIndicativeVolume,
    quote.closingIndicativeTurnover10,
    quote.closingIndicativeImbalanceSide,
  )
  const instrumentStatus = instrumentStatuses[quote.issueStatus]
  const renewalTime =
    quote.specialQuoteTimeUs > 0
      ? new Date(
          Date.parse(`${tradingDate}T00:00:00+09:00`) + Math.trunc(quote.specialQuoteTimeUs / 1000),
        ).toISOString()
      : undefined
  const lastPrice = formatPrice10(quote.displayedLastPrice10 || quote.lastPrice10)
  const displayedLastPrice = formatPrice10(quote.displayedLastPrice10)
  return {
    ...(lastPrice ? { lastPrice } : {}),
    ...(displayedLastPrice ? { displayedLastPrice } : {}),
    ...(formatPrice10(quote.bidPrice10) ? { bidPrice: formatPrice10(quote.bidPrice10) } : {}),
    ...(formatPrice10(quote.askPrice10) ? { askPrice: formatPrice10(quote.askPrice10) } : {}),
    ...(formatPrice10(quote.openPrice10) ? { openPrice: formatPrice10(quote.openPrice10) } : {}),
    ...(formatPrice10(quote.highPrice10) ? { highPrice: formatPrice10(quote.highPrice10) } : {}),
    ...(formatPrice10(quote.lowPrice10) ? { lowPrice: formatPrice10(quote.lowPrice10) } : {}),
    ...(quote.projectedVolume > 0 ? { volume: String(quote.projectedVolume) } : {}),
    ...(quote.isLastPricePredicted ? { isPredicted: true } : {}),
    ...(vwap === undefined ? {} : { vwap }),
    turnover: String(quote.turnover10 / 10),
    ...(quote.quoteFlag === 2
      ? {
          specialQuote: {
            side: quoteSide(quote.quoteSide),
            ...(renewalTime === undefined ? {} : { renewalTime }),
          },
        }
      : {}),
    ...(quote.quoteFlag === 3
      ? { continuousExecutionQuote: { side: quoteSide(quote.quoteSide) } }
      : {}),
    ...(indicativeAuction === undefined ? {} : { indicativeAuction }),
    ...(closingAuction === undefined ? {} : { closingAuction }),
    ...(openingAuction === undefined ? {} : { openingAuction }),
    ...(referencePrice === undefined ? {} : { referencePrice }),
    ...(closingSpecialFillPrice === undefined
      ? {}
      : {
          closingSpecialFill: {
            price: closingSpecialFillPrice,
            side: quoteSide(quote.closingSpecialFillSide),
          },
        }),
    ...(instrumentStatus === undefined ? {} : { instrumentStatus }),
  }
}

export const mapBriskBoardOrders = ({
  quantity,
  orderCount,
}: BriskBoardOrders): MarketOrderBookOrders => ({
  quantity: quantity.toString(),
  orderCount: orderCount.toString(),
})

export const mapBriskBoardRow = (row: BriskBoardRow): MarketOrderBookRow => ({
  bid: mapBriskBoardOrders(row.bid),
  ask: mapBriskBoardOrders(row.ask),
  bidClose: mapBriskBoardOrders(row.bidClose),
  askClose: mapBriskBoardOrders(row.askClose),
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
      ...mapBriskQuoteFields(quote, tradingDate),
    },
    orderBook: {
      market: mapBriskBoardRow(book.market),
      levels: book.levels.map((row) => {
        const price = formatPrice10(row.price10)
        if (price === undefined) throw new Error('invalid market replay price level')
        return { price, ...mapBriskBoardRow(row) }
      }),
    },
  }
}
