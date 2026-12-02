import { BriskNativeDecoder } from './native-decoder'
import WebSocket from 'ws'
import type { SbiSession } from '../types'
import type {
  BriskBoard,
  BriskBootData,
  BriskMasterIssue,
  BriskQuote,
  BriskScheduleInfo,
  BriskTrade,
} from './protocol'
import { ensureBriskSession } from '../methods/index'

export interface BriskFeedMetadata extends BriskBootData {
  date: string
  flex_version: number
  schedule_info: BriskScheduleInfo
}

export interface BriskFeedBootstrap {
  metadata: BriskFeedMetadata
  master: Uint8Array
  snapshot: Uint8Array
}

export type BriskFeedEvent =
  | { kind: 'feed' | 'catchUp'; data: Uint8Array }
  | { kind: 'begin' | 'snapshot' }

/** Receive the inputs to the decoder, in order, before symbol filtering. Treat bytes as read-only. */
export interface BriskFeedTap {
  start(bootstrap: BriskFeedBootstrap): Promise<void>
  /** Return a promise to pause socket reads until the consumer has capacity again. */
  append(event: BriskFeedEvent): Promise<void> | undefined
}

export interface BriskRealtimeConnectOptions {
  /** Issue codes to emit. Omitting this emits every issue in the market master. */
  issueCodes?: string[]
  /** Keep snapshot and live updates for frame lookups on the selected issues. */
  retainQuoteHistory?: boolean
  liveOnly?: boolean
  onMasterIssue?: (issue: BriskMasterIssue) => void
  onQuote?: (quote: BriskQuote, tradingDate: string) => void
  onOrderBook?: (code: string, book: BriskBoard) => void
  onTrade?: (trade: BriskTrade) => void
  onHeartbeat?: (serverTimeNanoseconds: bigint) => void
  /** Called when a control record updates an issue’s price limits. */
  onPriceLimits?: (issue: BriskMasterIssue) => void
  /** Called when the stream adds an issue to the market master. */
  onIssueAdded?: (issue: BriskMasterIssue) => void
  onMarketFinished?: () => void
  onClose?: (close: { code: number; reason: string }) => void
  onError?: (error: Error) => void
  signal?: AbortSignal
}

export interface BriskRealtimeBoot {
  tradingDate: string
  series?: number
  protocolVersion: number
  masterIssueCount: number
}

interface FrontendBootResponse {
  user_id: string
  identity: string
  csrf_token: string
  api_token: string
  api_endpoint: string
  api_local_prefer?: boolean
}

interface AppBootResponse {
  date: string
  session_status?: string
  ws_url?: string
  master: string
  snapshot: string
  series?: number
  flex_version?: number
  schedule_info: BriskScheduleInfo
  exceptional_sq?: Array<Record<string, unknown>>
  base_prices?: Array<Record<string, unknown>>
}

const jsonHeaders = {
  accept: 'application/json',
}

const responseError = async (response: Response, what: string) => {
  const body = await response.text().catch(() => '')
  throw new Error(
    `${what} failed with HTTP ${response.status}${body ? `: ${body.slice(0, 300)}` : ''}`,
  )
}

const fetchJson = async <T>(
  url: URL,
  headers: Record<string, string>,
  what: string,
  signal?: AbortSignal,
): Promise<T> => {
  const response = await fetch(url, { headers: { ...jsonHeaders, ...headers }, signal })
  if (!response.ok) await responseError(response, what)
  return (await response.json()) as T
}

const fetchBytes = async (
  url: URL,
  headers: Record<string, string>,
  what: string,
  signal?: AbortSignal,
) => {
  const response = await fetch(url, { headers, signal })
  if (!response.ok) await responseError(response, what)
  return new Uint8Array(await response.arrayBuffer())
}

