import { afterEach, expect, test, vi } from 'vite-plus/test'
import { connectMnie } from './index'
import { subscribeMarketStream } from './market-stream'

afterEach(() => {
  vi.unstubAllGlobals()
})

class OpeningWebSocket extends EventTarget {
  constructor(_url: string | URL) {
    super()
    queueMicrotask(() => this.dispatchEvent(new Event('open')))
  }

  close() {
    this.dispatchEvent(new Event('close'))
  }

  send(raw: string) {
    const request = JSON.parse(raw) as { id: string; method: string }
    if (request.method !== 'rpc.methods') {
      throw new Error(`unexpected method: ${request.method}`)
    }
    queueMicrotask(() =>
      this.dispatchEvent(
        new MessageEvent('message', {
          data: JSON.stringify({
            jsonrpc: '2.0',
            id: request.id,
            result: [
              'rpc.methods',
              'portfolio.accounts.list',
              'portfolio.valuation.get',
              'portfolio.history.list',
            ],
          }),
        }),
      ),
    )
  }
}

test('remote client advertises rpc.methods', async () => {
  const client = await connectMnie({
    baseURL: 'https://example.com',
    token: 'test-token',
    WebSocket: OpeningWebSocket as unknown as typeof WebSocket,
  })

  expect(await client.methods()).toEqual([
    'rpc.methods',
    'portfolio.accounts.list',
    'portfolio.valuation.get',
    'portfolio.history.list',
  ])
  client.close()
})

class InteractiveWebSocket extends EventTarget {
  constructor(_url: string | URL) {
    super()
    queueMicrotask(() => this.dispatchEvent(new Event('open')))
  }

  close() {
    this.dispatchEvent(new Event('close'))
  }

  send(raw: string) {
    const request = JSON.parse(raw) as {
      id: string
      method: string
      params?: { profileId?: string; interactionId?: string }
    }
    const result =
      request.method === 'rpc.methods'
        ? ['rpc.methods']
        : request.method === 'admin.profiles.connect'
          ? {
              status: 'interaction-required',
              profileId: request.params?.profileId,
              providerId: 'smbc-direct',
              interaction: { id: 'interaction-1', kind: 'qr', qrUrl: 'https://example.com/qr' },
            }
          : request.method === 'admin.profiles.connection.complete'
            ? {
                status: 'connected',
                profileId: request.params?.profileId,
                providerId: 'smbc-direct',
              }
            : undefined
    if (!result) throw new Error(`unexpected method: ${request.method}`)
    queueMicrotask(() =>
      this.dispatchEvent(
        new MessageEvent('message', {
          data: JSON.stringify({ jsonrpc: '2.0', id: request.id, result }),
        }),
      ),
    )
  }
}

test('remote client completes interactive profile authentication over WebSocket', async () => {
  const client = await connectMnie({
    baseURL: 'https://example.com',
    token: 'test-token',
    WebSocket: InteractiveWebSocket as unknown as typeof WebSocket,
  })

  const pending = await client.connectProfile('profile-1')
  expect(pending.status).toBe('interaction-required')
  expect(pending.interaction?.kind).toBe('qr')
  await expect(
    client.completeProfileConnection('profile-1', pending.interaction!.id),
  ).resolves.toMatchObject({ status: 'connected', profileId: 'profile-1' })
  client.close()
})

const rpcJsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })

const rpcResult = (result: unknown) => rpcJsonResponse({ jsonrpc: '2.0', id: null, result })

test('rest transport POSTs JSON-RPC calls to /api/rpc', async () => {
  const fetchMock = vi.fn(async (_input: unknown, _init?: RequestInit) =>
    rpcResult(['rpc.methods', 'portfolio.accounts.list']),
  )
  vi.stubGlobal('fetch', fetchMock)

  const client = await connectMnie({
    baseURL: 'https://example.com',
    token: 'test-token',
    transport: 'rest',
  })

  expect(await client.methods()).toEqual(['rpc.methods', 'portfolio.accounts.list'])
  const [input, init] = fetchMock.mock.calls.at(-1)!
  expect(String(input)).toBe('https://example.com/api/rpc/rpc.methods')
  expect(init?.method).toBe('POST')
  expect(init?.headers).toMatchObject({
    authorization: 'Bearer test-token',
    'content-type': 'application/json',
  })
  expect(JSON.parse(String(init?.body))).toEqual({
    jsonrpc: '2.0',
    id: '2',
    method: 'rpc.methods',
    params: {},
  })
  client.close()
})

