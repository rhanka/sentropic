import { describe, expect, it } from 'vitest';
import { contractViolations, fingerprint } from './trunk-owner-contract.js';

describe('RM-C §8 handout checker', () => {
  it('reports a cycle at its own path and permits repeated references in acyclic data', () => {
    const cyclic: { next?: unknown } = {};
    const frozen = Object.freeze([cyclic]);
    cyclic.next = frozen;
    Object.freeze(cyclic);
    expect(contractViolations(frozen)).toEqual(['result.0.next: a cycle']);
    const shared = Object.freeze({ sid: 'sess-1' });
    expect(contractViolations(Object.freeze([shared, shared]))).toEqual([]);
  });

  it('fingerprints non-index array properties including hidden and symbol keys', () => {
    const symbol = Symbol('metadata');
    const rows = ['sess-1'];
    for (const key of ['metadata', symbol]) {
      const before = fingerprint(rows);
      Object.defineProperty(rows, key, { value: 'draft', configurable: true });
      expect(fingerprint(rows)).not.toBe(before);
      const draft = fingerprint(rows);
      Object.defineProperty(rows, key, { value: 'committed' });
      expect(fingerprint(rows)).not.toBe(draft);
    }
  });

  it('fingerprints the same function consistently and distinguishes a replacement', () => {
    const read = () => 'sess-1';
    const before = fingerprint({ read });
    expect(fingerprint({ other: () => 'sess-2', read })).not.toBe(before);
    expect(fingerprint({ read })).toBe(before);
    expect(fingerprint({ read: () => 'sess-1' })).not.toBe(before);
  });
});
