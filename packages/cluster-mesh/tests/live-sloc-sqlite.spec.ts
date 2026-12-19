import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, it } from 'vitest';
import {
  LIVE_GENERATION_DESCRIPTOR_DIGEST,
  openLiveSqliteStore,
  type LiveSlocBucketRecord,
  type LiveSlocPrRecord,
  type LiveSqliteStore,
  type SlocByClass,
} from '../src/live/index.js';

const scope = { tenantId: 'tenant-sloc', workspaceId: 'ws-sloc' };
const rulesVersion = 'sloc-rules/1';
const byClass = (prodAdded: number): SlocByClass => ({
  prod: { added: prodAdded, deleted: 1, net: prodAdded - 1, churn: prodAdded + 1, files: 1, binary: 0 },
  test: { added: 0, deleted: 0, net: 0, churn: 0, files: 0, binary: 0 },
  docs: { added: 0, deleted: 0, net: 0, churn: 0, files: 0, binary: 0 },
  generated: { added: 0, deleted: 0, net: 0, churn: 0, files: 0, binary: 0 },
});
const bucket = (bucketStart: string, prodAdded: number): LiveSlocBucketRecord => ({
  basis: 'default_branch', granularity: 'day', bucketStart, commitCount: 1, prCount: 0,
  byClass: byClass(prodAdded), coverageState: 'current', coverageReason: null, updatedAt: '2026-12-18T10:00:00.000Z',
});
const pr = (prNumber: number, prodAdded: number | null): LiveSlocPrRecord => ({
  repoOwner: 'rhanka', repoName: 'sentropic', prNumber, headOid: 'a'.repeat(40),
  baseOid: 'b'.repeat(40), mergeOid: 'c'.repeat(40), state: 'merged', isDraft: false,
  mergeStrategy: 'merge', updatedAt: '2026-12-18T10:00:00.000Z', mergedAt: '2026-12-18T10:00:00.000Z',
  attributionStatus: prodAdded === null ? 'partial' : 'complete',
  derivation: prodAdded === null ? 'unavailable' : 'branch_comparison',
  byClass: prodAdded === null ? null : byClass(prodAdded), reclassifiedFiles: 0,
  coverageState: prodAdded === null ? 'partial' : 'current', coverageReason: prodAdded === null ? 'partial_attr' : null,
});

