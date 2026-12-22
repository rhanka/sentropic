// Row 18 (6A-S0b): fenced writers, boundary manifests and the scope outbox on
// durable SQLite for session-db and engram-memory: process isolation with
// exclusive locking and no sidecar table.

import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { createSqliteKernel, sqliteProfileClaims, type SqliteKernel } from '../../src/storage/sqlite/index.js';
import { pgProfileClaims } from '../../src/storage/postgres/profiles.js';
import { isStorageModuleId } from '../../src/storage/contracts.js';
import { CanonicalOwnershipError } from '../../src/storage/instance-ownership.js';
import { StorageInvalidCommandError, UnsupportedProfileError } from '../../src/storage/errors.js';
import type { ModuleDescriptor } from '../../src/storage/descriptor.js';
import { grantFor } from './authority-corpus.js';

const MODULES = ['session-db', 'engram-memory'] as const;
const TRIO = ['fenced-writers-v1', 'immutable-boundaries-v1', 'scope-outbox-v1'] as const;
const WITHHELD = ['staged-units-v1', 'visibility-barriers-v1', 'purge-jobs-v1', 'generations-v1', 'leased-snapshots-v1', 'restore-witness-v1'] as const;
const CORE_TABLES = ['cm_meta', 'cm_ownership', 'cm_scope_rows', 'cm_scopes'];

interface Row18Fence { readonly fenceId: string; readonly epoch: string; readonly ownerId: string; readonly incarnation: string }

interface Row18Bound {
  journalFence(): Promise<Row18Fence>;
  appendChain(id: string, record: { id: string; bytes: string; hash: string }, expectation: { kind: 'absent'; allocation: string } | { kind: 'head'; hash: string }): Promise<unknown>;
  readHead(id: string): Promise<string | null>;
  captureManifest(input: { selections: string[] }): Promise<{ digest: string; manifest: unknown }>;
  verifyManifest(digest: string): Promise<unknown>;
  manifestReadPage(digest: string, chain: string, limit: number, cursor: unknown, bytes: number): Promise<{ outcome: string; records: readonly { id: string }[] }>;
  readPage(chain: string, limit: number, cursor: unknown, bytes: number): Promise<{ records: readonly { id: string }[]; nextCursor: string | null }>;
  journalRead(consumer: string, after: number, limit: number): Promise<{ events: readonly { seq: number; eventId: string }[]; watermark: number }>;
  journalCheckpoint(consumer: string, expected: number, next: number, fence: unknown): Promise<void>;
  journalInspect(consumer: string): Promise<{ cursor: number; status: string; failedEvent: null; failedReason: null; lag: number }>;
  journalMarkPoison(consumer: string, eventId: string, reason: string): Promise<void>;
  journalPause(consumer: string, fence: unknown): Promise<void>;
  journalRetry(consumer: string, expected: string | null, fence: unknown): Promise<void>;
  journalResync(consumer: string, fence: unknown): Promise<{ snapshotRoot: string; journalSeq: number }>;
  snapshotRead(token: string, after: number, limit: number, consumer: string): Promise<{ rows: readonly { kind: string; key: string }[]; watermark: number; next: number | null }>;
  capability(profile: string): { profile: string; port: Record<string, (...args: unknown[]) => Promise<unknown>> };
  beginStaged(input: unknown): Promise<unknown>;
  commitStaged(input: unknown): Promise<unknown>;
  declareCoverage(parent: string, child: string): Promise<unknown>;
  configureLifecycle(policy: unknown): Promise<unknown>;
  completePurge(intentId: string): Promise<unknown>;
}

const grant = (moduleId: string, token = `row18-${moduleId}`, scope = { tenantId: 'tenant-a', workspaceId: 'workspace-a' }, principalId = 'user-1') =>
  grantFor({ moduleId, token, scope, principalId, operations: ['read', 'write', 'maintain'] });

