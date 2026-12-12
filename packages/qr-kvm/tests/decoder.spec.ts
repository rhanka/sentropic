import { describe, expect, it } from 'vitest';
import { DEFAULT_EXPANSION, buildDroplets, dropletIndices, type Droplet } from '../src/droplets.js';
import { Xoshiro128 } from '../src/prng.js';
import { LtDecoder, type LtDroplet } from '../src/decoder.js';
import { padToBlocks, paddedLength, sha256, stripPadding, verifySha256 } from '../src/padding.js';
import * as paddingModule from '../src/padding.js';

const BLOCK_SIZE = 512;
const SOURCE_BYTES = 256 * 1024;

/** Deterministic binary fixture: fixed seed, no randomness, no secret. */
function bufferOf(length: number, seed: number): Uint8Array {
  const out = new Uint8Array(length);
  let state = seed >>> 0;
  for (let index = 0; index < length; index++) {
    state = (state * 1103515245 + 12345) >>> 0;
    out[index] = state >>> 24;
  }
  return out;
}

const hexOf = (bytes: Uint8Array): string => Buffer.from(bytes).toString('hex');

describe('plaintext padding', () => {
  const BLOCK = 4096;

  it('pads the final block only', () => {
    expect(paddedLength(0, BLOCK)).toBe(BLOCK);
    expect(paddedLength(1, BLOCK)).toBe(BLOCK);
    expect(paddedLength(BLOCK - 1, BLOCK)).toBe(BLOCK);
    expect(paddedLength(BLOCK, BLOCK)).toBe(BLOCK);
    expect(paddedLength(BLOCK + 1, BLOCK)).toBe(2 * BLOCK);
  });

  it('round-trips a short plaintext through pad and strip', () => {
    const data = bufferOf(1000, 5);
    const padded = padToBlocks(data, BLOCK);
    expect(padded).toHaveLength(BLOCK);
    expect(padded.subarray(0, data.length)).toEqual(data);
    expect(stripPadding(padded, data.length, BLOCK)).toEqual(data);
  });

  it('rejects impossible strip requests', () => {
    expect(() => stripPadding(new Uint8Array(100), 10, BLOCK)).toThrowError(/whole number/);
    expect(() => stripPadding(new Uint8Array(BLOCK), BLOCK + 1, BLOCK)).toThrowError(
      /plaintext size/,
    );
  });

  it('aligns to the fountain block size, never to a 64 KiB bucket', () => {
    expect(() => (paddedLength as (size: number) => number)(1000)).toThrowError(/block size/);
    expect(Object.hasOwn(paddingModule, 'PAD_BUCKET_BYTES')).toBe(false);
  });

  it('computes the published SHA-256 vector and verifies digests', () => {
    expect(hexOf(sha256(new TextEncoder().encode('abc')))).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
    const digest = sha256(bufferOf(64, 2));
    expect(() => verifySha256(bufferOf(64, 2), digest)).not.toThrow();
    expect(() => verifySha256(bufferOf(64, 3), digest)).toThrowError(/SHA-256/);
  });
});

