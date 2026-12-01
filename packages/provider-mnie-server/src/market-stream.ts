import type {
  MarketDataStreamEvent,
  MarketDataStreamRequest,
  MarketQuoteSide,
  StreamSubscribeOptions,
} from '@mnie/types'

const optionalStrings = (value: Record<string, unknown>, keys: string[]) =>
  keys.every((key) => value[key] === undefined || typeof value[key] === 'string')

const isOrderBookOrders = (value: unknown) =>
  value !== null &&
  typeof value === 'object' &&
  'quantity' in value &&
  typeof value.quantity === 'string' &&
  /^-?\d+$/u.test(value.quantity) &&
  'orderCount' in value &&
  typeof value.orderCount === 'string' &&
  /^\d+$/u.test(value.orderCount)

const isOrderBookRow = (value: unknown) =>
  value !== null &&
  typeof value === 'object' &&
  'bid' in value &&
  isOrderBookOrders(value.bid) &&
  'ask' in value &&
  isOrderBookOrders(value.ask) &&
  'bidClose' in value &&
  isOrderBookOrders(value.bidClose) &&
  'askClose' in value &&
  isOrderBookOrders(value.askClose)

const isOrderBookLevel = (value: unknown) =>
  value !== null &&
  typeof value === 'object' &&
  'price' in value &&
  typeof value.price === 'string' &&
  /^\d+(?:\.\d+)?$/u.test(value.price) &&
  isOrderBookRow(value)

const isDecimal = (value: unknown) => typeof value === 'string' && /^-?\d+(?:\.\d+)?$/u.test(value)

const isTimestamp = (value: unknown) =>
  typeof value === 'string' &&
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/u.test(value) &&
  Number.isFinite(Date.parse(value))

const isQuoteSide = (value: unknown) => value === 'buy' || value === 'sell'

const isDirectionalQuote = (value: unknown): value is { side: MarketQuoteSide } =>
  value !== null && typeof value === 'object' && 'side' in value && isQuoteSide(value.side)

const isAuctionQuote = (value: unknown) =>
  value !== null &&
  typeof value === 'object' &&
  'price' in value &&
  isDecimal(value.price) &&
  'volume' in value &&
  isDecimal(value.volume) &&
  'turnover' in value &&
  isDecimal(value.turnover) &&
  'imbalanceSide' in value &&
  (isQuoteSide(value.imbalanceSide) || value.imbalanceSide === 'balanced')

const hasValidQuoteDetails = (value: Record<string, unknown>) =>
  ['vwap', 'turnover', 'referencePrice'].every(
    (key) => value[key] === undefined || isDecimal(value[key]),
  ) &&
  (value.indicativeAuction === undefined || isAuctionQuote(value.indicativeAuction)) &&
  (value.closingAuction === undefined || isAuctionQuote(value.closingAuction)) &&
  (value.openingAuction === undefined || isAuctionQuote(value.openingAuction)) &&
  (value.continuousExecutionQuote === undefined ||
    isDirectionalQuote(value.continuousExecutionQuote)) &&
  (value.specialQuote === undefined ||
    (isDirectionalQuote(value.specialQuote) &&
      (!('renewalTime' in value.specialQuote) || isTimestamp(value.specialQuote.renewalTime)))) &&
  (value.closingSpecialFill === undefined ||
    (isDirectionalQuote(value.closingSpecialFill) &&
      'price' in value.closingSpecialFill &&
      isDecimal(value.closingSpecialFill.price))) &&
  (value.instrumentStatus === undefined ||
    value.instrumentStatus === 'afternoon_trading' ||
    value.instrumentStatus === 'pre_closing' ||
    value.instrumentStatus === 'afternoon_closing')

const isOptionalSourceInteger = (value: unknown) =>
  value === undefined || (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0)

