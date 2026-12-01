import { expect, test } from 'vite-plus/test'
import { RangeDecoder, RangeEncoder } from './archive-range'

test('an arbitrarily long run of unlikely bits keeps a nonempty coding interval', () => {
  const bits = Array.from({ length: 2048 }, (_, i) => (i % 73 < 64 ? 0 : 1))
  const coder = new RangeEncoder(new Uint8Array(8192))
  for (const bit of bits) coder.bit(bit ? 2047 : 1, bit)
  const stream = coder.finish()!
  const reader = new RangeDecoder(stream)
  for (const bit of bits) expect(reader.bit(bit ? 2047 : 1)).toBe(bit)
  reader.finish()
})
