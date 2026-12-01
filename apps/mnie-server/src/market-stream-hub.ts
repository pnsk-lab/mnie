import type { MarketDataStreamEvent, MarketDataStreamRequest } from '@mnie/types'
import type { OpenProvider } from './providers/registry'

const streamName = 'investments.market.stream'
const encoder = new TextEncoder()
const maxPendingEvents = 256

export class MarketStreamUnsupportedError extends Error {}

interface Subscriber {
  send(event: MarketDataStreamEvent): void
  end(failed: boolean): void
}

type InstrumentMaster = Extract<MarketDataStreamEvent, { type: 'instrument_master' }>

const encodeEvent = (event: MarketDataStreamEvent) =>
  `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`

interface Upstream {
  master: Map<string, InstrumentMaster>
  controller: AbortController
  subscribers: Set<Subscriber>
  ready: Promise<AsyncIterable<MarketDataStreamEvent>>
  done: Promise<void>
}

export class MarketStreamHub {
  readonly #upstreams = new Map<string, Upstream>()
  #closed = false

  constructor(private readonly open: (profileId: string) => Promise<OpenProvider>) {}

  async subscribe(profileId: string, request: MarketDataStreamRequest, signal: AbortSignal) {
    signal.throwIfAborted()
    if (this.#closed) throw new Error('market stream hub is closed')
    let upstream = this.#upstreams.get(profileId)
    while (upstream?.controller.signal.aborted) {
      await upstream.done
      signal.throwIfAborted()
      if (this.#closed) throw new Error('market stream hub is closed')
      upstream = this.#upstreams.get(profileId)
    }
    if (!upstream) upstream = this.#start(profileId)
    const { subscribers, controller, master } = upstream
    let subscriber: Subscriber
    const unsubscribe = () => {
      signal.removeEventListener('abort', abort)
      subscribers.delete(subscriber)
      if (subscribers.size === 0) controller.abort()
    }
    const abort = () => subscriber.end(false)
    const channels = request.channels && new Set(request.channels)
    const instruments = request.instruments
    const accepts = (event: MarketDataStreamEvent) =>
      (!channels || channels.has(event.type)) &&
      (!('instrumentId' in event) ||
        !instruments ||
        instruments.some(
          ({ instrumentId, venue }) =>
            instrumentId === event.instrumentId && (venue === undefined || venue === event.venue),
        ))
    const body = new ReadableStream<Uint8Array>(
      {
        start(output) {
          subscriber = {
            send(event) {
              if (!accepts(event)) return
              if ((output.desiredSize ?? 0) <= 0) {
                unsubscribe()
                output.error(new Error('market stream client is not reading events'))
                return
              }
              output.enqueue(encoder.encode(encodeEvent(event)))
            },
            end(failed) {
              unsubscribe()
              if (failed) {
                output.enqueue(
                  encoder.encode('event: error\ndata: {"error":"MARKET_STREAM_FAILED"}\n\n'),
                )
              }
              output.close()
            },
          }
          const snapshot = [...master.values()].filter(accepts).map(encodeEvent).join('')
          if (snapshot) output.enqueue(encoder.encode(snapshot))
          subscribers.add(subscriber)
          signal.addEventListener('abort', abort, { once: true })
        },
        cancel: unsubscribe,
      },
      { highWaterMark: maxPendingEvents },
    )
    try {
      await upstream.ready
      signal.throwIfAborted()
      return body
    } catch (error) {
      await body.cancel()
      throw error
    }
  }

  #start(profileId: string): Upstream {
    const controller = new AbortController()
    const subscribers = new Set<Subscriber>()
    const master = new Map<string, InstrumentMaster>()
    let opened: OpenProvider | undefined
    const ready = this.open(profileId).then((connection) => {
      opened = connection
      controller.signal.throwIfAborted()
      const provider = connection.provider
      if (!provider.subscribe || (provider.streams && !provider.streams().includes(streamName))) {
        throw new MarketStreamUnsupportedError()
      }
      return provider.subscribe(streamName, {}, { signal: controller.signal })
    })
    const done = (async () => {
      try {
        const events = await ready
        let sent = 0
        for await (const event of events) {
          if (controller.signal.aborted) break
          if (event.type === 'instrument_master' || event.type === 'price_limits') {
            const key = JSON.stringify([event.venue, event.instrumentId])
            if (event.type === 'instrument_master') master.set(key, event)
            else {
              const previous = master.get(key)
              if (previous) {
                master.set(key, {
                  ...previous,
                  timestamp: event.timestamp,
                  referencePrice: event.referencePrice,
                  upperLimitPrice: event.upperLimitPrice,
                  lowerLimitPrice: event.lowerLimitPrice,
                })
              }
            }
          }
          for (const subscriber of subscribers) subscriber.send(event)
          if (++sent % 64 === 0) await new Promise<void>((resolve) => setImmediate(resolve))
        }
        for (const subscriber of subscribers) subscriber.end(false)
      } catch {
        for (const subscriber of subscribers) subscriber.end(!controller.signal.aborted)
      } finally {
        controller.abort()
        try {
          await opened?.release()
        } finally {
          this.#upstreams.delete(profileId)
        }
      }
    })().catch((error: unknown) => {
      console.error('Failed to release market stream provider', error)
    })
    const upstream = { controller, subscribers, master, ready, done }
    this.#upstreams.set(profileId, upstream)
    return upstream
  }

  async close() {
    this.#closed = true
    const upstreams = [...this.#upstreams.values()]
    for (const { controller, subscribers } of upstreams) {
      for (const subscriber of subscribers) subscriber.end(false)
      controller.abort()
    }
    await Promise.all(upstreams.map(({ done }) => done))
  }
}
