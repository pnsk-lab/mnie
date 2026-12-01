import { expect, test } from 'vite-plus/test'
import { decodeEntropyColumns, encodeEntropyColumns } from './archive-entropy'

function packedColumns(version: 3 | 4, feature = 1) {
  const columns = Array.from({ length: 106 }, () => [] as number[])
  let seed = 103937
  function next() {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return seed >>> 24
  }
  for (let i = 0; i < 8192; i++) {
    if (i % 3 === 0) columns[3]!.push(0)
    const shape = i % 7 === 0 ? 5 : i % 2 === 0 ? 13 : 9
    columns[3]!.push(shape)
    if (!(shape & 8)) continue
    const groups = (next() % 5) + 1
    for (let j = 0; j < groups; j++) {
      const side = next() >= 80 ? 4 : 2
      const flags =
        ((next() & 1 ? 2 : 1) * 32) | side | (i % 3 === 0 ? 6 : 0) | Number(j + 1 === groups)
      columns[35]!.push(flags)
      if (flags >= 64) columns[36]!.push(next())
      for (const [bit, lane] of [
        [2, 42],
        [4, 58],
      ] as const) {
        if (!(flags & bit)) continue
        const width = next() % 32
        columns[lane]!.push(width)
        columns[lane + 1]!.push(next())
        if (width & 7) columns[lane + 2]!.push(next())
        if (width & 56) columns[lane + 9]!.push(next())
      }
    }
  }
  const prefix = version === 3 ? 4 : 8
  const header = Buffer.alloc(prefix + 4 * columns.length)
  header.write('BRC' + version)
  if (version === 4) header.writeUInt32LE(feature, 4)
  columns.forEach((c, i) => header.writeUInt32LE(c.length, prefix + 4 * i))
  return Buffer.concat([header, ...columns.map((c) => Buffer.from(c))])
}

test.each([3, 4] as const)(
  'range stream round-trips all selected board lanes for BRC%i',
  (version) => {
    const data = packedColumns(version)
    const compact = encodeEntropyColumns(data)
    expect(compact.toString('ascii', 0, 4)).toBe('BBE1')
    expect(decodeEntropyColumns(compact).equals(data)).toBe(true)
    expect(encodeEntropyColumns(decodeEntropyColumns(compact)).equals(compact)).toBe(true)
    expect(() => decodeEntropyColumns(compact.subarray(0, -1))).toThrow(/range/)
    expect(() => decodeEntropyColumns(Buffer.concat([compact, Buffer.of(0)]))).toThrow(/range/)
    const damaged = Buffer.from(compact)
    damaged.writeUInt32LE(128 * 1024 * 1024 + 1, 4)
    expect(() => decodeEntropyColumns(damaged)).toThrow(/size/)
  },
)

test('forwards small and unsupported block encodings unchanged', () => {
  for (const block of [Buffer.from('BRC3'), Buffer.from('BBE2'), packedColumns(4, 8)]) {
    expect(encodeEntropyColumns(block).equals(block)).toBe(true)
    expect(decodeEntropyColumns(block).equals(block)).toBe(true)
  }
})
