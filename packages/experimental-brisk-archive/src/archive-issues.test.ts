import { expect, test } from 'vite-plus/test'
import { decodeIssueCycles, encodeIssueCycles } from './archive-issues'

test('restores shrinking rounds, restarts, arbitrary 13-bit ranks and long repetitions', () => {
  const input: number[] = []
  for (let group = 0; group < 32; group++) {
    const first = Array.from({ length: 600 }, (_, i) => (group * 101 + 8191 - i * 7) & 8191)
    for (let round = 0; round < 7; round++) {
      for (let i = 0; i < first.length; i++) if (i % 7 >= round) input.push(first[i]!)
    }
    for (let i = 0; i < 511; i++) input.push(group)
  }
  const issues = Uint16Array.from(input)
  const [symbols, details] = encodeIssueCycles(issues)!
  const restored = decodeIssueCycles(symbols, details, issues.length)
  expect(Buffer.from(restored.buffer).equals(Buffer.from(issues.buffer))).toBe(true)
  expect(() => decodeIssueCycles(symbols, details.subarray(0, -1), issues.length)).toThrow(/cycles/)
  expect(() => decodeIssueCycles(symbols, details, issues.length + 1)).toThrow(/cycles/)
  expect(() => decodeIssueCycles(symbols, details, issues.length - 1)).toThrow(/cycles/)
})

test('declines small and high-cardinality blocks and checks invalid ranks and stop bits', () => {
  expect(encodeIssueCycles(new Uint16Array(0))).toBeUndefined()
  expect(encodeIssueCycles(Uint16Array.from({ length: 8192 }, (_, i) => i))).toBeUndefined()
  expect(() => encodeIssueCycles(new Uint16Array(300).fill(8192))).toThrow()
  const [symbols, details] = encodeIssueCycles(new Uint16Array(300).fill(8191))!
  expect(() => decodeIssueCycles(Uint8Array.of(1), details, 300)).toThrow(/cycles/)
  const corrupt = Uint8Array.from(details)
  corrupt[corrupt.length - 1] = 0
  expect(() => decodeIssueCycles(symbols, corrupt, 300)).toThrow(/cycles/)
  corrupt[corrupt.length - 1] = 255
  expect(() => decodeIssueCycles(symbols, corrupt, 300)).toThrow(/cycles/)
})

test('restores sampled rosters and rejects damaged probability tables and range data', () => {
  const rows: number[] = []
  for (let g = 0; g < 1000; g++) {
    const first = Array.from({ length: 36 }, (_, i) => (g * 47 + i * 11) & 8191)
    rows.push(...first, ...first)
  }
  const input = Uint16Array.from(rows)
  const [symbols, details] = encodeIssueCycles(input)!
  expect(new DataView(details.buffer, details.byteOffset).getUint16(0, true)).toBe(0xfff1)
  expect(decodeIssueCycles(symbols, details, input.length)).toEqual(input)
  expect(() => decodeIssueCycles(symbols.subarray(1), details, input.length)).toThrow()
  const extra = Buffer.concat([symbols, Buffer.of(0)])
  expect(() => decodeIssueCycles(extra, details, input.length)).toThrow(/range/)
  const bad = Buffer.from(details)
  bad.fill(0, 2, 2 + 2 * 8192)
  expect(() => decodeIssueCycles(symbols, bad, input.length)).toThrow(/cycles/)
  bad.fill(255, 2, 2 + 2 * 8192)
  expect(() => decodeIssueCycles(symbols, bad, input.length)).toThrow(/cycles/)
})

test('keeps a compact dictionary for thousands of repeats of a small instrument set', () => {
  const pattern = [0, 1, 0, 1, 2, 3, 2, 3]
  const ids = Uint16Array.from({ length: 32768 }, (_, i) => pattern[i % 8]!)
  const [symbols, details] = encodeIssueCycles(ids)!
  expect(Buffer.from(details).readUInt16LE()).toBe(4)
  expect(decodeIssueCycles(symbols, details, ids.length)).toEqual(ids)
})
