import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vite-plus/test'
import { readBriskArchive } from './archive'
import { importLegacyBriskArchive, repackBriskArchive, verifyBriskArchive } from './legacy'

test('imports a split frame and rejects a truncated source without a completion marker', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'brisk-legacy-'))
  try {
    const schedule = Object.fromEntries(
      [
        'morning_session_pre_open_time',
        'morning_session_open_time',
        'morning_session_close_time',
        'afternoon_session_pre_open_time',
        'afternoon_session_open_time',
        'afternoon_session_pre_close_time',
        'afternoon_session_close_time',
        'sq_jump_interval',
      ].map((k, i) => [k, i + 1]),
    )
    await Promise.all([
      writeFile(
        join(dir, 'market.json'),
        JSON.stringify({ date: '2026-12-01', flex_version: 18000, schedule_info: schedule }),
      ),
      writeFile(join(dir, 'master.bin'), Buffer.alloc(0)),
      writeFile(join(dir, 'snapshot.bin'), Buffer.alloc(0)),
    ])
    // The second frame's header straddles a read boundary; its payload spans two more chunks.
    const chunkSize = 1024 * 1024
    const payloads = [
      Buffer.alloc(chunkSize - 7, 0xff),
      Buffer.alloc(2 * chunkSize - 8, 0xfe),
      // This frame's header ends exactly at a chunk boundary.
      Buffer.alloc(257, 0xfd),
    ]
    const chunks = payloads.flatMap((payload) => {
      const header = Buffer.alloc(5)
      header[0] = 1
      header.writeUInt32LE(payload.length, 1)
      return [header, payload]
    })
    const full = Buffer.concat([...chunks, Buffer.from([3, 0, 0, 0, 0])])
    await writeFile(join(dir, 'events.bin'), full)
    const ok = join(dir, 'ok.briskar')
    await importLegacyBriskArchive(dir, ok)
    expect(await verifyBriskArchive(ok, dir)).toMatchObject({
      events: { feed: 3, begin: 1 },
      reason: 'imported',
      matchesLegacy: true,
    })
    const repacked = join(dir, 'repacked.briskar')
    await repackBriskArchive(ok, repacked)
    expect(await verifyBriskArchive(repacked, dir)).toEqual(await verifyBriskArchive(ok, dir))
    await expect(repackBriskArchive(ok, ok)).rejects.toThrow()
    await writeFile(join(dir, 'events.bin'), full.subarray(0, -1))
    const partial = join(dir, 'partial.briskar')
    await expect(importLegacyBriskArchive(dir, partial)).rejects.toThrow('mid-frame')
    await expect(verifyBriskArchive(partial)).rejects.toThrow(/end/i)
    const kinds = []
    for await (const entry of readBriskArchive(partial, { allowIncomplete: true }))
      kinds.push(entry.kind)
    expect(kinds).toEqual(['bootstrap', 'feed', 'feed', 'feed'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
