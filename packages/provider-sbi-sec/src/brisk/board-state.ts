import type { BriskBoardRow } from './protocol'
import type { readSnapshotBoard } from './snapshot'
import { readBoardFieldDelta, streamBoardUpdates } from './stream-records'

const fieldIndexes = {
  2: { quantity: 3, orders: 5, marked: 1, quote: 4, status: 7 },
  4: { quantity: 10, orders: 12, marked: 8, quote: 11, status: 14 },
  8: { quantity: 2, orders: 6 },
  16: { quantity: 9, orders: 13 },
} as const

function boardRow(fields: readonly bigint[]): BriskBoardRow {
  const orders = (mask: keyof typeof fieldIndexes) => {
    const { quantity, orders } = fieldIndexes[mask]
    return { quantity: fields[quantity] ?? 0n, orderCount: fields[orders] ?? 0n }
  }
  return { bid: orders(4), ask: orders(2), bidClose: orders(16), askClose: orders(8) }
}

export class BriskBoardState {
  readonly market: bigint[]
  readonly levels = new Map<number, bigint[]>()
  private readonly bids = new Set<number>()
  private readonly asks = new Set<number>()
  private readonly bidQuotes = new Map<number, number>()
  private readonly askQuotes = new Map<number, number>()
  private tick: number
  firstTick: number
  lastTick: number
  private readonly lotSize: bigint

  constructor(snapshot: ReturnType<typeof readSnapshotBoard>, tick: number, lotSize: number) {
    this.firstTick = snapshot.firstTick
    this.lastTick = snapshot.firstTick + snapshot.span - 1
    this.market = [...snapshot.market]
    for (const level of snapshot.levels) {
      this.levels.set(level.tick, [...level.fields])
      if (level.fields[8] === 1n) this.bids.add(level.tick)
      if (level.fields[1] === 1n) this.asks.add(level.tick)
      const bidQuote = Number(level.fields[11] ?? 0n)
      const askQuote = Number(level.fields[4] ?? 0n)
      if (bidQuote >= 2) this.bidQuotes.set(level.tick, bidQuote)
      if (askQuote >= 2) this.askQuotes.set(level.tick, askQuote)
    }
    this.tick = tick
    this.lotSize = BigInt(lotSize)
  }

  rows() {
    const levels = [...this.levels]
      .sort(([left], [right]) => right - left)
      .flatMap(([tick, fields]) => {
        const row = boardRow(fields)
        return Object.values(row).some(
          ({ quantity, orderCount }) => quantity !== 0n || orderCount !== 0n,
        )
          ? [{ tick, row }]
          : []
      })
    return { market: boardRow(this.market), levels }
  }

  bestTicks() {
    const last = (ticks: Set<number>) => {
      let tick = 0
      for (const value of ticks) tick = value
      return tick
    }
    return { bid: last(this.bids), ask: last(this.asks) }
  }

  quoteMarker() {
    let bid = 0
    let ask = 0
    for (const flag of this.bidQuotes.values()) bid = flag
    for (const flag of this.askQuotes.values()) ask = flag
    return ask ? { quoteFlag: ask, quoteSide: 1 } : { quoteFlag: bid, quoteSide: 0 }
  }

  apply(record: Uint8Array, offset: number, reverse = false) {
    const updates = streamBoardUpdates(record, offset)
    const direction = reverse ? -1n : 1n
    for (const update of reverse ? [...updates].reverse() : updates) {
      let row = this.market
      if (update.target.kind === 'price') {
        if (!reverse) this.tick = (this.tick + update.target.tickDelta) | 0
        this.firstTick = Math.min(this.firstTick, this.tick)
        this.lastTick = Math.max(this.lastTick, this.tick)
        const current = this.levels.get(this.tick)
        if (current) {
          row = current
        } else {
          row = Array<bigint>(15).fill(0n)
          this.levels.set(this.tick, row)
        }
      }

      for (const { mask, bytes } of update.fields) {
        const indexes = fieldIndexes[mask]
        const { quantityLots, orderCount } = readBoardFieldDelta(mask, bytes)
        row[indexes.quantity] =
          (row[indexes.quantity] ?? 0n) + direction * quantityLots * this.lotSize
        row[indexes.orders] = BigInt.asUintN(
          32,
          (row[indexes.orders] ?? 0n) + direction * BigInt(orderCount),
        )
        if ('marked' in indexes) {
          const flags = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint16(
            0,
            true,
          )
          row[indexes.marked] =
            ((row[indexes.marked] ?? 0n) + direction * BigInt(flags >>> 10)) & 1n
          row[indexes.quote] = ((row[indexes.quote] ?? 0n) + direction * BigInt(flags >>> 6)) & 3n
          row[indexes.status] = ((row[indexes.status] ?? 0n) + direction * BigInt(flags >>> 8)) & 3n
          if (update.target.kind === 'price' && flags & 0xc0) {
            const quotes = mask === 2 ? this.askQuotes : this.bidQuotes
            quotes.delete(this.tick)
            const quote = Number(row[indexes.quote])
            if (quote >= 2) quotes.set(this.tick, quote)
          }
          if (update.target.kind === 'price' && flags & 0x400) {
            const ticks = mask === 2 ? this.asks : this.bids
            if (row[indexes.marked]) ticks.add(this.tick)
            else ticks.delete(this.tick)
          }
        }
      }
      if (reverse && update.target.kind === 'price') {
        this.tick = (this.tick - update.target.tickDelta) | 0
      }
    }
  }
}
