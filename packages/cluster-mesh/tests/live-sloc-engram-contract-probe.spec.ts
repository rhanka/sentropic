import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createRequire } from 'node:module';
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

describe('SLOC-2s engram-live contract probe', () => {
  it('probes_real_engram_live_merge_ref_pr_and_comparison_contract', () => {
    const require = createRequire(import.meta.url);
    const pkgDir = dirname(dirname(require.resolve('@sentropic/engram-live')));
    const pkg = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8')) as { version: string };
    const typesDts = readFileSync(join(pkgDir, 'dist/facts/types.d.ts'), 'utf8');
    const historyDts = readFileSync(join(pkgDir, 'dist/facts/commit-history.d.ts'), 'utf8');
    const cloneId = 'clone:probe';
    const person = { name: 'Dev', email: 'dev@example.com', unixSeconds: 1700000000, offsetMinutes: 0 };

    const root = toCommitAndChangedFileFacts({
      cloneId, algorithm: 'sha1', oid: '1'.repeat(40), tree: 'a'.repeat(40), parents: [],
      author: person, committer: person, subject: 'root', message: bytes('root'),
      parentDiffs: [{ parentIndex: -1, files: [{ path: 'src/app.ts', previousPath: null, status: 'A', added: 10, deleted: 0, isBinary: false }] }],
      extractorVersion: 'git-stream/1', policyVersion: POLICY_VERSION,
    });
    const merge = toCommitAndChangedFileFacts({
      cloneId, algorithm: 'sha1', oid: '3'.repeat(40), tree: 'c'.repeat(40), parents: ['1'.repeat(40), '2'.repeat(40)],
      author: person, committer: person, subject: 'merge', message: bytes('merge'),
      parentDiffs: [
        { parentIndex: 0, files: [{ path: 'src/app.ts', previousPath: null, status: 'M', added: 5, deleted: 1, isBinary: false }] },
        { parentIndex: 1, files: [{ path: 'README.md', previousPath: null, status: 'A', added: 4, deleted: 0, isBinary: false }] },
      ],
      extractorVersion: 'git-stream/1', policyVersion: POLICY_VERSION,
    });
    const headRef = toTrackedRefFact(cloneId, 'sha1', {
      refName: 'HEAD', kind: 'head', oid: '3'.repeat(40), generation: 1, activity: null, deletedAt: null, lastObservedAt: 1700000000000,
    });
    const prCmp: BranchComparisonFactDto = {
      kind: 'branch-comparison', schemaVersion: 1, cloneId, comparisonKind: 'current-diff', state: 'complete',
      baseTip: oid('1'), branchTip: oid('2'), mergeBases: [oid('1')], baseSource: 'pr-base',
      comparatorVersion: 'cmp/1', gitVersion: '2.45.0', policyVersion: POLICY_VERSION, perParent: [],
      diffs: [{ path: bytes('src/app.ts'), previousPath: null, status: 'M', added: 5, deleted: 1 }],
    };
    const prObs: PullRequestObservationFactDto = {
      kind: 'pr-observation', schemaVersion: 1, observationId: 'obs:1', cloneId,
      repositoryOwner: 'rhanka', repositoryRepo: 'sentropic', number: 1, state: 'merged', isDraft: false,
      updatedAt: 1700000000000, headOid: oid('2'), headRef: 'feat/x', baseOid: oid('1'), baseRef: 'main',
      mergeOid: oid('3'), mergeStrategy: 'merge',
    };

    for (const fact of [root.commit, ...root.changedFiles, merge.commit, ...merge.changedFiles, headRef, prCmp, prObs]) {
      assert.equal(validateLiveFact(fact).ok, true, `expected valid fact: ${fact.kind}`);
    }
    const observed = {
      engramLiveVersion: pkg.version,
      changedFile: {
        supportsRootParentIndexMinusOne: root.changedFiles.some(f => f.parentIndex === -1),
        supportsMergeParentIndexZero: merge.changedFiles.some(f => f.parentIndex === 0),
        hasIsBinaryFlag: typeof root.changedFiles[0]?.isBinary === 'boolean',
      },
      trackedRef: {
        refKinds: ['head', 'local-branch', 'remote-branch', 'tag'],
        hasIsDefaultBranchFlag: /interface TrackedRefFactDto[\s\S]*?isDefault/.test(typesDts),
      },
      branchComparison: {
        comparisonKinds: ['current-diff', 'historical-branch', 'merge-impact'],
        baseSources: ['default-base', 'explicit', 'pr-base'],
        hasPerFileNumstatDiffs: historyDts.includes('interface BranchComparisonDiffEntryDto') && prCmp.diffs[0]?.added === 5,
        sloc2c2Required: false,
      },
      prObservation: {
        hasMergedAtField: /interface PullRequestObservationFactDto[\s\S]*?mergedAt/.test(typesDts),
        sloc2c1Required: !/interface PullRequestObservationFactDto[\s\S]*?mergedAt/.test(typesDts),
      },
    };
    const committed = JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures/engram-live-contract-probe.json'), 'utf8'));
    assert.deepEqual(observed, committed);
  });
});
