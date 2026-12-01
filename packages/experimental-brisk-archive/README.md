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

To recompress an existing `.briskar` with the current codec, choose a new output path. Repacking reads the source in order and preserves the bootstrap, event bytes and end reason.

```sh
bun scripts/brisk-archive.ts repack workspace/previous.briskar workspace/compact.briskar
bun scripts/brisk-archive.ts verify workspace/compact.briskar
```

## Compression

- A large snapshot contains both individual trades and five-minute bars. The writer reconstructs each instrument’s bars from its trades, then XORs the original price, volume and turnover payloads with the predictions. It infers turnover per tick from earlier bars in the same snapshot. Corrections, unusual varint widths and the original byte order survive. The reader reconstructs the same predictors from the stored trades.
- Updates often cycle through the same instruments, with some dropping out on later rounds. Each run stores the first round and an appearance count per instrument. For large runs, the first round samples IDs without replacement and gives extra weight to participants from recent rounds. Other blocks can use frequency-ranked IDs or the original ID bytes. [Parquet encodings](https://parquet.apache.org/docs/file-format/data-pages/encodings/) · [BtrBlocks](https://www.cs.cit.tum.de/fileadmin/w00cfj/dis/papers/btrblocks.pdf)
- The writer aligns instrument clocks using neighboring updates in repeated rounds. It estimates per-instrument offsets, discounts outliers and stores the offsets once per block. The reader predicts a timestamp from the preceding clock and decodes the residual using the gap since the instrument’s last update and whether its neighbors recur in the same order.
- Ten order-book columns use a binary range coder. It combines the field’s baseline probability with three estimates from past observations. They use the previous byte for this instrument, the previous byte at a price level indexed modulo 64, and the previous byte under the current group flags. The weights adapt after every bit. The model resets at block boundaries and allocates about 31 MiB of tables for an eligible block. [Mahoney, Data Compression Explained](https://mattmahoney.net/dc/dce.html)
- A small per-symbol cache remembers eight recent tick low bytes for each order-book side. Revisited prices encode as their position in the cache. A miss encodes the delta among the remaining byte values. Trade prices use a reversible difference at the original wire width. [Bentley et al., A Locally Adaptive Data Compression Scheme](https://www.cs.cmu.edu/~sleator/papers/Adaptive-data-compression.htm)
- Event blocks use Brotli quality 11. During live recording the writer uses quality 10 for a block queued behind an unfinished write. It enforces backpressure and commits in capture order. Live bootstrap blocks use Zstandard level 9 so the socket can open promptly. Offline conversion uses Brotli quality 11 for the transposed master and snapshot. The file is created exclusively with mode 0600 and each block is synced. Live blocks roll at 4 MiB, 32,768 events or 10 seconds, whichever comes first. A single large frame can exceed the block target. The reader checks block sizes and integrity before yielding the payload. [Brotli format](https://www.rfc-editor.org/rfc/rfc7932) · [Zstandard format](https://www.rfc-editor.org/rfc/rfc8878.html)

The timestamp trials included per-symbol delta-of-delta. That prediction made these irregular updates larger. Sorting by symbol and simple board-byte differences also lost to preserving update order and using a local price cache. [Gorilla](https://www.vldb.org/pvldb/vol8/p1816-teller.pdf)

## Measured on December 1, 2026

The afternoon recording covers 12:47–15:28 JST, with 4,449 instruments, 1,739,431 inbound WebSocket frames, one HTTP catch-up and one live-start marker. All sizes below include the master, initial snapshot and metadata. The dense conversion was assembled from independently encoded event blocks. Verifying the resulting file against the original matched every input frame and both binary bootstrap files by SHA-256.

| Same afternoon input                                                                 |           Bytes |
| ------------------------------------------------------------------------------------ | --------------: |
| Legacy files as received                                                             |     687,754,477 |
| Existing Zstandard level 3 files                                                     |     456,040,392 |
| Legacy streams compressed with Zstandard level 9                                     |     421,145,451 |
| First column layout and Zstandard level 9                                            |     346,477,829 |
| Frequency dictionary, time and price transforms, Brotli 11                           |     286,220,120 |
| Instrument cycles, clock residuals and order-book range coding, Brotli 11            |     247,273,934 |
| Order-book history, synchronized clocks, instrument selection and trade-derived bars | **226,261,407** |

On event blocks 8, 32, 88 and 125 (16,775,448 input bytes), direct Brotli 11 occupied 9,653,389 bytes. With the same outer Brotli settings the previous columns occupied 5,988,096 bytes and the current columns occupied 5,459,858 bytes, including headers and checksums. The separate closing recording shrank from 25,215,550 to 24,038,906 bytes with all 16,269 original events intact.

On afternoon blocks 49 and 111, held out of board-model selection, changing only the board model reduced storage from 2,982,461 to 2,815,775 bytes. Applying all transforms to those blocks produced 2,719,803 bytes. The two-minute live-writer test used the original five-second heartbeat groups from the busiest recorded interval. Both runs recovered all 17,305 frames with zero backpressure waits. The first used nine quality-11 commits. A repeat used nine quality-11 commits and one quality-10 commit as the timer produced a different final block boundary. Individual frame arrival times were unavailable. A separate authenticated after-close SDK call recorded and replayed the snapshot for all 4,449 instruments.

### How much information does the preceding trade add?

Using the December 1 after-close snapshot, we fitted per-instrument outcome frequencies on morning trades and froze them before scoring the afternoon. Each comparison uses the same eligible transitions and a half-count per outcome. The history model also sees the preceding outcome for the same instrument. It starts afresh at session boundaries. The scores are held-out cross-entropy in bits per transition, separate from measured archive bytes.

| Afternoon outcome                          | Transitions | Instrument frequencies | With preceding outcome |
| ------------------------------------------ | ----------: | ---------------------: | ---------------------: |
| Reported trade side                        |   2,232,240 |                 1.0052 |                 0.9412 |
| Direction of the next nonzero price change |   1,002,115 |                 1.0029 |                 0.9849 |

Previous side carried more information on this date than the preceding price direction. The storage model also uses book fields, instrument recurrence and timestamps. Earlier London Stock Exchange research motivated testing persistence separately from returns. [Lillo and Farmer, The Long Memory of the Efficient Market](https://arxiv.org/abs/cond-mat/0311053)

## Reproduce the measurements

Compare compressor settings on the same event blocks. The benchmark reports input bytes, container bytes for each block, transform time and compression time. It checks both the column transform and the compressor by restoring the bytes. The source-columns method compresses the input archive’s stored column layout with Brotli 11, so passing an older archive compares both layouts on identical blocks. Omit the indices to benchmark the first event block.

```sh
bun packages/experimental-brisk-archive/benchmark.ts workspace/converted.briskar 8,32,88,125
bun packages/experimental-brisk-archive/benchmark-flow.ts workspace/after-close.briskar
```
