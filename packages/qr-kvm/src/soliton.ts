import { QrKvmError } from './errors.js';
import type { Xoshiro128 } from './prng.js';

/** Robust soliton tuning from the design: `c = 0.1`, `delta = 0.05`. */
export const SOLITON_C = 0.1;
export const SOLITON_DELTA = 0.05;

/**
 * Robust soliton probabilities for degrees `1..blockCount` (index 0 is degree 1).
 * `rho` is the ideal soliton, `tau` the spike that gives short-degree droplets.
 */
export function robustSolitonDistribution(
  blockCount: number,
  c: number = SOLITON_C,
  delta: number = SOLITON_DELTA,
): number[] {
  if (!Number.isInteger(blockCount) || blockCount < 1) {
    throw new QrKvmError('bad-droplet', 'a block count must be a positive integer');
  }
  const rho = new Array<number>(blockCount + 1).fill(0);
  rho[1] = 1 / blockCount;
  for (let degree = 2; degree <= blockCount; degree++) {
    rho[degree] = 1 / (degree * (degree - 1));
  }
  const tau = new Array<number>(blockCount + 1).fill(0);
  const spikePosition = c * Math.log(blockCount / delta) * Math.sqrt(blockCount);
  const spike = Math.floor(blockCount / spikePosition);
  for (let degree = 1; degree < spike && degree <= blockCount; degree++) {
    tau[degree] = spikePosition / (degree * blockCount);
  }
  if (spike >= 1 && spike <= blockCount) {
    tau[spike] += (spikePosition * Math.log(spikePosition / delta)) / blockCount;
  }
  let beta = 0;
  for (let degree = 1; degree <= blockCount; degree++) {
    beta += (rho[degree] as number) + (tau[degree] as number);
  }
  const probabilities: number[] = [];
  for (let degree = 1; degree <= blockCount; degree++) {
    probabilities.push(((rho[degree] as number) + (tau[degree] as number)) / beta);
  }
  return probabilities;
}

/** Cumulative weights for inverse-CDF sampling; the last entry is exactly 1. */
export function cumulativeWeights(probabilities: number[]): number[] {
  const cumulative: number[] = [];
  let total = 0;
  for (const probability of probabilities) {
    total += probability;
    cumulative.push(total);
  }
  if (cumulative.length > 0) cumulative[cumulative.length - 1] = 1;
  return cumulative;
}

/** Inverse-CDF sample of a degree in `1..cumulative.length`, driven by the droplet stream. */
export function sampleDegree(cumulative: number[], prng: Xoshiro128): number {
  const target = prng.nextFloat();
  let low = 0;
  let high = cumulative.length - 1;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if ((cumulative[middle] as number) >= target) high = middle;
    else low = middle + 1;
  }
  return low + 1;
}
