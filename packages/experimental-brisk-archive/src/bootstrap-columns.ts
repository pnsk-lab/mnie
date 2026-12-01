import {
  MASTER_RECORD_SIZE,
  scheduleOhlcCount,
  type BriskScheduleInfo,
} from '@mnie/provider-sbi-sec/brisk'
import { maxArchiveBlockSize } from './archive-storage'

/** Transpose the fixed-width security master without interpreting text, padding, or flags. */
export function transposeMaster(input: Uint8Array, inverse: boolean) {
  if (input.length % MASTER_RECORD_SIZE !== 0) throw new Error('invalid BRiSK master column length')
  const out = Buffer.allocUnsafe(input.length)
  let columnOffset = 0
  for (let field = 0; field < MASTER_RECORD_SIZE; field++) {
    for (let rowOffset = field; rowOffset < input.length; rowOffset += MASTER_RECORD_SIZE) {
      if (inverse) out[rowOffset] = input[columnOffset++]!
      else out[columnOffset++] = input[rowOffset]!
    }
  }
  return out
}

// The first 20 fields are the bytes of the per-issue header. Each subsequent field
// has ten lanes for successive wire bytes of a varint. Keeping the continuation
// bits preserves noncanonical encodings too. Uninterpreted record tails occupy one lane.
const field = {
  header: 0,
  state: 20, // 13 stock fields, 3 indicative fields and optional reference tick
  session: 37, // 4 session counters
  ohlc: 41, // open, high, low, close, volume, turnover
  specialQuote: 47, // 6 scalars, series count, 5 morning-session fields
  specialQuoteHistory: 59,
  board: 60, // start tick, span, tick delta, 15 row fields
  trade: 78, // count, frame delta, tick delta, lots, time delta, side
  tail: 84,
} as const
const varintWidth = 10
const legacyFields = field.tail + 1
const timeByFrame = legacyFields
const sideByPrice = timeByFrame + 16
const groupedLanes = (sideByPrice + 16) * varintWidth
const groupedMagic = 0x32435342 // BSC2, greater than any valid legacy lane length.

class InvalidSnapshot extends Error {
  constructor() {
    super('invalid BRiSK snapshot column layout')
  }
}

type TransferByte = (lane: number, position: number) => number

// Walk the same wire grammar in both directions. Every visit moves exactly one
// original byte, including bytes skipped by the SDK's high-level market decoder.
function walkSnapshot(size: number, ohlcCount: number, grouped: boolean, transfer: TransferByte) {
  let cursor = 0
  let end = size
  function byte(lane: number) {
    if (cursor >= end) throw new InvalidSnapshot()
    return transfer(lane, cursor++)
  }
  function fixed32(id: number) {
    return (
      byte(id * varintWidth) +
      byte((id + 1) * varintWidth) * 256 +
      byte((id + 2) * varintWidth) * 65536 +
      byte((id + 3) * varintWidth) * 16777216
    )
  }
  function integer(id: number) {
    let value = 0
    let place = 1
    for (let j = 0; j < varintWidth; j++) {
      const octet = byte(id * varintWidth + j)
      value += (octet & 127) * place
      if (!(octet & 128)) return value
      place *= 128
    }
    throw new InvalidSnapshot()
  }
  function fields(first: number, count: number) {
    for (let j = 0; j < count; j++) integer(first + j)
  }

  while (cursor < size) {
    const start = cursor
    end = size
    const length = fixed32(field.header)
    if (length < 20 || length > size - start) throw new InvalidSnapshot()
    end = start + length
    fixed32(4)
    const flags = fixed32(8)
    const historyLimit = fixed32(12)
    fixed32(16)

    if (flags & 1) {
      fields(field.state, 13)
      if (flags & 0x1000) integer(field.state + 16)
      fields(field.state + 13, 3)
      fields(field.session, 4)
      for (let i = 0; i < ohlcCount; i++) fields(field.ohlc, flags & 4 ? 1 : 6)
      fields(field.specialQuote, 6)
      const series = integer(field.specialQuote + 6)
      for (let i = 0; i < series; i++) integer(field.specialQuoteHistory)
      fields(field.specialQuote + 7, 5)
    }
    if (flags & 2) {
      fields(field.board, 2)
      do {
        fields(field.board + 3, 15)
      } while (cursor < end && integer(field.board + 2) !== 0)
    }
    if (historyLimit) {
      const trades = Math.min(integer(field.trade), historyLimit)
      for (let i = 0; i < trades; i++) {
        const frame = integer(field.trade + 1)
        const price = integer(field.trade + 2)
        integer(field.trade + 3)
        integer(grouped ? timeByFrame + 32 - Math.clz32(Math.min(frame, 32767)) : field.trade + 4)
        integer(grouped ? sideByPrice + Math.min(price, 15) : field.trade + 5)
      }
    }
    while (cursor < end) byte(field.tail * varintWidth)
  }
}

/** A raw snapshot block remains available for short, opaque or future-format data. */
export function encodeSnapshotColumns(input: Uint8Array, schedule: BriskScheduleInfo) {
  const grouped = input.length >= 1024 * 1024
  const prefix = grouped ? 4 : 0
  const laneCount = grouped ? groupedLanes : legacyFields * varintWidth
  const headerSize = prefix + 4 * laneCount
  if (input.length <= headerSize || input.length > maxArchiveBlockSize - headerSize) return
  const count = scheduleOhlcCount(schedule)
  const sizes = new Uint32Array(laneCount)
  try {
    walkSnapshot(input.length, count, grouped, (lane, position) => {
      sizes[lane]!++
      return input[position]!
    })
  } catch (error) {
    if (error instanceof InvalidSnapshot) return
    throw error
  }
  const out = Buffer.allocUnsafe(input.length + headerSize)
  const next = new Uint32Array(laneCount)
  let start = headerSize
  if (grouped) out.writeUInt32LE(groupedMagic)
  for (const [lane, size] of sizes.entries()) {
    out.writeUInt32LE(size, prefix + lane * 4)
    next[lane] = start
    start += size
  }
  walkSnapshot(input.length, count, grouped, (lane, position) => {
    const value = input[position]!
    out[next[lane]!++] = value
    return value
  })
  return out
}

export function decodeSnapshotColumns(input: Uint8Array, schedule: BriskScheduleInfo) {
  if (input.length < 4 || input.length > maxArchiveBlockSize) throw new InvalidSnapshot()
  const header = new DataView(input.buffer, input.byteOffset, input.byteLength)
  const grouped = header.getUint32(0, true) === groupedMagic
  const prefix = grouped ? 4 : 0
  const laneCount = grouped ? groupedLanes : legacyFields * varintWidth
  const headerSize = prefix + 4 * laneCount
  if (input.length < headerSize) throw new InvalidSnapshot()
  const next = new Uint32Array(laneCount)
  const ends = new Uint32Array(laneCount)
  let start = headerSize
  for (let lane = 0; lane < laneCount; lane++) {
    next[lane] = start
    const size = header.getUint32(prefix + lane * 4, true)
    if (size > input.length - start) throw new InvalidSnapshot()
    start += size
    ends[lane] = start
  }
  if (start !== input.length) throw new InvalidSnapshot()
  const out = Buffer.allocUnsafe(input.length - headerSize)
  walkSnapshot(out.length, scheduleOhlcCount(schedule), grouped, (lane, position) => {
    const offset = next[lane]!
    if (offset >= ends[lane]!) throw new InvalidSnapshot()
    next[lane] = offset + 1
    const value = input[offset]!
    out[position] = value
    return value
  })
  return out
}
