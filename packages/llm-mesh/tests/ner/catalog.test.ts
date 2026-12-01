import { describe, expect, it } from 'vitest';
import { modelProfiles } from '../../src/catalog.js';
import { DEFAULT_TARGET_MAPPINGS } from '../../src/routing-targets.js';
import {
  isNerRef,
  listNerServiceRefs,
  resolveNerService,
} from '../../src/ner/service-inventory.js';
import { digestNerDescriptor } from '../../src/ner/descriptor-digest.js';

describe('NER service inventory + descriptor digest (S01a)', () => {
  it('lists a neutral local-only inventory with rights evidence', () => {
    const refs = listNerServiceRefs();
    expect(refs.length).toBeGreaterThan(0);
    for (const ref of refs) {
      expect(isNerRef(ref)).toBe(true);
      const descriptor = resolveNerService(ref);
      expect(descriptor?.rights.scope).toBe('local-only');
      expect(descriptor?.rights.evidence.trim().length).toBeGreaterThan(0);
    }
  });

  it('computes a stable sha256 descriptor digest', () => {
    const ref = listNerServiceRefs()[0];
    const descriptor = resolveNerService(ref);
    const first = digestNerDescriptor(descriptor);
    const second = digestNerDescriptor(resolveNerService(ref));
    expect(first).toMatch(/^[a-f0-9]{64}$/);
    expect(second).toBe(first);
  });

  it('a NER ref cannot resolve as a model or route', () => {
    for (const ref of listNerServiceRefs()) {
      expect(modelProfiles.some((model) => model.modelId === ref)).toBe(false);
      expect(Object.hasOwn(DEFAULT_TARGET_MAPPINGS, ref)).toBe(false);
    }
    expect(resolveNerService('gpt-6-sol')).toBeUndefined();
  });
});
