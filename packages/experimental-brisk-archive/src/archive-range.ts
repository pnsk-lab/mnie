// Binary range coding with 11-bit probabilities and a five-byte terminator.
const rangeFloor = 1 << 24
const wordBase = 2 ** 32

export class RangeEncoder {
  private range = 0xffffffff
  private low = 0
  private pending = 1
  private cache = 0
  private used = 0
  constructor(private readonly output: Uint8Array) {}

  private shift() {
    const low = this.low >>> 0
    const carry = Number(this.low >= wordBase)
    if (low < 0xff000000 || carry) {
      let head = this.cache
      do {
        this.output[this.used++] = head + carry
        head = 255
      } while (--this.pending)
      this.cache = low >>> 24
    }
    this.pending++
    this.low = (low & 0xffffff) * 256
  }

  bit(probabilityOfZero: number, bit: number) {
    const bound = (this.range >>> 11) * probabilityOfZero
    if (bit) {
      this.low += bound
      this.range -= bound
    } else {
      this.range = bound
    }
    if (this.range < rangeFloor) {
      do {
        this.range *= 256
        this.shift()
      } while (this.range < 2048)
    }
    return bit
  }

  finish() {
    for (let i = 0; i < 5; i++) this.shift()
    return this.used <= this.output.length ? this.output.subarray(0, this.used) : undefined
  }
}

export class RangeDecoder {
  private range = 0xffffffff
  private code = 0
  private consumed = 0

  constructor(private readonly input: Uint8Array) {
    if (this.take() !== 0) throw new Error('invalid BRiSK range prefix')
    for (let i = 0; i < 4; i++) this.code = this.code * 256 + this.take()
  }

  private take() {
    const next = this.input[this.consumed++]
    if (next === undefined) throw new Error('truncated BRiSK range stream')
    return next
  }

  bit(probabilityOfZero: number) {
    const bound = (this.range >>> 11) * probabilityOfZero
    const bit = Number(this.code >= bound)
    if (bit) {
      this.code -= bound
      this.range -= bound
    } else {
      this.range = bound
    }
    if (this.range < rangeFloor) {
      do {
        this.range *= 256
        this.code = this.code * 256 + this.take()
      } while (this.range < 2048)
    }
    return bit
  }

  finish() {
    if (this.consumed !== this.input.length || this.code !== 0)
      throw new Error('invalid BRiSK range terminator')
  }
}
