import { expect, test, vi } from 'vite-plus/test'
import { BriskNativeDecoder } from './native-decoder'
import { MASTER_RECORD_SIZE, type BriskDecoderCallbacks } from './protocol'

function createDecoder(callbacks: BriskDecoderCallbacks = {}) {
  const master = new Uint8Array(MASTER_RECORD_SIZE).fill(32)
  master.set(new TextEncoder().encode('100'), 124)
  const snapshot = new Uint8Array(70)
  const snapshotView = new DataView(snapshot.buffer)
  snapshotView.setUint32(0, snapshot.length, true)
  snapshotView.setUint32(8, 3, true)
  snapshot[53] = 1
  const decoder = new BriskNativeDecoder(
    master,
    snapshot,
    18000,
    {
      morning_session_pre_open_time: 0,
      morning_session_open_time: 0,
      morning_session_close_time: 0,
      afternoon_session_pre_open_time: 0,
      afternoon_session_open_time: 0,
      afternoon_session_pre_close_time: 0,
      afternoon_session_close_time: 30,
      sq_jump_interval: 180,
    },
    {},
    callbacks,
  )
  decoder.feed(Uint8Array.of(0x88, 1, 0, 0, 0, 0, 0))
  return decoder
}

test('applies market time and price limits from HTTP catch-up records', () => {
  const basePrice = vi.fn()
  const decoder = createDecoder({ basePrice })
  const records = new Uint8Array(23)
  records.set([0x38, 0, 1, 0, 0, 0, 0x28])
  const view = new DataView(records.buffer)
  view.setUint32(15, 25000, true)
  view.setUint32(19, 23000, true)
  decoder.catchUp(records)

  expect(decoder.time()).toBe(25_200_000_001)
  expect(decoder.master[0]).toMatchObject({ limitUp10: 25000, limitDown10: 23000 })
  expect(basePrice).toHaveBeenCalledExactlyOnceWith(0)
})

test('applies the first trade and board update in the same chunk as the new issue', () => {
  let frameAtNotification: number | undefined
  const issueAdded = vi.fn<NonNullable<BriskDecoderCallbacks['issueAdded']>>((issue) => {
    frameAtNotification = decoder.quote(issue.issueId).frame
  })
  const decoder = createDecoder({ issueAdded })
  decoder.begin()
  const addition = new Uint8Array(MASTER_RECORD_SIZE).fill(32)
  const view = new DataView(addition.buffer)
  view.setUint32(0, (1 << 25) | 0x18, true)
  view.setUint32(8, 200, true)
  view.setUint32(12, 0, true)
  const encode = new TextEncoder()
  addition.set(encode.encode('130A'), 50)
  addition.set(encode.encode('100'), 124)
  const update = Uint8Array.of(29, 0, 8, 0, 0, 9, 10, 2, 0x45, 10, 0, 12)
  const chunk = new Uint8Array(addition.length + update.length)
  chunk.set(addition)
  chunk.set(update, addition.length)
  decoder.feed(chunk)

  expect(decoder.master[1]).toMatchObject({ issueId: 1, code: '130A' })
  expect(issueAdded).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ issueId: 1, code: '130A' }),
  )
  expect(frameAtNotification).toBe(0)
  expect(decoder.changed()).toEqual([1])
  expect(decoder.quote(1)).toMatchObject({
    frame: 1,
    sourceTimeUs: 25_200_000_001,
    lastPrice10: 100,
  })
  expect(decoder.trades()).toMatchObject([{ issueId: 1, price10: 100, quantity: 200 }])
  expect(decoder.orderBook(1).levels).toMatchObject([
    { price10: 100, bid: { quantity: 100n, orderCount: 1n } },
  ])
})

test('rejects an update for a stock absent from the master', () => {
  const decoder = createDecoder()
  decoder.begin()
  expect(() => decoder.feed(Uint8Array.of(17, 0, 8, 0, 0))).toThrow('unknown issue 1')
})

test.each([false, true])(
  'rejects an update before its same-chunk master record (live: %s)',
  (live) => {
    const decoder = createDecoder()
    if (live) decoder.begin()
    const chunk = new Uint8Array(5 + MASTER_RECORD_SIZE)
    chunk.set([17, 0, 8, 0, 0, 0x18])
    expect(() => decoder.feed(chunk)).toThrow('unknown issue 1')
    expect(decoder.master).toHaveLength(1)
  },
)