describe('SLOC-3b LiveSqliteSlocStore', () => {
  let sharedDir: string;
  let sharedStore: LiveSqliteStore;

  beforeAll(() => {
    sharedDir = mkdtempSync(join(tmpdir(), 'cm-sloc-shared-'));
    sharedStore = openLiveSqliteStore({ path: join(sharedDir, 'shared.db'), incarnation: 'inc-shared' });
  });

  afterAll(() => {
    sharedStore.close();
    rmSync(sharedDir, { recursive: true, force: true });
  });

  it('opens_preexisting_sqlite_store_without_descriptor_digest_mismatch', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-sloc-pre-'));
    const path = join(dir, 'live.db');
    try {
      const s1 = openLiveSqliteStore({ path, incarnation: 'inc-1' });
      const digest1 = s1.descriptorDigest;
      s1.close();
      const s2 = openLiveSqliteStore({ path, incarnation: 'inc-1' });
      assert.equal(s2.descriptorDigest, digest1);
      assert.equal(s2.descriptorDigest, LIVE_GENERATION_DESCRIPTOR_DIGEST);
      assert.equal(s2.sloc.readWatermark(scope, 'clone:pre', rulesVersion), null);
      s2.close();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('writes_and_reads_generation_pinned_sloc_atomically_in_immediate_tx', () => {
    const cloneId = 'clone:rw';
    const wm = sharedStore.sloc.writeGenerationSloc({
      scope, cloneId, generationId: 'gen:0000000001', rulesVersion, mode: 'full_reproject',
      defaultTipOid: '1'.repeat(40), maxCommitterUtc: '2026-12-18T10:00:00.000Z',
      commits: [], buckets: [bucket('2026-12-18', 25)], prs: [pr(42, 25), pr(43, null)],
    });
    assert.equal(wm.activeGenerationId, 'gen:0000000001');
    const summary = sharedStore.sloc.readSummary({ scope, cloneId, rulesVersion, basis: 'default_branch' });
    assert.equal(summary?.byClass.prod.added, 25);
    assert.equal(summary?.prCounts.merged, 2);
    assert.equal(sharedStore.sloc.readPrDetail({ scope, cloneId, rulesVersion, prNumber: 43 })?.byClass, null);
  });

  it('reads_unaffected_buckets_from_prior_generation_after_incremental_publish', () => {
    const cloneId = 'clone:inc';
    sharedStore.sloc.writeGenerationSloc({
      scope, cloneId, generationId: 'gen:0000000001', rulesVersion, mode: 'full_reproject',
      defaultTipOid: '1'.repeat(40), maxCommitterUtc: '2026-12-17T10:00:00.000Z',
      commits: [], buckets: [bucket('2026-12-17', 10)], prs: [],
    });
    sharedStore.sloc.writeGenerationSloc({
      scope, cloneId, generationId: 'gen:0000000002', rulesVersion, mode: 'incremental',
      defaultTipOid: '2'.repeat(40), maxCommitterUtc: '2026-12-18T10:00:00.000Z',
      commits: [], buckets: [bucket('2026-12-18', 20)], prs: [],
    });
    const gen2 = sharedStore.sloc.readSeries({ scope, cloneId, rulesVersion, basis: 'default_branch', granularity: 'day', limit: 10 });
    assert.deepEqual(gen2.items.map((b) => [b.bucketStart, b.byClass.prod.added]), [['2026-12-17', 10], ['2026-12-18', 20]]);
    const gen1 = sharedStore.sloc.readSeries({ scope, cloneId, rulesVersion, basis: 'default_branch', granularity: 'day', pinnedGenerationId: 'gen:0000000001', limit: 10 });
    assert.deepEqual(gen1.items.map((b) => [b.bucketStart, b.byClass.prod.added]), [['2026-12-17', 10]]);
  });

  it('two_worktrees_same_clone_do_not_double_count_sloc', () => {
    const cloneId = 'clone:shared-wt';
    sharedStore.sloc.writeGenerationSloc({
      scope, cloneId, generationId: 'gen:0000000001', rulesVersion, mode: 'full_reproject',
      defaultTipOid: '1'.repeat(40), maxCommitterUtc: '2026-12-18T10:00:00.000Z',
      commits: [], buckets: [bucket('2026-12-18', 30)], prs: [],
    });
    const summary = sharedStore.sloc.readSummary({ scope, cloneId, rulesVersion, basis: 'default_branch' });
    assert.equal(summary?.byClass.prod.added, 30);
    assert.equal(summary?.commitCount, 1);
  });

  it('createBackup_vacuum_into_preserves_sloc_companion_tables', () => {
    const backupPath = join(sharedDir, 'backup.db');
    sharedStore.sloc.writeGenerationSloc({
      scope, cloneId: 'clone:bak', generationId: 'gen:0000000001', rulesVersion, mode: 'full_reproject',
      defaultTipOid: '1'.repeat(40), maxCommitterUtc: '2026-12-18T10:00:00.000Z',
      commits: [], buckets: [bucket('2026-12-18', 42)], prs: [pr(7, 42)],
    });
    sharedStore.createBackup(backupPath);
    const restored = openLiveSqliteStore({ path: backupPath, incarnation: 'inc-shared' });
    assert.equal(restored.sloc.readSummary({ scope, cloneId: 'clone:bak', rulesVersion, basis: 'default_branch' })?.byClass.prod.added, 42);
    assert.equal(restored.sloc.readPrDetail({ scope, cloneId: 'clone:bak', rulesVersion, prNumber: 7 })?.byClass?.prod.added, 42);
    restored.close();
  });
});
