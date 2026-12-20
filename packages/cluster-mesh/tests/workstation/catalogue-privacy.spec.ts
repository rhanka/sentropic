import { describe, expect, it } from 'vitest';
import { validateTrunkRecord } from '../../src/trunk/records.js';
import {
  addShareAllowlistEntry,
  filterCatalogueForWire,
  mintShareRevision,
  revokeShareEntry,
  type LocalCatalogueCandidate,
} from '../../src/workstation/catalogue-privacy/index.js';

const BASE: LocalCatalogueCandidate = {
  sid: 'n-0123456789abcdef0123456789abcdef',
  hostGeneration: '1',
  incarnation: '2',
  name: 'claude',
  workspaceLabel: '/home/alice/src/secret-repo',
  cliHost: 'claude',
  workStatus: 'idle',
  terminalHost: 'native',
  startedAt: '2026-12-19T22:00:00.000Z',
  workspaceId: 'ws:local-only-id',
  localWorkspaceRoot: '/home/alice/src/secret-repo',
  localRepoPath: '/home/alice/src/secret-repo/.git',
};

describe('workstation/catalogue-privacy (V9 private-by-default)', () => {
  it('suppresses unshared, wrong-triple, excluded, and non-serving sessions', () => {
    const rev = mintShareRevision();
    const { entries } = addShareAllowlistEntry([], {
      sid: BASE.sid, hostGeneration: '1', incarnation: '2',
    }, { optedInAt: '2026-12-19T22:01:00.000Z', shareRevision: rev, workspaceId: '01950000-0000-7000-8000-000000000009' });

    const unshared = { ...BASE, sid: 'n-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' };
    const staleInc = { ...BASE, sid: 'n-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', incarnation: '9' };
    const excluded = { ...BASE, sid: 'n-cccccccccccccccccccccccccccccccc' };
    const withExcl = addShareAllowlistEntry(entries, {
      sid: excluded.sid, hostGeneration: '1', incarnation: '2',
    }, { optedInAt: '2026-12-19T22:01:00.000Z' }).entries;

    expect(filterCatalogueForWire({
      candidates: [BASE, unshared],
      allowlist: withExcl,
      exclusions: [],
      servingState: { mode: 'stopped', updatedAt: '2026-12-19T22:02:00.000Z' },
    })).toEqual({ wireRows: [], suppressedUnshared: 0, suppressedExcluded: 0, suppressedNotServing: 2 });

    const res = filterCatalogueForWire({
      candidates: [BASE, unshared, staleInc, excluded],
      allowlist: withExcl,
      exclusions: [{ sid: excluded.sid, excludedAt: '2026-12-19T22:02:00.000Z' }],
      servingState: { mode: 'serving', updatedAt: '2026-12-19T22:02:00.000Z' },
    });
    expect(res.suppressedUnshared).toBe(2);
    expect(res.suppressedExcluded).toBe(1);
    expect(res.wireRows).toHaveLength(1);
    const row = res.wireRows[0]!;
    expect(row.workspaceLabel).toBe('workspace');
    expect(row.workspaceId).toBe('01950000-0000-7000-8000-000000000009');
    expect('localWorkspaceRoot' in row).toBe(false);
    expect('localRepoPath' in row).toBe(false);
    expect(validateTrunkRecord({
      v: 1, t: 'cat.snapshot.part', ch: 1, s: 0, catSeq: 1,
      nodeId: '0123456789abcdef0123456789abcdef', snapId: 'snap-1', part: 0, rows: [row],
    })).toEqual({ ok: true });

    const revoked = revokeShareEntry(withExcl, BASE.sid);
    expect(revoked.removed).toBe(true);
    expect(filterCatalogueForWire({
      candidates: [BASE], allowlist: revoked.entries, exclusions: [],
      servingState: { mode: 'serving', updatedAt: '2026-12-19T22:03:00.000Z' },
    }).wireRows).toHaveLength(0);
  });

  it('strips local ws: workspaceId when not overridden by a verified Sentropic id', () => {
    const { entries } = addShareAllowlistEntry([], {
      sid: BASE.sid, hostGeneration: '1', incarnation: '2',
    }, { optedInAt: '2026-12-19T22:01:00.000Z' });
    const res = filterCatalogueForWire({
      candidates: [BASE], allowlist: entries, exclusions: [],
      servingState: { mode: 'serving', updatedAt: '2026-12-19T22:02:00.000Z' },
    });
    expect(res.wireRows[0]?.workspaceId).toBeUndefined();
  });
});
