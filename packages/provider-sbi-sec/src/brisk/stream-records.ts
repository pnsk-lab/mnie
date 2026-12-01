import { MASTER_RECORD_SIZE, parseMasterFile, type BriskMasterIssue } from './protocol'

const controlLengths = new Map([
  [0x10, 128],
  [0x18, MASTER_RECORD_SIZE],
  [0x28, 17],
  [0x38, 6],
  [0x48, 257],
  [0xf0, 9],
  [0xf8, 2],
])

export function streamRecordLength(data: Uint8Array, offset: number): number | undefined {
  const header = data[offset]
  if (header === undefined) return undefined
  const byte = (index: number) => data[offset + index]
  const available = data.length - offset

  if (header & 1) {
    const thirdByte = byte(2)
    if (thirdByte === undefined || available < 4) return undefined
    const base = (thirdByte >> 1) & 3
    let length = base + 5
    if (header & 2) {
      const extra = byte(base + 6)
      if (extra === undefined) return undefined
      length += extra & 2 ? 6 : 2
    }
    if (header & 4) {
      const size = byte(length)
      if (size === undefined) return undefined
      length += 1 + (size & 7) + ((size >> 3) & 7)
    }
    if (header & 8) {
      while (true) {
        const group = readBoardGroup(data, offset + length)
        if (!group) return undefined
        length = group.end - offset
        if (group.flags & 1) break
      }
    }
    return length <= available ? length : undefined
  }

  let length = controlLengths.get(header)
  if (header === 0x04) {
    if (available < 5) return undefined
    length = data[offset + 1]
    if (length === undefined || length < 5) throw new Error('invalid BRiSK control record size')
  }
  if (header === 0x08 || header === 0x88) {
    if (available < (header === 0x08 ? 4 : 3)) return undefined
    const view = new DataView(data.buffer, data.byteOffset + offset, available)
    length =
      header === 0x08
        ? (view.getUint8(1) + view.getUint8(2) + view.getUint8(3)) * 8 + 4
        : view.getUint16(1, true) * 4 + 3
  }
  if (length === undefined) {
    throw new Error(`unknown BRiSK stream record type 0x${header.toString(16)}`)
  }
  return length <= available ? length : undefined
}

export class BriskStreamControls {
  private pending = new Uint8Array(0)

  feed(chunk: Uint8Array) {
    const controls: (
      | { kind: 'session-conflict' }
      | { kind: 'master'; issue: BriskMasterIssue }
      | { kind: 'reply'; bytes: Uint8Array }
      | { kind: 'heartbeat'; time: bigint }
      | { kind: 'market-time'; timeUs: number }
      | { kind: 'frames'; frames: number[] }
      | { kind: 'limits'; issueId: number; limitDown10: number; limitUp10: number }
    )[] = []
    let data = chunk
    if (this.pending.length) {
      data = new Uint8Array(this.pending.length + chunk.length)
      data.set(this.pending)
      data.set(chunk, this.pending.length)
    }
    let offset = 0
    while (offset < data.length) {
      const length = streamRecordLength(data, offset)
      if (length === undefined) {
        this.pending = data.slice(offset)
        return controls
      }
      const header = data[offset]
      if (header === 0x18) {
        const [issue] = parseMasterFile(data.subarray(offset, offset + length), 1)
        if (!issue) throw new Error('missing BRiSK stream master')
        controls.push({ kind: 'master', issue })
      }
      if (header === 0x38) {
        const view = new DataView(data.buffer, data.byteOffset + offset, length)
        const lowTime = view.getUint32(2, true)
        const highTime = view.getUint8(1)
        const timeUs = highTime * 2 ** 32 + lowTime
        controls.push({ kind: 'market-time', timeUs: timeUs + 25_200_000_000 })
      }
      if (header === 0x04 && length >= 6 && data[offset + 5] === 0x83) {
        if (length !== 6) throw new Error('invalid BRiSK session conflict record size')
        controls.push({ kind: 'session-conflict' })
      }
      if (header === 0xf0 || header === 0x88 || header === 0x28) {
        const view = new DataView(data.buffer, data.byteOffset + offset, length)
        if (header === 0xf0) {
          controls.push({ kind: 'heartbeat', time: view.getBigUint64(1, true) })
        } else if (header === 0x28) {
          controls.push({
            kind: 'limits',
            issueId: view.getUint32(1, true) & 0x1ffff,
            limitUp10: view.getUint32(9, true),
            limitDown10: view.getUint32(13, true),
          })
        } else {
          const count = view.getUint16(1, true)
          const frames = Array.from({ length: count }, (_, i) => view.getUint32(3 + i * 4, true))
          controls.push({ kind: 'frames', frames })
        }
      }
      if (header === 0x10 || header === 0xf0) {
        controls.push({
          kind: 'reply',
          bytes: Uint8Array.from(data.subarray(offset, offset + length)),
        })
      }
      offset += length
    }
    this.pending = new Uint8Array(0)
    return controls
  }
}

