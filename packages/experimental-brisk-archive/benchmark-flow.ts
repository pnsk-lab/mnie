import { BriskNativeDecoder } from '@mnie/provider-sbi-sec/brisk'
import { readBriskArchive } from './src/archive'

// Fit both models on the morning session. Compare log loss on the afternoon
// using frozen probabilities and identical histories for the two models.
class TransitionCounts {
  private readonly counts: Uint32Array

  constructor(
    private readonly states: number,
    instruments: number,
  ) {
    this.counts = new Uint32Array(states * states * instruments)
  }

  private index(issue: number, previous: number, current: number) {
    return (issue * this.states + previous) * this.states + current
  }

  add(issue: number, previous: number, current: number) {
    this.counts[this.index(issue, previous, current)]!++
  }

  score(training: TransitionCounts) {
    const k = this.states
    const trainingSamples = training.counts.reduce((sum, n) => sum + n, 0)
    if (!trainingSamples) throw new Error('No eligible morning training transitions')
    let samples = 0,
      repeats = 0,
      marginalBits = 0,
      conditionalBits = 0
    for (let start = 0; start < this.counts.length; start += k * k) {
      const marginal = new Float64Array(k).fill(0.5)
      for (let j = 0; j < k * k; j++) marginal[j % k]! += training.counts[start + j]!
      const total = marginal.reduce((sum, n) => sum + n, 0)
      for (let prior = 0; prior < k; prior++) {
        const index = start + prior * k
        let subtotal = 0
        for (let j = 0; j < k; j++) subtotal += training.counts[index + j]! + 0.5
        for (let j = 0; j < k; j++) {
          const n = this.counts[index + j]!
          samples += n
          if (prior === j) repeats += n
          marginalBits -= n * Math.log2(marginal[j]! / total)
          conditionalBits -= n * Math.log2((training.counts[index + j]! + 0.5) / subtotal)
        }
      }
    }
    if (!samples) throw new Error('No eligible afternoon transitions')
    return {
      trainingSamples,
      samples,
      repeats,
      marginalBitsPerEvent: marginalBits / samples,
      conditionalBitsPerEvent: conditionalBits / samples,
    }
  }
}

const path = process.argv[2]
if (!path) throw new Error('Usage: bun benchmark-flow.ts <archive-with-afternoon-trade-history>')
for await (const entry of readBriskArchive(path)) {
  if (entry.kind !== 'bootstrap') throw new Error('Missing archive bootstrap')
  const { master, snapshot, metadata } = entry
  const schedule = metadata.schedule_info
  const decoder = new BriskNativeDecoder(
    master,
    snapshot,
    metadata.flex_version,
    schedule,
    metadata,
    {},
  )
  const signs = [
    new TransitionCounts(2, decoder.master.length),
    new TransitionCounts(2, decoder.master.length),
  ] as const
  const sides = [
    new TransitionCounts(4, decoder.master.length),
    new TransitionCounts(4, decoder.master.length),
  ] as const
  let issue = -1,
    session = -1,
    lastPrice = 0,
    lastSide = -1,
    lastMove = -1
  for (const trade of decoder.history()) {
    const period = trade.timeUs >= schedule.afternoon_session_open_time ? 1 : 0
    if (
      trade.quantity <= 0 ||
      trade.price10 <= 0 ||
      trade.timeUs < schedule.morning_session_open_time ||
      (period === 0 && trade.timeUs > schedule.morning_session_close_time) ||
      trade.timeUs > schedule.afternoon_session_close_time
    )
      continue
    if (issue !== trade.issueId || session !== period) {
      issue = trade.issueId
      session = period
      lastPrice = 0
      lastSide = -1
      lastMove = -1
    }
    if (trade.side < 4 && lastSide >= 0) sides[period].add(issue, lastSide, trade.side)
    lastSide = trade.side < 4 ? trade.side : -1
    if (lastPrice && trade.price10 !== lastPrice) {
      const move = Number(trade.price10 > lastPrice)
      if (lastMove >= 0) signs[period].add(issue, lastMove, move)
      lastMove = move
    }
    lastPrice = trade.price10
  }
  console.log(
    JSON.stringify({
      date: metadata.date,
      side: sides[1].score(sides[0]),
      nonzeroPriceMove: signs[1].score(signs[0]),
    }),
  )
  break
}
