import { RecentTicks } from './archive-prices'
import type { RangeDecoder, RangeEncoder } from './archive-range'

// Integer interpolation of the logistic function at half-unit log-odds intervals.
// A format-level integer table keeps encoder and decoder decisions identical on every runtime.
const knots = [
  1024, 1275, 1497, 1674, 1804, 1893, 1951, 1988, 2011, 2025, 2034, 2040, 2043, 2045, 2046, 2047,
]
const squash = new Uint16Array(8193)
const stretch = new Int16Array(2048)
for (let x = 0; x <= 4096; x++) {
  const knot = Math.min(knots.length - 1, x >>> 7)
  const a = knots[knot]!,
    b = knots[Math.min(knot + 1, knots.length - 1)]!
  const probability = a + (((b - a) * (x & 127) + 64) >>> 7)
  squash[4096 + x] = probability
  squash[4096 - x] = 2048 - probability
}
let logit = -2048
for (let p = 1; p < 2048; p++) {
  while (logit < 2048 && squash[4096 + logit]! < p) logit++
  stretch[p] = logit
}

// Two one-byte observation counts per binary tree node. Implicit initial counts
// are one each. Rescale the pair together to keep adapting to changes in flow.
const odds = new Int16Array(65536)
const onZero = new Uint16Array(65536)
const onOne = new Uint16Array(65536)
for (let state = 0; state < 65536; state++) {
  const a = (state >>> 8) + 1,
    b = (state & 255) + 1
  odds[state] = stretch[Math.floor((a * 2048) / (a + b))]!
  const next = (z: number, o: number) =>
    z + o > 240 ? (((z - 1) >>> 1) << 8) | ((o - 1) >>> 1) : ((z - 1) << 8) | (o - 1)
  onZero[state] = next(a + 1, b)
  onOne[state] = next(a, b + 1)
}

const lanes = 10
const treeSize = 1 << 22
function tree(key: number) {
  return (Math.imul(key, 0x9e3779b1) >>> 18) * 256
}

// At each bit, mix three predictors with the field's baseline odds. The predictors
// see the last byte of that field for this instrument, the last one at the same
// price modulo 64, and the instrument's last byte with the board group's flags.
// An online update adjusts weights from the bit that was actually received.
export class BookFlow {
  private readonly base = new Uint16Array(lanes * 65536)
  private readonly symbolModel = new Uint16Array(treeSize)
  private readonly levelModel = new Uint16Array(treeSize)
  private readonly groupModel = new Uint16Array(treeSize)
  private readonly weights = new Int16Array(lanes * 256 * 8 * 3)
  private readonly symbols = new Uint8Array(8192 * lanes)
  private readonly levels = new Uint8Array(8192 * 64 * lanes)
  private readonly ticks = new Uint8Array(8192)
  private readonly recent = new RecentTicks()
  private issue = 0
  private flags = 0
  private level = 0

  private row = 0
  constructor(private readonly issues: Uint16Array) {}

  nextIssue() {
    const issue = this.issues[this.row++]
    if (issue === undefined) throw new Error('truncated BRiSK flow instrument sequence')
    this.issue = issue
  }

  finish() {
    if (this.row !== this.issues.length) throw new Error('unused BRiSK flow instruments')
  }

  byte(
    model: number,
    ctx: number,
    input: number,
    coder: RangeEncoder | RangeDecoder,
    encode: boolean,
  ) {
    const field = this.issue * lanes + model
    const symbol = this.symbols[field]!
    const slot = (this.issue * 64 + (this.level & 63)) * lanes + model
    const last = model < 2 ? symbol : this.levels[slot]!
    const base = (model * 256 + ctx) * 256
    const sym = tree((ctx * 257 + symbol) * 193 + model)
    const level = tree((ctx * 257 + last) * 193 + model)
    const group = tree((model * 127 + this.flags) * 257 + symbol)
    let weight = (model * 256 + ctx) * 8 * 3
    const oldTick = this.ticks[this.issue]!
    const side = this.flags & 2 ? 0 : this.flags & 4 ? 1 : this.flags & 8 ? 2 : 3
    const key = this.issue * 4 + side
    const value = model === 1 && encode ? this.recent.centerMiss(key, oldTick, input, false) : input
    let node = 1
    for (let shift = 7; shift >= 0; shift--, weight += 3) {
      const state = this.base[base + node]!
      const s = this.symbolModel[sym + node]!,
        l = this.levelModel[level + node]!,
        g = this.groupModel[group + node]!
      const prior = odds[state]!
      const symbolDelta = odds[s]! - prior,
        levelDelta = odds[l]! - prior,
        groupDelta = odds[g]! - prior
      const symbolWeight = this.weights[weight]!,
        levelWeight = this.weights[weight + 1]!,
        groupWeight = this.weights[weight + 2]!
      const sum =
        prior +
        ((symbolDelta * symbolWeight + levelDelta * levelWeight + groupDelta * groupWeight) >> 8)
      const p = squash[4096 + Math.max(-4096, Math.min(4096, sum))]!
      const bit = coder.bit(p, (value >>> shift) & 1)
      const err = 2048 * (1 - bit) - p
      this.weights[weight] = Math.max(
        -128,
        Math.min(384, symbolWeight + ((err * symbolDelta + 65536) >> 17)),
      )
      this.weights[weight + 1] = Math.max(
        -128,
        Math.min(384, levelWeight + ((err * levelDelta + 65536) >> 17)),
      )
      this.weights[weight + 2] = Math.max(
        -128,
        Math.min(384, groupWeight + ((err * groupDelta + 65536) >> 17)),
      )
      const next = bit ? onOne : onZero
      this.base[base + node] = next[state]!
      this.symbolModel[sym + node] = next[s]!
      this.levelModel[level + node] = next[l]!
      this.groupModel[group + node] = next[g]!
      node = node * 2 + bit
    }
    const result = node - 256
    this.symbols[field] = result
    this.levels[slot] = result
    if (model === 0) {
      this.flags = result
      if (!(ctx & 16) && result < 64) this.ticks[this.issue]!++
      this.level = this.ticks[this.issue]!
    } else if (model === 1) {
      const rank = encode ? input : this.recent.centerMiss(key, oldTick, result, true)
      const delta = this.recent.transform(key, oldTick, rank, true)
      this.ticks[this.issue] = this.level = (oldTick + delta) & 255
      return rank
    }
    return result
  }
}
