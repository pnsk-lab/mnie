import { BriskWireStream } from './compression'
import {
  MASTER_RECORD_SIZE,
  parseMasterFile,
  scheduleOhlcCount,
  type BriskBootData,
  type BriskDecoderCallbacks,
  type BriskScheduleInfo,
  type BriskTrade,
} from './protocol'
import { snapshotRecords, snapshotTrades } from './snapshot'
import { BriskStockReplay } from './stock-replay'
import { BriskStreamControls, readStreamUpdateHeader, streamRecordLength } from './stream-records'

export class BriskNativeDecoder {
  readonly master
  initialFrames: number[] | null = null

  private readonly ohlcCount: number
  private readonly wire = new BriskWireStream()
  private readonly controls = new BriskStreamControls()
  private readonly snapshotFrames: number[] = []
  private queued: Uint8Array[] = []
  private replay?: BriskStockReplay
  private live = false
  private marketFinishedNotified = false
  private marketTimeUs = 0
  private readonly updates = new Set<number>()
  private pendingTrades: BriskTrade[] = []

  constructor(
    master: Uint8Array,
    private snapshot: Uint8Array,
    protocolVersion: number,
    private readonly schedule: BriskScheduleInfo,
    private readonly boot: BriskBootData,
    private readonly callbacks: BriskDecoderCallbacks,
    private readonly retainQuoteHistory: boolean | ReadonlySet<string> = false,
  ) {
    if (protocolVersion !== 18000) {
      throw new Error(`BRiSK protocol ${protocolVersion} is not supported`)
    }
    const count = master.length / MASTER_RECORD_SIZE
    if (!Number.isInteger(count) || count < 1) throw new Error('invalid BRiSK master file size')
    this.master = parseMasterFile(master, count)
    this.ohlcCount = scheduleOhlcCount(schedule)
    const codes = new Map(this.master.map((issue) => [issue.code, issue]))
    for (const change of boot.base_prices ?? []) {
      const issue = codes.get(String(change.issue_code))
      if (!issue) throw new Error(`unknown BRiSK boot price issue ${String(change.issue_code)}`)
      issue.limitDown10 = Number(change.limit_down10)
      issue.limitUp10 = Number(change.limit_up10)
    }
    for (const record of snapshotRecords(snapshot, snapshot.length)) {
      this.snapshotFrames.push(record.state?.frame ?? 0)
      this.marketTimeUs = Math.max(this.marketTimeUs, Number(record.state?.sourceTimeUs ?? 0n))
    }
    if (this.snapshotFrames.length !== count)
      throw new Error('BRiSK snapshot and master sizes differ')
  }

  feed(data: Uint8Array) {
    data = this.wire.feed(data)
    if (!data.length) return
    let start = 0
    for (let offset = 0; offset < data.length; ) {
      const length = streamRecordLength(data, offset)
      if (length === undefined) throw new Error('incomplete BRiSK WebSocket record')
      const end = offset + length
      if ((data[offset] ?? 0) & 1) {
        if (!this.live) {
          const { issueId } = readStreamUpdateHeader(data.subarray(offset, end))
          if (!this.master[issueId]) throw new Error(`BRiSK update for unknown issue ${issueId}`)
        }
      } else {
        if (start < offset) this.receiveUpdates(data.subarray(start, offset))
        this.applyControls(data.subarray(offset, end), true)
        start = end
      }
      offset = end
    }
    if (start < data.length) this.receiveUpdates(data.subarray(start))
    if (this.live) this.notifyMarketFinished()
  }

  get hasIncompleteRecord() {
    return this.wire.hasPending
  }

  time() {
    return Math.max(this.marketTimeUs, this.replay?.time() ?? 0)
  }

  laggingIssues() {
    if (!this.initialFrames) throw new Error('BRiSK stream frame numbers not received yet')
    return this.initialFrames.flatMap((to, issueId) => {
      const from = this.snapshotFrames[issueId] ?? 0
      return from < to ? [{ issueId, from, to }] : []
    })
  }

  catchUp(data: Uint8Array) {
    const replay = this.getReplay()
    const wire = new BriskWireStream()
    const uncompressed = wire.feed(data)
    if (wire.hasPending) throw new Error('incomplete BRiSK catch-up record')
    const { trades } = replay.catchUp(uncompressed, (record) => this.applyControls(record, false))
    for (const trade of trades) this.pendingTrades.push(trade)
  }

