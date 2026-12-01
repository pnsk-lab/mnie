import {
  MASTER_RECORD_SIZE,
  type BriskFeedBootstrap,
  type BriskFeedMetadata,
  type BriskScheduleInfo,
} from '@mnie/provider-sbi-sec/brisk'
import {
  decodeArchiveEvents,
  encodeArchiveEvents,
  maxArchiveEventSize,
  type BriskArchiveEvent,
} from './archive-columns'
import {
  createArchiveStorage,
  maxArchiveBlockSize,
  readArchiveStorage,
  type ArchiveStorage,
  type BriskArchiveStoredBlock,
} from './archive-storage'
import { decodeSnapshotColumns, encodeSnapshotColumns, transposeMaster } from './bootstrap-columns'
export type { BriskArchiveEvent } from './archive-columns'
export type BriskArchiveMetadata = BriskFeedMetadata
export type BriskArchiveBootstrap = BriskFeedBootstrap

export type BriskArchiveEndReason =
  | 'market-finished'
  | 'snapshot-only'
  | 'stopped'
  | 'disconnected'
  | 'failed'
  | 'imported'

export type BriskArchiveEntry =
  | ({ kind: 'bootstrap' } & BriskArchiveBootstrap)
  | BriskArchiveEvent
  | { kind: 'end'; reason: BriskArchiveEndReason }

interface ArchiveWriteOptions {
  /** Pass zero for offline conversion. The live writer commits after 10 seconds by default. */
  flushIntervalMs?: number
  onError?: (error: Error) => void
}

const targetBlockSize = 4 * 1024 * 1024
const maxEventsPerBlock = 32_768
const maxQueuedBytes = 2 * (maxArchiveEventSize + 5)
const encode = new TextEncoder()
const decode = new TextDecoder('utf-8', { fatal: true })

const scheduleFields = {
  morning_session_pre_open_time: true,
  morning_session_open_time: true,
  morning_session_close_time: true,
  afternoon_session_pre_open_time: true,
  afternoon_session_open_time: true,
  afternoon_session_pre_close_time: true,
  afternoon_session_close_time: true,
  sq_jump_interval: true,
} satisfies Record<keyof BriskScheduleInfo, true>

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isRecordList(value: unknown): value is Record<string, unknown>[] {
  return Array.isArray(value) && value.every(isRecord)
}

function isSchedule(value: unknown): value is BriskScheduleInfo {
  return (
    isRecord(value) &&
    Object.keys(scheduleFields).every(
      (key) => typeof value[key] === 'number' && Number.isFinite(value[key]),
    )
  )
}

export function parseArchiveMetadata(value: unknown): BriskArchiveMetadata {
  if (!isRecord(value)) throw new Error('invalid BRiSK archive metadata')
  const { date, schedule_info, flex_version, exceptional_sq, base_prices } = value
  if (
    typeof date !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
    typeof flex_version !== 'number' ||
    !Number.isSafeInteger(flex_version) ||
    !isSchedule(schedule_info) ||
    (exceptional_sq !== undefined && !isRecordList(exceptional_sq)) ||
    (base_prices !== undefined && !isRecordList(base_prices))
  ) {
    throw new Error('invalid BRiSK archive metadata')
  }
  return { date, schedule_info, flex_version, exceptional_sq, base_prices }
}

export class BriskArchiveWriter {
  private events: BriskArchiveEvent[] = []
  private bytes = 0
  private inFlight = 0
  private inFlightEvents = 0
  private timer?: ReturnType<typeof setTimeout>
  private readonly pending: Promise<void>[] = []
  private writes = Promise.resolve()
  private finalizing?: Promise<void>
  private failure?: Error

  constructor(
    private readonly storage: ArchiveStorage,
    private readonly flushIntervalMs: number,
    private readonly onError?: (error: Error) => void,
    private readonly mode: 'live' | 'offline' = 'offline',
  ) {}

  /**
   * Copies one event. Await a returned promise before pushing more data.
   * With lookahead, the first block may commit while the producer fills the next.
   */
  append(event: BriskArchiveEvent): Promise<void> | undefined {
    if (this.failure) throw this.failure
    if (this.finalizing) throw new Error('BRiSK archive is closed')
    const size = 5 + ('data' in event ? event.data.length : 0)
    if (size > 5 + maxArchiveEventSize) throw new Error('BRiSK archive event is too large')
    if (
      this.inFlight + this.bytes + size > maxQueuedBytes ||
      this.inFlightEvents + this.events.length >= 2 * maxEventsPerBlock
    ) {
      throw new Error('BRiSK archive writer could not keep up with the stream')
    }
    let rolled = this.bytes && this.bytes + size > targetBlockSize ? this.flush() : undefined
    this.events.push(
      'data' in event
        ? { kind: event.kind, data: Uint8Array.from(event.data) }
        : { kind: event.kind },
    )
    this.bytes += size
    if (this.bytes >= targetBlockSize || this.events.length >= maxEventsPerBlock) {
      rolled = this.flush()
    } else if (!this.timer && this.flushIntervalMs > 0) {
      this.timer = setTimeout(() => {
        this.flush()
      }, this.flushIntervalMs)
    }
    if (this.mode === 'offline') return rolled
    return this.pending.length > 1 ? this.pending[0] : undefined
  }

