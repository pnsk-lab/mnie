import { expect, test, vi } from 'vite-plus/test'
import { BriskArchiveWriter } from './archive'
import type { ArchiveStorage, BriskArchiveStoredBlock } from './archive-storage'

test('the live producer continues through its first commit and waits for the oldest on the second', async () => {
  const first = Promise.withResolvers<void>()
  const second = Promise.withResolvers<void>()
  const kinds: BriskArchiveStoredBlock['kind'][] = []
  const qualities: number[] = []
  const storage: ArchiveStorage = {
    async append(block, options) {
      kinds.push(block.kind)
      if (options?.brotliQuality) qualities.push(options.brotliQuality)
      if (kinds.length === 1) await first.promise
      else if (kinds.length === 2) await second.promise
    },
    async close() {},
  }
  const writer = new BriskArchiveWriter(storage, 0, undefined, 'live')
  const data = Buffer.alloc(4 * 1024 * 1024, 0xff)
  const event = { kind: 'feed', data } as const
  expect(writer.append(event)).toBeUndefined()
  const wait = writer.append(event)
  expect(wait).toBeInstanceOf(Promise)
  await Promise.resolve()
  expect(kinds).toEqual(['events'])
  first.resolve()
  await wait
  const done = writer.close('stopped')
  second.resolve()
  await done
  expect(kinds).toEqual(['events', 'events', 'end'])
  expect(qualities).toEqual([11, 10])
})

test.each(['live', 'offline'] as const)(
  'timer rolls follow the %s compression and backpressure policy',
  async (mode) => {
    vi.useFakeTimers()
    const first = Promise.withResolvers<void>()
    const qualities: (10 | 11 | undefined)[] = []
    const storage: ArchiveStorage = {
      async append(block, options) {
        if (block.kind !== 'events') return
        qualities.push(options?.brotliQuality)
        if (qualities.length === 1) await first.promise
      },
      async close() {},
    }
    const writer = new BriskArchiveWriter(storage, 10, undefined, mode)
    try {
      const marker = { kind: 'begin' } as const
      expect(writer.append(marker)).toBeUndefined()
      await vi.advanceTimersByTimeAsync(10)
      expect(qualities).toEqual([11])
      expect(writer.append(marker)).toBeUndefined()
      await vi.advanceTimersByTimeAsync(10)
      const pressure = writer.append(marker)
      if (mode === 'live') expect(pressure).toBeInstanceOf(Promise)
      else expect(pressure).toBeUndefined()
      first.resolve()
      await pressure
      await vi.advanceTimersByTimeAsync(10)
      await writer.close('stopped')
      expect(qualities).toEqual([11, mode === 'live' ? 10 : 11, 11])
    } finally {
      first.resolve()
      vi.useRealTimers()
    }
  },
)