test('account proxy invokes account.<method> with the account selector', async () => {
  const fetchMock = vi.fn(async (input: unknown, _init?: RequestInit) => {
    const url = String(input)
    if (url.endsWith('/api/rpc/rpc.methods')) return rpcResult(['rpc.methods'])
    if (url.endsWith('/api/rpc/account.operations')) return rpcResult(['account.balances.list'])
    if (url.endsWith('/api/rpc/account.capabilities')) return rpcResult(['balances:read'])
    if (url.endsWith('/api/rpc/account.availability')) {
      return rpcResult({
        connection: { ok: true },
        methods: { 'account.balances.list': { available: true } },
        checkedAt: '2026-01-01T00:00:00.000Z',
      })
    }
    if (url.endsWith('/api/rpc/account.balances.list')) {
      return rpcResult([{ account: 'acct-1' }])
    }
    throw new Error(`unexpected url: ${url}`)
  })
  vi.stubGlobal('fetch', fetchMock)

  const client = await connectMnie({
    baseURL: 'https://example.com',
    token: 'test-token',
    transport: 'rest',
  })

  const account = client.account('acct-1')
  expect(await account.methods()).toEqual(['balances.list'])
  expect(await account.capabilities()).toEqual(['balances:read'])
  expect(await account.checkAvailability()).toEqual({ ok: true })
  expect(
    await account.checkMethodAvailability!({
      method: 'balances.list',
      params: {},
    }),
  ).toEqual({ available: true })

  const invokeResult = await account.invoke('balances.list', {})
  expect(invokeResult).toEqual([{ account: 'acct-1' }])
  const [input, init] = fetchMock.mock.calls.at(-1)!
  expect(String(input)).toBe('https://example.com/api/rpc/account.balances.list')
  expect(JSON.parse(String(init?.body))).toEqual({
    jsonrpc: '2.0',
    id: expect.any(String),
    method: 'account.balances.list',
    params: { account: 'acct-1' },
  })
  expect(() => account.exportSession()).toThrow('remote sessions cannot be exported')
  client.close()
})

test('rest transport sends call params as a JSON-RPC request body', async () => {
  const fetchMock = vi.fn(async (input: unknown, _init?: RequestInit) => {
    const url = String(input)
    if (url.endsWith('/api/rpc/rpc.methods')) return rpcResult(['rpc.methods'])
    if (url.endsWith('/api/rpc/admin.profiles.connect')) {
      return rpcResult({ status: 'connected', profileId: 'profile-1', providerId: 'smbc-direct' })
    }
    if (url.endsWith('/api/rpc/portfolio.accounts.get')) {
      return rpcResult({ account: { id: 'acct-1' } })
    }
    throw new Error(`unexpected url: ${url}`)
  })
  vi.stubGlobal('fetch', fetchMock)

  const client = await connectMnie({
    baseURL: 'https://example.com',
    token: 'test-token',
    transport: 'rest',
  })

  const connection = await client.connectProfile('profile-1')
  expect(connection.status).toBe('connected')
  let [input, init] = fetchMock.mock.calls.at(-1)!
  expect(String(input)).toBe('https://example.com/api/rpc/admin.profiles.connect')
  expect(JSON.parse(String(init?.body))).toEqual({
    jsonrpc: '2.0',
    id: '2',
    method: 'admin.profiles.connect',
    params: { profileId: 'profile-1' },
  })

  await client.call('portfolio.accounts.get', { account: 'acct-1' })
  ;[input, init] = fetchMock.mock.calls.at(-1)!
  expect(String(input)).toBe('https://example.com/api/rpc/portfolio.accounts.get')
  expect(JSON.parse(String(init?.body))).toEqual({
    jsonrpc: '2.0',
    id: '3',
    method: 'portfolio.accounts.get',
    params: { account: 'acct-1' },
  })
  client.close()
})