// Raw node:sqlite child: no repo imports, so only OS-level SQLite exclusion
// can let it in. Prints one JSON line; exit 0 claimed, 3 busy, 4 other error.
const CHILD_SOURCE = `
const { DatabaseSync } = require('node:sqlite');
const report = (result, exit) => { process.stdout.write(JSON.stringify(result) + '\\n', () => process.exit(exit)); };
try {
  const db = new DatabaseSync(process.env.ROW18_DB);
  db.exec('PRAGMA busy_timeout = 0');
  try {
    db.exec('BEGIN IMMEDIATE');
    db.exec('ROLLBACK');
    report({ ok: true }, 0);
  } catch (error) {
    report({ ok: false, message: String((error && error.message) || error) }, 3);
  }
} catch (error) { report({ ok: false, message: String((error && error.message) || error) }, 4); }
`;

const runChildOpener = (path: string): Promise<{ ok: boolean; message?: string; status: number | null }> =>
  new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', CHILD_SOURCE], {
      env: { ...process.env, ROW18_DB: path }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* already exited */ }
      reject(new Error(`child opener timed out; output: ${output}`));
    }, 15_000);
    child.stdout?.on('data', (chunk: Buffer) => { output += chunk.toString('utf8'); });
    child.on('error', (error) => { clearTimeout(timer); reject(error); });
    child.on('close', (status) => {
      clearTimeout(timer);
      const line = output.split('\n').find((candidate) => candidate.trim().length > 0);
      if (line === undefined) reject(new Error(`child opener produced no output (status ${status})`));
      else resolve({ ...(JSON.parse(line) as { ok: boolean; message?: string }), status });
    });
  });

const tableNames = (kernel: SqliteKernel): readonly string[] =>
  (kernel.engine.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as readonly { name: string }[]).map((row) => row.name);

