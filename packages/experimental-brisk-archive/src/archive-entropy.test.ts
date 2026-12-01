import { RecentTicks } from './archive-prices'
import { encodeIssueCycles } from './archive-issues'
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
  if (version === 4 && feature === 1) {
    const ids = Uint16Array.from({ length: 8192 }, (_, i) => (i * 7) % 257)
    const [symbols, details] = encodeIssueCycles(ids)!
    columns[6] = Array.from(symbols)
    columns[7] = Array.from(details)
    columns[8] = Array.from({ length: ids.length }, () => 0)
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
    expect(compact.toString('ascii', 0, 4)).toBe(version === 4 ? 'BBE2' : 'BBE1')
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
  for (const block of [Buffer.from('BRC3'), Buffer.from('BBE9'), packedColumns(4, 8)]) {
    expect(encodeEntropyColumns(block).equals(block)).toBe(true)
    expect(decodeEntropyColumns(block).equals(block)).toBe(true)
  }
})

test('reads the fixed BBE1 board stream written over a BRC4 header by 9e4eddb', () => {
  const header = Buffer.alloc(8 + 106 * 4)
  header.write('BRC4')
  header.writeUInt32LE(1, 4)
  header.writeUInt32LE(4096, 8 + 3 * 4)
  header.writeUInt32LE(4096, 8 + 35 * 4)
  const shapes = Buffer.alloc(4096, 9)
  const original = Buffer.concat([header, shapes, Buffer.alloc(4096, 33)])
  const prefix = Buffer.alloc(8)
  prefix.write('BBE1')
  prefix.writeUInt32LE(original.length, 4)
  const stream = Buffer.from(
    '002121bbc64904103f22f0f15e1e8515d245bc4958be7061a88477efc689fc5c9fa46d369107d2da1e8477efc689fc5c9fa46d369107d2da1e8425d766',
    'hex',
  )
  expect(
    decodeEntropyColumns(Buffer.concat([prefix, header, shapes, stream])).equals(original),
  ).toBe(true)
})

test('centered price-miss ranks remain a permutation across price wrap and cache sizes', () => {
  const cache = new RecentTicks()
  const identity = Uint8Array.from({ length: 256 }, (_, i) => i)
  for (let count = 0; count <= 8; count++) {
    for (const tick of [0, 1, 23, 127, 254, 255]) {
      const encoded = identity.map((rank) => cache.centerMiss(0, tick, rank, false))
      const decoded = encoded.map((code) => cache.centerMiss(0, tick, code, true))
      expect(decoded).toEqual(identity)
    }
    cache.transform(0, 250, (count * 37) & 255, false)
  }
})
