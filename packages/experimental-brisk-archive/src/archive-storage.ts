import { constants as fsConstants } from 'node:fs'
import { open } from 'node:fs/promises'
import type { FileHandle } from 'node:fs/promises'
import { promisify } from 'node:util'
import * as zlib from 'node:zlib'

/*
 * On-disk layout of a BRiSK archive (all integers little-endian):
 *
 *   file   := magic block*
 *   magic  := "BRISKAR1"                      8 bytes, version is part of the magic
 *   block  := header payload
 *   header := kind        u8                  1 metadata, 2 master, 3 snapshot, 4 events, 5 end
 *                                             6 columnar master, 7 columnar snapshot
 *             codec       u8                  0 checksummed Zstd, 1 Brotli with CRC-32
 *             reserved    u8[2]               must be zero
 *             rawLength   u32                 decompressed size, <= maxArchiveBlockSize
 *             storedLength u32                payload size, <= storedLimit(rawLength)
 *             headerCrc   u32                 CRC-32 (IEEE) of the preceding 12 header bytes
 *   payload:= one independent Zstd frame, or CRC-32(raw) + CRC-32(compressed) + Brotli bytes
 *
 * Every block is compressed on its own, so a reader can bound memory per block and a torn
 * tail only loses the last block. The `end` block is terminal: nothing may follow it.
 * Block ordering above the framing (metadata, master, snapshot, events, end) is enforced
 * by the higher-level archive reader, not here.
 */

export const maxArchiveBlockSize = 128 * 1024 * 1024

export type BriskArchiveStoredBlock = {
  kind: 'metadata' | 'master' | 'snapshot' | 'events' | 'end' | 'masterColumns' | 'snapshotColumns'
  data: Uint8Array
}

type CompressionOptions = {
  brotliQuality?: 10 | 11
  bootstrapCodec?: 'brotli'
}

export type ArchiveStorage = {
  append(block: BriskArchiveStoredBlock, options?: CompressionOptions): Promise<void>
  close(): Promise<void>
}

type BlockKind = BriskArchiveStoredBlock['kind']

const magic = new TextEncoder().encode('BRISKAR1')
const headerSize = 16
const zstdLevel = 9
const brotliCodec = 1
const brotliPrefixSize = 8
const compressBrotli = promisify(zlib.brotliCompress)
const decompressBrotli = promisify(zlib.brotliDecompress)
const kindCodes: Record<BlockKind, number> = {
  metadata: 1,
  master: 2,
  snapshot: 3,
  events: 4,
  end: 5,
  masterColumns: 6,
  snapshotColumns: 7,
}
const kindNames = new Map<number, BlockKind>(
  (Object.keys(kindCodes) as BlockKind[]).map((kind) => [kindCodes[kind], kind]),
)
const zstdMagic = 0xfd2fb528
const zstdChecksumFlag = 0x04

export class ArchiveStorageUnsupportedRuntimeError extends Error {
  override readonly name = 'ArchiveStorageUnsupportedRuntimeError'
}

type ZstdCallback = (error: Error | null, result: Buffer) => void
type ZstdFunction = (buffer: Uint8Array, options: object, callback: ZstdCallback) => void
type ZstdApi = {
  compress: ZstdFunction
  decompress: ZstdFunction
  checksumFlag: number
  level: number
}

// Zstd landed in node:zlib in Node 22.15 / 23.8 and in Bun. Probe at call time through the
// namespace so importing this module never fails on runtimes without it.
function zstdApi(): ZstdApi {
  const api = zlib as unknown as {
    zstdCompress?: unknown
    zstdDecompress?: unknown
    constants?: Record<string, unknown>
  }
  const checksumFlag = api.constants?.ZSTD_c_checksumFlag
  const level = api.constants?.ZSTD_c_compressionLevel
  if (
    typeof api.zstdCompress !== 'function' ||
    typeof api.zstdDecompress !== 'function' ||
    typeof checksumFlag !== 'number' ||
    typeof level !== 'number'
  ) {
    throw new ArchiveStorageUnsupportedRuntimeError(
      'BRiSK archive storage requires node:zlib Zstd support (Node >=22.15, >=23.8, or Bun); this runtime has none',
    )
  }
  return {
    compress: api.zstdCompress as ZstdFunction,
    decompress: api.zstdDecompress as ZstdFunction,
    checksumFlag,
    level,
  }
}

function runZstd(fn: ZstdFunction, input: Uint8Array, options: object): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    fn(input, options, (error, result) => (error ? reject(error) : resolve(result)))
  })
}

function storedLimit(rawLength: number) {
  return rawLength + (rawLength >>> 6) + 1024
}

function view(data: Uint8Array) {
  return new DataView(data.buffer, data.byteOffset, data.byteLength)
}

function hasChecksummedZstdFrame(frame: Uint8Array) {
  return (
    frame.length >= 5 &&
    view(frame).getUint32(0, true) === zstdMagic &&
    (frame[4]! & zstdChecksumFlag) !== 0
  )
}

