import { readStreamUpdateHeader, streamRecordLength } from './stream-records'
import { snapshotPrices10 } from './tick-prices'

const MAX_U64 = (1n << 64n) - 1n
const MAX_U32 = (1n << 32n) - 1n

function readInteger(data: DataView, offset: number, end: number, limit: bigint, signed = false) {
  let value = 0n
  let shift = 0n
  let negative = false
  while (offset < end && shift < 64n) {
    const byte = data.getUint8(offset++)
    const hasSign = signed && shift === 0n
    if (hasSign) negative = (byte & 0x40) !== 0
    value |= BigInt(byte & (hasSign ? 0x3f : 0x7f)) << shift
    if (value > limit) throw new Error('BRiSK snapshot integer exceeds its field size')
    if (!(byte & 0x80)) return { value: negative ? -value : value, offset }
    shift += hasSign ? 6n : 7n
  }
  throw new Error('unterminated BRiSK snapshot integer')
}

export function* snapshotRecords(data: Uint8Array, maxRecordLength: number) {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength)
  let issueId = 0
  for (let offset = 0; offset < view.byteLength; issueId += 1) {
    if (view.byteLength - offset < 20) {
      throw new Error(`truncated BRiSK snapshot header for issue ${issueId}`)
    }

    const length = view.getUint32(offset, true)
    if (length < 20 || length > maxRecordLength || length > view.byteLength - offset) {
      throw new Error(`invalid BRiSK snapshot record length ${length} for issue ${issueId}`)
    }

    const flags = view.getUint32(offset + 8, true)
    const historyLimit = view.getUint32(offset + 12, true)
    const end = offset + length
    const state = flags & 1 ? readStockState(view, offset + 20, end, flags) : undefined
    yield { issueId, offset, length, flags, historyLimit, state }
    offset += length
  }
}

function readStockState(view: DataView, offset: number, end: number, flags: number) {
  const time = readInteger(view, offset, end, MAX_U64)
  const frame = readInteger(view, time.offset, end, MAX_U32)
  const priceTicks: number[] = []
  offset = frame.offset
  for (let i = 0; i < 4; i += 1) {
    const tick = readInteger(view, offset, end, MAX_U32, true)
    priceTicks.push(Number(tick.value))
    offset = tick.offset
  }
  const status = readInteger(view, offset, end, MAX_U32)
  const volume = readInteger(view, status.offset, end, MAX_U64)
  const turnover = readInteger(view, volume.offset, end, MAX_U64)
  const quoteTick = readInteger(view, turnover.offset, end, MAX_U32, true)
  const quoteFlag = readInteger(view, quoteTick.offset, end, MAX_U32)
  const quoteSide = readInteger(view, quoteFlag.offset, end, MAX_U32)
  const issueStatus = readInteger(view, quoteSide.offset, end, MAX_U32)
  offset = issueStatus.offset
  const reference = flags & 0x1000 ? readInteger(view, offset, end, MAX_U32) : undefined
  if (reference) offset = reference.offset
  const indicativeTick = readInteger(view, offset, end, MAX_U32, true)
  const indicativeVolume = readInteger(view, indicativeTick.offset, end, MAX_U64)
  const indicativeSide = readInteger(view, indicativeVolume.offset, end, MAX_U32)
  return {
    sourceTimeUs: time.value,
    frame: Number(frame.value),
    priceTicks,
    status: Number(status.value),
    volumeLots: volume.value,
    turnover10PerLot: turnover.value,
    boardTick: Number(quoteTick.value),
    quoteFlag: Number(quoteFlag.value),
    quoteSide: Number(quoteSide.value),
    issueStatus: Number(issueStatus.value),
    referenceTick: reference ? Number(reference.value) : 0,
    indicativeTick: Number(indicativeTick.value),
    indicativeVolumeLots: indicativeVolume.value,
    indicativeImbalanceSide: Number(indicativeSide.value & 0xffn),
    nextOffset: indicativeSide.offset,
  }
}

