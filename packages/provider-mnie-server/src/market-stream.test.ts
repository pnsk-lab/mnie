import { afterEach, expect, test, vi } from 'vite-plus/test'
import type { MarketDataStreamEvent } from '@mnie/types'
import { subscribeMarketStream } from './market-stream'

afterEach(() => vi.unstubAllGlobals())

const quote = {
  type: 'quote',
  timestamp: '2026-12-01T06:00:00.000Z',
  instrumentId: '7203',
  venue: 'XTKS',
  vwap: '1234.5',
  turnover: '123450',
  specialQuote: { side: 'sell', renewalTime: '2026-12-01T06:03:00.123Z' },
  continuousExecutionQuote: { side: 'buy' },
  indicativeAuction: {
    price: '1234.7',
    volume: '10',
    turnover: '12347',
    imbalanceSide: 'balanced',
  },
  closingAuction: { price: '1234.6', volume: '25', turnover: '30865', imbalanceSide: 'buy' },
  openingAuction: { price: '1234.8', volume: '15', turnover: '18522', imbalanceSide: 'sell' },
  closingSpecialFill: { price: '1234.4', side: 'buy' },
  referencePrice: '1234',
  instrumentStatus: 'pre_closing',
} satisfies MarketDataStreamEvent

const readQuote = async (payload: unknown) => {
  vi.stubGlobal(
    'fetch',
    async () =>
      new Response(`event: quote\ndata: ${JSON.stringify(payload)}\n\n`, {
        headers: { 'content-type': 'text/event-stream' },
      }),
  )
  const iterator = subscribeMarketStream(
    new URL('/market/stream', 'https://example.test'),
    'test-token',
    {},
    new AbortController().signal,
  )[Symbol.asyncIterator]()
  try {
    return (await iterator.next()).value
  } finally {
    await iterator.return?.()
  }
}

test('preserves quote details from SSE', async () => {
  expect(await readQuote(quote)).toEqual(quote)
})

test.each([
  ['vwap', 1234.5],
  ['turnover', '1e5'],
  ['instrumentStatus', 6],
  ['specialQuote', { side: 'sell', renewalTime: '15:03' }],
  ['continuousExecutionQuote', { side: 'ask' }],
  ['closingAuction', { ...quote.closingAuction, imbalanceSide: 0 }],
  ['indicativeAuction', { price: '1234.5' }],
  ['closingSpecialFill', { side: 'buy', price: 12344 }],
])('rejects invalid quote detail %s from SSE', async (field, value) => {
  await expect(readQuote({ ...quote, [field]: value })).rejects.toThrow(
    'invalid Mnie market stream event',
  )
})
