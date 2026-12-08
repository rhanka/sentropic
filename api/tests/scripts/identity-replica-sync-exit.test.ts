import { describe, expect, it } from 'vitest';

import { exitCodeForResult } from '../../src/scripts/identity-replica-sync';

describe('identity-replica-sync exit codes (fail-closed phase 1)', () => {
  it('exits 0 when the batch converged or the dry-run rolled back', () => {
    expect(exitCodeForResult({ outcome: 'committed', counts: {} })).toBe(0);
    expect(exitCodeForResult({ outcome: 'rolled_back', counts: {} })).toBe(0);
  });

  it('exits with the documented code on a failed validation outcome', () => {
    expect(exitCodeForResult({ outcome: 'failed', code: 'identity_sync_conflict', counts: {} })).toBe(20);
    expect(exitCodeForResult({ outcome: 'failed', code: 'identity_sync_invalid', counts: {} })).toBe(21);
  });

  it('never exits 0 on a failed outcome, even with an unknown code', () => {
    expect(exitCodeForResult({ outcome: 'failed', counts: {} })).not.toBe(0);
    expect(exitCodeForResult({ outcome: 'failed', code: 'unknown_future_code', counts: {} })).not.toBe(0);
  });
});
