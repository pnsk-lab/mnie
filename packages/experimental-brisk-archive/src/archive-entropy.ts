// A binary range coder for order-book fields. Separate probability trees let the
// side, field widths and preceding group flags predict the next byte.
const columnCount = 106
const tableSize = columnCount * 4
const entropyMagic = 0x31454242 // BBE1
const maxSize = 128 * 1024 * 1024
const rangeFloor = 1 << 24
const wordBase = 2 ** 32
const selected = [35, 36, 42, 43, 58, 59, 44, 60, 51, 67] as const
const untouched = Array.from({ length: columnCount }, (_, i) => i).filter(
  (index) => !selected.some((value) => value === index),
)

// Each bit has a field-context prediction and a prediction that also includes
// the preceding byte of that field. Update the mixing weight from their error.
class BoardProbabilities {
  readonly main = new Uint16Array(selected.length * 65536).fill(1024)
  readonly peer = new Uint16Array(selected.length * 65536).fill(1024)
  readonly weights = new Uint8Array(selected.length * 65536).fill(12)
  readonly previous = new Uint8Array(selected.length)

  estimate(index: number, other: number) {
    const weight = this.weights[index]!
    return (weight * this.main[index]! + (16 - weight) * this.peer[other]!) >>> 4
  }

  update(index: number, other: number, prediction: number, bit: number) {
    const a = this.main[index]!,
      b = this.peer[other]!
    const delta = Math.round((((bit ? 0 : 2048) - prediction) * (a - b)) / 65536)
    this.weights[index] = Math.max(0, Math.min(16, this.weights[index]! + delta))
    this.main[index] = bit ? a - (a >>> 4) : a + ((2048 - a) >>> 4)
    this.peer[other] = bit ? b - (b >>> 4) : b + ((2048 - b) >>> 4)
  }
}

class RangeEncoder {
  private range = 0xffffffff
  private low = 0
  private pending = 1
  private cache = 0
  private used = 0
  private readonly model = new BoardProbabilities()
  constructor(private readonly output: Uint8Array) {}

  private shift() {
    const low = this.low >>> 0
    const carry = Number(this.low >= wordBase)
    if (low < 0xff000000 || carry) {
      let head = this.cache
      do {
        this.output[this.used++] = head + carry
        head = 255
      } while (--this.pending)
      this.cache = low >>> 24
    }
    this.pending++
    this.low = (low & 0xffffff) * 256
  }

  byte(model: number, context: number, value: number) {
    const base = (model * 256 + context) * 256
    const peerBase = (model * 256 + (((context * 33) ^ this.model.previous[model]!) & 255)) * 256
    let node = 1
    for (let shift = 7; shift >= 0; shift--) {
      const bit = (value >>> shift) & 1
      const index = base + node
      const p = this.model.estimate(index, peerBase + node)
      const bound = (this.range >>> 11) * p
      if (bit) {
        this.low += bound
        this.range -= bound
      } else {
        this.range = bound
      }
      this.model.update(index, peerBase + node, p, bit)
      if (this.range < rangeFloor) {
        this.range *= 256
        this.shift()
      }
      node = node * 2 + bit
    }
    this.model.previous[model] = value
    return value
  }

  finish() {
    for (let i = 0; i < 5; i++) this.shift()
    return this.used <= this.output.length ? this.output.subarray(0, this.used) : undefined
  }
}

class RangeDecoder {
  private range = 0xffffffff
  private code = 0
  private consumed = 0
  private readonly model = new BoardProbabilities()

  constructor(private readonly input: Uint8Array) {
    if (this.take() !== 0) throw new Error('invalid BRiSK range prefix')
    for (let i = 0; i < 4; i++) this.code = this.code * 256 + this.take()
  }

  private take() {
    const next = this.input[this.consumed++]
    if (next === undefined) throw new Error('truncated BRiSK range stream')
    return next
  }

  byte(model: number, context: number) {
    const base = (model * 256 + context) * 256
    const peerBase = (model * 256 + (((context * 33) ^ this.model.previous[model]!) & 255)) * 256
    let node = 1
    while (node < 256) {
      const index = base + node
      const p = this.model.estimate(index, peerBase + node)
      const bound = (this.range >>> 11) * p
      const bit = Number(this.code >= bound)
      if (bit) {
        this.code -= bound
        this.range -= bound
      } else {
        this.range = bound
      }
      this.model.update(index, peerBase + node, p, bit)
      if (this.range < rangeFloor) {
        this.range *= 256
        this.code = this.code * 256 + this.take()
      }
      node = node * 2 + bit
    }
    this.model.previous[model] = node - 256
    return node - 256
  }

  finish() {
    if (this.consumed !== this.input.length || this.code !== 0)
      throw new Error('invalid BRiSK range terminator')
  }
}

type Transfer = (model: number, context: number) => number

