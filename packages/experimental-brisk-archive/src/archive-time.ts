// Each update carries three mandatory time fragments and up to three more. Short intervals
// are common when the same instrument appears again after only a few updates. Grouping by
// this distance is reversible using the instrument sequence and the original update shapes.
const timeLaneCount = 6
const bucketCount = 24
const issueLimit = 1 << 13

export function transformTimeColumns(
  shapes: Uint8Array,
  issues: Uint16Array,
  times: readonly Uint8Array[],
  restore: boolean,
): Uint8Array[] {
  if (times.length !== timeLaneCount || issues.length !== times[0]!.length) {
    throw new Error('invalid BRiSK archive time column count')
  }
  const buckets = new Uint8Array(issues.length)
  const previous = new Uint32Array(issueLimit)
  const counts = new Uint32Array(timeLaneCount * bucketCount)
  let row = 0
  for (const shape of shapes) {
    if (shape === 0) continue
    if (!(shape & 1) || shape >= 64) throw new Error('invalid BRiSK archive update shape')
    const issue = issues[row]
    if (issue === undefined || issue >= issueLimit)
      throw new Error('invalid BRiSK archive time issue')
    const last = previous[issue]!
    // Positions are stored one-based so unseen instruments share the last bucket.
    const bucket =
      last === 0 ? bucketCount - 1 : Math.min(bucketCount - 1, 31 - Math.clz32(row + 2 - last))
    previous[issue] = row + 1
    buckets[row++] = bucket
    const width = 3 + (shape >>> 4)
    for (let lane = 0; lane < width; lane++) {
      const index = lane * bucketCount + bucket
      counts[index] = counts[index]! + 1
    }
  }
  if (row !== issues.length) throw new Error('invalid BRiSK archive time issue count')

  // Prefix sums turn each count into the write (or read) cursor of that bucket in its lane.
  for (let lane = 0; lane < timeLaneCount; lane++) {
    let offset = 0
    for (let bucket = 0; bucket < bucketCount; bucket++) {
      const index = lane * bucketCount + bucket
      const count = counts[index]!
      counts[index] = offset
      offset += count
    }
    if (offset !== times[lane]!.length) throw new Error('invalid BRiSK archive time column length')
  }
  const output = times.map((lane) => new Uint8Array(lane.length))
  const positions = new Uint32Array(timeLaneCount)
  row = 0
  for (const shape of shapes) {
    if (shape === 0) continue
    const bucket = buckets[row++]!
    const width = 3 + (shape >>> 4)
    for (let lane = 0; lane < width; lane++) {
      const index = lane * bucketCount + bucket
      const grouped = counts[index]!
      const ordered = positions[lane]!
      counts[index] = grouped + 1
      positions[lane] = ordered + 1
      if (restore) output[lane]![ordered] = times[lane]![grouped]!
      else output[lane]![grouped] = times[lane]![ordered]!
    }
  }
  return output
}