export function readSnapshotQuote(
  state: ReturnType<typeof readStockState>,
  master: { tickType: number; basePrice10: number; lotSize: number },
) {
  const [lastPrice10, openPrice10, bidPrice10, askPrice10, indicativePrice10] = snapshotPrices10(
    master.tickType,
    master.basePrice10,
    [...state.priceTicks, state.indicativeTick],
  )
  if (
    lastPrice10 === undefined ||
    openPrice10 === undefined ||
    bidPrice10 === undefined ||
    askPrice10 === undefined ||
    indicativePrice10 === undefined
  ) {
    throw new Error('missing BRiSK snapshot price')
  }
  return {
    frame: state.frame,
    sourceTimeUs: Number(state.sourceTimeUs),
    lastPrice10,
    openPrice10,
    bidPrice10,
    askPrice10,
    volume: Number(state.volumeLots * BigInt(master.lotSize)),
    turnover10: Number(state.turnover10PerLot * BigInt(master.lotSize)),
    quoteFlag: state.quoteFlag,
    quoteSide: state.quoteSide,
    issueStatus: state.issueStatus,
    indicativePrice10,
    indicativeVolume: Number(state.indicativeVolumeLots * BigInt(master.lotSize)),
    indicativeImbalanceSide: state.indicativeImbalanceSide,
  }
}

export function readSnapshotBoard(data: Uint8Array, offset: number, end: number) {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength)
  const startOffset = offset
  const start = readInteger(view, offset, end, MAX_U32, true)
  const span = readInteger(view, start.offset, end, MAX_U32)
  offset = span.offset

  const readRow = () => {
    const row: bigint[] = []
    for (let field = 0; field < 15; field += 1) {
      const result = readInteger(view, offset, end, MAX_U64)
      row.push(result.value)
      offset = result.offset
    }
    return row
  }

  const market = readRow()
  const levels = []
  const firstTick = Number(start.value)
  let tick = firstTick - 1
  while (offset < end) {
    const delta = readInteger(view, offset, end, MAX_U32)
    offset = delta.offset
    if (delta.value === 0n) break
    tick += Number(delta.value)
    if (tick - firstTick >= Number(span.value)) {
      throw new Error(`BRiSK snapshot board level ${tick} exceeds its price span`)
    }
    levels.push({ tick, fields: readRow() })
  }

  return { startOffset, firstTick, span: Number(span.value), market, levels, nextOffset: offset }
}

export function readSnapshotSession(
  data: Uint8Array,
  record: { offset: number; length: number; flags: number; state?: { nextOffset: number } },
  ohlcCount: number,
) {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength)
  const end = record.offset + record.length
  let offset = record.offset + 20
  if (record.flags & 1) {
    if (!record.state) throw new Error('missing BRiSK snapshot stock state')
    offset = record.state.nextOffset

    const skipIntegers = (count: number) => {
      if (!Number.isSafeInteger(count) || count < 0 || count > end - offset) {
        throw new Error('invalid BRiSK snapshot section length')
      }
      for (let i = 0; i < count; i += 1) {
        do {
          if (offset >= end) throw new Error('unterminated BRiSK snapshot section')
        } while (view.getUint8(offset++) & 0x80)
      }
    }

    skipIntegers(4)
    skipIntegers(ohlcCount * (record.flags & 4 ? 1 : 6))
    const specialQuotePrice = readInteger(view, offset, end, MAX_U32)
    const specialQuoteActive = readInteger(view, specialQuotePrice.offset, end, MAX_U32)
    offset = specialQuoteActive.offset
    skipIntegers(1)
    const specialQuoteKind = readInteger(view, offset, end, MAX_U32)
    const specialQuoteTime = readInteger(view, specialQuoteKind.offset, end, MAX_U64)
    offset = specialQuoteTime.offset
    skipIntegers(1)
    const seriesCount = readInteger(view, offset, end, MAX_U32)
    offset = seriesCount.offset
    const count = Number(seriesCount.value)
    if (count > end - offset) throw new Error('invalid BRiSK special quote history length')
    const specialQuoteHistory: bigint[] = []
    for (let i = 0; i < count; i += 1) {
      const time = readInteger(view, offset, end, MAX_U64)
      specialQuoteHistory.push(time.value)
      offset = time.offset
    }
    const morningClosingTick = readInteger(view, offset, end, MAX_U32, true)
    const morningOpeningFrame = readInteger(view, morningClosingTick.offset, end, MAX_U32)
    const morningClosingFrame = readInteger(view, morningOpeningFrame.offset, end, MAX_U32)
    const cutoff = readInteger(view, morningClosingFrame.offset, end, MAX_U32)
    const tick = readInteger(view, cutoff.offset, end, MAX_U32, true)
    return {
      payloadOffset: tick.offset,
      specialQuote: {
        price10: Number(specialQuotePrice.value),
        active: Number(specialQuoteActive.value & 0xffn),
        kind: Number(specialQuoteKind.value & 0xffn),
        timeUs: specialQuoteTime.value,
        history: specialQuoteHistory,
      },
      morningSession: {
        closingTickDelta: Number(morningClosingTick.value),
        openingFrame: Number(BigInt.asIntN(32, morningOpeningFrame.value)),
        closingFrame: Number(BigInt.asIntN(32, morningClosingFrame.value)),
      },
      referenceAfterMorningClose: {
        untilFrame: Number(BigInt.asIntN(32, cutoff.value)),
        tickDelta: Number(tick.value),
      },
    }
  }

  return {
    payloadOffset: offset,
    morningSession: undefined,
    referenceAfterMorningClose: undefined,
    specialQuote: undefined,
  }
}

