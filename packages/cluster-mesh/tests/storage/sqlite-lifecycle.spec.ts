// Row 17 (S3) — Durable SQLite barriers, physical disposal, m12 terminal progress
// compaction, schema migrations (bootstrap/upgrade/drift/interrupted), and hardened
// v1/v2 authorization & barrier precedence.
// Plan/09 L3b-S named REDs:
//   "a private barrier denies covered reads immediately and physical disposal leaves no payload in the database WAL or temporary files"
//   "terminal progress compaction keeps the idempotence receipts and bounds durable progress across restart and replay"
//   "bootstrap upgrade drift and interrupted migration reconcile the actual schema"
// Plus SPEC_L3A §16.1 S3 obligation: v1 reason cases re-run separately from v2 on hardened backend.

import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'vitest';
import { GENERATION_FAMILY_CATALOGUE, type GenerationFamilyClaim } from '../../src/storage/profiles.js';
import { generationDescriptorDigest, type GenerationDescriptorConfig } from '../../src/storage/descriptor.js';
import type { ScopedRuntime } from '../../src/storage/scope-runtime.js';
import { createInMemoryPrivateKeyProvider, createSqliteKernel } from '../../src/storage/sqlite/index.js';
import { openSqliteEngine } from '../../src/storage/sqlite/engine.js';
import {
  applySqliteMigrations,
  loadSqliteAssets,
  SqliteSchemaDriftError,
  verifySqliteInstallation,
} from '../../src/storage/sqlite/migrations.js';
import { StorageDeniedError } from '../../src/storage/errors.js';
import { grantFor } from './authority-corpus.js';
import { expectCode } from './atomic-corpus.js';
import { expectReason } from './generation-corpus.js';

const GEN_V1_CLAIM = GENERATION_FAMILY_CATALOGUE.find((c) => c.profile === 'generations-v1')! as GenerationFamilyClaim;
const LEASE_V1_CLAIM = GENERATION_FAMILY_CATALOGUE.find((c) => c.profile === 'leased-snapshots-v1')! as GenerationFamilyClaim;
const LEASE_V2_CLAIM = GENERATION_FAMILY_CATALOGUE.find((c) => c.profile === 'leased-snapshots-v2')! as GenerationFamilyClaim;

const liveGrant = (overrides: Partial<Parameters<typeof grantFor>[0]> = {}) =>
  grantFor({
    moduleId: 'engram-live',
    operations: ['read', 'write', 'publish', 'maintain'],
    ...overrides,
  });

const PRIVATE_DESCRIPTOR: GenerationDescriptorConfig = {
  recordRules: [
    { prefix: 'commit:', mutability: 'immutable-canonical' },
    { prefix: 'hunk:', mutability: 'mutable-visibility', observationDomain: 'wt' },
  ],
  observationDomains: ['wt'],
  privateViewPrefixes: ['priv:'],
  allowMutableProjectionTombstones: false,
};

const directoryContainsBytes = (dir: string, needle: string): string[] => {
  const hits: string[] = [];
  const bufNeedle = Buffer.from(needle, 'utf8');
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    try {
      const content = readFileSync(full);
      if (content.includes(bufNeedle)) hits.push(name);
    } catch {
      /* ignore non-regular entries */
    }
  }
  return hits;
};

