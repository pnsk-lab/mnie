import { expect, test } from 'vite-plus/test'
import { closingSpecialFill, indicativeAuction } from './auction'

test('includes closing orders only when requested', () => {
  const market = Array<bigint>(15).fill(0n)
  const level = [...market]
  level[2] = 3n
  level[3] = 1n
  level[10] = 3n
  const book = { market, levels: new Map([[10, level]]), firstTick: 9, lastTick: 11 }
  expect(indicativeAuction(book, 10, 9, 11, false, false)).toEqual({
    tick: 10,
    volume: 1n,
    imbalanceSide: 0,
    uncrossed: false,
  })
  expect(indicativeAuction(book, 10, 9, 11, true, false)).toEqual({
    tick: 10,
    volume: 3n,
    imbalanceSide: 1,
    uncrossed: false,
  })
})

test('predicts the side and boundary price of a special closing fill', () => {
  const market = Array<bigint>(15).fill(0n)
  market[2] = 5n
  market[9] = 3n
  const board = { market, levels: new Map(), firstTick: 90, lastTick: 110 }
  const master = { tickType: 1, limitDown10: 900, limitUp10: 1040 }
  expect(closingSpecialFill(board, master, 1000, 930, true)).toEqual({
    closingSpecialFillPrice10: 950,
    closingSpecialFillSide: 1,
    outsideRenewalRange: true,
    specialFillVolume: 3,
  })
  expect(closingSpecialFill(board, master, 1000, 1060, true)).toEqual({
    closingSpecialFillPrice10: 1040,
    closingSpecialFillSide: 0,
    outsideRenewalRange: true,
    specialFillVolume: 3,
  })
  expect(closingSpecialFill(board, master, 1000, 1050, true).closingSpecialFillPrice10).toBe(0)
  expect(closingSpecialFill(board, master, 1000, 930, false).closingSpecialFillPrice10).toBe(0)
})

test('uses twice the renewal width after the morning close', () => {
  const market = Array<bigint>(15).fill(0n)
  market[2] = 500n
  market[9] = 300n
  const board = { market, levels: new Map(), firstTick: 80, lastTick: 120 }
  const master = { tickType: 1, limitDown10: 800, limitUp10: 1200 }
  expect(closingSpecialFill(board, master, 1000, 930, true, true)).toMatchObject({
    outsideRenewalRange: false,
  })
  expect(closingSpecialFill(board, master, 1000, 870, true, true)).toMatchObject({
    closingSpecialFillPrice10: 900,
    closingSpecialFillSide: 1,
    specialFillVolume: 300,
  })
  expect(closingSpecialFill(board, master, 1000, 1130, true, true)).toMatchObject({
    closingSpecialFillPrice10: 1100,
    closingSpecialFillSide: 0,
    specialFillVolume: 300,
  })
})

test('reports balanced demand when auction quantities match', () => {
  const market = Array<bigint>(15).fill(0n)
  market[3] = 10n
  market[10] = 10n
  const board = { market, levels: new Map(), firstTick: 9, lastTick: 11 }
  expect(indicativeAuction(board, 10, 9, 11, false, false)).toMatchObject({
    volume: 10n,
    imbalanceSide: 2,
  })
})
