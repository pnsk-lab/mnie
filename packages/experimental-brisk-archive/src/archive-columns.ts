import { streamRecordLength, type BriskFeedEvent } from '@mnie/provider-sbi-sec/brisk'

import { transformPriceColumns } from './archive-prices'
import { transformTimeColumns } from './archive-time'

export type BriskArchiveEvent = BriskFeedEvent

export const maxArchiveEventSize = 64 * 1024 * 1024

const tags = { feed: 1, catchUp: 2, begin: 3, snapshot: 4 } as const
const columnar = 0x80
// Version 1 block layout: uint32 LE length for each column, then each column's bytes in order.
const lane = {
  eventKind: 0,
  eventSize: 1,
  opaquePacket: 2,
  updateShape: 3,
  controlSize: 4,
  control: 5,
  issueLow: 6,
  issueHigh: 7,
  timeLow: 8,
  timeHigh: 9, // 5 columns
  status: 14, // 2 columns
  statusValue: 16, // 4 columns
  tradeSize: 20,
  tradePrice: 21, // 7 columns
  tradeQuantity: 28, // 7 columns
  boardShape: 35,
  boardTick: 36, // 6 columns
  boardOrder: 42, // 16 columns per field
} as const
const boardFieldCount = 4
const columnCount = lane.boardOrder + 16 * boardFieldCount
const tableSize = 4 * columnCount
// 'BRC2' as a little-endian uint32. A V1 event-count column cannot reach this length.
const rankedColumnsMagic = 0x32435242
const predictiveColumnsMagic = 0x33435242 // BRC3
const issueLimit = 1 << 13
const singleByteRanks = 224

class OutputColumn {
  private bytes = Buffer.alloc(0)
  length = 0

  private reserve(needed: number) {
    if (needed <= this.bytes.length) return
    const next = Buffer.allocUnsafe(Math.max(needed, 256, this.bytes.length * 2))
    this.bytes.copy(next, 0, 0, this.length)
    this.bytes = next
  }

  push(byte: number) {
    this.reserve(this.length + 1)
    this.bytes[this.length++] = byte
  }

  write(bytes: Uint8Array) {
    this.reserve(this.length + bytes.length)
    this.bytes.set(bytes, this.length)
    this.length += bytes.length
  }

  writeSize(size: number) {
    while (size >= 128) {
      this.push((size & 127) | 128)
      size >>>= 7
    }
    this.push(size)
  }

  contents() {
    return this.bytes.subarray(0, this.length)
  }
}

class InputColumn {
  private offset = 0

  constructor(private readonly bytes: Uint8Array) {}

  get remaining() {
    return this.bytes.length - this.offset
  }

  readByte() {
    const byte = this.bytes[this.offset]
    if (byte === undefined) throw new Error('truncated BRiSK archive column')
    this.offset++
    return byte
  }

  read(size: number) {
    if (size > this.remaining) throw new Error('truncated BRiSK archive column')
    const start = this.offset
    this.offset += size
    return this.bytes.subarray(start, this.offset)
  }

  readSize() {
    let size = 0
    for (let shift = 0; shift < 28; shift += 7) {
      const byte = this.readByte()
      size += (byte & 127) << shift
      if (!(byte & 128)) {
        if (size <= maxArchiveEventSize) return size
        break
      }
    }
    throw new Error('invalid BRiSK archive size')
  }
}