export function readStreamUpdateHeader(record: Uint8Array) {
  const view = new DataView(record.buffer, record.byteOffset, record.byteLength)
  if (record.length < 5 || !(view.getUint8(0) & 1)) {
    throw new Error('invalid BRiSK quote update header')
  }
  const packed = view.getUint32(0, true)
  const issueId = (packed >>> 4) & 0x1fff
  const headerLength = 5 + ((packed >>> 17) & 3)
  if (record.length < headerLength) throw new Error('truncated BRiSK quote update header')
  let timeDelta = BigInt(packed >>> 19)
  for (let i = 4; i < headerLength; i += 1) {
    timeDelta |= BigInt(view.getUint8(i)) << BigInt(12 + 8 * (i - 4))
  }
  return { issueId, timeDeltaUs: Number(timeDelta), headerLength }
}

export function readStreamTrade(record: Uint8Array, headerLength: number) {
  const header = record[0]
  if (header === undefined || !(header & 4)) return undefined
  const view = new DataView(record.buffer, record.byteOffset, record.byteLength)
  let offset = headerLength
  if (header & 2) offset += view.getUint16(offset, true) & 0x0200 ? 6 : 2
  const sizes = view.getUint8(offset++)
  const priceBytes = sizes & 7
  const quantityBytes = (sizes >>> 3) & 7
  if (offset + priceBytes + quantityBytes > record.length) {
    throw new Error('truncated BRiSK trade section')
  }

  let priceTick = 0
  for (let i = 0; i < priceBytes; i += 1) {
    priceTick |= view.getUint8(offset++) << (8 * i)
  }
  if (priceBytes !== 4 && priceTick & (1 << (priceBytes * 8 - 1))) {
    priceTick = (priceTick - (1 << (priceBytes * 8))) | 0
  }

  let quantityLots = 0n
  for (let i = 0; i < quantityBytes; i += 1) {
    quantityLots |= BigInt(view.getUint8(offset++)) << BigInt(8 * i)
  }
  return { priceTick, quantityLots, nextOffset: offset }
}

const boardFields = [
  [2, 2],
  [4, 2],
  [8, 1],
  [16, 1],
] as const

function readBoardGroup(data: Uint8Array, offset: number) {
  const flags = data[offset]
  if (flags === undefined) return undefined
  let end = offset + (flags >>> 5)
  for (const [mask, prefix] of boardFields) {
    if (!(flags & mask)) continue
    const sizes = data[end]
    if (sizes === undefined) return undefined
    end += prefix + (sizes & 7) + ((sizes >>> 3) & 7)
  }
  if (end > data.length) return undefined
  if (end === offset) throw new Error('invalid BRiSK board update')
  return { flags, end }
}

