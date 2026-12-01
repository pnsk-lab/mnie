import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  createBriskArchive,
  parseArchiveMetadata,
  readBriskArchive,
  type BriskArchiveBootstrap,
  type BriskArchiveEvent,
  type BriskArchiveEntry,
  type BriskArchiveWriter,
} from './archive'
import { maxArchiveEventSize } from './archive-columns'

const legacyKinds = { feed: 1, catchUp: 2, begin: 3, snapshot: 4 }

async function legacyBootstrap(dir: string): Promise<BriskArchiveBootstrap> {
  const [json, master, snapshot] = await Promise.all([
    readFile(join(dir, 'market.json'), 'utf8'),
    readFile(join(dir, 'master.bin')),
    readFile(join(dir, 'snapshot.bin')),
  ])
  const original: unknown = JSON.parse(json)
  const metadata = parseArchiveMetadata(original)
  assert.deepEqual(
    JSON.parse(JSON.stringify(metadata)),
    original,
    'unsupported legacy market metadata',
  )
  return { metadata, master, snapshot }
}

async function* legacyEvents(dir: string): AsyncGenerator<BriskArchiveEvent> {
  const header = Buffer.allocUnsafe(5)
  let headerBytes = 0
  let payload: Buffer | undefined
  let received = 0
  for await (const chunk of createReadStream(join(dir, 'events.bin'), {
    highWaterMark: 1024 * 1024,
  })) {
    let offset = 0
    while (offset < chunk.length) {
      if (headerBytes < header.length) {
        const count = Math.min(header.length - headerBytes, chunk.length - offset)
        chunk.copy(header, headerBytes, offset, offset + count)
        headerBytes += count
        offset += count
        if (headerBytes < header.length) continue
      }
      const kind = header[0]!
      const size = header.readUInt32LE(1)
      if (size > maxArchiveEventSize) throw new Error('legacy BRiSK frame exceeds maximum size')
      if (kind === legacyKinds.feed || kind === legacyKinds.catchUp) {
        const count = Math.min(size - received, chunk.length - offset)
        const part = chunk.subarray(offset, offset + count)
        offset += count
        if (payload || count !== size) {
          payload ??= Buffer.allocUnsafe(size)
          payload.set(part, received)
        }
        received += count
        if (received < size) continue
        yield { kind: kind === legacyKinds.feed ? 'feed' : 'catchUp', data: payload ?? part }
      } else if ((kind === legacyKinds.begin || kind === legacyKinds.snapshot) && size === 0) {
        yield { kind: kind === legacyKinds.begin ? 'begin' : 'snapshot' }
      } else {
        throw new Error(`unknown legacy BRiSK event ${kind}`)
      }
      headerBytes = 0
      received = 0
      payload = undefined
    }
  }
  if (headerBytes) throw new Error('legacy BRiSK archive ends mid-frame')
}

async function writeEntries(entries: AsyncIterable<BriskArchiveEntry>, target: string) {
  let writer: BriskArchiveWriter | undefined
  try {
    for await (const entry of entries) {
      if (entry.kind === 'bootstrap') {
        writer = await createBriskArchive(target, entry, { flushIntervalMs: 0 })
        continue
      }
      if (!writer) throw new Error('missing BRiSK bootstrap')
      if (entry.kind === 'end') {
        await writer.close(entry.reason)
        return
      }
      const commit = writer.append(entry)
      if (commit) await commit
    }
    throw new Error('missing BRiSK end marker')
  } catch (error) {
    try {
      await writer?.close()
    } catch (closeError) {
      if (error !== closeError)
        throw new AggregateError([error, closeError], 'BRiSK conversion and close failed', {
          cause: error,
        })
    }
    throw error
  }
}

export function repackBriskArchive(source: string, target: string) {
  return writeEntries(readBriskArchive(source), target)
}

export function importLegacyBriskArchive(dir: string, target: string) {
  async function* entries(): AsyncGenerator<BriskArchiveEntry> {
    yield { kind: 'bootstrap', ...(await legacyBootstrap(dir)) }
    yield* legacyEvents(dir)
    yield { kind: 'end', reason: 'imported' }
  }
  return writeEntries(entries(), target)
}

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')

export async function verifyBriskArchive(path: string, legacyDir?: string) {
  const hash = createHash('sha256')
  const header = Buffer.alloc(5)
  const events = { feed: 0, catchUp: 0, begin: 0, snapshot: 0 }
  let bootstrap: BriskArchiveBootstrap | undefined
  let reason: string | undefined
  for await (const item of readBriskArchive(path)) {
    if (item.kind === 'bootstrap') {
      bootstrap = item
    } else if (item.kind === 'end') {
      reason = item.reason
    } else {
      events[item.kind]++
      header.writeUInt8(legacyKinds[item.kind])
      header.writeUInt32LE('data' in item ? item.data.length : 0, 1)
      hash.update(header)
      if ('data' in item) hash.update(item.data)
    }
  }
  if (!bootstrap) throw new Error('BRiSK archive has no bootstrap')
  const { metadata, master, snapshot } = bootstrap
  const hashes = { master: sha256(master), snapshot: sha256(snapshot), events: hash.digest('hex') }
  if (legacyDir) {
    const legacy = await legacyBootstrap(legacyDir)
    assert.deepEqual(metadata, legacy.metadata, 'market metadata differs')
    const expected = createHash('sha256')
    for await (const chunk of createReadStream(join(legacyDir, 'events.bin')))
      expected.update(chunk)
    assert.deepEqual(hashes, {
      master: sha256(legacy.master),
      snapshot: sha256(legacy.snapshot),
      events: expected.digest('hex'),
    })
  }
  return { tradingDate: metadata.date, events, hashes, reason, matchesLegacy: !!legacyDir }
}
