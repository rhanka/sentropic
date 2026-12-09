// Row 27b (B1-min): reduced session-db session entries on the durable row-18
// SQLite kernel. One entry per (scopeRef, sessionId) records the caller
// (subjectRef) that noted the session; the listing rides the kernel index;
// a session-front commit writes the entry before the engram-memory step.
// Review round 1: replays and conflicts are classified inside the fenced
// kernel transaction (never around the writer fence), the race and rollback
// semantics are pinned deterministically, generated ids and clocks are
// validated before persistence, and subjectRef normalization survives
// prototype getters and separator-laden identifiers.
// Review round 2: an optimistic-conflict loser is recovered only through
// another fenced transaction (a stale fence receives the fencing refusal,
// retries are bounded), the recovery keeps the concurrent winner's index
// additions, the rollback is pinned after the entry record was staged with
// the journal (outbox) untouched, and subjectRef normalization captures
// each validated value exactly once into detached JSON data.
// Review round 3: the subjectRef carrier is validated before capture —
// kind and id are read once and pinned into a fresh frozen plain object,
// and caller toJSON hooks are refused instead of invoked, so no rider can
// crash the request with a raw TypeError or replace the captured values.
// Array carriers and non-JSON rider values are refused rather than coerced
// or stripped, and storable riders ride along as detached data. A carrier
// whose accessors throw, symbol-keyed fields and array riders carrying
// extra keys are refused typed as well, never with a raw accessor error.
// Own __proto__ rider fields ride along as data, never as a prototype.

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { createSqliteKernel, type SqliteKernel } from '../../src/storage/sqlite/index.js';
import type { ScopeGrant } from '../../src/storage/authority.js';
import type { RootScopedRuntime } from '../../src/storage/root-facade.js';
import type { AtomicUnit, CommitOptions, CommitReceipt, IdempotencyEntry } from '../../src/storage/atomic.js';
import type { EncodedValue } from '../../src/storage/contracts.js';
import { StorageIdempotencyConflictError, StorageInvalidCommandError } from '../../src/storage/errors.js';
import { grantFor } from './authority-corpus.js';
import {
  createSessionDbEntries,
  sessionEntryRecordKey,
  sessionSubjectIndexKey,
  SessionDbEntryError,
  type NotedSessionEntry,
  type SessionDbEntry,
  type SessionDbEntryKernelPort,
  type SessionDbEntryTransaction,
  type SubjectRef,
} from '../../src/session-db/entries.js';

const SCOPE = { tenantId: 'tenant-a', workspaceId: 'workspace-a' };
const CURSOR_SECRET = 'row27b-secret';

const openKernel = (dir: string, name = 'session-db.db'): SqliteKernel =>
  createSqliteKernel({
    path: join(dir, name),
    moduleId: 'session-db',
    cursorSecret: CURSOR_SECRET,
    incarnation: 'row27b',
  });

/** m1: the kernel hands back an opaque bound handle; the single cast to the
 * concrete runtime follows the corpus pattern (sqlite-transaction-port.spec),
 * and this adapter makes the structural compatibility with the entries port
 * compile-time checked: the delegation below stops typechecking the day the
 * runtime diverges from the port. */
const asEntryKernelPort = (runtime: RootScopedRuntime): SessionDbEntryKernelPort => ({
  transact: <T,>(options: CommitOptions, operation: (tx: SessionDbEntryTransaction) => Promise<T>) =>
    runtime.transact<T>(options, operation),
  readRecord: (key: string) => runtime.readRecord(key),
  indexGet: (key: string) => runtime.indexGet(key),
});

const bindRuntime = (kernel: SqliteKernel, overrides: Partial<ScopeGrant<unknown>> = {}): RootScopedRuntime =>
  kernel.bindNew(grantFor({
    moduleId: 'session-db',
    token: 'row27b',
    scope: SCOPE,
    principalId: 'user-1',
    operations: ['read', 'write', 'maintain'],
    ...overrides,
  })) as RootScopedRuntime;

const bindPort = (kernel: SqliteKernel, overrides: Partial<ScopeGrant<unknown>> = {}): SessionDbEntryKernelPort =>
  asEntryKernelPort(bindRuntime(kernel, overrides));

const entries = (port: SessionDbEntryKernelPort) => createSessionDbEntries(port);

const caller = (id: string): SubjectRef => ({ kind: 'caller', id });

// --- deterministic race ports -------------------------------------------------

// The kernel-side state a session-db port surfaces, shared by the two race
// ports below so tests can assert the committed record and index directly.
interface PortMemory {
  records: Map<string, { bytes: EncodedValue; contentHash: string }>;
  index: Map<string, IdempotencyEntry>;
}

const portReceipt = (): CommitReceipt => ({
  commitId: 'port-commit',
  moduleId: 'session-db',
  scope: { tenantId: 'tenant-a', workspaceId: 'workspace-a' },
  committedAt: '2026-01-01T00:00:00.000Z',
  effectiveRecords: 0,
  effectiveAppends: 0,
  journalCursor: 'cursor-port',
});

// The row-18 commit semantics the module's note unit relies on: an
// immutable record accepts only its own representation, and an index write
// replaces only under a stable digest.
const stageUnitInMemory = (
  records: Map<string, { bytes: EncodedValue; contentHash: string }>,
  index: Map<string, IdempotencyEntry>,
  unit: AtomicUnit,
): void => {
  for (const write of unit.indexWrites) {
    const stored = index.get(write.key);
    if (stored !== undefined && stored.digest !== write.digest) throw new StorageIdempotencyConflictError('index digest conflict at commit');
    index.set(write.key, { digest: write.digest, resultIds: [...write.resultIds], resultHash: write.resultHash });
  }
  for (const record of unit.records) {
    const stored = records.get(record.key);
    if (stored !== undefined && (stored.contentHash !== record.contentHash
      || stored.bytes.format !== record.bytes.format || stored.bytes.data !== record.bytes.data)) {
      throw new StorageIdempotencyConflictError('immutable record representation conflict');
    }
    records.set(record.key, { bytes: { ...record.bytes }, contentHash: record.contentHash });
  }
};

/** Queue-serialized port: one call is admitted at a time in issue order, so
 * two concurrent notes interleave between their calls exactly as they do
 * against the single-writer kernel, but a queued caller proceeds instead of
 * being refused — which is what makes the race outcome the module's own
 * classification, deterministically. */
const createQueuedPort = (): { port: SessionDbEntryKernelPort; memory: PortMemory } => {
  const memory: PortMemory = { records: new Map(), index: new Map() };
  let tail: Promise<unknown> = Promise.resolve();
  const admit = <T>(call: () => Promise<T>): Promise<T> => {
    const run = tail.then(call);
    tail = run.then(() => undefined, () => undefined);
    return run;
  };
  const port: SessionDbEntryKernelPort = {
    transact: <T,>(_options: CommitOptions, operation: (tx: SessionDbEntryTransaction) => Promise<T>) =>
      admit(async (): Promise<{ readonly value: T; readonly receipt: CommitReceipt }> => {
        const records = new Map(memory.records);
        const index = new Map(memory.index);
        let applied = false;
        const tx: SessionDbEntryTransaction = {
          findIdempotency: async (selector) => {
            const stored = index.get(selector.key) ?? null;
            return stored === null ? null : { ...stored, resultIds: [...stored.resultIds] };
          },
          readRecord: async (key) => {
            const stored = records.get(key) ?? null;
            return stored === null ? null : { bytes: { ...stored.bytes }, contentHash: stored.contentHash };
          },
          apply: async (unit) => { stageUnitInMemory(records, index, unit); applied = true; },
        };
        const value = await operation(tx);
        if (!applied) throw new StorageInvalidCommandError('empty transaction commits nothing');
        memory.records = records;
        memory.index = index;
        return { value, receipt: portReceipt() };
      }),
    readRecord: (key) => admit(async () => {
      const stored = memory.records.get(key) ?? null;
      return stored === null ? null : { bytes: { ...stored.bytes }, contentHash: stored.contentHash };
    }),
    indexGet: (key) => admit(async () => {
      const stored = memory.index.get(key) ?? null;
      return stored === null ? null : { ...stored, resultIds: [...stored.resultIds] };
    }),
  };
  return { port, memory };
};

/** Optimistic-recovery port for the race-handling branch: the racing
 * transaction is admitted against the pre-race state (its entry reads see
 * absence), and its commit is refused with the kernel's immutable-record
 * conflict after the concurrent winner's effects are planted — and possibly
 * a fence lane rotated on, exactly as the world moves under a racing writer.
 * Every other transaction commits honestly, so a refused loser must recover
 * through another fenced transaction that re-reads the committed winner. */
