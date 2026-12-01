import { RangeDecoder, RangeEncoder } from './archive-range'

const maxBits = [20, 28, 36, 44]
const adapt = 5
const unit = 2048

// Neighboring updates that last appeared next to each other often belong to the
// same repeated delivery round. Both sides can detect that from the IDs alone.
export function clockContexts(ids: Uint16Array) {
  const last = new Int32Array(8192).fill(-1)
  const contexts = new Uint8Array(ids.length)
  let previousGap = 0
  for (let i = 0; i < ids.length; i++) {
    const id = ids[i]!
    const gap = last[id] === -1 ? 0x7fffffff : i - last[id]!
    const stride = 1 + previousGap - gap
    const nearby = stride > 0 && stride <= 12
    const bucket = Math.min(15, 31 - Math.clz32(gap))
    contexts[i] = bucket * 2 + Number(!nearby)
    previousGap = gap
    last[id] = i
  }
  return contexts
}

type Coder = RangeDecoder | RangeEncoder

// The upper bits have a sharp peak at short event intervals and a long tail.
// Code the first 32 possible values directly, then the exponent and its mantissa.
function transferUpper(
  coder: Coder,
  model: Uint16Array,
  context: number,
  limit: number,
  upper = 0,
) {
  const exponent = upper >= 32 ? Math.floor(Math.log2(upper)) : 0
  const token = upper < 32 ? upper : 32 + exponent - 5
  const tree = (base: number, count: number, value: number) => {
    let node = 1
    for (let shift = count - 1; shift >= 0; shift--) {
      const index = base + node
      const p = model[index]!
      const bit = coder.bit(p, (value >>> shift) & 1)
      model[index] = bit ? p - (p >>> adapt) : p + ((unit - p) >>> adapt)
      node = 2 * node + bit
    }
    return node - 2 ** count
  }
  const symbol = tree(context * 128, 7, token)
  if (symbol < 32) return symbol
  const bits = symbol - 32 + 5
  if (bits >= limit) throw new Error('invalid BRiSK clock residual width')
  const head = Math.min(bits, 6)
  const tail = bits - head
  const category = (Math.min(15, bits) * 2 + (context & 1)) * 16 + (context >>> 1)
  const leading = tree(32 * 128 + category * 64, head, Math.floor(upper / 2 ** tail))
  let value = 2 ** head + leading
  for (let i = tail - 1; i >= 0; i--)
    value = 2 * value + coder.bit(1024, Math.floor(upper / 2 ** i) % 2)
  return value
}

const probabilities = () => new Uint16Array(32 * 128 + 512 * 64).fill(1024)
const empty = new Uint8Array(0)

export function packClockResiduals(
  shapes: Uint8Array,
  contexts: Uint8Array,
  lanes: readonly Uint8Array[],
) {
  const low = new Uint8Array(contexts.length)
  const capacity = lanes.slice(1).reduce((sum, lane) => sum + lane.length, 0)
  const coder = new RangeEncoder(new Uint8Array(capacity))
  const model = probabilities()
  const offsets = new Uint32Array(6)
  let row = 0
  for (const shape of shapes) {
    if (!shape) continue
    const width = shape >>> 4
    const second = lanes[1]![row]!
    low[row] = lanes[0]![row]! | ((second >>> 7) << 5)
    let upper = second & 127
    let place = 128
    for (let lane = 2; lane < 3 + width; lane++) {
      upper += lanes[lane]![offsets[lane]!++]! * place
      place *= 256
    }
    transferUpper(coder, model, contexts[row++]!, maxBits[width]! - 5, upper)
  }
  const range = coder.finish()
  if (!range) return undefined
  return [low, range, empty, empty, empty, empty]
}

export function unpackClockResiduals(
  shapes: Uint8Array,
  contexts: Uint8Array,
  lanes: readonly Uint8Array[],
) {
  if (lanes[0]!.length !== contexts.length || lanes.slice(2).some((lane) => lane.length !== 0))
    throw new Error('invalid BRiSK packed clock columns')
  const sizes = new Uint32Array(6)
  for (const shape of shapes) {
    if (!shape) continue
    if (!(shape & 1) || shape >= 64) throw new Error('invalid BRiSK packed clock shape')
    for (let lane = 0; lane < 3 + (shape >>> 4); lane++) sizes[lane]!++
  }
  if (sizes[0] !== contexts.length) throw new Error('invalid BRiSK packed clock count')
  const restored = Array.from(sizes, (size) => new Uint8Array(size))
  const coder = new RangeDecoder(lanes[1]!)
  const model = probabilities()
  const offsets = new Uint32Array(6)
  let row = 0
  for (const shape of shapes) {
    if (!shape) continue
    const width = shape >>> 4
    const low = lanes[0]![row]!
    if (low >= 64) throw new Error('invalid BRiSK packed clock low bits')
    const upper = transferUpper(coder, model, contexts[row]!, maxBits[width]! - 5)
    restored[0]![row] = low & 31
    restored[1]![row] = (upper % 128) + ((low & 32) << 2)
    let value = Math.floor(upper / 128)
    for (let lane = 2; lane < 3 + width; lane++) {
      restored[lane]![offsets[lane]!++] = value % 256
      value = Math.floor(value / 256)
    }
    row++
  }
  coder.finish()
  return restored
}
