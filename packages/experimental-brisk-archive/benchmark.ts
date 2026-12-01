import assert from 'node:assert/strict'
import {
  brotliCompressSync,
  brotliDecompressSync,
  constants,
  zstdCompressSync,
  zstdDecompressSync,
} from 'node:zlib'
import {
  decodeArchiveEvents,
  encodeArchiveEvents,
  type BriskArchiveEvent,
} from './src/archive-columns'
import { readArchiveStorage } from './src/archive-storage'

const [path, selected] = process.argv.slice(2)
const indices = (selected ?? '0').split(',').map(Number)
if (!path || indices.some((i) => !Number.isSafeInteger(i) || i < 0)) {
  throw new Error('Usage: bun benchmark.ts <archive> [event-block-indices,starting-at-zero]')
}
const remaining = new Set(indices)
const methods = [
  'raw-zstd9',
  'raw-brotli11',
  'source-columns-brotli11',
  'columns-zstd19',
  'columns-zstd22',
  'columns-brotli10',
  'columns-brotli11',
] as const

function wireBytes(events: Iterable<BriskArchiveEvent>) {
  const parts: Uint8Array[] = []
  for (const event of events) {
    const header = Buffer.allocUnsafe(5)
    header[0] = { feed: 1, catchUp: 2, begin: 3, snapshot: 4 }[event.kind]
    header.writeUInt32LE('data' in event ? event.data.length : 0, 1)
    parts.push(header)
    if ('data' in event) parts.push(event.data)
  }
  return Buffer.concat(parts)
}

let index = -1
for await (const block of readArchiveStorage(path)) {
  if (block.kind !== 'events') continue
  index++
  if (!remaining.delete(index)) continue
  const events = Array.from(decodeArchiveEvents(block.data))
  const raw = wireBytes(events)
  const start = performance.now()
  const columns = encodeArchiveEvents(events)
  const transformMs = performance.now() - start
  assert.deepEqual(wireBytes(decodeArchiveEvents(columns)), raw)
  for (const method of methods) {
    let source: Uint8Array = columns
    if (method.startsWith('raw-')) source = raw
    if (method === 'source-columns-brotli11') source = block.data
    const brotli = method.includes('brotli')
    const level = Number(method.match(/\d+$/)![0])
    const begin = performance.now()
    const stored = brotli
      ? brotliCompressSync(source, {
          params: {
            [constants.BROTLI_PARAM_QUALITY]: level,
            [constants.BROTLI_PARAM_LGWIN]: 22,
            [constants.BROTLI_PARAM_SIZE_HINT]: source.length,
          },
        })
      : zstdCompressSync(source, {
          params: {
            [constants.ZSTD_c_compressionLevel]: level,
            [constants.ZSTD_c_checksumFlag]: 1,
          },
        })
    const compressMs = performance.now() - begin
    const restored = brotli ? brotliDecompressSync(stored) : zstdDecompressSync(stored)
    assert.ok(restored.equals(source), `${method} did not restore the original bytes`)
    console.log(
      JSON.stringify({
        index,
        method,
        events: events.length,
        rawBytes: raw.length,
        storedBytes: 16 + stored.length + (brotli ? 8 : 0),
        transformMs: source === columns ? transformMs : 0,
        compressMs,
      }),
    )
  }
  if (!remaining.size) break
}
if (remaining.size) throw new Error('Event block index outside the archive')
