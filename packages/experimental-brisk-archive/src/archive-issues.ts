import { encodeRoster, openRoster, rosterHeaderSize, rosterMagic } from './archive-flow'

export const issueLimit = 8192
export const singleByteRanks = 224

// Ranks below 224 fit in the symbol stream. The remaining ranks use a prefix
// and a separate suffix byte. Ties are ordered by instrument ID.
function encodeRanks(issues: Uint16Array, frequency: Uint32Array) {
  const sorted = Array.from(frequency.keys()).filter((id) => frequency[id])
  sorted.sort((a, b) => frequency[b]! - frequency[a]! || a - b)
  const ranks = new Uint16Array(issueLimit)
  const dictionary = Buffer.allocUnsafe(2 + 2 * sorted.length)
  dictionary.writeUInt16LE(sorted.length)
  let suffixCount = 0
  for (const [rank, id] of sorted.entries()) {
    ranks[id] = rank
    dictionary.writeUInt16LE(id, 2 + 2 * rank)
    if (rank >= singleByteRanks) suffixCount += frequency[id]!
  }
  const symbols = Buffer.allocUnsafe(issues.length)
  const suffixes = Buffer.allocUnsafe(suffixCount)
  let suffix = 0
  for (let i = 0; i < issues.length; i++) {
    const rank = ranks[issues[i]!]!
    if (rank < singleByteRanks) symbols[i] = rank
    else {
      const rest = rank - singleByteRanks
      symbols[i] = singleByteRanks + (rest >>> 8)
      suffixes[suffix++] = rest & 255
    }
  }
  return { symbols, dictionary, suffixes }
}

export function encodeRankedIssues(issues: Uint16Array): [Uint8Array, Uint8Array] | undefined {
  if (!issues.length) return
  const frequency = new Uint32Array(issueLimit)
  for (const id of issues) frequency[id]!++
  const { symbols, dictionary, suffixes } = encodeRanks(issues, frequency)
  if (dictionary.length + suffixes.length + 4 >= issues.length) return
  return [symbols, Buffer.concat([dictionary, suffixes])]
}

// Each round is an ordered subset of the previous one. The first round and the
// number of appearances per member determine the complete sequence.
export function encodeIssueCycles(issues: Uint16Array): [Uint8Array, Uint8Array] | undefined {
  if (issues.length < 256) return undefined
  const positions = new Int32Array(issueLimit).fill(-1)
  const counts = new Uint32Array(issueLimit)
  const frequency = new Uint32Array(issueLimit)
  const firstRounds = new Uint16Array(issues.length)
  const runSizes: number[] = []
  const stops = Buffer.alloc(Math.ceil(issues.length / 8))
  let distinct = 0
  let bits = 0
  let row = 0
  while (row < issues.length) {
    const start = distinct
    while (row < issues.length) {
      const id = issues[row]!
      if (id >= issueLimit) throw new Error('invalid BRiSK issue ID')
      if (positions[id]! >= 0) break
      positions[id] = distinct - start
      counts[distinct - start] = 1
      frequency[id]!++
      firstRounds[distinct++] = id
      row++
    }
    const size = distinct - start
    let round = 1
    let previous = -1
    while (row < issues.length) {
      const position = positions[issues[row]!]!
      if (position === undefined || position < 0) break
      if (position <= previous) round++
      if (counts[position] !== round) break
      counts[position]!++
      previous = position
      row++
    }
    if (size < 128) runSizes.push(size)
    else runSizes.push((size & 127) | 128, size >>> 7)
    for (let i = 0; i < size; i++) {
      bits += counts[i]!
      const terminal = bits - 1
      stops[terminal >>> 3]! |= 1 << (terminal & 7)
      positions[firstRounds[start + i]!] = -1
    }
  }
  // If the feed rarely revisits a symbol, directly ranking every row costs less.
  if (distinct + runSizes.length + stops.length >= issues.length) return undefined

  const ids = firstRounds.subarray(0, distinct)
  const { symbols, dictionary, suffixes } = encodeRanks(ids, frequency)
  const roster =
    distinct >= 16_384 && dictionary.readUInt16LE() > singleByteRanks
      ? encodeRoster(ids, frequency, runSizes)
      : undefined
  const size = Buffer.allocUnsafe(4)
  size.writeUInt32LE(runSizes.length)
  const sizes = Uint8Array.from(runSizes)
  if (
    roster &&
    roster.header.length + roster.symbols.length <
      dictionary.length + symbols.length + suffixes.length
  )
    return [roster.symbols, Buffer.concat([roster.header, size, sizes, stops])]
  return [symbols, Buffer.concat([dictionary, size, sizes, stops, suffixes])]
}

