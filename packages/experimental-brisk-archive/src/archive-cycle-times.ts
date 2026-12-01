import { clockContexts, packClockResiduals, unpackClockResiduals } from './archive-time-entropy'
import { transformTimeColumns } from './archive-time'

const issueLimit = 8192
const maxRows = 1 << 20
const clockLimit = 2 ** 44
const timeModulus = [2 ** 20, 2 ** 28, 2 ** 36, 2 ** 44]
const weights = [1, 32, 4096, 2 ** 20, 2 ** 28, 2 ** 36]
const widths = [32, 128, 256, 256, 256, 256]

function invalid() {
  return new Error('invalid BRiSK archive clock prediction')
}

function signedCode(value: number) {
  return value < 0 ? -2 * value - 1 : 2 * value
}

function signedValue(code: number) {
  return code % 2 ? -(code + 1) / 2 : code / 2
}

// Bit 7 in the second lane overlaps the next wire field. Keep that bit verbatim.
function visitTimes(
  shapes: Uint8Array,
  ids: Uint16Array,
  times: Uint8Array[],
  visit: (row: number, id: number, delta: number, modulus: number) => number,
) {
  const offsets = new Uint32Array(6)
  let row = 0
  for (const shape of shapes) {
    if (!shape) continue
    const extra = shape >>> 4
    if (!(shape & 1) || extra > 3 || row >= ids.length) throw invalid()
    const count = 3 + extra
    let delta = 0
    for (let j = 0; j < count; j++) {
      const byte = times[j]![offsets[j]!]
      if (byte === undefined || (j === 0 && byte >= 32)) throw invalid()
      delta += (j === 1 ? byte & 127 : byte) * weights[j]!
    }
    let code = visit(row, ids[row]!, delta, timeModulus[extra]!)
    for (let j = 0; j < count; j++) {
      const offset = offsets[j]!++
      const width = widths[j]!
      if (code >= 0) {
        const keep = j === 1 ? times[j]![offset]! & 128 : 0
        times[j]![offset] = keep + (code % width)
        code = Math.floor(code / width)
      }
    }
    row++
  }
  if (row !== ids.length || times.some((lane, i) => lane.length !== offsets[i])) throw invalid()
}

// Estimate each instrument's starting clock from the most frequent instrument,
// then refine the estimates with frequently observed instruments as additional anchors.
// The reader needs only the stored origins. Interpolation and medians run during encoding.
function estimateOrigins(ids: Uint16Array, relative: Float64Array, frequency: Uint32Array) {
  const origins = new Float64Array(issueLimit)
  const anchors = new Uint8Array(issueLimit)
  const start = new Uint32Array(issueLimit)
  let hot = 0,
    sum = 0
  for (let id = 0; id < issueLimit; id++) {
    if (frequency[id]! > frequency[hot]!) hot = id
    start[id] = sum
    sum += frequency[id]!
  }
  anchors[hot] = 1
  const samples = new Float64Array(ids.length)
  for (let pass = 0; pass < 2; pass++) {
    const cursor = start.slice()
    let left = ids.findIndex((id) => !!anchors[id]),
      right = left
    for (let i = 0; i < ids.length; i++) {
      if (right < i) {
        left = right
        while (++right < ids.length && !anchors[ids[right]!]) {}
      }
      const a = relative[left]! + origins[ids[left]!]!
      let time = a
      if (right < ids.length && right !== left) {
        const b = relative[right]! + origins[ids[right]!]!
        time += (b - a) * ((i - left) / (right - left))
      }
      const id = ids[i]!
      samples[cursor[id]!++] = Math.round(time - relative[i]!)
    }
    for (let id = 0; id < issueLimit; id++) {
      if (anchors[id] || !frequency[id]) continue
      const begin = start[id]!,
        length = frequency[id]!
      if (length > 1) samples.subarray(begin, begin + length).sort()
      origins[id] = samples[begin + (length >>> 1)]!
      if (length >= 50) anchors[id] = 1
    }
  }
  return origins
}

// Adjacent instruments that have both been absent for many rows provide
// observations of the same exchange clock. Fit each instrument between its
// preceding and following neighbors, discounting outliers at batch boundaries.
function alignOrigins(
  ids: Uint16Array,
  relative: Float64Array,
  frequency: Uint32Array,
  contexts: Uint8Array,
  origins: Float64Array,
) {
  const start = new Uint32Array(issueLimit)
  let total = 0
  for (let id = 0; id < issueLimit; id++) {
    start[id] = total
    total += frequency[id]!
  }
  const lower = new Float64Array(ids.length)
  const upper = new Float64Array(ids.length)
  for (let pass = 0; pass < 4; pass++) {
    const leftEnds = start.slice()
    const rightEnds = start.slice()
    for (let i = 1; i < ids.length; i++) {
      if (contexts[i]! < 12 || contexts[i - 1]! < 12) continue
      const a = ids[i - 1]!,
        b = ids[i]!
      const difference = relative[i]! - relative[i - 1]!
      lower[leftEnds[b]!++] = origins[a]! - difference
      upper[rightEnds[a]!++] = origins[b]! + difference
    }
    for (let id = 0; id < issueLimit; id++) {
      const begin = start[id]!
      if (leftEnds[id] === begin || rightEnds[id] === begin) continue
      const left = lower.subarray(begin, leftEnds[id])
      const right = upper.subarray(begin, rightEnds[id])
      left.sort()
      right.sort()
      const low = left[Math.floor(left.length * 0.825)]!
      const high = right[Math.floor(right.length * 0.175)]!
      origins[id] = Math.max(
        -clockLimit,
        Math.min(2 * clockLimit, Math.round((origins[id]! + 1.5 * (low + high)) / 4)),
      )
    }
  }
}

