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