export const resolveBriskApiBase = (
  apiEndpoint: string,
  localBaseUrl: string,
  preferLocal?: boolean,
) => {
  if (preferLocal) return localBaseUrl
  const url = new URL(apiEndpoint)
  if (
    url.protocol !== 'https:' ||
    !(url.hostname === 'brisk.jp' || url.hostname.endsWith('.brisk.jp')) ||
    url.username ||
    url.password
  ) {
    throw new Error(`refusing BRiSK API endpoint outside brisk.jp: ${apiEndpoint}`)
  }
  return url.origin
}

export const resolveBriskWebSocketUrl = (wsUrl: string, apiEndpoint: string) => {
  const base = apiEndpoint.startsWith('https://') ? apiEndpoint.replace(/^https:/, 'wss:') : null
  if (!base) throw new Error(`BRiSK API endpoint is not an HTTPS origin: ${apiEndpoint}`)
  const url = new URL(wsUrl, base)
  if (
    url.protocol !== 'wss:' ||
    !(url.hostname === 'brisk.jp' || url.hostname.endsWith('.brisk.jp'))
  ) {
    throw new Error(`refusing BRiSK WebSocket URL outside brisk.jp: ${url.toString()}`)
  }
  return url
}

export const resolveBriskRealtimeRoute = (wsPath: string, apiEndpoint: string, series?: number) => {
  const wsUrl = resolveBriskWebSocketUrl(wsPath, apiEndpoint)
  if (wsUrl.pathname.endsWith('/realtime')) {
    wsUrl.pathname += '/0'
    return { wsUrl, series: undefined }
  }
  return { wsUrl, series }
}

export const createBriskCatchUpRequest = (
  lagging: Array<{ issueId: number; from: number; to: number }>,
) => ({
  issue_ids: lagging.map((issue) => issue.issueId),
  update_numbers_from: lagging.map((issue) => issue.from),
  update_numbers_to: lagging.map((issue) => issue.to),
})

export class BriskRealtimeConnection {
  readonly boot: BriskRealtimeBoot
  readonly master: BriskMasterIssue[]
  readonly closed: Promise<{ code: number; reason: string }>

  private readonly ws?: WebSocket
  private closing = false
  private readonly decoder: BriskNativeDecoder
  private resolveClosed!: (close: { code: number; reason: string }) => void

  private constructor(
    ws: WebSocket | undefined,
    decoder: BriskNativeDecoder,
    boot: BriskRealtimeBoot,
    readonly schedule: BriskScheduleInfo,
  ) {
    this.ws = ws
    this.decoder = decoder
    this.boot = boot
    this.master = decoder.master
    this.closed = new Promise((resolve) => {
      this.resolveClosed = resolve
    })
  }