  beginSnapshot() {
    this.initialFrames = this.snapshotFrames.slice()
    this.getReplay()
    this.notifyMarketFinished()
  }

  begin() {
    this.getReplay()
    for (const data of this.queued) this.apply(data)
    this.queued = []
    this.updates.clear()
    this.live = true
    this.notifyMarketFinished()
  }

  get sessionDone() {
    return this.getReplay().sessionDone
  }

  private notifyMarketFinished() {
    if (!this.marketFinishedNotified && this.getReplay().marketFinished) {
      this.marketFinishedNotified = true
      this.callbacks.marketFinished?.()
    }
  }

  orderBook(issueId: number, frame?: number) {
    return this.getReplay().orderBook(issueId, frame)
  }

  ohlc(issueId: number) {
    return this.getReplay().ohlc(issueId)
  }

  quote(issueId: number, frame?: number) {
    return this.getReplay().quote(issueId, frame)
  }

  changed() {
    const issues = [...this.updates]
    this.updates.clear()
    return issues
  }

  trades(issueIds?: Set<number>) {
    const trades = this.pendingTrades
    this.pendingTrades = []
    return issueIds ? trades.filter(({ issueId }) => issueIds.has(issueId)) : trades
  }

  *history(issueIds?: Set<number>) {
    const snapshot = this.snapshot
    this.snapshot = new Uint8Array(0)
    for (const record of snapshotRecords(snapshot, snapshot.length)) {
      if (issueIds && !issueIds.has(record.issueId)) continue
      const issue = this.master[record.issueId]
      if (!issue) throw new Error(`unknown BRiSK snapshot issue ${record.issueId}`)
      yield* snapshotTrades(snapshot, record, this.ohlcCount, issue)
    }
  }

  private getReplay() {
    if (!this.replay) {
      if (!this.initialFrames) throw new Error('BRiSK stream frame numbers not received yet')
      this.replay = new BriskStockReplay(
        this.snapshot,
        this.master,
        this.ohlcCount,
        this.initialFrames,
        undefined,
        this.schedule,
        this.boot,
        this.retainQuoteHistory,
      )
      for (const issue of this.master.slice(this.snapshotFrames.length)) {
        this.replay.addIssue(issue, this.initialFrames[issue.issueId])
      }
    }
    return this.replay
  }

  private applyControls(data: Uint8Array, websocket: boolean) {
    for (const control of this.controls.feed(data)) {
      switch (control.kind) {
        case 'master': {
          const issue = { ...control.issue, issueId: this.master.length }
          this.master.push(issue)
          this.initialFrames?.push(0)
          this.replay?.addIssue(issue)
          this.updates.add(issue.issueId)
          this.callbacks.issueAdded?.({ ...issue })
          break
        }
        case 'market-time':
          this.marketTimeUs = Math.max(this.marketTimeUs, control.timeUs)
          break
        case 'heartbeat':
          if (websocket) this.callbacks.heartbeat?.(control.time)
          break
        case 'reply':
          if (websocket) this.callbacks.send?.(control.bytes)
          break
        case 'frames':
          if (!websocket) break
          if (control.frames.length !== this.master.length) {
            throw new Error('BRiSK frame table and master sizes differ')
          }
          this.initialFrames = control.frames
          this.callbacks.frameNumbers?.(control.frames.slice())
          break
        case 'session-conflict':
          throw new Error('BRiSK reports another WebSocket session for this user')
        case 'limits': {
          const issue = this.master[control.issueId]
          if (!issue) throw new Error(`unknown BRiSK price limit issue ${control.issueId}`)
          issue.limitDown10 = control.limitDown10
          issue.limitUp10 = control.limitUp10
          this.updates.add(issue.issueId)
          this.callbacks.basePrice?.(issue.issueId)
          break
        }
      }
    }
  }

  private receiveUpdates(data: Uint8Array) {
    if (this.live) this.apply(data)
    else this.queued.push(data)
  }

  private apply(data: Uint8Array) {
    const { changed, trades } = this.getReplay().feed(data)
    for (const issueId of changed) this.updates.add(issueId)
    for (const trade of trades) this.pendingTrades.push(trade)
  }
}
