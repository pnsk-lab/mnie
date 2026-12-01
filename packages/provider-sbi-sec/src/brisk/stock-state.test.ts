import { expect, test } from 'vite-plus/test'
import { BriskBoardState } from './board-state'
import { BriskStockState } from './stock-state'

test('classifies the trade using the board before the update', () => {
  const bid = Array<bigint>(15).fill(0n)
  const ask = [...bid]
  bid[8] = 1n
  ask[1] = 1n
  const board = new BriskBoardState(
    {
      startOffset: 0,
      nextOffset: 0,
      firstTick: 10,
      span: 2,
      market: [...bid],
      levels: [
        { tick: 10, fields: bid },
        { tick: 11, fields: ask },
      ],
    },
    11,
    100,
  )
  const master = {
    issueId: 0,
    code: '1301',
    tickType: 1,
    lotSize: 100,
    basePrice10: 100,
    limitDown10: 0,
    limitUp10: 200,
    name: 'Example',
    issueType: 0,
  }
  const stock = new BriskStockState(
    master,
    {
      frame: 10,
      sourceTimeUs: 1000,
      lastPrice10: 0,
      openPrice10: 0,
      bidPrice10: 100,
      askPrice10: 110,
      volume: 0,
      turnover10: 0,
      quoteFlag: 0,
      quoteSide: 0,
      issueStatus: 0,
      indicativePrice10: 0,
      indicativeVolume: 0,
      indicativeImbalanceSide: 0,
    },
    board,
    0,
    { timeUs: 2000, untilFrame: -1, price10: 0 },
  )
  const openingUpdate = Uint8Array.of(13, 0, 8, 0, 0, 9, 11, 2, 0x43, 0, 0, 4)
  expect(stock['morningOpeningFrame']).toBe(-1)
  const openingTrade = stock.apply(openingUpdate)
  expect(openingTrade).toEqual({
    issueId: 0,
    code: '1301',
    frame: 11,
    timeUs: 1001,
    price10: 110,
    quantity: 200,
    side: 1,
  })
  expect(stock.quote().displayedLastPrice10).toBe(110)
  expect(stock.quote()).toMatchObject({
    bidPrice10: 100,
    askPrice10: 0,
    lastPrice10: 110,
    openPrice10: 110,
    volume: 200,
    turnover10: 22000,
    vwap10: 110,
  })
  const statusUpdate = Uint8Array.of(3, 0, 8, 0, 0, 0x40, 0)
  stock.apply(statusUpdate)
  expect(stock.quote().issueStatus).toBe(1)
  stock.rewind(statusUpdate, [], [])
  expect(stock.quote().issueStatus).toBe(0)
  expect(stock['morningOpeningFrame']).toBe(11)
  if (!openingTrade) throw new Error('missing opening trade')
  stock.rewind(openingUpdate, [openingTrade], [])
  expect(stock['morningOpeningFrame']).toBe(-1)
  expect(stock.apply(openingUpdate)).toEqual(openingTrade)
  expect(stock['morningOpeningFrame']).toBe(11)
})

