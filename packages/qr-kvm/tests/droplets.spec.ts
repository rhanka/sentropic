import { describe, expect, it } from 'vitest';
import { Xoshiro128 } from '../src/prng.js';
import { cumulativeWeights, robustSolitonDistribution, sampleDegree } from '../src/soliton.js';
import {
  DEFAULT_EXPANSION,
  buildDroplets,
  dropletDegree,
  dropletIndices,
} from '../src/droplets.js';

const BLOCK_SIZE = 512;
const SOURCE_BYTES = 50 * 1024;

/** Deterministic binary fixture: fixed seed, no randomness, no secret. */
function bufferOf(length: number, seed = 3): Uint8Array {
  const out = new Uint8Array(length);
  let state = seed >>> 0;
  for (let index = 0; index < length; index++) {
    state = (state * 1103515245 + 12345) >>> 0;
    out[index] = state >>> 24;
  }
  return out;
}

/** Independent robust soliton definition (Luby), written from the recurrence, not the module. */
function referenceSoliton(blockCount: number, c = 0.1, delta = 0.05): number[] {
  const k = blockCount;
  const rho = new Array<number>(k + 1).fill(0);
  rho[1] = 1 / k;
  for (let degree = 2; degree <= k; degree++) rho[degree] = 1 / (degree * (degree - 1));
  const tau = new Array<number>(k + 1).fill(0);
  const r = c * Math.log(k / delta) * Math.sqrt(k);
  const spike = Math.floor(k / r);
  for (let degree = 1; degree < spike && degree <= k; degree++) tau[degree] = r / (degree * k);
  if (spike >= 1 && spike <= k) tau[spike] += (r * Math.log(r / delta)) / k;
  let beta = 0;
  for (let degree = 1; degree <= k; degree++) beta += rho[degree] + tau[degree];
  const probabilities: number[] = [];
  for (let degree = 1; degree <= k; degree++) probabilities.push((rho[degree] + tau[degree]) / beta);
  return probabilities;
}

describe('xoshiro128** PRNG', () => {
  it('is deterministic for a seed and diverges for another', () => {
    const first = new Xoshiro128(42);
    const again = new Xoshiro128(42);
    const other = new Xoshiro128(43);
    const firstRun = Array.from({ length: 16 }, () => first.nextUint32());
    const againRun = Array.from({ length: 16 }, () => again.nextUint32());
    const otherRun = Array.from({ length: 16 }, () => other.nextUint32());
    expect(againRun).toEqual(firstRun);
    expect(otherRun).not.toEqual(firstRun);
  });

  it('produces uint32 words and floats in [0, 1)', () => {
    const prng = new Xoshiro128(7);
    for (let index = 0; index < 1000; index++) {
      const word = prng.nextUint32();
      expect(Number.isInteger(word)).toBe(true);
      expect(word).toBeGreaterThanOrEqual(0);
      expect(word).toBeLessThan(2 ** 32);
      const value = prng.nextFloat();
      expect(value).toBeGreaterThanOrEqual(0);
      expect(value).toBeLessThan(1);
    }
  });

  it('is uniform enough for fountain sampling', () => {
    const prng = new Xoshiro128(2024);
    let sum = 0;
    const samples = 20_000;
    for (let index = 0; index < samples; index++) sum += prng.nextFloat();
    expect(sum / samples).toBeGreaterThan(0.49);
    expect(sum / samples).toBeLessThan(0.51);
  });

  it('keeps nextBelow inside the bound', () => {
    const prng = new Xoshiro128(11);
    for (const bound of [1, 2, 45, 512, 100_000]) {
      for (let index = 0; index < 200; index++) {
        const value = prng.nextBelow(bound);
        expect(value).toBeGreaterThanOrEqual(0);
        expect(value).toBeLessThan(bound);
      }
    }
  });
});

describe('robust soliton distribution', () => {
  it('matches the independent Luby definition for K = 1000', () => {
    const actual = robustSolitonDistribution(1000);
    const reference = referenceSoliton(1000);
    expect(actual).toHaveLength(reference.length);
    for (let index = 0; index < reference.length; index++) {
      expect(actual[index]).toBeCloseTo(reference[index] as number, 12);
    }
  });

  it('is a probability distribution', () => {
    const probabilities = robustSolitonDistribution(256);
    const total = probabilities.reduce((sum, value) => sum + value, 0);
    expect(total).toBeCloseTo(1, 12);
    for (const probability of probabilities) expect(probability).toBeGreaterThan(0);
  });

  it('samples the declared distribution within 5% total variation', () => {
    const probabilities = robustSolitonDistribution(512);
    const cumulative = cumulativeWeights(probabilities);
    expect(cumulative[cumulative.length - 1]).toBeCloseTo(1, 12);
    const prng = new Xoshiro128(99);
    const samples = 20_000;
    const counts = new Array<number>(probabilities.length).fill(0);
    for (let index = 0; index < samples; index++) {
      const degree = sampleDegree(cumulative, prng);
      expect(degree).toBeGreaterThanOrEqual(1);
      expect(degree).toBeLessThanOrEqual(probabilities.length);
      counts[degree - 1] = (counts[degree - 1] as number) + 1;
    }
    let distance = 0;
    for (let index = 0; index < probabilities.length; index++) {
      distance += Math.abs((counts[index] as number) / samples - (probabilities[index] as number));
    }
    expect(distance).toBeLessThan(0.05);
  });
});

