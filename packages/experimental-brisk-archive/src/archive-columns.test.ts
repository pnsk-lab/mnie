import { expect, test } from 'vite-plus/test'
import { decodeEntropyColumns } from './archive-entropy'
import { decodeArchiveEvents, encodeArchiveEvents } from './archive-columns'

function updates(ids: number[]) {
  const data = new Uint8Array(5 * ids.length)
  for (const [i, id] of ids.entries()) {
    const offset = 5 * i
    data[offset] = ((id & 15) << 4) | 1
    data[offset + 1] = (id >>> 4) & 255
    data[offset + 2] = (id >>> 12) | ((i & 31) << 3)
    data[offset + 3] = i & 255
    data[offset + 4] = (i >>> 8) & 255
  }
  return data
}

function rankedFixture() {
  const hot = updates(Array<number>(20_000).fill(8191))
  const all = updates(Array.from({ length: 8192 }, (_, i) => i))
  return [
    { kind: 'begin' },
    { kind: 'feed', data: hot },
    { kind: 'catchUp', data: all },
    { kind: 'feed', data: Uint8Array.of(0xff) },
    { kind: 'snapshot' },
  ] as const
}

function columnOffset(data: Buffer, index: number) {
  const prefix = data.subarray(0, 4).toString() === 'BRC4' ? 8 : 4
  let offset = prefix + 106 * 4
  for (let i = 0; i < index; i++) offset += data.readUInt32LE(prefix + 4 * i)
  return offset
}

test('restores every 13-bit instrument ID across packet boundaries', () => {
  const events = rankedFixture()
  const packed = encodeArchiveEvents(events)
  expect(packed.toString('ascii', 0, 4)).toMatch(/^BRC[34]$/)
  const restored = [...decodeArchiveEvents(packed)]
  expect(restored.map((event) => event.kind)).toEqual(events.map((event) => event.kind))
  for (const [index, expected] of events.entries()) {
    const actual = restored[index]!
    if ('data' in expected && 'data' in actual) {
      expect(Buffer.compare(actual.data, expected.data)).toBe(0)
    }
  }
})

test('rejects invalid dictionary contents and an out-of-range rank', () => {
  const source = encodeArchiveEvents(rankedFixture())
  const dictionary = columnOffset(source, 7)
  for (const [position, value] of [
    [dictionary, 8193],
    [dictionary + 2, 0xffff],
    [dictionary + 4, source.readUInt16LE(dictionary + 2)],
  ] as const) {
    const invalid = Buffer.from(source)
    invalid.writeUInt16LE(value, position)
    expect(() => [...decodeArchiveEvents(invalid)]).toThrow(/issue dictionary|instrument cycles/)
  }
  // One frequent instrument occupies rank zero. Rank one does not exist.
  const small = encodeArchiveEvents([{ kind: 'feed', data: updates(Array<number>(12).fill(17)) }])
  small[columnOffset(small, 6)] = 1
  expect(() => [...decodeArchiveEvents(small)]).toThrow(/issue rank/)
})

test.each([false, true])('reads legacy column layouts with dictionary = %s', (ranked) => {
  const table = Buffer.alloc(106 * 4)
  const columns = new Map([
    [0, [3, 0x81, 4]],
    [1, [5]],
    [3, [1]],
    [6, ranked ? [0] : [0xfe]],
    [7, ranked ? [1, 0, 0xfe, 31] : [31]],
    [8, [15]],
    [9, [0xab]],
    [10, [0x12]],
  ])
  for (const [lane, bytes] of columns) table.writeUInt32LE(bytes.length, lane * 4)
  const packed = Buffer.concat([
    Buffer.from(ranked ? 'BRC2' : ''),
    table,
    ...Array.from(columns.values(), (bytes) => Buffer.from(bytes)),
  ])
  expect([...decodeArchiveEvents(packed)]).toEqual([
    { kind: 'begin' },
    { kind: 'feed', data: Uint8Array.of(0xe1, 0xff, 0x79, 0xab, 0x12) },
    { kind: 'snapshot' },
  ])
})

