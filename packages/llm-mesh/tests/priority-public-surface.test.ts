import { describe, expect, it } from 'vitest';
import * as mesh from '../src/index.js';
import type { RoutePlanner } from '../src/index.js';

describe('priority failover public surface', () => {
  it('exports the executor, classifier and recovery error from the package index', () => {
    expect(typeof mesh.executePriorityAccountPlan).toBe('function');
    expect(typeof mesh.classifyAccountFailure).toBe('function');
    const failure = new mesh.AccountRecoveryError('removed', 'gone');
    expect(mesh.accountRecoveryKindOf(failure)).toBe('removed');
    expect(failure).toBeInstanceOf(Error);
  });

  it('keeps hand-rolled planners compiling without the new method (T44)', () => {
    const legacyPlanner: RoutePlanner = {
      async plan() { throw new Error('unused'); },
      async prepareAttempt() { throw new Error('unused'); },
      describeAffinity: () => null,
      promoteAffinity: () => { throw new Error('unused'); },
      rebindAffinity: () => { throw new Error('unused'); },
      resetAffinity: () => false,
    };
    expect(legacyPlanner.executePriorityAccountPlan).toBeUndefined();
  });
});
