import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { generationDescriptorDigest } from '../src/storage/descriptor.js';
import {
  LIVE_GENERATION_DESCRIPTOR,
  LIVE_GENERATION_DESCRIPTOR_DIGEST,
  type LiveSlocStorePort,
} from '../src/live/index.js';

describe('SLOC-3a LiveSlocStorePort contract', () => {
  it('sloc_port_contract_preserves_live_generation_descriptor_digest', () => {
    const recomputed = generationDescriptorDigest(LIVE_GENERATION_DESCRIPTOR);
    assert.equal(LIVE_GENERATION_DESCRIPTOR_DIGEST, recomputed);
    const hasSlocPrefix = LIVE_GENERATION_DESCRIPTOR.projectionRules.some(
      (entry) => entry.prefix.startsWith('p:sloc:'),
    );
    assert.equal(hasSlocPrefix, false);
    const portMethodNames: readonly (keyof LiveSlocStorePort)[] = [
      'writeGenerationSloc',
      'readWatermark',
      'readSummary',
      'readSeries',
      'readPrs',
      'readPrDetail',
    ];
    assert.equal(portMethodNames.length, 6);
  });
});