test('rest transport rejects calls with MnieRpcError for error envelopes', async () => {
  let calls = 0
  const fetchMock = vi.fn(async (_input: unknown, _init?: RequestInit) => {
    calls += 1
    return calls === 1
      ? rpcResult(['rpc.methods'])
      : rpcJsonResponse({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32602, message: 'invalid params' },
        })
  })
  vi.stubGlobal('fetch', fetchMock)

  const client = await connectMnie({
    baseURL: 'https://example.com',
    token: 'test-token',
    transport: 'rest',
  })

  await expect(client.call('portfolio.accounts.list', {})).rejects.toMatchObject({
    name: 'MnieRpcError',
    code: -32602,
    message: 'invalid params',
  })
  client.close()
})

test('rest transport surfaces transport-level HTTP failures', async () => {
  const fetchMock = vi.fn(async (_input: unknown, _init?: RequestInit) =>
    rpcJsonResponse({ error: 'unauthorized' }, 401),
  )
  vi.stubGlobal('fetch', fetchMock)

  await expect(
    connectMnie({ baseURL: 'https://example.com', token: 'bad-token', transport: 'rest' }),
  ).rejects.toMatchObject({ name: 'MnieRpcError', code: -32000, message: 'unauthorized' })
})

test('rest transport rejects non-RPC payloads', async () => {
  const fetchMock = vi.fn(async (_input: unknown, _init?: RequestInit) =>
    rpcJsonResponse({ status: 'ok' }),
  )
  vi.stubGlobal('fetch', fetchMock)

  await expect(
    connectMnie({ baseURL: 'https://example.com', token: 'test-token', transport: 'rest' }),
  ).rejects.toThrow('invalid Mnie RPC response')
})

test('the remote account parses filtered SSE across chunk boundaries and cancels a pending read', async () => {
  const encoder = new TextEncoder()
  const cancelled = Promise.withResolvers<void>()
  const abort = new AbortController()
  const timestamp = '2026-01-05T00:00:00.000Z'
  const orders = { quantity: '9007199254740993', orderCount: '1' }
  const market = { bid: orders, ask: orders, bidClose: orders, askClose: orders }
  const book = {
    type: 'orderbook',
    timestamp,
    instrumentId: '7203',
    venue: 'XTKS',
    market,
    levels: [{ ...market, price: '1234.5' }],
  }
  const limits = {
    type: 'price_limits',
    instrumentId: '7203',
    venue: 'XTKS',
    timestamp,
    upperLimitPrice: '1500.5',
  }
  const master = {
    ...limits,
    type: 'instrument_master',
    name: '銘柄名',
    tickType: '3',
    lotSize: 100,
  }
  const fetchStream = vi.fn(
    async (_url: URL, _init: RequestInit) =>
      new Response(
        new ReadableStream({
          start(output) {
            for (const chunk of [
              ': comment\r\n\r\nevent: quo',
              `te\r\ndata: {"type":"quote",\r\ndata: "instrumentId":"7203","venue":"XTKS","timestamp":"${timestamp}","sourceTimeUs":32400000001,"sourceSequence":42,"sourceLatestSequence":43}\r`,
              `\n\r\nevent: trade\ndata: {"type":"trade","instrumentId":"7203","venue":"XTKS","timestamp":"${timestamp}","sourceTimeUs":0,"sourceSequence":0,"price":"100","quantity":"10"}\n\n`,
              `event: heartbeat\ndata: {"type":"heartbeat","timestamp":"${timestamp}"}\n\n`,
              `event: orderbook\ndata: ${JSON.stringify(book)}\n\n`,
              `event: instrument_master\ndata: ${JSON.stringify(master)}\n\n`,
              `event: price_limits\ndata: ${JSON.stringify(limits)}\n\n`,
            ])
              output.enqueue(encoder.encode(chunk))
          },
          cancel: () => cancelled.resolve(),
        }),
        { headers: { 'Content-Type': 'text/event-stream; charset=utf-8' } },
      ),
  )
  vi.stubGlobal('fetch', fetchStream)
  const client = await connectMnie({
    baseURL: 'https://example.com',
    token: 'test-token',
    WebSocket: OpeningWebSocket as unknown as typeof WebSocket,
  })
  try {
    const account = client.account('a/b')
    expect(account.streams?.()).toEqual(['investments.market.stream'])
    const iterator = account.subscribe!(
      'investments.market.stream',
      {
        instruments: [{ instrumentId: '7203', venue: 'XTKS' }],
        channels: ['quote', 'trade', 'heartbeat', 'orderbook', 'instrument_master', 'price_limits'],
      },
      { signal: abort.signal },
    )[Symbol.asyncIterator]()
    expect((await iterator.next()).value).toEqual({
      type: 'quote',
      instrumentId: '7203',
      venue: 'XTKS',
      timestamp,
      sourceTimeUs: 32_400_000_001,
      sourceSequence: 42,
      sourceLatestSequence: 43,
    })
    expect((await iterator.next()).value).toEqual({
      type: 'trade',
      instrumentId: '7203',
      venue: 'XTKS',
      timestamp,
      sourceTimeUs: 0,
      sourceSequence: 0,
      price: '100',
      quantity: '10',
    })
    expect((await iterator.next()).value).toEqual({ type: 'heartbeat', timestamp })
    expect((await iterator.next()).value).toEqual(book)
    expect((await iterator.next()).value).toEqual(master)
    expect((await iterator.next()).value).toEqual(limits)
    const [url, init] = fetchStream.mock.calls[0]!
    expect(url.pathname).toBe('/api/v1/accounts/a%2Fb/market/stream')
    expect(Object.fromEntries(url.searchParams)).toEqual({
      instruments: '7203',
      venues: 'XTKS',
      channels: 'quote,trade,heartbeat,orderbook,instrument_master,price_limits',
    })
    expect(new Headers(init.headers).get('authorization')).toBe('Bearer test-token')
    const pending = iterator.next()
    abort.abort()
    expect(await pending).toMatchObject({ done: true })
    await cancelled.promise
  } finally {
    client.close()
  }
})

