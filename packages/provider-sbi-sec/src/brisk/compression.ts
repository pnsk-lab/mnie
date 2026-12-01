import { streamRecordLength } from './stream-records'

export class BriskCodebook {
  private readonly symbols = new Map<number, number>()

  constructor(lengths: Uint8Array) {
    if (lengths.length !== 256) throw new Error('invalid BRiSK codebook size')
    const sorted = Array.from(lengths, (length, symbol) => ({ length, symbol })).sort(
      (left, right) => left.length - right.length || left.symbol - right.symbol,
    )
    let code = 0
    let width = 0
    for (const { length, symbol } of sorted) {
      if (length < 1 || length > 16) throw new Error('invalid BRiSK code length')
      code <<= length - width
      width = length
      if (code >= 1 << width) throw new Error('overlapping BRiSK codebook')
      this.symbols.set((1 << width) | code, symbol)
      code += 1
    }
    if (code !== 1 << width) throw new Error('incomplete BRiSK codebook')
  }

  readRecord(data: Uint8Array) {
    if (!((data[0] ?? 0) & 1)) throw new Error('invalid BRiSK compressed record marker')
    let record = new Uint8Array(32)
    let length = 0
    let prefix = 1
    for (let bit = 1; bit < data.length * 8; bit += 1) {
      const byte = data[bit >>> 3]
      if (byte === undefined) throw new Error('missing BRiSK compressed data')
      prefix = (prefix << 1) | ((byte >>> (bit & 7)) & 1)
      const symbol = this.symbols.get(prefix)
      if (symbol === undefined) {
        if (prefix >= 1 << 16) throw new Error('invalid BRiSK compressed code')
        continue
      }
      if (length === record.length) {
        const expanded = new Uint8Array(record.length * 2)
        expanded.set(record)
        record = expanded
      }
      record[length] = length === 0 ? symbol | 1 : symbol
      length += 1
      prefix = 1
      const decoded = record.subarray(0, length)
      const size = streamRecordLength(decoded, 0)
      if (size === length) {
        return { record: decoded, consumed: Math.ceil((bit + 1) / 8) }
      }
    }
    return undefined
  }
}

export class BriskWireStream {
  private pending = new Uint8Array(0)
  private codebook?: BriskCodebook

  feed(chunk: Uint8Array) {
    let data = chunk
    if (this.pending.length) {
      data = new Uint8Array(this.pending.length + chunk.length)
      data.set(this.pending)
      data.set(chunk, this.pending.length)
    }
    let offset = 0
    let size = 0
    const records: Uint8Array[] = []
    while (offset < data.length) {
      const header = data[offset] ?? 0
      if (this.codebook && header & 1) {
        const next = this.codebook.readRecord(data.subarray(offset))
        if (!next) break
        records.push(next.record)
        size += next.record.length
        offset += next.consumed
        continue
      }
      const length = streamRecordLength(data, offset)
      if (length === undefined) break
      const record = data.subarray(offset, offset + length)
      offset += length
      if (header === 0x48) {
        this.codebook = new BriskCodebook(record.subarray(1))
      } else {
        records.push(record)
        size += record.length
      }
    }
    this.pending = Uint8Array.from(data.subarray(offset))
    if (!this.codebook) return data.subarray(0, offset)
    const result = new Uint8Array(size)
    let index = 0
    for (const record of records) {
      result.set(record, index)
      index += record.length
    }
    return result
  }

  get hasPending() {
    return this.pending.length !== 0
  }
}
