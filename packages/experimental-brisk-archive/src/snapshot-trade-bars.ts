import type { BriskScheduleInfo } from '@mnie/provider-sbi-sec/brisk'

const interval = 300_000_000
const fields = 6
// Index 5 accumulates tick × lots for predicting turnover.
const priceSteps = [10, 1, 5, 50, 100, 500, 1000, 5000, 10000, 50000, 100000]

function signedTick(wire: number) {
  const magnitude = Math.floor(wire / 128) * 64 + (wire & 63)
  return wire & 64 ? -magnitude : magnitude
}

export class SnapshotTradeBars {
  private readonly bars: Float64Array
  private readonly morningCount: number
  private tick = 0
  private time = 0
  private baseTick: number | undefined

  constructor(
    count: number,
    private readonly schedule: BriskScheduleInfo,
    private readonly openWire: number,
  ) {
    this.bars = new Float64Array(fields * count)
    this.morningCount = Math.trunc(
      (schedule.morning_session_close_time - schedule.morning_session_open_time) / interval,
    )
  }

  add(price: number, lots: number, timeDelta: number) {
    this.tick += signedTick(price)
    this.time += timeDelta
    this.baseTick ??= this.tick - signedTick(this.openWire)
    const morning = this.time <= this.schedule.morning_session_close_time
    const start = morning
      ? this.schedule.morning_session_open_time
      : this.schedule.afternoon_session_open_time
    const bar =
      (morning ? 0 : this.morningCount) + Math.max(0, Math.ceil((this.time - start) / interval) - 1)
    const p = bar * fields
    if (p < 0 || p >= this.bars.length || this.time > this.schedule.afternoon_session_close_time)
      return
    if (!this.bars[p]) this.bars[p] = this.tick
    this.bars[p + 1] = Math.max(this.tick, this.bars[p + 1]!)
    if (!this.bars[p + 2] || this.tick < this.bars[p + 2]!) this.bars[p + 2] = this.tick
    this.bars[p + 3] = this.tick
    this.bars[p + 4]! += lots
    this.bars[p + 5]! += lots * this.tick
  }

  // Both paths visit the OHLC bytes after the trade tape for this instrument. XOR
  // changes payload bits only. Width, negative zero and overlong integers survive.
  transform(data: Uint8Array, offset: number, closeOnly: boolean, restore: boolean) {
    let step = 10,
      intercept = 0,
      lastVolume = 0,
      lastTicks = 0,
      lastTurnover = 0
    for (let p = 0; p < this.bars.length; p += fields) {
      const lots = this.bars[p + 4]!
      const tickLots = this.bars[p + 5]!
      for (let j = 0; j < (closeOnly ? 1 : fields); j++) {
        const price = j < 4
        let predicted = price ? this.bars[p + (closeOnly ? 3 : j)]! - this.baseTick! : lots
        if (j === 5) predicted = lastVolume ? tickLots * step + lots * intercept : 0
        let magnitude =
          Number.isSafeInteger(predicted) && (price || predicted >= 0) ? Math.abs(predicted) : 0
        let turnover = 0,
          place = 1
        for (let k = 0; ; k++) {
          const octet = data[offset]!
          const radix = price && k === 0 ? 64 : 128
          const sign = radix === 64 && predicted < 0 ? 64 : 0
          const transformed = octet ^ ((magnitude % radix) + sign)
          data[offset++] = transformed
          if (j === 5) {
            turnover += ((restore ? transformed : octet) & 127) * place
            place *= 128
          }
          if (!(octet & 128)) break
          magnitude = Math.floor(magnitude / radix)
        }
        if (j !== 5 || !lots || !Number.isSafeInteger(turnover) || !Number.isSafeInteger(tickLots))
          continue
        // Across a price band, price(tick) = step × tick + intercept. Fit that
        // relationship from previously restored turnover instead of storing a price table.
        if (lastVolume && predicted !== turnover) {
          let bestError = Infinity
          for (const slope of priceSteps) {
            const origin = Math.round((lastTurnover - slope * lastTicks) / lastVolume)
            const error = Math.abs(turnover - (slope * tickLots + lots * origin))
            if (error < bestError) {
              bestError = error
              step = slope
            }
          }
        }
        intercept = Math.round((turnover - step * tickLots) / lots)
        lastVolume = lots
        lastTicks = tickLots
        lastTurnover = turnover
      }
    }
  }
}