  private flush() {
    clearTimeout(this.timer)
    this.timer = undefined
    if (!this.events.length) return this.writes

    const events = this.events
    const size = this.bytes
    this.events = []
    this.bytes = 0
    const brotliQuality = this.mode === 'live' && this.pending.length ? 10 : 11
    this.inFlight += size
    this.inFlightEvents += events.length
    this.writes = this.writes
      .then(() =>
        this.storage.append(
          { kind: 'events', data: encodeArchiveEvents(events) },
          { brotliQuality },
        ),
      )
      .finally(() => {
        this.inFlight -= size
        this.inFlightEvents -= events.length
        this.pending.shift()
      })
    this.pending.push(this.writes)
    void this.writes.catch((cause: unknown) => {
      if (this.failure) return
      this.failure = cause instanceof Error ? cause : new Error(String(cause))
      this.onError?.(this.failure)
    })
    return this.writes
  }

  /** Omitting the reason flushes the recoverable prefix without marking the archive complete. */
  close(reason?: BriskArchiveEndReason): Promise<void> {
    this.finalizing ??= this.finish(reason)
    return this.finalizing
  }

  private async finish(reason?: BriskArchiveEndReason) {
    try {
      await this.flush()
      if (reason !== undefined)
        await this.storage.append({ kind: 'end', data: encode.encode(reason) })
    } catch (error) {
      await closeAfterError(this.storage, error)
    }
    await this.storage.close()
  }
}

async function closeAfterError(storage: ArchiveStorage, error: unknown): Promise<never> {
  try {
    await storage.close()
  } catch (closeError) {
    throw new AggregateError([error, closeError], 'BRiSK archive write and close failed', {
      cause: error,
    })
  }
  throw error
}

export function createBriskArchive(
  path: string,
  bootstrap: BriskArchiveBootstrap,
  options: ArchiveWriteOptions = {},
) {
  return createArchiveWriter(path, bootstrap, 'offline', options)
}

export async function createArchiveWriter(
  path: string,
  bootstrap: BriskArchiveBootstrap,
  mode: 'live' | 'offline',
  { flushIntervalMs = 10_000, onError }: ArchiveWriteOptions = {},
) {
  if (
    !Number.isSafeInteger(flushIntervalMs) ||
    flushIntervalMs < 0 ||
    flushIntervalMs > 2 ** 31 - 1
  ) {
    throw new Error('invalid BRiSK archive flush interval')
  }
  const metadata = parseArchiveMetadata(bootstrap.metadata)
  const storage = await createArchiveStorage(path)
  try {
    await storage.append({ kind: 'metadata', data: encode.encode(JSON.stringify(metadata)) })
    const { master, snapshot } = bootstrap
    const columnar = metadata.flex_version === 18000
    const compression = mode === 'offline' ? { bootstrapCodec: 'brotli' as const } : undefined
    if (
      columnar &&
      master.length <= maxArchiveBlockSize &&
      master.length % MASTER_RECORD_SIZE === 0
    ) {
      await storage.append(
        { kind: 'masterColumns', data: transposeMaster(master, false) },
        compression,
      )
    } else {
      await storage.append({ kind: 'master', data: master })
    }
    const columns = columnar ? encodeSnapshotColumns(snapshot, metadata.schedule_info) : undefined
    await storage.append(
      columns ? { kind: 'snapshotColumns', data: columns } : { kind: 'snapshot', data: snapshot },
      columns ? compression : undefined,
    )
    return new BriskArchiveWriter(storage, flushIntervalMs, onError, mode)
  } catch (error) {
    return closeAfterError(storage, error)
  }
}

async function requireBlock(
  blocks: AsyncGenerator<BriskArchiveStoredBlock>,
  kind: BriskArchiveStoredBlock['kind'],
  other?: BriskArchiveStoredBlock['kind'],
) {
  const block = await blocks.next()
  if (block.done || (block.value.kind !== kind && block.value.kind !== other)) {
    throw new Error(`BRiSK archive is missing its ${kind} block`)
  }
  return block.value
}

export async function* readBriskArchive(
  path: string,
  options: { allowIncomplete?: boolean } = {},
): AsyncGenerator<BriskArchiveEntry> {
  const blocks = readArchiveStorage(path, options)
  try {
    const metadata = parseArchiveMetadata(
      JSON.parse(decode.decode((await requireBlock(blocks, 'metadata')).data)),
    )
    const masterBlock = await requireBlock(blocks, 'master', 'masterColumns')
    const master =
      masterBlock.kind === 'masterColumns'
        ? transposeMaster(masterBlock.data, true)
        : masterBlock.data
    const snapshotBlock = await requireBlock(blocks, 'snapshot', 'snapshotColumns')
    const snapshot =
      snapshotBlock.kind === 'snapshotColumns'
        ? decodeSnapshotColumns(snapshotBlock.data, metadata.schedule_info)
        : snapshotBlock.data
    yield { kind: 'bootstrap', metadata, master, snapshot }
    for await (const block of blocks) {
      if (block.kind === 'events') {
        yield* decodeArchiveEvents(block.data)
      } else if (block.kind === 'end') {
        const reason = decode.decode(block.data)
        switch (reason) {
          case 'market-finished':
          case 'snapshot-only':
          case 'stopped':
          case 'disconnected':
          case 'failed':
          case 'imported':
            yield { kind: 'end', reason }
            return
          default:
            throw new Error('invalid BRiSK archive end reason')
        }
      } else {
        throw new Error(`unexpected BRiSK archive ${block.kind} block`)
      }
    }
  } finally {
    await blocks.return(undefined)
  }
}
