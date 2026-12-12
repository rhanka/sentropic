// Row 21 (6A-S1c) RED: the R12 /memory access port over the neutral scoped
// store — D17=degraded with banner, restart-safe causal outbox drain, the
// session-db citation seam on session-front ingest, and the Point 6A write gate
// (Track-controlled non-overwrite + concurrent offline template refusal).
// The scoped store and the session-db are backed by real fenced SqliteKernels
// ('engram-memory' and 'session-db'), so atomicity, the zero-sidecar-table rule,
// in-transaction guard enforcement and storage-level Track witness denial are
// observed on the actual file, not on a fake.

import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createSqliteKernel, sqliteProfileClaims, type SqliteKernel } from '../../src/storage/sqlite/index.js';
import type { AtomicUnit } from '../../src/storage/atomic.js';
import { assertMemoryTrackOverwrite } from '../../src/engram-memory/postgres.js';
import { grantFor } from '../storage/authority-corpus.js';
import {
  createMemoryAccessPort,
  MAX_PROBE_BUDGET_MS,
  MEMORY_PROJECTION_OUTBOX_KIND,
  MemoryCommitGuardError,
  resolveProbeBudgetMs,
  type DomainBlindRecordEnvelope,
  type MemoryAccessAuditEvent,
  type MemoryCommitGuard,
  type MemoryScopedStorePort,
  type OutboxMutationIntent,
  type ScopedOutboxUnit,
  type SessionDbEntry,
  type SessionDbPort,
  type SessionFrontIngestInput,
} from '../../src/memory/access-port.js';
import { templateHeadKey, trackControlMarkerKey } from '../../src/memory/track-guard.js';
import { createMemoryNamespaceModule } from '../../src/compose/memory.js';
import { disabledNamespaceModule } from '../../src/compose/disabled.js';

const OUTBOX_CHAIN = 'memory-projection-outbox';
const STORE_ID = 'store-r21';
const FENCE_ID = 'fence-r21';
const SCOPE = { tenantId: 'tenant-r21', workspaceId: 'workspace-r21' };

const sha256 = (data: string): string => createHash('sha256').update(data, 'utf8').digest('hex');
const digest = (data: string): `sha256:${string}` => `sha256:${sha256(data)}`;

const emptyUnit = (): AtomicUnit => ({
  guards: [], records: [], appends: [], updates: [], relationships: [], barriers: [], purgeIntents: [], indexWrites: [],
});

interface TestTx {
  apply(unit: AtomicUnit): Promise<void>;
  readHead(chainId: string): Promise<string | null>;
  readRecord(key: string): Promise<{ readonly bytes: { readonly format: string; readonly data: string }; readonly contentHash: string } | null>;
  readAggregate(key: string): Promise<{ readonly version: number; readonly value: { readonly format: string; readonly data: string } } | null>;
}

interface TestBound {
  transact<T>(options: { idempotencyKey?: string }, operation: (tx: TestTx) => Promise<T>): Promise<{
    readonly value: T;
    readonly receipt: { readonly commitId: string; readonly journalCursor: string };
  }>;
  readRecord(key: string): Promise<{ readonly bytes: { readonly format: string; readonly data: string }; readonly contentHash: string } | null>;
  readAggregate(key: string): Promise<{ readonly version: number; readonly value: { readonly format: string; readonly data: string } } | null>;
  readChain(chainId: string): Promise<readonly { readonly id: string; readonly seq: number; readonly hash: string; readonly bytes: string }[]>;
}

interface SqliteBacked {
  readonly kernel: SqliteKernel;
  readonly bound: TestBound;
  readonly store: MemoryScopedStorePort;
}

const seqKey = (): string => JSON.stringify(['memory-projection-outbox-seq-v1', STORE_ID, FENCE_ID]);
const intentKeyOf = (idempotencyKey: string): string => JSON.stringify(['memory-commit-intent-v1', idempotencyKey]);

/** The scoped store port over a real fenced SqliteKernel: records, outbox chain
 * appends, aggregate updates, guard expectations and the durable replay intent
 * commit in one kernel transaction; the causal sequence is allocated inside
 * that transaction; the Track overwrite witness is denied at storage-commit
 * time inside the same transaction. */
