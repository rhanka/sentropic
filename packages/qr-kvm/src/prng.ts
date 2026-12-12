import { QrKvmError } from './errors.js';

/** 32-bit rotate left (xoshiro works on unsigned 32-bit words). */
function rotateLeft(value: number, count: number): number {
  return ((value << count) | (value >>> (32 - count))) >>> 0;
}

/** One SplitMix32 step: expands a 32-bit seed into the next well-mixed word. */
function splitmixWord(state: number): number {
  let word = (state + 0x9e3779b9) >>> 0;
  word = Math.imul(word ^ (word >>> 16), 0x21f0aaad) >>> 0;
  word = Math.imul(word ^ (word >>> 15), 0x735a2d97) >>> 0;
  return (word ^ (word >>> 15)) >>> 0;
}

/** Domain-separated 32-bit seed: the same `ltSeed` never drives two different streams. */
export function mixSeed(seed: number, domain: number): number {
  return splitmixWord((seed ^ Math.imul(domain >>> 0, 0x9e3779b1)) >>> 0);
}

/**
 * `xoshiro128**`: the deterministic, dependency-free PRNG behind the fountain code.
 * Not cryptographic and never used for key material - only to sample degrees and neighbours.
 */
export class Xoshiro128 {
  private s0 = 0;
  private s1 = 0;
  private s2 = 0;
  private s3 = 0;

  constructor(seed: number) {
    let state = seed >>> 0;
    const next = (): number => {
      state = (state + 0x9e3779b9) >>> 0;
      let word = state;
      word = Math.imul(word ^ (word >>> 16), 0x21f0aaad) >>> 0;
      word = Math.imul(word ^ (word >>> 15), 0x735a2d97) >>> 0;
      return (word ^ (word >>> 15)) >>> 0;
    };
    this.s0 = next();
    this.s1 = next();
    this.s2 = next();
    this.s3 = next();
    if ((this.s0 | this.s1 | this.s2 | this.s3) === 0) this.s0 = 1;
  }

  nextUint32(): number {
    const result = Math.imul(rotateLeft(Math.imul(this.s1, 5) >>> 0, 7), 9) >>> 0;
    const shifted = (this.s1 << 9) >>> 0;
    this.s2 = (this.s2 ^ this.s0) >>> 0;
    this.s3 = (this.s3 ^ this.s1) >>> 0;
    this.s1 = (this.s1 ^ this.s2) >>> 0;
    this.s0 = (this.s0 ^ this.s3) >>> 0;
    this.s2 = (this.s2 ^ shifted) >>> 0;
    this.s3 = rotateLeft(this.s3, 11);
    return result;
  }

  nextFloat(): number {
    return this.nextUint32() / 0x100000000;
  }

  /** Uniform integer in `[0, bound)`. */
  nextBelow(bound: number): number {
    if (!Number.isInteger(bound) || bound < 1) {
      throw new QrKvmError('bad-droplet', 'a sampling bound must be a positive integer');
    }
    return Math.floor(this.nextFloat() * bound);
  }
}
