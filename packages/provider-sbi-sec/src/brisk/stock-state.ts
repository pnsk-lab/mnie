import { type ExceptionalSpecialQuote, renewalWidth10, specialQuoteTime } from './special-quote'
import { auctionQuotes, closingSpecialFill, indicativeAuction } from './auction'
import { BriskBoardState } from './board-state'
import type {
  BriskBoard,
  BriskMasterIssue,
  BriskQuote,
  BriskScheduleInfo,
  BriskTrade,
} from './protocol'
import type { readSnapshotQuote } from './snapshot'
import { readStreamUpdate } from './stream-records'
import { price10ToTick, roundPrice10, roundUpPrice10, snapshotPrices10 } from './tick-prices'

export class BriskStockState {
  private state: ReturnType<typeof readSnapshotQuote>
  private referenceOverride10: number
  private readonly afterMorningClose?: { timeUs: number; untilFrame: number; price10: number }
  private special: { active: number; price10: number; lastActivationUs: bigint | undefined }

  constructor(
    private readonly master: BriskMasterIssue,
    snapshot: ReturnType<typeof readSnapshotQuote>,
    private readonly board: BriskBoardState,
    referenceOverride10 = 0,
    afterMorningClose?: { timeUs: number; untilFrame: number; price10: number },
    private readonly schedule?: BriskScheduleInfo,
    special: BriskStockState['special'] = { active: 0, price10: 0, lastActivationUs: undefined },
    private readonly exceptional?: ExceptionalSpecialQuote,
    private morningOpeningFrame = -1,
  ) {
    this.state = { ...snapshot }
    if (afterMorningClose) {
      this.afterMorningClose = { ...afterMorningClose }
    } else if (schedule) {
      this.afterMorningClose = {
        timeUs: schedule.morning_session_close_time,
        untilFrame: -1,
        price10: 0,
      }
    }
    this.referenceOverride10 = referenceOverride10
    this.special = special
  }

  get frame() {
    return this.state.frame
  }

  get timeUs() {
    return this.state.sourceTimeUs
  }

  orderBook(): BriskBoard {
    const { market, levels } = this.board.rows()
    const prices = snapshotPrices10(
      this.master.tickType,
      0,
      levels.map(({ tick }) => tick),
    )
    return {
      frame: this.frame,
      market,
      levels: levels.map(({ row }, index) => {
        const price10 = prices[index]
        if (price10 === undefined) throw new Error('missing BRiSK board price')
        return { price10, ...row }
      }),
    }
  }

  private displayedLastPrice10() {
    const { quoteFlag, quoteSide, lastPrice10, askPrice10, bidPrice10, frame, sourceTimeUs } =
      this.state
    if ((quoteFlag & ~1) !== 2) return lastPrice10
    if (this.referenceOverride10) return this.referenceOverride10
    const close = this.afterMorningClose
    if (close && sourceTimeUs > close.timeUs && frame < close.untilFrame >>> 0) return close.price10
    return quoteSide === 1 ? askPrice10 : bidPrice10
  }

  private openingPrediction() {
    const close = this.afterMorningClose
    const afternoon = close && this.state.sourceTimeUs > close.timeUs
    const cutoff = afternoon ? close.untilFrame : this.morningOpeningFrame
    if (this.frame >= cutoff >>> 0) return undefined
    const reference = afternoon ? close.price10 : this.master.basePrice10
    if (!reference) return undefined
    const { tickType, limitDown10, limitUp10 } = this.master
    const tick = (price10: number) => price10ToTick(tickType, price10)
    const result = indicativeAuction(
      this.board,
      tick(reference),
      tick(limitDown10),
      tick(limitUp10),
      false,
      true,
    )
    const width = renewalWidth10(reference)
    const upper = reference + width
    const [price10] = snapshotPrices10(tickType, 0, [result.tick])
    if (price10 === undefined) throw new Error('missing BRiSK opening prediction price')
    const roundedUpper = roundUpPrice10(tickType, upper)
    const exceptional = this.state.lastPrice10 === 0 ? this.exceptional : undefined
    let exceptionalBoundary: number | undefined
    if (result.tick && exceptional?.side === 'buy') {
      const upper = reference + exceptional.width10
      const boundary = roundUpPrice10(tickType, upper)
      if (price10 > boundary) exceptionalBoundary = boundary
    } else if (
      result.tick &&
      exceptional?.side === 'sell' &&
      price10 < reference - exceptional.width10
    ) {
      exceptionalBoundary = Math.max(1, reference - exceptional.width10)
    }
    const lower = Math.max(0, reference - width)
    let prediction: number
    let specialSide: number | undefined
    if (exceptionalBoundary !== undefined) {
      prediction = exceptionalBoundary
      specialSide = 0
    } else if (result.tick) {
      prediction = Math.max(lower, Math.min(roundedUpper, price10))
      if (price10 < lower) specialSide = 1
      else if (price10 > roundedUpper) specialSide = 0
      else if (result.uncrossed && this.state.quoteFlag !== 2) {
        specialSide = price10 < limitUp10 ? 1 : 0
      }
    } else {
      const { bidPrice10, askPrice10 } = this.state
      const unopenedAfternoon = afternoon && close.untilFrame === -1 && !this.state.lastPrice10
      if (roundedUpper < bidPrice10 && (askPrice10 <= reference || unopenedAfternoon)) {
        prediction = Math.min(roundedUpper, limitUp10)
        specialSide = 0
      } else if ((!bidPrice10 || bidPrice10 < reference) && askPrice10 > 0 && askPrice10 < lower) {
        prediction = Math.max(lower, limitDown10)
        specialSide = 1
      } else {
        return undefined
      }
    }
    return {
      price10:
        (specialSide !== undefined || this.state.quoteFlag === 2) && !afternoon && this.exceptional
          ? reference
          : prediction,
      quoteFlag: specialSide !== undefined ? 2 : this.state.quoteFlag,
      quoteSide: specialSide ?? this.state.quoteSide,
      executableVolume:
        specialSide === undefined && !result.uncrossed && this.state.quoteFlag === 0
          ? Number(result.volume)
          : 0,
    }
  }