function changeClock(
  shapes: Uint8Array,
  ids: Uint16Array,
  times: Uint8Array[],
  origins: number[] | Uint8Array,
  initial?: Float64Array,
  contexts?: Uint8Array,
) {
  const clock = new Float64Array(issueLimit)
  const last = new Uint32Array(issueLimit)
  let previous = 0,
    cursor = 0
  visitTimes(shapes, ids, times, (row, id, value, modulus) => {
    const seen = last[id]!
    last[id] = row + 1
    let delta = value,
      result = value
    if (seen === 0) {
      if (initial && Array.isArray(origins)) {
        let code = signedCode(initial[id]! - previous)
        while (code >= 128) {
          origins.push(128 + (code % 128))
          code = Math.floor(code / 128)
        }
        origins.push(code)
        clock[id] = initial[id]!
      } else {
        let code = 0,
          place = 1
        for (;;) {
          const b = origins[cursor++]
          if (b === undefined || place > 2 ** 42) throw invalid()
          code += (b & 127) * place
          if (b < 128) break
          place *= 128
        }
        clock[id] = previous + signedValue(code)
      }
    } else {
      // Within a short burst the wire deltas already cluster around a few hundred µs.
      if (row + 1 - seen >= 128 || (contexts && contexts[row]! & 1 && row + 1 - seen >= 4)) {
        const predicted = previous - clock[id]!
        if (initial) {
          let residual = (((delta - predicted) % modulus) + modulus) % modulus
          if (residual >= modulus / 2) residual -= modulus
          result = signedCode(residual)
        } else {
          delta = (((predicted + signedValue(value)) % modulus) + modulus) % modulus
          result = delta
        }
      }
      clock[id]! += delta
    }
    previous = clock[id]!
    if (Math.abs(previous) > 4 * clockLimit) throw invalid()
    return result
  })
  if (!initial && cursor !== origins.length) throw invalid()
}

export function encodeCycleTimes(
  shapes: Uint8Array,
  ids: Uint16Array,
  times: readonly Uint8Array[],
) {
  if (ids.length < 4096 || ids.length > maxRows || times.length !== 6) return undefined
  const relative = new Float64Array(ids.length)
  const elapsed = new Float64Array(issueLimit)
  const frequency = new Uint32Array(issueLimit)
  const input = times.map((lane) => Uint8Array.from(lane))
  let overflow = false
  visitTimes(shapes, ids, input, (row, id, delta) => {
    if (frequency[id]!++) elapsed[id]! += delta
    relative[row] = elapsed[id]!
    if (relative[row]! > clockLimit) overflow = true
    return -1
  })
  if (overflow) return undefined
  const origins = estimateOrigins(ids, relative, frequency)
  const contexts = clockContexts(ids)
  alignOrigins(ids, relative, frequency, contexts, origins)
  const offsets: number[] = []
  changeClock(shapes, ids, input, offsets, origins, contexts)
  const packed = packClockResiduals(shapes, contexts, input)
  if (!packed) return undefined
  const lastLane = Buffer.allocUnsafe(4 + offsets.length)
  lastLane.writeUInt32LE(0x80000000 + offsets.length)
  lastLane.set(offsets, 4)
  packed[5] = lastLane
  return packed
}

export function decodeCycleTimes(
  shapes: Uint8Array,
  ids: Uint16Array,
  times: readonly Uint8Array[],
) {
  const side = times[5]
  if (ids.length > maxRows || !side || side.length < 4) throw invalid()
  const tag = new DataView(side.buffer, side.byteOffset, 4).getUint32(0, true)
  const packed = tag >= 0x80000000
  const size = tag & 0x7fffffff
  if (size > 7 * issueLimit || size > side.length - 4) throw invalid()
  const grouped = times.slice()
  grouped[5] = side.subarray(4 + size)
  const contexts = packed ? clockContexts(ids) : undefined
  const restored = contexts
    ? unpackClockResiduals(shapes, contexts, grouped)
    : transformTimeColumns(shapes, ids, grouped, true)
  changeClock(shapes, ids, restored, side.subarray(4, 4 + size), undefined, contexts)
  return restored
}