export function* streamBoardUpdates(record: Uint8Array, offset: number) {
  if (!((record[0] ?? 0) & 8)) return
  let first = true
  while (true) {
    const group = readBoardGroup(record, offset)
    if (!group) throw new Error('truncated BRiSK board update')
    const prefixLength = group.flags >>> 5
    if (prefixLength === 0) throw new Error('missing BRiSK board update prefix')
    let tickDelta = 0
    if (prefixLength === 1) {
      tickDelta = 1
    } else {
      const view = new DataView(record.buffer, record.byteOffset + offset, prefixLength)
      for (let i = 1; i < prefixLength; i += 1) {
        tickDelta |= view.getUint8(i) << (8 * (i - 1))
      }
      const width = 8 * (prefixLength - 1)
      if (width !== 32 && tickDelta & (1 << (width - 1))) {
        tickDelta = (tickDelta - (1 << width)) | 0
      }
    }

    const fields = []
    let fieldOffset = offset + prefixLength
    for (const [mask, prefix] of boardFields) {
      if (!(group.flags & mask)) continue
      const sizes = record[fieldOffset] ?? 0
      const end = fieldOffset + prefix + (sizes & 7) + ((sizes >>> 3) & 7)
      fields.push({ mask, bytes: record.subarray(fieldOffset, end) })
      fieldOffset = end
    }
    const target =
      first && prefixLength === 1
        ? { kind: 'market' as const }
        : { kind: 'price' as const, tickDelta }
    yield { target, fields }
    first = false
    offset = group.end
    if (group.flags & 1) return
  }
}

export function readBoardFieldDelta(mask: 2 | 4 | 8 | 16, bytes: Uint8Array) {
  const priced = mask === 2 || mask === 4
  const prefixLength = priced ? 2 : 1
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const prefix = priced ? view.getUint16(0, true) : view.getUint8(0)
  const quantityBytes = prefix & 7
  const orderBytes = (prefix >>> 3) & 7
  const orderOffset = prefixLength + quantityBytes
  if (bytes.length !== orderOffset + orderBytes) {
    throw new Error('invalid BRiSK board field length')
  }

  const inlineBits = priced ? 5 : 2
  let quantity = BigInt(prefix >>> (priced ? 11 : 6))
  for (let i = 0; i < quantityBytes; i += 1) {
    quantity |= BigInt(view.getUint8(prefixLength + i)) << BigInt(inlineBits + 8 * i)
  }
  const quantityLots = BigInt.asIntN(inlineBits + 8 * quantityBytes, quantity)

  let orders = 0n
  for (let i = 0; i < orderBytes; i += 1) {
    orders |= BigInt(view.getUint8(orderOffset + i)) << BigInt(8 * i)
  }
  const orderCount = orderBytes
    ? BigInt.asIntN(8 * orderBytes, orders)
    : quantityLots > 0n
      ? 1n
      : -1n
  return { quantityLots, orderCount: Number(BigInt.asIntN(32, orderCount)) }
}

export function readStreamUpdate(record: Uint8Array) {
  const header = readStreamUpdateHeader(record)
  const view = new DataView(record.buffer, record.byteOffset, record.byteLength)
  let offset = header.headerLength
  let status:
    | {
        toggle: boolean
        quoteFlagDelta: number
        issueStatusDelta: number
        valueDelta: number
      }
    | undefined
  if (view.getUint8(0) & 2) {
    const packed = view.getUint16(offset, true)
    offset += 2
    const valueDelta = packed & 0x200 ? view.getInt32(offset, true) : 0
    if (packed & 0x200) offset += 4
    status = {
      toggle: Boolean(packed & 0x10),
      quoteFlagDelta: (packed >>> 1) & 7,
      issueStatusDelta: (packed >>> 6) & 7,
      valueDelta,
    }
  }
  const trade = readStreamTrade(record, header.headerLength)
  return { ...header, status, trade, boardOffset: trade?.nextOffset ?? offset }
}
