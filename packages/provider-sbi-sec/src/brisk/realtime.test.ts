import { describe, expect, test, vi } from 'vite-plus/test'
import {
  createBriskCatchUpRequest,
  BriskRealtimeConnection,
  resolveBriskApiBase,
  resolveBriskRealtimeRoute,
  resolveBriskWebSocketUrl,
} from './realtime'
import { createProviderFromClient } from '../provider'
import { createMethodsFromSession } from '../methods'
import { MASTER_RECORD_SIZE } from './protocol'

describe('resolveBriskWebSocketUrl', () => {
  test('resolves the boot realtime path against the API endpoint as wss', () => {
    const url = resolveBriskWebSocketUrl('/realtime/0?session=abc', 'https://api.brisk.jp')
    expect(url.protocol).toBe('wss:')
    expect(url.hostname).toBe('api.brisk.jp')
    expect(url.pathname).toBe('/realtime/0')
    expect(url.searchParams.get('session')).toBe('abc')
  })

  test('keeps a series-qualified realtime path', () => {
    const url = resolveBriskWebSocketUrl('/realtime/2?session=abc', 'https://api.brisk.jp')
    expect(url.pathname).toBe('/realtime/2')
  })

  test('rejects non-BRiSK websocket targets', () => {
    expect(() =>
      resolveBriskWebSocketUrl('https://example.test/realtime/0', 'https://api.brisk.jp'),
    ).toThrow('outside brisk.jp')
    expect(() => resolveBriskWebSocketUrl('/realtime/0', 'http://api.brisk.jp')).toThrow(
      'not an HTTPS origin',
    )
  })
})

describe('resolveBriskRealtimeRoute', () => {
  test('qualifies the legacy socket path and uses the series-free catch-up route', () => {
    const route = resolveBriskRealtimeRoute('/realtime?session=abc', 'https://api.brisk.jp', 2)
    expect(route.wsUrl.pathname).toBe('/realtime/0')
    expect(route.wsUrl.searchParams.get('session')).toBe('abc')
    expect(route.series).toBeUndefined()
  })

  test('preserves explicit series zero', () => {
    const route = resolveBriskRealtimeRoute('/realtime/0', 'https://api.brisk.jp', 0)
    expect(route.wsUrl.pathname).toBe('/realtime/0')
    expect(route.series).toBe(0)
  })
})

describe('createBriskCatchUpRequest', () => {
  test('builds the parallel issue/update-number arrays used by stocks_update', () => {
    expect(
      createBriskCatchUpRequest([
        { issueId: 3, from: 10, to: 15 },
        { issueId: 9, from: 0, to: 2 },
      ]),
    ).toEqual({
      issue_ids: [3, 9],
      update_numbers_from: [10, 0],
      update_numbers_to: [15, 2],
    })
  })
})

describe('resolveBriskApiBase', () => {
  test('uses the local BRiSK origin only when preferred', () => {
    expect(resolveBriskApiBase('https://api.brisk.jp', 'https://sbi.brisk.jp', true)).toBe(
      'https://sbi.brisk.jp',
    )
  })

  test('normalizes a valid API endpoint to its origin', () => {
    expect(resolveBriskApiBase('https://api.brisk.jp/path', 'https://sbi.brisk.jp')).toBe(
      'https://api.brisk.jp',
    )
  })

  test('rejects non-BRiSK or non-HTTPS API endpoints', () => {
    expect(() => resolveBriskApiBase('https://example.test', 'https://sbi.brisk.jp')).toThrow(
      'outside brisk.jp',
    )
    expect(() => resolveBriskApiBase('http://api.brisk.jp', 'https://sbi.brisk.jp')).toThrow(
      'outside brisk.jp',
    )
  })
})

