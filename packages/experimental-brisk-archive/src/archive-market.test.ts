import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'
import * as zlib from 'node:zlib'
import { expect, test, vi } from 'vite-plus/test'
import { WebSocketServer } from 'ws'
import { createBriskArchive, readBriskArchive, type BriskArchiveEndReason } from './archive'
import { recordBriskArchive, replayBriskArchive } from './archive-market'
import { MASTER_RECORD_SIZE, type SbiSession } from '@mnie/provider-sbi-sec/brisk'

vi.mock('@mnie/provider-sbi-sec/brisk', () => import('../../provider-sbi-sec/src/brisk'))

const local = vi.hoisted(() => ({ url: '', pause: vi.fn(), resume: vi.fn() }))
vi.mock('ws', async (importOriginal) => {
  const ws = await importOriginal<typeof import('ws')>()
  return {
    ...ws,
    default: class extends ws.default {
      constructor() {
        super(local.url, 'flex')
      }
      override pause() {
        local.pause()
        super.pause()
      }
      override resume() {
        local.resume()
        super.resume()
      }
    },
  }
})

function fixtureBootstrap() {
  const master = new Uint8Array(2 * MASTER_RECORD_SIZE).fill(32)
  const masterView = new DataView(master.buffer)
  const encoder = new TextEncoder()
  for (const [issue, code] of ['1301', '1302'].entries()) {
    const offset = issue * MASTER_RECORD_SIZE
    masterView.setUint32(offset, (1 << 25) | issue, true)
    master.set(encoder.encode(code), offset + 50)
    master.set(encoder.encode('100'), offset + 124)
  }
  const snapshot = new Uint8Array(140)
  const snapshotView = new DataView(snapshot.buffer)
  for (const offset of [0, 70]) {
    snapshotView.setUint32(offset, 70, true)
    snapshotView.setUint32(offset + 8, 3, true)
    snapshot.set([30, 7], offset + 20)
    snapshot[offset + 53] = 1
  }

  const metadata = {
    date: '2026-12-01',
    flex_version: 18000,
    schedule_info: {
      morning_session_pre_open_time: 0,
      morning_session_open_time: 0,
      morning_session_close_time: 0,
      afternoon_session_pre_open_time: 0,
      afternoon_session_open_time: 0,
      afternoon_session_pre_close_time: 20,
      afternoon_session_close_time: 31,
      sq_jump_interval: 180,
    },
  }
  return { master, snapshot, metadata }
}