// Both directions consume the same layout. Each shape byte determines the remaining field widths.
function transposeUpdateTail(flags: number, timeWidth: number, byte: (column: number) => number) {
  for (let i = 0; i < 2 + timeWidth; i++) byte(lane.timeHigh + i)
  if (flags & 2) {
    byte(lane.status)
    if (byte(lane.status + 1) & 2) {
      for (let i = 0; i < 4; i++) byte(lane.statusValue + i)
    }
  }
  if (flags & 4) {
    const size = byte(lane.tradeSize)
    for (let i = 0; i < (size & 7); i++) byte(lane.tradePrice + i)
    for (let i = 0; i < ((size >>> 3) & 7); i++) byte(lane.tradeQuantity + i)
  }
  if (!(flags & 8)) return
  for (;;) {
    const shape = byte(lane.boardShape)
    const prefix = shape >>> 5
    if (prefix === 0) throw new Error('invalid BRiSK archive board prefix')
    for (let i = 1; i < prefix; i++) byte(lane.boardTick + i - 1)
    for (let i = 0; i < boardFieldCount; i++) {
      if (!(shape & (2 << i))) continue
      const column = lane.boardOrder + 16 * i
      const size = byte(column)
      if (i < 2) byte(column + 1)
      for (let j = 0; j < (size & 7); j++) byte(column + 2 + j)
      for (let j = 0; j < ((size >>> 3) & 7); j++) byte(column + 9 + j)
    }
    if (shape & 1) return
  }
}

function transposePacket(packet: Uint8Array, columns?: OutputColumn[]) {
  let offset = 0
  const readByte = () => {
    const value = packet[offset++]
    if (value === undefined) throw new Error('truncated BRiSK archive update')
    return value
  }
  const byte = columns
    ? (column: number) => {
        const value = readByte()
        columns[column]!.push(value)
        return value
      }
    : readByte
  while (offset < packet.length) {
    const start = offset
    const first = readByte()
    if (!(first & 1)) {
      const size = first === 0x48 ? undefined : streamRecordLength(packet, start)
      if (size === undefined) throw new Error('opaque BRiSK archive packet')
      offset = start + size
      if (columns) {
        columns[lane.updateShape]!.push(0)
        columns[lane.controlSize]!.writeSize(size)
        columns[lane.control]!.write(packet.subarray(start, offset))
      }
      continue
    }

    const second = readByte()
    const third = readByte()
    const flags = first & 15
    const timeWidth = (third >>> 1) & 3
    if (columns) {
      columns[lane.updateShape]!.push(flags | (timeWidth << 4))
      columns[lane.issueLow]!.push((first >>> 4) | ((second & 15) << 4))
      columns[lane.issueHigh]!.push((second >>> 4) | ((third & 1) << 4))
      columns[lane.timeLow]!.push(third >>> 3)
    }
    transposeUpdateTail(flags, timeWidth, byte)
  }
}

function packetHasColumns(packet: Uint8Array) {
  // Packets containing partial records or wire codebooks have their own verbatim representation.
  // An archive always preserves the packet, even if it is not a complete decoded update.
  try {
    transposePacket(packet)
    return packet.length > 0
  } catch {
    return false
  }
}

// Rank frequent instruments first. Ranks below 224 take one byte. Larger ranks split
// into a 5-bit prefix and an 8-bit suffix in a separate column.
function rankIssueColumns(columns: OutputColumn[]) {
  const low = columns[lane.issueLow]!.contents()
  const high = columns[lane.issueHigh]!.contents()
  if (!low.length) return false
  const counts = new Uint32Array(issueLimit)
  for (let i = 0; i < low.length; i++) {
    const id = low[i]! | (high[i]! << 8)
    counts[id] = counts[id]! + 1
  }
  const ids = Array.from(counts.keys()).filter((id) => counts[id])
  ids.sort((a, b) => counts[b]! - counts[a]! || a - b)
  const commonCount = ids.slice(0, singleByteRanks).reduce((sum, id) => sum + counts[id]!, 0)
  if (2 + 2 * ids.length + 4 >= commonCount) return false

  const ranks = new Uint16Array(issueLimit)
  const symbols = new OutputColumn()
  const suffixes = new OutputColumn()
  suffixes.push(ids.length & 255)
  suffixes.push(ids.length >>> 8)
  for (const [rank, id] of ids.entries()) {
    ranks[id] = rank
    suffixes.push(id & 255)
    suffixes.push(id >>> 8)
  }
  for (let i = 0; i < low.length; i++) {
    const id = low[i]! | (high[i]! << 8)
    const rank = ranks[id]!
    if (rank < singleByteRanks) {
      symbols.push(rank)
    } else {
      const rest = rank - singleByteRanks
      symbols.push(singleByteRanks + (rest >>> 8))
      suffixes.push(rest & 255)
    }
  }
  columns[lane.issueLow] = symbols
  columns[lane.issueHigh] = suffixes
  return true
}