async function writeFully(handle: FileHandle, data: Uint8Array, position: number) {
  let written = 0
  while (written < data.length) {
    const { bytesWritten } = await handle.write(
      data,
      written,
      data.length - written,
      position + written,
    )
    if (bytesWritten <= 0) throw new Error('BRiSK archive write made no progress')
    written += bytesWritten
  }
}

// Reads up to `length` bytes at `position`, looping over short reads; fewer only at EOF.
async function readFully(handle: FileHandle, length: number, position: number) {
  const buffer = Buffer.allocUnsafe(length)
  let read = 0
  while (read < length) {
    const { bytesRead } = await handle.read(buffer, read, length - read, position + read)
    if (bytesRead === 0) break
    read += bytesRead
  }
  return read === length ? buffer : buffer.subarray(0, read)
}

class FileArchiveStorage implements ArchiveStorage {
  private offset = magic.length
  private ended = false
  private busy = false
  private closed = false
  private failure?: unknown

  private readonly handle: FileHandle
  private readonly zstd: ZstdApi

  constructor(handle: FileHandle, zstd: ZstdApi) {
    this.handle = handle
    this.zstd = zstd
  }

  async append(
    block: BriskArchiveStoredBlock,
    { brotliQuality = 11, bootstrapCodec }: CompressionOptions = {},
  ) {
    if (this.closed) throw new Error('BRiSK archive storage is closed')
    if (this.failure !== undefined) {
      throw new Error('BRiSK archive storage failed earlier and cannot accept more blocks', {
        cause: this.failure,
      })
    }
    if (this.ended) throw new Error('BRiSK archive end block was already written')
    if (this.busy) throw new Error('BRiSK archive append calls must not overlap')
    const code = kindCodes[block.kind]
    if (code === undefined)
      throw new Error(`unknown BRiSK archive block kind: ${String(block.kind)}`)
    if (!(block.data instanceof Uint8Array))
      throw new Error('BRiSK archive block data must be a Uint8Array')
    if (block.data.length > maxArchiveBlockSize) {
      throw new Error(`BRiSK archive block exceeds ${maxArchiveBlockSize} bytes`)
    }
    this.busy = true
    try {
      if (
        bootstrapCodec !== undefined &&
        block.kind !== 'masterColumns' &&
        block.kind !== 'snapshotColumns'
      ) {
        throw new Error('BRiSK bootstrap compression requires columnar master or snapshot data')
      }
      const useBrotli = block.kind === 'events' || bootstrapCodec === 'brotli'
      let compressed: Buffer
      if (useBrotli) {
        compressed = await compressBrotli(block.data, {
          params: {
            [zlib.constants.BROTLI_PARAM_QUALITY]: block.kind === 'events' ? brotliQuality : 11,
            [zlib.constants.BROTLI_PARAM_LGWIN]: 22,
            [zlib.constants.BROTLI_PARAM_SIZE_HINT]: block.data.length,
          },
        })
      } else {
        compressed = await runZstd(this.zstd.compress, block.data, {
          params: { [this.zstd.level]: zstdLevel, [this.zstd.checksumFlag]: 1 },
          pledgedSrcSize: block.data.length,
        })
        if (!hasChecksummedZstdFrame(compressed)) {
          throw new Error('Zstd runtime did not produce a checksummed frame')
        }
      }
      const prefixSize = useBrotli ? brotliPrefixSize : 0
      const storedLength = prefixSize + compressed.length
      if (storedLength > storedLimit(block.data.length)) {
        throw new Error('compressed BRiSK archive block exceeds its storage bound')
      }
      const frame = Buffer.allocUnsafe(headerSize + storedLength)
      frame.fill(0, 0, headerSize)
      frame[0] = code
      frame[1] = useBrotli ? brotliCodec : 0
      frame.writeUInt32LE(block.data.length, 4)
      frame.writeUInt32LE(storedLength, 8)
      frame.writeUInt32LE(zlib.crc32(frame.subarray(0, 12)), 12)
      if (useBrotli) {
        frame.writeUInt32LE(zlib.crc32(block.data), headerSize)
        frame.writeUInt32LE(zlib.crc32(compressed), headerSize + 4)
      }
      compressed.copy(frame, headerSize + prefixSize)
      try {
        await writeFully(this.handle, frame, this.offset)
        await this.handle.sync()
      } catch (error) {
        // The tail may be torn; refuse further writes so it stays the last block.
        this.failure = error
        throw error
      }
      this.offset += frame.length
      if (block.kind === 'end') this.ended = true
    } finally {
      this.busy = false
    }
  }

  async close() {
    if (this.closed) return
    this.closed = true
    await this.handle.close()
  }
}

