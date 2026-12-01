import { expect, test } from 'vite-plus/test'
import { scheduleOhlcCount } from './protocol'

test('counts five-minute candles separately for each trading session', () => {
  const schedule = {
    morning_session_pre_open_time: 0,
    morning_session_open_time: 0,
    morning_session_close_time: 450_000_000,
    afternoon_session_pre_open_time: 600_000_000,
    afternoon_session_open_time: 600_000_000,
    afternoon_session_pre_close_time: 1_050_000_000,
    afternoon_session_close_time: 1_050_000_000,
    sq_jump_interval: 0,
  }
  expect(scheduleOhlcCount(schedule)).toBe(2)
  expect(() => scheduleOhlcCount({ ...schedule, afternoon_session_close_time: 0 })).toThrow(
    /invalid BRiSK trading session interval/,
  )
})