test('reports an incomplete WebSocket record until the remaining bytes arrive', () => {
  const decoder = createDecoder()
  decoder.begin()
  decoder.feed(Uint8Array.of(1, 0))
  expect(decoder.hasIncompleteRecord).toBe(true)
  decoder.feed(Uint8Array.of(8, 0, 0))
  expect(decoder.hasIncompleteRecord).toBe(false)
  expect(decoder.quote(0).frame).toBe(1)
})

test('uses independent compression codebooks for HTTP catch-up and live updates', () => {
  const decoder = createDecoder()
  decoder.feed(Uint8Array.of(0x88, 1, 0, 1, 0, 0, 0))
  const socketBook = new Uint8Array(257).fill(8)
  socketBook[0] = 0x48
  decoder.feed(socketBook)

  const response = new Uint8Array(262).fill(8)
  response[0] = 0x48
  response[1] = 7
  response[255] = 9
  response[256] = 9
  response.set([129, 0, 144, 0, 0], 257)
  decoder.catchUp(response)
  decoder.begin()
  expect(decoder.quote(0)).toMatchObject({ frame: 1, sourceTimeUs: 1 })

  decoder.feed(Uint8Array.of(1, 0, 0x20, 0, 0, 0))
  expect(decoder.quote(0)).toMatchObject({ frame: 2, sourceTimeUs: 2 })
})

test('preserves the snapshot frames when catch-up delivers too many updates', () => {
  const decoder = createDecoder()
  decoder.feed(Uint8Array.of(0x88, 1, 0, 1, 0, 0, 0))
  const update = Uint8Array.of(1, 0, 8, 0, 0)
  expect(() => decoder.catchUp(Uint8Array.of(...update, ...update))).toThrow('unexpected frame')
  expect(decoder.quote(0).frame).toBe(0)
  decoder.catchUp(update)
  decoder.begin()
  expect(decoder.quote(0).frame).toBe(1)
})

test.each([
  { tail: [], error: 'unexpected frame' },
  { tail: [1, 0], error: 'incomplete BRiSK catch-up record' },
])('retries catch-up after a missing or partial last record ($error)', ({ tail, error }) => {
  const decoder = createDecoder()
  decoder.feed(Uint8Array.of(0x88, 1, 0, 2, 0, 0, 0))
  const update = Uint8Array.of(1, 0, 8, 0, 0)
  expect(() => decoder.catchUp(Uint8Array.of(...update, ...tail))).toThrow(error)
  expect(decoder.quote(0)).toMatchObject({ frame: 0, sourceTimeUs: 0 })
  decoder.catchUp(Uint8Array.of(...update, ...update))
  decoder.begin()
  expect(decoder.quote(0)).toMatchObject({ frame: 2, sourceTimeUs: 2 })
})

test('does not apply control records from catch-up with missing updates', () => {
  const decoder = createDecoder()
  decoder.feed(Uint8Array.of(0x88, 1, 0, 1, 0, 0, 0))
  expect(() => decoder.catchUp(Uint8Array.of(0x38, 0, 1, 0, 0, 0))).toThrow('unexpected frame')
  expect(decoder.time()).toBe(0)
  decoder.catchUp(Uint8Array.of(0x38, 0, 1, 0, 0, 0, 1, 0, 8, 0, 0))
  expect(decoder.time()).toBe(25_200_000_001)
})

test('applies HTTP price limits between the surrounding quote updates', () => {
  const basePrice = vi.fn((): number => decoder.quote(0).frame)
  const decoder = createDecoder({ basePrice })
  decoder.feed(Uint8Array.of(0x88, 1, 0, 2, 0, 0, 0))
  const update = Uint8Array.of(1, 0, 8, 0, 0)
  const limits = new Uint8Array(17)
  limits[0] = 0x28
  const view = new DataView(limits.buffer)
  view.setUint32(9, 25000, true)
  view.setUint32(13, 23000, true)
  decoder.catchUp(Uint8Array.of(...update, ...limits, ...update))
  expect(basePrice).toHaveReturnedWith(1)
  expect(decoder.quote(0).frame).toBe(2)
})

test('notifies market completion once when live updates reach the close', () => {
  const marketFinished = vi.fn()
  const decoder = createDecoder({ marketFinished })
  decoder.begin()
  const update = Uint8Array.of(1, 0, 8, 0, 0)
  for (let i = 0; i < 29; i += 1) decoder.feed(update)
  expect(marketFinished).not.toHaveBeenCalled()
  decoder.feed(update)
  expect(decoder.sessionDone).toBe(true)
  expect(marketFinished).toHaveBeenCalledTimes(1)
  decoder.feed(update)
  expect(marketFinished).toHaveBeenCalledTimes(1)
})
