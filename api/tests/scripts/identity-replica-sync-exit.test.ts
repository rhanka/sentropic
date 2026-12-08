import { describe, expect, it } from 'vitest';

import { exitCodeForResult, parseSnapshotExportedAt } from '../../src/scripts/identity-replica-sync';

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

describe('snapshot exported_at strict gate (phase-1 canonical check)', () => {
  it('accepts exactly the Date.toISOString shapes', () => {
    expect(parseSnapshotExportedAt('2026-01-01T00:00:00.000Z')).toBe(Date.parse('2026-01-01T00:00:00.000Z'));
    expect(parseSnapshotExportedAt('2026-01-01T00:00:00Z')).toBe(Date.parse('2026-01-01T00:00:00.000Z'));
  });

  it('rejects permissive Date.parse shapes on the existing invalid path', () => {
    for (const bad of [
      '2026-01-01 00:00:00',
      '2026-01-01T00:00:00+00:00',
      '2026-01-01T00:00:00',
      '2023-02-29T00:00:00.000Z',
      '2026-02-30T00:00:00.000Z',
      '2026-04-31T00:00:00Z',
      '2016-12-31T23:59:60Z',
      '2026-01-01T00:00:00.1Z',
      '2026-01-01T00:00:00.123456Z',
      '$(id)',
    ]) {
      expect(() => parseSnapshotExportedAt(bad), bad).toThrow('invalid_manifest');
    }
  });
});