  quote(): Omit<BriskQuote, 'highPrice10' | 'lowPrice10' | 'hasPreviousFrame' | 'hasNextFrame'> {
    const state = this.state
    const close = this.afterMorningClose
    const pastClose = close !== undefined && state.sourceTimeUs > close.timeUs
    let referencePrice10 = this.referenceOverride10
    if (!referencePrice10) {
      if (pastClose && state.frame < close.untilFrame >>> 0) {
        referencePrice10 = close.price10
      } else if ((state.quoteFlag & ~1) === 2) {
        referencePrice10 = this.displayedLastPrice10()
      } else {
        referencePrice10 = state.lastPrice10 || this.master.basePrice10
      }
    }
    const auction = auctionQuotes(this.board, this.master, referencePrice10, pastClose)
    const time = this.schedule
      ? specialQuoteTime({
          ...state,
          indicativePrice10: auction.indicativePrice10,
          active: this.special.active,
          quotePrice10: this.special.price10,
          lastActivationUs: this.special.lastActivationUs,
          board: this.board,
          master: this.master,
          schedule: this.schedule,
          exceptional: this.exceptional,
        })
      : 0
    const { outsideRenewalRange, specialFillVolume, ...specialFill } = closingSpecialFill(
      this.board,
      this.master,
      referencePrice10,
      auction.closingIndicativePrice10,
      state.issueStatus === 6,
      pastClose,
    )
    const closingPrice = outsideRenewalRange
      ? specialFill.closingSpecialFillPrice10
      : auction.closingIndicativePrice10
    const prediction =
      this.openingPrediction() ??
      (pastClose && state.frame >= close.untilFrame >>> 0 && state.issueStatus === 6 && closingPrice
        ? {
            price10: closingPrice,
            executableVolume: outsideRenewalRange
              ? specialFillVolume
              : auction.closingIndicativeVolume,
            quoteFlag: state.quoteFlag,
            quoteSide: state.quoteSide,
          }
        : undefined)
    return {
      issueId: this.master.issueId,
      code: this.master.code,
      ...state,
      maxFrame: state.frame,
      displayedLastPrice10: prediction?.price10 ?? this.displayedLastPrice10(),
      projectedVolume: state.volume + (prediction?.executableVolume ?? 0),
      projectedTurnover10:
        state.turnover10 + (prediction ? prediction.executableVolume * prediction.price10 : 0),
      isLastPricePredicted: prediction !== undefined,
      projectedQuoteFlag: prediction?.quoteFlag ?? state.quoteFlag,
      projectedQuoteSide: prediction?.quoteSide ?? state.quoteSide,
      vwap10: state.volume
        ? roundPrice10(this.master.tickType, state.turnover10 / state.volume)
        : 0,
      isPreClosing: state.issueStatus === 6,
      isAfternoonClosing: state.issueStatus === 7,
      ...auction,
      ...specialFill,
      indicativeTurnover10: auction.indicativePrice10 * auction.indicativeVolume,
      closingIndicativeTurnover10:
        auction.closingIndicativePrice10 * auction.closingIndicativeVolume,
      referencePrice10,
      specialQuoteTimeUs: time,
    }
  }

