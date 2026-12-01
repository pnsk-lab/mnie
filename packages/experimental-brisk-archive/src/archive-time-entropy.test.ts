import { expect, test } from 'vite-plus/test'
import { clockContexts, packClockResiduals, unpackClockResiduals } from './archive-time-entropy'

test('preserves clock values at every width and verifies the range stream', () => {
  const shapes: number[] = []
  const ids: number[] = []
  const bytes: number[][] = Array.from({ length: 6 }, () => [])
  for (let i = 0; i < 5000; i++) {
    const width = i % 4
    if (i % 51 === 0) shapes.push(0)
    shapes.push(1 + width * 16)
    ids.push((i % 17 === 0 ? i : i % 11) % 8192)
    bytes[0]!.push(i % 32)
    bytes[1]!.push(i % 2 ? 255 : 127)
    for (let k = 2; k < 3 + width; k++) bytes[k]!.push(i % 3 ? 255 : 0)
  }
  const shapesBuffer = Uint8Array.from(shapes)
  const contexts = clockContexts(Uint16Array.from(ids))
  const expected = bytes.map((x) => Uint8Array.from(x))
  const packed = packClockResiduals(shapesBuffer, contexts, expected)!
  const decoded = unpackClockResiduals(shapesBuffer, contexts, packed)
  for (const [i, lane] of expected.entries())
    expect(Buffer.from(decoded[i]!).equals(lane)).toBe(true)
  const damaged = packed.slice()
  damaged[1] = damaged[1]!.subarray(0, -1)
  expect(() => unpackClockResiduals(shapesBuffer, contexts, damaged)).toThrow(/range/)
  damaged[1] = packed[1]!
  damaged[0] = Uint8Array.from(packed[0]!)
  damaged[0]![0] = 64
  expect(() => unpackClockResiduals(shapesBuffer, contexts, damaged)).toThrow(/low bits/)
})