describe('LT decoder', () => {
  const original = bufferOf(SOURCE_BYTES, 17);
  /** No `expansion` override: the fixture recovers at the shipped default. */
  const { droplets, blockCount, blockSize } = buildDroplets({
    data: original,
    blockSize: BLOCK_SIZE,
    seed: 0x7a1,
  });

  interface SurvivorStream {
    stream: Droplet[];
    dropped: number;
    total: number;
  }

  function survivorStream(): SurvivorStream {
    const prng = new Xoshiro128(0xbeef);
    const survivors = droplets.filter(() => prng.nextFloat() >= 0.3);
    for (let index = survivors.length - 1; index > 0; index--) {
      const swapWith = prng.nextBelow(index + 1);
      const held = survivors[index] as Droplet;
      survivors[index] = survivors[swapWith] as Droplet;
      survivors[swapWith] = held;
    }
    const interleaved = [...survivors];
    for (let count = 0; count < Math.floor(survivors.length / 10); count++) {
      const copy = interleaved[prng.nextBelow(interleaved.length)] as Droplet;
      interleaved.splice(prng.nextBelow(interleaved.length), 0, copy);
    }
    return {
      stream: interleaved,
      dropped: droplets.length - survivors.length,
      total: droplets.length,
    };
  }

  it('recovers a 256 KB buffer after dropping 30%, shuffling and duplicating frames', () => {
    const { stream, dropped, total } = survivorStream();
    expect(dropped / total).toBeGreaterThan(0.28);
    expect(dropped / total).toBeLessThan(0.32);
    expect(stream.length).toBeGreaterThan(blockCount);
    const decoder = new LtDecoder({ blockCount, blockSize });
    const seen = new Set<number>();
    let duplicates = 0;
    let solvedAt = -1;
    for (const [position, droplet] of stream.entries()) {
      if (seen.has(droplet.frameSeq)) duplicates += 1;
      else seen.add(droplet.frameSeq);
      if (decoder.addDroplet(droplet)) {
        solvedAt = position + 1;
        break;
      }
    }
    expect(solvedAt).toBeGreaterThan(0);
    expect(duplicates).toBeGreaterThan(0);
    const recovered = decoder.solve();
    expect(recovered).toHaveLength(SOURCE_BYTES);
    expect(recovered).toEqual(original);
    expect(hexOf(sha256(recovered))).toBe(hexOf(sha256(original)));
    expect(() => verifySha256(recovered, sha256(original))).not.toThrow();
    expect(decoder.consumedFrames).toBeLessThanOrEqual(Math.ceil(blockCount * 1.25));
  });

  it('recovers from a 30% drop on the default expansion alone', () => {
    const {
      droplets: defaultDroplets,
      blockCount: count,
      blockSize: size,
    } = buildDroplets({ data: original, blockSize: BLOCK_SIZE, seed: 0x7a1 });
    const prng = new Xoshiro128(0x5eed);
    const survivors = defaultDroplets.filter(() => prng.nextFloat() >= 0.3);
    expect(defaultDroplets).toHaveLength(Math.ceil(count * DEFAULT_EXPANSION));
    expect(survivors.length).toBeGreaterThan(count);
    const decoder = new LtDecoder({ blockCount: count, blockSize: size });
    let solvedAt = -1;
    for (const [position, droplet] of survivors.entries()) {
      if (decoder.addDroplet(droplet)) {
        solvedAt = position + 1;
        break;
      }
    }
    expect(solvedAt).toBeGreaterThan(0);
    expect(decoder.solve()).toEqual(original);
    // The unshuffled wire order is the worst measured: 683 frames, i.e. 1.34K, while the
    // shuffled fixture above stays under 1.25K.
    expect(decoder.consumedFrames).toBeLessThanOrEqual(Math.ceil(count * 1.4));
  });

  it('fails closed when the droplet stream cannot determine every block', () => {
    const decoder = new LtDecoder({ blockCount, blockSize });
    droplets.slice(0, blockCount).forEach((droplet, index) => {
      if (index % 5 !== 0) decoder.addDroplet(droplet);
    });
    expect(() => decoder.solve()).toThrowError(/unsolved/);
  });

  it('ignores duplicate frame sequences', () => {
    const decoder = new LtDecoder({ blockCount, blockSize });
    const first = droplets[0] as Droplet;
    expect(decoder.addDroplet(first)).toBe(false);
    expect(decoder.addDroplet(first)).toBe(false);
    expect(decoder.consumedFrames).toBe(1);
  });

  it('rejects a systematic frame that is not degree 1 and a wrong block length', () => {
    const decoder = new LtDecoder({ blockCount, blockSize });
    const first = droplets[0] as Droplet;
    expect(() => decoder.addDroplet({ ...first, ltDegree: 2 })).toThrowError(/degree 1/);
    expect(() => decoder.addDroplet({ ...first, block: new Uint8Array(16) })).toThrowError(/block/);
  });

  it('makes a corrupted droplet visible through the SHA-256 check', () => {
    const { stream } = survivorStream();
    const target = stream.findIndex((droplet) => droplet.frameSeq <= blockCount);
    expect(target).toBeGreaterThanOrEqual(0);
    const corrupted = stream[target] as Droplet;
    const block = Uint8Array.from(corrupted.block);
    block[0] = (block[0] as number) ^ 0xff;
    stream[target] = { ...corrupted, block };
    const decoder = new LtDecoder({ blockCount, blockSize });
    let recovered: Uint8Array | null = null;
    for (const droplet of stream) {
      if (decoder.addDroplet(droplet)) {
        recovered = decoder.solve();
        break;
      }
    }
    expect(recovered).not.toBeNull();
    expect(() => verifySha256(recovered as Uint8Array, sha256(original))).toThrowError(/SHA-256/);
  });
});

