type PriceBand = readonly [ceiling10: number, step10: number]

const standard: readonly PriceBand[] = [
  [30_000, 10],
  [50_000, 50],
  [300_000, 100],
  [500_000, 500],
  [3_000_000, 1000],
  [5_000_000, 5000],
  [30_000_000, 10_000],
  [50_000_000, 50_000],
  [300_000_000, 100_000],
  [500_000_000, 500_000],
  [0xffffffff, 1_000_000],
]

const bands = new Map<number, readonly PriceBand[]>([
  [
    0,
    [
      [100_000, 10],
      [300_000, 50],
      [1_000_000, 100],
      [3_000_000, 500],
      [10_000_000, 1000],
      [30_000_000, 5000],
      [100_000_000, 10_000],
      [300_000_000, 50_000],
      [0xffffffff, 100_000],
    ],
  ],
  [1, standard],
  [
    3,
    [
      [10_000, 1],
      [30_000, 5],
      [100_000, 10],
      [300_000, 50],
      [1_000_000, 100],
      [3_000_000, 500],
      [10_000_000, 1000],
      [30_000_000, 5000],
      [100_000_000, 10_000],
      [300_000_000, 50_000],
      [0xffffffff, 100_000],
    ],
  ],
])

export function price10ToTick(tickType: number, price10: number) {
  const table = bands.get(tickType)
  if (!table) throw new Error(`unsupported BRiSK tick type ${tickType}`)
  let floor = 0
  let firstTick = 0
  for (const [ceiling, step] of table) {
    if (price10 <= ceiling) return firstTick + Math.floor((price10 - floor) / step)
    firstTick += (ceiling - floor) / step
    floor = ceiling
  }
  throw new Error(`invalid BRiSK price ${price10}`)
}

export function snapshotPrices10(
  tickType: number,
  basePrice10: number,
  priceTicks: readonly number[],
) {
  const table = bands.get(tickType)
  if (!table) throw new Error(`unsupported BRiSK tick type ${tickType}`)
  const baseTick = price10ToTick(tickType, basePrice10)
  return priceTicks.map((delta) => {
    const tick = baseTick + delta
    let floor = 0
    let firstTick = 0
    for (const [ceiling, step] of table) {
      const nextTick = firstTick + (ceiling - floor) / step
      if (tick <= nextTick) return floor + (tick - firstTick) * step
      floor = ceiling
      firstTick = nextTick
    }
    throw new Error(`invalid BRiSK tick index ${tick}`)
  })
}

export function roundPrice10(tickType: number, price10: number) {
  const tick = price10ToTick(tickType, price10)
  const [lower] = snapshotPrices10(tickType, 0, [tick])
  if (lower === price10) return lower
  const [upper] = snapshotPrices10(tickType, 0, [tick + 1])
  if (lower === undefined || upper === undefined) throw new Error('missing BRiSK tick price')
  return upper - price10 < price10 - lower ? upper : lower
}

export function roundUpPrice10(tickType: number, price10: number) {
  const tick = price10ToTick(tickType, price10)
  const [floor] = snapshotPrices10(tickType, 0, [tick])
  if (floor === price10) return floor
  const [ceiling] = snapshotPrices10(tickType, 0, [tick + 1])
  if (ceiling === undefined) throw new Error('missing BRiSK renewal price')
  return ceiling
}