export function encodeArchiveEvents(events: readonly BriskArchiveEvent[]) {
  const columns = Array.from({ length: columnCount }, () => new OutputColumn())
  for (const event of events) {
    const tag = tags[event.kind]
    if (!('data' in event)) {
      columns[lane.eventKind]!.push(tag)
      continue
    }
    if (event.data.length > maxArchiveEventSize) throw new Error('BRiSK archive event is too large')
    columns[lane.eventSize]!.writeSize(event.data.length)
    if (packetHasColumns(event.data)) {
      columns[lane.eventKind]!.push(tag | columnar)
      transposePacket(event.data, columns)
    } else {
      columns[lane.eventKind]!.push(tag)
      columns[lane.opaquePacket]!.write(event.data)
    }
  }
  const ranked = rankIssueColumns(columns)
  const data: Uint8Array[] = columns.map((column) => column.contents())
  if (ranked) {
    const issues = readRankedIssues(
      new InputColumn(data[lane.issueLow]!),
      new InputColumn(data[lane.issueHigh]!),
    )
    transformMarketColumns(data, issues, false)
  }
  const prefix = ranked ? 4 : 0
  const packed = Buffer.allocUnsafe(data.reduce((sum, col) => sum + col.length, prefix + tableSize))
  if (ranked) packed.writeUInt32LE(predictiveColumnsMagic)
  let offset = prefix + tableSize
  for (const [i, column] of data.entries()) {
    packed.writeUInt32LE(column.length, prefix + 4 * i)
    packed.set(column, offset)
    offset += column.length
  }
  return packed
}

function transformMarketColumns(data: Uint8Array[], issues: Uint16Array, restore: boolean) {
  const shapes = data[lane.updateShape]!
  const times = transformTimeColumns(shapes, issues, data.slice(lane.timeLow, lane.status), restore)
  for (const [i, time] of times.entries()) data[lane.timeLow + i] = time
  if (restore) {
    // Decoding can be repeated on the same input; copy just the lanes changed in place.
    for (let i = lane.tradePrice; i < lane.tradeQuantity; i++) data[i] = Uint8Array.from(data[i]!)
    data[lane.boardTick] = Uint8Array.from(data[lane.boardTick]!)
  }
  transformPriceColumns(
    shapes,
    issues,
    data[lane.tradeSize]!,
    data.slice(lane.tradePrice, lane.tradeQuantity),
    data[lane.boardShape]!,
    data[lane.boardTick]!,
    restore,
  )
}

function readRankedIssues(symbols: InputColumn, suffixes: InputColumn) {
  const count = suffixes.readByte() | (suffixes.readByte() << 8)
  if (count === 0 || count > issueLimit) throw new Error('invalid BRiSK archive issue dictionary')
  const ids = new Uint16Array(count)
  const seen = new Uint8Array(issueLimit)
  for (let i = 0; i < count; i++) {
    const id = suffixes.readByte() | (suffixes.readByte() << 8)
    if (id >= issueLimit || seen[id]) throw new Error('invalid BRiSK archive issue dictionary')
    ids[i] = id
    seen[id] = 1
  }
  const issues = new Uint16Array(symbols.remaining)
  for (let i = 0; i < issues.length; i++) {
    const symbol = symbols.readByte()
    const rank =
      symbol < singleByteRanks
        ? symbol
        : singleByteRanks + (symbol - singleByteRanks) * 256 + suffixes.readByte()
    const id = ids[rank]
    if (id === undefined) throw new Error('invalid BRiSK archive issue rank')
    issues[i] = id
  }
  if (suffixes.remaining) throw new Error('unused BRiSK instrument suffixes')
  return issues
}

