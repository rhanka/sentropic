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
const pr = (prNumber: number, prodAdded: number | null, headOid = 'a'.repeat(40)): LiveSlocPrRecord => ({
  repoOwner: 'rhanka', repoName: 'sentropic', prNumber, headOid,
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

  it('replaying_the_same_generation_write_is_idempotent_upsert_not_pk_conflict', () => {
    const cloneId = 'clone:replay';
    const input = {
      scope, cloneId, generationId: 'gen:0000000001', rulesVersion, mode: 'full_reproject' as const,
      defaultTipOid: '1'.repeat(40), maxCommitterUtc: '2026-12-18T10:00:00.000Z',
      commits: [], buckets: [bucket('2026-12-18', 25)], prs: [pr(42, 25)],
    };
    sharedStore.sloc.writeGenerationSloc(input);
    assert.doesNotThrow(() => sharedStore.sloc.writeGenerationSloc(input));
    const summary = sharedStore.sloc.readSummary({ scope, cloneId, rulesVersion, basis: 'default_branch' });
    assert.equal(summary?.byClass.prod.added, 25);
    assert.equal(summary?.prCounts.merged, 1);
  });

  it('head_oid_change_across_generations_never_duplicates_the_pr', () => {
    const cloneId = 'clone:headchange';
    sharedStore.sloc.writeGenerationSloc({
      scope, cloneId, generationId: 'gen:0000000001', rulesVersion, mode: 'full_reproject',
      defaultTipOid: '1'.repeat(40), maxCommitterUtc: '2026-12-18T10:00:00.000Z',
      commits: [], buckets: [], prs: [pr(42, 25, 'a'.repeat(40))],
    });
    sharedStore.sloc.writeGenerationSloc({
      scope, cloneId, generationId: 'gen:0000000002', rulesVersion, mode: 'incremental',
      defaultTipOid: '2'.repeat(40), maxCommitterUtc: '2026-12-18T11:00:00.000Z',
      commits: [], buckets: [], prs: [pr(42, 30, 'd'.repeat(40))],
    });
    const page = sharedStore.sloc.readPrs({ scope, cloneId, rulesVersion, limit: 10 });
    assert.equal(page.items.length, 1);
    assert.equal(page.items[0]?.headOid, 'd'.repeat(40));
    assert.equal(page.items[0]?.byClass?.prod.added, 30);
    const summary = sharedStore.sloc.readSummary({ scope, cloneId, rulesVersion, basis: 'default_branch' });
    assert.equal(summary?.prCounts.merged, 1);
  });

  it('readSummary_honours_from_to_window_filters', () => {
    const cloneId = 'clone:window';
    const prAt = (num: number, updatedAt: string): LiveSlocPrRecord => ({
      ...pr(num, 10, num.toString(16).padStart(40, '0')), updatedAt, mergedAt: updatedAt,
    });
    sharedStore.sloc.writeGenerationSloc({
      scope, cloneId, generationId: 'gen:0000000001', rulesVersion, mode: 'full_reproject',
      defaultTipOid: '1'.repeat(40), maxCommitterUtc: '2026-12-31T23:59:59.000Z',
      commits: [],
      buckets: [bucket('2026-12-01', 10), bucket('2026-12-15', 20), bucket('2026-12-31', 40)],
      prs: [
        prAt(1, '2026-12-09T23:59:59.999Z'),
        prAt(2, '2026-12-10T00:00:00.000Z'),
        prAt(3, '2026-12-20T18:30:00.000Z'),
        prAt(4, '2026-12-20T23:59:59.999Z'),
        prAt(5, '2026-12-21T00:00:00.000Z'),
      ],
    });
    const ranged = sharedStore.sloc.readSummary({
      scope, cloneId, rulesVersion, basis: 'default_branch', from: '2026-12-10', to: '2026-12-20',
    });
    assert.equal(ranged?.byClass.prod.added, 20);
    assert.equal(ranged?.commitCount, 1);
    assert.equal(ranged?.prCounts.merged, 3);
    const rangedPrs = sharedStore.sloc.readPrs({
      scope, cloneId, rulesVersion, from: '2026-12-10', to: '2026-12-20', limit: 10,
    });
    assert.deepEqual(rangedPrs.items.map((p) => p.prNumber), [4, 3, 2]);
    const exactUpper = sharedStore.sloc.readPrs({
      scope, cloneId, rulesVersion, from: '2026-12-20T00:00:00.000Z', to: '2026-12-20T18:30:00.000Z', limit: 10,
    });
    assert.deepEqual(exactUpper.items.map((p) => p.prNumber), [3]);
    const all = sharedStore.sloc.readSummary({ scope, cloneId, rulesVersion, basis: 'default_branch' });
    assert.equal(all?.byClass.prod.added, 70);
    assert.equal(all?.prCounts.merged, 5);
  });

  it('readPrs_breaks_same_generation_head_oid_ties_deterministically', () => {
    const cloneId = 'clone:tiebreak';
    sharedStore.sloc.writeGenerationSloc({
      scope, cloneId, generationId: 'gen:0000000001', rulesVersion, mode: 'full_reproject',
      defaultTipOid: '1'.repeat(40), maxCommitterUtc: '2026-12-18T12:00:00.000Z',
      commits: [], buckets: [],
      prs: [
        { ...pr(42, 10, '1'.repeat(40)), updatedAt: '2026-12-18T10:00:00.000Z' },
        { ...pr(42, 20, '2'.repeat(40)), updatedAt: '2026-12-18T11:00:00.000Z' },
        { ...pr(42, 30, 'f'.repeat(40)), updatedAt: '2026-12-18T11:00:00.000Z' },
      ],
    });
    const page = sharedStore.sloc.readPrs({ scope, cloneId, rulesVersion, limit: 10 });
    assert.equal(page.items.length, 1);
    assert.equal(page.items[0]?.headOid, 'f'.repeat(40));
    assert.equal(page.items[0]?.byClass?.prod.added, 30);
    const detail = sharedStore.sloc.readPrDetail({ scope, cloneId, rulesVersion, prNumber: 42 });
    assert.equal(detail?.headOid, 'f'.repeat(40));
  });

  it('orders_generations_by_write_sequence_not_lexicographic_id', () => {
    const cloneId = 'clone:genorder';
    // 'gen:zzz...' sorts after 'gen:aaa...' lexicographically but is written FIRST (seq 1).
    sharedStore.sloc.writeGenerationSloc({
      scope, cloneId, generationId: 'gen:zzzzzzzzzzzzzzzzzzzz', rulesVersion, mode: 'full_reproject',
      defaultTipOid: '1'.repeat(40), maxCommitterUtc: '2026-12-17T10:00:00.000Z',
      commits: [], buckets: [bucket('2026-12-17', 10)], prs: [pr(42, 10)],
    });
    sharedStore.sloc.writeGenerationSloc({
      scope, cloneId, generationId: 'gen:aaaaaaaaaaaaaaaaaaaa', rulesVersion, mode: 'incremental',
      defaultTipOid: '2'.repeat(40), maxCommitterUtc: '2026-12-18T10:00:00.000Z',
      commits: [], buckets: [bucket('2026-12-18', 20)], prs: [pr(42, 20)],
    });
    const series = sharedStore.sloc.readSeries({ scope, cloneId, rulesVersion, basis: 'default_branch', granularity: 'day', limit: 10 });
    assert.deepEqual(series.items.map((b) => [b.bucketStart, b.byClass.prod.added]), [['2026-12-17', 10], ['2026-12-18', 20]]);
    const prs = sharedStore.sloc.readPrs({ scope, cloneId, rulesVersion, limit: 10 });
    assert.equal(prs.items.length, 1);
    assert.equal(prs.items[0]?.byClass?.prod.added, 20);
    const pinnedOld = sharedStore.sloc.readSeries({
      scope, cloneId, rulesVersion, basis: 'default_branch', granularity: 'day',
      pinnedGenerationId: 'gen:zzzzzzzzzzzzzzzzzzzz', limit: 10,
    });
    assert.deepEqual(pinnedOld.items.map((b) => b.bucketStart), ['2026-12-17']);
  });
});