type SnapshotRecord =
  ReturnType<typeof snapshotRecords> extends Generator<infer Record> ? Record : never

export function readSnapshotOhlc(
  data: Uint8Array,
  record: SnapshotRecord,
  count: number,
  master: { tickType: number; basePrice10: number; lotSize: number },
) {
  if (!record.state) throw new Error('missing BRiSK snapshot stock state')
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength)
  const end = record.offset + record.length
  let offset = record.state.nextOffset
  for (let i = 0; i < 4; i += 1) offset = readInteger(view, offset, end, MAX_U64).offset
  const closeOnly = Boolean(record.flags & 4)
  if (!Number.isSafeInteger(count) || count < 0 || count * (closeOnly ? 1 : 6) > end - offset) {
    throw new Error('invalid BRiSK snapshot OHLC count')
  }

  return Array.from({ length: count }, () => {
    const ticks = []
    for (let i = 0; i < (closeOnly ? 1 : 4); i += 1) {
      const tick = readInteger(view, offset, end, MAX_U32, true)
      offset = tick.offset
      ticks.push(Number(tick.value))
    }
    const prices = snapshotPrices10(master.tickType, master.basePrice10, ticks)
    if (closeOnly) {
      return {
        openPrice10: 0,
        highPrice10: 0,
        lowPrice10: 0,
        closePrice10: prices[0] ?? 0,
        turnover10: 0,
      }
    }
    const volume = readInteger(view, offset, end, MAX_U64)
    const turnover = readInteger(view, volume.offset, end, MAX_U64)
    offset = turnover.offset
    const [openPrice10 = 0, highPrice10 = 0, lowPrice10 = 0, closePrice10 = 0] = prices
    return {
      openPrice10,
      highPrice10,
      lowPrice10,
      closePrice10,
      turnover10: Number(turnover.value * BigInt(master.lotSize)),
    }
  })
}

export function readSnapshotBook(data: Uint8Array, record: SnapshotRecord, ohlcCount: number) {
  if (!(record.flags & 2)) return undefined
  const offset = readSnapshotSession(data, record, ohlcCount).payloadOffset
  return readSnapshotBoard(data, offset, record.offset + record.length)
}

export function snapshotUpdates(
  data: Uint8Array,
  record: Pick<SnapshotRecord, 'issueId' | 'offset' | 'length' | 'historyLimit'> & {
    state?: { frame: number }
  },
  boardEnd: number,
) {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength)
  const end = record.offset + record.length
  if (!view.getUint32(record.offset + 16, true)) return []
  let offset = boardEnd
  if (record.historyLimit) {
    const total = readInteger(view, offset, end, MAX_U32)
    offset = total.offset
    const count = Math.min(Number(total.value), record.historyLimit)
    for (let i = 0; i < count; i += 1) {
      offset = readInteger(view, offset, end, MAX_U32).offset
      offset = readInteger(view, offset, end, MAX_U32, true).offset
      offset = readInteger(view, offset, end, MAX_U64).offset
      offset = readInteger(view, offset, end, MAX_U64).offset
      offset = readInteger(view, offset, end, MAX_U32).offset
    }
  }
  const count = readInteger(view, offset, end, MAX_U32)
  offset = count.offset
  const firstFrame = (record.state?.frame ?? 0) - Number(count.value)
  if (firstFrame < 0) throw new Error('invalid BRiSK snapshot update count')

  const updates: { frame: number; bytes: Uint8Array }[] = []
  for (let i = 0; i < Number(count.value); i += 1) {
    const size = readInteger(view, offset, end, MAX_U32)
    offset = size.offset + Number(size.value)
    if (offset > end) throw new Error('truncated BRiSK snapshot update')
    const bytes = data.subarray(size.offset, offset)
    if (
      streamRecordLength(bytes, 0) !== bytes.length ||
      readStreamUpdateHeader(bytes).issueId !== record.issueId
    ) {
      throw new Error('invalid BRiSK snapshot update')
    }
    updates.push({ frame: firstFrame + i, bytes })
  }
  if (offset !== end) throw new Error('unexpected trailing BRiSK snapshot update data')
  return updates
}

