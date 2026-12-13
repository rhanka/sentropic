import { describe, expect, it } from 'vitest';
import {
  CAPABILITY_SURFACES, MEMBERS, contractViolations, declaredOwnerMembers, fingerprint, hasRequiredArguments,
  prepareOwner, returnedOutcome,
} from './trunk-owner-contract.js';

describe('RM-C §8 handout checker', () => {
  it('rejects a function in ordinary data even when its name matches a capability method', () => {
    const data = Object.freeze({ row: Object.freeze({ stage: () => undefined }) });
    expect(contractViolations(data).join(' ')).toContain('result.row.stage');
  });

  it('requires the allowlisted methods and rejects other callable properties', () => {
    const surface = CAPABILITY_SURFACES.bindTerminal;
    const handle = Object.freeze({ isCurrent: () => true, state: () => 'PENDING', channel: () => null });
    expect(contractViolations(Object.freeze({ handle }), surface)).toEqual([]);
    expect(contractViolations(Object.freeze({ handle: Object.freeze({ ...handle, extra: () => null }) }), surface))
      .toEqual(['result.handle.extra: a function outside a declared capability method']);
    expect(contractViolations(Object.freeze({ handle: Object.freeze({ ...handle, channel: null }) }), surface))
      .toEqual(['result.handle.channel: expected an own callable method']);
  });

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

describe('RM-C §8 representative fixtures', () => {
  it('distinguishes a frozen refusal and null from a successful terminal result', () => {
    const contract = MEMBERS.openTerminal;
    expect(returnedOutcome(Object.freeze({ ok: false, code: 'terminal-unauthorized' }), contract)).toBe('refusal');
    expect(returnedOutcome(null, contract)).toBe('null');
    expect(returnedOutcome(Object.freeze({ ok: true }), contract)).toBe('success');
  });

  it('requires the positional prefix even when the member has a rest parameter', () => {
    const [member] = declaredOwnerMembers(`interface TrunkLinkOwner {
      example(required: string, ...extras: string[]): void;
    }`);
    expect(member).toEqual({ name: 'example', required: 1, rest: true });
    expect(hasRequiredArguments(member, [])).toBe(false);
    expect(hasRequiredArguments(member, ['required'])).toBe(true);
    expect(hasRequiredArguments(member, ['required', 'rest'])).toBe(true);
  });

  it('prepares a populated acknowledgement lookup on the node', () => {
    expect(prepareOwner('node').owner.propagationAck('xfer-1'))
      .toEqual({ status: 'accepted', reason: '' });
    expect(prepareOwner('app').owner.propagationAck('xfer-1')).toBeNull();
  });
});
