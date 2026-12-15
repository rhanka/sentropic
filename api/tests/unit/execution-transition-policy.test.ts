import { describe, expect, it } from 'vitest';
import type { ExecutionSessionStatus } from '@sentropic/cluster-mesh';
import {
  ALLOWED_EXECUTION_SESSION_TRANSITIONS, isAllowedExecutionSessionTransition, validateExecutionSessionTransition,
  type ExecutionSessionTransitionInput, type ExecutionSessionTransitionRefusalReason, type ExecutionSessionTransitionResult,
} from '../../src/services/cluster-mesh/execution-transition-policy';
const STATUSES = ['pending', 'active', 'quiescing', 'checkpointed', 'transferring', 'suspended', 'closed'] as const;
const valid = (o: Partial<ExecutionSessionTransitionInput> = {}): ExecutionSessionTransitionInput => ({
  fromStatus: 'pending', toStatus: 'active', expectedGenerationId: 'gen-1', expectedExecutionGeneration: 1, expectedTransitionRevision: '0', ...o,
});
const refused = (reason: ExecutionSessionTransitionRefusalReason): Extract<ExecutionSessionTransitionResult, { outcome: 'refused' }> =>
  ({ ok: false, outcome: 'refused', reason }) as const;
const asStatus = (v: unknown): ExecutionSessionStatus => v as ExecutionSessionStatus;
describe('execution session transition policy (E2b2c)', () => {
  it('accepts_only_declared_edges', () => {
    expect(ALLOWED_EXECUTION_SESSION_TRANSITIONS).toEqual({
      pending: ['active', 'closed'], active: ['quiescing', 'closed'], quiescing: ['checkpointed', 'active', 'closed'],
      checkpointed: ['transferring', 'suspended', 'active', 'closed'], transferring: ['active', 'checkpointed'],
      suspended: ['active', 'closed'], closed: [],
    });
    for (const fromStatus of STATUSES) for (const toStatus of STATUSES) {
      const result = validateExecutionSessionTransition(valid({ fromStatus, toStatus }));
      if (fromStatus === 'closed') expect(result).toEqual(refused('terminal_closed'));
      else if (ALLOWED_EXECUTION_SESSION_TRANSITIONS[fromStatus].includes(toStatus)) {
        expect(result).toBeNull();
        expect(isAllowedExecutionSessionTransition(fromStatus, toStatus)).toBe(true);
      } else {
        expect(result).toEqual(refused('illegal_transition'));
        expect(isAllowedExecutionSessionTransition(fromStatus, toStatus)).toBe(false);
      }
    }
  });
  it('rejects_unknown_and_inherited_statuses', () => {
    for (const value of ['bogus', '', 'ACTIVE', 'toString', 'constructor', '__proto__', 'hasOwnProperty', 42, null, undefined] as unknown[]) {
      expect(validateExecutionSessionTransition(valid({ fromStatus: asStatus(value) }))).toEqual(refused('illegal_transition'));
      expect(validateExecutionSessionTransition(valid({ toStatus: asStatus(value) }))).toEqual(refused('illegal_transition'));
      expect(isAllowedExecutionSessionTransition(asStatus(value), 'active')).toBe(false);
      expect(isAllowedExecutionSessionTransition('pending', asStatus(value))).toBe(false);
    }
  });
  it('closed_is_terminal', () => {
    for (const toStatus of STATUSES) {
      expect(validateExecutionSessionTransition(valid({ fromStatus: 'closed', toStatus }))).toEqual(refused('terminal_closed'));
      expect(isAllowedExecutionSessionTransition('closed', toStatus)).toBe(false);
    }
  });
  it('requires_both_generation_fences', () => {
    const close = { fromStatus: 'active' as const, toStatus: 'closed' as const };
    for (const o of [{ expectedGenerationId: undefined }, { expectedExecutionGeneration: undefined },
      { expectedGenerationId: undefined, expectedExecutionGeneration: undefined },
      { ...close, expectedGenerationId: undefined }, { ...close, expectedExecutionGeneration: undefined }]) {
      expect(validateExecutionSessionTransition(valid(o))).toEqual(refused('missing_generation_fence'));
    }
  });
  it('rejects_blank_ids_and_invalid_generation_bounds', () => {
    for (const o of [{ expectedGenerationId: '' }, { expectedGenerationId: '  ' }, { nextGenerationId: '' }, { nextGenerationId: ' ' },
      { expectedExecutionGeneration: 0 }, { expectedExecutionGeneration: -1 }, { expectedExecutionGeneration: 1.5 },
      { expectedExecutionGeneration: 2147483648 }, { expectedExecutionGeneration: Number.NaN },
      { nextExecutionGeneration: 0 }, { nextExecutionGeneration: 2147483648 }, { nextExecutionGeneration: 2.5 }]) {
      expect(validateExecutionSessionTransition(valid(o))).toEqual(refused('invalid_generation'));
    }
    expect(validateExecutionSessionTransition(valid({ expectedExecutionGeneration: 2147483647, nextExecutionGeneration: 2147483647 }))).toBeNull();
  });
  it('rejects_generation_regression', () => {
    const base = { fromStatus: 'transferring' as const, toStatus: 'active' as const, expectedExecutionGeneration: 3 };
    expect(validateExecutionSessionTransition(valid({ ...base, nextExecutionGeneration: 2 }))).toEqual(refused('generation_regression'));
    expect(validateExecutionSessionTransition(valid({ ...base, nextExecutionGeneration: 3 }))).toBeNull();
    expect(validateExecutionSessionTransition(valid({ nextGenerationId: 'gen-2' }))).toBeNull();
  });
  it('rejects_identifier_only_regression', () => {
    const base = { fromStatus: 'transferring' as const, toStatus: 'active' as const };
    expect(validateExecutionSessionTransition(valid({ ...base, expectedExecutionGeneration: undefined, nextExecutionGeneration: 1 }))).toEqual(refused('missing_generation_fence'));
    expect(validateExecutionSessionTransition(valid({ ...base, expectedGenerationId: undefined, nextGenerationId: 'gen-2' }))).toEqual(refused('missing_generation_fence'));
  });
  it('rejects_missing_or_invalid_revision', () => {
    expect(validateExecutionSessionTransition(valid({ expectedTransitionRevision: undefined }))).toEqual(refused('missing_revision_fence'));
    for (const expectedTransitionRevision of ['', ' ', '01', '00', '-1', '+1', '1.0', '1e3', 'abc', '9223372036854775808', '99999999999999999999999']) {
      expect(validateExecutionSessionTransition(valid({ expectedTransitionRevision }))).toEqual(refused('invalid_revision'));
    }
    expect(validateExecutionSessionTransition(valid({ expectedTransitionRevision: 1 as unknown as string }))).toEqual(refused('invalid_revision'));
    expect(validateExecutionSessionTransition(valid({ expectedTransitionRevision: '9007199254740993' }))).toBeNull();
    expect(validateExecutionSessionTransition(valid({ expectedTransitionRevision: '9223372036854775807' }))).toBeNull();
  });
});
