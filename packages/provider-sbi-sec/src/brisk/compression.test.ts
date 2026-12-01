import { expect, test } from 'vite-plus/test'
import { BriskCodebook, BriskWireStream } from './compression'

test('decodes a record starting at the second bit of the payload', () => {
  const book = new BriskCodebook(new Uint8Array(256).fill(8))
  const r = book.readRecord(Uint8Array.of(1, 1, 0, 0, 0, 0, 0xff))
  expect(r).toEqual({ record: Uint8Array.of(1, 0, 0, 0, 0), consumed: 6 })
  expect(book.readRecord(Uint8Array.of(1, 1, 0, 0))).toBeUndefined()
})

test('applies a codebook across chunks and preserves raw heartbeat records', () => {
  const stream = new BriskWireStream()
  const codebook = new Uint8Array(257).fill(8)
  codebook[0] = 0x48
  expect(stream.feed(codebook.subarray(0, 128))).toHaveLength(0)
  expect(stream.feed(codebook.subarray(128))).toHaveLength(0)
  expect(stream.feed(Uint8Array.of(1, 0, 0, 0))).toHaveLength(0)
  const heartbeat = Uint8Array.of(0xf0, 0, 0, 0, 0, 0, 0, 0, 0)
  expect(stream.feed(Uint8Array.of(0, 0, ...heartbeat))).toEqual(
    Uint8Array.of(1, 0, 0, 0, 0, ...heartbeat),
  )
})

test('normalises the decoded update marker without shifting the next record', () => {
  const book = new BriskCodebook(new Uint8Array(256).fill(8))
  const bytes = Uint8Array.of(1, 0, 0x20, 0, 0, 0, 1, 1, 0, 0, 0, 0)
  const first = book.readRecord(bytes)
  expect(first).toEqual({ record: Uint8Array.of(1, 0, 8, 0, 0), consumed: 6 })
  if (!first) throw new Error('missing first BRiSK record')
  expect(book.readRecord(bytes.subarray(first.consumed))).toEqual({
    record: Uint8Array.of(1, 0, 0, 0, 0),
    consumed: 6,
  })
})

test('decodes adjacent records with variable-length canonical codes', () => {
  const codebook = new Uint8Array(257).fill(8)
  codebook[0] = 0x48
  codebook[1] = 7
  codebook[255] = 9
  codebook[256] = 9
  const stream = new BriskWireStream()
  expect(stream.feed(codebook)).toHaveLength(0)
  // Encoded with the reference decoder's canonical code assignment.
  expect(stream.feed(Uint8Array.of(129, 0, 144, 0))).toHaveLength(0)
  expect(stream.feed(Uint8Array.of(0, 129, 0, 0, 0, 0))).toEqual(
    Uint8Array.of(1, 0, 8, 0, 0, 1, 0, 0, 0, 0),
  )
  expect(stream.hasPending).toBe(false)
})