export function* snapshotTrades(
  data: Uint8Array,
  record: SnapshotRecord,
  ohlcCount: number,
  master: { issueId: number; code: string; tickType: number; lotSize: number },
) {
  if (!record.historyLimit) return
  const end = record.offset + record.length
  let offset = readSnapshotSession(data, record, ohlcCount).payloadOffset
  if (record.flags & 2) offset = readSnapshotBoard(data, offset, end).nextOffset
  yield* readSnapshotHistory(data, offset, end, record.historyLimit, master)
}

export function* readSnapshotHistory(
  data: Uint8Array,
  offset: number,
  end: number,
  historyLimit: number,
  master: { issueId: number; code: string; tickType: number; lotSize: number },
) {
  if (!historyLimit) return
  if (!Number.isInteger(historyLimit) || historyLimit < 0) {
    throw new Error('invalid BRiSK snapshot history limit')
  }
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength)
  const total = readInteger(view, offset, end, MAX_U32)
  offset = total.offset
  const count = Math.min(Number(total.value), historyLimit)
  if (count > (end - offset) / 5) throw new Error('invalid BRiSK snapshot trade count')
  const padding = Number(total.value) - count
  const issue = { issueId: master.issueId, code: master.code }
  for (let i = 0; i < padding; i += 1) {
    yield { ...issue, frame: i, timeUs: 0, price10: 0, quantity: 0, side: 3 }
  }
  let frame = 0
  let timeUs = 0n
  let tick = 0
  for (let i = 0; i < count; i += 1) {
    const frameDelta = readInteger(view, offset, end, MAX_U32)
    const tickDelta = readInteger(view, frameDelta.offset, end, MAX_U32, true)
    const lots = readInteger(view, tickDelta.offset, end, MAX_U64)
    const timeDelta = readInteger(view, lots.offset, end, MAX_U64)
    const side = readInteger(view, timeDelta.offset, end, MAX_U32)
    offset = side.offset
    frame = (frame + Number(frameDelta.value)) >>> 0
    tick += Number(tickDelta.value)
    timeUs += timeDelta.value
    const [price10] = snapshotPrices10(master.tickType, 0, [tick])
    if (price10 === undefined) throw new Error('missing BRiSK snapshot trade price')
    yield {
      ...issue,
      frame,
      timeUs: Number(timeUs),
      price10,
      quantity: Number(lots.value * BigInt(master.lotSize)),
      side: Number(side.value & 0xffn),
    }
  }
}

export function readSnapshotReferencePrice(
  state: ReturnType<typeof readStockState>,
  master: { tickType: number; basePrice10: number; lotSize: number },
  afterMorningClose?: { closeTimeUs: number; untilFrame: number; tickDelta: number },
) {
  if (state.referenceTick) {
    const [price] = snapshotPrices10(master.tickType, 0, [state.referenceTick])
    if (price === undefined) throw new Error('missing BRiSK reference price')
    return price
  }
  if (
    afterMorningClose &&
    state.sourceTimeUs > BigInt(Math.trunc(afterMorningClose.closeTimeUs)) &&
    state.frame < afterMorningClose.untilFrame >>> 0
  ) {
    const [price] = snapshotPrices10(master.tickType, master.basePrice10, [
      afterMorningClose.tickDelta,
    ])
    if (price === undefined) throw new Error('missing BRiSK session reference price')
    return price
  }
  const quote = readSnapshotQuote(state, master)
  if ((quote.quoteFlag & ~1) === 2) {
    return quote.quoteSide === 1 ? quote.askPrice10 : quote.bidPrice10
  }
  return quote.lastPrice10 || master.basePrice10
}