  static async connect(
    session: SbiSession,
    options: BriskRealtimeConnectOptions = {},
    tap?: BriskFeedTap,
  ) {
    const signal = options.signal
    signal?.throwIfAborted()
    const brisk = await ensureBriskSession(session)
    signal?.throwIfAborted()
    const frontend = await fetchJson<FrontendBootResponse>(
      new URL('/api/frontend/boot', brisk.baseUrl),
      { cookie: brisk.cookieHeader },
      'BRiSK frontend boot',
      signal,
    )
    const apiBase = resolveBriskApiBase(
      frontend.api_endpoint,
      brisk.baseUrl,
      frontend.api_local_prefer,
    )
    const apiHeaders = {
      authorization: `Bearer ${frontend.api_token}`,
      ...(apiBase === brisk.baseUrl ? { cookie: brisk.cookieHeader } : {}),
    }
    const app = await fetchJson<AppBootResponse>(
      new URL('/api/app/boot', apiBase),
      apiHeaders,
      'BRiSK application boot',
      signal,
    )
    const finished = app.session_status === 'done'
    if (finished && options.liveOnly) throw new Error('BRiSK market session has finished')
    if (!finished && (app.session_status !== 'running' || !app.ws_url)) {
      throw new Error(
        `BRiSK realtime session is not running (date ${app.date}, status ${app.session_status ?? 'none'})`,
      )
    }
    const protocolVersion = app.flex_version ?? 16000
    const route =
      !finished && app.ws_url
        ? resolveBriskRealtimeRoute(app.ws_url, frontend.api_endpoint, app.series)
        : undefined
    const [master, snapshot] = await Promise.all([
      fetchBytes(
        new URL(`/api/master/${encodeURIComponent(app.master)}`, apiBase),
        apiHeaders,
        'BRiSK master',
        signal,
      ),
      fetchBytes(
        new URL(`/api/snapshot/${encodeURIComponent(app.snapshot)}`, apiBase),
        apiHeaders,
        'BRiSK snapshot',
        signal,
      ),
    ])

    signal?.throwIfAborted()
    let websocket: WebSocket | undefined
    let onHeartbeat = options.onHeartbeat
    const decoder = new BriskNativeDecoder(
      master,
      snapshot,
      protocolVersion,
      app.schedule_info,
      app,
      {
        send: (bytes) => {
          if (websocket?.readyState === WebSocket.OPEN) websocket.send(bytes)
        },
        heartbeat: (time) => onHeartbeat?.(time),
        marketFinished: () => options.onMarketFinished?.(),
        issueAdded: options.onIssueAdded,
        basePrice: (issueId) => {
          const issue = decoder.master[issueId]
          if (issue) options.onPriceLimits?.({ ...issue })
        },
      },
      options.retainQuoteHistory && options.issueCodes?.length
        ? new Set(options.issueCodes)
        : options.retainQuoteHistory,
    )
    if (tap) {
      await tap.start({
        metadata: {
          date: app.date,
          flex_version: protocolVersion,
          schedule_info: app.schedule_info,
          exceptional_sq: app.exceptional_sq,
          base_prices: app.base_prices,
        },
        master,
        snapshot,
      })
      signal?.throwIfAborted()
    }

    const selectedIssueIds = options.issueCodes?.length
      ? new Set(
          options.issueCodes.map((code) => {
            const issue = decoder.master.find((entry) => entry.code === code)
            if (!issue) throw new Error(`issue code ${code} is not in the BRiSK master`)
            return issue.issueId
          }),
        )
      : undefined

    if (options.onMasterIssue) {
      for (const issue of decoder.master) {
        if (selectedIssueIds && !selectedIssueIds.has(issue.issueId)) continue
        options.onMasterIssue({ ...issue })
      }
    }

    const boot = {
      tradingDate: app.date,
      series: route ? route.series : app.series,
      protocolVersion,
      masterIssueCount: decoder.master.length,
    }
    const emitIssue = (issue: BriskMasterIssue) => {
      options.onQuote?.(decoder.quote(issue.issueId), app.date)
      options.onOrderBook?.(issue.code, decoder.orderBook(issue.issueId))
    }

    const emitInitial = () => {
      if (options.onTrade && !options.liveOnly) {
        for (const trade of decoder.history(selectedIssueIds)) options.onTrade(trade)
      }
      if (options.onQuote || options.onOrderBook) {
        for (const issue of decoder.master) {
          if (selectedIssueIds && !selectedIssueIds.has(issue.issueId)) continue
          emitIssue(issue)
        }
      }
    }
    if (!route) {
      if (options.signal?.aborted) throw new Error('BRiSK realtime connection aborted')
      await tap?.append({ kind: 'snapshot' })
      signal?.throwIfAborted()
      decoder.beginSnapshot()
      emitInitial()
      const connection = new BriskRealtimeConnection(undefined, decoder, boot, app.schedule_info)
      connection.resolveClosed({ code: 1000, reason: '' })
      return connection
    }
    const { wsUrl, series } = route
    const ready = new Promise<BriskRealtimeConnection>((resolve, reject) => {
      let settled = false
      let starting = false
      let readyForUpdates = false
      let pendingWrites = 0
      let heartbeatSeen = false
      let heartbeatTimeout: ReturnType<typeof setTimeout> | undefined
      let connection: BriskRealtimeConnection
      let frameTableTimeout: ReturnType<typeof setTimeout> | undefined
      const fail = (error: unknown) => {
        if (settled) return
        settled = true
        clearTimeout(frameTableTimeout)
        reject(error instanceof Error ? error : new Error(String(error)))
      }
      const headers: Record<string, string> = { origin: brisk.baseUrl }
      if (wsUrl.origin === brisk.baseUrl.replace(/^https:/, 'wss:'))
        headers.cookie = brisk.cookieHeader
      websocket = new WebSocket(wsUrl, 'flex', { headers, maxPayload: 64 * 1024 * 1024 })
      const transport = websocket
      connection = new BriskRealtimeConnection(websocket, decoder, boot, app.schedule_info)
      const timeout = (message: string) => {
        const error = new Error(message)
        fail(error)
        connection.close()
        options.onError?.(error)
      }
      const watchFrameTable = () => {
        frameTableTimeout = setTimeout(
          () => timeout('BRiSK WebSocket timed out waiting for initial frame numbers'),
          20_000,
        )
      }
      const watchHeartbeat = () => {
        clearTimeout(heartbeatTimeout)
        if (pendingWrites || transport.readyState !== WebSocket.OPEN) return
        heartbeatTimeout = setTimeout(() => {
          if (transport.readyState === WebSocket.OPEN)
            timeout('BRiSK WebSocket heartbeat timed out')
        }, 10_000)
      }
      const emitFeedEvent = (event: BriskFeedEvent) => {
        const pending = tap?.append(event)
        if (!pending) return
        pendingWrites++
        if (pendingWrites === 1 && !connection.closing) {
          transport.pause()
          clearTimeout(frameTableTimeout)
          clearTimeout(heartbeatTimeout)
        }
        void pending.then(
          () => {
            pendingWrites--
            if (pendingWrites || transport.readyState !== WebSocket.OPEN) return
            if (!starting && !settled) watchFrameTable()
            if (heartbeatSeen) watchHeartbeat()
            transport.resume()
          },
          (cause: unknown) => {
            pendingWrites--
            const error = cause instanceof Error ? cause : new Error(String(cause))
            fail(error)
            connection.close()
            options.onError?.(error)
          },
        )
      }
      watchFrameTable()
      onHeartbeat = (time) => {
        heartbeatSeen = true
        watchHeartbeat()
        options.onHeartbeat?.(time)
      }

      const emitTrades = () => {
        for (const trade of decoder.trades(selectedIssueIds)) options.onTrade?.(trade)
      }
      const emitChangedIssues = () => {
        const changed = decoder.changed()
        if (!options.onQuote && !options.onOrderBook) return
        for (const issueId of changed) {
          if (selectedIssueIds && !selectedIssueIds.has(issueId)) continue
          try {
            const issue = decoder.master[issueId]
            if (!issue) throw new Error(`issue ID ${issueId} is not in the BRiSK master`)
            emitIssue(issue)
          } catch (error) {
            options.onError?.(error instanceof Error ? error : new Error(String(error)))
          }
        }
      }
      const start = async () => {
        try {
          const lagging = decoder.laggingIssues()
          if (lagging.length) {
            const suffix = series === undefined ? '' : `/${encodeURIComponent(String(series))}`
            const url = new URL(`/api/stocks_update${suffix}`, apiBase)
            url.searchParams.set('date', app.date)
            const response = await fetch(url, {
              method: 'POST',
              signal,
              headers: { ...apiHeaders, 'content-type': 'application/json' },
              body: JSON.stringify(createBriskCatchUpRequest(lagging)),
            })
            if (!response.ok) await responseError(response, 'BRiSK snapshot catch-up')
            const updates = new Uint8Array(await response.arrayBuffer())
            if (settled || websocket?.readyState !== WebSocket.OPEN) return
            emitFeedEvent({ kind: 'catchUp', data: updates })
            decoder.catchUp(updates)
          }
          emitFeedEvent({ kind: 'begin' })
          decoder.begin()
          readyForUpdates = true
          emitInitial()
          emitTrades()
          if (!settled) {
            settled = true
            resolve(connection)
          }
        } catch (error) {
          fail(error)
          connection.close()
        }
      }

      websocket.on('message', (data, isBinary) => {
        try {
          if (!isBinary) throw new Error('BRiSK realtime stream sent a text frame')
          const frame = Buffer.isBuffer(data)
            ? new Uint8Array(data)
            : new Uint8Array(Buffer.concat(data as Buffer[]))
          try {
            emitFeedEvent({ kind: 'feed', data: frame })
            decoder.feed(frame)
          } catch (error) {
            fail(error)
            connection.close()
            throw error
          }
          if (!starting && decoder.initialFrames) {
            starting = true
            clearTimeout(frameTableTimeout)
            void start()
          } else if (readyForUpdates) {
            emitChangedIssues()
            emitTrades()
          }
        } catch (error) {
          options.onError?.(error instanceof Error ? error : new Error(String(error)))
          if (!settled) fail(error)
        }
      })
      websocket.on('error', (error) => {
        const value = error instanceof Error ? error : new Error(String(error))
        options.onError?.(value)
        fail(value)
      })
      const abort = () => connection.close()
      websocket.on('close', (code, reasonBuffer) => {
        clearTimeout(frameTableTimeout)
        clearTimeout(heartbeatTimeout)
        const close = { code, reason: reasonBuffer.toString() }
        signal?.removeEventListener('abort', abort)
        connection.resolveClosed(close)
        if (decoder.hasIncompleteRecord && !connection.closing) {
          const error = new Error('BRiSK WebSocket closed with an incomplete record')
          fail(error)
          options.onError?.(error)
        } else if (!settled) {
          fail(new Error(`BRiSK WebSocket closed before initialization (${code} ${close.reason})`))
        }
        options.onClose?.(close)
      })
      if (options.signal) {
        if (options.signal.aborted) {
          websocket.close()
          fail(new Error('BRiSK realtime connection aborted'))
        } else {
          options.signal.addEventListener('abort', abort, { once: true })
        }
      }
    })
    return ready
  }