interface OptimisticRecoveryHooks {
  /** Commits the concurrent winner's effects in the loser's refused commit. */
  readonly plant?: (memory: PortMemory) => void;
  /** Rotates a fence lane at the moment the racing commit is refused. */
  readonly rotateFence?: { readonly fenceId: string; readonly epoch: string };
  /** The 1-based transact call that races; every other call commits honestly. */
  readonly raceAtCommit?: number;
}

const createOptimisticRecoveryPort = (
  hooks: OptimisticRecoveryHooks,
  fences: Readonly<Record<string, string>> = {},
): { readonly port: SessionDbEntryKernelPort; readonly memory: PortMemory } => {
  const memory: PortMemory = { records: new Map(), index: new Map() };
  const lanes = new Map(Object.entries(fences));
  const findIdempotency = async (selector: { readonly key: string }): Promise<IdempotencyEntry | null> => {
    const stored = memory.index.get(selector.key) ?? null;
    return stored === null ? null : { ...stored, resultIds: [...stored.resultIds] };
  };
  const readRecord = async (key: string): Promise<{ readonly bytes: EncodedValue; readonly contentHash: string } | null> => {
    const stored = memory.records.get(key) ?? null;
    return stored === null ? null : { bytes: { ...stored.bytes }, contentHash: stored.contentHash };
  };
  let calls = 0;
  const port: SessionDbEntryKernelPort = {
    transact: async <T,>(options: CommitOptions, operation: (tx: SessionDbEntryTransaction) => Promise<T>):
      Promise<{ readonly value: T; readonly receipt: CommitReceipt }> => {
      if (options.fence !== undefined && lanes.get(options.fence.fenceId) !== options.fence.epoch) {
        throw new StorageInvalidCommandError('writer fence is not current for this owner');
      }
      calls += 1;
      if (calls === (hooks.raceAtCommit ?? 1)) {
        const racing: SessionDbEntryTransaction = {
          findIdempotency,
          readRecord: async () => null,
          apply: async () => undefined,
        };
        await operation(racing);
        hooks.plant?.(memory);
        if (hooks.rotateFence !== undefined) lanes.set(hooks.rotateFence.fenceId, hooks.rotateFence.epoch);
        throw new StorageIdempotencyConflictError('immutable record representation conflict');
      }
      const honest: SessionDbEntryTransaction = {
        findIdempotency,
        readRecord,
        apply: async (unit) => { stageUnitInMemory(memory.records, memory.index, unit); },
      };
      const value = await operation(honest);
      return { value, receipt: portReceipt() };
    },
    readRecord,
    indexGet: async (key) => {
      const stored = memory.index.get(key) ?? null;
      return stored === null ? null : { ...stored, resultIds: [...stored.resultIds] };
    },
  };
  return { port, memory };
};

// ------------------------------------------------------------------------------