export function decodeIssueCycles(
  symbols: Uint8Array,
  details: Uint8Array,
  rows: number,
): Uint16Array {
  const invalid = () => new Error('invalid BRiSK archive instrument cycles')
  if (
    !Number.isSafeInteger(rows) ||
    rows <= 0 ||
    rows > 128 * 1024 * 1024 ||
    !symbols.length ||
    details.length < 6
  )
    throw invalid()
  const view = new DataView(details.buffer, details.byteOffset, details.byteLength)
  const tag = view.getUint16(0, true)
  const roster = tag === rosterMagic ? openRoster(symbols, details) : undefined
  const count = roster ? issueLimit : tag
  const dictionarySize = roster ? rosterHeaderSize : 2 + count * 2
  if (!count || count > issueLimit || dictionarySize + 4 > details.length) throw invalid()
  const dictionary = new Uint16Array(count)
  if (!roster) {
    const seen = new Uint8Array(issueLimit)
    for (let i = 0; i < count; i++) {
      const id = view.getUint16(2 + 2 * i, true)
      if (id >= issueLimit || seen[id]) throw invalid()
      seen[id] = 1
      dictionary[i] = id
    }
  }
  let run = dictionarySize + 4
  const stops = run + view.getUint32(dictionarySize, true)
  let suffix = stops + Math.ceil(rows / 8)
  if (suffix > details.length) throw invalid()
  if (rows % 8 && details[suffix - 1]! >>> (rows % 8)) throw invalid()
  const result = new Uint16Array(rows)
  const active = new Uint16Array(issueLimit)
  const remaining = new Uint32Array(issueLimit)
  let symbol = 0
  let row = 0
  let bit = 0
  while (run < stops) {
    let size = details[run++]!
    if (size & 128) {
      if (run >= stops) throw invalid()
      size = (size & 127) + 128 * details[run++]!
    }
    if (!size || size > count || (roster ? size > rows - row : size > symbols.length - symbol))
      throw invalid()
    if (roster) {
      roster.read(active.subarray(0, size))
    } else {
      for (let i = 0; i < size; i++) {
        let rank = symbols[symbol++]!
        if (rank >= singleByteRanks) {
          if (suffix >= details.length) throw invalid()
          rank = singleByteRanks + (rank - singleByteRanks) * 256 + details[suffix++]!
        }
        if (rank >= count) throw invalid()
        active[i] = dictionary[rank]!
      }
    }
    for (let i = 0; i < size; i++) {
      const first = bit
      while (bit < rows && !(details[stops + (bit >>> 3)]! & (1 << (bit & 7)))) bit++
      if (bit === rows) throw invalid()
      remaining[i] = ++bit - first
    }
    // Compact survivors in place. The total number of visits equals the output row count.
    while (size) {
      let next = 0
      for (let i = 0; i < size; i++) {
        const id = active[i]!
        result[row++] = id
        const left = remaining[i]! - 1
        if (left) {
          active[next] = id
          remaining[next++] = left
        }
      }
      size = next
    }
  }
  roster?.finish()
  if ((!roster && symbol !== symbols.length) || row !== rows || suffix !== details.length)
    throw invalid()
  return result
}
