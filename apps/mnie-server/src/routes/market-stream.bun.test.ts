import { expect, test } from 'bun:test'
import { Hono } from 'hono'
import type {
  MarketDataStreamEvent,
  MarketDataStreams,
  StreamEvent,
  StreamName,
  StreamSubscribeOptions,
} from '@mnie/types'
import { createDb } from '../db'
import { accountProfiles, financialAccounts } from '../db/schema'
import type { AppBindings } from '../context'
import type { OpenProvider } from '../providers/registry'
import { createVirtualAccount } from '../virtual-accounts'
import { createMarketStreamRoutes } from './market-stream'
import { authenticateRequest } from '../security/http-auth'
import { createApiKey } from '../security/api-keys'
import type { ServerConfig } from '../config'

const setup = async (providerId = 'sbisec', supported = true) => {
  const db = createDb(':memory:')
  const now = new Date()
  const [profile] = await db
    .insert(accountProfiles)
    .values({
      id: 'profile',
      provider: providerId,
      label: 'Broker',
      keyringAccount: 'unused',
      createdAt: now,
      updatedAt: now,
    })
    .returning()
  if (!profile) throw new Error('test profile missing')
  await db.insert(financialAccounts).values({
    id: 'physical',
    profileId: profile.id,
    providerAccountId: 'private',
    connectorTypeId: providerId,
    institutionId: providerId,
    kind: 'brokerage',
    createdAt: now,
    updatedAt: now,
  })
  const account = await createVirtualAccount(db, {
    physicalAccountId: 'physical',
    label: 'Account',
  })
  const source = Promise.withResolvers<ReadableStreamDefaultController<MarketDataStreamEvent>>()
  const released = Promise.withResolvers<void>()
  let signal: AbortSignal | undefined
  let opens = 0
  const subscribe = <Name extends StreamName<MarketDataStreams>>(
    _name: Name,
    request: unknown,
    options?: StreamSubscribeOptions,
  ) => {
    expect(request).toEqual({})
    signal = options?.signal
    const events = new ReadableStream<MarketDataStreamEvent>({
      start(output) {
        source.resolve(output)
        signal?.addEventListener('abort', () => output.close(), { once: true })
      },
    })
    return events.values() as AsyncIterable<StreamEvent<MarketDataStreams, Name>>
  }
  const provider: OpenProvider['provider'] = {
    accountId: 'private',
    descriptor: { id: providerId, name: 'Broker' },
    capabilities: () => [],
    methods: () => [],
    checkAvailability: async () => ({ ok: true }),
    invoke: async () => {
      throw new Error('unexpected invocation')
    },
    exportSession: async () => ({}),
    close: () => {},
    ...(supported ? { subscribe } : {}),
  }
  const app = new Hono<AppBindings>()
  app.use('*', async (c, next) => {
    c.set('db', db)
    c.set(
      'auth',
      await authenticateRequest(db, { sessionCookieName: 'session' } as ServerConfig, c.req.raw),
    )
    await next()
  })
  const routes = createMarketStreamRoutes({
    profile: async () => profile,
    open: async () => {
      opens++
      return { profile, provider, persist: async () => {}, release: async () => released.resolve() }
    },
  })
  app.route('/api/v1', routes)
  const key = await createApiKey(db, 'market', {
    scopes: ['read'],
    accountBindings: [{ accountId: account.id, role: 'read' }],
  })
  return {
    app,
    db,
    account,
    headers: { Authorization: `Bearer ${key.token}` },
    source: source.promise,
    released: released.promise,
    close: routes.closeMarketStreams,
    opens: () => opens,
    signal: () => signal,
    accountPath: `/api/v1/accounts/${account.id}/market/stream`,
    profilePath: '/api/v1/profiles/profile/market/stream',
  }
}