const isMarketEvent = (value: unknown): value is MarketDataStreamEvent => {
  if (
    !value ||
    typeof value !== 'object' ||
    !('timestamp' in value) ||
    typeof value.timestamp !== 'string'
  )
    return false
  if (!('type' in value)) return false
  if (value.type === 'heartbeat') return true
  if (value.type === 'status') {
    return (
      'state' in value &&
      (value.state === 'ready' || value.state === 'market_finished' || value.state === 'closed') &&
      (!('code' in value) || typeof value.code === 'number') &&
      optionalStrings(value, ['reason'])
    )
  }
  if (
    !('instrumentId' in value) ||
    typeof value.instrumentId !== 'string' ||
    !('venue' in value) ||
    typeof value.venue !== 'string' ||
    ('sourceTimeUs' in value && !isOptionalSourceInteger(value.sourceTimeUs)) ||
    ('sourceSequence' in value && !isOptionalSourceInteger(value.sourceSequence)) ||
    ('sourceLatestSequence' in value && !isOptionalSourceInteger(value.sourceLatestSequence))
  )
    return false
  if (value.type === 'orderbook') {
    return (
      'market' in value &&
      isOrderBookRow(value.market) &&
      'levels' in value &&
      Array.isArray(value.levels) &&
      value.levels.every(isOrderBookLevel)
    )
  }
  if (value.type === 'instrument_master' || value.type === 'price_limits') {
    return (
      optionalStrings(value, ['referencePrice', 'upperLimitPrice', 'lowerLimitPrice']) &&
      (value.type === 'price_limits' ||
        ('name' in value &&
          typeof value.name === 'string' &&
          'tickType' in value &&
          typeof value.tickType === 'string' &&
          (!('lotSize' in value) ||
            (typeof value.lotSize === 'number' &&
              Number.isSafeInteger(value.lotSize) &&
              value.lotSize >= 0))))
    )
  }
  if (value.type === 'quote') {
    return (
      optionalStrings(value, [
        'lastPrice',
        'displayedLastPrice',
        'bidPrice',
        'askPrice',
        'openPrice',
        'highPrice',
        'lowPrice',
        'volume',
      ]) &&
      (!('isPredicted' in value) || typeof value.isPredicted === 'boolean') &&
      hasValidQuoteDetails(value)
    )
  }
  return (
    value.type === 'trade' &&
    'price' in value &&
    typeof value.price === 'string' &&
    'quantity' in value &&
    typeof value.quantity === 'string' &&
    (!('side' in value) ||
      value.side === 'buy' ||
      value.side === 'sell' ||
      value.side === 'unknown')
  )
}

async function* readEvents(url: URL, token: string, signal: AbortSignal) {
  signal.throwIfAborted()
  const response = await fetch(url, {
    headers: { Accept: 'text/event-stream', Authorization: `Bearer ${token}` },
    signal,
  })
  if (!response.ok) {
    const payload: unknown = response.headers.get('content-type')?.includes('application/json')
      ? await response.json()
      : await response.body?.cancel()
    const error =
      payload &&
      typeof payload === 'object' &&
      'error' in payload &&
      typeof payload.error === 'string'
        ? `: ${payload.error}`
        : ''
    throw new Error(`Mnie market stream request failed with HTTP ${response.status}${error}`)
  }
  if (
    response.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase() !==
      'text/event-stream' ||
    !response.body
  ) {
    await response.body?.cancel()
    throw new Error('invalid Mnie market stream response')
  }
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader()
  const abort = () => {
    void reader.cancel().catch(() => {})
  }
  signal.addEventListener('abort', abort, { once: true })
  let pending = ''
  let eventName = ''
  let data: string[] = []
  try {
    while (!signal.aborted) {
      const { done, value } = await reader.read()
      if (value) pending += value
      const lines = pending.split(/\r\n|\n|\r(?!$)/u)
      pending = lines.pop() ?? ''
      if (done && pending.endsWith('\r')) lines.push(pending.slice(0, -1))
      for (const line of lines) {
        if (signal.aborted) return
        if (line === '') {
          if (data.length) {
            const payload: unknown = JSON.parse(data.join('\n'))
            if (eventName === 'error') throw new Error('Mnie market stream failed upstream')
            if (!isMarketEvent(payload) || (eventName && eventName !== payload.type)) {
              throw new Error('invalid Mnie market stream event')
            }
            yield payload
          }
          eventName = ''
          data = []
        } else {
          const separator = line.indexOf(':')
          const field = separator < 0 ? line : line.slice(0, separator)
          const content = separator < 0 ? '' : line.slice(separator + 1).replace(/^ /u, '')
          if (field === 'data') data.push(content)
          if (field === 'event') eventName = content
        }
      }
      if (done) {
        if (data.length || (pending && !pending.endsWith('\r')))
          throw new Error('incomplete Mnie market stream event')
        return
      }
    }
  } catch (error) {
    if (!signal.aborted) throw error
  } finally {
    signal.removeEventListener('abort', abort)
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

const csv = (values: readonly string[]) => {
  if (values.some((value) => value.includes(',')))
    throw new Error('market stream filters cannot contain commas')
  return values.join(',')
}

export const subscribeMarketStream = (
  url: URL,
  token: string,
  request: MarketDataStreamRequest,
  lifetime: AbortSignal,
  options?: StreamSubscribeOptions,
): AsyncIterable<MarketDataStreamEvent> => {
  if (request.instruments) {
    url.searchParams.set(
      'instruments',
      csv(request.instruments.map(({ instrumentId }) => instrumentId)),
    )
    if (request.instruments.some(({ venue }) => venue !== undefined)) {
      url.searchParams.set('venues', csv(request.instruments.map(({ venue }) => venue ?? '')))
    }
  }
  if (request.channels) url.searchParams.set('channels', csv(request.channels))
  return {
    [Symbol.asyncIterator]() {
      const controller = new AbortController()
      const signals = [controller.signal, lifetime]
      if (options?.signal) signals.push(options.signal)
      const signal = AbortSignal.any(signals)
      const iterator = readEvents(url, token, signal)
      return {
        next: () => iterator.next(),
        return: () => {
          controller.abort()
          return iterator.return(undefined)
        },
      }
    },
  }
}
