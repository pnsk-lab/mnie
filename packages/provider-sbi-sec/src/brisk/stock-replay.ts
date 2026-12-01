import { parseExceptionalSpecialQuote } from './special-quote'
import { snapshotPrices10 } from './tick-prices'
import { BriskBoardState } from './board-state'
import {
  OHLC_INTERVAL_US,
  type BriskBootData,
  type BriskMasterIssue,
  type BriskOhlc,
  type BriskScheduleInfo,
  type BriskTrade,
} from './protocol'
import {
  readSnapshotBoard,
  readSnapshotOhlc,
  readSnapshotQuote,
  readSnapshotSession,
  snapshotRecords,
  snapshotTrades,
  snapshotUpdates,
} from './snapshot'
import { BriskStockState } from './stock-state'
import { readStreamUpdateHeader, streamRecordLength } from './stream-records'

export class BriskStockReplay {
  private readonly candles = new Map<number, BriskOhlc[]>()
  private readonly stocks = new Map<number, BriskStockState>()
  private readonly history = new Map<
    number,
    {
      restore: () => BriskStockState
      snapshotFrame: number
      beforeSnapshot: { frame: number; bytes: Uint8Array }[]
      snapshotTrades: () => BriskTrade[]
      specialQuoteHistory: readonly bigint[]
      updates: Uint8Array[]
    }
  >()
  private readonly cursors: number[]
  private latestTimeUs = 0
  private closedIssues = 0
  marketFinished = false
  private pending = new Uint8Array(0)

  constructor(
    snapshot: Uint8Array,
    private readonly master: readonly BriskMasterIssue[],
    private readonly ohlcCount: number,
    initialFrames: readonly number[],
    private readonly issueIds?: ReadonlySet<number>,
    private readonly schedule?: BriskScheduleInfo,
    boot?: BriskBootData,
    private readonly retainQuoteHistory: boolean | ReadonlySet<string> = false,
  ) {
    this.cursors = Array.from(initialFrames)
    const exceptions = new Map(
      boot?.exceptional_sq?.map((record) => [
        String(record.issue_code),
        parseExceptionalSpecialQuote(record),
      ]),
    )
    for (const record of snapshotRecords(snapshot, snapshot.length)) {
      if (issueIds && !issueIds.has(record.issueId)) continue
      const issue = master[record.issueId]
      if (!issue || !record.state || !(record.flags & 2)) {
        throw new Error(`incomplete BRiSK snapshot for issue ${record.issueId}`)
      }
      const session = readSnapshotSession(snapshot, record, ohlcCount)
      const book = readSnapshotBoard(snapshot, session.payloadOffset, record.offset + record.length)
      const [referenceOverride] = snapshotPrices10(issue.tickType, 0, [record.state.referenceTick])
      const closing = session.referenceAfterMorningClose
      let afterMorningClose: { timeUs: number; untilFrame: number; price10: number } | undefined
      if (closing && schedule) {
        const [price10] = snapshotPrices10(issue.tickType, issue.basePrice10, [closing.tickDelta])
        if (price10 === undefined) throw new Error('missing BRiSK session reference price')
        afterMorningClose = {
          timeUs: schedule.morning_session_close_time,
          untilFrame: closing.untilFrame,
          price10,
        }
      }
      const state = record.state
      const restore = () =>
        new BriskStockState(
          issue,
          readSnapshotQuote(state, issue),
          new BriskBoardState(book, state.boardTick, issue.lotSize),
          referenceOverride,
          afterMorningClose,
          schedule,
          session.specialQuote && {
            active: session.specialQuote.active,
            price10: session.specialQuote.price10,
            lastActivationUs: session.specialQuote.history.at(-1),
          },
          exceptions.get(issue.code),
          session.morningSession?.openingFrame,
        )
      const stock = restore()
      this.stocks.set(record.issueId, stock)
      this.candles.set(record.issueId, readSnapshotOhlc(snapshot, record, ohlcCount, issue))
      if (stock.timeUs === schedule?.afternoon_session_close_time) {
        this.closedIssues += 1
        this.marketFinished = true
      }
      if (this.retainsHistory(issue.code)) {
        this.history.set(record.issueId, {
          restore,
          snapshotFrame: stock.frame,
          beforeSnapshot: snapshotUpdates(snapshot, record, book.nextOffset),
          snapshotTrades: () => [...snapshotTrades(snapshot, record, ohlcCount, issue)],
          specialQuoteHistory: session.specialQuote?.history ?? [],
          updates: [],
        })
      }
    }
  }

