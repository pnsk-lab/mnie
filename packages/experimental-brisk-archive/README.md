# @mnie/experimental-brisk-archive

Record one authenticated SBI BRiSK connection for every instrument in the feed. This private workspace package saves the master, initial snapshot, inbound binary WebSocket frames, HTTP catch-up payloads, and the point where live replay begins. Reading the archive restores the frame types, bytes, boundaries and order. Local arrival times and outbound messages are outside the format.

## Record and replay

Run from the repository root with Bun. Set `MNIE_DATABASE_PATH` to the server database and `BRISK_PROFILE_ID` to its configured SBI profile. The command uses the profile's stored passkey. Each recording needs a new filename.

```sh
pnpm --filter @mnie/provider-sbi-sec build
bun scripts/brisk-archive.ts record "$BRISK_PROFILE_ID" workspace/session.briskar --live-only
bun scripts/brisk-archive.ts verify workspace/session.briskar
bun scripts/brisk-archive.ts replay workspace/session.briskar 7203
```

Ctrl+C flushes received frames. A disconnect ends the file and reports an error. A new connection starts a separate archive. Omit `--live-only` to permit a snapshot-only recording after the market closes.

```ts
import { recordBriskArchive, replayBriskArchive } from '@mnie/experimental-brisk-archive'

const summary = await recordBriskArchive(session, path, { signal, liveOnly: true })
const market = await replayBriskArchive(path, { retainQuoteHistory: ['7203'] })
const quote = market.quote('7203')
const book = market.orderBook('7203')
```

Use `readBriskArchive(path)` to iterate the original feed. Strict reads check every consumed block and require an end marker when read to EOF. Pass `{ allowIncomplete: true }` to recover complete blocks up to a torn tail after the bootstrap. Checksums still apply. A market replay needs its start event. On an interrupted session, `hasIncompleteRecord` reports a final frame fragment while quotes reflect the last complete record.

## Convert an existing recording

The legacy directory contains `market.json`, `master.bin`, `snapshot.bin` and `events.bin`. The comparison below checks the metadata as JSON and SHA-256 over the master, snapshot and original framed event stream, including event types and lengths.

```sh
bun scripts/brisk-archive.ts import workspace/old-capture workspace/converted.briskar
bun scripts/brisk-archive.ts verify workspace/converted.briskar workspace/old-capture
```

## Compression

- Master records and snapshot fields occupy separate byte columns. Repeated values and leading bytes of variable-width fields compress together. An opaque or fragmented packet retains its original representation.
- Each eligible event block ranks instruments by frequency. The first 224 ranks use one byte. For timestamps, both reader and writer derive the number of intervening updates since each symbol last appeared. Grouping the timestamp columns by this distance requires no stored permutation. This adapts dictionary and byte-stream splitting techniques to the exchange feed. [Parquet encodings](https://parquet.apache.org/docs/file-format/data-pages/encodings/) · [BtrBlocks](https://www.cs.cit.tum.de/fileadmin/w00cfj/dis/papers/btrblocks.pdf)
- A small per-symbol cache remembers eight recent tick low bytes for each order-book side. Revisited prices encode as their position in the cache. A miss encodes the delta among the remaining byte values. Trade prices use a reversible difference at the original wire width. [Bentley et al., A Locally Adaptive Data Compression Scheme](https://www.cs.cmu.edu/~sleator/papers/Adaptive-data-compression.htm)
- Event blocks use Brotli quality 11. During live recording the writer uses quality 10 for a block queued behind an unfinished write. It enforces backpressure and commits in capture order. Live bootstrap blocks use Zstandard level 9 so the socket can open promptly. Offline conversion uses Brotli quality 11 for the transposed master and snapshot. The file is created exclusively with mode 0600 and each block is synced. Live blocks roll at 4 MiB, 32,768 events or 10 seconds, whichever comes first. A single large frame can exceed the block target. The reader checks block sizes and integrity before yielding the payload. [Brotli format](https://www.rfc-editor.org/rfc/rfc7932) · [Zstandard format](https://www.rfc-editor.org/rfc/rfc8878.html)

The timestamp trials included per-symbol delta-of-delta. That prediction made these irregular updates larger. Sorting by symbol and simple board-byte differences also lost to preserving update order and using a local price cache. [Gorilla](https://www.vldb.org/pvldb/vol8/p1816-teller.pdf)

## Measured on December 1, 2026

The afternoon recording covers 12:47–15:28 JST, with 4,449 instruments, 1,739,431 inbound WebSocket frames, one HTTP catch-up and one live-start marker. All sizes below include the master, initial snapshot and metadata. The dense conversion was assembled from independently encoded event blocks. Verifying the resulting file against the original matched every input frame and both binary bootstrap files by SHA-256.

| Same afternoon input                                       |           Bytes |
| ---------------------------------------------------------- | --------------: |
| Legacy files as received                                   |     687,754,477 |
| Existing Zstandard level 3 files                           |     456,040,392 |
| Legacy streams compressed with Zstandard level 9           |     421,145,451 |
| First column layout and Zstandard level 9                  |     346,477,829 |
| Frequency dictionary, time and price transforms, Brotli 11 | **286,220,120** |

On event blocks 8, 32, 88 and 125 (16,775,448 input bytes), direct Brotli 11 occupied 9,653,389 bytes. The production columns occupied 7,266,688 bytes with Zstandard 19, 7,276,064 with Zstandard 22, 7,089,622 with Brotli 10 and 6,966,416 with Brotli 11, including block headers and checksums. A separate window around the close produced a 26,518,866-byte archive with 16,267 WebSocket frames and complete replay for 4,449 instruments.

To check ingestion under load, we replayed the busiest recorded two-minute interval into the live writer, using the original server heartbeat times at five-second granularity. All 17,305 frames matched. Two of nine blocks used quality 10. Exact arrival times within a heartbeat interval were unavailable. We also exercised a real authenticated after-close snapshot and a loopback streaming connection.

## Reproduce the measurements

Compare compressor settings on the same event blocks. The benchmark reports input bytes, container bytes for each block, transform time and compression time. It checks both the column transform and the compressor by restoring the bytes. Omit the indices to benchmark the first event block.

```sh
bun packages/experimental-brisk-archive/benchmark.ts workspace/converted.briskar 8,32,88,125
```