test('reads a BRC3 block with grouped times, a trade price carry and repeated book ticks', () => {
  // Fixed columns from the 50921e5 writer, in on-disk order.
  const columns = new Map([
    [0, '8182'],
    [1, '2e39'],
    [3, '0d1d0d1d0d1d0d1d0d'],
    [6, '000000000000000000'],
    [7, '01000700'],
    [8, '020304050607080901'],
    [9, '212223242526272820'],
    [10, '414243444546474840'],
    [11, 'abadafb1'],
    [20, '020202020202020202'],
    [21, 'fe0101010101010101'],
    [22, '000000000000000000'],
    [35, '494949494949494949'],
    [36, '04fc01050101060101'],
    [74, '000000000000000000'],
  ])
  const header = Buffer.alloc(4 + 106 * 4)
  header.write('BRC3')
  const payload = []
  for (const [lane, hex] of columns) {
    const bytes = Buffer.from(hex, 'hex')
    header.writeUInt32LE(bytes.length, 4 + lane * 4)
    payload.push(bytes)
  }
  const block = Buffer.concat([header, ...payload])
  const events = [...decodeArchiveEvents(block)].map((event) => [
    event.kind,
    'data' in event && Buffer.from(event.data).toString('hex'),
  ])
  expect(events).toEqual([
    [
      'feed',
      '7d0008204002fe004904007d00122141ab02ff0049fc007d001822420200014904007d00222343ad020101490400',
    ],
    [
      'catchUp',
      '7d0028244402020149fc007d00322545af0203014904007d003826460204014904007d00422747b102050149fc007d00482848020601490400',
    ],
  ])
})

test('restores price predictors for all wire widths and repeated reads', () => {
  const frames = []
  for (let frame = 0; frame < 3; frame++) {
    const bytes: number[] = []
    for (let i = 0; i < 4096; i++) {
      const issue = [7, 4098, 8191][i % 3]!
      const tradeWidth = i % 8
      bytes.push(13 | ((issue & 15) << 4), (issue >> 4) & 255, issue >> 12, 0, 0, tradeWidth)
      for (let j = 0; j < tradeWidth; j++) bytes.push((255 * (i + frame + 1) + 53 * j) & 255)
      const side = 2 << (i % 4)
      // Implicit first tick is the market row. Later implicit ticks advance one price step.
      bytes.push(32, 32)
      const tickWidth = i % 7
      bytes.push(((tickWidth + 1) << 5) | side | 1)
      for (let j = 0; j < tickWidth; j++) bytes.push(j === 0 ? (i * 37) & 255 : 255)
      bytes.push(0)
      if (side <= 4) bytes.push(0)
    }
    frames.push({ kind: 'feed' as const, data: Uint8Array.from(bytes) })
  }
  const packed = encodeArchiveEvents(frames)
  expect(decodeEntropyColumns(packed).subarray(0, 4).toString()).toMatch(/^BRC[34]$/)
  for (let attempt = 0; attempt < 2; attempt++) {
    const restored = Array.from(decodeArchiveEvents(packed))
    expect(restored.length).toBe(frames.length)
    for (const [i, event] of restored.entries()) {
      expect(event.kind === 'feed' && Buffer.compare(event.data, frames[i]!.data)).toBe(0)
    }
  }
})

test('reads dictionary blocks written before the price and time predictors', () => {
  const table = Buffer.alloc(4 + 106 * 4)
  table.write('BRC2')
  const columns = new Map([
    [0, [0x81]],
    [1, [5]],
    [3, [1]],
    [6, [0]],
    [7, [1, 0, 0xfe, 31]],
    [8, [15]],
    [9, [0xab]],
    [10, [0x12]],
  ])
  for (const [i, col] of columns) table.writeUInt32LE(col.length, 4 + i * 4)
  const data = Buffer.concat([table, ...Array.from(columns.values(), (x) => Buffer.from(x))])
  expect(Array.from(decodeArchiveEvents(data))).toEqual([
    { kind: 'feed', data: Uint8Array.of(0xe1, 0xff, 0x79, 0xab, 0x12) },
  ])
})
