import { expect, test } from 'vite-plus/test'
import {
  BriskStreamControls,
  readBoardFieldDelta,
  readStreamTrade,
  readStreamUpdate,
  readStreamUpdateHeader,
  streamBoardUpdates,
  streamRecordLength,
} from './stream-records'

test('finds the length of a quote update with optional sections', () => {
  const data = new Uint8Array(16)
  data[0] = 0x0f
  data[2] = 2
  data[7] = 2
  data[12] = 2
  data[15] = 0x21
  for (let end = 0; end < data.length; end += 1) {
    expect(streamRecordLength(data.subarray(0, end), 0)).toBeUndefined()
  }
  expect(streamRecordLength(data, 0)).toBe(data.length)
})

test('finds the initial frame table after a heartbeat', () => {
  const data = new Uint8Array(20)
  data[0] = 0xf0
  data.set([0x88, 2, 0], 9)
  expect(streamRecordLength(data, 0)).toBe(9)
  expect(streamRecordLength(data, 9)).toBe(11)
  expect(streamRecordLength(data.subarray(0, 19), 9)).toBeUndefined()
})

test('keeps a partial control record across chunks', () => {
  const data = new Uint8Array(20)
  const view = new DataView(data.buffer)
  data[0] = 0xf0
  view.setBigUint64(1, 0x123456789abcdefn, true)
  data.set([0x88, 2, 0], 9)
  view.setUint32(12, 123, true)
  view.setUint32(16, 0xffffffff, true)

  const controls = new BriskStreamControls()
  expect(controls.feed(data.subarray(0, 5))).toEqual([])
  expect(controls.feed(data.subarray(5, 14))).toEqual([
    { kind: 'heartbeat', time: 0x123456789abcdefn },
    { kind: 'reply', bytes: data.slice(0, 9) },
  ])
  expect(controls.feed(data.subarray(14))).toEqual([{ kind: 'frames', frames: [123, 0xffffffff] }])
})

test('preserves unsigned time deltas wider than 32 bits', () => {
  const data = Uint8Array.of(0, 0, 0, 0, 0x12, 0x34, 0x56, 0x78)
  new DataView(data.buffer).setUint32(0, ((0x1abc << 19) | (3 << 17) | (4321 << 4) | 9) >>> 0, true)
  expect(readStreamUpdateHeader(data)).toEqual({
    issueId: 4321,
    timeDeltaUs: 0x78563413abc,
    headerLength: 8,
  })
  expect(() => readStreamUpdateHeader(data.subarray(0, 7))).toThrow(/truncated/)
})

test('reads a trade after an extended status section', () => {
  const data = Uint8Array.of(7, 0, 0, 0, 0, 0, 2, 0, 0, 0, 0, 0x2a, 0xfe, 0xff, 1, 2, 3, 4, 5)
  expect(readStreamTrade(data, 5)).toEqual({
    priceTick: -2,
    quantityLots: 0x0504030201n,
    nextOffset: 19,
  })
  expect(() => readStreamTrade(data.subarray(0, 18), 5)).toThrow(/truncated/)
})

test('distinguishes a market update from relative price updates', () => {
  const record = Uint8Array.of(9, 0, 0, 0, 0, 0x22, 0, 0, 0x40, 0xfe, 0x21)
  expect([...streamBoardUpdates(record, 5)]).toEqual([
    { target: { kind: 'market' }, fields: [{ mask: 2, bytes: Uint8Array.of(0, 0) }] },
    { target: { kind: 'price', tickDelta: -2 }, fields: [] },
    { target: { kind: 'price', tickDelta: 1 }, fields: [] },
  ])
})

test('decodes signed board quantities and explicit or implicit order counts', () => {
  expect(readBoardFieldDelta(2, Uint8Array.of(0, 0xf8))).toEqual({
    quantityLots: -1n,
    orderCount: -1,
  })
  expect(readBoardFieldDelta(4, Uint8Array.of(9, 8, 1, 0xfd))).toEqual({
    quantityLots: 33n,
    orderCount: -3,
  })
  expect(readBoardFieldDelta(8, Uint8Array.of(0x81, 0xff))).toEqual({
    quantityLots: -2n,
    orderCount: -1,
  })
  expect(() => readBoardFieldDelta(16, Uint8Array.of(1))).toThrow(/field length/)
})

test('decodes status deltas before the board update', () => {
  const record = Uint8Array.of(0x0b, 0, 0, 0, 0, 0x94, 0x02, 0xfd, 0xff, 0xff, 0xff, 0x21)
  expect(readStreamUpdate(record)).toEqual({
    issueId: 0,
    timeDeltaUs: 0,
    headerLength: 5,
    status: { toggle: true, quoteFlagDelta: 2, issueStatusDelta: 2, valueDelta: -3 },
    trade: undefined,
    boardOffset: 11,
  })
})

test('decodes price-limit controls with flags in the issue field', () => {
  const record = new Uint8Array(17)
  const view = new DataView(record.buffer)
  view.setUint8(0, 0x28)
  view.setUint32(1, 0x80001234, true)
  view.setUint32(5, 44400, true)
  view.setUint32(9, 50000, true)
  view.setUint32(13, 40000, true)
  expect(new BriskStreamControls().feed(record)).toEqual([
    { kind: 'limits', issueId: 0x1234, limitUp10: 50000, limitDown10: 40000 },
  ])
})

test('decodes market time when the final byte matches the session conflict marker', () => {
  const controls = new BriskStreamControls()
  expect(controls.feed(Uint8Array.of(0x38, 2, 4, 3, 2, 0x83))).toEqual([
    { kind: 'market-time', timeUs: 35_987_881_732 },
  ])
})

test('recognises a session conflict in a split control record', () => {
  const controls = new BriskStreamControls()
  expect(controls.feed(Uint8Array.of(0x04, 6, 0, 0, 0))).toEqual([])
  expect(controls.feed(Uint8Array.of(0x83))).toEqual([{ kind: 'session-conflict' }])
})

test('echoes a complete connection control record', () => {
  const record = new Uint8Array(128)
  record[0] = 0x10
  record[127] = 0x5a
  const controls = new BriskStreamControls()
  expect(controls.feed(record.subarray(0, 64))).toEqual([])
  expect(controls.feed(record.subarray(64))).toEqual([{ kind: 'reply', bytes: record }])
})

test('decodes a master record split across stream chunks', () => {
  const record = new Uint8Array(180).fill(32)
  const view = new DataView(record.buffer)
  view.setUint32(0, (1 << 25) | 0x18, true)
  view.setUint32(4, 24000, true)
  view.setUint32(8, 25000, true)
  view.setUint32(12, 23000, true)
  const encoder = new TextEncoder()
  record.set(encoder.encode('1'), 40)
  record.set(encoder.encode('130A'), 50)
  record.set(encoder.encode('Example'), 74)
  record.set(encoder.encode('100'), 124)
  const controls = new BriskStreamControls()
  expect(controls.feed(record.subarray(0, 77))).toEqual([])
  expect(controls.feed(record.subarray(77))).toEqual([
    {
      kind: 'master',
      issue: {
        issueId: 0,
        code: '130A',
        tickType: 1,
        basePrice10: 24000,
        limitUp10: 25000,
        limitDown10: 23000,
        issueType: 1,
        name: 'Example',
        lotSize: 100,
      },
    },
  ])
})