function visitBoard(shapes: Uint8Array, byte: Transfer) {
  let previous = 0
  let lastBid = 0
  for (const shape of shapes) {
    if (!(shape & 8)) continue
    let first = 1
    for (;;) {
      const flags = byte(0, (shape & 4) * 8 + first * 16 + (previous & 15))
      if (flags < 32) throw new Error('invalid BRiSK entropy board shape')
      const side = flags & 30
      const group = (shape & 4) * 16 + side + first
      const tick = flags >= 64 ? byte(1, group) : 255
      const zone = (first * 2 + (flags & 1)) * 32 + Number(Boolean(shape & 4)) * 16
      const sizeContext = zone + Math.min(7, tick >>> 2) * 2
      if (flags & 2) {
        const width = byte(2, group)
        const low = byte(
          3,
          zone +
            4 * (Number(Boolean(width & 7)) + 2 * Number(Boolean(width & 56))) +
            Math.min(3, tick >>> 1),
        )
        if (width & 7) byte(6, (low >>> 3) * 4 + Math.min(3, width & 7))
        if (width & 56) byte(8, (low >>> 7) * 64 + (width & 63))
      }
      if (flags & 4) {
        const width = byte(4, sizeContext)
        lastBid = byte(5, (width & 63) * 4 + Number((lastBid & 7) > 2) * 2 + first)
        if (width & 7) byte(7, (lastBid >>> 3) * 4 + Math.min(3, width & 7))
        if (width & 56) byte(9, (lastBid >>> 7) * 64 + (width & 63))
      }
      previous = flags
      first = 0
      if (flags & 1) break
    }
  }
}

function partition(header: Buffer, output: Buffer, prefix: number) {
  const columns = []
  let offset = prefix + tableSize
  for (let i = 0; i < columnCount; i++) {
    const length = header.readUInt32LE(prefix + i * 4)
    const end = offset + length
    if (end > output.length) throw new Error('invalid BRiSK entropy column length')
    columns.push(output.subarray(offset, end))
    offset = end
  }
  if (offset !== output.length) throw new Error('invalid BRiSK entropy block size')
  return columns
}

function columnPrefix(input: Buffer) {
  if (input.length < 8) return 0
  const magic = input.readUInt32LE(0)
  if (magic === 0x33435242) return 4
  if (magic === 0x34435242 && !(input.readUInt32LE(4) & ~5)) return 8
  return 0
}

export function encodeEntropyColumns(bytes: Uint8Array): Buffer {
  const packed = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const prefixBytes = columnPrefix(packed)
  const headerBytes = prefixBytes + tableSize
  if (!prefixBytes || packed.length < headerBytes || packed.length > maxSize) return packed
  if (packed.readUInt32LE(prefixBytes + 35 * 4) < 4096) return packed
  const columns = partition(packed, packed, prefixBytes)
  const original = selected.reduce((total, i) => total + columns[i]!.length, 0)
  const coder = new RangeEncoder(Buffer.allocUnsafe(original))
  const cursors = new Uint32Array(selected.length)
  visitBoard(columns[3]!, (model, context) => {
    const column = columns[selected[model]!]!
    const value = column[cursors[model]!]
    if (value === undefined) throw new Error('truncated BRiSK entropy column')
    cursors[model]!++
    return coder.byte(model, context, value)
  })
  if (selected.some((c, m) => cursors[m] !== columns[c]!.length))
    throw new Error('unused BRiSK entropy column')
  const compressed = coder.finish()
  if (!compressed || compressed.length + 8 >= original) return packed
  const prefix = Buffer.allocUnsafe(8)
  prefix.writeUInt32LE(entropyMagic, 0)
  prefix.writeUInt32LE(packed.length, 4)
  return Buffer.concat([
    prefix,
    packed.subarray(0, headerBytes),
    ...untouched.map((i) => columns[i]!),
    compressed,
  ])
}

export function decodeEntropyColumns(bytes: Uint8Array): Buffer {
  const packed = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (packed.length < 4 || packed.readUInt32LE(0) !== entropyMagic) return packed
  const prefixBytes = columnPrefix(packed.subarray(8))
  const headerBytes = prefixBytes + tableSize
  if (!prefixBytes || packed.length < 8 + headerBytes)
    throw new Error('truncated BRiSK entropy header')
  const size = packed.readUInt32LE(4)
  if (size < headerBytes || size > maxSize || packed.length >= size)
    throw new Error('invalid BRiSK entropy size')
  const header = packed.subarray(8, 8 + headerBytes)
  let expected = headerBytes
  let directBytes = 0
  for (let i = 0; i < columnCount; i++) expected += header.readUInt32LE(prefixBytes + i * 4)
  for (const i of untouched) directBytes += header.readUInt32LE(prefixBytes + i * 4)
  if (expected !== size || 8 + headerBytes + directBytes + 5 > packed.length)
    throw new Error('invalid BRiSK entropy column lengths')
  const output = Buffer.allocUnsafe(size)
  header.copy(output)
  const columns = partition(header, output, prefixBytes)
  let start = 8 + headerBytes
  for (const index of untouched) {
    const column = columns[index]!
    if (start + column.length > packed.length) throw new Error('truncated BRiSK entropy data')
    packed.copy(column, 0, start, start + column.length)
    start += column.length
  }
  const coder = new RangeDecoder(packed.subarray(start))
  const cursors = new Uint32Array(selected.length)
  visitBoard(columns[3]!, (model, context) => {
    const column = columns[selected[model]!]!
    const pos = cursors[model]!
    if (pos >= column.length) throw new Error('invalid BRiSK entropy column bound')
    cursors[model] = pos + 1
    const value = coder.byte(model, context)
    column[pos] = value
    return value
  })
  if (selected.some((c, m) => cursors[m] !== columns[c]!.length))
    throw new Error('unused BRiSK entropy column')
  coder.finish()
  return output
}