describe('S3 durable SQLite barriers, disposal, compaction and migrations', () => {
  it('a private barrier denies covered reads immediately and physical disposal leaves no payload in the database WAL or temporary files', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-s3-disposal-'));
    const path = join(dir, 'private-disposal.db');
    const incarnation = 's3-disp-inc-1';
    const scope = { tenantId: 't-s3', workspaceId: 'w-s3' };
    const grant = liveGrant({ token: 'g-s3-disp', scope });
    const nowMs = Date.parse('2026-12-16T05:00:00.000Z');
    const clock = () => new Date(nowMs).toISOString();

    const SECRET_PAYLOAD = 'TOP-SECRET-UNCOMMITTED-HUNK-SENTINEL-9876543210-XYZ';
    const PRIVATE_VIEW = 'priv:secret-worktree-alpha-777';
    const TEMP_ARTIFACT = join(dir, 'private-disposal.db.tmp-scratch');

    const k1 = createSqliteKernel({
      path,
      moduleId: 'engram-live',
      incarnation,
      cursorSecret: 's3-disp-secret',
      now: clock,
      durable: {
        journal: true,
        fences: true,
        generations: true,
        lifecycle: true,
        privateKeyProvider: createInMemoryPrivateKeyProvider(),
      },
      generation: { descriptor: PRIVATE_DESCRIPTOR },
    });

    let predHandle!: Awaited<ReturnType<ReturnType<ScopedRuntime['generationsExact']>['begin']>>;
    let v1Pin!: Awaited<ReturnType<ReturnType<ScopedRuntime['leasedSnapshotsV1']>['pin']>>;
    let v2Pin!: Awaited<ReturnType<ReturnType<ScopedRuntime['leasedSnapshotsV2']>['pin']>>;
    try {
      // Verify S3 profiles are advertised when lifecycle is enabled
      const profileNames = k1.profiles(true).map((c) => c.profile);
      assert.ok(profileNames.includes('visibility-barriers-v1'));
      assert.ok(profileNames.includes('purge-jobs-v1'));

      const b = k1.bindNew(grant) as unknown as ScopedRuntime;
      const g = b.generationsExact(GEN_V1_CLAIM);
      const v1 = b.leasedSnapshotsV1(LEASE_V1_CLAIM);
      const v2 = b.leasedSnapshotsV2(LEASE_V2_CLAIM);

      // Publish private view generation with sensitive payload
      const h1 = await g.begin(PRIVATE_VIEW);
      await g.stage(h1, {
        records: { 'hunk:file.ts': SECRET_PAYLOAD },
        observationFrontier: { domains: { wt: '1' } },
      });
      await g.sealStep(h1, 10);
      await g.publish(h1, { metadata: `meta-${PRIVATE_VIEW}` });

      // Also create a rebase step on the private view (writes E2/E3/private registry)
      predHandle = await g.begin(PRIVATE_VIEW);
      await g.stage(predHandle, {
        records: { 'hunk:draft.ts': SECRET_PAYLOAD },
        observationFrontier: { domains: { wt: '1' } },
      });
      const h2 = await g.begin(PRIVATE_VIEW);
      await g.stage(h2, {
        records: { 'hunk:file.ts': `${SECRET_PAYLOAD}-v2` },
        observationFrontier: { domains: { wt: '2' } },
      });
      await g.sealStep(h2, 10);
      await g.publish(h2, { metadata: `meta2-${PRIVATE_VIEW}` });
      await g.rebase(predHandle);

      // Pin both v1 and v2 on the private view
      v1Pin = await v1.pin([PRIVATE_VIEW], 60_000);
      v2Pin = await v2.pin([PRIVATE_VIEW], 60_000);
      assert.equal(await v2.readPinned(v2Pin, PRIVATE_VIEW, 'hunk:file.ts'), `${SECRET_PAYLOAD}-v2`);

      // Also store covered descendants in ordinary chains + coverage hierarchy (> atomic limit descendants)
      await b.appendChain('parent-thread', { id: 'p1', bytes: SECRET_PAYLOAD, hash: 'hp1' }, { kind: 'absent', allocation: '0' });
      await b.appendChain('child-msg-1', { id: 'c1', bytes: SECRET_PAYLOAD, hash: 'hc1' }, { kind: 'absent', allocation: '0' });
      k1.barriers!.declareCoverage(scope, 'parent-thread', 'child-msg-1');
      k1.barriers!.declareCoverage(scope, 'parent-thread', PRIVATE_VIEW);
      for (let i = 2; i <= 120; i++) {
        k1.barriers!.declareCoverage(scope, 'parent-thread', `descendant-${i}`);
      }

      // Write a scratch temporary file registered with purge to prove temp-file scrubbing
      writeFileSync(TEMP_ARTIFACT, Buffer.from(SECRET_PAYLOAD, 'utf8'));
      k1.purge!.registerTempFile(scope, TEMP_ARTIFACT);

      // Confirm sensitive bytes ARE present on disk before disposal
      assert.ok(directoryContainsBytes(dir, SECRET_PAYLOAD).length > 0, 'payload exists on disk prior to disposal');

      // Activate ONE parent barrier -> MUST deny covered ordinary reads, page reads, AND generation/pinned reads immediately!
      k1.barriers!.activateBarrier(scope, 'parent-thread', 'private-unregister-barrier');

      await expectCode(() => b.readHead('child-msg-1'), 'denied', 'covered child head denied immediately');
      await expectCode(() => b.readChain('child-msg-1'), 'denied', 'covered child chain denied immediately');
      const page = await b.readPage('child-msg-1', 10, null, 65536);
      assert.equal(page.outcome, 'inaccessible', 'covered readPage returns inaccessible immediately');

      // Covered child cannot be reparented to escape an active barrier
      assert.throws(
        () => k1.barriers!.declareCoverage(scope, 'other-parent', 'child-msg-1'),
        /covered child cannot be reparented/,
      );

      // Barrier denial beats v2 lifecycle reasons (reason === undefined) AND v1 reads!
      await assert.rejects(
        () => g.readRecord(PRIVATE_VIEW, 'hunk:file.ts'),
        (error: unknown) => error instanceof StorageDeniedError && error.reason === undefined,
        'private barrier denies generation reads with reason undefined',
      );
      await assert.rejects(
        () => v2.readPinned(v2Pin, PRIVATE_VIEW, 'hunk:file.ts'),
        (error: unknown) => error instanceof StorageDeniedError && error.reason === undefined,
        'barrier denial beats v2 pin lifecycle with reason undefined',
      );
      await assert.rejects(
        () => v1.readPinned(v1Pin, PRIVATE_VIEW, 'hunk:file.ts'),
        (error: unknown) => error instanceof StorageDeniedError && error.reason === undefined,
        'barrier denial beats v1 pin lifecycle with reason undefined',
      );

      // Now execute physical private disposal (removes ordinary payload + private generations + scrubs WAL & temp files).
      // The ancestor/sibling chains are not in the intent-derived seal, so the
      // widened plan is recorded explicitly at creation.
      const job = k1.purge!.createPurgeJob(scope, 'private-unregister-1', PRIVATE_VIEW, 'private', null, false, {
        targetViews: [PRIVATE_VIEW],
        targetChains: ['parent-thread', 'child-msg-1'],
      });
      assert.equal(job.state, 'pending');

      // Temporarily clear barrier check for purge execution (or execute via privileged purge)
      const outcome = await k1.purge!.executePhysicalDisposal({
        scope,
        intentId: 'private-unregister-1',
        moduleId: 'engram-live',
        storeIncarnation: incarnation,
        targetViews: [PRIVATE_VIEW],
        targetChains: ['parent-thread', 'child-msg-1'],
        privacy: 'private',
        generations: k1.generations!,
        backend: k1.backend,
        ctx: {
          moduleId: 'engram-live',
          scope,
          storeIncarnation: incarnation,
          requiredOperation: 'maintain',
          fence: null,
          descriptorDigest: generationDescriptorDigest(PRIVATE_DESCRIPTOR),
          descriptor: PRIVATE_DESCRIPTOR,
          kernelClock: clock,
          assertCommitAuthority: async () => undefined,
        },
      });
      assert.equal(outcome.state, 'complete');
      assert.equal(outcome.payloadDisposition, 'erased');

      // Clear barrier to inspect post-disposal recovery & pin state
      k1.barriers!.clearBarrier(scope, 'parent-thread');

      // Recovery on private-purged predecessor returns 'private-disposed' (Rule 2.4)
      const recovered = await g.rebase(predHandle);
      assert.equal(recovered.outcome, 'retired-unavailable');
      assert.equal(recovered.retiredReason, 'private-disposed');

      // Mandatory/view purge overrode live pins -> v1 & v2 pins now report 'not-retained'
      await expectReason(() => v1.readPinned(v1Pin, PRIVATE_VIEW, 'hunk:file.ts'), 'not-retained', 'v1 reports not-retained after private purge');
      await expectReason(() => v2.readPinned(v2Pin, PRIVATE_VIEW, 'hunk:file.ts'), 'not-retained', 'v2 reports not-retained after private purge');
    } finally {
      k1.close();
    }

    // Raw disk forensic scan across database, WAL, SHM and temporary files: ZERO sensitive bytes or private view name!
    const payloadHits = directoryContainsBytes(dir, SECRET_PAYLOAD);
    assert.deepEqual(payloadHits, [], `physical disposal left payload bytes in: ${payloadHits.join(', ')}`);
    const viewNameHits = directoryContainsBytes(dir, PRIVATE_VIEW);
    assert.deepEqual(viewNameHits, [], `physical disposal left private view name in: ${viewNameHits.join(', ')}`);
    assert.equal(
      readdirSync(dir).some((f) => f.includes('tmp-scratch')),
      false,
      'registered temporary file must be scrubbed and removed',
    );

    rmSync(dir, { recursive: true, force: true });
  }, 60_000);

  it('terminal progress compaction keeps the idempotence receipts and bounds durable progress across restart and replay', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-s3-m12-'));
    const path = join(dir, 'm12-compaction.db');
    const incarnation = 's3-m12-inc-1';
    const scope = { tenantId: 't-m12', workspaceId: 'w-m12' };

    const k1 = createSqliteKernel({
      path,
      moduleId: 'engram-live',
      incarnation,
      cursorSecret: 's3-m12-secret',
      durable: { journal: true, fences: true, generations: true, lifecycle: true },
    });
    try {
      // Prolonged flow: 150 completed terminal operations + 3 in-flight pending operations
      for (let i = 1; i <= 150; i++) {
        const opKey = `op-term-${String(i).padStart(4, '0')}`;
        k1.purge!.recordProgress(scope, {
          operationKey: opKey,
          status: 'terminal',
          cursor: String(i),
          idempotencyReceipt: {
            operationKey: opKey,
            inputDigest: `digest-${i}`,
            resultReceipt: `receipt-${i}`,
          },
        });
      }
      for (let i = 1; i <= 3; i++) {
        k1.purge!.recordProgress(scope, {
          operationKey: `op-pending-${i}`,
          status: 'pending',
          cursor: `p-${i}`,
        });
      }

      // Compact terminal progress to keep at most 10 terminal rows while retaining ALL 150 idempotence receipts
      const compacted = k1.purge!.compactTerminalProgress(scope, { maxRetainedTerminal: 10 });
      assert.equal(compacted.removedTerminal, 140, 'compaction pruned 140 excess terminal progress rows');
      assert.equal(compacted.retainedTerminal, 10, 'at most 10 terminal progress rows remain');
      assert.equal(compacted.retainedActive, 3, 'all 3 pending progress rows are preserved');
      assert.equal(compacted.retainedReceipts, 150, 'all 150 idempotence receipts are retained');
    } finally {
      k1.close();
    }

    // Reopen and verify bounds, pending recovery, and idempotence replay across restart!
    const k2 = createSqliteKernel({
      path,
      moduleId: 'engram-live',
      incarnation,
      cursorSecret: 's3-m12-secret',
      durable: { journal: true, fences: true, generations: true, lifecycle: true },
    });
    try {
      const pending = k2.purge!.listPendingProgress(scope);
      assert.deepEqual(
        pending.map((p) => p.operationKey).sort(),
        ['op-pending-1', 'op-pending-2', 'op-pending-3'],
        'no pending work is skipped across restart after compaction',
      );

      // Replaying compacted operation #1 hits its retained idempotence receipt and rejects divergent input
      const receipt1 = k2.purge!.findIdempotenceReceipt(scope, 'op-term-0001');
      assert.ok(receipt1, 'compacted operation #1 idempotence receipt survives restart');
      assert.equal(receipt1.inputDigest, 'digest-1');
      assert.equal(receipt1.resultReceipt, 'receipt-1');

      const replaySame = k2.purge!.recordProgress(scope, {
        operationKey: 'op-term-0001',
        status: 'terminal',
        cursor: '1',
        idempotencyReceipt: {
          operationKey: 'op-term-0001',
          inputDigest: 'digest-1',
          resultReceipt: 'receipt-1',
        },
      });
      assert.equal(replaySame.replayed, true, 'identical replay returns retained receipt without duplicating work');

      await expectCode(
        () =>
          k2.purge!.recordProgress(scope, {
            operationKey: 'op-term-0001',
            status: 'terminal',
            cursor: '1',
            idempotencyReceipt: {
              operationKey: 'op-term-0001',
              inputDigest: 'DIVERGENT-DIGEST',
              resultReceipt: 'receipt-evil',
            },
          }),
        'idempotency-conflict',
        'divergent replay against compacted receipt must conflict',
      );

      // Total durable progress count remains bounded
      const stats = k2.purge!.progressStats(scope);
      assert.equal(stats.terminalCount, 10);
      assert.equal(stats.activeCount, 3);
      assert.equal(stats.receiptCount, 150);
    } finally {
      k2.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it('bootstrap upgrade drift and interrupted migration reconcile the actual schema', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-s3-mig-'));
    const assets = loadSqliteAssets();
    assert.ok(assets.length >= 2, 'SQLite manifest must declare 001-generations and 002-lifecycle');

    // 1. Bootstrap from empty database
    const bootPath = join(dir, 'bootstrap.db');
    const e1 = openSqliteEngine({ path: bootPath, moduleId: 'engram-live' });
    try {
      const applied = applySqliteMigrations(e1, assets);
      assert.equal(applied.length, assets.length);
      verifySqliteInstallation(e1, assets);

      // Re-running is an idempotent no-op
      assert.deepEqual(applySqliteMigrations(e1, assets), []);
    } finally {
      e1.close();
    }

    // 2. Upgrade from v1-only database -> v2 preserving existing data
    const upgradePath = join(dir, 'upgrade.db');
    const e2 = openSqliteEngine({ path: upgradePath, moduleId: 'engram-live' });
    try {
      const v1Only = assets.slice(0, 1);
      applySqliteMigrations(e2, v1Only);
      verifySqliteInstallation(e2, v1Only);
      e2.db
        .prepare("INSERT INTO cm_gen_views(scope_key, view_name, generation, version, metadata, frontier_json) VALUES('s', 'v', 'g1', 1, 'm', '{}')")
        .run();
      const upgraded = applySqliteMigrations(e2, assets);
      assert.equal(upgraded.length, assets.length - 1);
      verifySqliteInstallation(e2, assets);
      const preserved = e2.db.prepare("SELECT generation FROM cm_gen_views WHERE scope_key = 's' AND view_name = 'v'").get() as {
        generation: string;
      };
      assert.equal(preserved.generation, 'g1', 'upgrade preserves existing v1 rows');
    } finally {
      e2.close();
    }

    // 3. Schema drift detection (out-of-band index drop)
    const driftPath = join(dir, 'drift.db');
    const e3 = openSqliteEngine({ path: driftPath, moduleId: 'engram-live' });
    try {
      applySqliteMigrations(e3, assets);
      e3.db.exec('DROP INDEX idx_cm_gen_deltas_view_ver');
      assert.throws(
        () => verifySqliteInstallation(e3, assets),
        SqliteSchemaDriftError,
        'out-of-band schema drift must throw SqliteSchemaDriftError',
      );
    } finally {
      e3.close();
    }

    // 4. Interrupted migration reconciliation (pending receipt left from interrupted run)
    const interruptedPath = join(dir, 'interrupted.db');
    const e4 = openSqliteEngine({ path: interruptedPath, moduleId: 'engram-live' });
    try {
      applySqliteMigrations(e4, assets.slice(0, 1));
      // Simulate an interrupted v2 migration: receipt row stuck in 'pending' before completion
      const v2 = assets[1]!;
      e4.db
        .prepare(
          `INSERT INTO cm_sqlite_migrations(
             id, asset_order, from_version, to_version, checksum, applied_checksum,
             schema_fingerprint, status, applied_at
           ) VALUES(?, ?, ?, ?, ?, ?, '', 'pending', '2026-12-16T00:00:00.000Z')`,
        )
        .run(v2.id, v2.order, v2.fromVersion, v2.toVersion, v2.checksum, v2.checksum);

      // Reconcile and complete migration cleanly
      const reconciled = applySqliteMigrations(e4, assets);
      assert.equal(reconciled.length, assets.length - 1);
      assert.equal(reconciled[0]!.id, v2.id);
      verifySqliteInstallation(e4, assets);
    } finally {
      e4.close();
    }

    // 5. MAJOR 3: Malformed pre-existing object accepted by CREATE IF NOT EXISTS must fail bootstrap & interrupted upgrade
    const malformedBootPath = join(dir, 'malformed-boot.db');
    const e5 = openSqliteEngine({ path: malformedBootPath, moduleId: 'engram-live' });
    try {
      e5.db.exec('CREATE TABLE cm_gen_views (scope_key TEXT NOT NULL, view_name TEXT NOT NULL, PRIMARY KEY (scope_key, view_name));');
      assert.throws(
        () => applySqliteMigrations(e5, assets),
        SqliteSchemaDriftError,
        'malformed pre-existing table during bootstrap must fail against canonical schema',
      );
      const completeRows = e5.db
        .prepare("SELECT id FROM cm_sqlite_migrations WHERE status = 'complete'")
        .all() as unknown as readonly { id: string }[];
      assert.equal(completeRows.length, 0, 'failed bootstrap must not record completion');
    } finally {
      e5.close();
    }

    const malformedPendingPath = join(dir, 'malformed-pending.db');
    const e6 = openSqliteEngine({ path: malformedPendingPath, moduleId: 'engram-live' });
    try {
      applySqliteMigrations(e6, assets.slice(0, 1));
      const v2 = assets[1]!;
      e6.db.exec('CREATE TABLE cm_purge_jobs (scope_key TEXT NOT NULL, intent_id TEXT NOT NULL PRIMARY KEY);');
      e6.db
        .prepare(
          `INSERT INTO cm_sqlite_migrations(
             id, asset_order, from_version, to_version, checksum, applied_checksum,
             schema_fingerprint, status, applied_at
           ) VALUES(?, ?, ?, ?, ?, ?, '', 'pending', '2026-12-16T00:00:00.000Z')`,
        )
        .run(v2.id, v2.order, v2.fromVersion, v2.toVersion, v2.checksum, v2.checksum);

      assert.throws(
        () => applySqliteMigrations(e6, assets),
        SqliteSchemaDriftError,
        'malformed pre-existing table during interrupted upgrade must fail against canonical schema',
      );
      const v2Row = e6.db
        .prepare('SELECT status FROM cm_sqlite_migrations WHERE id = ?')
        .get(v2.id) as { status: string } | undefined;
      assert.notEqual(v2Row?.status, 'complete', 'failed interrupted upgrade must not record complete');
    } finally {
      e6.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  // GL4-FIX1 F2: a legacy (0.30.21) database upgrades forward through 003; 001 stays byte-identical.
  it('upgrades a legacy database through 003 dropping cm_gen_private_keys and scrubbing key bytes', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-s3-f2-legacy-'));
    const assets = loadSqliteAssets();
    assert.ok(assets.length >= 3, 'manifest must declare the forward 003 drop asset');
    assert.match(assets[2]!.file, /^003-/);
    const marker = 'abcdef0123456789'.repeat(4);

    const legacyPath = join(dir, 'legacy.db');
    const e1 = openSqliteEngine({ path: legacyPath, moduleId: 'engram-live' });
    try {
      applySqliteMigrations(e1, assets.slice(0, 2));
      verifySqliteInstallation(e1, assets.slice(0, 2));
      e1.db
        .prepare('INSERT INTO cm_gen_private_keys(scope_key, view_ref, key_hex) VALUES(?, ?, ?)')
        .run('legacy-scope', 'legacy-view-ref', marker);
    } finally {
      e1.close();
    }

    const e2 = openSqliteEngine({ path: legacyPath, moduleId: 'engram-live' });
    try {
      const applied = applySqliteMigrations(e2, assets);
      assert.equal(applied.length, assets.length - 2, 'only the forward drop asset applies to a legacy database');
      verifySqliteInstallation(e2, assets);
      const tables = e2.db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'cm_gen_private_keys'")
        .all() as unknown as readonly { name: string }[];
      assert.equal(tables.length, 0, 'legacy raw-key table must be dropped by the forward migration');
      const version = e2.db.prepare("SELECT value FROM cm_meta WHERE key = 'schema_version'").get() as { value: string };
      assert.equal(version.value, String(assets.at(-1)!.toVersion), 'schema version bumped by the forward migration');
      // GL4-FIX2 F1: the migration itself scrubs the WAL and the database file; the
      // bytes are checked with the upgraded store still open and no manual checkpoint.
      assert.deepEqual(
        directoryContainsBytes(dir, marker),
        [],
        'forward migration must remove legacy key bytes from DB and WAL while the store stays open',
      );
    } finally {
      e2.close();
    }
    assert.deepEqual(directoryContainsBytes(dir, marker), [], 'no legacy key bytes survive in DB or WAL after upgrade');
    rmSync(dir, { recursive: true, force: true });
  }, 60_000);

  // GL4-FIX2 F1: opening a GL2-seeded database through the kernel scrubs the legacy key
  // bytes from the database and WAL while the upgraded store keeps running.
  it('scrubs legacy key bytes while a kernel-open GL2 database stays open', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-s3-f1-kernel-'));
    const path = join(dir, 'kernel-upgrade.db');
    const assets = loadSqliteAssets();
    const marker = 'feedfacecafebeef'.repeat(4);

    const seed = openSqliteEngine({ path, moduleId: 'engram-live' });
    try {
      applySqliteMigrations(seed, assets.slice(0, 2));
      seed.db
        .prepare('INSERT INTO cm_gen_private_keys(scope_key, view_ref, key_hex) VALUES(?, ?, ?)')
        .run('gl2-scope', 'gl2-view-ref', marker);
    } finally {
      seed.close();
    }

    const kernel = createSqliteKernel({
      path,
      moduleId: 'engram-live',
      incarnation: 's3-f1-kernel',
      cursorSecret: 's3-f1-secret',
      durable: { lifecycle: true },
    });
    try {
      const tables = kernel.engine.db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'cm_gen_private_keys'")
        .all() as unknown as readonly { name: string }[];
      assert.equal(tables.length, 0, 'kernel open must apply the forward 003 drop');
      assert.deepEqual(
        directoryContainsBytes(dir, marker),
        [],
        'kernel open must remove legacy key bytes from DB and WAL while the store stays open',
      );
    } finally {
      kernel.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  // GL4-FIX1 F9: temp_store/secure_delete are set by the engine before any migration or bootstrap DDL.
  it('applies temp_store MEMORY and secure_delete ON at engine open before migrations run', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-s3-f9-'));
    const engine = openSqliteEngine({ path: join(dir, 'f9.db'), moduleId: 'engram-live' });
    try {
      const pragmaValue = (name: string): string => {
        const row = engine.db.prepare(`PRAGMA ${name}`).get() as Record<string, unknown>;
        return String(row[name] ?? Object.values(row)[0]);
      };
      assert.equal(pragmaValue('temp_store'), '2', 'temp_store must be MEMORY (2) from the first statement');
      assert.equal(pragmaValue('secure_delete'), '1', 'secure_delete must be ON (1) from the first statement');
      const migrations = engine.db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('cm_sqlite_migrations', 'cm_gen_views')")
        .all() as unknown as readonly { name: string }[];
      assert.equal(migrations.length, 0, 'pragmas are already effective before any migration/bootstrap table exists');
    } finally {
      engine.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  // SPEC_L3A §16.1 S3 obligation: v1 reason cases re-run on the hardened backend separately from v2
  it('re-runs v1 leased-snapshot reason cases separately from v2 on the hardened S3 SQLite backend', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-s3-v1-hardened-'));
    const path = join(dir, 'v1-hardened.db');
    const incarnation = 's3-v1-inc-1';
    const scope = { tenantId: 't-v1', workspaceId: 'w-v1' };
    const grant = liveGrant({ token: 'g-v1-hardened', scope });
    let nowMs = Date.parse('2026-12-16T06:00:00.000Z');
    const clock = () => new Date(nowMs).toISOString();

    const kernel = createSqliteKernel({
      path,
      moduleId: 'engram-live',
      incarnation,
      cursorSecret: 's3-v1-secret',
      now: clock,
      durable: { journal: true, fences: true, generations: true, lifecycle: true },
    });
    try {
      const b = kernel.bindNew(grant) as unknown as ScopedRuntime;
      const g = b.generationsExact(GEN_V1_CLAIM);
      const v1 = b.leasedSnapshotsV1(LEASE_V1_CLAIM);

      const h1 = await g.begin('v1-only');
      await g.stage(h1, { records: { a: '1' } });
      await g.sealStep(h1, 10);
      await g.publish(h1, { metadata: 'G1' });

      const pRelease = await v1.pin(['v1-only'], 60_000);
      const pExpire = await v1.pin(['v1-only'], 10_000);
      const pDisposed = await v1.pin(['v1-only'], 60_000);
      assert.equal(await v1.readPinned(pRelease, 'v1-only', 'a'), '1');

      // 1. Released reason
      await v1.release(pRelease);
      await expectReason(() => v1.readPinned(pRelease, 'v1-only', 'a'), 'released', 'hardened v1 released reason');

      // 2. Expired reason (kernel clock)
      nowMs += 10_000;
      await expectReason(() => v1.readPinned(pExpire, 'v1-only', 'a'), 'expired', 'hardened v1 expired reason');

      // 3. Not-retained reason after mandatory disposal overrides live pin
      const h2 = await g.begin('v1-only');
      await g.stage(h2, { records: { a: '2' } });
      await g.sealStep(h2, 10);
      await g.publish(h2, { metadata: 'G2' });
      await kernel.generations!.disposeGenerationsMandatory(
        {
          moduleId: 'engram-live',
          scope,
          storeIncarnation: incarnation,
          requiredOperation: 'maintain',
          fence: null,
          descriptorDigest: null,
          kernelClock: clock,
          assertCommitAuthority: async () => undefined,
        },
        'v1-only',
      );
      await expectReason(() => v1.readPinned(pDisposed, 'v1-only', 'a'), 'not-retained', 'hardened v1 not-retained reason');

      // 4. Revoked grant beats v1 reasons (denied with reason === undefined)
      kernel.revoke(grant.token);
      await assert.rejects(
        () => v1.readPinned(pRelease, 'v1-only', 'a'),
        (error: unknown) => error instanceof StorageDeniedError && error.reason === undefined,
        'revoked authorization beats v1 released reason',
      );
    } finally {
      kernel.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it('rejects unsupported atomic-unit effects before mutation and persists supported relationships barriers and purgeIntents atomically across rollback and reopen', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-s3-atomic-effects-'));
    const noLifecyclePath = join(dir, 'no-lifecycle.db');
    const fullPath = join(dir, 'with-lifecycle.db');
    const incarnation = 's3-atomic-inc-1';
    const scope = { tenantId: 't-ae', workspaceId: 'w-ae' };
    const grant = liveGrant({ token: 'g-ae', scope, principalId: 'writer-ae' });

    // 1. Without lifecycle enabled, journal prepare hook must NOT allow relationships/barriers/purgeIntents
    const kNoLife = createSqliteKernel({
      path: noLifecyclePath,
      moduleId: 'engram-live',
      incarnation,
      cursorSecret: 's3-ae-secret',
      durable: { journal: true, fences: true },
    });
    try {
      const bound = kNoLife.bindNew(grant) as unknown as ScopedRuntime & {
        journalRead(consumer: string, after: number, limit: number): Promise<{ watermark: number }>;
      };
      for (const [label, patch] of [
        ['barriers', { barriers: [{ boundary: 'b-unsup', reason: 'r' }] }],
        ['relationships', { relationships: [{ kind: 'add' as const, relation: 'coverage-parent-v1', from: 'p', to: 'c' }] }],
        ['purgeIntents', { purgeIntents: [{ intentId: 'pi-unsup', target: 'p', authorizedBy: grant.principalId }] }],
      ] as const) {
        await expectCode(
          () =>
            bound.commitAtomic({
              guards: [],
              records: [],
              appends: [
                {
                  chainId: `unsup-${label}`,
                  record: { id: 'u1', bytes: '{}', hash: `h-${label}` },
                  expectation: { kind: 'absent', allocation: '0' },
                },
              ],
              updates: [],
              relationships: [],
              barriers: [],
              purgeIntents: [],
              indexWrites: [],
              ...patch,
            }),
          'unsupported-profile',
          `unsupported ${label} must be rejected before mutation`,
        );
        assert.equal(await bound.readHead(`unsup-${label}`), null, `${label} rejection must not publish chain`);
        assert.equal((await bound.journalRead('c-ae', 0, 10)).watermark, 0, `${label} rejection must not emit journal event`);
      }
    } finally {
      kNoLife.close();
    }

    // 2. With lifecycle enabled, commitAtomic persists relationships, barriers and purgeIntents atomically with scope & journal
    const k1 = createSqliteKernel({
      path: fullPath,
      moduleId: 'engram-live',
      incarnation,
      cursorSecret: 's3-ae-secret',
      durable: { journal: true, fences: true, lifecycle: true },
    });
    try {
      const bound = k1.bindNew(grant) as unknown as ScopedRuntime & {
        journalRead(consumer: string, after: number, limit: number): Promise<{ watermark: number }>;
      };

      // Unsupported coverage removal must be rejected before any scope/journal mutation
      await expectCode(
        () =>
          bound.commitAtomic({
            guards: [],
            records: [],
            appends: [
              {
                chainId: 'bad-rel-chain',
                record: { id: 'br1', bytes: '{}', hash: 'h-br1' },
                expectation: { kind: 'absent', allocation: '0' },
              },
            ],
            updates: [],
            relationships: [{ kind: 'remove', relation: 'coverage-parent-v1', from: 'p', to: 'c' }],
            barriers: [],
            purgeIntents: [],
            indexWrites: [],
          }),
        'invalid-command',
        'coverage removal must be rejected before mutation',
      );
      assert.equal(await bound.readHead('bad-rel-chain'), null);
      assert.equal((await bound.journalRead('c-ae', 0, 10)).watermark, 0);

      // Atomic commit containing appends + coverage relationship + barrier + purgeIntent
      await bound.commitAtomic({
        guards: [],
        records: [{ key: 'rec-ae', bytes: { format: 'utf8', data: 'val' }, contentHash: 'h-rec-ae' }],
        appends: [
          {
            chainId: 'ae-parent',
            record: { id: 'p1', bytes: '{"p":1}', hash: 'h-p1' },
            expectation: { kind: 'absent', allocation: '0' },
          },
          {
            chainId: 'ae-child',
            record: { id: 'c1', bytes: '{"c":1}', hash: 'h-c1' },
            expectation: { kind: 'absent', allocation: '0' },
          },
        ],
        updates: [],
        relationships: [{ kind: 'add', relation: 'coverage-parent-v1', from: 'ae-parent', to: 'ae-child' }],
        barriers: [{ boundary: 'ae-parent', reason: 'atomic-tombstone' }],
        purgeIntents: [{ intentId: 'ae-intent-1', target: 'ae-parent', authorizedBy: grant.principalId }],
        indexWrites: [],
      });

      await expectCode(() => bound.readHead('ae-child'), 'denied', 'covered child denied immediately after atomic commit');
      const job = k1.purge!.inspectPurgeJob(scope, 'ae-intent-1');
      assert.ok(job, 'purge intent persisted atomically');
      assert.equal(job.state, 'pending');
      assert.equal(job.target, 'ae-parent');
      assert.equal((await bound.journalRead('c-ae', 0, 10)).watermark, 1);

      // Rollback test: trigger SQLite abort on cm_journal_events -> scope content, barrier, coverage, and purge job MUST ALL roll back
      k1.engine.db.exec(
        "CREATE TRIGGER s3_ae_abort_journal BEFORE INSERT ON cm_journal_events BEGIN SELECT RAISE(ABORT, 'ae injected rollback'); END",
      );
      try {
        await assert.rejects(
          () =>
            bound.commitAtomic({
              guards: [],
              records: [{ key: 'rec-rb', bytes: { format: 'utf8', data: 'rb' }, contentHash: 'h-rb' }],
              appends: [
                {
                  chainId: 'ae-rb-parent',
                  record: { id: 'rbp1', bytes: '{}', hash: 'h-rbp1' },
                  expectation: { kind: 'absent', allocation: '0' },
                },
                {
                  chainId: 'ae-rb-child',
                  record: { id: 'rbc1', bytes: '{}', hash: 'h-rbc1' },
                  expectation: { kind: 'absent', allocation: '0' },
                },
              ],
              updates: [],
              relationships: [{ kind: 'add', relation: 'coverage-parent-v1', from: 'ae-rb-parent', to: 'ae-rb-child' }],
              barriers: [{ boundary: 'ae-rb-parent', reason: 'rb-barrier' }],
              purgeIntents: [{ intentId: 'ae-intent-rb', target: 'ae-rb-parent', authorizedBy: grant.principalId }],
              indexWrites: [],
            }),
          /ae injected rollback/,
        );
      } finally {
        k1.engine.db.exec('DROP TRIGGER s3_ae_abort_journal');
      }

      assert.equal(await bound.readHead('ae-rb-parent'), null, 'rolled-back chain stays absent');
      assert.equal(await bound.readRecord('rec-rb'), null, 'rolled-back record stays absent');
      assert.equal(k1.barriers!.isAccessible(scope, 'ae-rb-parent'), true, 'rolled-back barrier stays absent');
      assert.equal(k1.barriers!.isAccessible(scope, 'ae-rb-child'), true, 'rolled-back coverage stays absent');
      assert.equal(k1.purge!.inspectPurgeJob(scope, 'ae-intent-rb'), null, 'rolled-back purge intent stays absent');
      assert.equal((await bound.journalRead('c-ae', 0, 10)).watermark, 1, 'rolled-back journal stays at 1');
    } finally {
      k1.close();
    }

    // Reopen: committed effects survive, rolled-back effects stay absent
    const k2 = createSqliteKernel({
      path: fullPath,
      moduleId: 'engram-live',
      incarnation,
      cursorSecret: 's3-ae-secret',
      durable: { journal: true, fences: true, lifecycle: true },
    });
    try {
      const bound2 = k2.bindNew(grant) as unknown as ScopedRuntime & {
        journalRead(consumer: string, after: number, limit: number): Promise<{ watermark: number }>;
      };
      await expectCode(() => bound2.readHead('ae-child'), 'denied', 'barrier + coverage survive reopen');
      assert.equal(k2.purge!.inspectPurgeJob(scope, 'ae-intent-1')?.state, 'pending', 'purge job survives reopen');
      assert.equal(await bound2.readHead('ae-rb-parent'), null, 'rolled-back chain absent after reopen');
      assert.equal(k2.purge!.inspectPurgeJob(scope, 'ae-intent-rb'), null, 'rolled-back purge job absent after reopen');
      assert.equal((await bound2.journalRead('c-ae', 0, 10)).watermark, 1);
    } finally {
      k2.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it('filters resync snapshots by current coverage on every page, binds snapshots to consumer/owner/incarnation, and erases snapshot payloads on physical disposal', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-s3-snap-filter-'));
    const path = join(dir, 'snap-filter.db');
    const incarnation = 's3-snap-inc-1';
    const scope = { tenantId: 't-snap', workspaceId: 'w-snap' };
    const grantOwner = liveGrant({ token: 'g-snap-owner', scope, principalId: 'snap-owner' });
    const grantOther = liveGrant({ token: 'g-snap-other', scope, principalId: 'snap-other' });
    const clock = () => '2026-12-16T09:00:00.000Z';
    const SECRET_SNAP = 'SECRET-SNAPSHOT-PAYLOAD-SHOULD-BE-DISPOSED-999111';

    const k1 = createSqliteKernel({
      path,
      moduleId: 'engram-live',
      incarnation,
      cursorSecret: 's3-snap-secret',
      now: clock,
      durable: { journal: true, fences: true, lifecycle: true },
    });
    try {
      const bOwner = k1.bindNew(grantOwner) as unknown as ScopedRuntime & {
        journalFence(): Promise<unknown>;
        journalResync(consumer: string, fence: unknown): Promise<{ snapshotRoot: string; journalSeq: number }>;
        snapshotRead(root: string, after: number, limit: number, consumer: string): Promise<{ rows: { kind: string; key: string }[]; next: number | null }>;
      };
      const bOther = k1.bindNew(grantOther) as unknown as typeof bOwner;
      const fence = await bOwner.journalFence();

      await bOwner.appendChain('snap-covered-before', { id: '1', bytes: '{"a":1}', hash: 'h1' }, { kind: 'absent', allocation: '0' });
      await bOwner.appendChain('snap-covered-after', { id: '2', bytes: '{"a":2}', hash: 'h2' }, { kind: 'absent', allocation: '0' });
      await bOwner.appendChain('snap-visible', { id: '3', bytes: '{"a":3}', hash: 'h3' }, { kind: 'absent', allocation: '0' });
      await bOwner.appendChain('snap-secret-purge', { id: '4', bytes: SECRET_SNAP, hash: 'h4' }, { kind: 'absent', allocation: '0' });

      // Barrier active BEFORE resync excludes snap-covered-before from snapshot capture
      k1.barriers!.activateBarrier(scope, 'snap-covered-before', 'pre-resync');
      const snap = await bOwner.journalResync('c-snap-auth', fence);

      // Activate barrier AFTER resync -> page 2+ must NOT return snap-covered-after!
      k1.barriers!.activateBarrier(scope, 'snap-covered-after', 'post-resync');

      const seenKeys: string[] = [];
      let after: number | null = 0;
      while (after !== null) {
        const page = await bOwner.snapshotRead(snap.snapshotRoot, after, 1, 'c-snap-auth');
        for (const row of page.rows) seenKeys.push(row.key);
        after = page.next;
      }
      assert.ok(!seenKeys.includes('snap-covered-before'), 'pre-resync covered chain excluded from snapshot');
      assert.ok(!seenKeys.includes('snap-covered-after'), 'post-resync barrier-covered chain excluded from snapshot pages');
      assert.ok(seenKeys.includes('snap-visible'), 'accessible chain returned');

      // Foreign principal cannot read owner snapshot
      await expectCode(
        () => bOther.snapshotRead(snap.snapshotRoot, 0, 10, 'c-snap-auth'),
        'denied',
        'foreign principal cannot read another owner snapshot',
      );
      // Wrong incarnation cannot read snapshot
      await expectCode(
        () => Promise.resolve().then(() => k1.journal!.snapshotRead(scope, snap.snapshotRoot, 0, 10, 'snap-owner', 'wrong-incarnation', 'c-snap-auth')),
        'invalid-command',
        'snapshot read must reject mismatched incarnation',
      );

      // Direct store access must not bypass the facade binding: owner, incarnation and consumer are mandatory
      const directRead = k1.journal!.snapshotRead.bind(k1.journal!) as (...args: unknown[]) => unknown;
      await expectCode(
        () => directRead(scope, snap.snapshotRoot, 0, 10),
        'invalid-command',
        'direct snapshotRead without binding must be refused',
      );
      await expectCode(
        () => directRead(scope, snap.snapshotRoot, 0, 10, 'snap-owner', incarnation),
        'invalid-command',
        'direct snapshotRead without consumer must be refused',
      );
      await expectCode(
        () => directRead(scope, snap.snapshotRoot, 0, 10, 'snap-owner', incarnation, 'other-consumer'),
        'denied',
        'direct snapshotRead with foreign consumer must be refused',
      );
      await expectCode(
        () => directRead(scope, snap.snapshotRoot, 0, 10, 'snap-other', incarnation, 'c-snap-auth'),
        'denied',
        'direct snapshotRead with foreign owner must be refused',
      );
      const directPage = k1.journal!.snapshotRead(scope, snap.snapshotRoot, 0, 10, 'snap-owner', incarnation, 'c-snap-auth');
      assert.ok(directPage.rows.length > 0, 'fully bound direct snapshotRead succeeds');

      // Physical disposal erases SECRET_SNAP from both cm_scopes and cm_journal_snapshots!
      k1.purge!.createPurgeJob(scope, 'purge-snap-secret', 'snap-secret-purge', 'private');
      const outcome = await k1.purge!.executePhysicalDisposal({
        scope,
        intentId: 'purge-snap-secret',
        moduleId: 'engram-live',
        storeIncarnation: incarnation,
        targetViews: [],
        targetChains: ['snap-secret-purge'],
        privacy: 'private',
        backend: k1.backend,
        ctx: {
          moduleId: 'engram-live',
          scope,
          storeIncarnation: incarnation,
          requiredOperation: 'maintain',
          fence: null,
          descriptorDigest: null,
          kernelClock: clock,
          assertCommitAuthority: async () => undefined,
        },
      });
      assert.equal(outcome.state, 'complete');
    } finally {
      k1.close();
    }

    const hits = directoryContainsBytes(dir, SECRET_SNAP);
    assert.deepEqual(hits, [], `disposed payload must not survive in snapshot rows or WAL: ${hits.join(', ')}`);
    rmSync(dir, { recursive: true, force: true });
  }, 60_000);

  it('enforces immutable disposal plans, verifies authority and holds at execution/completion, requires evidence, and propagates temp-file failures', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-s3-purge-plan-'));
    const path = join(dir, 'purge-plan.db');
    const incarnation = 's3-purge-plan-inc-1';
    const scope = { tenantId: 't-pp', workspaceId: 'w-pp' };
    const grant = liveGrant({ token: 'g-pp', scope });
    const clock = () => '2026-12-16T09:30:00.000Z';

    const k = createSqliteKernel({
      path,
      moduleId: 'engram-live',
      incarnation,
      cursorSecret: 's3-pp-secret',
      now: clock,
      durable: { journal: true, fences: true, generations: true, lifecycle: true },
    });
    const lockedSubdir = join(dir, 'locked-temp');
    mkdirSync(lockedSubdir);
    try {
      const b = k.bindNew(grant) as unknown as ScopedRuntime;
      await b.appendChain('real-chain-1', { id: 'rc1', bytes: '{"s":"v1"}', hash: 'hrc1' }, { kind: 'absent', allocation: '0' });
      await b.appendChain('real-chain-2', { id: 'rc2', bytes: 'PRIVATE-TEMP-SECRET-123', hash: 'hrc2' }, { kind: 'absent', allocation: '0' });

      const makeCtx = (assertAuth: () => Promise<void> = async () => undefined) => ({
        moduleId: 'engram-live' as const,
        scope,
        storeIncarnation: incarnation,
        requiredOperation: 'maintain' as const,
        fence: null,
        descriptorDigest: null,
        kernelClock: clock,
        assertCommitAuthority: assertAuth,
      });

      // 1. Empty target lists must NOT produce an erased outcome
      k.purge!.createPurgeJob(scope, 'job-empty', 'real-chain-1', 'committed');
      await expectCode(
        () =>
          k.purge!.executePhysicalDisposal({
            scope,
            intentId: 'job-empty',
            moduleId: 'engram-live',
            storeIncarnation: incarnation,
            targetViews: [],
            targetChains: [],
            privacy: 'committed',
            backend: k.backend,
            ctx: makeCtx(),
          }),
        'invalid-command',
        'empty target lists must be refused, never marked erased',
      );
      assert.notEqual(k.purge!.inspectPurgeJob(scope, 'job-empty')?.payloadDisposition, 'erased');

      // 2. Nonexistent target produces failed disposition (not erased) when zero payloads existed
      k.purge!.createPurgeJob(scope, 'job-ghost', 'ghost-chain', 'committed');
      const ghostOutcome = await k.purge!.executePhysicalDisposal({
        scope,
        intentId: 'job-ghost',
        moduleId: 'engram-live',
        storeIncarnation: incarnation,
        targetViews: [],
        targetChains: ['ghost-chain'],
        privacy: 'committed',
        backend: k.backend,
        ctx: makeCtx(),
      });
      assert.equal(ghostOutcome.state, 'failed');
      assert.equal(ghostOutcome.payloadDisposition, 'failed');
      assert.equal(ghostOutcome.outcomeId, null);

      // 3. Immutable disposal plan rejects divergent retries (privacy or target mismatch)
      k.purge!.createPurgeJob(scope, 'job-sealed', 'real-chain-1', 'committed');
      await expectCode(
        () =>
          k.purge!.executePhysicalDisposal({
            scope,
            intentId: 'job-sealed',
            moduleId: 'engram-live',
            storeIncarnation: incarnation,
            targetViews: [],
            targetChains: ['real-chain-1'],
            privacy: 'private',
            backend: k.backend,
            ctx: makeCtx(),
          }),
        'idempotency-conflict',
        'divergent privacy must be rejected',
      );

      // Execute once cleanly -> locks plan, then retry with divergent targetChains must fail
      const done1 = await k.purge!.executePhysicalDisposal({
        scope,
        intentId: 'job-sealed',
        moduleId: 'engram-live',
        storeIncarnation: incarnation,
        targetViews: [],
        targetChains: ['real-chain-1'],
        privacy: 'committed',
        backend: k.backend,
        ctx: makeCtx(),
      });
      assert.equal(done1.state, 'complete');
      await expectCode(
        () =>
          k.purge!.executePhysicalDisposal({
            scope,
            intentId: 'job-sealed',
            moduleId: 'engram-live',
            storeIncarnation: incarnation,
            targetViews: [],
            targetChains: ['real-chain-2'],
            privacy: 'committed',
            backend: k.backend,
            ctx: makeCtx(),
          }),
        'idempotency-conflict',
        'divergent retry on completed disposal plan must conflict',
      );

      // 3b. The plan is sealed at creation from the intent: divergent targets
      // are rejected BEFORE first execution, not merely after completion
      await b.appendChain('real-chain-3', { id: 'rc3', bytes: '{"s":"v3"}', hash: 'hrc3' }, { kind: 'absent', allocation: '0' });
      await b.appendChain('real-chain-4', { id: 'rc4', bytes: '{"s":"v4"}', hash: 'hrc4' }, { kind: 'absent', allocation: '0' });
      k.purge!.createPurgeJob(scope, 'job-presealed', 'real-chain-3', 'committed');
      await expectCode(
        () =>
          k.purge!.executePhysicalDisposal({
            scope,
            intentId: 'job-presealed',
            moduleId: 'engram-live',
            storeIncarnation: incarnation,
            targetViews: [],
            targetChains: ['real-chain-3', 'real-chain-4'],
            privacy: 'committed',
            backend: k.backend,
            ctx: makeCtx(),
          }),
        'idempotency-conflict',
        'superset disposal targets covering the job target must conflict before first execution',
      );
      assert.throws(
        () => k.purge!.createPurgeJob(scope, 'job-presealed', 'real-chain-3', 'committed', null, false, { targetChains: ['real-chain-4'] }),
        /conflict/i,
        'divergent explicit plan retry must conflict at creation',
      );
      const presealedDone = await k.purge!.executePhysicalDisposal({
        scope,
        intentId: 'job-presealed',
        moduleId: 'engram-live',
        storeIncarnation: incarnation,
        targetViews: [],
        targetChains: ['real-chain-3'],
        privacy: 'committed',
        backend: k.backend,
        ctx: makeCtx(),
      });
      assert.equal(presealedDone.state, 'complete');
      assert.ok((await b.readHead('real-chain-4')) !== null, 'unrelated chain survives the rejected superset disposal');

      // 3c. A covered sibling is not in the creation-time intent: an
      // intent-derived sealed plan must refuse it at first execution
      // instead of widening the plan and erasing the sibling.
      await b.appendChain('sib-a', { id: 'sa1', bytes: '{"s":"a"}', hash: 'hsa1' }, { kind: 'absent', allocation: '0' });
      await b.appendChain('sib-b', { id: 'sb1', bytes: '{"s":"b"}', hash: 'hsb1' }, { kind: 'absent', allocation: '0' });
      k.barriers!.declareCoverage(scope, 'parent-root', 'sib-a');
      k.barriers!.declareCoverage(scope, 'parent-root', 'sib-b');
      k.purge!.createPurgeJob(scope, 'job-sibling', 'sib-a', 'committed');
      await expectCode(
        () =>
          k.purge!.executePhysicalDisposal({
            scope,
            intentId: 'job-sibling',
            moduleId: 'engram-live',
            storeIncarnation: incarnation,
            targetViews: [],
            targetChains: ['sib-a', 'sib-b'],
            privacy: 'committed',
            backend: k.backend,
            ctx: makeCtx(),
          }),
        'idempotency-conflict',
        'covered sibling target must conflict before first execution',
      );
      assert.notEqual(k.purge!.inspectPurgeJob(scope, 'job-sibling')?.state, 'complete');
      const sibHead = await b.readHead('sib-b').catch(() => 'threw');
      assert.notEqual(sibHead, null, 'covered sibling record must survive the rejected disposal');
      const sealedRow = k.engine.db
        .prepare('SELECT target_views_json AS v FROM cm_purge_jobs WHERE intent_id = ?')
        .get('job-sibling') as { v: string };
      assert.ok(sealedRow.v.startsWith('digest:'), 'intent digest remains the sealed evidence after refusal');
      assert.ok(!sealedRow.v.includes('sib-b'), 'sealed plan must not record the sibling target');

      // 3d. A related explicit plan supplied for an intent-sealed job must
      // be rejected, not silently discarded while the job stays intent-derived.
      await b.appendChain('real-chain-5', { id: 'rc5', bytes: '{"s":"v5"}', hash: 'hrc5' }, { kind: 'absent', allocation: '0' });
      k.purge!.createPurgeJob(scope, 'job-explicit-retry', 'real-chain-5', 'committed');
      k.purge!.createPurgeJob(scope, 'job-explicit-retry', 'real-chain-5', 'committed', null, false, {
        targetViews: ['real-chain-5'],
        targetChains: ['real-chain-5'],
      });
      assert.throws(
        () => k.purge!.createPurgeJob(scope, 'job-explicit-retry', 'real-chain-5', 'committed', null, false, { targetChains: ['real-chain-5'] }),
        /conflict/i,
        'related explicit plan on an intent-sealed job must conflict instead of being discarded',
      );

      // 4. Temp-file cleanup failure must propagate and retain tracking record, never mark complete
      const lockedTemp = join(lockedSubdir, 'secret.tmp');
      writeFileSync(lockedTemp, 'PRIVATE-TEMP-SECRET-123');
      k.purge!.registerTempFile(scope, lockedTemp);
      chmodSync(lockedTemp, 0o444);
      chmodSync(lockedSubdir, 0o555);
      k.purge!.createPurgeJob(scope, 'job-temp-fail', 'real-chain-2', 'private');
      await assert.rejects(
        () =>
          k.purge!.executePhysicalDisposal({
            scope,
            intentId: 'job-temp-fail',
            moduleId: 'engram-live',
            storeIncarnation: incarnation,
            targetViews: [],
            targetChains: ['real-chain-2'],
            privacy: 'private',
            backend: k.backend,
            ctx: makeCtx(),
          }),
        /EACCES|EPERM|permission/i,
        'temp file cleanup failure must not be suppressed',
      );
      assert.notEqual(k.purge!.inspectPurgeJob(scope, 'job-temp-fail')?.state, 'complete');
      assert.ok(existsSync(lockedTemp), 'temp file remains on disk after unlink error');
      const tracked = k.engine.db
        .prepare('SELECT COUNT(*) AS c FROM cm_purge_temp_files WHERE file_path = ?')
        .get(lockedTemp) as { c: number };
      assert.equal(tracked.c, 1, 'tracking row retained until verified unlink');

      // Restore permissions and retry -> completes cleanly with single outcome
      chmodSync(lockedSubdir, 0o755);
      chmodSync(lockedTemp, 0o644);
      const recoveredTemp = await k.purge!.executePhysicalDisposal({
        scope,
        intentId: 'job-temp-fail',
        moduleId: 'engram-live',
        storeIncarnation: incarnation,
        targetViews: [],
        targetChains: ['real-chain-2'],
        privacy: 'private',
        backend: k.backend,
        ctx: makeCtx(),
      });
      assert.equal(recoveredTemp.state, 'complete');
      assert.equal(existsSync(lockedTemp), false);
      const redactedRow = k.engine.db
        .prepare('SELECT erased_evidence_json AS e FROM cm_purge_jobs WHERE intent_id = ?')
        .get('job-temp-fail') as { e: string };
      assert.equal(
        redactedRow.e,
        JSON.stringify(['redacted:1']),
        'redacted count must count erased entries only, not present: probes',
      );

      // 5. Hold injected mid-disposal (during authority re-check / generation phase) stops completion
      const g = b.generationsExact(GEN_V1_CLAIM);
      const h1 = await g.begin('held-late-view');
      await g.stage(h1, { records: { k: 'v' } });
      await g.sealStep(h1, 10);
      await g.publish(h1, { metadata: 'G1' });
      k.purge!.createPurgeJob(scope, 'job-late-hold', 'held-late-view', 'committed');
      let authCalls = 0;
      const heldRes = await k.purge!.executePhysicalDisposal({
        scope,
        intentId: 'job-late-hold',
        moduleId: 'engram-live',
        storeIncarnation: incarnation,
        targetViews: ['held-late-view'],
        targetChains: [],
        privacy: 'committed',
        generations: k.generations!,
        backend: k.backend,
        ctx: makeCtx(async () => {
          authCalls += 1;
          if (authCalls === 2) {
            k.purge!.setHold(scope, 'held-late-view', 'late-legal-hold');
          }
        }),
      });
      assert.equal(heldRes.state, 'held');
      assert.equal(heldRes.outcomeId, null);

      // 6. Authority revoked before completion must fail with denied and never complete
      k.purge!.setHold(scope, 'held-late-view', null);
      let revokeCalls = 0;
      await expectCode(
        () =>
          k.purge!.executePhysicalDisposal({
            scope,
            intentId: 'job-late-hold',
            moduleId: 'engram-live',
            storeIncarnation: incarnation,
            targetViews: ['held-late-view'],
            targetChains: [],
            privacy: 'committed',
            generations: k.generations!,
            backend: k.backend,
            ctx: makeCtx(async () => {
              revokeCalls += 1;
              if (revokeCalls >= 2) throw new StorageDeniedError('revoked before completion');
            }),
          }),
        'denied',
        'authority loss before completion must prevent completion',
      );
      assert.notEqual(k.purge!.inspectPurgeJob(scope, 'job-late-hold')?.state, 'complete');
    } finally {
      try {
        chmodSync(lockedSubdir, 0o755);
      } catch {
        /* ignore */
      }
      k.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it('verifies WAL truncation before issuing the purge outcome', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-s3-wal-gate-'));
    const path = join(dir, 'wal-gate.db');
    const incarnation = 's3-wal-gate-inc';
    const scope = { tenantId: 't-wal', workspaceId: 'w-wal' };
    const grant = liveGrant({ token: 'g-wal', scope });
    const clock = () => '2026-12-16T12:00:00.000Z';
    const k = createSqliteKernel({
      path,
      moduleId: 'engram-live',
      incarnation,
      cursorSecret: 's3-wal-secret',
      now: clock,
      durable: { lifecycle: true },
    });
    try {
      const b = k.bindNew(grant) as unknown as ScopedRuntime;
      await b.appendChain('wal-chain', { id: 'w1', bytes: '{"secret":"wal"}', hash: 'hw1' }, { kind: 'absent', allocation: '0' });
      k.purge!.createPurgeJob(scope, 'job-wal', 'wal-chain', 'committed');
      const disposal = () =>
        k.purge!.executePhysicalDisposal({
          scope,
          intentId: 'job-wal',
          moduleId: 'engram-live',
          storeIncarnation: incarnation,
          targetViews: [],
          targetChains: ['wal-chain'],
          privacy: 'committed',
          backend: k.backend,
          ctx: {
            moduleId: 'engram-live',
            scope,
            storeIncarnation: incarnation,
            requiredOperation: 'maintain',
            fence: null,
            descriptorDigest: null,
            kernelClock: clock,
            assertCommitAuthority: async () => undefined,
          },
        });
      // A live read snapshot on the engine connection makes TRUNCATE
      // checkpoint report busy at completion time.
      k.purge!.setPhaseHook((phase) => {
        if (phase === 'compacting_wal') {
          k.engine.db.exec('BEGIN');
          k.engine.db.prepare('SELECT COUNT(*) AS c FROM cm_purge_jobs').get();
        }
      });
      await assert.rejects(() => disposal(), /WAL|checkpoint|locked/i);
      const blocked = k.purge!.inspectPurgeJob(scope, 'job-wal');
      assert.notEqual(blocked?.state, 'complete', 'outcome must not be issued before WAL truncation verifies');
      assert.equal(blocked?.outcomeId, null, 'no outcome may stand behind a failed WAL verification');
      try {
        k.engine.db.exec('ROLLBACK');
      } catch {
        /* snapshot transaction already gone */
      }
      k.purge!.setPhaseHook(undefined);
      const done = await disposal();
      assert.equal(done.state, 'complete');
      assert.ok(done.outcomeId);
    } finally {
      try {
        k.engine.db.exec('ROLLBACK');
      } catch {
        /* snapshot transaction already gone */
      }
      k.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it('resumes a mid-erasing_data SIGKILL with incremental evidence and completes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-s3-mid-erase-'));
    const path = join(dir, 'mid-erase.db');
    const incarnation = 's3-mid-erase-inc';
    const scope = { tenantId: 't-mid', workspaceId: 'w-mid' };
    const grant = liveGrant({ token: 'g-mid', scope });
    const clock = () => '2026-12-16T11:00:00.000Z';
    const SECRET_A = 'MID-ERASURE-SECRET-A-111';
    const SECRET_B = 'MID-ERASURE-SECRET-B-222';
    const privateKeyProvider = createInMemoryPrivateKeyProvider();
    const openKernel = () =>
      createSqliteKernel({
        path,
        moduleId: 'engram-live',
        incarnation,
        cursorSecret: 's3-mid-secret',
        now: clock,
        durable: { journal: true, fences: true, generations: true, lifecycle: true, privateKeyProvider },
        generation: { descriptor: PRIVATE_DESCRIPTOR },
      });
    const makeCtx = (assertAuth: () => Promise<void> = async () => undefined) => ({
      moduleId: 'engram-live' as const,
      scope,
      storeIncarnation: incarnation,
      requiredOperation: 'maintain' as const,
      fence: null,
      descriptorDigest: generationDescriptorDigest(PRIVATE_DESCRIPTOR),
      descriptor: PRIVATE_DESCRIPTOR,
      kernelClock: clock,
      assertCommitAuthority: assertAuth,
    });
    const disposalInput = (k: ReturnType<typeof openKernel>, assertAuth?: () => Promise<void>) => ({
      scope,
      intentId: 'job-mid-erase',
      moduleId: 'engram-live',
      storeIncarnation: incarnation,
      targetViews: ['priv:mid-a', 'priv:mid-b'],
      targetChains: [],
      privacy: 'private' as const,
      generations: k.generations!,
      backend: k.backend,
      ctx: makeCtx(assertAuth),
    });

    const k1 = openKernel();
    try {
      const g = (k1.bindNew(grant) as unknown as ScopedRuntime).generationsExact(GEN_V1_CLAIM);
      for (const [view, secret] of [
        ['priv:mid-a', SECRET_A],
        ['priv:mid-b', SECRET_B],
      ] as const) {
        const h = await g.begin(view);
        await g.stage(h, { records: { 'hunk:file.ts': secret }, observationFrontier: { domains: { wt: '1' } } });
        await g.sealStep(h, 10);
        await g.publish(h, { metadata: `meta-${view}` });
      }
      k1.purge!.createPurgeJob(scope, 'job-mid-erase', 'priv:mid-a', 'private', null, false, {
        targetViews: ['priv:mid-a', 'priv:mid-b'],
      });
      let authCalls = 0;
      await assert.rejects(() =>
        k1.purge!.executePhysicalDisposal(
          disposalInput(k1, async () => {
            authCalls += 1;
            if (authCalls === 3) {
              // SIGKILL mid-erasure: the erasing_data phase is in flight,
              // neither complete nor merely acknowledged.
              process.kill(k1.engine.receipt.ownerPid, 'SIGKILL');
              throw new Error('killed-mid-erasure');
            }
          }),
        ),
      );
    } catch {
      /* owner SIGKILLed mid-erasure */
    } finally {
      try {
        k1.close();
      } catch {
        /* terminal loss after SIGKILL */
      }
    }

    const k2 = openKernel();
    try {
      const resumed = k2.purge!.inspectPurgeJob(scope, 'job-mid-erase');
      assert.equal(
        resumed?.phase,
        'erasing_data',
        'phase must be persisted before erasure so a mid-erasure crash resumes instead of restarting blind',
      );
      const raw = k2.engine.db
        .prepare('SELECT erased_evidence_json AS e FROM cm_purge_jobs WHERE intent_id = ?')
        .get('job-mid-erase') as { e: string };
      assert.ok(raw.e.includes('priv:mid-a'), 'incremental evidence for the first target survives the kill');
      const outcome = await k2.purge!.executePhysicalDisposal(disposalInput(k2));
      assert.equal(outcome.state, 'complete', 'resumed disposal completes instead of failing forever on empty evidence');
      assert.equal(outcome.payloadDisposition, 'erased');
      assert.ok(outcome.outcomeId);
    } finally {
      k2.close();
    }
    assert.deepEqual(directoryContainsBytes(dir, SECRET_A), [], 'first view payload erased');
    assert.deepEqual(directoryContainsBytes(dir, SECRET_B), [], 'second view payload erased on resume');
    rmSync(dir, { recursive: true, force: true });
  }, 60_000);

  it('refuses malformed pre-existing ad-hoc owned tables (journal events, writer fences, scopes)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-s3-adhoc-'));
    try {
      const openMalformed = (name: string, ddl: string, incarnation: string, durable: Parameters<typeof createSqliteKernel>[0]['durable']) => {
        const path = join(dir, name);
        const raw = new DatabaseSync(path);
        raw.exec(ddl);
        raw.close();
        assert.throws(
          () => createSqliteKernel({ path, moduleId: 'engram-live', incarnation, cursorSecret: 'adhoc-secret', durable }),
          SqliteSchemaDriftError,
          `malformed pre-existing ${name} must fail canonical validation`,
        );
      };
      openMalformed(
        'bad-journal.db',
        'CREATE TABLE cm_journal_events (scope_key TEXT NOT NULL, seq INTEGER NOT NULL, PRIMARY KEY (scope_key, seq))',
        'adhoc-journal-inc',
        { journal: true, fences: true },
      );
      openMalformed(
        'bad-fences.db',
        'CREATE TABLE cm_writer_fences (scope_key TEXT NOT NULL, fence_id TEXT NOT NULL, PRIMARY KEY (scope_key, fence_id))',
        'adhoc-fences-inc',
        { journal: true, fences: true },
      );
      openMalformed('bad-scopes.db', 'CREATE TABLE cm_scopes (key TEXT PRIMARY KEY)', 'adhoc-scopes-inc', { lifecycle: true });
      // Column-identical but CHECK-less: the canonical schema assertion must
      // compare constraints, not columns only.
      openMalformed(
        'bad-ownership.db',
        'CREATE TABLE cm_ownership(id INTEGER PRIMARY KEY, instance_id TEXT NOT NULL, epoch TEXT NOT NULL)',
        'adhoc-ownership-inc',
        { lifecycle: true },
      );
      openMalformed(
        'bad-migrations.db',
        "CREATE TABLE cm_sqlite_migrations(id TEXT PRIMARY KEY, asset_order INTEGER NOT NULL, from_version INTEGER NOT NULL, to_version INTEGER NOT NULL, checksum TEXT NOT NULL, applied_checksum TEXT NOT NULL, schema_fingerprint TEXT NOT NULL, status TEXT NOT NULL, applied_at TEXT NOT NULL)",
        'adhoc-migrations-inc',
        { lifecycle: true },
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it('clears staged commit checks on the no-state flush path even when a check throws', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-s3-flush-nostate-'));
    const path = join(dir, 'flush-nostate.db');
    const k = createSqliteKernel({
      path,
      moduleId: 'engram-live',
      incarnation: 's3-flush-nostate-inc',
      cursorSecret: 's3-flush-secret',
      durable: { lifecycle: true },
    });
    try {
      const scope = { tenantId: 't-flush', workspaceId: 'w-flush' };
      let stagedRuns = 0;
      k.backend.stagePendingCommitCheck(scope, () => {
        stagedRuns += 1;
      });
      assert.throws(
        () =>
          k.backend.flushScope(scope, () => {
            throw new Error('pre-commit-refused');
          }),
        /pre-commit-refused/,
      );
      assert.equal(stagedRuns, 1, 'staged checks run before the pre-commit check throws');
      k.backend.flushScope(scope);
      assert.equal(stagedRuns, 1, 'staged check list must be cleared when the no-state flush path throws');
      k.backend.stagePendingCommitCheck(scope, () => {
        throw new Error('staged-refused');
      });
      assert.throws(() => k.backend.flushScope(scope), /staged-refused/);
      k.backend.flushScope(scope);
    } finally {
      k.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it('releases the engine on close even when close is refused or the final flush fails', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-s3-close-'));
    const path = join(dir, 'close.db');
    const incarnation = 's3-close-inc';
    const scope = { tenantId: 't-close', workspaceId: 'w-close' };
    const open = () =>
      createSqliteKernel({ path, moduleId: 'engram-live', incarnation, cursorSecret: 's3-close-secret', durable: { lifecycle: true } });
    const k = open();
    const release = k.backend.admit();
    try {
      assert.throws(() => k.close(), /still active/, 'close with a pending operation must be refused');
    } finally {
      release();
    }
    assert.throws(() => k.engine.assertOwnership(), /closed/, 'refused close must still release the engine');
    const k2 = open();
    k2.backend.scopeState(scope);
    k2.backend.stagePendingCommitCheck(scope, () => {
      throw new Error('flush-boom');
    });
    assert.throws(() => k2.close(), /flush-boom/, 'final flush failure must propagate');
    assert.throws(() => k2.engine.assertOwnership(), /closed/, 'failed final flush must still release the engine');
    rmSync(dir, { recursive: true, force: true });
  }, 60_000);
});
