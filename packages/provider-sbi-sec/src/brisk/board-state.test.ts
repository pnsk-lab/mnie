import { expect, test } from 'vite-plus/test'
import { BriskBoardState } from './board-state'

test('applies market and price-level deltas while retaining the last tick', () => {
  const empty = Array<bigint>(15).fill(0n)
  const board = new BriskBoardState(
    {
      startOffset: 0,
      nextOffset: 0,
      firstTick: 10,
      span: 1,
      market: empty,
      levels: [{ tick: 10, fields: empty }],
    },
    9,
    100,
  )
  const mixed = Uint8Array.of(9, 0, 0, 0, 0, 0x22, 0x40, 8, 0x25, 0, 16)
  board.apply(mixed, 5)
  expect(board.market[3]).toBe(100n)
  expect(board.market[4]).toBe(1n)
  expect(board.market[5]).toBe(1n)
  expect(board.levels.get(10)?.[10]).toBe(200n)
  board.apply(mixed, 5, true)
  expect(board.market).toEqual(empty)
  expect(board.levels.get(10)).toEqual(empty)
  board.apply(mixed, 5)
  board.apply(Uint8Array.of(9, 0, 0, 0, 0, 0x45, 1, 0, 0xf8), 5)
  expect(board.levels.get(11)?.[10]).toBe(-100n)
  expect(empty.every((value) => value === 0n)).toBe(true)
})

test('uses price markers for the best bid and ask', () => {
  const ask = Array<bigint>(15).fill(0n)
  ask[1] = 1n
  const board = new BriskBoardState(
    {
      startOffset: 0,
      nextOffset: 0,
      firstTick: 10,
      span: 1,
      market: Array<bigint>(15).fill(0n),
      levels: [{ tick: 10, fields: ask }],
    },
    10,
    100,
  )
  expect(board.bestTicks()).toEqual({ bid: 0, ask: 10 })
  board.apply(Uint8Array.of(9, 0, 0, 0, 0, 0x45, 0xff, 0, 4), 5)
  expect(board.bestTicks()).toEqual({ bid: 9, ask: 10 })
  board.apply(Uint8Array.of(9, 0, 0, 0, 0, 0x43, 1, 0, 4), 5)
  expect(board.bestTicks()).toEqual({ bid: 9, ask: 0 })
})
