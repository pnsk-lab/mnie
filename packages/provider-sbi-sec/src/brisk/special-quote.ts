import type { BriskScheduleInfo } from './protocol'
import { price10ToTick, roundUpPrice10, snapshotPrices10 } from './tick-prices'

const widths = [
  [2000, 50],
  [5000, 80],
  [7000, 100],
  [10000, 150],
  [15000, 300],
  [20000, 400],
  [30000, 500],
  [50000, 700],
  [70000, 1000],
  [100000, 1500],
  [150000, 3000],
  [200000, 4000],
  [300000, 5000],
  [500000, 7000],
  [700000, 10000],
  [1000000, 15000],
  [1500000, 30000],
  [2000000, 40000],
  [3000000, 50000],
  [5000000, 70000],
  [7000000, 100000],
  [10000000, 150000],
  [15000000, 300000],
  [20000000, 400000],
  [30000000, 500000],
  [50000000, 700000],
  [70000000, 1000000],
  [100000000, 1500000],
  [150000000, 3000000],
  [200000000, 4000000],
  [300000000, 5000000],
  [500000000, 7000000],
  [0xffffffff, 10000000],
] as const

export function renewalWidth10(price10: number) {
  return widths.find(([ceiling]) => price10 < ceiling)?.[1] ?? 0
}

export interface ExceptionalSpecialQuote {
  side: 'buy' | 'sell'
  width10: number
  seconds: number
  down10: number
  up10: number
}

export function parseExceptionalSpecialQuote(
  record: Record<string, unknown>,
): ExceptionalSpecialQuote {
  return {
    side: record.buy_sell === 'B' ? 'buy' : 'sell',
    width10: 10 * Number(record.jump_range),
    seconds: Number(record.jump_sec),
    down10: 10 * Number(record.quote_limit_down),
    up10: 10 * Number(record.quote_limit_up),
  }
}

export function specialQuoteTime({
  active,
  quotePrice10,
  lastActivationUs,
  lastPrice10,
  indicativePrice10,
  bidPrice10,
  askPrice10,
  board,
  master,
  schedule,
  exceptional,
}: {
  active: number
  quotePrice10: number
  lastActivationUs: bigint | undefined
  lastPrice10: number
  indicativePrice10: number
  bidPrice10: number
  askPrice10: number
  board: { market: readonly bigint[]; levels: ReadonlyMap<number, readonly bigint[]> }
  master: { tickType: number; limitDown10: number; limitUp10: number }
  schedule: BriskScheduleInfo
  exceptional?: ExceptionalSpecialQuote
}) {
  if (!active || lastActivationUs === undefined) return 0
  const width = renewalWidth10(quotePrice10)
  const tick = (price: number) => price10ToTick(master.tickType, price)
  const price = (tickIndex: number) => {
    const [value] = snapshotPrices10(master.tickType, 0, [tickIndex])
    if (value === undefined) throw new Error('missing BRiSK special quote price')
    return value
  }
  const interval = BigInt(Math.trunc(schedule.sq_jump_interval * 1e6))
  const inSession = (candidate: bigint, open: number, close: number) =>
    candidate > BigInt(Math.trunc(open)) && candidate < BigInt(Math.trunc(close))

  let competingPrice = indicativePrice10
  if (competingPrice) {
    const upper = quotePrice10 + width
    const roundedUpper = roundUpPrice10(master.tickType, upper)
    if (competingPrice >= Math.max(0, quotePrice10 - width) && competingPrice <= roundedUpper) {
      const time = lastActivationUs + interval
      return inSession(
        time,
        schedule.morning_session_open_time,
        schedule.morning_session_close_time,
      ) ||
        inSession(time, schedule.afternoon_session_open_time, schedule.afternoon_session_close_time)
        ? Number(time)
        : 0
    }
  } else {
    const buy = active === 1
    const field = buy ? 10 : 3
    const edge = buy ? master.limitUp10 : master.limitDown10
    const best = buy ? bidPrice10 : askPrice10
    if ((board.market[field] ?? 0n) > 0n && edge !== best) {
      competingPrice = edge
    } else {
      const first = buy ? tick(best) + 1 : tick(edge)
      const end = buy ? tick(edge) : tick(best) - 1
      let firstMatch: number | undefined
      for (const [level, row] of board.levels) {
        if (level < first || level > end || !row[field]) continue
        if (firstMatch === undefined || firstMatch > level) firstMatch = level
      }
      if (firstMatch === undefined) return 0
      competingPrice = price(firstMatch)
    }
  }

  let time = lastActivationUs + interval
  if (exceptional && !lastPrice10) {
    if (quotePrice10 === exceptional.down10 || quotePrice10 === exceptional.up10) return 0
    const difference =
      exceptional.side === 'buy' ? competingPrice - quotePrice10 : quotePrice10 - competingPrice
    const threshold = indicativePrice10 ? exceptional.width10 : width
    if (difference > threshold && (!indicativePrice10 || exceptional.width10 > width)) {
      time = lastActivationUs + BigInt(Math.trunc(exceptional.seconds * 1e6))
    }
  }
  return inSession(time, schedule.morning_session_open_time, schedule.morning_session_close_time) ||
    inSession(time, schedule.afternoon_session_open_time, schedule.afternoon_session_pre_close_time)
    ? Number(time)
    : 0
}
