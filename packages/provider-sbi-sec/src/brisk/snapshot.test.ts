import { expect, test } from 'vite-plus/test'
import {
  readSnapshotBoard,
  readSnapshotOhlc,
  readSnapshotQuote,
  readSnapshotSession,
  readSnapshotReferencePrice,
  snapshotRecords,
  snapshotTrades,
  snapshotUpdates,
} from './snapshot'

test('decodes signed price offsets across a tick boundary', () => {
  const bytes = new Uint8Array(36)
  const view = new DataView(bytes.buffer)
  view.setUint32(0, bytes.length, true)
  view.setUint32(8, 1, true)
  bytes.set([30, 7, 0x41, 0, 1, 2, 0, 4, 5, 0, 2, 1, 3, 0x42, 6, 1], 20)
  const [{ state } = {}] = snapshotRecords(bytes, bytes.length)
  if (!state) throw new Error('missing snapshot state')
  expect(readSnapshotQuote(state, { tickType: 1, basePrice10: 30_000, lotSize: 100 })).toEqual({
    frame: 7,
    sourceTimeUs: 30,
    lastPrice10: 29_990,
    openPrice10: 30_000,
    bidPrice10: 30_050,
    askPrice10: 30_100,
    volume: 400,
    turnover10: 500,
    quoteFlag: 2,
    quoteSide: 1,
    issueStatus: 3,
    indicativePrice10: 29_980,
    indicativeVolume: 600,
    indicativeImbalanceSide: 1,
  })
  expect(
    readSnapshotReferencePrice(state, { tickType: 1, basePrice10: 30_000, lotSize: 100 }),
  ).toBe(30_100)
  const master = { tickType: 1, basePrice10: 30_000, lotSize: 100 }
  const closing = { closeTimeUs: 29, untilFrame: 8, tickDelta: 3 }
  expect(readSnapshotReferencePrice(state, master, closing)).toBe(30_150)
  expect(readSnapshotReferencePrice(state, master, { ...closing, closeTimeUs: 30 })).toBe(30_100)
  expect(readSnapshotReferencePrice(state, master, { ...closing, untilFrame: 7 })).toBe(30_100)
})

test('reads sparse board levels and stops before the following section', () => {
  const market = Array.from({ length: 15 }, (_, i) => i)
  const first = Array.from({ length: 15 }, (_, i) => i + 20)
  const second = Array.from({ length: 15 }, (_, i) => i + 40)
  const bytes = Uint8Array.of(0x42, 5, ...market, 1, ...first, 4, ...second, 0, 0xff)
  expect(readSnapshotBoard(bytes, 0, bytes.length)).toEqual({
    startOffset: 0,
    firstTick: -2,
    span: 5,
    market: market.map(BigInt),
    levels: [
      { tick: -2, fields: first.map(BigInt) },
      { tick: 2, fields: second.map(BigInt) },
    ],
    nextOffset: bytes.length - 1,
  })
  bytes[33] = 5
  expect(() => readSnapshotBoard(bytes, 0, bytes.length)).toThrow(/exceeds its price span/)
})

test('restores trade deltas and omitted-history markers', () => {
  const bytes = new Uint8Array(31)
  const view = new DataView(bytes.buffer)
  view.setUint32(0, bytes.length, true)
  view.setUint32(12, 2, true)
  bytes.set([3, 1, 5, 1, 10, 1, 2, 0x41, 3, 2, 2], 20)
  const [record] = snapshotRecords(bytes, bytes.length)
  if (!record) throw new Error('missing snapshot record')
  const issue = { issueId: 0, code: '1301' }
  expect([...snapshotTrades(bytes, record, 0, { ...issue, tickType: 1, lotSize: 100 })]).toEqual([
    { ...issue, frame: 0, timeUs: 0, price10: 0, quantity: 0, side: 3 },
    { ...issue, frame: 1, timeUs: 10, price10: 50, quantity: 100, side: 1 },
    { ...issue, frame: 3, timeUs: 12, price10: 40, quantity: 300, side: 2 },
  ])
})

test('reads framed snapshot updates after the retained trades', () => {
  const bytes = new Uint8Array(33)
  const view = new DataView(bytes.buffer)
  view.setUint32(0, bytes.length, true)
  view.setUint32(16, 1, true)
  bytes.set([2, 1, 0x41, 1, 1, 0, 1, 5, 1, 0, 8, 0, 0], 20)
  const record = {
    issueId: 0,
    offset: 0,
    length: bytes.length,
    historyLimit: 1,
    state: { frame: 7 },
  }

  expect(snapshotUpdates(bytes, record, 20)).toEqual([
    { frame: 6, bytes: Uint8Array.of(1, 0, 8, 0, 0) },
  ])
  expect(() => snapshotUpdates(bytes, { ...record, length: 32 }, 20)).toThrow('truncated')
})

test('decodes full and close-only OHLC snapshot intervals', () => {
  const master = { tickType: 1, basePrice10: 100, lotSize: 100 }
  const parse = (flags: number, prices: number[]) => {
    const bytes = new Uint8Array(40 + prices.length)
    const view = new DataView(bytes.buffer)
    view.setUint32(0, bytes.length, true)
    view.setUint32(8, flags, true)
    bytes.set(prices, 40)
    const [record] = snapshotRecords(bytes, bytes.length)
    if (!record) throw new Error('missing snapshot record')
    return readSnapshotOhlc(bytes, record, 1, master)
  }
  expect(parse(1, [1, 2, 0x41, 0, 3, 4])).toEqual([
    { openPrice10: 110, highPrice10: 120, lowPrice10: 90, closePrice10: 100, turnover10: 400 },
  ])
  expect(parse(5, [0x41])).toEqual([
    { openPrice10: 0, highPrice10: 0, lowPrice10: 0, closePrice10: 90, turnover10: 0 },
  ])
})

test('reads the signed morning-session price offset and the frame cutoffs', () => {
  const bytes = new Uint8Array(36)
  bytes.set([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x42, 3, 7, 9, 4], 20)
  const session = readSnapshotSession(
    bytes,
    { offset: 0, length: bytes.length, flags: 1, state: { nextOffset: 20 } },
    0,
  )
  expect(session.morningSession).toEqual({
    closingTickDelta: -2,
    openingFrame: 3,
    closingFrame: 7,
  })
  expect(session.referenceAfterMorningClose).toEqual({ untilFrame: 9, tickDelta: 4 })
  expect(session.payloadOffset).toBe(bytes.length)
})

test('preserves the signed unset sentinel in session frame boundaries', () => {
  const unset = [0xff, 0xff, 0xff, 0xff, 0x0f]
  const bytes = Uint8Array.of(...new Uint8Array(32), ...unset, ...unset, ...unset, 0)
  const session = readSnapshotSession(
    bytes,
    { offset: 0, length: bytes.length, flags: 1, state: { nextOffset: 20 } },
    0,
  )
  expect(session.morningSession).toMatchObject({ openingFrame: -1, closingFrame: -1 })
  expect(session.referenceAfterMorningClose?.untilFrame).toBe(-1)
})