test('account and profile SSE share an upstream and filter independently until the last client leaves', async () => {
  const fixture = await setup()
  const abort = new AbortController()
  try {
    const [first, second] = await Promise.all([
      fixture.app.request(
        `${fixture.accountPath}?instruments=7203&venues=XTKS&channels=orderbook,quote,trade`,
        {
          headers: fixture.headers,
          signal: abort.signal,
        },
      ),
      fixture.app.request(`${fixture.profilePath}?channels=heartbeat`, {
        headers: fixture.headers,
      }),
    ])
    expect(first.status).toBe(200)
    expect(second.status).toBe(200)
    expect(first.headers.get('Content-Type')).toBe('text/event-stream')
    expect(first.headers.get('Cache-Control')).toBe('no-cache')
    expect(fixture.opens()).toBe(1)
    const output = await fixture.source
    const timestamp = '2026-01-05T00:00:00.000Z'
    const orders = { quantity: '100', orderCount: '1' }
    const market = { bid: orders, ask: orders, bidClose: orders, askClose: orders }
    const book = {
      type: 'orderbook' as const,
      timestamp,
      instrumentId: '7203',
      venue: 'XTKS',
      market,
      levels: [{ ...market, price: '1234.5' }],
    }
    const quote = {
      type: 'quote',
      timestamp,
      instrumentId: '7203',
      venue: 'XTKS',
      sourceTimeUs: 32_400_000_001,
      sourceSequence: 42,
      sourceLatestSequence: 43,
    } as const
    const trade = {
      type: 'trade',
      timestamp,
      instrumentId: '7203',
      venue: 'XTKS',
      sourceTimeUs: 32_400_000_002,
      sourceSequence: 43,
      price: '100',
      quantity: '10',
    } as const
    const heartbeat = { type: 'heartbeat', timestamp } as const
    output.enqueue({ ...book, instrumentId: '9984' })
    output.enqueue({ ...book, venue: 'XNYS' })
    output.enqueue(heartbeat)
    output.enqueue(book)
    output.enqueue(quote)
    output.enqueue(trade)
    const decoder = new TextDecoder()
    const firstReader = first.body!.getReader()
    const secondReader = second.body!.getReader()
    expect(decoder.decode((await firstReader.read()).value)).toBe(
      `event: orderbook\ndata: ${JSON.stringify(book)}\n\n`,
    )
    expect(decoder.decode((await firstReader.read()).value)).toBe(
      `event: quote\ndata: ${JSON.stringify(quote)}\n\n`,
    )
    expect(decoder.decode((await firstReader.read()).value)).toBe(
      `event: trade\ndata: ${JSON.stringify(trade)}\n\n`,
    )
    expect(decoder.decode((await secondReader.read()).value)).toBe(
      `event: heartbeat\ndata: ${JSON.stringify(heartbeat)}\n\n`,
    )
    abort.abort()
    expect(await firstReader.read()).toMatchObject({ done: true })
    expect(fixture.signal()?.aborted).toBe(false)
    await secondReader.cancel()
    await fixture.released
    expect(fixture.signal()?.aborted).toBe(true)
  } finally {
    await fixture.close()
  }
})

test('SSE rejects unsupported providers and invalid filters explicitly', async () => {
  for (const [provider, supported, opens] of [
    ['paypay-sec', false, 0],
    ['sbisec', false, 1],
  ] as const) {
    const fixture = await setup(provider, supported)
    try {
      const response = await fixture.app.request(fixture.accountPath, { headers: fixture.headers })
      expect(response.status).toBe(501)
      expect(await response.json()).toEqual({ error: 'OPERATION_UNSUPPORTED' })
      expect(fixture.opens()).toBe(opens)
    } finally {
      await fixture.close()
    }
  }
  const fixture = await setup()
  try {
    const response = await fixture.app.request(`${fixture.accountPath}?channels=invalid`, {
      headers: fixture.headers,
    })
    expect(response.status).toBe(400)
    expect(fixture.opens()).toBe(0)
  } finally {
    await fixture.close()
  }
})

