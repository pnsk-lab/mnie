import { expect, test } from 'vite-plus/test'
import { SnapshotTradeBars } from './snapshot-trade-bars'

test('predicts a later bar and its turnover from trades while preserving unusual wire bytes', () => {
  const interval = 300_000_000
  const bars = new SnapshotTradeBars(
    4,
    {
      morning_session_open_time: 0,
      morning_session_close_time: 2 * interval,
      afternoon_session_open_time: 4 * interval,
      afternoon_session_close_time: 6 * interval,
      morning_session_pre_open_time: 0,
      afternoon_session_pre_open_time: 3 * interval,
      afternoon_session_pre_close_time: 5 * interval,
      sq_jump_interval: 180,
    },
    2,
  )
  bars.add(10, 2, 1)
  bars.add(1, 3, interval)
  bars.add(1, 4, 3 * interval)
  // Absolute ticks 10, 11 and 12 trade at prices 100, 105 and 110.
  // Open is two ticks above the base. The last (empty) bar is deliberately inconsistent.
  const raw = Uint8Array.of(
    2,
    2,
    2,
    2,
    2,
    200,
    1,
    3,
    3,
    3,
    3,
    3,
    187,
    2,
    4,
    4,
    4,
    4,
    4,
    184,
    3,
    0x80,
    0,
    65,
    64,
    70,
    0,
    0,
  )
  const residual = Uint8Array.from(raw)
  bars.transform(residual, 0, false, false)
  expect(Array.from(residual.slice(14, 21))).toEqual([0, 0, 0, 0, 0, 128, 0])
  bars.transform(residual, 0, false, true)
  expect(residual).toEqual(raw)
})