export async function createArchiveStorage(path: string): Promise<ArchiveStorage> {
  const zstd = zstdApi()
  // O_EXCL: never overwrite or follow an existing path. 0600: owner-only.
  const handle = await open(
    path,
    fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL,
    0o600,
  )
  try {
    await writeFully(handle, magic, 0)
    await handle.sync()
  } catch (error) {
    await handle.close().catch(() => undefined)
    throw error
  }
  return new FileArchiveStorage(handle, zstd)
}

function isPrefix(partial: Uint8Array, full: Uint8Array) {
  return partial.every((byte, index) => byte === full[index])
}

export async function* readArchiveStorage(
  path: string,
  options: { allowIncomplete?: boolean } = {},
): AsyncGenerator<BriskArchiveStoredBlock> {
  const allowIncomplete = options.allowIncomplete === true
  const zstd = zstdApi()
  const handle = await open(path, fsConstants.O_RDONLY)
  try {
    if (!(await handle.stat()).isFile()) throw new Error('BRiSK archive path is not a regular file')
    const truncated = (what: string) => {
      if (!allowIncomplete) throw new Error(`BRiSK archive is truncated: ${what}`)
    }

    const head = await readFully(handle, magic.length, 0)
    if (head.length < magic.length) {
      if (!isPrefix(head, magic)) throw new Error('invalid BRiSK archive magic')
      truncated('incomplete magic')
      return
    }
    if (!isPrefix(head, magic)) throw new Error('invalid BRiSK archive magic')

    let offset = magic.length
    while (true) {
      const header = await readFully(handle, headerSize, offset)
      if (header.length === 0) {
        truncated('missing end marker')
        return
      }
      // Validate whatever header bytes exist so garbage is never mistaken for a torn tail.
      if (!kindNames.has(header[0]!)) throw new Error('invalid BRiSK archive block kind')
      if (
        (header.length > 1 && header[1] !== 0 && header[1] !== brotliCodec) ||
        header.subarray(2, 4).some((byte) => byte !== 0)
      ) {
        throw new Error('invalid BRiSK archive block header')
      }
      if (header.length < headerSize) {
        truncated('incomplete block header')
        return
      }
      const fields = view(header)
      if (fields.getUint32(12, true) !== zlib.crc32(header.subarray(0, 12))) {
        throw new Error('BRiSK archive block header checksum mismatch')
      }
      const kind = kindNames.get(header[0]!)!
      const useBrotli = header[1] === brotliCodec
      if (
        useBrotli &&
        kind !== 'events' &&
        kind !== 'masterColumns' &&
        kind !== 'snapshotColumns'
      ) {
        throw new Error('invalid BRiSK archive codec for block kind')
      }
      const rawLength = fields.getUint32(4, true)
      const storedLength = fields.getUint32(8, true)
      if (rawLength > maxArchiveBlockSize)
        throw new Error('BRiSK archive block exceeds maximum size')
      if (storedLength === 0 || storedLength > storedLimit(rawLength)) {
        throw new Error('invalid BRiSK archive stored block length')
      }

      const payloadOffset = offset + headerSize
      // Check the size first so a torn tail never allocates its advertised length.
      if (payloadOffset + storedLength > (await handle.stat()).size) {
        truncated('incomplete block payload')
        return
      }
      const payload = await readFully(handle, storedLength, payloadOffset)
      if (payload.length < storedLength) {
        truncated('incomplete block payload')
        return
      }
      if (useBrotli) {
        if (
          payload.length <= brotliPrefixSize ||
          zlib.crc32(payload.subarray(brotliPrefixSize)) !== payload.readUInt32LE(4)
        ) {
          throw new Error('BRiSK archive Brotli payload checksum mismatch')
        }
      } else if (!hasChecksummedZstdFrame(payload)) {
        throw new Error('invalid BRiSK archive block frame')
      }
      let data: Buffer
      try {
        const options = { maxOutputLength: Math.max(1, rawLength) }
        data = useBrotli
          ? await decompressBrotli(payload.subarray(brotliPrefixSize), options)
          : await runZstd(zstd.decompress, payload, options)
      } catch (error) {
        throw new Error('BRiSK archive block failed to decompress', { cause: error })
      }
      if (useBrotli && zlib.crc32(data) !== payload.readUInt32LE(0)) {
        throw new Error('BRiSK archive Brotli raw checksum mismatch')
      }
      if (data.length !== rawLength) throw new Error('BRiSK archive block length mismatch')

      offset = payloadOffset + storedLength
      if (kind === 'end') {
        // End must be terminal: check before the caller ever sees it.
        const trailing = await readFully(handle, 1, offset)
        if (trailing.length !== 0)
          throw new Error('BRiSK archive has trailing bytes after end marker')
        yield { kind, data: new Uint8Array(data.buffer, data.byteOffset, data.byteLength) }
        return
      }
      yield { kind, data: new Uint8Array(data.buffer, data.byteOffset, data.byteLength) }
    }
  } finally {
    await handle.close()
  }
}