describe('SqliteKernel fenced writers, boundaries and outbox', () => {
  it('SqliteKernel provides fenced-writers-v1, immutable-boundaries-v1 and scope-outbox-v1 for session-db and engram-memory under process isolation and exclusive locking, with no sidecar table contention', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-sqlite-row18-'));
    const kernels = new Map<string, SqliteKernel>();
    const reopenState: { moduleId: string; path: string; stale: Row18Bound; nextCursor: string }[] = [];
    try {
      for (const moduleId of MODULES) {
        assert.ok(isStorageModuleId(moduleId), `${moduleId} is a known storage module`);
        const path = join(dir, `${moduleId}.db`);
        const kernel = createSqliteKernel({ path, moduleId, cursorSecret: 'row18-secret', incarnation: `row18-${moduleId}` });
        kernels.set(moduleId, kernel);
        const full = kernel.profiles(true).map((claim) => claim.profile);
        for (const profile of ['atomic-units-v1', 'immutable-chains-v1', ...TRIO]) assert.ok(full.includes(profile), `${moduleId} advertises ${profile}`);
        for (const profile of WITHHELD) assert.ok(!full.includes(profile), `${moduleId} withholds ${profile}`);
        const partial = kernel.profiles(false).map((claim) => claim.profile);
        assert.ok(!partial.includes('scope-outbox-v1'), 'outbox withheld without resync');
        assert.ok(partial.includes('fenced-writers-v1') && partial.includes('immutable-boundaries-v1'));
        const ports = (profile: string): Record<string, (...args: never[]) => Promise<unknown>> =>
          ((kernel.bindNew(grant(moduleId)) as unknown as Record<string, () => unknown>)['capability'] as (profile: string) => { port: Record<string, (...args: never[]) => Promise<unknown>> })(profile).port;
        for (const key of ['journalFence']) assert.equal(typeof ports('fenced-writers-v1')[key], 'function', `fenced port has ${key}`);
        for (const key of ['readPage', 'captureManifest', 'verifyManifest', 'readManifestPage']) assert.equal(typeof ports('immutable-boundaries-v1')[key], 'function', `boundary port has ${key}`);
        for (const key of ['read', 'checkpoint', 'inspect', 'pause', 'retry', 'resync', 'snapshotRead']) assert.equal(typeof ports('scope-outbox-v1')[key], 'function', `outbox port has ${key}`);
        const receipt = kernel.engine.receipt;
        assert.deepEqual([receipt.isolation, receipt.lockingMode, receipt.journalMode, receipt.synchronous], ['process', 'exclusive', 'wal', 'FULL']);
        assert.ok(receipt.ownerPid !== process.pid, 'the owner runs in an isolated process');
        const bound = kernel.bindNew(grant(moduleId)) as unknown as Row18Bound;
        const fence = await bound.journalFence();
        assert.deepEqual([fence.epoch, fence.ownerId, fence.incarnation], ['1', 'user-1', kernel.incarnation]);
        kernel.provisionFence({ tenantId: 'tenant-a', workspaceId: 'workspace-a' }, 'user-1', { fenceId: 'lane-explicit', epoch: '1' });
        assert.equal((await bound.journalFence()).fenceId, fence.fenceId, 'one lane per owner is reused');
        await bound.appendChain('b1', { id: 'e1', bytes: '{"n":1}', hash: 'hash-e-1' }, { kind: 'absent', allocation: '0' });
        await bound.appendChain('b1', { id: 'e2', bytes: '{"n":2}', hash: 'hash-e-2' }, { kind: 'head', hash: 'hash-e-1' });
        assert.equal(await bound.readHead('b1'), 'hash-e-2');
        const captured = await bound.captureManifest({ selections: ['b1'] });
        assert.ok(captured.digest.length > 0, 'manifest digest issued');
        assert.deepEqual(await bound.verifyManifest(captured.digest), captured.manifest);
        assert.equal((await bound.captureManifest({ selections: ['b1'] })).digest, captured.digest, 'manifest digest is deterministic');
        const page = await bound.manifestReadPage(captured.digest, 'b1', 10, null, 1 << 18);
        assert.deepEqual([page.outcome, page.records.map((entry) => entry.id)], ['page', ['e1', 'e2']]);
        const first = await bound.readPage('b1', 1, null, 1 << 18);
        assert.deepEqual(first.records.map((entry) => entry.id), ['e1']);
        assert.ok(typeof first.nextCursor === 'string', 'exact-head cursor issued');
        const journal = await bound.journalRead('c1', 0, 10);
        assert.deepEqual(journal.events.map((event) => event.seq), [1, 2]);
        assert.equal(journal.watermark, 2);
        await bound.journalCheckpoint('c1', 0, 2, fence);
        assert.deepEqual(await bound.journalInspect('c1'), { cursor: 2, status: 'running', failedEvent: null, failedReason: null, lag: 0 });
        await bound.journalPause('c1', fence);
        assert.equal((await bound.journalInspect('c1')).status, 'paused');
        await bound.journalRetry('c1', null, fence);
        assert.equal((await bound.journalInspect('c1')).status, 'running');
        const snapshot = await bound.journalResync('c1', fence);
        assert.equal(snapshot.journalSeq, 2);
        const resync = await bound.snapshotRead(snapshot.snapshotRoot, 0, 100, 'c1');
        assert.equal(resync.watermark, 2);
        assert.ok(resync.rows.some((row) => row.kind === 'chain' && row.key === 'b1'), 'snapshot resync reads');
        assert.deepEqual(tableNames(kernel), CORE_TABLES, 'no sidecar table');
        const child = await runChildOpener(path);
        assert.equal(child.status, 3, 'a second OS process is refused');
        assert.equal(child.ok, false);
        assert.ok(/busy|locked/i.test(child.message ?? ''), `refusal is the exclusive lock: ${child.message}`);
        reopenState.push({ moduleId, path, stale: bound, nextCursor: first.nextCursor! });
      }
      for (const state of reopenState) {
        const kernel = kernels.get(state.moduleId)!;
        const epoch = kernel.engine.receipt.storageEpoch;
        kernel.close();
        const reopened = createSqliteKernel({ path: state.path, moduleId: state.moduleId, cursorSecret: 'row18-secret', incarnation: `row18-${state.moduleId}` });
        kernels.set(state.moduleId, reopened);
        assert.ok(BigInt(reopened.engine.receipt.storageEpoch) > BigInt(epoch), 'reopen bumps the owner epoch lane');
        await assert.rejects(state.stale.readHead('b1'), (error: unknown) => {
          assert.ok(error instanceof CanonicalOwnershipError && error.code === 'terminal-loss', 'stale handle refuses loudly');
          return true;
        });
        const bound = reopened.bindNew(grant(state.moduleId)) as unknown as Row18Bound;
        assert.equal(await bound.readHead('b1'), 'hash-e-2', 'ordinary state is durable');
        assert.deepEqual(tableNames(reopened), CORE_TABLES, 'reopen adds no sidecar table');
        const second = await bound.readPage('b1', 1, state.nextCursor, 1 << 18);
        assert.deepEqual(second.records.map((entry) => entry.id), ['e2'], 'exact-head cursor verifies after reopen');
        const fresh = await bound.journalFence();
        assert.equal(fresh.epoch, '1', 'explicit recovery starts a new lane');
        await assert.rejects(bound.captureManifest({ selections: ['b1'] }), /explicit staged migration/);
        await assert.rejects(bound.journalRead('c1', 0, 10), /explicit staged migration/);
        const scope = { tenantId: 'tenant-a', workspaceId: 'workspace-b' };
        const other = reopened.bindNew(grant(state.moduleId, `row18-${state.moduleId}-b`, scope)) as unknown as Row18Bound;
        await other.appendChain('fresh', { id: 'f1', bytes: '{"n":1}', hash: 'hash-f-1' }, { kind: 'absent', allocation: '0' });
        assert.ok((await other.captureManifest({ selections: ['fresh'] })).digest.length > 0, 'reopened kernel serves new scopes');
        assert.equal((await other.journalRead('c9', 0, 10)).watermark, 1);
      }
    } finally {
      for (const kernel of kernels.values()) {
        try { kernel.close(); } catch { /* already closed */ }
      }
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  it('SqliteKernel refuses an extended module descriptor that names unregistered queries at construction', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-sqlite-row18-guard-'));
    const kernels = new Map<string, SqliteKernel>();
    const descriptor: ModuleDescriptor = {
      contractVersion: 'row18-guard', contractDigest: 'row18-guard', schemaVersions: ['1'],
      requiredProfiles: [], optionalProfiles: [], chainKinds: ['row18'], boundaries: [],
      queryNames: ['row18-unregistered'], pageLimits: { maxRecords: 10, maxEncodedBytes: 4096 },
    };
    try {
      for (const moduleId of MODULES) {
        assert.throws(() => {
          kernels.set(moduleId, createSqliteKernel({
            path: join(dir, `${moduleId}.db`), moduleId, cursorSecret: 'row18-secret',
            incarnation: `row18-${moduleId}`, descriptor,
          }));
        }, StorageInvalidCommandError, `${moduleId} refuses an unregistered descriptor query at construction`);
      }
    } finally {
      for (const kernel of kernels.values()) {
        try { kernel.close(); } catch { /* already closed */ }
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('SqliteKernel rotates its fence lanes under ownership and rejects stale, foreign and undelivered checkpoints', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-sqlite-row18-fence-'));
    const kernels = new Map<string, SqliteKernel>();
    const scope = { tenantId: 'tenant-a', workspaceId: 'workspace-a' };
    try {
      for (const moduleId of MODULES) {
        const kernel = createSqliteKernel({
          path: join(dir, `${moduleId}.db`), moduleId, cursorSecret: 'row18-secret', incarnation: `row18-${moduleId}`,
        });
        kernels.set(moduleId, kernel);
        assert.equal(typeof kernel.rotateFence, 'function', `${moduleId} exposes fence rotation`);
        assert.equal(typeof kernel.recoverOperation, 'function', `${moduleId} exposes operation recovery`);
        assert.equal(typeof kernel.recoveryEvidence, 'function', `${moduleId} exposes recovery evidence`);
        const bound = kernel.bindNew(grant(moduleId)) as unknown as Row18Bound;
        const fence = await bound.journalFence();
        await bound.appendChain('b1', { id: 'e1', bytes: '{"n":1}', hash: 'hash-e-1' }, { kind: 'absent', allocation: '0' });
        assert.equal((await bound.journalRead('c1', 0, 10)).watermark, 1);
        kernel.rotateFence(scope, { fenceId: fence.fenceId, epoch: '2' });
        await assert.rejects(bound.journalCheckpoint('c1', 0, 1, fence), /writer fence is not current for this owner/, `${moduleId} rejects the pre-rotation fence`);
        const rotated = await bound.journalFence();
        assert.equal(rotated.epoch, '2', 'rotation advances the journal lane epoch');
        await bound.journalCheckpoint('c1', 0, 1, rotated);
        const foreign = kernel.bindNew(grant(moduleId, `row18-${moduleId}-b`, scope, 'user-2')) as unknown as Row18Bound;
        await assert.rejects(foreign.journalCheckpoint('c2', 0, 1, rotated), /journal fence binding mismatch/, `${moduleId} rejects a fence owned by another principal`);
        await assert.rejects(bound.journalCheckpoint('c3', 0, 1, rotated), /checkpoint exceeds delivered running progress/, `${moduleId} rejects an undelivered checkpoint`);
        await assert.rejects(bound.journalCheckpoint('c3', 7, 7, rotated), /checkpoint expectation changed/, `${moduleId} rejects a moved cursor expectation`);
      }
      const plain = createSqliteKernel({ path: join(dir, 'plain.db'), moduleId: 'engram-live', cursorSecret: 'row18-secret', incarnation: 'row18-plain' });
      kernels.set('engram-live', plain);
      const refusals = [
        () => plain.provisionFence(scope, 'user-1', { fenceId: 'lane-explicit', epoch: '1' }),
        () => plain.rotateFence(scope, { fenceId: 'lane-explicit', epoch: '2' }),
      ];
      for (const refusal of refusals) {
        assert.throws(refusal, (error: unknown) => error instanceof UnsupportedProfileError && error.profile === 'fenced-writers-v1', 'a plain kernel refuses the fenced-writer surface');
      }
    } finally {
      for (const kernel of kernels.values()) {
        try { kernel.close(); } catch { /* already closed */ }
      }
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it('SqliteKernel refuses the withheld staged, barrier and purge surfaces for extended modules', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-sqlite-row18-ports-'));
    const kernels = new Map<string, SqliteKernel>();
    const refused = (profile: string) => (error: unknown): boolean => {
      assert.ok(error instanceof UnsupportedProfileError, `refusal is an UnsupportedProfileError: ${String(error)}`);
      assert.equal((error as UnsupportedProfileError).profile, profile);
      return true;
    };
    try {
      for (const moduleId of MODULES) {
        const kernel = createSqliteKernel({
          path: join(dir, `${moduleId}.db`), moduleId, cursorSecret: 'row18-secret', incarnation: `row18-${moduleId}`,
        });
        kernels.set(moduleId, kernel);
        const bound = kernel.bindNew(grant(moduleId)) as unknown as Row18Bound;
        assert.throws(() => bound.capability('staged-units-v1'), refused('staged-units-v1'), `${moduleId} withholds the staged claim`);
        const port = bound.capability('fenced-writers-v1').port;
        await assert.rejects(port.commitStaged(undefined), refused('staged-units-v1'), `${moduleId} refuses staged commits through the fenced port`);
        await assert.rejects(bound.beginStaged(undefined), refused('staged-units-v1'), `${moduleId} refuses staged attachment`);
        await assert.rejects(bound.commitStaged(undefined), refused('staged-units-v1'), `${moduleId} refuses staged commits`);
        await assert.rejects(bound.declareCoverage('row18-parent', 'row18-child'), refused('visibility-barriers-v1'), `${moduleId} refuses barrier coverage`);
        await assert.rejects(bound.configureLifecycle(undefined), refused('purge-jobs-v1'), `${moduleId} refuses purge lifecycle configuration`);
        await assert.rejects(bound.completePurge('row18-intent'), refused('purge-jobs-v1'), `${moduleId} refuses purge completion`);
      }
    } finally {
      for (const kernel of kernels.values()) {
        try { kernel.close(); } catch { /* already closed */ }
      }
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it('SqliteKernel advertises owner-session claims that diverge from the durable postgres digests', () => {
    const session = new Map(sqliteProfileClaims('session-db', true).map((claim) => [claim.profile as string, claim.digest]));
    const durable = new Map(pgProfileClaims('session-db', true).map((claim) => [claim.profile as string, claim.digest]));
    for (const profile of TRIO) {
      assert.ok(session.has(profile), `session-db advertises ${profile} on sqlite`);
      assert.ok(durable.has(profile), `session-db advertises ${profile} on postgres`);
      assert.notEqual(session.get(profile), durable.get(profile), `${profile} carries a digest distinct from the durable postgres claim`);
    }
  });

  it('SqliteKernel contains poison, refuses unknown manifests and serves bound handles', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-sqlite-row18-poison-'));
    const kernels = new Map<string, SqliteKernel>();
    try {
      for (const moduleId of MODULES) {
        const kernel = createSqliteKernel({
          path: join(dir, `${moduleId}.db`), moduleId, cursorSecret: 'row18-secret', incarnation: `row18-${moduleId}`,
        });
        kernels.set(moduleId, kernel);
        const bound = kernel.bindNew(grant(moduleId)) as unknown as Row18Bound;
        await bound.appendChain('b1', { id: 'e1', bytes: '{"n":1}', hash: 'hash-e-1' }, { kind: 'absent', allocation: '0' });
        await bound.appendChain('b1', { id: 'e2', bytes: '{"n":2}', hash: 'hash-e-2' }, { kind: 'head', hash: 'hash-e-1' });
        const fence = await bound.journalFence();
        const journal = await bound.journalRead('c1', 0, 10);
        const failed = journal.events[0]!.eventId;
        await bound.journalMarkPoison('c1', failed, 'row18 poison probe');
        const stalled = await bound.journalInspect('c1');
        assert.equal(stalled.status, 'stalled', `${moduleId} stalls the poisoned consumer`);
        assert.equal(stalled.failedEvent, failed);
        await assert.rejects(bound.journalCheckpoint('c1', 0, 1, fence), /checkpoint exceeds delivered running progress/, `${moduleId} refuses a checkpoint while stalled`);
        await bound.journalRetry('c1', failed, fence);
        assert.equal((await bound.journalInspect('c1')).status, 'running');
        await assert.rejects(bound.journalCheckpoint('c1', 0, 1, fence), /poison requires authorized redelivery/, `${moduleId} refuses an unauthorized poison checkpoint`);
        await bound.journalRead('c1', 0, 10);
        await bound.journalCheckpoint('c1', 0, 1, fence);
        const cleared = await bound.journalInspect('c1');
        assert.deepEqual([cleared.status, cleared.failedEvent, cleared.cursor], ['running', null, 1], `${moduleId} clears the authorized poison`);
        await assert.rejects(bound.verifyManifest('row18-unknown-manifest'), /unknown retained storage manifest/, `${moduleId} refuses an unknown manifest digest`);
        const primary = kernel.bind(grant(moduleId)) as unknown as Row18Bound;
        await primary.appendChain('b2', { id: 'f1', bytes: '{"n":1}', hash: 'hash-f-1' }, { kind: 'absent', allocation: '0' });
        assert.equal(await primary.readHead('b2'), 'hash-f-1', `${moduleId} serves a bound handle through bind()`);
      }
    } finally {
      for (const kernel of kernels.values()) {
        try { kernel.close(); } catch { /* already closed */ }
      }
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