function restorePacket(columns: InputColumn[], size: number, readIssue: () => number) {
  const packet = new Uint8Array(size)
  let offset = 0
  const write = (value: number) => {
    if (offset >= size) throw new Error('invalid BRiSK archive packet length')
    packet[offset++] = value
    return value
  }
  const byte = (column: number) => write(columns[column]!.readByte())
  while (offset < size) {
    const shape = columns[lane.updateShape]!.readByte()
    if (shape === 0) {
      const length = columns[lane.controlSize]!.readSize()
      if (length < 1 || offset + length > size) throw new Error('invalid BRiSK archive control')
      packet.set(columns[lane.control]!.read(length), offset)
      offset += length
      continue
    }
    if (!(shape & 1) || shape >= 64) throw new Error('invalid BRiSK archive update shape')
    const issue = readIssue()
    const time = columns[lane.timeLow]!.readByte()
    if (issue >= issueLimit || time > 31) throw new Error('invalid BRiSK archive update header')
    const flags = shape & 15
    const width = shape >>> 4
    write(((issue & 15) << 4) | flags)
    write((issue >>> 4) & 255)
    write((time << 3) | (width << 1) | (issue >>> 12))
    transposeUpdateTail(flags, width, byte)
  }
  return packet
}

export function* decodeArchiveEvents(packed: Uint8Array): Generator<BriskArchiveEvent> {
  if (packed.length < tableSize) throw new Error('truncated BRiSK archive column table')
  const view = new DataView(packed.buffer, packed.byteOffset, packed.byteLength)
  const format = view.getUint32(0, true)
  const prefix = format === rankedColumnsMagic || format === predictiveColumnsMagic ? 4 : 0
  if (packed.length < prefix + tableSize) throw new Error('truncated BRiSK archive column table')
  let offset = prefix + tableSize
  const data = Array.from({ length: columnCount }, (_, index) => {
    const start = offset
    offset += view.getUint32(prefix + 4 * index, true)
    if (offset > packed.length) throw new Error('invalid BRiSK archive column size')
    return packed.subarray(start, offset)
  })
  if (offset !== packed.length) throw new Error('unexpected bytes after BRiSK archive columns')
  const issues = prefix
    ? readRankedIssues(
        new InputColumn(data[lane.issueLow]!),
        new InputColumn(data[lane.issueHigh]!),
      )
    : undefined
  if (format === predictiveColumnsMagic && issues) transformMarketColumns(data, issues, true)
  if (issues) {
    data[lane.issueLow] = new Uint8Array(0)
    data[lane.issueHigh] = new Uint8Array(0)
  }
  const columns = data.map((col) => new InputColumn(col))
  let row = 0
  const readIssue = issues
    ? () => {
        const id = issues[row++]
        if (id === undefined) throw new Error('truncated BRiSK issue column')
        return id
      }
    : () => columns[lane.issueLow]!.readByte() | (columns[lane.issueHigh]!.readByte() << 8)
  const eventKinds = columns[lane.eventKind]!
  while (eventKinds.remaining) {
    const tag = eventKinds.readByte()
    if (tag === tags.begin || tag === tags.snapshot) {
      yield { kind: tag === tags.begin ? 'begin' : 'snapshot' }
      continue
    }
    const kind = tag & ~columnar
    if (kind !== tags.feed && kind !== tags.catchUp) throw new Error('invalid BRiSK archive event')
    const size = columns[lane.eventSize]!.readSize()
    const data =
      tag & columnar
        ? restorePacket(columns, size, readIssue)
        : columns[lane.opaquePacket]!.read(size)
    yield { kind: kind === tags.feed ? 'feed' : 'catchUp', data }
  }
  if ((issues && row !== issues.length) || columns.some((column) => column.remaining))
    throw new Error('unused BRiSK archive columns')
}