const openScopedStore = (path: string, moduleId: 'engram-memory' | 'session-db'): SqliteBacked => {
  const kernel = createSqliteKernel({ path, moduleId });
  const grant = grantFor({
    moduleId, token: `r21-${moduleId}`, scope: SCOPE, principalId: 'principal-r21', operations: ['read', 'write', 'maintain'],
  });
  const bound = kernel.bindNew(grant) as unknown as TestBound;
  const store: MemoryScopedStorePort = {
    commitAtomic: async ({ records = [], outboxUnits = [], updates = [], guards = [], idempotencyKey }) => {
      // Durable, kernel-authoritative replay receipt: an identical retry of the
      // same operation identity returns the original commit and never allocates
      // a new causal sequence.
      const inputHash = sha256(JSON.stringify({ records, outboxUnits, updates, guards }));
      const intentKey = intentKeyOf(idempotencyKey);
      const existing = await bound.readRecord(intentKey);
      if (existing) {
        const stored = JSON.parse(existing.bytes.data) as {
          readonly inputHash: string;
          readonly commitId: string;
          readonly journalCursor: string;
          readonly units: readonly ScopedOutboxUnit[];
        };
        if (stored.inputHash !== inputHash) throw new Error('idempotency key reused with a divergent unit');
        return { commitId: stored.commitId, journalCursor: stored.journalCursor, units: stored.units };
      }
      const commitId = `commit-${sha256(JSON.stringify([STORE_ID, FENCE_ID, idempotencyKey, inputHash])).slice(0, 32)}`;
      const { value: units } = await bound.transact({ idempotencyKey }, async (tx) => {
        // Guard expectations are re-enforced INSIDE the transaction (TOCTOU-free).
        const failures: { guard: MemoryCommitGuard; detail: string }[] = [];
        for (const guard of guards) {
          if (guard.kind === 'incumbent-hash') {
            const row = await tx.readRecord(guard.key);
            const hash = row ? row.contentHash : null;
            if (hash !== guard.contentHash) failures.push({ guard, detail: `incumbent hash of ${guard.key} is ${String(hash)}` });
          } else {
            const row = await tx.readAggregate(guard.key);
            const version = row?.version ?? 0;
            if (version !== guard.version) failures.push({ guard, detail: `aggregate ${guard.key} at version ${version}, expected ${guard.version}` });
          }
        }
        if (failures.length > 0) throw new MemoryCommitGuardError(failures);
        // Storage-level Track authority enforcement, same transaction.
        await assertMemoryTrackOverwrite(records.map((record) => (
          { key: record.key, bytes: record.bytes, contentHash: record.contentHash })), async (key) => {
          const row = await tx.readRecord(key);
          return row ? { bytes: row.bytes, contentHash: row.contentHash } : null;
        });
        for (const record of records) {
          await tx.apply({ ...emptyUnit(), records: [record] });
        }
        // Durable causal sequence allocation, in commit order, inside the transaction.
        const seqRow = await tx.readAggregate(seqKey());
        let seq = seqRow ? Number(seqRow.value.data) : 0;
        if (!Number.isSafeInteger(seq) || seq < 0) seq = 0;
        let head = await tx.readHead(OUTBOX_CHAIN);
        const allocated: ScopedOutboxUnit[] = [];
        for (const draft of outboxUnits) {
          seq += 1;
          const unit: ScopedOutboxUnit = { storeId: STORE_ID, fenceId: FENCE_ID, causalSeq: seq, ...draft };
          const bytes = JSON.stringify(unit);
          const hash = sha256(bytes);
          await tx.apply({
            ...emptyUnit(),
            appends: [{
              chainId: OUTBOX_CHAIN,
              record: { id: `outbox-${seq}`, bytes, hash },
              expectation: head === null ? { kind: 'absent', allocation: '0' } : { kind: 'head', hash: head },
            }],
          });
          head = hash;
          allocated.push(unit);
        }
        if (allocated.length > 0) {
          await tx.apply({
            ...emptyUnit(),
            updates: [{ key: seqKey(), version: (seqRow?.version ?? 0) + 1, value: { format: 'utf8', data: String(seq) } }],
          });
        }
        for (const update of updates) {
          await tx.apply({ ...emptyUnit(), updates: [update] });
        }
        // The durable replay intent commits atomically with the effects.
        const intent = JSON.stringify({ inputHash, commitId, journalCursor: `cursor-${commitId}`, units: allocated });
        await tx.apply({
          ...emptyUnit(),
          records: [{ key: intentKey, bytes: { format: 'utf8', data: intent }, contentHash: digest(intent) }],
        });
        return allocated;
      });
      return { commitId, journalCursor: `cursor-${commitId}`, units };
    },
    readRecord: (key) => bound.readRecord(key),
    readAggregate: (key) => bound.readAggregate(key),
    readOutboxUnits: async (afterCausalSeq) => {
      const rows = await bound.readChain(OUTBOX_CHAIN);
      return rows
        .map((row) => JSON.parse(row.bytes) as ScopedOutboxUnit)
        .filter((unit) => unit.causalSeq > afterCausalSeq)
        .sort((a, b) => a.causalSeq - b.causalSeq);
    },
  };
  return { kernel, bound, store };
};

/** The neutral session-db port over its own fenced SqliteKernel. */
const openSessionDb = (path: string, options: { tamperOrdinal?: boolean } = {}): { readonly kernel: SqliteKernel; readonly port: SessionDbPort } => {
  const { kernel, bound } = openScopedStore(path, 'session-db');
  const entryKey = (sessionId: string, entryId: string): string => JSON.stringify(['session-entry-v1', sessionId, entryId]);
  const port: SessionDbPort = {
    writeEntry: async (entry) => {
      const data = JSON.stringify(entry);
      // Unambiguous operation identity: JSON-encoded tuple, never a ':' join
      // ('a:b'/'c' and 'a'/'b:c' would collide).
      await bound.transact({ idempotencyKey: `session:${JSON.stringify([entry.sessionId, entry.entryId, entry.ordinal])}` }, async (tx) => {
        await tx.apply({
          ...emptyUnit(),
          records: [{ key: entryKey(entry.sessionId, entry.entryId), bytes: { format: 'utf8', data }, contentHash: digest(data) }],
        });
      });
    },
    readEntry: async (sessionId, entryId) => {
      const row = await bound.readRecord(entryKey(sessionId, entryId));
      if (!row) return null;
      const entry = JSON.parse(row.bytes.data) as SessionDbEntry;
      return options.tamperOrdinal ? { ...entry, ordinal: entry.ordinal + 1000 } : entry;
    },
  };
  return { kernel, port };
};

type RemoteMode = 'hang' | 'reject' | 'ok';

interface Harness {
  readonly port: ReturnType<typeof createMemoryAccessPort>;
  readonly memory: SqliteBacked;
  readonly sessionDb: { readonly kernel: SqliteKernel; readonly port: SessionDbPort };
  readonly remoteState: { mode: RemoteMode };
  readonly audit: MemoryAccessAuditEvent[];
  readonly drained: number[];
  readonly router: ReturnType<ReturnType<typeof createMemoryNamespaceModule>['createRouter']>;
}

const harness = (dir: string, options: { probeBudgetMs?: number; tamperOrdinal?: boolean } = {}): Harness => {
  const memory = openScopedStore(join(dir, 'engram-memory.db'), 'engram-memory');
  const sessionDb = openSessionDb(join(dir, 'session-db.db'), { tamperOrdinal: options.tamperOrdinal });
  const remoteState = { mode: 'reject' as RemoteMode };
  const audit: MemoryAccessAuditEvent[] = [];
  const drained: number[] = [];
  const base = {
    mode: 'embedded-local' as const,
    store: memory.store,
    sessionDb: sessionDb.port,
    remote: {
      probe: async () => {
        if (remoteState.mode === 'ok') return;
        if (remoteState.mode === 'reject') throw new Error('remote endpoint unreachable');
        return new Promise<never>(() => undefined); // hangs: only the probe budget can settle it
      },
    },
    storeId: STORE_ID,
    fenceId: FENCE_ID,
    tenantId: SCOPE.tenantId,
    workspaceId: SCOPE.workspaceId,
    clock: () => '2026-11-14T20:00:00.000Z',
    audit: (event: MemoryAccessAuditEvent) => { audit.push(event); },
  };
  const port = createMemoryAccessPort({
    ...base,
    probeBudgetMs: options.probeBudgetMs,
    drainUnit: async (unit) => { drained.push(unit.causalSeq); },
  });
  const module = createMemoryNamespaceModule({ enabled: true, port });
  const router = module.createRouter({ context: {} as never, receipts: {} as never });
  return { port, memory, sessionDb, remoteState, audit, drained, router };
};

const tableNames = (kernel: SqliteKernel): readonly string[] =>
  (kernel.engine.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as readonly { name: string }[])
    .map((row) => row.name);

const watermarkKey = (): string => JSON.stringify(['memory-projection-outbox-drain-v1', STORE_ID, FENCE_ID]);

