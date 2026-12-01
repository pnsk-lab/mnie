import { RangeDecoder, RangeEncoder } from './archive-range'

const alphabet = 1 << 13
const history = 128
const rankScale = 32768
const recentWeight = 96
export const rosterMagic = 0xfff1
// The 16-bit tag exceeds every legacy dictionary length. The probability
// table follows it in two byte planes, both indexed by wire instrument ID.
export const rosterHeaderSize = 2 + 2 * alphabet

function invalid() {
  return new Error('invalid BRiSK archive instrument cycles')
}

// Each first round samples instruments without replacement. Start with the
// block's market-wide activity, then give recent participants extra weight.
class RosterModel {
  readonly tree = new Int32Array(alphabet * 2)
  private readonly window = new Int16Array(history).fill(-1)
  private readonly recent = new Uint16Array(alphabet)
  private cursor = 0

  constructor(private readonly base: Uint16Array) {
    this.tree.set(base, alphabet)
    for (let i = alphabet - 1; i; i--) this.tree[i] = this.tree[i * 2]! + this.tree[i * 2 + 1]!
  }

  private add(id: number, weight: number) {
    for (let node = alphabet + id; node; node >>>= 1) this.tree[node]! += weight
  }

  symbol(coder: RangeEncoder | RangeDecoder, id = 0) {
    let node = 1
    if (!this.tree[node]) throw invalid()
    for (let shift = 12; shift >= 0; shift--) {
      const total = this.tree[node]!
      node *= 2
      const left = this.tree[node]!
      if (!left) node++
      else if (left !== total) {
        const p = Math.max(1, Math.min(2047, Math.floor((left * 2048) / total)))
        node += coder.bit(p, (id >>> shift) & 1)
      }
    }
    const result = node - alphabet
    this.add(result, -this.tree[node]!)
    return result
  }

  endRound(ids: Uint16Array) {
    for (const id of ids) this.add(id, this.base[id]! + this.recent[id]! * recentWeight)
    for (const id of ids) {
      const expired = this.window[this.cursor]!
      if (expired >= 0) {
        this.recent[expired]!--
        this.add(expired, -recentWeight)
      }
      this.window[this.cursor] = id
      this.cursor = (this.cursor + 1) % history
      this.recent[id]!++
      this.add(id, recentWeight)
    }
  }
}

export function encodeRoster(ids: Uint16Array, frequencies: Uint32Array, sizes: readonly number[]) {
  const base = Uint16Array.from(frequencies, (n) =>
    n ? Math.max(1, Math.round((n * rankScale) / ids.length)) : 0,
  )
  const header = Buffer.allocUnsafe(rosterHeaderSize)
  header.writeUInt16LE(rosterMagic)
  for (let id = 0; id < alphabet; id++) {
    header[2 + id] = base[id]! & 255
    header[2 + alphabet + id] = base[id]! >>> 8
  }
  const model = new RosterModel(base)
  const writer = new RangeEncoder(Buffer.allocUnsafe(2 * ids.length + 64))
  let i = 0
  let offset = 0
  while (i < sizes.length) {
    let n = sizes[i++]!
    if (n & 128) n = (n & 127) + 128 * sizes[i++]!
    const group = ids.subarray(offset, offset + n)
    for (const id of group) model.symbol(writer, id)
    model.endRound(group)
    offset += n
  }
  const symbols = writer.finish()
  return symbols && { symbols, header }
}

export function openRoster(symbols: Uint8Array, details: Uint8Array) {
  if (details.length < rosterHeaderSize) throw invalid()
  const base = Uint16Array.from(
    { length: alphabet },
    (_, id) => details[2 + id]! + 256 * details[2 + alphabet + id]!,
  )
  const model = new RosterModel(base)
  if (!model.tree[1] || model.tree[1]! > rankScale + alphabet) throw invalid()
  const reader = new RangeDecoder(symbols)
  return {
    read(group: Uint16Array) {
      for (let i = 0; i < group.length; i++) group[i] = model.symbol(reader)
      model.endRound(group)
    },
    finish() {
      reader.finish()
    },
  }
}