describe('30% loss at the default expansion', () => {
  const original = bufferOf(64 * 1024, 17);
  const { droplets, blockCount, blockSize } = buildDroplets({
    data: original,
    blockSize: BLOCK_SIZE,
    seed: 0x7a1,
  });

  it.each(Array.from({ length: 16 }, (_, index) => index + 1))(
    'recovers a deterministic 30% drop (seed %i)',
    (seed) => {
      const prng = new Xoshiro128(seed * 0x9e37 + 7);
      const survivors = droplets.filter(() => prng.nextFloat() >= 0.3);
      expect(survivors.length).toBeGreaterThan(blockCount);
      const decoder = new LtDecoder({ blockCount, blockSize });
      for (const droplet of survivors) if (decoder.addDroplet(droplet)) break;
      expect(decoder.solve()).toEqual(original);
    },
  );
});

describe('LT decoder finalization', () => {
  const BLOCKS = 16;
  const SIZE = 4;
  const FIRST_REPAIR_SEQ = BLOCKS + 1;

  /** A repair droplet whose derived neighbours are exactly `target`, found by seeded search. */
  function repairDroplet(target: number[], frameSeq: number): LtDroplet {
    for (let ltSeed = 1; ltSeed < 1_000_000; ltSeed++) {
      const indices = dropletIndices(BLOCKS, target.length, ltSeed);
      if (indices.every((value, slot) => value === target[slot])) {
        const block = new Uint8Array(SIZE).fill(frameSeq & 0xff);
        return { frameSeq, ltSeed, ltDegree: target.length, block };
      }
    }
    throw new Error(`no repair seed reproduces the neighbours ${target.join(',')}`);
  }

  /**
   * Stall the peeling on the even-parity hyperplane: 15 independent rows plus one dependent
   * copy, so the elimination pass proves rank 15 of 16 and publishes nothing.
   */
  function seedRankDeficientStall(decoder: LtDecoder): void {
    let frameSeq = FIRST_REPAIR_SEQ;
    for (let neighbour = 1; neighbour < BLOCKS; neighbour++) {
      decoder.addDroplet(repairDroplet([0, neighbour], frameSeq++));
    }
    decoder.addDroplet(repairDroplet([1, 2], frameSeq++));
  }

  it('finalizes a full-rank residual system the elimination throttle deferred', () => {
    const decoder = new LtDecoder({ blockCount: BLOCKS, blockSize: SIZE });
    seedRankDeficientStall(decoder);
    decoder.addDroplet(repairDroplet([0, 1, 2], FIRST_REPAIR_SEQ + BLOCKS));
    expect(decoder.isSolved).toBe(false);
    expect(decoder.solvedCount).toBeLessThan(BLOCKS);
    expect(decoder.solve()).toHaveLength(BLOCKS * SIZE);
  });

  it('still fails closed when the residual system stays rank-deficient', () => {
    const decoder = new LtDecoder({ blockCount: BLOCKS, blockSize: SIZE });
    seedRankDeficientStall(decoder);
    expect(decoder.isSolved).toBe(false);
    expect(() => decoder.solve()).toThrowError(/unsolved/);
  });
});