  rewind(record: Uint8Array, trades: BriskTrade[], specialQuoteHistory: readonly bigint[]) {
    const update = readStreamUpdate(record)
    const state = this.state
    const close = this.afterMorningClose
    if (close && close.untilFrame === state.frame) close.untilFrame = -1
    if (close && state.sourceTimeUs === close.timeUs) close.price10 = 0
    if (this.morningOpeningFrame === state.frame) this.morningOpeningFrame = -1
    state.frame -= 1
    state.sourceTimeUs -= update.timeDeltaUs
    if (update.status) {
      state.issueStatus = (state.issueStatus - update.status.issueStatusDelta) & 7
      this.referenceOverride10 = (this.referenceOverride10 - update.status.valueDelta) >>> 0
    }
    if (update.trade) {
      const [price10] = snapshotPrices10(this.master.tickType, 0, [update.trade.priceTick])
      if (price10 === undefined) throw new Error('missing BRiSK trade price')
      const quantity = Number(update.trade.quantityLots * BigInt(this.master.lotSize))
      trades.pop()
      state.lastPrice10 = trades.at(-1)?.price10 ?? 0
      if (!trades.length) state.openPrice10 = 0
      state.volume -= quantity
      state.turnover10 -= quantity * price10
    }
    this.board.apply(record, update.boardOffset, true)
    const { bid, ask } = this.board.bestTicks()
    const [bidPrice10, askPrice10] = snapshotPrices10(this.master.tickType, 0, [bid, ask])
    if (bidPrice10 === undefined || askPrice10 === undefined) {
      throw new Error('missing BRiSK board price')
    }
    const marker = this.board.quoteMarker()
    Object.assign(state, { bidPrice10, askPrice10, ...marker })
    this.special =
      marker.quoteFlag === 2
        ? {
            active: marker.quoteSide ? 2 : 1,
            price10: marker.quoteSide ? askPrice10 : bidPrice10,
            lastActivationUs: specialQuoteHistory.findLast((time) => time <= state.sourceTimeUs),
          }
        : { active: 0, price10: 0, lastActivationUs: undefined }
  }

  apply(record: Uint8Array): BriskTrade | undefined {
    const update = readStreamUpdate(record)
    if (update.issueId !== this.master.issueId) {
      throw new Error(`BRiSK update for issue ${update.issueId} cannot update ${this.master.code}`)
    }
    const frame = (this.state.frame + 1) >>> 0
    const sourceTimeUs = this.state.sourceTimeUs + update.timeDeltaUs
    let trade: BriskTrade | undefined
    if (update.trade) {
      const [price10] = snapshotPrices10(this.master.tickType, 0, [update.trade.priceTick])
      if (price10 === undefined) throw new Error('missing BRiSK trade price')
      const quantity = Number(update.trade.quantityLots * BigInt(this.master.lotSize))
      const { bidPrice10, askPrice10 } = this.state
      let side = 0
      if (bidPrice10 !== askPrice10) {
        if (price10 >= askPrice10) side = 1
        else if (price10 <= bidPrice10) side = 2
      }
      trade = {
        issueId: this.master.issueId,
        code: this.master.code,
        frame,
        timeUs: sourceTimeUs,
        price10,
        quantity,
        side,
      }
    }

    if (update.status) {
      this.referenceOverride10 = (this.referenceOverride10 + update.status.valueDelta) >>> 0
    }
    this.board.apply(record, update.boardOffset)
    const { bid, ask } = this.board.bestTicks()
    const [bidPrice10, askPrice10] = snapshotPrices10(this.master.tickType, 0, [bid, ask])
    if (bidPrice10 === undefined || askPrice10 === undefined) {
      throw new Error('missing BRiSK board price')
    }
    const marker = this.board.quoteMarker()
    const state = { ...this.state, frame, sourceTimeUs, bidPrice10, askPrice10, ...marker }
    if (marker.quoteFlag !== 2) {
      this.special = { active: 0, price10: 0, lastActivationUs: undefined }
    } else {
      const active = marker.quoteSide ? 2 : 1
      const price10 = marker.quoteSide ? askPrice10 : bidPrice10
      if (active !== this.special.active || price10 !== this.special.price10) {
        this.special = { active, price10, lastActivationUs: BigInt(sourceTimeUs) }
      }
    }
    state.issueStatus = (state.issueStatus + (update.status?.issueStatusDelta ?? 0)) & 7
    if (trade) {
      state.lastPrice10 = trade.price10
      if (!state.openPrice10) state.openPrice10 = trade.price10
      state.volume += trade.quantity
      state.turnover10 += trade.quantity * trade.price10
    }
    const close = this.afterMorningClose
    const morningCloseUs = this.schedule?.morning_session_close_time ?? close?.timeUs
    if (
      this.morningOpeningFrame === -1 &&
      morningCloseUs !== undefined &&
      sourceTimeUs <= morningCloseUs &&
      (state.lastPrice10 || (state.quoteFlag & ~1) === 2)
    ) {
      this.morningOpeningFrame = frame
    }
    if (close && sourceTimeUs === close.timeUs) {
      close.price10 =
        this.referenceOverride10 ||
        ((state.quoteFlag & ~1) === 2
          ? state.quoteSide === 1
            ? state.askPrice10
            : state.bidPrice10
          : state.lastPrice10 || this.master.basePrice10)
    }
    if (
      close &&
      close.untilFrame === -1 &&
      sourceTimeUs > close.timeUs &&
      state.issueStatus === 5 &&
      (trade || (state.quoteFlag & ~1) === 2)
    ) {
      close.untilFrame = frame
    }
    this.state = state
    return trade
  }
}