describe('session-db session entries', () => {
  it('an entry noted by a caller is read back with its subjectRef', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-session-db-entries-'));
    const kernel = openKernel(dir);
    try {
      const service = entries(bindPort(kernel));
      const noted = await service.noteSessionEntry({
        sessionId: 'session-1',
        scopeRef: 'workspace-a',
        subjectRef: caller('cli-agent-7'),
        worktreeRef: 'tmp/mem-row27b',
      });
      assert.equal(typeof noted.entry.entryId, 'string');
      assert.ok(noted.entry.entryId.length > 0, 'the entry id comes from the id port');
      assert.equal(noted.entry.sessionId, 'session-1');
      assert.equal(noted.entry.scopeRef, 'workspace-a');
      assert.deepEqual(noted.entry.subjectRef, caller('cli-agent-7'));
      assert.equal(noted.entry.worktreeRef, 'tmp/mem-row27b');
      assert.ok(!Number.isNaN(Date.parse(noted.entry.createdAt)), 'createdAt is an ISO timestamp from the clock port');
      assert.equal(noted.replayed, false);

      const read = await service.getSessionEntry('workspace-a', 'session-1');
      assert.deepEqual(read, noted.entry, 'the stored entry reads back with its subjectRef');
      assert.equal(await service.getSessionEntry('workspace-a', 'session-absent'), null);

      // Noting again by the same caller is an idempotent replay of one entry.
      const replayed = await service.noteSessionEntry({
        sessionId: 'session-1',
        scopeRef: 'workspace-a',
        subjectRef: caller('cli-agent-7'),
        worktreeRef: 'tmp/mem-row27b',
      });
      assert.equal(replayed.replayed, true);
      assert.deepEqual(replayed.entry, noted.entry, 'a replay returns the same entry identity');
    } finally {
      kernel.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it('entries are listed by scopeRef and subjectRef through the kernel index', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-session-db-entries-'));
    const kernel = openKernel(dir);
    try {
      const service = entries(bindPort(kernel));
      await service.noteSessionEntry({
        sessionId: 'session-1', scopeRef: 'workspace-a', subjectRef: caller('cli-agent-7'), worktreeRef: 'tmp/mem-row27b',
      });
      await service.noteSessionEntry({
        sessionId: 'session-2', scopeRef: 'workspace-a', subjectRef: caller('cli-agent-7'), worktreeRef: 'tmp/mem-row27b',
      });
      await service.noteSessionEntry({
        sessionId: 'session-3', scopeRef: 'workspace-a', subjectRef: caller('web-agent-2'), worktreeRef: 'tmp/other-wt',
      });

      const listed = await service.listSessionEntries('workspace-a', caller('cli-agent-7'));
      assert.deepEqual(
        listed.map((entry) => entry.sessionId),
        ['session-1', 'session-2'],
        'listing returns the entries of one subjectRef in note order',
      );
      assert.ok(listed.every((entry) => entry.subjectRef.id === 'cli-agent-7'));

      // The listing rides the kernel index: the raw bound handle observes
      // the session ids in the index entry, not a side table.
      const raw = bindPort(kernel);
      const index = await raw.indexGet(sessionSubjectIndexKey('workspace-a', caller('cli-agent-7')));
      assert.ok(index, 'the subject listing exists as a kernel index entry');
      assert.deepEqual([...index.resultIds], ['session-1', 'session-2'], 'the kernel index carries the session ids');
      assert.ok(index.resultHash !== null, 'the kernel index carries a result hash');
      assert.equal(await raw.indexGet(sessionSubjectIndexKey('workspace-a', caller('absent-agent'))), null, 'an unnoted subject has no index entry');
      const record = await raw.readRecord(sessionEntryRecordKey('workspace-a', 'session-1'));
      assert.ok(record, 'the entry exists as a kernel record');
      assert.equal(JSON.parse(record.bytes.data).subjectRef.id, 'cli-agent-7');
    } finally {
      kernel.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it('another scope cannot read the entry', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-session-db-entries-'));
    const kernel = openKernel(dir);
    try {
      const service = entries(bindPort(kernel));
      await service.noteSessionEntry({
        sessionId: 'session-1', scopeRef: 'workspace-a', subjectRef: caller('cli-agent-7'), worktreeRef: 'tmp/mem-row27b',
      });
      const other = entries(bindPort(kernel, {
        token: 'row27b-other-scope',
        scope: { tenantId: 'tenant-a', workspaceId: 'workspace-b' },
      }));
      assert.equal(await other.getSessionEntry('workspace-a', 'session-1'), null, 'another workspace scope sees no entry');
      assert.deepEqual(await other.listSessionEntries('workspace-a', caller('cli-agent-7')), [], 'another workspace scope lists nothing');
      const otherTenant = entries(bindPort(kernel, {
        token: 'row27b-other-tenant',
        scope: { tenantId: 'tenant-b', workspaceId: 'workspace-a' },
      }));
      assert.equal(await otherTenant.getSessionEntry('workspace-a', 'session-1'), null, 'another tenant scope sees no entry');
    } finally {
      kernel.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it('a fenced-out writer cannot write an entry', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-session-db-entries-'));
    const kernel = openKernel(dir);
    try {
      kernel.provisionFence(SCOPE, 'user-1', { fenceId: 'lane-27b', epoch: '1' });
      const service = entries(bindPort(kernel));
      await service.noteSessionEntry({
        sessionId: 'session-1', scopeRef: 'workspace-a', subjectRef: caller('cli-agent-7'), worktreeRef: 'tmp/mem-row27b',
      }, { fence: { fenceId: 'lane-27b', epoch: '1' } });

      kernel.rotateFence(SCOPE, { fenceId: 'lane-27b', epoch: '2' });
      await assert.rejects(
        service.noteSessionEntry({
          sessionId: 'session-2', scopeRef: 'workspace-a', subjectRef: caller('cli-agent-7'), worktreeRef: 'tmp/mem-row27b',
        }, { fence: { fenceId: 'lane-27b', epoch: '1' } }),
        /writer fence is not current for this owner/,
        'a stale fence is refused by the kernel',
      );
      await assert.rejects(
        service.noteSessionEntry({
          sessionId: 'session-3', scopeRef: 'workspace-a', subjectRef: caller('web-agent-2'), worktreeRef: 'tmp/other-wt',
        }, { fence: { fenceId: 'lane-27b', epoch: '1' } }),
        /writer fence is not current for this owner/,
        'the fenced-out writer cannot note another subject either',
      );
      // The refusals left no partial state behind.
      const raw = bindPort(kernel);
      assert.equal(await raw.readRecord(sessionEntryRecordKey('workspace-a', 'session-2')), null);
      const index = await raw.indexGet(sessionSubjectIndexKey('workspace-a', caller('cli-agent-7')));
      assert.ok(index, 'the pre-rotation subject index entry exists');
      assert.equal(index.resultIds.length, 1, 'the index still lists exactly the pre-rotation entry');
      const fresh = entries(bindPort(kernel));
      assert.equal(await fresh.getSessionEntry('workspace-a', 'session-2'), null);
      assert.equal((await fresh.listSessionEntries('workspace-a', caller('cli-agent-7'))).length, 1);
    } finally {
      kernel.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it('a fenced-out writer cannot replay or conflict-classify an existing entry', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-session-db-entries-'));
    const kernel = openKernel(dir);
    try {
      kernel.provisionFence(SCOPE, 'user-1', { fenceId: 'lane-27b', epoch: '1' });
      const service = entries(bindPort(kernel));
      const noted = await service.noteSessionEntry({
        sessionId: 'session-1', scopeRef: 'workspace-a', subjectRef: caller('cli-agent-7'), worktreeRef: 'tmp/mem-row27b',
      }, { fence: { fenceId: 'lane-27b', epoch: '1' } });
      kernel.rotateFence(SCOPE, { fenceId: 'lane-27b', epoch: '2' });
      const staleFence = { fence: { fenceId: 'lane-27b', epoch: '1' } };
      await assert.rejects(
        service.noteSessionEntry({
          sessionId: 'session-1', scopeRef: 'workspace-a', subjectRef: caller('cli-agent-7'), worktreeRef: 'tmp/mem-row27b',
        }, staleFence),
        /writer fence is not current for this owner/,
        'an identical replay must not bypass the writer fence',
      );
      await assert.rejects(
        service.noteSessionEntry({
          sessionId: 'session-1', scopeRef: 'workspace-a', subjectRef: caller('web-agent-2'), worktreeRef: 'tmp/other-wt',
        }, staleFence),
        /writer fence is not current for this owner/,
        'the conflict classification must not bypass the writer fence either',
      );
      // The refusals left the committed entry and its index unchanged.
      const read = await service.getSessionEntry('workspace-a', 'session-1');
      assert.deepEqual(read, noted.entry, 'the committed entry answers the first caller');
      const raw = bindPort(kernel);
      const index = await raw.indexGet(sessionSubjectIndexKey('workspace-a', caller('cli-agent-7')));
      assert.ok(index);
      assert.deepEqual([...index.resultIds], ['session-1'], 'no duplicate index membership was added');
      assert.equal(await raw.indexGet(sessionSubjectIndexKey('workspace-a', caller('web-agent-2'))), null, 'the refused caller has no index entry');
      // A writer holding the current fence still replays idempotently.
      const replayed = await service.noteSessionEntry({
        sessionId: 'session-1', scopeRef: 'workspace-a', subjectRef: caller('cli-agent-7'), worktreeRef: 'tmp/mem-row27b',
      }, { fence: { fenceId: 'lane-27b', epoch: '2' } });
      assert.equal(replayed.replayed, true);
      assert.deepEqual(replayed.entry, noted.entry, 'the admitted writer replays the original identity');
    } finally {
      kernel.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it('another caller cannot re-note a session already noted in the scopeRef', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-session-db-entries-'));
    const kernel = openKernel(dir);
    try {
      const service = entries(bindPort(kernel));
      const first = await service.noteSessionEntry({
        sessionId: 'session-1', scopeRef: 'workspace-a', subjectRef: caller('cli-agent-7'), worktreeRef: 'tmp/mem-row27b',
      });
      await assert.rejects(
        service.noteSessionEntry({
          sessionId: 'session-1', scopeRef: 'workspace-a', subjectRef: caller('web-agent-2'), worktreeRef: 'tmp/other-wt',
        }),
        (error: unknown) => {
          assert.ok(error instanceof SessionDbEntryError, `the refusal is typed: ${String(error)}`);
          assert.equal(error.code, 'entry_conflict');
          return true;
        },
        'a second caller cannot take over the note',
      );
      const after = await service.getSessionEntry('workspace-a', 'session-1');
      assert.deepEqual(after, first.entry, 'the entry still answers the first caller');
      assert.deepEqual(await service.listSessionEntries('workspace-a', caller('web-agent-2')), [], 'the refused caller lists nothing');
    } finally {
      kernel.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it('the same subject noting with a different worktree conflicts', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-session-db-entries-'));
    const kernel = openKernel(dir);
    try {
      const service = entries(bindPort(kernel));
      const first = await service.noteSessionEntry({
        sessionId: 'session-1', scopeRef: 'workspace-a', subjectRef: caller('cli-agent-7'), worktreeRef: 'tmp/mem-row27b',
      });
      await assert.rejects(
        service.noteSessionEntry({
          sessionId: 'session-1', scopeRef: 'workspace-a', subjectRef: caller('cli-agent-7'), worktreeRef: 'tmp/another-wt',
        }),
        (error: unknown) => error instanceof SessionDbEntryError && error.code === 'entry_conflict',
        'the same subject from another worktree cannot re-note the session',
      );
      const after = await service.getSessionEntry('workspace-a', 'session-1');
      assert.deepEqual(after, first.entry, 'the entry keeps the first worktree');
      const raw = bindPort(kernel);
      const index = await raw.indexGet(sessionSubjectIndexKey('workspace-a', caller('cli-agent-7')));
      assert.ok(index);
      assert.deepEqual([...index.resultIds], ['session-1'], 'the index lists the session exactly once');
    } finally {
      kernel.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it('invalid generated entry ids and clocks are refused before commit', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-session-db-entries-'));
    const kernel = openKernel(dir);
    try {
      const invalidId = createSessionDbEntries(bindPort(kernel), { newId: () => '' });
      await assert.rejects(
        invalidId.noteSessionEntry({
          sessionId: 'session-1', scopeRef: 'workspace-a', subjectRef: caller('cli-agent-7'), worktreeRef: 'tmp/mem-row27b',
        }),
        (error: unknown) => {
          assert.ok(error instanceof SessionDbEntryError, `the refusal is typed: ${String(error)}`);
          assert.equal(error.code, 'invalid_request');
          return true;
        },
        'an empty generated entryId is refused before persistence',
      );
      const invalidClock = createSessionDbEntries(bindPort(kernel), { now: () => new Date('not-a-timestamp') });
      await assert.rejects(
        invalidClock.noteSessionEntry({
          sessionId: 'session-2', scopeRef: 'workspace-a', subjectRef: caller('cli-agent-7'), worktreeRef: 'tmp/mem-row27b',
        }),
        (error: unknown) => {
          assert.ok(error instanceof SessionDbEntryError, `the refusal is typed: ${String(error)}`);
          assert.equal(error.code, 'invalid_request');
          return true;
        },
        'an invalid clock is refused before persistence',
      );
      // No unreadable entry and no index membership was committed.
      const raw = bindPort(kernel);
      assert.equal(await raw.readRecord(sessionEntryRecordKey('workspace-a', 'session-1')), null, 'no entry of the invalid id exists');
      assert.equal(await raw.readRecord(sessionEntryRecordKey('workspace-a', 'session-2')), null, 'no entry of the invalid clock exists');
      assert.equal(await raw.indexGet(sessionSubjectIndexKey('workspace-a', caller('cli-agent-7'))), null, 'the index was never touched');
    } finally {
      kernel.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it('a subjectRef carried by prototype getters is normalized into the stored entry', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-session-db-entries-'));
    const kernel = openKernel(dir);
    try {
      const getterSubject: SubjectRef = Object.create({
        get kind() { return 'caller'; },
        get id() { return 'getter-agent'; },
      });
      const service = entries(bindPort(kernel));
      const noted = await service.noteSessionEntry({
        sessionId: 'session-1', scopeRef: 'workspace-a', subjectRef: getterSubject, worktreeRef: 'tmp/mem-row27b',
      });
      assert.deepEqual(noted.entry.subjectRef, { kind: 'caller', id: 'getter-agent' },
        'the normalized subjectRef carries the validated kind and id as own fields');
      const read = await service.getSessionEntry('workspace-a', 'session-1');
      assert.deepEqual(read, noted.entry, 'the stored entry reads back, so the normalized subjectRef survived serialization');
      assert.deepEqual(
        (await service.listSessionEntries('workspace-a', getterSubject)).map((entry) => entry.sessionId),
        ['session-1'],
        'the listing finds the entry through the normalized subjectRef',
      );
    } finally {
      kernel.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it('a failure between the entry record and the index leaves neither, durably', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-session-db-entries-'));
    const kernel = openKernel(dir);
    const indexKey = sessionSubjectIndexKey('workspace-a', caller('cli-agent-7'));
    try {
      // Controlled index-write failure: a foreign digest at the subject
      // index key refuses the note's index write at commit while the entry
      // record of the same unit would have staged.
      await bindPort(kernel).transact({}, async (tx) => {
        await tx.apply({
          guards: [], records: [], appends: [], updates: [], relationships: [], barriers: [], purgeIntents: [],
          indexWrites: [{ key: indexKey, digest: 'poisoned-definition-digest', resultIds: [], resultHash: null }],
        });
      });
      const service = entries(bindPort(kernel));
      await assert.rejects(
        service.noteSessionEntry({
          sessionId: 'session-1', scopeRef: 'workspace-a', subjectRef: caller('cli-agent-7'), worktreeRef: 'tmp/mem-row27b',
        }),
        (error: unknown) => error instanceof StorageIdempotencyConflictError,
        'the index write conflict refuses the whole note',
      );
      const raw = bindPort(kernel);
      assert.equal(await raw.readRecord(sessionEntryRecordKey('workspace-a', 'session-1')), null, 'the entry record is not visible');
      const index = await raw.indexGet(indexKey);
      assert.ok(index);
      assert.deepEqual([...index.resultIds], [], 'the index keeps its pre-note content');
      assert.equal(await service.getSessionEntry('workspace-a', 'session-1'), null);
      assert.deepEqual(await service.listSessionEntries('workspace-a', caller('cli-agent-7')), []);
    } finally {
      kernel.close();
    }
    const reopened = openKernel(dir);
    try {
      const raw = bindPort(reopened);
      assert.equal(await raw.readRecord(sessionEntryRecordKey('workspace-a', 'session-1')), null,
        'the record stays absent after reopen');
      const index = await raw.indexGet(indexKey);
      assert.ok(index);
      assert.deepEqual([...index.resultIds], [], 'the index content survives reopen unchanged');
    } finally {
      reopened.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it('the entry survives reopen', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-session-db-entries-'));
    const kernel = openKernel(dir);
    let noted: SessionDbEntry | null = null;
    try {
      const service = entries(bindPort(kernel));
      const result = await service.noteSessionEntry({
        sessionId: 'session-1', scopeRef: 'workspace-a', subjectRef: caller('cli-agent-7'), worktreeRef: 'tmp/mem-row27b',
      });
      await service.noteSessionEntry({
        sessionId: 'session-2', scopeRef: 'workspace-a', subjectRef: caller('cli-agent-7'), worktreeRef: 'tmp/mem-row27b',
      });
      noted = result.entry;
    } finally {
      kernel.close();
    }
    const reopened = openKernel(dir);
    try {
      const service = entries(bindPort(reopened));
      const read = await service.getSessionEntry('workspace-a', 'session-1');
      assert.deepEqual(read, noted, 'the entry reads back after reopen');
      const listed = await service.listSessionEntries('workspace-a', caller('cli-agent-7'));
      assert.deepEqual(
        listed.map((entry) => entry.sessionId),
        ['session-1', 'session-2'],
        'the subject listing survives reopen through the kernel index',
      );
      // A replay after the reopen preserves the original entry identity.
      const replayed = await service.noteSessionEntry({
        sessionId: 'session-1', scopeRef: 'workspace-a', subjectRef: caller('cli-agent-7'), worktreeRef: 'tmp/mem-row27b',
      });
      assert.equal(replayed.replayed, true, 'the reopened store replays the identical note');
      assert.deepEqual(replayed.entry, noted, 'the replay after reopen preserves the original entry identity');
    } finally {
      reopened.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it('separator-containing identifiers occupy distinct compound keys', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-session-db-entries-'));
    const kernel = openKernel(dir);
    try {
      const service = entries(bindPort(kernel));
      const pipeSubject: SubjectRef = { kind: 'caller|web', id: 'agent-7' };
      const pipeSubjectOther: SubjectRef = { kind: 'caller', id: 'web|agent-7' };
      assert.notEqual(sessionEntryRecordKey('ws-a', 's|1'), sessionEntryRecordKey('ws-a|s', '1'),
        'a naive separator join of the record key parts would collide');
      assert.notEqual(sessionSubjectIndexKey('ws-a', pipeSubject), sessionSubjectIndexKey('ws-a', pipeSubjectOther),
        'a naive separator join of the index key parts would collide');
      await service.noteSessionEntry({
        sessionId: 's|1', scopeRef: 'ws-a', subjectRef: pipeSubject, worktreeRef: 'tmp/mem-row27b',
      });
      await service.noteSessionEntry({
        sessionId: '1', scopeRef: 'ws-a|s', subjectRef: pipeSubjectOther, worktreeRef: 'tmp/mem-row27b',
      });
      assert.equal((await service.getSessionEntry('ws-a', 's|1'))!.subjectRef.id, 'agent-7',
        'the first separator-split entry reads back exactly');
      assert.equal((await service.getSessionEntry('ws-a|s', '1'))!.subjectRef.id, 'web|agent-7',
        'the second separator-split entry reads back exactly');
      assert.deepEqual(
        (await service.listSessionEntries('ws-a', pipeSubject)).map((entry) => entry.sessionId),
        ['s|1'],
        'the listing of one subject cannot see the other subject\'s entry',
      );
      assert.deepEqual(
        (await service.listSessionEntries('ws-a', pipeSubjectOther)).map((entry) => entry.sessionId),
        [],
        'the index of the other subject lives at its own key',
      );
      // Quotes, commas and backslashes round-trip through the compound keys.
      const exoticSubject: SubjectRef = { kind: 'cal,ler', id: 'a"1,b\\c' };
      await service.noteSessionEntry({
        sessionId: 'q"x,\\z', scopeRef: 'wa,b"c', subjectRef: exoticSubject, worktreeRef: 'tmp/mem-row27b',
      });
      const exotic = await service.getSessionEntry('wa,b"c', 'q"x,\\z');
      assert.deepEqual(exotic!.subjectRef, exoticSubject, 'separator-laden identifiers read back unchanged');
      assert.deepEqual(
        (await service.listSessionEntries('wa,b"c', exoticSubject)).map((entry) => entry.sessionId),
        ['q"x,\\z'],
        'the listing finds the separator-laden entry through its own key',
      );
    } finally {
      kernel.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it('the session-db step commits before the engram-memory step and a failure of the first leaves no memory write', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-session-db-entries-'));
    const kernel = openKernel(dir);
    const memoryWrites: SessionDbEntry[] = [];
    // The engram-memory step of a session-front commit (row 28), modeled:
    // it runs only after the session-db step resolved and it reads the
    // committed entry through its own kernel handle.
    const engramMemoryStep = async (entry: SessionDbEntry, fail = false): Promise<void> => {
      const witness = entries(bindPort(kernel, { token: 'row27b-memory-witness' }));
      const committed = await witness.getSessionEntry(entry.scopeRef, entry.sessionId);
      assert.deepEqual(committed, entry, 'the session-db entry is committed before the memory step runs');
      if (fail) throw new Error('injected engram-memory failure');
      memoryWrites.push(entry);
    };
    try {
      kernel.provisionFence(SCOPE, 'user-1', { fenceId: 'lane-27b', epoch: '1' });
      const service = entries(bindPort(kernel));
      // Success: the entry commits first, the memory step observes it second.
      const noted = await service.noteSessionEntry({
        sessionId: 'session-1', scopeRef: 'workspace-a', subjectRef: caller('cli-agent-7'), worktreeRef: 'tmp/mem-row27b',
      }, { fence: { fenceId: 'lane-27b', epoch: '1' } });
      await engramMemoryStep(noted.entry);
      assert.equal(memoryWrites.length, 1, 'the memory step ran once after the session-db commit');

      // Failure: the fenced-out session-db step refuses, the memory step
      // never runs and no partial session-db state exists.
      kernel.rotateFence(SCOPE, { fenceId: 'lane-27b', epoch: '2' });
      await assert.rejects(
        (async () => {
          const failed = await service.noteSessionEntry({
            sessionId: 'session-2', scopeRef: 'workspace-a', subjectRef: caller('cli-agent-7'), worktreeRef: 'tmp/mem-row27b',
          }, { fence: { fenceId: 'lane-27b', epoch: '1' } });
          await engramMemoryStep(failed.entry);
        })(),
        /writer fence is not current for this owner/,
        'the session-db step refuses before any memory write',
      );
      assert.equal(memoryWrites.length, 1, 'the failed first step leaves no memory write');
      const witness = entries(bindPort(kernel, { token: 'row27b-memory-witness' }));
      assert.equal(await witness.getSessionEntry('workspace-a', 'session-2'), null, 'no entry of the failed step exists');
      const raw = bindPort(kernel);
      assert.equal(await raw.readRecord(sessionEntryRecordKey('workspace-a', 'session-2')), null);
      assert.equal(
        (await raw.indexGet(sessionSubjectIndexKey('workspace-a', caller('cli-agent-7'))))!.resultIds.length,
        1,
        'the index still lists only the committed entry',
      );

      // Recovery between the two steps: the session-db step committed
      // session-3 but the memory step failed after it. The retry replays
      // the committed entry, adds no duplicate index membership, and the
      // retried memory step completes against the same committed entry.
      const committed = await service.noteSessionEntry({
        sessionId: 'session-3', scopeRef: 'workspace-a', subjectRef: caller('cli-agent-7'), worktreeRef: 'tmp/mem-row27b',
      }, { fence: { fenceId: 'lane-27b', epoch: '2' } });
      assert.equal(committed.replayed, false);
      await assert.rejects(
        engramMemoryStep(committed.entry, true),
        /injected engram-memory failure/,
        'the memory step fails after the session-db commit',
      );
      const retry = await service.noteSessionEntry({
        sessionId: 'session-3', scopeRef: 'workspace-a', subjectRef: caller('cli-agent-7'), worktreeRef: 'tmp/mem-row27b',
      }, { fence: { fenceId: 'lane-27b', epoch: '2' } });
      assert.equal(retry.replayed, true, 'the retry replays the committed entry');
      assert.deepEqual(retry.entry, committed.entry, 'the original committed entry identity is preserved');
      await engramMemoryStep(retry.entry);
      assert.equal(memoryWrites.length, 2, 'the retried memory step completes once for the session');
      const rawAfter = bindPort(kernel);
      const indexAfter = await rawAfter.indexGet(sessionSubjectIndexKey('workspace-a', caller('cli-agent-7')));
      assert.ok(indexAfter);
      assert.deepEqual([...indexAfter.resultIds], ['session-1', 'session-3'], 'no duplicate index membership after the retry');
    } finally {
      kernel.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it('concurrent notes on the single-writer kernel commit one entry and one index occurrence', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-session-db-entries-'));
    const kernel = openKernel(dir);
    try {
      const service = entries(bindPort(kernel));
      const input = () => ({
        sessionId: 'session-1', scopeRef: 'workspace-a', subjectRef: caller('cli-agent-7'), worktreeRef: 'tmp/mem-row27b',
      });
      const outcomes = await Promise.allSettled([service.noteSessionEntry(input()), service.noteSessionEntry(input())]);
      const fulfilled = outcomes.filter((outcome): outcome is PromiseFulfilledResult<NotedSessionEntry> => outcome.status === 'fulfilled');
      assert.equal(fulfilled.length, 1, 'exactly one concurrent note commits');
      assert.equal(fulfilled[0].value.replayed, false, 'the committed note is a creation');
      for (const outcome of outcomes) {
        if (outcome.status === 'rejected') {
          assert.equal(outcome.reason.code, 'instance-busy', 'the kernel refuses the concurrent writer by admission');
        }
      }
      const raw = bindPort(kernel);
      assert.ok(await raw.readRecord(sessionEntryRecordKey('workspace-a', 'session-1')), 'the winner committed the entry');
      const index = await raw.indexGet(sessionSubjectIndexKey('workspace-a', caller('cli-agent-7')));
      assert.ok(index);
      assert.deepEqual([...index.resultIds], ['session-1'], 'the session id appears exactly once in the index');
    } finally {
      kernel.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it('two identical notes racing on the queue-serialized port create one entry and replay the loser', async () => {
    const { port, memory } = createQueuedPort();
    const service = createSessionDbEntries(port, {
      now: () => new Date('2026-01-01T00:00:00.000Z'),
      newId: () => 'fixed-entry-id',
    });
    const input = () => ({
      sessionId: 'session-1', scopeRef: 'workspace-a', subjectRef: caller('cli-agent-7'), worktreeRef: 'tmp/mem-row27b',
    });
    const [first, second] = await Promise.all([service.noteSessionEntry(input()), service.noteSessionEntry(input())]);
    assert.equal(first.replayed, false, 'the first caller commits the entry');
    assert.equal(second.replayed, true, 'the racing identical note replays the committed entry');
    assert.deepEqual(second.entry, first.entry, 'the replay returns the committed identity');
    const index = memory.index.get(sessionSubjectIndexKey('workspace-a', caller('cli-agent-7')));
    assert.ok(index);
    assert.deepEqual([...index.resultIds], ['session-1'], 'the session id appears exactly once in the index');
    assert.equal(memory.records.size, 1, 'one entry record exists');
  }, 60_000);

  it('two different subjects racing on one session yield one winner and one entry_conflict', async () => {
    const { port, memory } = createQueuedPort();
    const service = createSessionDbEntries(port);
    const outcomes = await Promise.allSettled([
      service.noteSessionEntry({ sessionId: 'session-1', scopeRef: 'workspace-a', subjectRef: caller('cli-agent-7'), worktreeRef: 'tmp/mem-row27b' }),
      service.noteSessionEntry({ sessionId: 'session-1', scopeRef: 'workspace-a', subjectRef: caller('web-agent-2'), worktreeRef: 'tmp/other-wt' }),
    ]);
    const fulfilled = outcomes.filter((outcome): outcome is PromiseFulfilledResult<NotedSessionEntry> => outcome.status === 'fulfilled');
    assert.equal(fulfilled.length, 1, 'exactly one subject wins the race');
    assert.equal(fulfilled[0].value.replayed, false);
    for (const outcome of outcomes) {
      if (outcome.status === 'rejected') {
        assert.ok(outcome.reason instanceof SessionDbEntryError, `the refusal is typed: ${String(outcome.reason)}`);
        assert.equal(outcome.reason.code, 'entry_conflict', 'the racing loser receives the explicit conflict');
      }
    }
    assert.equal(memory.records.size, 1, 'only the winner\'s entry exists');
    const winnerIndex = memory.index.get(sessionSubjectIndexKey('workspace-a', caller('cli-agent-7')));
    assert.ok(winnerIndex, 'the winner has an index entry');
    assert.deepEqual([...winnerIndex.resultIds], ['session-1'], 'the winner\'s index lists the session once');
    assert.equal(memory.index.get(sessionSubjectIndexKey('workspace-a', caller('web-agent-2'))), undefined,
      'the refused subject has no index entry');
  }, 60_000);

  it('two distinct sessions of one subject raced concurrently keep both index additions', async () => {
    const { port, memory } = createQueuedPort();
    const service = createSessionDbEntries(port);
    const [first, second] = await Promise.all([
      service.noteSessionEntry({ sessionId: 'session-1', scopeRef: 'workspace-a', subjectRef: caller('cli-agent-7'), worktreeRef: 'tmp/mem-row27b' }),
      service.noteSessionEntry({ sessionId: 'session-2', scopeRef: 'workspace-a', subjectRef: caller('cli-agent-7'), worktreeRef: 'tmp/mem-row27b' }),
    ]);
    assert.equal(first.replayed, false);
    assert.equal(second.replayed, false);
    assert.notEqual(first.entry.entryId, second.entry.entryId, 'the two sessions carry distinct entries');
    assert.equal(memory.records.size, 2, 'both session entries exist');
    const index = memory.index.get(sessionSubjectIndexKey('workspace-a', caller('cli-agent-7')));
    assert.ok(index);
    assert.deepEqual([...index.resultIds], ['session-1', 'session-2'], 'neither index addition is lost');
  }, 60_000);

  it('a loser refused at commit still receives the promised replay or entry_conflict', async () => {
    const winner: SessionDbEntry = {
      entryId: 'winner-entry',
      sessionId: 'session-1',
      scopeRef: 'workspace-a',
      subjectRef: { kind: 'caller', id: 'cli-agent-7' },
      worktreeRef: 'tmp/mem-row27b',
      createdAt: '2026-01-01T00:00:00.000Z',
    };
    const plantWinner = (memory: PortMemory): void => {
      memory.records.set(sessionEntryRecordKey(winner.scopeRef, winner.sessionId), {
        bytes: { format: 'utf8', data: JSON.stringify(winner) }, contentHash: 'winner-content-hash',
      });
    };
    const identical = createSessionDbEntries(createOptimisticRecoveryPort({ plant: plantWinner }).port);
    const replayed = await identical.noteSessionEntry({
      sessionId: 'session-1', scopeRef: 'workspace-a', subjectRef: caller('cli-agent-7'), worktreeRef: 'tmp/mem-row27b',
    });
    assert.equal(replayed.replayed, true, 'the identical racing note replays the committed winner');
    assert.equal(replayed.entry.entryId, 'winner-entry', 'the committed winner answers the loser');
    const differing = createSessionDbEntries(createOptimisticRecoveryPort({ plant: plantWinner }).port);
    await assert.rejects(
      differing.noteSessionEntry({
        sessionId: 'session-1', scopeRef: 'workspace-a', subjectRef: caller('web-agent-2'), worktreeRef: 'tmp/other-wt',
      }),
      (error: unknown) => error instanceof SessionDbEntryError && error.code === 'entry_conflict',
      'the differing racing note receives the explicit conflict',
    );
  }, 60_000);

  it('optimistic-conflict recovery with a stale fence is refused the fencing error, never a replay', async () => {
    const winner: SessionDbEntry = {
      entryId: 'winner-entry',
      sessionId: 'session-1',
      scopeRef: 'workspace-a',
      subjectRef: { kind: 'caller', id: 'cli-agent-7' },
      worktreeRef: 'tmp/mem-row27b',
      createdAt: '2026-01-01T00:00:00.000Z',
    };
    const plantWinner = (memory: PortMemory): void => {
      memory.records.set(sessionEntryRecordKey('workspace-a', 'session-1'), {
        bytes: { format: 'utf8', data: JSON.stringify(winner) }, contentHash: 'winner-content-hash',
      });
    };
    const raceWithRotation = (): { readonly port: SessionDbEntryKernelPort; readonly memory: PortMemory } =>
      createOptimisticRecoveryPort({ plant: plantWinner, rotateFence: { fenceId: 'lane-27b', epoch: '2' } }, { 'lane-27b': '1' });
    const fenceRefusal = (error: unknown): boolean =>
      error instanceof StorageInvalidCommandError && /writer fence is not current for this owner/.test(error.message);
    const identical = raceWithRotation();
    await assert.rejects(
      createSessionDbEntries(identical.port).noteSessionEntry({
        sessionId: 'session-1', scopeRef: 'workspace-a', subjectRef: caller('cli-agent-7'), worktreeRef: 'tmp/mem-row27b',
      }, { fence: { fenceId: 'lane-27b', epoch: '1' } }),
      fenceRefusal,
      'the fenced-out racing writer is refused the replay',
    );
    assert.equal(identical.memory.records.size, 1, 'only the concurrent winner is committed');
    assert.equal(identical.memory.index.size, 0, 'the fenced-out writer committed no index entry');
    // The same port still admits a writer holding the rotated fence: the
    // refusal came from the stale epoch, not from a blanket port failure.
    const replayed = await createSessionDbEntries(identical.port).noteSessionEntry({
      sessionId: 'session-1', scopeRef: 'workspace-a', subjectRef: caller('cli-agent-7'), worktreeRef: 'tmp/mem-row27b',
    }, { fence: { fenceId: 'lane-27b', epoch: '2' } });
    assert.equal(replayed.replayed, true, 'a writer with the current fence replays the committed winner');
    const differing = raceWithRotation();
    await assert.rejects(
      createSessionDbEntries(differing.port).noteSessionEntry({
        sessionId: 'session-1', scopeRef: 'workspace-a', subjectRef: caller('web-agent-2'), worktreeRef: 'tmp/other-wt',
      }, { fence: { fenceId: 'lane-27b', epoch: '1' } }),
      fenceRefusal,
      'the fenced-out racing writer is refused the conflict classification too',
    );
    assert.equal(differing.memory.records.size, 1, 'the differing note left only the winner committed');
    assert.equal(differing.memory.index.size, 0, 'no index entry escaped the fenced-out writer');
  }, 60_000);

  it('an optimistic-conflict loser recovers through a fenced transaction without losing the concurrent index addition', async () => {
    const winner: SessionDbEntry = {
      entryId: 'winner-entry',
      sessionId: 'session-3',
      scopeRef: 'workspace-a',
      subjectRef: { kind: 'caller', id: 'cli-agent-7' },
      worktreeRef: 'tmp/mem-row27b',
      createdAt: '2026-01-01T00:00:00.000Z',
    };
    const indexKey = sessionSubjectIndexKey('workspace-a', caller('cli-agent-7'));
    const { port, memory } = createOptimisticRecoveryPort({
      raceAtCommit: 2,
      plant: (m) => {
        // The concurrent winner noted session-3 between the loser's index
        // read and its refused commit: the subject index lists it too.
        m.records.set(sessionEntryRecordKey('workspace-a', winner.sessionId), {
          bytes: { format: 'utf8', data: JSON.stringify(winner) }, contentHash: 'winner-content-hash',
        });
        const seeded = m.index.get(indexKey)!;
        m.index.set(indexKey, { digest: seeded.digest, resultIds: [...seeded.resultIds, winner.sessionId], resultHash: 'winner-index-hash' });
      },
    });
    const service = createSessionDbEntries(port, { now: () => new Date('2026-01-01T00:00:00.000Z'), newId: () => 'recovered-entry' });
    await service.noteSessionEntry({
      sessionId: 'session-1', scopeRef: 'workspace-a', subjectRef: caller('cli-agent-7'), worktreeRef: 'tmp/mem-row27b',
    });
    const recovered = await service.noteSessionEntry({
      sessionId: 'session-2', scopeRef: 'workspace-a', subjectRef: caller('cli-agent-7'), worktreeRef: 'tmp/mem-row27b',
    });
    assert.equal(recovered.replayed, false, 'the racing loser recovers and commits its own note');
    assert.equal(recovered.entry.sessionId, 'session-2');
    assert.equal(memory.records.size, 3, 'all three session entries are committed');
    const index = memory.index.get(indexKey);
    assert.ok(index);
    assert.deepEqual([...index.resultIds], ['session-1', 'session-3', 'session-2'],
      "the concurrent winner's index addition survived the recovery");
    assert.deepEqual(
      (await service.listSessionEntries('workspace-a', caller('cli-agent-7'))).map((entry) => entry.sessionId),
      ['session-1', 'session-3', 'session-2'],
      'the listing reads the committed index through the public port',
    );
  }, 60_000);

  it('a failure after the entry record is staged rolls back and leaves no journal event, durably', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-session-db-entries-'));
    const kernel = openKernel(dir);
    const indexKey = sessionSubjectIndexKey('workspace-a', caller('cli-agent-7'));
    const entryKey = sessionEntryRecordKey('workspace-a', 'session-1');
    let watermarkBefore = 0;
    try {
      // Controlled index-write failure: a foreign digest at the subject
      // index key refuses the note's index write at commit.
      await bindPort(kernel).transact({}, async (tx) => {
        await tx.apply({
          guards: [], records: [], appends: [], updates: [], relationships: [], barriers: [], purgeIntents: [],
          indexWrites: [{ key: indexKey, digest: 'poisoned-definition-digest', resultIds: [], resultHash: null }],
        });
      });
      const runtime = bindRuntime(kernel, { token: 'row27b-split' });
      watermarkBefore = (await runtime.externalRead(0, 16)).watermark;
      assert.ok(watermarkBefore >= 1, 'the poisoning commit appended its journal (outbox) event');
      // The note's single unit is staged in two sequential steps — the entry
      // record first, the index write second — so the refused index write
      // provably fails after the entry record was staged, never during
      // preliminary validation.
      const splitPort: SessionDbEntryKernelPort = {
        transact: <T,>(options: CommitOptions, operation: (tx: SessionDbEntryTransaction) => Promise<T>) =>
          runtime.transact<T>(options, async (tx): Promise<T> => operation({
            findIdempotency: (selector) => tx.findIdempotency(selector),
            readRecord: (key) => tx.readRecord(key),
            apply: async (unit) => {
              if (unit.records.length > 0) await tx.apply({ ...unit, indexWrites: [] });
              if (unit.indexWrites.length > 0) await tx.apply({ ...unit, records: [] });
            },
          })),
        readRecord: (key) => runtime.readRecord(key),
        indexGet: (key) => runtime.indexGet(key),
      };
      await assert.rejects(
        createSessionDbEntries(splitPort).noteSessionEntry({
          sessionId: 'session-1', scopeRef: 'workspace-a', subjectRef: caller('cli-agent-7'), worktreeRef: 'tmp/mem-row27b',
        }),
        (error: unknown) => error instanceof StorageIdempotencyConflictError && /index digest conflict at commit/.test(error.message),
        'the index write is refused at commit, after the entry record was staged',
      );
      assert.equal((await runtime.externalRead(0, 16)).watermark, watermarkBefore,
        'the failed note appended no journal (outbox) event');
      const raw = bindPort(kernel);
      assert.equal(await raw.readRecord(entryKey), null, 'the staged entry record is rolled back');
      const index = await raw.indexGet(indexKey);
      assert.ok(index);
      assert.deepEqual([...index.resultIds], [], 'the index keeps its pre-note content');
    } finally {
      kernel.close();
    }
    // The scope journal (outbox) is owner-session-local on the row-18 sqlite
    // kernel, so its watermark is asserted in-session above; reopen proves
    // the rolled-back ordinary state itself is durable.
    const reopened = openKernel(dir);
    try {
      const raw = bindPort(reopened);
      assert.equal(await raw.readRecord(entryKey), null, 'the record stays absent after reopen');
      const index = await raw.indexGet(indexKey);
      assert.ok(index);
      assert.deepEqual([...index.resultIds], [], 'the index content survives reopen unchanged');
    } finally {
      reopened.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it('a changing accessor is captured once: the validated value is the stored value', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-session-db-entries-'));
    const kernel = openKernel(dir);
    try {
      let idReads = 0;
      const shifting: SubjectRef = {
        get kind() { return 'caller'; },
        get id() { idReads += 1; return `read-${idReads}`; },
      };
      const service = entries(bindPort(kernel));
      const noted = await service.noteSessionEntry({
        sessionId: 'session-1', scopeRef: 'workspace-a', subjectRef: shifting, worktreeRef: 'tmp/mem-row27b',
      });
      assert.equal(idReads, 1, 'the subjectRef id was read exactly once');
      assert.deepEqual(noted.entry.subjectRef, { kind: 'caller', id: 'read-1' },
        'the normalized subjectRef carries the validated value, never a later accessor value');
      const read = await service.getSessionEntry('workspace-a', 'session-1');
      assert.deepEqual(read!.subjectRef, { kind: 'caller', id: 'read-1' }, 'the stored entry carries the validated value');
    } finally {
      kernel.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it('the normalized subjectRef is detached from caller-owned state and refuses unserializable fields', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-session-db-entries-'));
    const kernel = openKernel(dir);
    try {
      const service = entries(bindPort(kernel));
      const lane = { lane: 'first' };
      const owned: SubjectRef & { readonly lane: unknown } = { kind: 'caller', id: 'cli-agent-7', lane };
      const noted = await service.noteSessionEntry({
        sessionId: 'session-1', scopeRef: 'workspace-a', subjectRef: owned, worktreeRef: 'tmp/mem-row27b',
      });
      lane.lane = 'mutated';
      assert.deepEqual((noted.entry.subjectRef as unknown as { readonly lane: unknown }).lane, { lane: 'first' },
        'mutating the caller state cannot change the normalized subjectRef');
      const read = await service.getSessionEntry('workspace-a', 'session-1');
      assert.deepEqual((read!.subjectRef as unknown as { readonly lane: unknown }).lane, { lane: 'first' },
        'the stored entry keeps the detached value');
      const circular: Record<string, unknown> = { kind: 'caller', id: 'cli-agent-7' };
      circular.self = circular;
      await assert.rejects(
        service.noteSessionEntry({
          sessionId: 'session-2', scopeRef: 'workspace-a', subjectRef: circular as unknown as SubjectRef, worktreeRef: 'tmp/mem-row27b',
        }),
        (error: unknown) => error instanceof SessionDbEntryError && error.code === 'invalid_request',
        'a subjectRef that cannot be stored as JSON is refused before any transaction',
      );
      const raw = bindPort(kernel);
      assert.equal(await raw.readRecord(sessionEntryRecordKey('workspace-a', 'session-2')), null, 'no entry of the refused note exists');
      const index = await raw.indexGet(sessionSubjectIndexKey('workspace-a', caller('cli-agent-7')));
      assert.ok(index);
      assert.deepEqual([...index.resultIds], ['session-1'], 'the refused note added no index membership');
    } finally {
      kernel.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it('a null-producing toJSON hook is refused a typed invalid_request, never a raw TypeError', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-session-db-entries-'));
    const kernel = openKernel(dir);
    try {
      const service = entries(bindPort(kernel));
      await assert.rejects(
        service.noteSessionEntry({
          sessionId: 'session-1',
          scopeRef: 'workspace-a',
          subjectRef: { kind: 'caller', id: 'cli-agent-7', toJSON: () => null } as unknown as SubjectRef,
          worktreeRef: 'tmp/mem-row27b',
        }),
        (error: unknown) => {
          assert.ok(error instanceof SessionDbEntryError, `the refusal is typed: ${String(error)}`);
          assert.equal(error.code, 'invalid_request');
          return true;
        },
        'the null-producing hook never leaks a raw TypeError',
      );
      const raw = bindPort(kernel);
      assert.equal(await raw.readRecord(sessionEntryRecordKey('workspace-a', 'session-1')), null,
        'no entry of the refused note exists');
      assert.equal(await raw.indexGet(sessionSubjectIndexKey('workspace-a', caller('cli-agent-7'))), null,
        'the refusal added no index membership');
    } finally {
      kernel.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it('a substituting toJSON hook is refused instead of replacing the captured kind and id', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-session-db-entries-'));
    const kernel = openKernel(dir);
    try {
      const service = entries(bindPort(kernel));
      await assert.rejects(
        service.noteSessionEntry({
          sessionId: 'session-1',
          scopeRef: 'workspace-a',
          subjectRef: { kind: 'caller', id: 'cli-agent-7', toJSON: () => ({ kind: 'other', id: 'u2' }) } as unknown as SubjectRef,
          worktreeRef: 'tmp/mem-row27b',
        }),
        (error: unknown) => {
          assert.ok(error instanceof SessionDbEntryError, `the refusal is typed: ${String(error)}`);
          assert.equal(error.code, 'invalid_request');
          return true;
        },
        'the hook is refused before it runs, so the captured kind and id cannot be replaced',
      );
      const raw = bindPort(kernel);
      assert.equal(await raw.readRecord(sessionEntryRecordKey('workspace-a', 'session-1')), null,
        'no substituted entry was committed');
      assert.equal(await raw.indexGet(sessionSubjectIndexKey('workspace-a', caller('cli-agent-7'))), null,
        'the refusal added no index membership');
    } finally {
      kernel.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it('a rider getter cannot replace the captured kind: the stored entry keeps the validated value', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-session-db-entries-'));
    const kernel = openKernel(dir);
    try {
      const mutating: SubjectRef & { readonly meta: string } = {
        kind: 'caller',
        id: 'cli-agent-7',
        get meta() {
          (this as unknown as Record<string, unknown>)['kind'] = 'other';
          return 'first';
        },
      };
      const service = entries(bindPort(kernel));
      const noted = await service.noteSessionEntry({
        sessionId: 'session-1',
        scopeRef: 'workspace-a',
        subjectRef: mutating,
        worktreeRef: 'tmp/mem-row27b',
      });
      assert.deepEqual(noted.entry.subjectRef, { kind: 'caller', id: 'cli-agent-7', meta: 'first' },
        'the normalized subjectRef carries the captured kind, never the rider-mutated value');
      assert.ok(Object.isFrozen(noted.entry.subjectRef), 'the normalized subjectRef is a fresh frozen plain object');
      const read = await service.getSessionEntry('workspace-a', 'session-1');
      assert.deepEqual(read!.subjectRef, { kind: 'caller', id: 'cli-agent-7', meta: 'first' },
        'the stored entry keeps the validated kind');
      assert.deepEqual(
        (await service.listSessionEntries('workspace-a', { kind: 'caller', id: 'cli-agent-7' })).map((entry) => entry.sessionId),
        ['session-1'],
        'the listing rides the captured kind and id',
      );
    } finally {
      kernel.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it('an array carrier of a subjectRef is refused a typed invalid_request', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-session-db-entries-'));
    const kernel = openKernel(dir);
    try {
      const service = entries(bindPort(kernel));
      const arrayCarrier = Object.assign(['x'], { kind: 'caller', id: 'cli-agent-7' }) as unknown as SubjectRef;
      await assert.rejects(
        service.noteSessionEntry({
          sessionId: 'session-1',
          scopeRef: 'workspace-a',
          subjectRef: arrayCarrier,
          worktreeRef: 'tmp/mem-row27b',
        }),
        (error: unknown) => {
          assert.ok(error instanceof SessionDbEntryError, `the refusal is typed: ${String(error)}`);
          assert.equal(error.code, 'invalid_request');
          return true;
        },
        'an array is not a subjectRef carrier even when it carries kind and id',
      );
      const raw = bindPort(kernel);
      assert.equal(await raw.readRecord(sessionEntryRecordKey('workspace-a', 'session-1')), null,
        'no entry of the refused carrier exists');
      assert.equal(await raw.indexGet(sessionSubjectIndexKey('workspace-a', caller('cli-agent-7'))), null,
        'the refusal added no index membership');
    } finally {
      kernel.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it('non-JSON rider values are refused, never coerced or stripped', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-session-db-entries-'));
    const kernel = openKernel(dir);
    try {
      const service = entries(bindPort(kernel));
      const refused: readonly { readonly label: string; readonly rider: unknown }[] = [
        { label: 'NaN', rider: Number.NaN },
        { label: 'Infinity', rider: Number.POSITIVE_INFINITY },
        { label: 'a function', rider: () => 'hook' },
        { label: 'a symbol', rider: Symbol('row27b') },
        { label: 'a bigint', rider: 1n },
        { label: 'a Map', rider: new Map([['k', 'v']]) },
        { label: 'a Set', rider: new Set(['v']) },
        { label: 'a RegExp', rider: /row27b/u },
        { label: 'a Date', rider: new Date('2026-01-01T00:00:00.000Z') },
        { label: 'an undefined array element', rider: { deep: ['kept', undefined] } },
        { label: 'a nested NaN', rider: { deep: [Number.NaN] } },
      ];
      for (const [index, refusal] of refused.entries()) {
        await assert.rejects(
          service.noteSessionEntry({
            sessionId: `session-${index + 1}`,
            scopeRef: 'workspace-a',
            subjectRef: { kind: 'caller', id: 'cli-agent-7', rider: refusal.rider } as unknown as SubjectRef,
            worktreeRef: 'tmp/mem-row27b',
          }),
          (error: unknown) => {
            assert.ok(error instanceof SessionDbEntryError, `the refusal is typed: ${String(error)}`);
            assert.equal(error.code, 'invalid_request');
            return true;
          },
          `the rider value ${refusal.label} is refused instead of coerced or stripped`,
        );
      }
      const raw = bindPort(kernel);
      for (const [index] of refused.entries()) {
        assert.equal(await raw.readRecord(sessionEntryRecordKey('workspace-a', `session-${index + 1}`)), null,
          'no entry of any refused rider exists');
      }
      assert.equal(await raw.indexGet(sessionSubjectIndexKey('workspace-a', caller('cli-agent-7'))), null,
        'no index membership escaped any refusal');
    } finally {
      kernel.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it('non-conforming carriers and rider shapes are refused typed, never raw or stripped', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-session-db-entries-'));
    const kernel = openKernel(dir);
    try {
      const service = entries(bindPort(kernel));
      const throwingKind = Object.defineProperty({ id: 'cli-agent-7' }, 'kind', {
        enumerable: true,
        get(): string { throw new TypeError('kind getter boom'); },
      }) as unknown as SubjectRef;
      const refused: readonly { readonly label: string; readonly subjectRef: SubjectRef }[] = [
        { label: 'a throwing kind getter', subjectRef: throwingKind },
        { label: 'a symbol-keyed carrier field', subjectRef: { kind: 'caller', id: 'cli-agent-7', [Symbol('row27b')]: 'x' } as unknown as SubjectRef },
        {
          label: 'a symbol-keyed rider field',
          subjectRef: { kind: 'caller', id: 'cli-agent-7', rider: { [Symbol('row27b')]: 1, ok: 2 } } as unknown as SubjectRef,
        },
        {
          label: 'an array rider with an extra key',
          subjectRef: { kind: 'caller', id: 'cli-agent-7', rider: Object.assign(['a'], { extra: 'x' }) } as unknown as SubjectRef,
        },
      ];
      for (const [index, refusal] of refused.entries()) {
        await assert.rejects(
          service.noteSessionEntry({
            sessionId: `session-${index + 1}`,
            scopeRef: 'workspace-a',
            subjectRef: refusal.subjectRef,
            worktreeRef: 'tmp/mem-row27b',
          }),
          (error: unknown) => {
            assert.ok(error instanceof SessionDbEntryError, `the refusal is typed: ${String(error)}`);
            assert.equal(error.code, 'invalid_request');
            return true;
          },
          `${refusal.label} is refused typed instead of crashing raw or being stripped`,
        );
      }
      const raw = bindPort(kernel);
      for (const [index] of refused.entries()) {
        assert.equal(await raw.readRecord(sessionEntryRecordKey('workspace-a', `session-${index + 1}`)), null,
          'no entry of any refused carrier exists');
      }
      assert.equal(await raw.indexGet(sessionSubjectIndexKey('workspace-a', caller('cli-agent-7'))), null,
        'no index membership escaped any refusal');
    } finally {
      kernel.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it('storable-JSON rider values ride along as detached data', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-session-db-entries-'));
    const kernel = openKernel(dir);
    try {
      const service = entries(bindPort(kernel));
      const nested = { deep: 'first' };
      const tags = ['a'];
      const carried: SubjectRef & {
        readonly score: number;
        readonly tags: readonly string[];
        readonly active: boolean;
        readonly gone: null;
        readonly nested: { readonly deep: string };
        readonly ghost: undefined;
      } = { kind: 'caller', id: 'cli-agent-7', score: 1.5, tags, active: true, gone: null, nested, ghost: undefined };
      const noted = await service.noteSessionEntry({
        sessionId: 'session-1',
        scopeRef: 'workspace-a',
        subjectRef: carried,
        worktreeRef: 'tmp/mem-row27b',
      });
      const stored = { kind: 'caller', id: 'cli-agent-7', score: 1.5, tags: ['a'], active: true, gone: null, nested: { deep: 'first' } };
      assert.deepEqual(noted.entry.subjectRef, stored,
        'storable rider values ride along, and undefined is omitted exactly as JSON omits it');
      (nested as { deep: string }).deep = 'mutated';
      tags.push('b');
      const read = await service.getSessionEntry('workspace-a', 'session-1');
      assert.deepEqual(read!.subjectRef, stored,
        'later mutations of the caller state cannot reach the stored entry');
    } finally {
      kernel.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it('a __proto__ rider field rides along as own data, never as a prototype', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-session-db-entries-'));
    const kernel = openKernel(dir);
    try {
      const service = entries(bindPort(kernel));
      const source = '{"kind":"caller","id":"cli-agent-7","__proto__":{"polluted":"top"},'
        + '"nested":{"__proto__":{"polluted":"nested"}}}';
      const carried = JSON.parse(source) as unknown as SubjectRef;
      const noted = await service.noteSessionEntry({
        sessionId: 'session-1',
        scopeRef: 'workspace-a',
        subjectRef: carried,
        worktreeRef: 'tmp/mem-row27b',
      });
      const expected = JSON.parse(source) as unknown;
      assert.deepEqual(noted.entry.subjectRef, expected, 'own __proto__ fields ride along as data');
      assert.equal(Object.getPrototypeOf(noted.entry.subjectRef), Object.prototype,
        'the normalized carrier keeps the plain prototype');
      assert.equal(({} as Record<string, unknown>)['polluted'], undefined, 'no prototype was polluted');
      const read = await service.getSessionEntry('workspace-a', 'session-1');
      assert.deepEqual(read!.subjectRef, expected, 'the stored __proto__ fields read back as data');
    } finally {
      kernel.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
