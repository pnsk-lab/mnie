// The low byte of the order book's current tick is sufficient to reconstruct every
// wire delta modulo 256. Higher bytes and the original field widths stay in their lanes.
const recentLimit = 8
const sides = 4

export class RecentTicks {
  private readonly counts = new Uint8Array(8192 * sides)
  private readonly prices = new Uint8Array(8192 * sides * recentLimit)

  // Hits keep their MTF rank. Number the unused deltas outward on both sides
  // of the most recently touched price on this side of this instrument's book.
  centerMiss(key: number, tick: number, code: number, restore: boolean) {
    const count = this.counts[key]!
    if (!count || code < count) return code
    const start = key * recentLimit
    const anchor = (this.prices[start]! - tick) & 255
    let origin = anchor
    for (let i = 0; i < count; i++) {
      if (((this.prices[start + i]! - tick) & 255) < anchor) origin--
    }
    const width = 256 - count
    const value = code - count
    if (restore) {
      const signed = value & 1 ? -((value + 1) >>> 1) : value >>> 1
      return count + ((origin + signed + width) % width)
    }
    const distance = (value - origin + width) % width
    return count + (distance * 2 < width ? distance * 2 : (width - distance) * 2 - 1)
  }

  transform(key: number, tick: number, input: number, restore: boolean) {
    const count = this.counts[key]!
    const start = key * recentLimit
    let rank = 0
    let delta = input
    let encoded = input

    if (restore && input < count) {
      rank = input
      delta = (this.prices[start + rank]! - tick) & 255
    } else if (restore) {
      // Select the (input - count)-th delta absent from the cache.
      const missing = input - count
      delta = missing
      for (;;) {
        let skipped = 0
        for (let i = 0; i < count; i++) {
          if (((this.prices[start + i]! - tick) & 255) <= delta) skipped++
        }
        if (delta === missing + skipped) break
        delta = missing + skipped
      }
      rank = count
    } else {
      let smaller = 0
      for (; rank < count; rank++) {
        const cached = (this.prices[start + rank]! - tick) & 255
        if (cached === delta) break
        if (cached < delta) smaller++
      }
      encoded = rank < count ? rank : count + delta - smaller
    }

    const keep = Math.min(rank, recentLimit - 1)
    for (let i = keep; i > 0; i--) this.prices[start + i] = this.prices[start + i - 1]!
    this.prices[start] = (tick + delta) & 255
    if (rank === count && count < recentLimit) this.counts[key] = count + 1
    return restore ? delta : encoded
  }
}

export function transformPriceColumns(
  shapes: Uint8Array,
  issues: Uint16Array,
  tradeSizes: Uint8Array,
  priceBytes: Uint8Array[],
  boardShapes: Uint8Array,
  tickBytes: Uint8Array,
  restore: boolean,
) {
  const recent = new RecentTicks()
  const tick = new Uint8Array(8192)
  const lastTrade = new Uint8Array(8192 * 7)
  const priceOffsets = new Uint32Array(7)
  let row = 0
  let trade = 0
  let board = 0
  let ticks = 0
  for (const shape of shapes) {
    if (!shape) continue
    const issue = issues[row++]
    if (issue === undefined) throw new Error('truncated BRiSK issue column')
    if (shape & 4) {
      const size = tradeSizes[trade++]
      if (size === undefined) throw new Error('truncated BRiSK trade size')
      let carry = 0
      // Subtract or add modulo the exact width, including seven-byte prices.
      for (let i = 0; i < (size & 7); i++) {
        const column = priceBytes[i]!
        const offset = priceOffsets[i]!
        const input = column[offset]
        if (input === undefined) throw new Error('truncated BRiSK price column')
        const at = issue * 7 + i
        const predicted = lastTrade[at]! + carry
        const value = restore ? input + predicted : input - predicted
        column[offset] = value & 255
        priceOffsets[i] = offset + 1
        lastTrade[at] = restore ? value & 255 : input
        carry = restore ? Number(value > 255) : Number(value < 0)
      }
    }
    if (!(shape & 8)) continue
    let first = true
    for (;;) {
      const flags = boardShapes[board++]
      if (flags === undefined || flags < 32) throw new Error('invalid BRiSK board shape')
      const prefixBytes = flags >>> 5
      const previous = tick[issue]!
      if (prefixBytes > 1) {
        const input = tickBytes[ticks]
        if (input === undefined) throw new Error('truncated BRiSK tick column')
        const side = flags & 2 ? 0 : flags & 4 ? 1 : flags & 8 ? 2 : 3
        const output = recent.transform(issue * sides + side, previous, input, restore)
        tickBytes[ticks++] = output
        tick[issue] = (previous + (restore ? output : input)) & 255
      } else if (!first) {
        tick[issue] = (previous + 1) & 255
      }
      if (flags & 1) break
      first = false
    }
  }
  if (
    row !== issues.length ||
    trade !== tradeSizes.length ||
    board !== boardShapes.length ||
    ticks !== tickBytes.length ||
    priceBytes.some((col, i) => col.length !== priceOffsets[i])
  ) {
    throw new Error('unused BRiSK price columns')
  }
}