test.each([
  { bid: 102, ask: 102, cutoff: 11, displayed: 1020, predicted: true },
  { bid: 102, ask: 102, cutoff: -1, displayed: 1020, predicted: true },
  { bid: 107, ask: 107, cutoff: 11, displayed: 1050, predicted: true },
  { bid: 0, ask: 93, cutoff: 11, displayed: 950, predicted: true },
  { bid: 107, ask: 0, cutoff: 11, displayed: 1050, predicted: true },
  { bid: 99, ask: 101, cutoff: 11, displayed: 0, predicted: false },
  { bid: 107, ask: 108, cutoff: 10, displayed: 1050, predicted: true, afternoon: true },
  { bid: 102, ask: 102, cutoff: 10, displayed: 0, predicted: false },
])(
  'projects the opening price for bid $bid, ask $ask, cutoff $cutoff',
  ({ bid, ask, cutoff, displayed, predicted, afternoon }) => {
    const market = Array<bigint>(15).fill(0n)
    const levels = new Map<number, bigint[]>()
    for (const [tick, field] of [
      [bid, 10],
      [ask, 3],
    ] as const) {
      if (!tick) continue
      const fields = levels.get(tick) ?? [...market]
      fields[field] = 100n
      levels.set(tick, fields)
    }
    const board = new BriskBoardState(
      {
        startOffset: 0,
        nextOffset: 0,
        firstTick: 90,
        span: 21,
        market,
        levels: Array.from(levels, ([tick, fields]) => ({ tick, fields })),
      },
      100,
      100,
    )
    const stock = new BriskStockState(
      {
        issueId: 0,
        code: '1301',
        name: 'Example',
        issueType: 0,
        tickType: 1,
        lotSize: 100,
        basePrice10: 1000,
        limitDown10: 900,
        limitUp10: 1100,
      },
      {
        frame: 10,
        sourceTimeUs: 1000,
        lastPrice10: 0,
        openPrice10: 0,
        bidPrice10: bid * 10,
        askPrice10: ask * 10,
        volume: 0,
        turnover10: 0,
        quoteFlag: 0,
        quoteSide: 0,
        issueStatus: 0,
        indicativePrice10: 0,
        indicativeVolume: 0,
        indicativeImbalanceSide: 0,
      },
      board,
      0,
      afternoon ? { timeUs: 999, untilFrame: -1, price10: 1000 } : undefined,
      undefined,
      undefined,
      undefined,
      cutoff,
    )
    expect(stock.quote()).toMatchObject({
      displayedLastPrice10: displayed,
      projectedVolume: displayed === 1020 ? 100 : 0,
      projectedTurnover10: displayed === 1020 ? 102000 : 0,
      isLastPricePredicted: predicted,
    })
  },
)

test('replays the afternoon prediction with the reference captured at the morning close', () => {
  const market = Array<bigint>(15).fill(0n)
  const orders = [...market]
  orders[3] = 300n
  orders[10] = 300n
  const board = new BriskBoardState(
    {
      startOffset: 0,
      nextOffset: 0,
      firstTick: 90,
      span: 31,
      market,
      levels: [{ tick: 108, fields: orders }],
    },
    108,
    100,
  )
  const closing = { timeUs: 1001, untilFrame: 13, price10: 1000 }
  const stock = new BriskStockState(
    {
      issueId: 0,
      code: '1301',
      name: 'Example',
      issueType: 0,
      tickType: 1,
      lotSize: 100,
      basePrice10: 1000,
      limitDown10: 900,
      limitUp10: 1200,
    },
    {
      frame: 10,
      sourceTimeUs: 1000,
      lastPrice10: 1030,
      openPrice10: 1030,
      bidPrice10: 0,
      askPrice10: 0,
      volume: 100,
      turnover10: 103000,
      quoteFlag: 0,
      quoteSide: 0,
      issueStatus: 2,
      indicativePrice10: 0,
      indicativeVolume: 0,
      indicativeImbalanceSide: 0,
    },
    board,
    0,
    closing,
  )
  const update = Uint8Array.of(1, 0, 8, 0, 0)
  stock.apply(update)
  expect(stock.quote()).toMatchObject({ frame: 11, isLastPricePredicted: false })
  stock.apply(update)
  const afternoon = stock.quote()
  expect(afternoon).toMatchObject({
    frame: 12,
    referencePrice10: 1030,
    displayedLastPrice10: 1080,
    isLastPricePredicted: true,
    projectedVolume: 400,
    projectedTurnover10: 427000,
  })
  stock.rewind(update, [], [])
  expect(stock.quote()).toMatchObject({ frame: 11, isLastPricePredicted: false })
  stock.rewind(update, [], [])
  stock.apply(update)
  stock.apply(update)
  expect(stock.quote()).toEqual(afternoon)
  expect(closing.price10).toBe(1000)
})
