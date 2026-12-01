import { randomBytes } from 'node:crypto'
import { existsSync, readdirSync } from 'node:fs'
import { mkdtemp, readFile, rm, stat, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as zlib from 'node:zlib'
import { afterAll, beforeAll, describe, expect, test, vi } from 'vite-plus/test'
import { createArchiveStorage, maxArchiveBlockSize, readArchiveStorage } from './archive-storage'
import type { BriskArchiveStoredBlock } from './archive-storage'

const hasZstd = typeof (zlib as { zstdCompress?: unknown }).zstdCompress === 'function'
const headerSize = 16
const magicSize = 8

let dir: string
let counter = 0
const nextPath = () => join(dir, `archive-${counter++}.bin`)

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'brisk-archive-storage-'))
})
afterAll(async () => {
  await rm(dir, { recursive: true, force: true })
})

async function collect(path: string, options?: { allowIncomplete?: boolean }) {
  const blocks: BriskArchiveStoredBlock[] = []
  for await (const block of readArchiveStorage(path, options)) blocks.push(block)
  return blocks
}

async function write(blocks: BriskArchiveStoredBlock[]) {
  const path = nextPath()
  const storage = await createArchiveStorage(path)
  for (const block of blocks) await storage.append(block)
  await storage.close()
  return path
}

const block = (
  kind: BriskArchiveStoredBlock['kind'],
  data: Uint8Array,
): BriskArchiveStoredBlock => ({
  kind,
  data,
})
const text = (value: string) => new TextEncoder().encode(value)
const sample = () => [
  block('metadata', text('{"v":1}')),
  block('master', text('master')),
  block('snapshot', new Uint8Array(0)),
  block('events', Uint8Array.of(1, 2, 3)),
  block('end', new Uint8Array(0)),
]

// Offsets of every block start, derived from the (CRC-protected) headers.
function blockOffsets(file: Uint8Array) {
  const view = new DataView(file.buffer, file.byteOffset, file.byteLength)
  const offsets: number[] = []
  for (let offset = magicSize; offset < file.length; ) {
    offsets.push(offset)
    offset += headerSize + view.getUint32(offset + 8, true)
  }
  return offsets
}

