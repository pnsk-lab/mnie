export const MASTER_RECORD_SIZE = 180
export const OHLC_INTERVAL_US = 300_000_000

export interface BriskScheduleInfo {
  morning_session_pre_open_time: number
  morning_session_open_time: number
  morning_session_close_time: number
  afternoon_session_pre_open_time: number
  afternoon_session_open_time: number
  afternoon_session_pre_close_time: number
  afternoon_session_close_time: number
  sq_jump_interval: number
}

export interface BriskBootData {
  exceptional_sq?: Array<Record<string, unknown>>
  base_prices?: Array<Record<string, unknown>>
}

export interface BriskMasterIssue {
  issueId: number
  code: string
  tickType: number
  basePrice10: number
  limitUp10: number
  limitDown10: number
  lotSize: number
  issueType: number
  name: string
}

export interface BriskQuote {
  issueId: number
  code: string
  frame: number
  maxFrame: number
  /** Navigation availability using the BRiSK stock-view rules. */
  hasPreviousFrame: boolean
  hasNextFrame: boolean
  sourceTimeUs: number
  lastPrice10: number
  displayedLastPrice10: number
  isLastPricePredicted: boolean
  projectedQuoteFlag: number
  projectedQuoteSide: number
  projectedVolume: number
  projectedTurnover10: number
  openPrice10: number
  /** Session high and low from the latest OHLC, including for historical quote views. */
  highPrice10: number | null
  lowPrice10: number | null
  bidPrice10: number
  askPrice10: number
  indicativePrice10: number
  indicativeVolume: number
  indicativeTurnover10: number
  indicativeImbalanceSide: number
  closingIndicativePrice10: number
  closingIndicativeVolume: number
  closingIndicativeTurnover10: number
  closingIndicativeImbalanceSide: number
  closingSpecialFillPrice10: number
  closingSpecialFillSide: number
  quoteFlag: number
  quoteSide: number
  specialQuoteTimeUs: number
  indicativeOpenPrice10: number
  indicativeOpenVolume: number
  indicativeOpenImbalanceSide: number
  referencePrice10: number
  volume: number
  turnover10: number
  vwap10: number
  issueStatus: number
  isPreClosing: boolean
  isAfternoonClosing: boolean
}

export interface BriskBoardOrders {
  quantity: bigint
  orderCount: bigint
}

export interface BriskBoardRow {
  bid: BriskBoardOrders
  ask: BriskBoardOrders
  bidClose: BriskBoardOrders
  askClose: BriskBoardOrders
}

export interface BriskBoard {
  frame: number
  market: BriskBoardRow
  levels: Array<BriskBoardRow & { price10: number }>
}

export interface BriskOhlc {
  openPrice10: number
  highPrice10: number
  lowPrice10: number
  closePrice10: number
  turnover10: number
}

export interface BriskTrade {
  issueId: number
  code: string
  frame: number
  timeUs: number
  price10: number
  quantity: number
  side: number
}

export interface BriskDecoderCallbacks {
  send?: (bytes: Uint8Array) => void
  frameNumbers?: (frameNumbers: number[]) => void
  heartbeat?: (nanoseconds: bigint) => void
  issueAdded?: (issue: BriskMasterIssue) => void
  basePrice?: (issueIndex: number) => void
  authError?: () => void
  marketFinished?: () => void
}

const readUInt32LE = (data: Uint8Array, offset: number) =>
  ((data[offset] ?? 0) |
    ((data[offset + 1] ?? 0) << 8) |
    ((data[offset + 2] ?? 0) << 16) |
    ((data[offset + 3] ?? 0) << 24)) >>>
  0

export const parseMasterFile = (data: Uint8Array, count: number) => {
  const start = data.length - count * MASTER_RECORD_SIZE
  if (!(count > 0) || start < 0) {
    throw new Error(`master file of ${data.length} bytes cannot hold ${count} issues`)
  }
  const text = (record: Uint8Array, from: number, to: number) =>
    Buffer.from(record.subarray(from, to)).toString('latin1').trim()
  const names = new TextDecoder('shift_jis')
  const integer = (value: string) => (/^\d+$/.test(value) ? Number(value) : Number.NaN)
  return Array.from({ length: count }, (_, issueId) => {
    const record = data.subarray(
      start + MASTER_RECORD_SIZE * issueId,
      start + MASTER_RECORD_SIZE * (issueId + 1),
    )
    return {
      issueId,
      code: text(record, 50, 55),
      tickType: (readUInt32LE(record, 0) >>> 25) & 3,
      basePrice10: readUInt32LE(record, 4),
      limitUp10: readUInt32LE(record, 8),
      limitDown10: readUInt32LE(record, 12),
      lotSize: integer(text(record, 124, 139)),
      issueType: integer(text(record, 40, 44)),
      name: names
        .decode(record.subarray(74, 94))
        .trim()
        .replace(/^[ＧＹＲＩＰ]－/, ''),
    }
  })
}

export function scheduleOhlcCount(schedule: BriskScheduleInfo) {
  const intervals = [
    [schedule.morning_session_open_time, schedule.morning_session_close_time],
    [schedule.afternoon_session_open_time, schedule.afternoon_session_close_time],
  ] as const
  let count = 0
  for (const [open, close] of intervals) {
    if (!Number.isFinite(open) || !Number.isFinite(close) || open < 0 || close < open) {
      throw new Error('invalid BRiSK trading session interval')
    }
    count += Math.trunc((Math.trunc(close) - Math.trunc(open)) / OHLC_INTERVAL_US)
  }
  return count
}
