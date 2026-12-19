import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'vitest';
import {
  POLICY_VERSION,
  toCommitAndChangedFileFacts,
  toTrackedRefFact,
  validateLiveFact,
  type BranchComparisonFactDto,
  type PullRequestObservationFactDto,
} from '@sentropic/engram-live';

const oid = (ch: string) => ({ algorithm: 'sha1' as const, oid: ch.repeat(40) });
const bytes = (text: string) => new Uint8Array(Buffer.from(text, 'utf8'));
const file = (path: string, status: string, added: number | null, deleted: number | null) => ({
  path: bytes(path), previousPath: null, status, statusScore: null,
  oldMode: status === 'A' ? '000000' : '100644', newMode: '100644',
  oldOid: '0'.repeat(40), newOid: 'a'.repeat(40), added, deleted,
});

describe('SLOC-2s engram-live contract probe', () => {
  it('probes_real_engram_live_merge_ref_pr_and_comparison_contract', () => {
    const pkgDir = dirname(dirname(fileURLToPath(import.meta.resolve('@sentropic/engram-live'))));
    const pkg = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8')) as { version: string };
    const contractsDts = readFileSync(join(pkgDir, 'dist/contracts.d.ts'), 'utf8');
    const cloneId = 'clone:probe';
    const person = { name: 'Dev', email: 'dev@example.com', unixSeconds: 1700000000, offsetMinutes: 0 };

    const root = toCommitAndChangedFileFacts({
      cloneId, algorithm: 'sha1', oid: '1'.repeat(40), tree: 'a'.repeat(40), parents: [],
      author: person, committer: person, subject: 'root', message: bytes('root'),
      parentDiffs: [{ parentIndex: -1, files: [file('src/app.ts', 'A', 10, 0), file('assets/logo.png', 'A', null, null)] }],
      extractorVersion: 'git-stream/1', policyVersion: POLICY_VERSION,
    });
    const merge = toCommitAndChangedFileFacts({
      cloneId, algorithm: 'sha1', oid: '3'.repeat(40), tree: 'c'.repeat(40), parents: ['1'.repeat(40), '2'.repeat(40)],
      author: person, committer: person, subject: 'merge', message: bytes('merge'),
      parentDiffs: [
        { parentIndex: 0, files: [file('src/app.ts', 'M', 5, 1)] },
        { parentIndex: 1, files: [file('README.md', 'A', 4, 0)] },
      ],
      extractorVersion: 'git-stream/1', policyVersion: POLICY_VERSION,
    });
    const mainRef = toTrackedRefFact(cloneId, 'sha1', {
      refName: 'refs/heads/main', kind: 'local-branch', oid: '3'.repeat(40),
      generation: 1, activity: null, deletedAt: null, lastObservedAt: 1700000000000,
    });
    const prCmp: BranchComparisonFactDto = {
      kind: 'branch-comparison', schemaVersion: 1, cloneId, comparisonKind: 'contribution', state: 'complete',
      baseTip: oid('1'), branchTip: oid('2'), mergeBases: [oid('1')], baseSource: 'pr-base',
      comparatorVersion: 'live-comparator/1', gitVersion: '2.45.0', policyVersion: POLICY_VERSION, perParent: [],
      diffs: [{
        beforeTree: oid('a'), afterTree: oid('b'), parentIndex: null,
        comparatorVersion: 'live-comparator/1', gitVersion: '2.45.0', objectFormat: 'sha1',
        options: { algorithm: 'myers', binaryDetection: true, renameLimit: 1000, renameThreshold: 50 },
        changes: [{
          beforePath: bytes('src/app.ts'), afterPath: bytes('src/app.ts'),
          beforeMode: '100644', afterMode: '100644', changeKind: 'modified',
          renameEvidence: null, binary: false, insertions: 5, deletions: 1,
        }],
      }],
    };
    const prObs: PullRequestObservationFactDto = {
      kind: 'pr-observation', schemaVersion: 1, observationId: 'obs:1', cloneId,
      repositoryOwner: 'rhanka', repositoryRepo: 'sentropic', number: 1, state: 'merged', isDraft: false,
      updatedAt: 1700000000000, headOid: oid('2'), headRef: 'feat/x', baseOid: oid('1'), baseRef: 'main',
      mergeOid: oid('3'), mergeStrategy: 'merge',
    };

    for (const fact of [root.commit, ...root.changedFiles, merge.commit, ...merge.changedFiles, mainRef, prCmp, prObs]) {
      const check = validateLiveFact(fact);
      assert.equal(check.ok, true, `expected valid fact ${fact.kind}: ${JSON.stringify(check)}`);
    }
    const prBlock = contractsDts.slice(contractsDts.indexOf('interface PullRequestObservationFactDto'), contractsDts.indexOf('interface PrAttributionFactDto'));
    const refBlock = contractsDts.slice(contractsDts.indexOf('interface TrackedRefFactDto'), contractsDts.indexOf('interface CommitFactDto'));
    const hasMergedAt = /\bmergedAt\b/.test(prBlock);
    const observed = {
      engramLiveVersion: pkg.version,
      changedFile: {
        supportsRootParentIndexMinusOne: root.changedFiles.some((f) => f.parentIndex === -1),
        supportsMergeParentIndexZero: merge.changedFiles.some((f) => f.parentIndex === 0),
        binarySignalledByNullNumstat: root.changedFiles.some((f) => f.added === null && f.deleted === null),
      },
      trackedRef: {
        refKinds: ['local-branch', 'other', 'pr-head', 'remote-branch', 'tag'],
        hasIsDefaultBranchFlag: /\bisDefault/.test(refBlock),
      },
      branchComparison: {
        comparisonKinds: ['contribution', 'current-diff', 'merge-parent'],
        baseSources: ['default-base', 'override', 'pr-base'],
        hasPerFileNumstatChanges: contractsDts.includes('interface BranchComparisonDiffChangeFactDto') && prCmp.diffs[0]?.changes[0]?.insertions === 5,
        sloc2c2Required: false,
      },
      prObservation: { hasMergedAtField: hasMergedAt, sloc2c1Required: !hasMergedAt },
    };
    const committed = JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures/engram-live-contract-probe.json'), 'utf8'));
    assert.deepEqual(observed, committed);
  });
});