describe('systematic LT droplet generator', () => {
  const blockCount = SOURCE_BYTES / BLOCK_SIZE;

  it('emits the systematic 1..K prefix in block order', () => {
    const data = bufferOf(SOURCE_BYTES);
    const { droplets } = buildDroplets({ data, blockSize: BLOCK_SIZE });
    expect(droplets).toHaveLength(Math.ceil(blockCount * DEFAULT_EXPANSION));
    const prefix = droplets.slice(0, blockCount);
    expect(prefix.map((droplet) => droplet.frameSeq)).toEqual(
      Array.from({ length: blockCount }, (_, index) => index + 1),
    );
    for (const droplet of prefix) expect(droplet.ltDegree).toBe(1);
    const rebuilt = new Uint8Array(SOURCE_BYTES);
    prefix.forEach((droplet, index) => rebuilt.set(droplet.block, index * BLOCK_SIZE));
    expect(rebuilt).toEqual(data);
    expect(prefix[0]?.indices).toEqual([0]);
  });

  it('is byte-identical across two builds with the same seed', () => {
    const data = bufferOf(SOURCE_BYTES / 2);
    const first = buildDroplets({ data, blockSize: BLOCK_SIZE, seed: 0x1234 });
    const again = buildDroplets({ data, blockSize: BLOCK_SIZE, seed: 0x1234 });
    expect(again.blockCount).toBe(first.blockCount);
    expect(again.droplets).toHaveLength(first.droplets.length);
    first.droplets.forEach((droplet, index) => {
      expect(again.droplets[index]).toEqual(droplet);
    });
  });

  it('derives the repair neighbor lists from ltSeed without sending them', () => {
    const data = bufferOf(SOURCE_BYTES);
    const { droplets } = buildDroplets({ data, blockSize: BLOCK_SIZE, seed: 0x99 });
    const repair = droplets.slice(blockCount);
    expect(repair.length).toBeGreaterThan(0);
    for (const droplet of repair) {
      expect(droplet.frameSeq).toBeGreaterThan(blockCount);
      expect(droplet.ltDegree).toBe(dropletDegree(blockCount, droplet.ltSeed));
      expect(droplet.indices).toEqual(dropletIndices(blockCount, droplet.ltDegree, droplet.ltSeed));
      expect(new Set(droplet.indices).size).toBe(droplet.ltDegree);
      expect([...droplet.indices].sort((a, b) => a - b)).toEqual(droplet.indices);
      const expected = new Uint8Array(BLOCK_SIZE);
      for (const index of droplet.indices) {
        for (let offset = 0; offset < BLOCK_SIZE; offset++) {
          expected[offset] = (expected[offset] as number) ^ (data[index * BLOCK_SIZE + offset] as number);
        }
      }
      expect(droplet.block).toEqual(expected);
    }
  });

  it('ignores nothing about the expansion factor', () => {
    const data = bufferOf(SOURCE_BYTES);
    const { droplets } = buildDroplets({ data, blockSize: BLOCK_SIZE, expansion: 2 });
    expect(droplets).toHaveLength(blockCount * 2);
  });

  it('ships a default expansion that survives 30% frame loss', () => {
    // 30% loss leaves `0.7 x DEFAULT_EXPANSION x K` frames for a decoder ceiling of 1.25K.
    expect(DEFAULT_EXPANSION * 0.7).toBeGreaterThanOrEqual(1.25);
  });

  it('rejects a buffer that is not a whole number of blocks', () => {
    const data = bufferOf(SOURCE_BYTES + 1);
    expect(() => buildDroplets({ data, blockSize: BLOCK_SIZE })).toThrowError(/whole number of blocks/);
  });

  it('rejects an impossible degree request', () => {
    expect(() => dropletIndices(10, 11, 1)).toThrowError(/degree/);
    expect(() => dropletIndices(10, 0, 1)).toThrowError(/degree/);
  });
});
