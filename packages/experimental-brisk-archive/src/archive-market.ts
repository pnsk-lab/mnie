import {
  BriskNativeDecoder,
  BriskRealtimeConnection,
  type BriskTrade,
  type SbiSession,
} from '@mnie/provider-sbi-sec/brisk'
import {
  createArchiveWriter,
  readBriskArchive,
  type BriskArchiveEndReason,
  type BriskArchiveMetadata,
  type BriskArchiveWriter,
} from './archive'

/** Record one BRiSK session's bootstrap, inbound binary frames and HTTP catch-up data for all instruments. */
export async function recordBriskArchive(
  session: SbiSession,
  path: string,
  options: { signal?: AbortSignal; liveOnly?: boolean } = {},
) {
  const abort = new AbortController()
  const signal = options.signal ? AbortSignal.any([options.signal, abort.signal]) : abort.signal
  let writer: BriskArchiveWriter | undefined
  let snapshotOnly = false
  let interrupted: BriskArchiveEndReason = 'failed'
  let result

  try {
    const connection = await BriskRealtimeConnection.connect(
      session,
      {
        signal,
        liveOnly: options.liveOnly,
        onError(error) {
          abort.abort(error)
        },
      },
      {
        async start(bootstrap) {
          writer = await createArchiveWriter(path, bootstrap, 'live', {
            onError: (error) => abort.abort(error),
          })
        },
        append(event) {
          if (!writer) throw new Error('BRiSK archive has no bootstrap')
          if (event.kind === 'snapshot') snapshotOnly = true
          return writer.append(event)
        },
      },
    )
    const close = await connection.closed
    abort.signal.throwIfAborted()
    let reason: BriskArchiveEndReason
    if (snapshotOnly) reason = 'snapshot-only'
    else if (options.signal?.aborted) reason = 'stopped'
    else if (close.code === 1000 && connection.sessionDone) reason = 'market-finished'
    else {
      interrupted = 'disconnected'
      throw new Error(`BRiSK archive stream ended before market close (code ${close.code})`)
    }
    result = { ...connection.boot, marketTimeUs: connection.marketTimeUs, reason }
  } catch (error) {
    if (options.signal?.aborted && !abort.signal.aborted) interrupted = 'stopped'
    try {
      await writer?.close(interrupted)
    } catch (closeError) {
      if (closeError !== error) {
        throw new AggregateError([error, closeError], 'BRiSK recording and finalization failed', {
          cause: error,
        })
      }
    }
    throw error
  }
  await writer?.close(result.reason)
  return result
}

export interface BriskArchiveReplay extends Pick<
  BriskRealtimeConnection,
  'master' | 'marketTimeUs' | 'sessionDone' | 'quote' | 'orderBook' | 'ohlc'
> {
  metadata: BriskArchiveMetadata
  reason: BriskArchiveEndReason | undefined
  hasIncompleteRecord: boolean
}

/** Reconstruct the market state by replaying the stored feed and catch-up bytes in order. */
export async function replayBriskArchive(
  path: string,
  options: {
    allowIncomplete?: boolean
    retainQuoteHistory?: boolean | readonly string[]
    onTrade?: (trade: BriskTrade) => void
    signal?: AbortSignal
  } = {},
): Promise<BriskArchiveReplay> {
  const entries = readBriskArchive(path, { allowIncomplete: options.allowIncomplete })
  try {
    options.signal?.throwIfAborted()
    const first = await entries.next()
    if (first.done || first.value.kind !== 'bootstrap') {
      throw new Error('BRiSK archive has no bootstrap')
    }
    const { metadata, master, snapshot } = first.value
    const history = options.retainQuoteHistory
    const decoder = new BriskNativeDecoder(
      master,
      snapshot,
      metadata.flex_version,
      metadata.schedule_info,
      metadata,
      {},
      typeof history === 'object' ? new Set(history) : history,
    )
    let phase: 'initializing' | 'snapshot' | 'streaming' = 'initializing'
    let reason: BriskArchiveEndReason | undefined
    for await (const entry of entries) {
      options.signal?.throwIfAborted()
      switch (entry.kind) {
        case 'feed':
          if (phase === 'snapshot') throw new Error('BRiSK snapshot archive contains feed data')
          decoder.feed(entry.data)
          break
        case 'catchUp':
          if (phase !== 'initializing') throw new Error('unexpected BRiSK catch-up in archive')
          decoder.catchUp(entry.data)
          break
        case 'begin':
        case 'snapshot':
          if (phase !== 'initializing') throw new Error('duplicate BRiSK archive start event')
          if (entry.kind === 'begin') {
            decoder.begin()
            phase = 'streaming'
          } else {
            decoder.beginSnapshot()
            phase = 'snapshot'
          }
          if (options.onTrade) {
            for (const trade of decoder.history()) options.onTrade(trade)
          }
          break
        case 'end':
          reason = entry.reason
          break
        default:
          throw new Error('duplicate BRiSK archive bootstrap')
      }
      if (phase !== 'initializing') {
        for (const trade of decoder.trades()) options.onTrade?.(trade)
        decoder.changed()
      }
    }
    if (phase === 'initializing') throw new Error('BRiSK archive never reached its start event')
    if (
      decoder.hasIncompleteRecord &&
      (reason === 'market-finished' || reason === 'snapshot-only' || reason === 'imported')
    ) {
      throw new Error('BRiSK archive ends mid-record')
    }
    const issueId = (code: string) => {
      const issue = decoder.master.find((item) => item.code === code)
      if (!issue) throw new Error(`issue code ${code} is not in the BRiSK archive master`)
      return issue.issueId
    }
    return {
      metadata,
      master: decoder.master,
      marketTimeUs: decoder.time(),
      sessionDone: decoder.sessionDone,
      hasIncompleteRecord: decoder.hasIncompleteRecord,
      reason,
      quote: (code: string, frame?: number) => decoder.quote(issueId(code), frame),
      orderBook: (code: string, frame?: number) => decoder.orderBook(issueId(code), frame),
      ohlc: (code: string) => decoder.ohlc(issueId(code)),
    }
  } finally {
    await entries.return(undefined)
  }
}