describe.skipIf(!hasZstd)('archive storage', () => {
  test('round-trips every block kind in order and creates an owner-only file', async () => {
    const blocks = [
      ...sample().slice(0, -1),
      block('masterColumns', text('master')),
      block('snapshotColumns', text('snapshot')),
      ...sample().slice(-1),
    ]
    const path = await write(blocks)
    expect((await stat(path)).mode & 0o777).toBe(0o600)
    expect((await readFile(path)).subarray(0, 8).toString()).toBe('BRISKAR1')
    expect(await collect(path)).toEqual(blocks)
  })

  test('stores large blocks as independent checksummed Zstd frames', async () => {
    const big = new Uint8Array(41 * 1024 * 1024)
    big.set(randomBytes(1024 * 1024), 7)
    for (let i = 8 * 1024 * 1024; i < big.length; i += 1) big[i] = i % 251
    const path = await write([block('snapshot', big), block('end', new Uint8Array(0))])
    const file = new Uint8Array(await readFile(path))
    const frame = magicSize + headerSize
    expect(new DataView(file.buffer).getUint32(frame, true)).toBe(0xfd2fb528)
    expect(file[frame + 4]! & 0x04).toBe(0x04) // content checksum flag
    const [snapshot, end] = await collect(path)
    expect(snapshot!.data.length).toBe(big.length)
    expect(Buffer.compare(snapshot!.data, big)).toBe(0)
    expect(end!.kind).toBe('end')
  })

  test('never overwrites an existing file', async () => {
    const path = nextPath()
    await writeFile(path, 'precious')
    await expect(createArchiveStorage(path)).rejects.toMatchObject({ code: 'EEXIST' })
    expect(await readFile(path, 'utf8')).toBe('precious')
  })

  test('rejects oversize blocks, appends after end, appends after close, and unknown kinds', async () => {
    const storage = await createArchiveStorage(nextPath())
    await expect(
      storage.append(block('events', { length: maxArchiveBlockSize + 1 } as Uint8Array)),
    ).rejects.toThrow()
    await expect(storage.append(block('bogus' as 'events', Uint8Array.of(1)))).rejects.toThrow()
    await storage.append(block('end', new Uint8Array(0)))
    await expect(storage.append(block('events', Uint8Array.of(1)))).rejects.toThrow(/end block/)
    await storage.close()
    await storage.close()
    await expect(storage.append(block('events', Uint8Array.of(1)))).rejects.toThrow(/closed/)
  })

  test('strict reads reject a missing end marker but allowIncomplete salvages whole blocks', async () => {
    const path = await write(sample().slice(0, 4))
    await expect(collect(path)).rejects.toThrow(/missing end marker/)
    expect(await collect(path, { allowIncomplete: true })).toEqual(sample().slice(0, 4))
  })

  test('a torn last block is an error unless allowIncomplete, which keeps earlier blocks', async () => {
    const complete = await readFile(await write(sample()))
    const offsets = blockOffsets(complete)
    const last = offsets[offsets.length - 1]!
    for (const cut of [last + 5, last + headerSize, last + headerSize + 3, complete.length - 1]) {
      const path = nextPath()
      await writeFile(path, complete.subarray(0, cut))
      await expect(collect(path)).rejects.toThrow(/truncated/)
      expect(await collect(path, { allowIncomplete: true })).toEqual(sample().slice(0, 4))
    }
    // The torn block is cut even through its Zstd checksum.
    const path = nextPath()
    await writeFile(path, complete)
    await truncate(path, complete.length - 2)
    expect(await collect(path, { allowIncomplete: true })).toEqual(sample().slice(0, 4))
  })

  test('torn magic is salvageable only as a prefix of the real magic', async () => {
    const empty = nextPath()
    await writeFile(empty, 'BRIS')
    await expect(collect(empty)).rejects.toThrow(/truncated/)
    expect(await collect(empty, { allowIncomplete: true })).toEqual([])
    const wrong = nextPath()
    await writeFile(wrong, 'BRX')
    await expect(collect(wrong, { allowIncomplete: true })).rejects.toThrow(/magic/)
  })

  test('garbage, wrong magic and bad headers are never salvaged', async () => {
    const complete = await readFile(await write(sample()))
    const cases: Array<[string, Uint8Array]> = [
      ['wrong magic', Buffer.concat([Buffer.from('BRISKAR2'), complete.subarray(8)])],
      ['garbage', randomBytes(256)],
      [
        'bad kind',
        Buffer.concat([complete.subarray(0, 8), Buffer.from([9]), complete.subarray(9)]),
      ],
    ]
    const flipped = Buffer.from(complete)
    flipped[magicSize + 4] = flipped[magicSize + 4]! ^ 1 // rawLength: header CRC must catch it
    cases.push(['header bit flip', flipped])
    const partialGarbage = Buffer.concat([complete.subarray(0, 8), Buffer.from([0x7f, 1, 2])])
    cases.push(['garbage partial header', partialGarbage])
    for (const [, bytes] of cases) {
      const path = nextPath()
      await writeFile(path, bytes)
      await expect(collect(path)).rejects.toThrow()
      await expect(collect(path, { allowIncomplete: true })).rejects.toThrow()
    }
  })

  test('detects event payload and checksum corruption even with allowIncomplete', async () => {
    const complete = await readFile(
      await write([block('events', randomBytes(4096)), block('end', new Uint8Array(0))]),
    )
    expect(complete[magicSize + 1]).toBe(1)
    for (const position of [
      magicSize + headerSize, // raw CRC
      magicSize + headerSize + 4, // compressed CRC
      magicSize + headerSize + 20,
      magicSize + headerSize + 4000,
      magicSize + headerSize + 4100,
    ]) {
      const corrupted = Buffer.from(complete)
      corrupted[position] = corrupted[position]! ^ 0x55
      const path = nextPath()
      await writeFile(path, corrupted)
      await expect(collect(path)).rejects.toThrow()
      await expect(collect(path, { allowIncomplete: true })).rejects.toThrow()
    }
  })

  test('stores a queued event block at quality 10 with the same readback guarantees', async () => {
    const data = Buffer.alloc(32768)
    for (let i = 0; i < data.length; i++) data[i] = ((i >>> 4) ^ (i * 7)) & 255
    const path = nextPath()
    const storage = await createArchiveStorage(path)
    await storage.append(block('events', data), { brotliQuality: 10 })
    await storage.append(block('end', new Uint8Array()))
    await storage.close()
    const file = await readFile(path)
    const [first, end] = blockOffsets(file)
    const expected = zlib.brotliCompressSync(data, {
      params: {
        [zlib.constants.BROTLI_PARAM_QUALITY]: 10,
        [zlib.constants.BROTLI_PARAM_LGWIN]: 22,
        [zlib.constants.BROTLI_PARAM_SIZE_HINT]: data.length,
      },
    })
    expect(file.subarray(first! + headerSize + 8, end!).equals(expected)).toBe(true)
    expect(await collect(path)).toEqual([
      block('events', Uint8Array.from(data)),
      block('end', new Uint8Array()),
    ])
  })

  test('allows dense offline compression of both columnar bootstrap blocks', async () => {
    const path = nextPath()
    const storage = await createArchiveStorage(path)
    const data = Uint8Array.of(3, 1, 4, 1, 5)
    const blocks = [block('masterColumns', data), block('snapshotColumns', data)]
    await expect(
      storage.append(block('metadata', data), { bootstrapCodec: 'brotli' }),
    ).rejects.toThrow(/bootstrap/)
    for (const item of blocks) await storage.append(item, { bootstrapCodec: 'brotli' })
    await storage.append(block('end', new Uint8Array()))
    await storage.close()
    const file = await readFile(path)
    expect(blockOffsets(file).map((offset) => file[offset + 1])).toEqual([1, 1, 0])
    expect(await collect(path)).toEqual([...blocks, block('end', new Uint8Array())])
    file[magicSize] = 1
    file.writeUInt32LE(recrc(file).crc, magicSize + 12)
    const invalid = nextPath()
    await writeFile(invalid, file)
    await expect(collect(invalid)).rejects.toThrow(/codec for block kind/)
  })

  test('reads event blocks written by the original Zstd-only writer', async () => {
    const blockData = randomBytes(256)
    const file = await readFile(
      await write([block('master', blockData), block('end', new Uint8Array())]),
    )
    // In the original format, all block kinds used the same checksummed Zstd payload.
    file[magicSize] = 4
    file.writeUInt32LE(recrc(file).crc, magicSize + 12)
    const path = nextPath()
    await writeFile(path, file)
    expect(await collect(path)).toEqual([
      block('events', Uint8Array.from(blockData)),
      block('end', new Uint8Array()),
    ])
  })

  test('rejects any trailing content after end, before yielding end', async () => {
    const complete = await readFile(await write(sample()))
    for (const extra of [
      Buffer.from([0]),
      randomBytes(40),
      complete.subarray(8, 8 + headerSize + 4),
    ]) {
      const path = nextPath()
      await writeFile(path, Buffer.concat([complete, extra]))
      for (const allowIncomplete of [false, true]) {
        const seen: string[] = []
        await expect(
          (async () => {
            for await (const item of readArchiveStorage(path, { allowIncomplete }))
              seen.push(item.kind)
          })(),
        ).rejects.toThrow(/trailing/)
        expect(seen).toEqual(['metadata', 'master', 'snapshot', 'events'])
      }
    }
  })

  test('rejects a block whose advertised raw length disagrees with its frame', async () => {
    const complete = await readFile(
      await write([
        block('events', text('hello world hello world')),
        block('end', new Uint8Array(0)),
      ]),
    )
    const forged = Buffer.from(complete)
    const view = new DataView(forged.buffer, forged.byteOffset, forged.byteLength)
    view.setUint32(magicSize + 4, 5, true) // too small: decompression is bounded and fails
    const { crc } = recrc(forged)
    view.setUint32(magicSize + 12, crc, true)
    const path = nextPath()
    await writeFile(path, forged)
    await expect(collect(path)).rejects.toThrow()
    await expect(collect(path, { allowIncomplete: true })).rejects.toThrow()
  })

  test('closes the descriptor when the consumer stops early', async () => {
    if (!existsSync('/proc/self/fd')) return
    const path = await write(sample())
    const before = readdirSync('/proc/self/fd').length
    const iterator = readArchiveStorage(path)
    expect((await iterator.next()).value.kind).toBe('metadata')
    expect(readdirSync('/proc/self/fd').length).toBeGreaterThan(before)
    await iterator.return(undefined)
    expect(readdirSync('/proc/self/fd').length).toBe(before)
  })

  test('reports a missing file as a filesystem error', async () => {
    await expect(collect(join(dir, 'missing.bin'))).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(
      createArchiveStorage(join(dir, 'no', 'such', 'dir', 'a.bin')),
    ).rejects.toMatchObject({
      code: 'ENOENT',
    })
  })
})

// Recompute the header CRC for a forged first block (test-local CRC-32).
function recrc(file: Buffer) {
  let crc = 0xffffffff
  for (const byte of file.subarray(magicSize, magicSize + 12)) {
    crc ^= byte
    for (let bit = 0; bit < 8; bit += 1) crc = crc & 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1
  }
  return { crc: (crc ^ 0xffffffff) >>> 0 }
}

describe('runtime without Zstd', () => {
  test('archive calls fail explicitly while the module still imports', async () => {
    vi.resetModules()
    vi.doMock('node:zlib', async (importOriginal) => ({
      ...(await importOriginal<typeof import('node:zlib')>()),
      zstdCompress: undefined,
      zstdDecompress: undefined,
    }))
    try {
      const module = await import('./archive-storage')
      const path = join(dir, 'unsupported.bin')
      await expect(module.createArchiveStorage(path)).rejects.toThrow(/Zstd/)
      expect(existsSync(path)).toBe(false)
      await expect(
        (async () => {
          for await (const _ of module.readArchiveStorage(path)) void _
        })(),
      ).rejects.toThrow(/Zstd/)
    } finally {
      vi.doUnmock('node:zlib')
      vi.resetModules()
    }
  })
})