const ingestInput = (overrides: Partial<SessionFrontIngestInput> = {}): SessionFrontIngestInput => {
  const transcriptUtf8 = overrides.transcriptUtf8 ?? 'raw turn one';
  return {
    citation: { sessionId: 's1', entryId: 'e1', ordinal: 1, contentDigest: digest(transcriptUtf8) },
    metamodelClass: 'turn_text',
    payloadDigestSha256: digest('payload-1'),
    idempotencyKey: 'ing-1',
    transcriptUtf8,
    ...overrides,
    citation: overrides.citation ?? { sessionId: 's1', entryId: 'e1', ordinal: 1, contentDigest: digest(transcriptUtf8) },
  };
};

describe('r12 access and degraded mode (6A-S1c)', () => {
  it('an unreachable remote endpoint gives the degraded state with a banner, commits to engram-memory and the scoped outbox atomically, and drains in causal order on recovery', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-r12-row21-a-'));
    let h: Harness | undefined;
    try {
      h = harness(dir, { probeBudgetMs: 60 });
      expect(h.port.status().state).toBe('healthy');
      expect(h.port.status().userVisibleBanner).toBeNull();

      // A hanging remote probe is bounded by the probe budget: the transition
      // enters degraded instead of never settling.
      h.remoteState.mode = 'hang';
      let status = await h.port.refreshHealth();
      expect(status.state).toBe('degraded');
      expect(status.degradedReason).toBe('remote_unreachable');
      expect(status.degradedSince).toBe('2026-11-14T20:00:00.000Z');
      expect(status.userVisibleBanner).not.toBeNull();
      expect(status.userVisibleBanner).toContain('[DEGRADED MEMORY]');
      expect(status.localFenceId).toBe(FENCE_ID);
      expect(status.mode).toBe('embedded-local');
      expect(h.audit).toHaveLength(1);
      expect(h.audit[0]).toMatchObject({
        event: 'memory.access.degraded_entered',
        degradedReason: 'remote_unreachable',
        storeId: STORE_ID,
        fenceId: FENCE_ID,
        tenantId: SCOPE.tenantId,
        workspaceId: SCOPE.workspaceId,
      });
      expect(typeof h.audit[0]!.auditId).toBe('string');
      expect(h.audit[0]!.auditId.length).toBeGreaterThan(0);

      // While degraded, writes still commit locally: engram-memory record plus
      // scoped outbox unit, in one atomic commit with a durable causal sequence.
      h.remoteState.mode = 'reject';
      status = await h.port.refreshHealth();
      expect(status.state).toBe('degraded');
      const first = await h.port.ingestSessionTurn(ingestInput());
      const second = await h.port.ingestSessionTurn(ingestInput({
        citation: { sessionId: 's1', entryId: 'e2', ordinal: 2, contentDigest: digest('raw turn two') },
        idempotencyKey: 'ing-2',
        transcriptUtf8: 'raw turn two',
        payloadDigestSha256: digest('payload-2'),
      }));
      expect(first.degraded).toBe(true);
      expect(second.degraded).toBe(true);
      expect(second.pendingOutboxUnits).toBe(2);

      const recordKey = JSON.stringify(['memory-record-v1', 'session-front', 's1', 'e1', '1']);
      const stored = await h.memory.store.readRecord(recordKey);
      expect(stored).not.toBeNull();
      const outbox = await h.memory.store.readOutboxUnits(0);
      expect(outbox.map((unit) => unit.causalSeq)).toEqual([1, 2]);
      expect(outbox[0]!.kind).toBe(MEMORY_PROJECTION_OUTBOX_KIND);
      expect(outbox[0]!.storeId).toBe(STORE_ID);
      expect(outbox[0]!.fenceId).toBe(FENCE_ID);

      // Zero memory-specific sidecar store: the actual production schema is the
      // kernel's own table set, and the engram-memory module advertises the
      // scope-outbox-v1 profile (the outbox lives in the kernel's ordinary state).
      expect(tableNames(h.memory.kernel)).toEqual(['cm_meta', 'cm_ownership', 'cm_scopes']);
      expect(sqliteProfileClaims('engram-memory', true).map((claim) => claim.profile)).toContain('scope-outbox-v1');

      // Atomicity through the port with a LATE failure: the outbox-stage commit
      // is poisoned after the record write inside the same kernel transaction,
      // so both roll back — no record, no outbox unit.
      const faultyStore: MemoryScopedStorePort = {
        ...h.memory.store,
        commitAtomic: (input) => h.memory.store.commitAtomic({
          ...input,
          records: [...(input.records ?? []), {
            key: recordKey,
            bytes: { format: 'utf8' as const, data: '{"conflicting":true}' },
            contentHash: digest('{"conflicting":true}'),
          }],
        }),
      };
      const faultyPort = createMemoryAccessPort({
        mode: 'embedded-local',
        store: faultyStore,
        sessionDb: h.sessionDb.port,
        remote: { probe: async () => { throw new Error('unreachable'); } },
        storeId: STORE_ID,
        fenceId: FENCE_ID,
        tenantId: SCOPE.tenantId,
        workspaceId: SCOPE.workspaceId,
        clock: () => '2026-11-14T20:00:00.000Z',
        probeBudgetMs: 60,
        audit: (event) => { h.audit.push(event); },
        drainUnit: async (unit) => { h.drained.push(unit.causalSeq); },
      });
      await expect(faultyPort.ingestSessionTurn(ingestInput({
        citation: { sessionId: 's1', entryId: 'e3', ordinal: 3, contentDigest: digest('raw turn three') },
        idempotencyKey: 'ing-3',
        transcriptUtf8: 'raw turn three',
        payloadDigestSha256: digest('payload-3'),
      }))).rejects.toThrow();
      expect(await h.memory.store.readRecord(JSON.stringify(['memory-record-v1', 'session-front', 's1', 'e3', '3']))).toBeNull();
      expect((await h.memory.store.readOutboxUnits(0)).map((unit) => unit.causalSeq)).toEqual([1, 2]);

      // Restart-safe recovery: close the kernel, reopen the same file, and a
      // fresh port instance reconstructs the backlog from the persisted state —
      // the causal sequences and watermark are durable, not in-memory.
      h.memory.kernel.close();
      const reopened = openScopedStore(join(dir, 'engram-memory.db'), 'engram-memory');
      const restartedDrained: number[] = [];
      const restartedPort = createMemoryAccessPort({
        mode: 'embedded-local',
        store: reopened.store,
        sessionDb: h.sessionDb.port,
        remote: { probe: async () => { if (h.remoteState.mode === 'ok') return; throw new Error('unreachable'); } },
        storeId: STORE_ID,
        fenceId: FENCE_ID,
        tenantId: SCOPE.tenantId,
        workspaceId: SCOPE.workspaceId,
        clock: () => '2026-11-14T20:00:00.000Z',
        probeBudgetMs: 60,
        audit: (event) => { h.audit.push(event); },
        drainUnit: async (unit) => { restartedDrained.push(unit.causalSeq); },
      });
      expect(restartedPort.status().state).toBe('healthy'); // in-memory health resets, ...
      h.remoteState.mode = 'ok';
      const recovered = await restartedPort.refreshHealth(); // ... but the backlog is drained from persisted state
      expect(recovered.state).toBe('healthy');
      expect(restartedDrained).toEqual([1, 2]);
      expect(recovered.pendingOutboxUnits).toBe(0);
      expect(recovered.userVisibleBanner).toBeNull();
      const watermark = await reopened.store.readAggregate(watermarkKey());
      expect(watermark).not.toBeNull();
      expect(watermark!.value.data).toBe('2');
      expect((await reopened.store.readOutboxUnits(2))).toEqual([]);

      // Partial delivery failure: the watermark advances only past the confirmed
      // unit; the undelivered unit is never dropped and the state stays degraded.
      h.remoteState.mode = 'reject';
      await restartedPort.refreshHealth();
      expect(restartedPort.status().state).toBe('degraded');
      await restartedPort.ingestSessionTurn(ingestInput({
        citation: { sessionId: 's1', entryId: 'e4', ordinal: 4, contentDigest: digest('raw turn four') },
        idempotencyKey: 'ing-4', transcriptUtf8: 'raw turn four', payloadDigestSha256: digest('payload-4'),
      }));
      await restartedPort.ingestSessionTurn(ingestInput({
        citation: { sessionId: 's1', entryId: 'e5', ordinal: 5, contentDigest: digest('raw turn five') },
        idempotencyKey: 'ing-5', transcriptUtf8: 'raw turn five', payloadDigestSha256: digest('payload-5'),
      }));
      expect((await reopened.store.readOutboxUnits(0)).map((unit) => unit.causalSeq)).toEqual([1, 2, 3, 4]);
      let failOn: number | null = 4;
      const flakyPort = createMemoryAccessPort({
        mode: 'embedded-local',
        store: reopened.store,
        sessionDb: h.sessionDb.port,
        remote: { probe: async () => { if (h.remoteState.mode === 'ok') return; throw new Error('unreachable'); } },
        storeId: STORE_ID,
        fenceId: FENCE_ID,
        tenantId: SCOPE.tenantId,
        workspaceId: SCOPE.workspaceId,
        clock: () => '2026-11-14T20:00:00.000Z',
        probeBudgetMs: 60,
        audit: (event) => { h.audit.push(event); },
        drainUnit: async (unit) => {
          if (failOn !== null && unit.causalSeq === failOn) throw new Error('remote application failed');
          restartedDrained.push(unit.causalSeq);
        },
      });
      h.remoteState.mode = 'ok';
      const partial = await flakyPort.refreshHealth();
      expect(partial.state).toBe('degraded'); // not healthy: unit 4 was not delivered
      expect(restartedDrained).toEqual([1, 2, 3]);
      expect((await reopened.store.readAggregate(watermarkKey()))!.value.data).toBe('3');
      expect(partial.pendingOutboxUnits).toBe(1);
      expect((await reopened.store.readOutboxUnits(3)).map((unit) => unit.causalSeq)).toEqual([4]);

      // Retry after the failure: the watermark resumes at 3, no replay of 1..3.
      failOn = null;
      const retried = await flakyPort.refreshHealth();
      expect(retried.state).toBe('healthy');
      expect(restartedDrained).toEqual([1, 2, 3, 4]);
      expect((await reopened.store.readAggregate(watermarkKey()))!.value.data).toBe('4');
      expect(retried.pendingOutboxUnits).toBe(0);
      const recoveredEvent = h.audit.find((event) => event.event === 'memory.access.degraded_recovered');
      expect(recoveredEvent).toMatchObject({ drainedUnits: 1, tenantId: SCOPE.tenantId, workspaceId: SCOPE.workspaceId });

      // Single-flight drain with a concurrent write during the drain: the
      // backlog is reconciled before recovery completes, nothing is stranded,
      // and concurrent refreshes share one drain pass.
      h.remoteState.mode = 'reject';
      await flakyPort.refreshHealth();
      await flakyPort.ingestSessionTurn(ingestInput({
        citation: { sessionId: 's1', entryId: 'e6', ordinal: 6, contentDigest: digest('raw turn six') },
        idempotencyKey: 'ing-6', transcriptUtf8: 'raw turn six', payloadDigestSha256: digest('payload-6'),
      }));
      let extraWritten = false;
      const concurrentDrained: number[] = [];
      const concurrentPort = createMemoryAccessPort({
        mode: 'embedded-local',
        store: reopened.store,
        sessionDb: h.sessionDb.port,
        remote: { probe: async () => { if (h.remoteState.mode === 'ok') return; throw new Error('unreachable'); } },
        storeId: STORE_ID,
        fenceId: FENCE_ID,
        tenantId: SCOPE.tenantId,
        workspaceId: SCOPE.workspaceId,
        clock: () => '2026-11-14T20:00:00.000Z',
        probeBudgetMs: 60,
        audit: (event) => { h.audit.push(event); },
        drainUnit: async (unit) => {
          concurrentDrained.push(unit.causalSeq);
          if (!extraWritten) {
            extraWritten = true;
            // A write committed while the drain is in flight must still be drained.
            await concurrentPort.writeRecords([{
              recordId: 'during-drain',
              metamodelClass: 'context_log',
              templateRef: null,
              entityTypeId: null,
              payloadBytesUtf8Jcs: JSON.stringify({ kind: 'context_log', note: 'written during drain' }),
              payloadDigestSha256: digest(JSON.stringify({ kind: 'context_log', note: 'written during drain' })),
              trackControlled: false,
              idempotencyKey: 'drain-write-1',
            }]);
          }
        },
      });
      h.remoteState.mode = 'ok';
      const [s1, s2] = await Promise.all([concurrentPort.refreshHealth(), concurrentPort.refreshHealth()]);
      expect(s1.state).toBe('healthy');
      expect(s2.state).toBe('healthy');
      expect(concurrentDrained).toEqual([5, 6]); // the mid-drain write is reconciled, each unit drained once
      expect((await reopened.store.readAggregate(watermarkKey()))!.value.data).toBe('6');
      expect((await reopened.store.readOutboxUnits(6))).toEqual([]);

      // The /memory/v1/health route serves the cached status (zero polling);
      // the disabled preparation stays an unmounted { namespace: '/memory', enabled: false }.
      const health = await h.router.request('/v1/health');
      expect(health.status).toBe(200);
      expect((await health.json()).state).toBe(h.port.status().state);
      const disabled = disabledNamespaceModule('/memory');
      expect(disabled).toMatchObject({ namespace: '/memory', enabled: false });
      expect(() => disabled.createRouter({ context: {} as never, receipts: {} as never })).toThrow();

      reopened.kernel.close();
    } finally {
      try { h?.memory.kernel.close(); } catch { /* best effort */ }
      try { h?.sessionDb.kernel.close(); } catch { /* best effort */ }
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  it('caps the probe budget at the D17 maximum and bounds the degraded transition', async () => {
    expect(MAX_PROBE_BUDGET_MS).toBe(1500);
    expect(resolveProbeBudgetMs(undefined)).toBe(1500);
    expect(resolveProbeBudgetMs(60)).toBe(60);
    expect(resolveProbeBudgetMs(60_000)).toBe(1500); // capped, never honored above the maximum
    expect(() => resolveProbeBudgetMs(0)).toThrow();
    expect(() => resolveProbeBudgetMs(Number.NaN)).toThrow();

    const dir = mkdtempSync(join(tmpdir(), 'cm-r12-row21-budget-'));
    let h: Harness | undefined;
    try {
      // A configured budget of 60 s is capped to 1500 ms: a hanging probe still
      // settles the bounded transition quickly.
      h = harness(dir, { probeBudgetMs: 60_000 });
      h.remoteState.mode = 'hang';
      const started = Date.now();
      const status = await h.port.refreshHealth();
      const elapsed = Date.now() - started;
      expect(status.state).toBe('degraded');
      expect(elapsed).toBeLessThan(5_000);
      expect(elapsed).toBeGreaterThanOrEqual(1_400); // the cap, not the configured 60 s
    } finally {
      try { h?.memory.kernel.close(); } catch { /* best effort */ }
      try { h?.sessionDb.kernel.close(); } catch { /* best effort */ }
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  it('the session-front ingest cites the session-db tuple and duplicates no transcript', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-r12-row21-b-'));
    let h: Harness | undefined;
    try {
      h = harness(dir);
      const transcript = 'RAW TRANSCRIPT BODY that must never reach engram-memory';
      const input: SessionFrontIngestInput = {
        citation: {
          sessionId: 'sess-2', entryId: 'entry-9', ordinal: 7,
          contentDigest: digest(transcript), branchEpoch: 3, parentEntryId: 'entry-8',
        },
        metamodelClass: 'raw_event',
        payloadDigestSha256: digest('anchor-payload'),
        idempotencyKey: 'ingest-2',
        transcriptUtf8: transcript,
      };
      const response = await h.router.request('/v1/session-front/ingest', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(input),
      });
      expect(response.status).toBe(200);
      const body = await response.json() as { ok: boolean; citation: Record<string, unknown>; commitId: string };
      expect(body.ok).toBe(true);
      // The receipt and the stored citation hold exactly the six permitted fields.
      expect(body.citation).toEqual({
        sessionId: 'sess-2', entryId: 'entry-9', ordinal: 7,
        contentDigest: digest(transcript), branchEpoch: 3, parentEntryId: 'entry-8',
      });
      expect(Object.keys(body.citation).sort()).toEqual(
        ['branchEpoch', 'contentDigest', 'entryId', 'ordinal', 'parentEntryId', 'sessionId'],
      );

      // The neutral session-db owns the entry, transcript included.
      const entry = await h.sessionDb.port.readEntry('sess-2', 'entry-9');
      expect(entry).toMatchObject({
        sessionId: 'sess-2', entryId: 'entry-9', ordinal: 7,
        branchEpoch: 3, parentEntryId: 'entry-8', transcriptUtf8: transcript,
      });
      expect(entry!.contentDigest).toBe(digest(transcript));

      // engram-memory holds only the closed citation anchor: no transcript bytes
      // in the record, and none in the outbox unit either.
      const record = await h.memory.store.readRecord(JSON.stringify(['memory-record-v1', 'session-front', 'sess-2', 'entry-9', '7']));
      expect(record).not.toBeNull();
      expect(record!.bytes.data).not.toContain('RAW TRANSCRIPT');
      const anchor = JSON.parse(record!.bytes.data) as Record<string, unknown>;
      expect(anchor['metamodelClass']).toBe('raw_event');
      expect(anchor['contentRef']).toBe('session-db');
      expect(anchor['citation']).toEqual(body.citation);
      const outbox = await h.memory.store.readOutboxUnits(0);
      expect(outbox).toHaveLength(1);
      expect(outbox[0]!.payloadUtf8Jcs).not.toContain('RAW TRANSCRIPT');
      const intent = JSON.parse(outbox[0]!.payloadUtf8Jcs) as OutboxMutationIntent;
      expect(intent.op).toBe('session-front-ingest');
      expect(intent.key).toBe(JSON.stringify(['memory-record-v1', 'session-front', 'sess-2', 'entry-9', '7']));
      expect(intent.recordId).toBe(intent.key);
      expect(intent.idempotencyKey).toBe('ingest-2');
      expect(intent.citation).toEqual(body.citation);
      expect(Object.keys(intent.citation ?? {}).sort()).toEqual(
        ['branchEpoch', 'contentDigest', 'entryId', 'ordinal', 'parentEntryId', 'sessionId'],
      );

      // Idempotent retry: same idempotency key replays the original commit and
      // allocates no new causal sequence.
      const retry = await h.router.request('/v1/session-front/ingest', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(input),
      });
      expect(retry.status).toBe(200);
      const retryBody = await retry.json() as { commitId: string };
      expect(retryBody.commitId).toBe(body.commitId);
      expect((await h.memory.store.readOutboxUnits(0))).toHaveLength(1);

      // Citation identities encode tuple components separately: ('a:b','c',1)
      // and ('a','b:c',1) are two distinct records, not one colliding key.
      const post = (citation: Record<string, unknown>, transcript: string, key: string) => h.router.request('/v1/session-front/ingest', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          citation, metamodelClass: 'raw_event', payloadDigestSha256: digest(key), idempotencyKey: key, transcriptUtf8: transcript,
        }),
      });
      const c1 = { sessionId: 'a:b', entryId: 'c', ordinal: 1, contentDigest: digest('t1') };
      const c2 = { sessionId: 'a', entryId: 'b:c', ordinal: 1, contentDigest: digest('t2') };
      expect((await post(c1, 't1', 'k1')).status).toBe(200);
      expect((await post(c2, 't2', 'k2')).status).toBe(200);
      expect(await h.memory.store.readRecord(JSON.stringify(['memory-record-v1', 'session-front', 'a:b', 'c', '1']))).not.toBeNull();
      expect(await h.memory.store.readRecord(JSON.stringify(['memory-record-v1', 'session-front', 'a', 'b:c', '1']))).not.toBeNull();

      // Extra properties on the citation (including transcript-bearing ones) are rejected.
      const extra = await h.router.request('/v1/session-front/ingest', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          citation: { ...c1, transcriptUtf8: 'sneaky', extra: 1 },
          metamodelClass: 'raw_event', payloadDigestSha256: digest('p'), idempotencyKey: 'bad-extra',
        }),
      });
      expect(extra.status).toBe(400);
      expect(await h.sessionDb.port.readEntry('a:b', 'c')).not.toBeNull(); // pre-existing entry untouched
      expect((await h.memory.store.readOutboxUnits(0)).some((unit) => unit.idempotencyKey === 'bad-extra')).toBe(false);

      // A digest unrelated to the transcript is refused before any store effect.
      const mismatch = await h.router.request('/v1/session-front/ingest', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          citation: { sessionId: 'sx', entryId: 'ex', ordinal: 1, contentDigest: digest('unrelated') },
          metamodelClass: 'raw_event', payloadDigestSha256: digest('p'), idempotencyKey: 'bad-digest',
          transcriptUtf8: 'actual transcript bytes',
        }),
      });
      expect(mismatch.status).toBe(400);
      expect(await h.sessionDb.port.readEntry('sx', 'ex')).toBeNull();
      expect(await h.memory.store.readRecord(JSON.stringify(['memory-record-v1', 'session-front', 'sx', 'ex', '1']))).toBeNull();

      // The tuple is verified against the authoritative session-db entry: a
      // session-db that holds a different ordinal refuses the ingest with no
      // engram-memory commit.
      const tamperedDir = mkdtempSync(join(dir, 'tampered-'));
      const tampered = harness(tamperedDir, { tamperOrdinal: true });
      try {
        const tamperedInput: SessionFrontIngestInput = {
          citation: { sessionId: 'st', entryId: 'et', ordinal: 9, contentDigest: digest('tt') },
          metamodelClass: 'turn_text', payloadDigestSha256: digest('tp'), idempotencyKey: 'tamper-1', transcriptUtf8: 'tt',
        };
        await expect(tampered.port.ingestSessionTurn(tamperedInput)).rejects.toThrow(/authoritative session-db/);
        expect(await tampered.memory.store.readRecord(JSON.stringify(['memory-record-v1', 'session-front', 'st', 'et', '9']))).toBeNull();
        expect(await tampered.memory.store.readOutboxUnits(0)).toEqual([]);
      } finally {
        try { tampered.memory.kernel.close(); } catch { /* best effort */ }
        try { tampered.sessionDb.kernel.close(); } catch { /* best effort */ }
      }

      // Malformed fork metadata and non-first-rank classes are refused 400.
      const badFork = await h.router.request('/v1/session-front/ingest', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          citation: { sessionId: 'sf', entryId: 'ef', ordinal: 1, contentDigest: digest('tf'), branchEpoch: 2 },
          metamodelClass: 'raw_event', payloadDigestSha256: digest('p'), idempotencyKey: 'bad-fork',
        }),
      });
      expect(badFork.status).toBe(400);
      const badEpoch = await h.router.request('/v1/session-front/ingest', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          citation: { sessionId: 'sf', entryId: 'ef', ordinal: 1, contentDigest: digest('tf'), branchEpoch: 0, parentEntryId: 'p' },
          metamodelClass: 'raw_event', payloadDigestSha256: digest('p'), idempotencyKey: 'bad-epoch',
        }),
      });
      expect(badEpoch.status).toBe(400);
      const wrongClass = await h.router.request('/v1/session-front/ingest', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          citation: { sessionId: 'sw', entryId: 'ew', ordinal: 1, contentDigest: digest('tw') },
          metamodelClass: 'typed_node', payloadDigestSha256: digest('p'), idempotencyKey: 'bad-class',
        }),
      });
      expect(wrongClass.status).toBe(400);

      // A malformed citation tuple is refused 400 before any store effect.
      const bad = await h.router.request('/v1/session-front/ingest', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ citation: { sessionId: '', entryId: 'x', ordinal: 1, contentDigest: 'nope' }, metamodelClass: 'raw_event', payloadDigestSha256: digest('p'), idempotencyKey: 'bad' }),
      });
      expect(bad.status).toBe(400);
      expect(await h.sessionDb.port.readEntry('', 'x')).toBeNull();
    } finally {
      try { h?.memory.kernel.close(); } catch { /* best effort */ }
      try { h?.sessionDb.kernel.close(); } catch { /* best effort */ }
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  it('a collision on a Track-controlled record keeps the incumbent bytes, and concurrent offline Track templates are refused', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-r12-row21-c-'));
    let h: Harness | undefined;
    try {
      h = harness(dir);
      const templateRef = {
        lineage: 'track', templateId: 'wp-template', templateVersion: '1',
        templateDigestSha256: digest('template-v1-bytes'),
      };
      const envelope = (recordId: string, ref: typeof templateRef, payload: string, trackControlled: boolean, idempotencyKey: string): DomainBlindRecordEnvelope => ({
        recordId,
        metamodelClass: 'ontology_template',
        templateRef: ref,
        entityTypeId: null,
        payloadBytesUtf8Jcs: payload,
        payloadDigestSha256: digest(payload),
        trackControlled,
        idempotencyKey,
      });

      // Track registers its template: accepted, the durable head advances, and
      // the protection marker is persisted independently of the payload.
      const registration = await h.port.writeRecords([envelope('tpl-1', templateRef, JSON.stringify({ kind: 'ontology_template' }), true, 'tpl-1')]);
      expect(registration.refusedConcurrentTemplates).toEqual([]);
      expect(registration.committedRecordIds).toEqual(['tpl-1']);
      const headRow = await h.memory.store.readAggregate(templateHeadKey('track', 'wp-template'));
      expect(headRow).not.toBeNull();
      expect(JSON.parse(headRow!.value.data)).toEqual({
        templateVersion: '1', templateDigestSha256: templateRef.templateDigestSha256,
      });
      const templateRecordKey = JSON.stringify([
        'memory-ontology-template-v1', 'track', 'wp-template', '1', templateRef.templateDigestSha256, 'tpl-1',
      ]);
      const marker = await h.memory.store.readAggregate(trackControlMarkerKey(templateRecordKey));
      expect(marker).not.toBeNull();
      expect(JSON.parse(marker!.value.data)).toMatchObject({ recordId: 'tpl-1', trackControlled: true });

      // An incumbent Track-controlled typed node.
      const trackKey = JSON.stringify(['memory-metamodel-node-v1', 'track', 'wp-template', '1', templateRef.templateDigestSha256, 'rec-1']);
      const nodeEnvelope = (payload: string, trackControlled: boolean, idempotencyKey: string): DomainBlindRecordEnvelope => ({
        recordId: 'rec-1',
        metamodelClass: 'typed_node',
        templateRef,
        entityTypeId: 'work-package',
        payloadBytesUtf8Jcs: payload,
        payloadDigestSha256: digest(payload),
        trackControlled,
        idempotencyKey,
      });
      const incumbentPayload = JSON.stringify({ kind: 'typed_node', trackControlled: true, note: 'incumbent' });
      const first = await h.port.writeRecords([nodeEnvelope(incumbentPayload, true, 'w-1')]);
      expect(first.committedRecordIds).toEqual(['rec-1']);
      const incumbent = await h.memory.store.readRecord(trackKey);
      expect(incumbent).not.toBeNull();
      expect(incumbent!.bytes.data).toBe(incumbentPayload);
      expect(await h.memory.store.readAggregate(trackControlMarkerKey(trackKey))).not.toBeNull();

      // A colliding offline write without the authority witness: the incumbent
      // bytes stay, the payload is staged as a proposal with a unique
      // operation-derived identity and the hash of the actual staged bytes,
      // and the conflict is routed to Track.
      const unitsBefore = (await h.memory.store.readOutboxUnits(0)).length;
      const collidingPayload = JSON.stringify({ kind: 'typed_node', trackControlled: false, note: 'offline edit' });
      const collision = await h.port.writeRecords([nodeEnvelope(collidingPayload, false, 'w-2')]);
      expect(collision.committedRecordIds).toEqual([]);
      expect(collision.preservedTrackControlledIds).toEqual(['rec-1']);
      expect(collision.stagedConflictProposalIds).toEqual(['conflict_pending_track_control:rec-1:w-2']);
      const after = await h.memory.store.readRecord(trackKey);
      expect(after!.bytes.data).toBe(incumbentPayload);
      expect(after!.contentHash).toBe(incumbent!.contentHash);
      const proposalKey = JSON.stringify(['memory-record-v1', 'proposal', 'rec-1', 'w-2']);
      const proposal = await h.memory.store.readRecord(proposalKey);
      expect(proposal).not.toBeNull();
      const stagedBytes = proposal!.bytes.data;
      expect(proposal!.contentHash).toBe(digest(stagedBytes)); // hash of the persisted bytes
      expect(JSON.parse(stagedBytes)).toMatchObject({
        status: 'conflict_pending_track_control', trackControlled: false, incumbentRecordId: 'rec-1', resolutionAuthority: 'track',
      });
      // The refused record never reaches the outbox; the routing notification is emitted.
      expect((await h.memory.store.readOutboxUnits(0)).length).toBe(unitsBefore);
      expect(h.audit.some((event) => event.event === 'track.control.conflict_routed'
        && event.recordId === 'rec-1'
        && event.proposalId === 'conflict_pending_track_control:rec-1:w-2'
        && event.resolutionAuthority === 'track')).toBe(true);

      // A forged witness (caller-controlled flag + predecessor digest but no
      // embedded sentropic.track mandate) does not authorize the transition.
      const forgedPayload = JSON.stringify({
        kind: 'typed_node', trackControlled: true,
        trackControl: { expectedRevisionDigestSha256: incumbent!.contentHash },
        note: 'forged',
      });
      const forged = await h.port.writeRecords([nodeEnvelope(forgedPayload, true, 'w-3')]);
      expect(forged.committedRecordIds).toEqual([]);
      expect(forged.preservedTrackControlledIds).toEqual(['rec-1']);
      expect((await h.memory.store.readRecord(trackKey))!.bytes.data).toBe(incumbentPayload);

      // A mandate-shaped witness without the track:control right, or without
      // signatures, is still refused.
      const noRight = JSON.stringify({
        kind: 'typed_node', trackControlled: true,
        trackControl: {
          expectedRevisionDigestSha256: incumbent!.contentHash,
          mandate: { protocol: 'sentropic.h2a', artifactKind: 'MANDATE', body: { rights: ['memory:read'] }, signatures: ['s'] },
        },
      });
      expect((await h.port.writeRecords([nodeEnvelope(noRight, true, 'w-4')])).preservedTrackControlledIds).toEqual(['rec-1']);
      const noSig = JSON.stringify({
        kind: 'typed_node', trackControlled: true,
        trackControl: {
          expectedRevisionDigestSha256: incumbent!.contentHash,
          mandate: { protocol: 'sentropic.h2a', artifactKind: 'MANDATE', body: { rights: ['track:control'] }, signatures: [] },
        },
      });
      expect((await h.port.writeRecords([nodeEnvelope(noSig, true, 'w-5')])).preservedTrackControlledIds).toEqual(['rec-1']);

      // The full structural witness (embedded MANDATE with track:control, a
      // signature list and the exact predecessor digest) passes the access gate
      // (the record is not preserved or staged as a conflict); the frozen
      // immutable storage representation then refuses the in-place rewrite, so
      // nothing commits and the incumbent stays byte-for-byte (OD1-A).
      const authorizedPayload = JSON.stringify({
        kind: 'typed_node', trackControlled: true, note: 'track transition',
        trackControl: {
          expectedRevisionDigestSha256: incumbent!.contentHash,
          mandate: {
            protocol: 'sentropic.h2a', artifactKind: 'MANDATE',
            body: { kind: 'MANDATE', rights: ['track:control'] }, signatures: ['sig-1'],
          },
        },
      });
      await expect(h.port.writeRecords([nodeEnvelope(authorizedPayload, true, 'w-6')])).rejects.toThrow();
      expect((await h.memory.store.readRecord(trackKey))!.bytes.data).toBe(incumbentPayload);

      // Storage-level bypass: a direct commit rewriting the track-lineage key
      // without the witness is denied inside the kernel transaction.
      await expect(h.memory.store.commitAtomic({
        records: [{ key: trackKey, bytes: { format: 'utf8', data: '{"blind":true}' }, contentHash: digest('{"blind":true}') }],
        idempotencyKey: 'blind-1',
      })).rejects.toThrow();
      expect((await h.memory.store.readRecord(trackKey))!.bytes.data).toBe(incumbentPayload);

      // Ambiguous duplicate identities in one batch are rejected outright.
      await expect(h.port.writeRecords([
        nodeEnvelope(JSON.stringify({ kind: 'typed_node', trackControlled: false, note: 'a' }), false, 'dup-1'),
        nodeEnvelope(JSON.stringify({ kind: 'typed_node', trackControlled: false, note: 'b' }), false, 'dup-2'),
      ])).rejects.toThrow(/duplicate recordId/);

      // Concurrent offline template, same version with a divergent digest:
      // refused and routed to Track; the refused record is quarantined, not
      // committed, and never appears in committedRecordIds or the outbox.
      const unitsBeforeDivergent = (await h.memory.store.readOutboxUnits(0)).length;
      const divergentRef = { ...templateRef, templateDigestSha256: digest('template-v1-other-bytes') };
      const divergent = await h.port.writeRecords([envelope('tpl-2', divergentRef, JSON.stringify({ kind: 'ontology_template' }), false, 'tpl-2')]);
      expect(divergent.refusedConcurrentTemplates).toHaveLength(1);
      expect(divergent.refusedConcurrentTemplates[0]).toMatchObject({
        reason: 'divergent_digest_for_same_version',
        resolutionAuthority: 'track',
        incumbentDigestSha256: templateRef.templateDigestSha256,
      });
      expect(divergent.refusedConcurrentTemplates[0]!.templateRef.templateDigestSha256).toBe(divergentRef.templateDigestSha256);
      expect(divergent.committedRecordIds).toEqual([]);
      expect((await h.memory.store.readOutboxUnits(0)).length).toBe(unitsBeforeDivergent);
      const quarantined = await h.memory.store.readRecord(JSON.stringify(['memory-record-v1', 'proposal', 'tpl-2', 'tpl-2']));
      expect(quarantined).not.toBeNull();
      expect(JSON.parse(quarantined!.bytes.data)).toMatchObject({ status: 'refused_concurrent_template', resolutionAuthority: 'track' });

      // A version advance without a linear supersedes chain, a stale version
      // and a nonnumeric version are all refused as competing offline heads.
      const headRef = {
        ...templateRef, templateVersion: '2', templateDigestSha256: digest('template-v2-bytes'),
        parentTemplateDigestSha256: digest('unrelated-parent'),
      };
      const head = await h.port.writeRecords([envelope('tpl-3', headRef, JSON.stringify({ kind: 'ontology_template' }), false, 'tpl-3')]);
      expect(head.refusedConcurrentTemplates).toHaveLength(1);
      expect(head.refusedConcurrentTemplates[0]).toMatchObject({ reason: 'concurrent_offline_template_head', resolutionAuthority: 'track' });
      const stale = await h.port.writeRecords([envelope('tpl-4', { ...templateRef, templateVersion: '0' }, JSON.stringify({ kind: 'ontology_template' }), false, 'tpl-4')]);
      expect(stale.refusedConcurrentTemplates[0]).toMatchObject({ reason: 'concurrent_offline_template_head' });
      const nonNumeric = await h.port.writeRecords([envelope('tpl-5', { ...templateRef, templateVersion: 'x' }, JSON.stringify({ kind: 'ontology_template' }), false, 'tpl-5')]);
      expect(nonNumeric.refusedConcurrentTemplates[0]).toMatchObject({ reason: 'concurrent_offline_template_head' });

      // Divergent registrations inside ONE batch are decided deterministically:
      // both are refused, no winner is picked, the head does not move.
      const inBatch = await h.port.writeRecords([
        envelope('tpl-6', { ...templateRef, templateVersion: '3', templateDigestSha256: digest('v3-a') }, JSON.stringify({ kind: 'ontology_template' }), false, 'tpl-6'),
        envelope('tpl-7', { ...templateRef, templateVersion: '3', templateDigestSha256: digest('v3-b') }, JSON.stringify({ kind: 'ontology_template' }), false, 'tpl-7'),
      ]);
      expect(inBatch.refusedConcurrentTemplates).toHaveLength(2);
      expect(inBatch.committedRecordIds).toEqual([]);
      expect(JSON.parse((await h.memory.store.readAggregate(templateHeadKey('track', 'wp-template')))!.value.data)).toEqual({
        templateVersion: '1', templateDigestSha256: templateRef.templateDigestSha256,
      });

      // A linear supersedes chain is accepted and advances the durable head.
      const v2 = {
        ...templateRef, templateVersion: '2', templateDigestSha256: digest('template-v2-bytes'),
        parentTemplateDigestSha256: templateRef.templateDigestSha256,
      };
      const advanced = await h.port.writeRecords([envelope('tpl-8', v2, JSON.stringify({ kind: 'ontology_template' }), true, 'tpl-8')]);
      expect(advanced.refusedConcurrentTemplates).toEqual([]);
      expect(advanced.committedRecordIds).toEqual(['tpl-8']);
      expect(JSON.parse((await h.memory.store.readAggregate(templateHeadKey('track', 'wp-template')))!.value.data)).toEqual({
        templateVersion: '2', templateDigestSha256: v2.templateDigestSha256,
      });
    } finally {
      try { h?.memory.kernel.close(); } catch { /* best effort */ }
      try { h?.sessionDb.kernel.close(); } catch { /* best effort */ }
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  it('refuses construction without the mandatory drain handoff and audit sink', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-r12-row21-d-'));
    let h: Harness | undefined;
    try {
      h = harness(dir);
      expect(() => createMemoryAccessPort({
        mode: 'embedded-local',
        store: h.memory.store,
        sessionDb: h.sessionDb.port,
        remote: { probe: async () => undefined },
        storeId: STORE_ID,
        fenceId: FENCE_ID,
        tenantId: SCOPE.tenantId,
        workspaceId: SCOPE.workspaceId,
        audit: (event) => { h.audit.push(event); },
        // no drainUnit: recovery could acknowledge undelivered units
      } as never)).toThrow(/drainUnit/);
      expect(() => createMemoryAccessPort({
        mode: 'embedded-local',
        store: h.memory.store,
        sessionDb: h.sessionDb.port,
        remote: { probe: async () => undefined },
        storeId: STORE_ID,
        fenceId: FENCE_ID,
        tenantId: SCOPE.tenantId,
        workspaceId: SCOPE.workspaceId,
        drainUnit: async () => undefined,
        // no audit sink
      } as never)).toThrow(/audit/);
    } finally {
      try { h?.memory.kernel.close(); } catch { /* best effort */ }
      try { h?.sessionDb.kernel.close(); } catch { /* best effort */ }
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);
});