  private retainsHistory(code: string) {
    return typeof this.retainQuoteHistory === 'boolean'
      ? this.retainQuoteHistory
      : this.retainQuoteHistory.has(code)
  }

  addIssue(issue: BriskMasterIssue, frame = 0) {
    const empty = Array<bigint>(15).fill(0n)
    const restore = () =>
      new BriskStockState(
        issue,
        {
          frame: 0,
          sourceTimeUs: 25_200_000_000,
          lastPrice10: 0,
          openPrice10: 0,
          bidPrice10: 0,
          askPrice10: 0,
          volume: 0,
          turnover10: 0,
          quoteFlag: 0,
          quoteSide: 0,
          issueStatus: 0,
          indicativePrice10: 0,
          indicativeVolume: 0,
          indicativeImbalanceSide: 1,
        },
        new BriskBoardState(
          { startOffset: 0, nextOffset: 0, firstTick: 0, span: 0, market: empty, levels: [] },
          0,
          issue.lotSize,
        ),
        0,
        undefined,
        this.schedule,
      )
    this.stocks.set(issue.issueId, restore())
    this.cursors[issue.issueId] = frame
    this.candles.set(
      issue.issueId,
      Array.from({ length: this.ohlcCount }, () => ({
        openPrice10: 0,
        highPrice10: 0,
        lowPrice10: 0,
        closePrice10: 0,
        turnover10: 0,
      })),
    )
    if (this.retainsHistory(issue.code)) {
      this.history.set(issue.issueId, {
        restore,
        snapshotFrame: 0,
        beforeSnapshot: [],
        snapshotTrades: () => [],
        specialQuoteHistory: [],
        updates: [],
      })
    }
  }

  ohlc(issueId: number): BriskOhlc[] {
    const candles = this.candles.get(issueId)
    if (!candles) throw new Error(`missing BRiSK OHLC for issue ${issueId}`)
    return candles.map((candle) => ({ ...candle }))
  }

  private updateOhlc(trade: BriskTrade) {
    const schedule = this.schedule
    if (!schedule) return
    const interval = OHLC_INTERVAL_US
    const morningOpen = schedule.morning_session_open_time
    const morningClose = schedule.morning_session_close_time
    const afternoonOpen = schedule.afternoon_session_open_time
    const time = trade.timeUs
    const morningCount = Math.trunc((morningClose - morningOpen) / interval)
    let index = 0
    if (time > schedule.afternoon_session_close_time) return
    if (time > morningClose) {
      index = morningCount + Math.max(0, Math.ceil((time - afternoonOpen) / interval) - 1)
    } else if (time > morningOpen) {
      index = Math.ceil((time - morningOpen) / interval) - 1
    }
    const candle = this.candles.get(trade.issueId)?.[index]
    if (!candle) return
    const { price10, quantity } = trade
    candle.openPrice10 ||= price10
    candle.highPrice10 = Math.max(candle.highPrice10, price10)
    if (!candle.lowPrice10 || price10 < candle.lowPrice10) candle.lowPrice10 = price10
    candle.closePrice10 = price10
    candle.turnover10 += quantity * price10
  }

  orderBook(issueId: number, frame?: number) {
    return this.stockAt(issueId, frame).stock.orderBook()
  }

  quote(issueId: number, frame?: number) {
    const { stock, maxFrame } = this.stockAt(issueId, frame)
    let highPrice10: number | null = null
    let lowPrice10: number | null = null
    for (const candle of this.candles.get(issueId) ?? []) {
      if (candle.highPrice10 && (highPrice10 === null || candle.highPrice10 > highPrice10)) {
        highPrice10 = candle.highPrice10
      }
      if (candle.lowPrice10 && (lowPrice10 === null || candle.lowPrice10 < lowPrice10)) {
        lowPrice10 = candle.lowPrice10
      }
    }
    const history = this.history.get(issueId)
    const earliestFrame = history ? history.snapshotFrame - history.beforeSnapshot.length : maxFrame
    return {
      ...stock.quote(),
      maxFrame,
      highPrice10,
      lowPrice10,
      hasPreviousFrame:
        !!history && (stock.frame === 1 ? earliestFrame === 0 : stock.frame - 2 >= earliestFrame),
      hasNextFrame: stock.frame < maxFrame,
    }
  }

