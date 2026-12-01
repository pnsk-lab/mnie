import { describe, expect, test } from 'vite-plus/test'
import { decodeSnapshotColumns, encodeSnapshotColumns, transposeMaster } from './bootstrap-columns'

const schedule = {
  morning_session_pre_open_time: 0,
  morning_session_open_time: 0,
  morning_session_close_time: 300_000_000,
  afternoon_session_pre_open_time: 300_000_000,
  afternoon_session_open_time: 300_000_000,
  afternoon_session_pre_close_time: 600_000_000,
  afternoon_session_close_time: 600_000_000,
  sq_jump_interval: 180,
}

function stockRecord(flags: number) {
  const header = Buffer.alloc(20)
  header.writeUInt32LE(0x12345678, 4)
  header.writeUInt32LE(flags, 8)
  header.writeUInt32LE(2, 12)
  header.writeUInt32LE(1, 16)
  const data: number[] = []
  const integers = (count: number) => {
    for (let i = 0; i < count; i++) data.push(0x80 | i, 0)
  }
  if (flags & 1) {
    integers(16 + ((flags & 0x1000) !== 0 ? 1 : 0))
    integers(4)
    integers(2 * ((flags & 4) !== 0 ? 1 : 6))
    integers(6)
    data.push(2)
    integers(2)
    integers(5)
  }
  if (flags & 2) {
    integers(2 + 15)
    data.push(1)
    integers(15)
    data.push(0)
  }
  data.push(3)
  integers(2 * 5)
  data.push(0xff, 0xaa, 0x81, 0xfe)
  header.writeUInt32LE(header.length + data.length)
  return Buffer.concat([header, Uint8Array.from(data)])
}

describe('bootstrap columns', () => {
  test('restores all master bytes, including padding and text', () => {
    const source = Buffer.from(Array.from({ length: 180 * 5 }, (_, i) => i % 253))
    expect(transposeMaster(transposeMaster(source, false), true)).toEqual(source)
    expect(() => transposeMaster(source.subarray(1), true)).toThrow('length')
  })

  test('restores mixed stock layouts, noncanonical varints and opaque history tails', () => {
    const records = [1, 2, 3, 0x1007, 0].map(stockRecord)
    const raw = Buffer.concat(Array.from({ length: 20 }, () => Buffer.concat(records)))
    const columns = encodeSnapshotColumns(raw, schedule)
    expect(columns).toBeDefined()
    expect(decodeSnapshotColumns(columns!, schedule)).toEqual(raw)
    const corrupt = Buffer.from(columns!)
    corrupt.writeUInt32LE(corrupt.length, 0)
    expect(() => decodeSnapshotColumns(corrupt, schedule)).toThrow('layout')
    const misaligned = Buffer.from(columns!)
    misaligned.writeUInt32LE(misaligned.readUInt32LE(0) - 1, 0)
    misaligned.writeUInt32LE(misaligned.readUInt32LE(4) + 1, 4)
    expect(() => decodeSnapshotColumns(misaligned, schedule)).toThrow('layout')
  })

  test('restores trade histories from grouped snapshot lanes', () => {
    const fixture = stockRecord(3)
    const source = Buffer.alloc(fixture.length * Math.ceil((1024 * 1024) / fixture.length))
    for (let offset = 0; offset < source.length; offset += fixture.length)
      fixture.copy(source, offset)
    const columns = encodeSnapshotColumns(source, schedule)!
    expect(columns.readUInt32LE(0)).toBe(0x33435342)
    expect(Buffer.compare(decodeSnapshotColumns(columns, schedule), source)).toBe(0)
    expect(() => decodeSnapshotColumns(columns.subarray(0, 8), schedule)).toThrow('layout')
  })

  test('reads BSC2 grouped history with original bar values', () => {
    // A fixed record containing one trade. BSC2 stores its time and side in
    // buckets selected by the frame gap and the previous price field.
    const header = Buffer.alloc(4 + 1170 * 4)
    header.write('BSC2')
    const bytes: number[] = []
    for (const [field, value] of [
      [0, 26],
      [1, 0],
      [2, 0],
      [3, 0],
      [4, 0],
      [5, 0],
      [6, 0],
      [7, 0],
      [8, 0],
      [9, 0],
      [10, 0],
      [11, 0],
      [12, 1],
      [13, 0],
      [14, 0],
      [15, 0],
      [16, 0],
      [17, 0],
      [18, 0],
      [19, 0],
      [78, 1],
      [79, 2],
      [80, 3],
      [81, 4],
      [87, 5],
      [104, 1],
    ] as const) {
      header.writeUInt32LE(1, 4 + field * 40)
      bytes.push(value)
    }
    const raw = Buffer.alloc(26)
    raw[0] = 26
    raw[12] = 1
    raw.set([1, 2, 3, 4, 5, 1], 20)
    expect(decodeSnapshotColumns(Buffer.concat([header, Buffer.from(bytes)]), schedule)).toEqual(
      raw,
    )
  })

  test('selects a raw block for small or unrecognized snapshots', () => {
    expect(encodeSnapshotColumns(stockRecord(3), schedule)).toBeUndefined()
    const unknown = Buffer.alloc(4096, 0xff)
    expect(encodeSnapshotColumns(unknown, schedule)).toBeUndefined()
    expect(() => decodeSnapshotColumns(stockRecord(3), schedule)).toThrow('layout')
  })
})