const archiveTest = test.skipIf(typeof zlib.zstdCompress !== 'function')
archiveTest.each(['stopped', 'market-finished', 'disconnected', 'failed'] as const)(
  'records all instruments and preserves the %s terminal state',
  async (reason) => {
    const folder = await mkdtemp(join(tmpdir(), 'brisk-market-test-'))
    const path = join(folder, 'capture.briskar')
    const server = new WebSocketServer({ port: 0, host: '127.0.0.1' })
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('test listener has no port')
    local.url = `ws://127.0.0.1:${address.port}`

    const { master, snapshot, metadata } = fixtureBootstrap()
    const frames = Uint8Array.of(0x88, 2, 0, 8, 0, 0, 0, 7, 0, 0, 0)
    const catchUp = Uint8Array.of(1, 0, 8, 0, 0)
    const firstHalf = Uint8Array.of(0x11, 0)
    const secondHalf = Uint8Array.of(8, 0, 0)
    const afterFirstClose = Uint8Array.of(1, 0, 8, 0, 0)
    const controlLength = 3 * 255 * 8 + 4
    const burst = new Uint8Array(Math.ceil((4 * 1024 * 1024) / controlLength) * controlLength)
    for (let offset = 0; offset < burst.length; offset += controlLength) {
      burst.set([8, 255, 255, 255], offset)
    }
    const heartbeat = Uint8Array.of(0xf0, 1, 0, 0, 0, 0, 0, 0, 0)
    const stop = new AbortController()
    server.on('connection', (socket) => {
      socket.once('message', () => {
        switch (reason) {
          case 'stopped':
            stop.abort()
            break
          case 'market-finished':
            socket.close(1000)
            break
          case 'disconnected':
            socket.terminate()
            break
          case 'failed':
            socket.send('unexpected text')
            break
        }
      })
      socket.send(frames)
    })

    const origin = 'https://api.brisk.jp'
    const responses = new Map([
      ['/api/frontend/boot', Response.json({ api_endpoint: origin, api_token: 'fixture' })],
      [
        '/api/app/boot',
        Response.json({
          ...metadata,
          session_status: 'running',
          ws_url: '/realtime/0',
          master: 'master',
          snapshot: 'snapshot',
        }),
      ],
      ['/api/master/master', new Response(master)],
      ['/api/snapshot/snapshot', new Response(snapshot)],
    ])
    vi.stubGlobal('fetch', async (url: URL) => {
      if (url.pathname === '/api/stocks_update') {
        setImmediate(() => {
          for (const socket of server.clients) {
            socket.send(firstHalf)
            socket.send(secondHalf)
            if (reason === 'stopped') {
              socket.send(afterFirstClose)
              socket.send(burst)
            }
            socket.send(heartbeat)
          }
        })
        return new Response(catchUp)
      }
      const response = responses.get(url.pathname)
      if (!response) throw new Error(`unexpected path ${url.pathname}`)
      return response.clone()
    })

    local.pause.mockClear()
    local.resume.mockClear()
    try {
      const session = {
        mainSite: {
          brisk: {
            baseUrl: origin,
            zenitaBaseUrl: origin,
            cookieHeader: '',
            authenticatedAt: new Date().toISOString(),
          },
        },
      } as SbiSession
      const recording = recordBriskArchive(session, path, { signal: stop.signal })
      if (reason === 'failed') await expect(recording).rejects.toThrow('text frame')
      else if (reason === 'disconnected')
        await expect(recording).rejects.toThrow('before market close')
      else await expect(recording).resolves.toMatchObject({ masterIssueCount: 2, reason })

      const kinds = []
      const feeds: Uint8Array[] = []
      for await (const entry of readBriskArchive(path)) {
        kinds.push(entry.kind)
        if (entry.kind === 'feed') feeds.push(entry.data)
        if (entry.kind === 'catchUp') expect([...entry.data]).toEqual([...catchUp])
        if (entry.kind === 'end') expect(entry.reason).toBe(reason)
      }
      const updates =
        reason === 'stopped'
          ? [firstHalf, secondHalf, afterFirstClose, burst, heartbeat]
          : [firstHalf, secondHalf, heartbeat]
      expect(kinds).toEqual([
        'bootstrap',
        'feed',
        'catchUp',
        'begin',
        ...updates.map(() => 'feed'),
        'end',
      ])
      const packets = [frames, ...updates]
      expect(feeds).toHaveLength(packets.length)
      for (const [index, packet] of packets.entries()) {
        expect(Buffer.from(feeds[index]!).equals(packet)).toBe(true)
      }
      const market = await replayBriskArchive(path, { retainQuoteHistory: ['1301'] })
      if (reason === 'stopped') {
        expect(market.quote('1301')).toMatchObject({ frame: 9, sourceTimeUs: 32 })
        expect(local.pause).toHaveBeenCalled()
        expect(local.resume).toHaveBeenCalled()
      }
      expect(market.reason).toBe(reason)
      expect(market.hasIncompleteRecord).toBe(false)
      expect(market.quote('1301', 8)).toMatchObject({ frame: 8, sourceTimeUs: 31 })
      expect(market.quote('1302')).toMatchObject({ frame: 8, sourceTimeUs: 31 })
    } finally {
      stop.abort()
      vi.unstubAllGlobals()
      for (const socket of server.clients) socket.terminate()
      await new Promise<void>((resolve) => server.close(() => resolve()))
      await rm(folder, { recursive: true })
    }
  },
)

archiveTest.each([
  undefined,
  'stopped',
  'disconnected',
  'failed',
  'imported',
  'market-finished',
] as const)(
  'replays only complete records when the archive ends mid-record (%s)',
  async (reason: BriskArchiveEndReason | undefined) => {
    const folder = await mkdtemp(join(tmpdir(), 'brisk-partial-test-'))
    const path = join(folder, 'capture.briskar')
    try {
      const writer = await createBriskArchive(path, fixtureBootstrap())
      writer.append({ kind: 'feed', data: Uint8Array.of(0x88, 2, 0, 7, 0, 0, 0, 7, 0, 0, 0) })
      writer.append({ kind: 'begin' })
      writer.append({ kind: 'feed', data: Uint8Array.of(0x11, 0) })
      await writer.close(reason)
      if (reason === undefined) {
        await expect(replayBriskArchive(path)).rejects.toThrow('end')
      }
      const market = replayBriskArchive(path, { allowIncomplete: true })
      if (reason === 'imported' || reason === 'market-finished') {
        await expect(market).rejects.toThrow('mid-record')
      } else {
        const state = await market
        expect(state.hasIncompleteRecord).toBe(true)
        expect(state.reason).toBe(reason)
        expect(state.quote('1302')).toMatchObject({ frame: 7, sourceTimeUs: 30 })
      }
    } finally {
      await rm(folder, { recursive: true })
    }
  },
)