test('SSE enforces the virtual account method grant', async () => {
  const fixture = await setup()
  try {
    const key = await createApiKey(fixture.db, 'restricted', {
      scopes: ['read'],
      accountBindings: [
        { accountId: fixture.account.id, role: 'read', allowedMethods: ['account.balances.list'] },
      ],
    })
    const response = await fixture.app.request(fixture.accountPath, {
      headers: { Authorization: `Bearer ${key.token}` },
    })
    expect(response.status).toBe(403)
    expect(fixture.opens()).toBe(0)
  } finally {
    await fixture.close()
  }
})

test('a disconnected HTTP client releases its market stream', async () => {
  const fixture = await setup()
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: (request, server) => fixture.app.fetch(request, { server }),
  })
  const controller = new AbortController()
  try {
    const response = fetch(new URL(fixture.accountPath, server.url), {
      headers: fixture.headers,
      signal: controller.signal,
    })
    const source = await fixture.source
    source.enqueue({ type: 'heartbeat', timestamp: '2026-01-05T00:00:00.000Z' })
    const reader = (await response).body!.getReader()
    expect(new TextDecoder().decode((await reader.read()).value)).toContain('event: heartbeat')
    controller.abort()
    await fixture.released
    expect(fixture.signal()?.aborted).toBe(true)
  } finally {
    controller.abort()
    server.stop(true)
    await fixture.close()
  }
})

test('SSE replays the current master to late subscribers and streams subsequent changes', async () => {
  const fixture = await setup()
  try {
    const options = { headers: fixture.headers }
    const filters = '?channels=instrument_master,price_limits&instruments=7203&venues=XTKS'
    const first = await fixture.app.request(fixture.profilePath + filters, options)
    expect(first.status).toBe(200)
    const firstReader = first.body!.getReader()
    const source = await fixture.source
    const timestamp = '2026-01-05T00:00:00.000Z'
    const master = {
      type: 'instrument_master',
      instrumentId: '7203',
      venue: 'XTKS',
      timestamp,
      name: '銘柄名',
      tickType: '3',
      lotSize: 100,
      lowerLimitPrice: '1000',
      upperLimitPrice: '1500',
    } as const
    const limits = {
      type: 'price_limits',
      instrumentId: master.instrumentId,
      venue: master.venue,
      timestamp: '2026-01-05T00:01:00.000Z',
      upperLimitPrice: '1600.5',
    } as const
    const decoder = new TextDecoder()
    const read = async (reader: typeof firstReader) => decoder.decode((await reader.read()).value)
    source.enqueue({ ...master, venue: 'XNYS' })
    source.enqueue(master)
    source.enqueue(limits)
    expect(await read(firstReader)).toBe(
      `event: instrument_master\ndata: ${JSON.stringify(master)}\n\n`,
    )
    expect(await read(firstReader)).toBe(`event: price_limits\ndata: ${JSON.stringify(limits)}\n\n`)

    const late = await fixture.app.request(fixture.accountPath + filters, options)
    expect(late.status).toBe(200)
    expect(fixture.opens()).toBe(1)
    const lateReader = late.body!.getReader()
    const replay = await read(lateReader)
    expect(replay.split('\n').filter(Boolean)).toHaveLength(2)
    expect(JSON.parse(replay.split('\n')[1]!.slice('data: '.length))).toEqual({
      type: 'instrument_master',
      instrumentId: master.instrumentId,
      venue: master.venue,
      timestamp: limits.timestamp,
      name: master.name,
      tickType: master.tickType,
      lotSize: master.lotSize,
      upperLimitPrice: limits.upperLimitPrice,
    })
    const updatedLimits = { ...limits, upperLimitPrice: '1700' }
    source.enqueue(updatedLimits)
    expect(await read(lateReader)).toBe(
      `event: price_limits\ndata: ${JSON.stringify(updatedLimits)}\n\n`,
    )
    await firstReader.cancel()
    await lateReader.cancel()
  } finally {
    await fixture.close()
  }
})
