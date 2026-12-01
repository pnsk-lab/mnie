import { expect, test } from 'vite-plus/test'
import { parseExceptionalSpecialQuote, specialQuoteTime } from './special-quote'

test('uses the configured jump interval for an exceptional special quote', () => {
  const exceptional = parseExceptionalSpecialQuote({
    buy_sell: 'B',
    jump_range: 40,
    jump_sec: 2,
    quote_limit_down: 900,
    quote_limit_up: 1200,
  })
  const state = {
    active: 1,
    quotePrice10: 10_000,
    lastActivationUs: 1_000_000n,
    lastPrice10: 0,
    indicativePrice10: 11_000,
    bidPrice10: 10_000,
    askPrice10: 11_000,
    board: { market: [], levels: new Map() },
    master: { tickType: 1, limitDown10: 9000, limitUp10: 12000 },
    schedule: {
      morning_session_pre_open_time: 0,
      morning_session_open_time: 0,
      morning_session_close_time: 100_000_000,
      afternoon_session_pre_open_time: 100_000_000,
      afternoon_session_open_time: 100_000_000,
      afternoon_session_pre_close_time: 200_000_000,
      afternoon_session_close_time: 200_000_000,
      sq_jump_interval: 10,
    },
  }
  expect(specialQuoteTime(state)).toBe(11_000_000)
  expect(specialQuoteTime({ ...state, exceptional })).toBe(3_000_000)
})
