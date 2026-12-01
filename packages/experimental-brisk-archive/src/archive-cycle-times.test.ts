import { expect, test } from 'vite-plus/test'
import { decodeCycleTimes, encodeCycleTimes } from './archive-cycle-times'

function fixture() {
  const rows = 4200
  const ids = Uint16Array.from({ length: rows }, (_, i) => (i * 103) % 503)
  const shapes: number[] = []
  const lanes: number[][] = Array.from({ length: 6 }, () => [])
  for (let i = 0; i < rows; i++) {
    if (i % 31 === 0) shapes.push(0)
    const extra = i % 4
    shapes.push((extra << 4) | 1)
    lanes[0]!.push(i & 31)
    // Exercise both values of the overlapping wire bit independently.
    lanes[1]!.push(i & 255)
    lanes[2]!.push((i * 7) & 255)
    for (let j = 0; j < extra; j++) lanes[3 + j]!.push((i * 13 + j) & 1)
  }
  return { ids, shapes: Uint8Array.from(shapes), lanes: lanes.map((a) => Uint8Array.from(a)) }
}

test('clock origins and modular residuals preserve all wire widths and the overlapping bit', () => {
  const { shapes, ids, lanes } = fixture()
  // A non-initial 44-bit delta at the wire maximum remains exactly representable.
  ids[0] = 8191
  ids[1007] = 8191
  lanes[0]![1007] = 31
  lanes[1]![1007] = 255
  lanes[2]![1007] = 255
  lanes[3]![755] = 255
  lanes[4]![503] = 255
  lanes[5]![251] = 255
  const encoded = encodeCycleTimes(shapes, ids, lanes)!
  expect(encoded).toBeDefined()
  const restored = decodeCycleTimes(shapes, ids, encoded)
  for (let j = 0; j < 6; j++) expect(Buffer.from(restored[j]!).equals(lanes[j]!)).toBe(true)
  const damaged = encoded.slice()
  const side = Buffer.from(damaged[5]!)
  damaged[5] = side
  side.writeUInt32LE(side.length + 1)
  expect(() => decodeCycleTimes(shapes, ids, damaged)).toThrow(/clock/)
})

test('declines data outside the bounded calibration window', () => {
  const { ids, shapes, lanes } = fixture()
  ids.fill(19)
  lanes[5]!.fill(255)
  expect(encodeCycleTimes(shapes, ids, lanes)).toBeUndefined()
  expect(encodeCycleTimes(shapes, new Uint16Array((1 << 20) + 1), lanes)).toBeUndefined()
})
