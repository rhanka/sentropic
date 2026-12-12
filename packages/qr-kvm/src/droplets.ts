import { QrKvmError } from './errors.js';
import { Xoshiro128, mixSeed } from './prng.js';
import { cumulativeWeights, robustSolitonDistribution, sampleDegree } from './soliton.js';

/**
 * Default recorded-file expansion: `2.25K` droplets leave `1.575K` frames after 30% loss, the
 * smallest ratio measured to recover every deterministic 30% drop of the decoder fixtures.
 */
export const DEFAULT_EXPANSION = 2.25;
/** Default repair seed (`QRK1`), overridable per export. */
export const DEFAULT_LT_SEED = 0x51524b31;

const DEGREE_DOMAIN = 0x44524752;
const INDEX_DOMAIN = 0x494e4458;

/** One droplet: the wire carries `frameSeq`, `ltSeed`, `ltDegree` and `block`; `indices` stays local. */
export interface Droplet {
  frameSeq: number;
  ltSeed: number;
  ltDegree: number;
  indices: number[];
  block: Uint8Array;
}

export interface BuildDropletsInput {
  data: Uint8Array;
  blockSize: number;
  expansion?: number;
  seed?: number;
}

export interface BuiltDroplets {
  blockSize: number;
  blockCount: number;
  droplets: Droplet[];
}

const cumulativeCache = new Map<number, number[]>();

function cumulativeFor(blockCount: number): number[] {
  const cached = cumulativeCache.get(blockCount);
  if (cached) return cached;
  const cumulative = cumulativeWeights(robustSolitonDistribution(blockCount));
  cumulativeCache.set(blockCount, cumulative);
  return cumulative;
}

/** Repair degree for one `ltSeed`, reproducible from the wire alone. */
export function dropletDegree(blockCount: number, ltSeed: number): number {
  return sampleDegree(cumulativeFor(blockCount), new Xoshiro128(mixSeed(ltSeed, DEGREE_DOMAIN)));
}

/** `degree` distinct source indices in ascending order, reproducible from `ltSeed` alone. */
export function dropletIndices(blockCount: number, degree: number, ltSeed: number): number[] {
  if (!Number.isInteger(degree) || degree < 1 || degree > blockCount) {
    throw new QrKvmError('bad-droplet', `a droplet degree must be an integer in 1..${blockCount}`);
  }
  const prng = new Xoshiro128(mixSeed(ltSeed, INDEX_DOMAIN));
  const pool = new Uint32Array(blockCount);
  for (let index = 0; index < blockCount; index++) pool[index] = index;
  const chosen: number[] = [];
  for (let slot = 0; slot < degree; slot++) {
    const pick = slot + prng.nextBelow(blockCount - slot);
    const value = pool[pick] as number;
    pool[pick] = pool[slot] as number;
    pool[slot] = value;
    chosen.push(value);
  }
  return chosen.sort((left, right) => left - right);
}

/** XOR `source` into `target` (fountain blocks share one length). */
export function xorInto(target: Uint8Array, source: Uint8Array): void {
  if (target.length !== source.length) {
    throw new QrKvmError('bad-droplet', 'xor operands must have the same length');
  }
  for (let index = 0; index < target.length; index++) {
    target[index] = (target[index] as number) ^ (source[index] as number);
  }
}

/**
 * Systematic LT encoding: `frameSeq 1..K` are the raw blocks (zero XOR), then the repair
 * pass samples a robust-soliton degree per `ltSeed` and XORs the derived neighbours.
 */
export function buildDroplets(input: BuildDropletsInput): BuiltDroplets {
  const { data, blockSize } = input;
  const expansion = input.expansion ?? DEFAULT_EXPANSION;
  const seed = (input.seed ?? DEFAULT_LT_SEED) >>> 0;
  if (!Number.isInteger(blockSize) || blockSize < 1) {
    throw new QrKvmError('bad-droplet', 'a block size must be a positive integer');
  }
  if (!Number.isFinite(expansion) || expansion < 1) {
    throw new QrKvmError('bad-droplet', 'an expansion factor must be at least 1');
  }
  if (data.length === 0 || data.length % blockSize !== 0) {
    throw new QrKvmError(
      'bad-droplet',
      `the input must be a whole number of blocks: ${data.length} bytes is not a multiple of ${blockSize}`,
    );
  }
  const blockCount = data.length / blockSize;
  const total = Math.max(blockCount, Math.ceil(blockCount * expansion));
  const droplets: Droplet[] = [];
  for (let index = 0; index < blockCount; index++) {
    const start = index * blockSize;
    droplets.push({
      frameSeq: index + 1,
      ltSeed: 0,
      ltDegree: 1,
      indices: [index],
      block: Uint8Array.from(data.subarray(start, start + blockSize)),
    });
  }
  for (let frameSeq = blockCount + 1; frameSeq <= total; frameSeq++) {
    const ltSeed = mixSeed(seed, frameSeq);
    const ltDegree = dropletDegree(blockCount, ltSeed);
    const indices = dropletIndices(blockCount, ltDegree, ltSeed);
    const block = new Uint8Array(blockSize);
    for (const index of indices) {
      const start = index * blockSize;
      xorInto(block, data.subarray(start, start + blockSize));
    }
    droplets.push({ frameSeq, ltSeed, ltDegree, indices, block });
  }
  return { blockSize, blockCount, droplets };
}