test('initializes a finished session from the snapshot without a socket URL', async () => {
  const origin = 'https://api.brisk.jp'
  const master = new Uint8Array(MASTER_RECORD_SIZE).fill(32)
  const encoder = new TextEncoder()
  new DataView(master.buffer).setUint32(0, 1 << 25, true)
  master.set(encoder.encode('1301'), 50)
  master.set(encoder.encode('100'), 124)
  const snapshot = new Uint8Array(70)
  const view = new DataView(snapshot.buffer)
  view.setUint32(0, snapshot.length, true)
  view.setUint32(8, 3, true)
  snapshot.set([30, 7], 20)
  snapshot[53] = 1

  const responses = new Map([
    ['/api/frontend/boot', Response.json({ api_endpoint: origin, api_token: 'fixture' })],
    [
      '/api/app/boot',
      Response.json({
        date: '2026-12-01',
        flex_version: 18000,
        session_status: 'done',
        master: 'master',
        snapshot: 'snapshot',
        schedule_info: {
          morning_session_pre_open_time: 0,
          morning_session_open_time: 0,
          morning_session_close_time: 0,
          afternoon_session_pre_open_time: 0,
          afternoon_session_open_time: 0,
          afternoon_session_pre_close_time: 20,
          afternoon_session_close_time: 30,
          sq_jump_interval: 180,
        },
      }),
    ],
    ['/api/master/master', new Response(master)],
    ['/api/snapshot/snapshot', new Response(snapshot)],
  ])
  const fetchMock = vi.fn(async (url: URL) => {
    const response = responses.get(url.pathname)
    if (!response) throw new Error(`unexpected path ${url.pathname}`)
    return response.clone()
  })
  vi.stubGlobal('fetch', fetchMock)
  try {
    const onQuote = vi.fn()
    const onOrderBook = vi.fn()
    const onMarketFinished = vi.fn()
    const session = {
      mainSite: {
        brisk: {
          baseUrl: origin,
          zenitaBaseUrl: origin,
          cookieHeader: '',
          authenticatedAt: new Date().toISOString(),
        },
      },
    } as Parameters<typeof BriskRealtimeConnection.connect>[0]
    const connection = await BriskRealtimeConnection.connect(session, {
      onQuote,
      onOrderBook,
      onMarketFinished,
    })

    expect(connection.sessionDone).toBe(true)
    expect(connection.marketTimeUs).toBe(30)
    expect(connection.quote('1301')).toMatchObject({ frame: 7 })
    expect(onQuote).toHaveBeenCalledTimes(1)
    expect(onOrderBook).toHaveBeenCalledExactlyOnceWith('1301', connection.orderBook('1301'))
    expect(onMarketFinished).toHaveBeenCalledTimes(1)
    expect(await connection.closed).toEqual({ code: 1000, reason: '' })
    expect(fetchMock).toHaveBeenCalledTimes(4)

    const start = vi.fn(async () => {})
    const append = vi.fn(async () => {
      throw new Error('consumer failed')
    })
    await expect(BriskRealtimeConnection.connect(session, {}, { start, append })).rejects.toThrow(
      'consumer failed',
    )
    expect(start).toHaveBeenCalledExactlyOnceWith({
      master,
      snapshot,
      metadata: {
        date: '2026-12-01',
        flex_version: 18000,
        schedule_info: connection.schedule,
        exceptional_sq: undefined,
        base_prices: undefined,
      },
    })
    expect(append).toHaveBeenCalledExactlyOnceWith({ kind: 'snapshot' })

    const replayProvider = createProviderFromClient(createMethodsFromSession(session))
    try {
      const method = 'investments.market.replay.get'
      const latest = await replayProvider.invoke(method, { instrumentId: '1301', frame: 'latest' })
      expect(latest).toMatchObject({
        tradingDate: '2026-12-01',
        frame: 7,
        latestFrame: 7,
        quote: { sourceTimeUs: 30 },
        orderBook: { levels: [] },
      })
      await expect(
        replayProvider.invoke(method, {
          instrumentId: '1301',
          tradingDate: latest.tradingDate,
          frame: latest.frame,
        }),
      ).resolves.toEqual(latest)
    } finally {
      await replayProvider.close()
    }

    const provider = createProviderFromClient(createMethodsFromSession(session), {
      connectRealtime: async () => connection,
    })
    const close = vi.spyOn(connection, 'close')
    const ohlc = vi.spyOn(connection, 'ohlc').mockReturnValue([
      {
        openPrice10: 1001,
        highPrice10: 1020,
        lowPrice10: 999,
        closePrice10: 1010,
        turnover10: 12345,
      },
      { openPrice10: 0, highPrice10: 0, lowPrice10: 0, closePrice10: 0, turnover10: 0 },
      { openPrice10: 0, highPrice10: 0, lowPrice10: 0, closePrice10: 1032, turnover10: 0 },
    ])
    expect(await provider.invoke('investments.market.schedule.get', { venue: 'XTKS' })).toEqual({
      venue: 'XTKS',
      tradingDate: '2026-12-01',
      sessions: [
        {
          preOpenTime: '2026-11-30T15:00:00.000Z',
          openTime: '2026-11-30T15:00:00.000Z',
          closeTime: '2026-11-30T15:00:00.000Z',
        },
        {
          preOpenTime: '2026-11-30T15:00:00.000Z',
          openTime: '2026-11-30T15:00:00.000Z',
          preCloseTime: '2026-11-30T15:00:00.000Z',
          closeTime: '2026-11-30T15:00:00.000Z',
        },
      ],
      specialQuoteUpdateIntervalSeconds: 180,
    })
    expect(
      await provider.invoke('investments.market.ohlc.get', { venue: 'XTKS', instrumentId: '1301' }),
    ).toEqual({
      venue: 'XTKS',
      instrumentId: '1301',
      tradingDate: '2026-12-01',
      intervalSeconds: 300,
      bars: [
        {
          startTime: '2026-11-30T15:00:00.000Z',
          endTime: '2026-11-30T15:05:00.000Z',
          openPrice: '100.1',
          highPrice: '102',
          lowPrice: '99.9',
          closePrice: '101',
          turnover: '1234.5',
        },
        {
          startTime: '2026-11-30T15:10:00.000Z',
          endTime: '2026-11-30T15:15:00.000Z',
          closePrice: '103.2',
        },
      ],
    })
    expect(ohlc).toHaveBeenCalledWith('1301')
    const history = vi.spyOn(connection, 'history').mockReturnValue([
      {
        issueId: 0,
        code: '1301',
        frame: 7,
        timeUs: 30,
        price10: 1015,
        quantity: 200,
        side: 1,
      },
    ])
    expect(
      await provider.invoke('investments.market.trades.list', {
        venue: 'XTKS',
        instrumentId: '1301',
      }),
    ).toEqual({
      venue: 'XTKS',
      instrumentId: '1301',
      tradingDate: '2026-12-01',
      trades: [
        {
          instrumentId: '1301',
          venue: 'XTKS',
          sourceTimeUs: 30,
          sourceSequence: 7,
          price: '101.5',
          quantity: '200',
          side: 'buy',
        },
      ],
    })
    expect(history).toHaveBeenCalledWith('1301')
    expect(
      await provider.invoke('investments.market.instruments.list', {
        venue: 'XTKS',
        instrumentIds: ['1301'],
      }),
    ).toEqual({
      venue: 'XTKS',
      tradingDate: '2026-12-01',
      instruments: [
        expect.objectContaining({
          instrumentId: '1301',
          venue: 'XTKS',
        }),
      ],
    })
    await expect(
      provider.invoke('investments.market.schedule.get', { venue: 'XNAS' }),
    ).rejects.toThrow('venue XTKS')
    expect(close).toHaveBeenCalledTimes(4)
    await provider.close()
  } finally {
    vi.unstubAllGlobals()
  }
})
