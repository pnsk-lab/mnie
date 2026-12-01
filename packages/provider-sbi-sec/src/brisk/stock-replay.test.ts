import { expect, test } from 'vite-plus/test'
import { readMarketReplay } from './market-replay'
import { BriskStockReplay } from './stock-replay'

test('skips updates covered by the snapshot and handles a split live record', () => {
  const bytes = new Uint8Array(20 + 16 + 16 + 18)
  const view = new DataView(bytes.buffer)
  view.setUint32(0, bytes.length, true)
  view.setUint32(8, 3, true)
  bytes.set([30, 7], 20)
  bytes[53] = 1
  const replay = new BriskStockReplay(
    bytes,
    [
      {
        issueId: 0,
        code: '1301',
        name: 'Example',
        issueType: 0,
        lotSize: 100,
        tickType: 1,
        basePrice10: 0,
        limitUp10: 100,
        limitDown10: 0,
      },
    ],
    0,
    [6],
    undefined,
    {
      morning_session_pre_open_time: 0,
      morning_session_open_time: 0,
      morning_session_close_time: 0,
      afternoon_session_pre_open_time: 0,
      afternoon_session_open_time: 0,
      afternoon_session_pre_close_time: 0,
      afternoon_session_close_time: 31,
      sq_jump_interval: 180,
    },
    undefined,
    true,
  )
  const update = Uint8Array.of(1, 0, 8, 0, 0)
  expect(replay.feed(update).changed.size).toBe(0)
  expect(replay.sessionDone).toBe(false)
  expect(replay.feed(update.subarray(0, 2)).changed.size).toBe(0)
  expect(replay.feed(update.subarray(2)).changed).toEqual(new Set([0]))
  expect(replay.sessionDone).toBe(true)
  expect(replay.marketFinished).toBe(true)
  expect(replay.quote(0)).toMatchObject({ frame: 8, sourceTimeUs: 31 })
  expect(replay.quote(0, 7)).toMatchObject({
    frame: 7,
    sourceTimeUs: 30,
    hasPreviousFrame: false,
    hasNextFrame: true,
  })
  expect(replay.feed(update).changed).toEqual(new Set([0]))
  expect(replay.sessionDone).toBe(false)
  expect(replay.marketFinished).toBe(true)
  expect(replay.quote(0, 8)).toMatchObject({
    frame: 8,
    sourceTimeUs: 31,
    hasPreviousFrame: false,
    hasNextFrame: true,
  })
  expect(replay.quote(0)).toMatchObject({
    frame: 9,
    sourceTimeUs: 32,
    hasPreviousFrame: true,
    hasNextFrame: false,
  })
  const connection = {
    boot: { tradingDate: '2026-12-01', protocolVersion: 18000, masterIssueCount: 1 },
    quote: (_code: string, frame?: number) => replay.quote(0, frame),
    orderBook: (_code: string, frame?: number) => replay.orderBook(0, frame),
  }
  const request = { instrumentId: '1301', frame: 7, tradingDate: '2026-12-01' }
  const historical = readMarketReplay(connection, request)
  expect(historical).toMatchObject({
    instrumentId: '1301',
    venue: 'XTKS',
    tradingDate: '2026-12-01',
    frame: 7,
    latestFrame: 9,
    quote: { sourceTimeUs: 30 },
    orderBook: {
      market: { bid: { quantity: '0', orderCount: '0' } },
      levels: [],
    },
  })
  expect(() => JSON.stringify(historical)).not.toThrow()
  expect(readMarketReplay(connection, { instrumentId: '1301', frame: 'latest' })).toMatchObject({
    frame: 9,
    quote: { sourceTimeUs: 32 },
  })
  expect(() => readMarketReplay(connection, { ...request, frame: 6 })).toThrow('unavailable')
  expect(() => readMarketReplay(connection, { ...request, frame: 10 })).toThrow('unavailable')
  expect(() => readMarketReplay(connection, { ...request, tradingDate: '2026-11-30' })).toThrow(
    'trading date 2026-11-30 is unavailable',
  )

  expect(() => replay.quote(0, 6)).toThrow('unavailable')
  expect(() => replay.quote(0, 10)).toThrow('unavailable')
})

test('replays the session boundaries for a newly registered issue', () => {
  const morningClose = 25_200_000_001
  const replay = new BriskStockReplay(new Uint8Array(), [], 0, [], undefined, {
    morning_session_pre_open_time: 0,
    morning_session_open_time: 0,
    morning_session_close_time: morningClose,
    afternoon_session_pre_open_time: morningClose,
    afternoon_session_open_time: morningClose + 1,
    afternoon_session_pre_close_time: morningClose + 10,
    afternoon_session_close_time: morningClose + 11,
    sq_jump_interval: 180,
  })
  replay.addIssue({
    issueId: 0,
    code: '130A',
    name: 'Example',
    tickType: 1,
    lotSize: 100,
    issueType: 1,
    basePrice10: 24000,
    limitDown10: 23000,
    limitUp10: 25000,
  })
  expect(replay.quote(0)).toMatchObject({ frame: 0, sourceTimeUs: 25_200_000_000 })
  const morningTrade = Uint8Array.of(5, 0, 8, 0, 0, 10, 0x61, 0x09, 1)
  expect(replay.feed(morningTrade).changed).toEqual(new Set([0]))
  expect(replay.quote(0)).toMatchObject({
    frame: 1,
    sourceTimeUs: morningClose,
    lastPrice10: 24010,
  })
  const stock = replay['stocks'].get(0)
  expect(stock?.['afterMorningClose']).toMatchObject({ untilFrame: -1, price10: 24010 })

  const afternoonTrade = Uint8Array.of(7, 0, 8, 0, 0, 0x40, 0x01, 10, 0x62, 0x09, 1)
  expect(replay.feed(afternoonTrade).trades).toMatchObject([{ price10: 24020, quantity: 100 }])
  expect(replay.quote(0)).toMatchObject({ frame: 2, issueStatus: 5, lastPrice10: 24020 })
  expect(stock?.['afterMorningClose']).toMatchObject({ untilFrame: 2, price10: 24010 })
})