  /** Latest market time in microseconds since midnight, Japan time. */
  get marketTimeUs() {
    return this.decoder.time()
  }

  /** Whether every issue has reached the scheduled closing timestamp. */
  get sessionDone() {
    return this.decoder.sessionDone
  }

  /** Non-empty price levels in descending price order, plus market orders. */
  orderBook(issueCode: string, frame?: number) {
    const issue = this.master.find((entry) => entry.code === issueCode)
    if (!issue) throw new Error(`issue code ${issueCode} is not in the BRiSK master`)
    return this.decoder.orderBook(issue.issueId, frame)
  }

  /** Executed trades from the loaded session history for an issue. */
  history(issueCode: string) {
    const issue = this.master.find((entry) => entry.code === issueCode)
    if (!issue) throw new Error(`issue code ${issueCode} is not in the BRiSK master`)
    return [...this.decoder.history(new Set([issue.issueId]))]
  }

  /** Five-minute OHLC intervals in session order, including the current interval. */
  ohlc(issueCode: string) {
    const issue = this.master.find((entry) => entry.code === issueCode)
    if (!issue) throw new Error(`issue code ${issueCode} is not in the BRiSK master`)
    return this.decoder.ohlc(issue.issueId)
  }

  quote(issueCode: string, frame?: number) {
    const issue = this.decoder.master.find((entry) => entry.code === issueCode)
    if (!issue) throw new Error(`issue code ${issueCode} is not in the BRiSK master`)
    return this.decoder.quote(issue.issueId, frame)
  }

  close(code?: number, reason?: string) {
    if (!this.ws) return
    this.closing = true
    if (this.ws.isPaused) this.ws.resume()
    if (code === undefined && reason === undefined) this.ws.close()
    else this.ws.close(code ?? 1000, reason)
    if (this.ws.readyState === WebSocket.CLOSED)
      this.resolveClosed({ code: code ?? 1000, reason: reason ?? '' })
  }
}