  private stockAt(issueId: number, frame?: number) {
    const stock = this.stocks.get(issueId)
    if (!stock) throw new Error(`missing BRiSK replay state for issue ${issueId}`)
    if (frame === undefined || frame === stock.frame) return { stock, maxFrame: stock.frame }
    const history = this.history.get(issueId)
    if (!history) throw new Error('BRiSK quote history was not enabled')
    if (
      !Number.isInteger(frame) ||
      frame < history.snapshotFrame - history.beforeSnapshot.length ||
      frame > stock.frame
    ) {
      throw new Error(`BRiSK frame ${frame} is unavailable for issue ${issueId}`)
    }
    const historical = history.restore()
    if (frame < history.snapshotFrame) {
      const trades = history.snapshotTrades()
      for (let i = history.beforeSnapshot.length - 1; i >= 0; i -= 1) {
        const update = history.beforeSnapshot[i]
        if (!update || update.frame < frame) break
        historical.rewind(update.bytes, trades, history.specialQuoteHistory)
      }
    } else {
      for (const update of history.updates.slice(0, frame - history.snapshotFrame)) {
        historical.apply(update)
      }
    }
    return { stock: historical, maxFrame: stock.frame }
  }

  get sessionDone() {
    return this.closedIssues === this.stocks.size
  }

  time() {
    return this.latestTimeUs
  }

  catchUp(data: Uint8Array, applyControl: (record: Uint8Array) => void) {
    const remaining = new Map<number, number>()
    for (const [issueId, stock] of this.stocks) {
      const cursor = this.cursors[issueId]
      if (cursor === undefined) throw new Error(`missing BRiSK stream frame for issue ${issueId}`)
      remaining.set(issueId, Math.max(0, cursor - stock.frame))
    }
    for (let offset = 0; offset < data.length; ) {
      const length = streamRecordLength(data, offset)
      if (length === undefined) throw new Error('incomplete BRiSK catch-up record')
      if ((data[offset] ?? 0) & 1) {
        const { issueId } = readStreamUpdateHeader(data.subarray(offset, offset + length))
        const count = remaining.get(issueId)
        if (count !== undefined) {
          if (count === 0)
            throw new Error(`BRiSK replay catch-up has unexpected frame for issue ${issueId}`)
          remaining.set(issueId, count - 1)
        } else if (!this.master[issueId] || !this.issueIds || this.issueIds.has(issueId)) {
          throw new Error(`BRiSK update for unknown issue ${issueId}`)
        }
      }
      offset += length
    }
    for (const [issueId, count] of remaining) {
      if (count !== 0)
        throw new Error(`BRiSK replay catch-up has unexpected frame for issue ${issueId}`)
    }
    return this.apply(data, false, applyControl)
  }

  feed(data: Uint8Array) {
    if (this.pending.length) {
      const combined = new Uint8Array(this.pending.length + data.length)
      combined.set(this.pending)
      combined.set(data, this.pending.length)
      data = combined
    }
    this.pending = new Uint8Array(0)
    return this.apply(data, true)
  }

  private apply(data: Uint8Array, live: boolean, applyControl?: (record: Uint8Array) => void) {
    const trades: BriskTrade[] = []
    const changed = new Set<number>()
    for (let offset = 0; offset < data.length; ) {
      const length = streamRecordLength(data, offset)
      if (length === undefined) {
        if (!live) throw new Error('incomplete BRiSK catch-up record')
        this.pending = Uint8Array.from(data.subarray(offset))
        break
      }
      const record = data.subarray(offset, offset + length)
      offset += length
      if (!((record[0] ?? 0) & 1)) {
        applyControl?.(record)
        continue
      }

      const { issueId } = readStreamUpdateHeader(record)
      const stock = this.stocks.get(issueId)
      if (!stock) {
        if (this.master[issueId] && this.issueIds && !this.issueIds.has(issueId)) continue
        throw new Error(`BRiSK update for unknown issue ${issueId}`)
      }
      if (live) {
        const cursor = this.cursors[issueId]
        if (cursor === undefined) throw new Error(`missing BRiSK stream frame for issue ${issueId}`)
        const current = stock.frame
        if (cursor > current) throw new Error(`gap in BRiSK replay for issue ${issueId}`)
        this.cursors[issueId] = (cursor + 1) >>> 0
        if (cursor < current) continue
      }
      const closeTime = this.schedule?.afternoon_session_close_time
      const wasClosed = stock.timeUs === closeTime
      const trade = stock.apply(record)
      if (stock.timeUs === closeTime) {
        if (!wasClosed) this.closedIssues += 1
        this.marketFinished = true
      } else if (wasClosed) {
        this.closedIssues -= 1
      }
      this.history.get(issueId)?.updates.push(record.slice())
      this.latestTimeUs = Math.max(this.latestTimeUs, stock.timeUs)
      if (trade) {
        this.updateOhlc(trade)
        trades.push(trade)
      }
      changed.add(issueId)
    }
    return { changed, trades }
  }
}