test('the remote market stream rejects an order book with an invalid level', async () => {
  const orders = { quantity: '100', orderCount: '1' }
  const market = { bid: orders, ask: orders, bidClose: orders, askClose: orders }
  const book = {
    type: 'orderbook',
    instrumentId: '7203',
    venue: 'XTKS',
    timestamp: '2026-01-05T00:00:00.000Z',
    market,
    levels: [{ ...market, price: '1234.5', askClose: { ...orders, orderCount: 1 } }],
  }
  vi.stubGlobal(
    'fetch',
    async () =>
      new Response(`event: orderbook\ndata: ${JSON.stringify(book)}\n\n`, {
        headers: { 'Content-Type': 'text/event-stream' },
      }),
  )
  const events = subscribeMarketStream(
    new URL('https://example.test'),
    'test-token',
    { channels: ['orderbook'] },
    new AbortController().signal,
  )
  await expect(events[Symbol.asyncIterator]().next()).rejects.toThrow(
    'invalid Mnie market stream event',
  )
})

test('the remote profile surfaces unsupported streaming as an error', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: URL) => {
      expect(url.pathname).toBe('/api/v1/profiles/test/market/stream')
      return Response.json({ error: 'OPERATION_UNSUPPORTED' }, { status: 501 })
    }),
  )
  const client = await connectMnie({
    baseURL: 'https://example.com',
    token: 'test-token',
    WebSocket: OpeningWebSocket as unknown as typeof WebSocket,
  })
  try {
    const iterator = client.profile('test').subscribe!('investments.market.stream', {})[
      Symbol.asyncIterator
    ]()
    await expect(iterator.next()).rejects.toThrow('HTTP 501: OPERATION_UNSUPPORTED')
  } finally {
    client.close()
  }
})

test.each([
  { sourceTimeUs: '32400000001' },
  { sourceSequence: -1 },
  { sourceLatestSequence: Number.MAX_SAFE_INTEGER + 1 },
  { sourceTimeUs: 0.5 },
])('the remote profile rejects invalid market source metadata %o', async (metadata) => {
  const event = {
    type: 'quote',
    instrumentId: '7203',
    venue: 'XTKS',
    timestamp: '2026-01-05T00:00:00.000Z',
    ...metadata,
  }
  vi.stubGlobal(
    'fetch',
    vi.fn(
      async () =>
        new Response(`event: quote\ndata: ${JSON.stringify(event)}\n\n`, {
          headers: { 'Content-Type': 'text/event-stream' },
        }),
    ),
  )
  const client = await connectMnie({
    baseURL: 'https://example.com',
    token: 'test-token',
    WebSocket: OpeningWebSocket as unknown as typeof WebSocket,
  })
  try {
    const iterator = client.profile('test').subscribe!('investments.market.stream', {})[
      Symbol.asyncIterator
    ]()
    await expect(iterator.next()).rejects.toThrow('invalid Mnie market stream event')
  } finally {
    client.close()
  }
})
