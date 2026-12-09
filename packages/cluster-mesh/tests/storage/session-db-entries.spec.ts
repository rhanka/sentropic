// Row 27b (B1-min): reduced session-db session entries on the durable row-18
// SQLite kernel. One entry per (scopeRef, sessionId) records the caller
// (subjectRef) that noted the session; the listing rides the kernel index;
// a session-front commit writes the entry before the engram-memory step.

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { createSqliteKernel, type SqliteKernel } from '../../src/storage/sqlite/index.js';
import { grantFor } from './authority-corpus.js';
import {
  createSessionDbEntries,
  sessionEntryRecordKey,
  sessionSubjectIndexKey,
  SessionDbEntryError,
  type SessionDbEntry,
  type SessionDbEntryKernelPort,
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

const bindPort = (kernel: SqliteKernel, overrides: Record<string, unknown> = {}): SessionDbEntryKernelPort =>
  kernel.bindNew(grantFor({
    moduleId: 'session-db',
    token: 'row27b',
    scope: SCOPE,
    principalId: 'user-1',
    operations: ['read', 'write', 'maintain'],
    ...overrides,
  })) as unknown as SessionDbEntryKernelPort;

const entries = (port: SessionDbEntryKernelPort) => createSessionDbEntries(port);

const caller = (id: string): SubjectRef => ({ kind: 'caller', id });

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
    } finally {
      reopened.close();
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
    const engramMemoryStep = async (entry: SessionDbEntry): Promise<void> => {
      const witness = entries(bindPort(kernel, { token: 'row27b-memory-witness' }));
      const committed = await witness.getSessionEntry(entry.scopeRef, entry.sessionId);
      assert.deepEqual(committed, entry, 'the session-db entry is committed before the memory step runs');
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
    } finally {
      kernel.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
