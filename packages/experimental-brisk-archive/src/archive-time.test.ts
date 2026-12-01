import { expect, test } from 'vite-plus/test'
import { transformTimeColumns } from './archive-time'

test('groups by updates since the previous appearance, preserving controls and variable widths', () => {
  // Update rows 1, 3, and 4 have an instrument seen before. The other rows are first appearances.
  const shapes = Uint8Array.of(0x31, 0, 0x01, 0x11, 0x21, 0, 0x31, 0x01)
  const issues = Uint16Array.of(8000, 8000, 42, 8000, 42, 0)
  const times = [
    Uint8Array.of(1, 2, 3, 4, 5, 6),
    Uint8Array.of(0x80, 0, 3, 155, 5, 255),
    Uint8Array.of(7, 8, 9, 10, 11, 12),
    Uint8Array.of(0, 101, 155, 255),
    Uint8Array.of(71, 72, 73),
    Uint8Array.of(0, 255),
  ]
  const encoded = transformTimeColumns(shapes, issues, times, false)
  expect(encoded[0]).toEqual(Uint8Array.of(2, 4, 5, 1, 3, 6))
  expect(encoded[3]).toEqual(Uint8Array.of(155, 255, 0, 101))
  expect(transformTimeColumns(shapes, issues, encoded, true)).toEqual(times)
})

test('rejects mismatched lane lengths and invalid shape or instrument references', () => {
  const one = Uint8Array.of(0)
  const empty = new Uint8Array()
  const times = [one, one, one, empty, empty, empty]
  expect(() => transformTimeColumns(Uint8Array.of(1), Uint16Array.of(0), times, true)).not.toThrow()
  expect(() => transformTimeColumns(Uint8Array.of(17), Uint16Array.of(0), times, true)).toThrow()
  expect(() => transformTimeColumns(Uint8Array.of(65), Uint16Array.of(0), times, true)).toThrow()
  expect(() => transformTimeColumns(Uint8Array.of(1), Uint16Array.of(8192), times, true)).toThrow()
  expect(() => transformTimeColumns(empty, Uint16Array.of(0), times, true)).toThrow()
})
