// Row 21 (6A-S1c) RED: the R12 /memory access port over the neutral scoped
// store — D17=degraded with banner, restart-safe causal outbox drain, the
// session-db citation seam on session-front ingest, and the Point 6A write gate
// (Track-controlled non-overwrite + concurrent offline template refusal).
// The scoped store and the session-db are backed by real fenced SqliteKernels
// ('engram-memory' and 'session-db'), so atomicity, the zero-sidecar-table rule,
// in-transaction guard enforcement and storage-level Track witness denial are
// observed on the actual file, not on a fake.
// Fix round 2: every write path requires a cryptographically verified mandate
// (the row-20 V-mandate golden vector seeds the trust root), the enabled
// compose requires the storage kernel's scope-outbox-v1 capability, and the
// recovery, proposal, replay and classification contracts are proven.

import { createHash, createPrivateKey, sign } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createSqliteKernel, sqliteProfileClaims, type SqliteKernel } from '../../src/storage/sqlite/index.js';
import type { AtomicUnit } from '../../src/storage/atomic.js';
import { assertMemoryTrackOverwrite } from '../../src/engram-memory/postgres.js';
import { canonicalizeMemoryJcs } from '../../src/engram-memory/codec.js';
import {
  createInMemoryH2AMandateTrustRoot,
  type H2AMandateAuthority,
  type H2AMandateRevocation,
  type H2AMandateTrustRootPort,
} from '../../src/runtime/h2a-mandate-verifier.js';
import type { H2ANhiTrustBundleV1 } from '../../src/nhi.js';
import { grantFor } from '../storage/authority-corpus.js';
import {
  createMemoryAccessPort,
  ClusterMeshMemoryDegradedError,
  MAX_PROBE_BUDGET_MS,
  MEMORY_PROJECTION_OUTBOX_KIND,
  MemoryAccessInputError,
  MemoryAccessUnauthorizedError,
  MemoryCommitGuardError,
  MemorySessionDbError,
  MemoryStorePermanentError,
  MemoryStoreTransientError,
  resolveProbeBudgetMs,
  conflictProposalKey,
  templateHeadKey,
  trackControlMarkerKey,
  type DomainBlindRecordEnvelope,
  type MemoryAccessAuditEvent,
  type MemoryAccessPort,
  type MemoryCommitGuard,
  type MemoryScopedStorePort,
  type MemoryAccessPortOptions,
  type OntologyTemplateEnvelopeRef,
  type OutboxMutationIntent,
  type ScopedOutboxUnit,
  type SessionDbEntry,
  type SessionDbPort,
  type SessionFrontIngestInput,
} from '../../src/memory/access-port.js';
import {
  createDegradedMemoryNamespaceModule,
  createMemoryNamespaceModule,
  MEMORY_DEGRADED_BANNER,
  MEMORY_PATHS,
  MEMORY_UNBACKED_FENCE_ID,
  type AtomicNeutralOutboxCapability,
} from '../../src/compose/memory.js';
import { disabledNamespaceModule } from '../../src/compose/disabled.js';

const OUTBOX_CHAIN = 'memory-projection-outbox';
const STORE_ID = 'store-r21';
const FENCE_ID = 'fence-r21';
const SCOPE = { tenantId: 'tenant-r21', workspaceId: 'workspace-r21' };
const T0 = '2026-11-14T20:00:00.000Z';

const sha256 = (data: string): string => createHash('sha256').update(data, 'utf8').digest('hex');
const digest = (data: string): `sha256:${string}` => `sha256:${sha256(data)}`;
/** RFC 8785 canonical JSON: record payloads must be canonical bytes (M5/N12). */
const canon = canonicalizeMemoryJcs;

// --- The verified authority (row-20 V-mandate golden vector, test seeds only) ---

interface MandateVector {
  readonly trustDomain: string;
  readonly bundles: readonly H2ANhiTrustBundleV1[];
  readonly authorities: readonly H2AMandateAuthority[];
  readonly revocations: readonly H2AMandateRevocation[];
}
const VECTOR = JSON.parse(
  readFileSync(new URL('../fixtures/h2a-mandate.vector.json', import.meta.url), 'utf8'),
) as MandateVector;
const trustRoot: H2AMandateTrustRootPort = createInMemoryH2AMandateTrustRoot({
  trustDomain: VECTOR.trustDomain,
  bundles: VECTOR.bundles,
  authorities: VECTOR.authorities,
  revocations: VECTOR.revocations,
});
const PKCS8_ED25519_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');
const signingKey = (instance: string) => createPrivateKey({
  key: Buffer.concat([PKCS8_ED25519_PREFIX, createHash('sha256').update(`sentropic V-mandate test seed/${instance}`, 'utf8').digest()]),
  format: 'der', type: 'pkcs8',
});
/** Mint a signed H2AEnvelope<H2AMandate> carrier with the vector's test keys,
 * scoped to the workspace the port answers for (a foreign scope never
 * authorizes a write). */
const mintCarrier = (rights: readonly string[], name: string): { wireEnvelope: unknown; envelopeDigest: string } => {
  const wireEnvelope: Record<string, unknown> = {
    protocol: 'sentropic.h2a', version: '0.1', id: `envelope:${name}`, type: 'event',
    actor: { instance: 'vector:principal', role: 'PRINCIPAL', scope: SCOPE.workspaceId },
    artifactKind: 'MANDATE', createdAt: '2026-12-01T00:00:00.000Z',
    body: {
      kind: 'MANDATE', id: `mandate:${name}`, instance: 'vector:worker', role: 'AGENTS',
      scope: SCOPE.workspaceId, rights, expiresAt: '2099-01-01T00:00:00.000Z',
    },
  };
  const view = canonicalizeMemoryJcs(wireEnvelope);
  wireEnvelope.signatures = [{
    by: 'vector:principal', alg: 'ed25519',
    value: sign(null, Buffer.from(view, 'utf8'), signingKey('vector:principal')).toString('base64'),
  }];
  return { wireEnvelope, envelopeDigest: `sha256:${sha256(view)}` };
};
const headerOf = (carrier: unknown): string => Buffer.from(canonicalizeMemoryJcs(carrier), 'utf8').toString('base64url');
/** A verified authority with the memory capture right (no track:control). */
const AUTHORITY = { carrier: mintCarrier(['memory:read', 'memory:capture'], 'r12-capture') };
/** A verified authority that also carries the track:control right. */
const TRACK_AUTHORITY = { carrier: mintCarrier(['memory:read', 'memory:capture', 'track:control'], 'r12-track') };
/** A verified authority with neither memory nor track write right. */
const READ_ONLY_AUTHORITY = { carrier: mintCarrier(['memory:read'], 'r12-read') };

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
  /** The storage kernel's own scope-outbox-v1 capability (bound runtime artifact). */
  readonly outbox: AtomicNeutralOutboxCapability;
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
  const outbox = (bound as unknown as { capability(profile: string): unknown }).capability('scope-outbox-v1') as AtomicNeutralOutboxCapability;
  // The kernel's sqlite backend admits one operation at a time; the adapter
  // models the production store's serializing access layer (a pool), so
  // concurrent port tasks never collide on the single engine.
  let accessChain: Promise<unknown> = Promise.resolve();
  const enqueue = <T>(operation: () => Promise<T>): Promise<T> => {
    const run = accessChain.then(operation, operation);
    accessChain = run.then(() => undefined, () => undefined);
    return run;
  };
  const commitAtomicBody = async (
    input: Parameters<MemoryScopedStorePort['commitAtomic']>[0],
  ): Promise<{ readonly commitId: string; readonly journalCursor: string; readonly units: readonly ScopedOutboxUnit[] }> => {
    const { records = [], outboxUnits = [], updates = [], guards = [], idempotencyKey } = input;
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
  };
  const readOutboxUnitsBody = async (afterCausalSeq: number): Promise<readonly ScopedOutboxUnit[]> => {
    const rows = await bound.readChain(OUTBOX_CHAIN);
    return rows
      .map((row) => JSON.parse(row.bytes) as ScopedOutboxUnit)
      .filter((unit) => unit.causalSeq > afterCausalSeq)
      .sort((a, b) => a.causalSeq - b.causalSeq);
  };
  const store: MemoryScopedStorePort = {
    commitAtomic: (input) => enqueue(() => commitAtomicBody(input)),
    readRecord: (key) => enqueue(() => bound.readRecord(key)),
    readAggregate: (key) => enqueue(() => bound.readAggregate(key)),
    readOutboxUnits: (afterCausalSeq) => enqueue(() => readOutboxUnitsBody(afterCausalSeq)),
  };
  return { kernel, bound, store, outbox };
};

/** The neutral session-db port over its own fenced SqliteKernel. */
const openSessionDb = (path: string, options: { tamperOrdinal?: boolean } = {}): {
  readonly kernel: SqliteKernel;
  readonly port: SessionDbPort & { readonly writeCount: () => number };
} => {
  const { kernel, bound } = openScopedStore(path, 'session-db');
  // Same serializing access layer as the scoped store: one backend operation
  // at a time.
  let accessChain: Promise<unknown> = Promise.resolve();
  const enqueue = <T>(operation: () => Promise<T>): Promise<T> => {
    const run = accessChain.then(operation, operation);
    accessChain = run.then(() => undefined, () => undefined);
    return run;
  };
  const entryKey = (sessionId: string, entryId: string): string => JSON.stringify(['session-entry-v1', sessionId, entryId]);
  let writes = 0;
  const port: SessionDbPort & { readonly writeCount: () => number } = {
    writeEntry: async (entry) => {
      writes += 1;
      const data = JSON.stringify(entry);
      // Unambiguous operation identity: JSON-encoded tuple, never a ':' join
      // ('a:b'/'c' and 'a'/'b:c' would collide).
      await enqueue(() => bound.transact({ idempotencyKey: `session:${JSON.stringify([entry.sessionId, entry.entryId, entry.ordinal])}` }, async (tx) => {
        await tx.apply({
          ...emptyUnit(),
          records: [{ key: entryKey(entry.sessionId, entry.entryId), bytes: { format: 'utf8', data }, contentHash: digest(data) }],
        });
      }));
    },
    readEntry: async (sessionId, entryId) => enqueue(async () => {
      const row = await bound.readRecord(entryKey(sessionId, entryId));
      if (!row) return null;
      const entry = JSON.parse(row.bytes.data) as SessionDbEntry;
      return options.tamperOrdinal ? { ...entry, ordinal: entry.ordinal + 1000 } : entry;
    }),
    writeCount: () => writes,
  };
  return { kernel, port };
};

type RemoteMode = 'hang' | 'reject' | 'ok';

interface Harness {
  readonly port: MemoryAccessPort;
  readonly memory: SqliteBacked;
  readonly sessionDb: { readonly kernel: SqliteKernel; readonly port: SessionDbPort & { readonly writeCount: () => number } };
  readonly remoteState: { mode: RemoteMode };
  readonly audit: MemoryAccessAuditEvent[];
  readonly drained: number[];
  readonly clockState: { now: string };
  readonly router: ReturnType<ReturnType<typeof createMemoryNamespaceModule>['createRouter']>;
}

/** Shared port options for inline ports built inside a test. */
const portOptions = (
  h: Harness,
  overrides: Partial<MemoryAccessPortOptions> & { readonly store?: MemoryScopedStorePort; readonly sessionDb?: SessionDbPort },
): MemoryAccessPortOptions => ({
  mode: 'embedded-local',
  outbox: h.memory.outbox,
  store: h.memory.store,
  sessionDb: h.sessionDb.port,
  remote: {
    probe: async () => {
      if (h.remoteState.mode === 'ok') return;
      if (h.remoteState.mode === 'reject') throw new Error('remote endpoint unreachable');
      return new Promise<never>(() => undefined); // hangs: only the probe budget can settle it
    },
  },
  trustRoot,
  storeId: STORE_ID,
  fenceId: FENCE_ID,
  tenantId: SCOPE.tenantId,
  workspaceId: SCOPE.workspaceId,
  isEnrolled: async () => true,
  clock: () => h.clockState.now,
  audit: (event) => { h.audit.push(event); },
  drainUnit: async (unit) => { h.drained.push(unit.causalSeq); },
  ...overrides,
});

const harness = (dir: string, options: { probeBudgetMs?: number; tamperOrdinal?: boolean } = {}): Harness => {
  const memory = openScopedStore(join(dir, 'engram-memory.db'), 'engram-memory');
  const sessionDb = openSessionDb(join(dir, 'session-db.db'), { tamperOrdinal: options.tamperOrdinal });
  const remoteState = { mode: 'reject' as RemoteMode };
  const audit: MemoryAccessAuditEvent[] = [];
  const drained: number[] = [];
  const clockState = { now: T0 };
  const h: Harness = {
    memory, sessionDb, remoteState, audit, drained, clockState,
    port: null as never,
    router: null as never,
  };
  h.port = createMemoryAccessPort(portOptions(h, { probeBudgetMs: options.probeBudgetMs }));
  const module = createMemoryNamespaceModule({ enabled: true, port: h.port, outbox: memory.outbox });
  h.router = module.createRouter({ context: {} as never, receipts: {} as never });
  return h;
};

const tableNames = (kernel: SqliteKernel): readonly string[] =>
  (kernel.engine.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as readonly { name: string }[])
    .map((row) => row.name);

const watermarkKey = (): string => JSON.stringify(['memory-projection-outbox-drain-v1', STORE_ID, FENCE_ID]);
const leaseKey = (): string => JSON.stringify(['memory-projection-outbox-drain-lease-v1', STORE_ID, FENCE_ID]);

const ingestInput = (overrides: Partial<SessionFrontIngestInput> = {}): SessionFrontIngestInput => {
  const transcriptUtf8 = overrides.transcriptUtf8 ?? 'raw turn one';
  const citation = overrides.citation ?? { sessionId: 's1', entryId: 'e1', ordinal: 1, contentDigest: digest(transcriptUtf8) };
  return {
    citation,
    metamodelClass: 'turn_text',
    payloadDigestSha256: digest('payload-1'),
    idempotencyKey: 'ing-1',
    transcriptUtf8,
    ...overrides,
  };
};

/** Distinct per-unit ingest for the drain-ownership scenarios (units 1..n). */
const fenceIngestN = (n: number): SessionFrontIngestInput => ingestInput({
  citation: { sessionId: 'sb', entryId: `eb-${n}`, ordinal: n, contentDigest: digest(`raw turn ${n}`) },
  idempotencyKey: `f-${n}`, transcriptUtf8: `raw turn ${n}`, payloadDigestSha256: digest(`payload-${n}`),
});

/** POST /memory/v1/session-front/ingest with a verified mandate header. */
const postIngest = (
  h: Harness,
  body: unknown,
  options: { readonly carrier?: unknown; readonly header?: string } = {},
): Promise<Response> => h.router.request('/v1/session-front/ingest', {
  method: 'POST',
  headers: {
    'content-type': 'application/json',
    'x-sentropic-h2a-mandate': options.header ?? headerOf(options.carrier ?? AUTHORITY.carrier),
  },
  body: JSON.stringify(body),
});

const closeAll = (...kernels: readonly (SqliteKernel | undefined)[]): void => {
  for (const kernel of kernels) {
    try { kernel?.close(); } catch { /* best effort */ }
  }
};

describe('r12 access and degraded mode (6A-S1c)', () => {
  it('an unreachable remote endpoint gives the degraded state with a banner, commits to engram-memory and the scoped outbox atomically, and drains in causal order on recovery', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-r12-row21-a-'));
    let h: Harness | undefined;
    let reopened: SqliteBacked | undefined;
    try {
      h = harness(dir, { probeBudgetMs: 60 });
      // A fresh port fails closed: it never advertises healthy before
      // hydration and a successful probe+drain (B4).
      expect(h.port.status().state).toBe('degraded');
      expect(h.port.status().degradedReason).toBe('remote_unreachable');
      expect(h.port.status().userVisibleBanner).not.toBeNull();

      // A hanging remote probe is bounded by the probe budget: the transition
      // enters degraded instead of never settling.
      h.remoteState.mode = 'hang';
      let status = await h.port.refreshHealth();
      expect(status.state).toBe('degraded');
      expect(status.degradedReason).toBe('remote_unreachable');
      expect(status.degradedSince).toBe(T0);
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
      const first = await h.port.ingestSessionTurn(ingestInput(), AUTHORITY);
      const second = await h.port.ingestSessionTurn(ingestInput({
        citation: { sessionId: 's1', entryId: 'e2', ordinal: 2, contentDigest: digest('raw turn two') },
        idempotencyKey: 'ing-2',
        transcriptUtf8: 'raw turn two',
        payloadDigestSha256: digest('payload-2'),
      }), AUTHORITY);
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
      expect(tableNames(h.memory.kernel)).toEqual(['cm_meta', 'cm_ownership', 'cm_scope_rows', 'cm_scopes']);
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
      const faultyPort = createMemoryAccessPort(portOptions(h, { store: faultyStore, probeBudgetMs: 60 }));
      await expect(faultyPort.ingestSessionTurn(ingestInput({
        citation: { sessionId: 's1', entryId: 'e3', ordinal: 3, contentDigest: digest('raw turn three') },
        idempotencyKey: 'ing-3',
        transcriptUtf8: 'raw turn three',
        payloadDigestSha256: digest('payload-3'),
      }), AUTHORITY)).rejects.toThrow();
      expect(await h.memory.store.readRecord(JSON.stringify(['memory-record-v1', 'session-front', 's1', 'e3', '3']))).toBeNull();
      expect((await h.memory.store.readOutboxUnits(0)).map((unit) => unit.causalSeq)).toEqual([1, 2]);

      // Restart-safe recovery: close the kernel, reopen the same file, and a
      // fresh port fails closed first — degraded until it hydrates, with the
      // durable backlog visible — then drains and only then reports healthy.
      h.memory.kernel.close();
      reopened = openScopedStore(join(dir, 'engram-memory.db'), 'engram-memory');
      const restartedDrained: number[] = [];
      const restartedPort = createMemoryAccessPort(portOptions(h, {
        store: reopened.store,
        drainUnit: async (unit) => { restartedDrained.push(unit.causalSeq); },
      }));
      const freshStatus = restartedPort.status();
      expect(freshStatus.state).toBe('degraded'); // never healthy with an unhydrated backlog
      h.remoteState.mode = 'reject';
      const hydratedDegraded = await restartedPort.refreshHealth(); // hydrates, probe fails, stays degraded
      expect(hydratedDegraded.state).toBe('degraded');
      expect(hydratedDegraded.pendingOutboxUnits).toBe(2); // the durable backlog is reported
      h.remoteState.mode = 'ok';
      const recovered = await restartedPort.refreshHealth();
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
      }), AUTHORITY);
      await restartedPort.ingestSessionTurn(ingestInput({
        citation: { sessionId: 's1', entryId: 'e5', ordinal: 5, contentDigest: digest('raw turn five') },
        idempotencyKey: 'ing-5', transcriptUtf8: 'raw turn five', payloadDigestSha256: digest('payload-5'),
      }), AUTHORITY);
      expect((await reopened.store.readOutboxUnits(0)).map((unit) => unit.causalSeq)).toEqual([1, 2, 3, 4]);
      let failOn: number | null = 4;
      h.clockState.now = '2026-11-14T20:01:00.000Z'; // the previous drain lease expires
      const flakyPort = createMemoryAccessPort(portOptions(h, {
        store: reopened.store,
        drainUnit: async (unit) => {
          if (failOn !== null && unit.causalSeq === failOn) throw new Error('remote application failed');
          restartedDrained.push(unit.causalSeq);
        },
      }));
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
      const recoveredEvents = h.audit.filter((event) => event.event === 'memory.access.degraded_recovered');
      expect(recoveredEvents.map((event) => event.drainedUnits)).toEqual([2, 1]);
      expect(recoveredEvents[1]).toMatchObject({ tenantId: SCOPE.tenantId, workspaceId: SCOPE.workspaceId });

      // Single-flight drain with a concurrent write during the drain: the
      // backlog is reconciled before recovery completes, nothing is stranded,
      // and concurrent refreshes share one drain pass.
      h.remoteState.mode = 'reject';
      await flakyPort.refreshHealth();
      await flakyPort.ingestSessionTurn(ingestInput({
        citation: { sessionId: 's1', entryId: 'e6', ordinal: 6, contentDigest: digest('raw turn six') },
        idempotencyKey: 'ing-6', transcriptUtf8: 'raw turn six', payloadDigestSha256: digest('payload-6'),
      }), AUTHORITY);
      let extraWritten = false;
      const concurrentDrained: number[] = [];
      const concurrentPort = createMemoryAccessPort(portOptions(h, {
        store: reopened.store,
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
              payloadBytesUtf8Jcs: canon({ kind: 'context_log', note: 'written during drain' }),
              payloadDigestSha256: digest(canon({ kind: 'context_log', note: 'written during drain' })),
              trackControlled: false,
              idempotencyKey: 'drain-write-1',
            }], AUTHORITY);
          }
        },
      }));
      h.clockState.now = '2026-11-14T20:02:00.000Z'; // expire the previous lease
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
    } finally {
      closeAll(h?.memory.kernel, reopened?.kernel, h?.sessionDb.kernel);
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
      closeAll(h?.memory.kernel, h?.sessionDb.kernel);
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  it('the session-front ingest cites the session-db tuple and duplicates no transcript', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-r12-row21-b-'));
    let h: Harness | undefined;
    let tampered: Harness | undefined;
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
      const response = await postIngest(h, input);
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
      // The intent carries the VERIFIED authority (B12), never caller data
      // alone: the mandate HOLDER (body.instance) with the signing authority.
      expect(intent.verifiedAuthority).toMatchObject({
        instance: 'vector:worker', authorityKind: 'instance', signers: ['vector:principal'],
        rights: ['memory:read', 'memory:capture'],
      });
      expect(typeof intent.verifiedAuthority!.envelopeDigest).toBe('string');
      // B12/A7: every persisted byte payload is RFC 8785 canonical JSON — the
      // outbox unit and the engram-memory record anchor round-trip through
      // the JCS codec without a single byte changing.
      expect(outbox[0]!.payloadUtf8Jcs).toBe(canon(JSON.parse(outbox[0]!.payloadUtf8Jcs)));
      expect(record!.bytes.data).toBe(canon(JSON.parse(record!.bytes.data)));

      // Idempotent retry: same idempotency key replays the original commit,
      // allocates no new causal sequence, and never rewrites the sealed entry.
      const writesBefore = h.sessionDb.port.writeCount();
      const retry = await postIngest(h, input);
      expect(retry.status).toBe(200);
      const retryBody = await retry.json() as { commitId: string };
      expect(retryBody.commitId).toBe(body.commitId);
      expect((await h.memory.store.readOutboxUnits(0))).toHaveLength(1);
      expect(h.sessionDb.port.writeCount()).toBe(writesBefore);

      // Citation identities encode tuple components separately: ('a:b','c',1)
      // and ('a','b:c',1) are two distinct records, not one colliding key.
      const post = (citation: Record<string, unknown>, transcript2: string, key: string) => postIngest(h, {
        citation, metamodelClass: 'raw_event', payloadDigestSha256: digest(key), idempotencyKey: key, transcriptUtf8: transcript2,
      });
      const c1 = { sessionId: 'a:b', entryId: 'c', ordinal: 1, contentDigest: digest('t1') };
      const c2 = { sessionId: 'a', entryId: 'b:c', ordinal: 1, contentDigest: digest('t2') };
      expect((await post(c1, 't1', 'k1')).status).toBe(200);
      expect((await post(c2, 't2', 'k2')).status).toBe(200);
      expect(await h.memory.store.readRecord(JSON.stringify(['memory-record-v1', 'session-front', 'a:b', 'c', '1']))).not.toBeNull();
      expect(await h.memory.store.readRecord(JSON.stringify(['memory-record-v1', 'session-front', 'a', 'b:c', '1']))).not.toBeNull();

      // Extra properties on the citation (including transcript-bearing ones) are rejected.
      const extra = await postIngest(h, {
        citation: { ...c1, transcriptUtf8: 'sneaky', extra: 1 },
        metamodelClass: 'raw_event', payloadDigestSha256: digest('p'), idempotencyKey: 'bad-extra',
      });
      expect(extra.status).toBe(400);
      expect(await h.sessionDb.port.readEntry('a:b', 'c')).not.toBeNull(); // pre-existing entry untouched
      expect((await h.memory.store.readOutboxUnits(0)).some((unit) => unit.idempotencyKey === 'bad-extra')).toBe(false);

      // A digest unrelated to the transcript is refused before any store effect.
      const mismatch = await postIngest(h, {
        citation: { sessionId: 'sx', entryId: 'ex', ordinal: 1, contentDigest: digest('unrelated') },
        metamodelClass: 'raw_event', payloadDigestSha256: digest('p'), idempotencyKey: 'bad-digest',
        transcriptUtf8: 'actual transcript bytes',
      });
      expect(mismatch.status).toBe(400);
      expect(await h.sessionDb.port.readEntry('sx', 'ex')).toBeNull();
      expect(await h.memory.store.readRecord(JSON.stringify(['memory-record-v1', 'session-front', 'sx', 'ex', '1']))).toBeNull();

      // B11: a pre-existing authoritative sealed entry that disagrees with the
      // citation refuses the ingest with ZERO session-db effects (no write at
      // all) and no engram-memory commit.
      await h.sessionDb.port.writeEntry({ sessionId: 'sp', entryId: 'ep', ordinal: 42, contentDigest: digest('sealed') });
      const sealedWrites = h.sessionDb.port.writeCount();
      const sealedRefusal = await postIngest(h, {
        citation: { sessionId: 'sp', entryId: 'ep', ordinal: 1, contentDigest: digest('sealed') },
        metamodelClass: 'raw_event', payloadDigestSha256: digest('p'), idempotencyKey: 'sealed-1',
      });
      expect(sealedRefusal.status).toBe(400);
      expect(h.sessionDb.port.writeCount()).toBe(sealedWrites);
      expect((await h.sessionDb.port.readEntry('sp', 'ep')).ordinal).toBe(42);
      expect(await h.memory.store.readRecord(JSON.stringify(['memory-record-v1', 'session-front', 'sp', 'ep', '1']))).toBeNull();

      // The tuple is verified against the authoritative session-db entry: a
      // session-db that betrays the write (tampered ordinal) refuses the ingest
      // with no engram-memory commit.
      const tamperedDir = mkdtempSync(join(dir, 'tampered-'));
      tampered = harness(tamperedDir, { tamperOrdinal: true });
      const tamperedInput: SessionFrontIngestInput = {
        citation: { sessionId: 'st', entryId: 'et', ordinal: 9, contentDigest: digest('tt') },
        metamodelClass: 'turn_text', payloadDigestSha256: digest('tp'), idempotencyKey: 'tamper-1', transcriptUtf8: 'tt',
      };
      await expect(tampered.port.ingestSessionTurn(tamperedInput, AUTHORITY)).rejects.toThrow(/authoritative session-db/);
      expect(await tampered.memory.store.readRecord(JSON.stringify(['memory-record-v1', 'session-front', 'st', 'et', '9']))).toBeNull();
      expect(await tampered.memory.store.readOutboxUnits(0)).toEqual([]);

      // B11 (stated contract): session-db writeEntry is an ATOMIC
      // insert-or-confirm on the (session, entry, ordinal) identity — two
      // ports sealing the same tuple concurrently end with exactly one
      // sealed entry; divergent content loses with zero engram-memory
      // effects, and identical content confirms (both fulfilled, one entry).
      const portOne = createMemoryAccessPort(portOptions(h, {}));
      const portTwo = createMemoryAccessPort(portOptions(h, {}));
      const divergentOne: SessionFrontIngestInput = {
        citation: { sessionId: 'sc', entryId: 'ec', ordinal: 1, contentDigest: digest('conflict-one') },
        metamodelClass: 'raw_event', payloadDigestSha256: digest('pc-1'), idempotencyKey: 'cc-1',
        transcriptUtf8: 'conflict-one',
      };
      const divergentTwo: SessionFrontIngestInput = {
        citation: { sessionId: 'sc', entryId: 'ec', ordinal: 1, contentDigest: digest('conflict-two') },
        metamodelClass: 'raw_event', payloadDigestSha256: digest('pc-2'), idempotencyKey: 'cc-2',
        transcriptUtf8: 'conflict-two',
      };
      const divergentResults = await Promise.allSettled([
        portOne.ingestSessionTurn(divergentOne, AUTHORITY),
        portTwo.ingestSessionTurn(divergentTwo, AUTHORITY),
      ]);
      expect(divergentResults.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
      const sealed = await h.sessionDb.port.readEntry('sc', 'ec');
      expect(sealed).not.toBeNull();
      expect([digest('conflict-one'), digest('conflict-two')]).toContain(sealed!.contentDigest);
      expect(await h.memory.store.readRecord(JSON.stringify(['memory-record-v1', 'session-front', 'sc', 'ec', '1']))).not.toBeNull();
      expect((await h.memory.store.readOutboxUnits(0))
        .filter((unit) => unit.idempotencyKey === 'cc-1' || unit.idempotencyKey === 'cc-2')).toHaveLength(1);
      const identicalOne: SessionFrontIngestInput = {
        citation: { sessionId: 'sd', entryId: 'ed', ordinal: 1, contentDigest: digest('same transcript') },
        metamodelClass: 'raw_event', payloadDigestSha256: digest('pd-1'), idempotencyKey: 'ci-1',
        transcriptUtf8: 'same transcript',
      };
      const identicalTwo: SessionFrontIngestInput = {
        citation: { sessionId: 'sd', entryId: 'ed', ordinal: 1, contentDigest: digest('same transcript') },
        metamodelClass: 'raw_event', payloadDigestSha256: digest('pd-2'), idempotencyKey: 'ci-2',
        transcriptUtf8: 'same transcript',
      };
      const identicalResults = await Promise.allSettled([
        portOne.ingestSessionTurn(identicalOne, AUTHORITY),
        portTwo.ingestSessionTurn(identicalTwo, AUTHORITY),
      ]);
      expect(identicalResults.every((result) => result.status === 'fulfilled')).toBe(true);
      expect((await h.sessionDb.port.readEntry('sd', 'ed'))!.contentDigest).toBe(digest('same transcript'));

      // Malformed fork metadata and non-first-rank classes are refused 400.
      const badFork = await postIngest(h, {
        citation: { sessionId: 'sf', entryId: 'ef', ordinal: 1, contentDigest: digest('tf'), branchEpoch: 2 },
        metamodelClass: 'raw_event', payloadDigestSha256: digest('p'), idempotencyKey: 'bad-fork',
      });
      expect(badFork.status).toBe(400);
      const badEpoch = await postIngest(h, {
        citation: { sessionId: 'sf', entryId: 'ef', ordinal: 1, contentDigest: digest('tf'), branchEpoch: 0, parentEntryId: 'p' },
        metamodelClass: 'raw_event', payloadDigestSha256: digest('p'), idempotencyKey: 'bad-epoch',
      });
      expect(badEpoch.status).toBe(400);
      const wrongClass = await postIngest(h, {
        citation: { sessionId: 'sw', entryId: 'ew', ordinal: 1, contentDigest: digest('tw') },
        metamodelClass: 'typed_node', payloadDigestSha256: digest('p'), idempotencyKey: 'bad-class',
      });
      expect(wrongClass.status).toBe(400);

      // A malformed citation tuple is refused 400 before any store effect.
      const bad = await postIngest(h, {
        citation: { sessionId: '', entryId: 'x', ordinal: 1, contentDigest: 'nope' },
        metamodelClass: 'raw_event', payloadDigestSha256: digest('p'), idempotencyKey: 'bad',
      });
      expect(bad.status).toBe(400);
      expect(await h.sessionDb.port.readEntry('', 'x')).toBeNull();
    } finally {
      closeAll(h?.memory.kernel, h?.sessionDb.kernel, tampered?.memory.kernel, tampered?.sessionDb.kernel);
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
      const registration = await h.port.writeRecords([envelope('tpl-1', templateRef, canon({ kind: 'ontology_template' }), true, 'tpl-1')], TRACK_AUTHORITY);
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
      // B12/A7: the registration's outbox intent is persisted as canonical JCS
      // bytes — round-tripping through the codec changes nothing.
      const registrationUnits = await h.memory.store.readOutboxUnits(0);
      const registrationUnit = registrationUnits[registrationUnits.length - 1]!;
      expect(registrationUnit.payloadUtf8Jcs).toBe(canon(JSON.parse(registrationUnit.payloadUtf8Jcs)));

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
      const incumbentPayload = canon({ kind: 'typed_node', trackControlled: true, note: 'incumbent' });
      const first = await h.port.writeRecords([nodeEnvelope(incumbentPayload, true, 'w-1')], TRACK_AUTHORITY);
      expect(first.committedRecordIds).toEqual(['rec-1']);
      const incumbent = await h.memory.store.readRecord(trackKey);
      expect(incumbent).not.toBeNull();
      expect(incumbent!.bytes.data).toBe(incumbentPayload);
      expect(await h.memory.store.readAggregate(trackControlMarkerKey(trackKey))).not.toBeNull();

      // M5/N12: the port enforces RFC 8785 canonical payload bytes with the
      // project's actual JCS codec — property-order and numeric-key-order
      // equivalents are refused, not silently re-serialized. The digests match
      // the supplied bytes, so only canonicality can refuse them.
      const unitsAtValidation = (await h.memory.store.readOutboxUnits(0)).length;
      const nonCanonicalOrder = '{"note":"nc","kind":"typed_node"}'; // JCS: kind precedes note
      const nonCanonicalNumericKeys = '{"9":"b","10":"a"}'; // JCS: "10" precedes "9"
      for (const [suffix, badPayload] of [['a', nonCanonicalOrder], ['b', nonCanonicalNumericKeys]] as const) {
        await expect(h.port.writeRecords([nodeEnvelope(badPayload, false, `nc-${suffix}`)], TRACK_AUTHORITY))
          .rejects.toThrow(/not canonical JSON/);
      }
      // N11: malformed envelopes fail closed before any store effect — a
      // template-bound record without its reference (undefined, not null), a
      // non-boolean protection flag and a mistyped entity identifier.
      await expect(h.port.writeRecords([
        { ...envelope('tpl-bad', templateRef, canon({ kind: 'ontology_template' }), true, 'tpl-bad'), templateRef: undefined } as never,
      ], TRACK_AUTHORITY)).rejects.toThrow(/require a template reference/);
      await expect(h.port.writeRecords([nodeEnvelope(incumbentPayload, 'yes' as never, 'nc-flag')], TRACK_AUTHORITY))
        .rejects.toThrow(/fails validation/);
      await expect(h.port.writeRecords([
        { ...nodeEnvelope(incumbentPayload, false, 'nc-entity'), entityTypeId: 5 } as never,
      ], TRACK_AUTHORITY)).rejects.toThrow(/fails validation/);
      expect((await h.memory.store.readOutboxUnits(0)).length).toBe(unitsAtValidation);

      // A colliding offline write without the authority witness: the incumbent
      // bytes stay, the payload is staged as a proposal with a unique
      // operation-derived identity and the hash of the actual staged bytes,
      // and the conflict is routed to Track.
      const unitsBefore = (await h.memory.store.readOutboxUnits(0)).length;
      const collidingPayload = canon({ kind: 'typed_node', trackControlled: false, note: 'offline edit' });
      const collision = await h.port.writeRecords([nodeEnvelope(collidingPayload, false, 'w-2')], AUTHORITY);
      expect(collision.committedRecordIds).toEqual([]);
      expect(collision.preservedTrackControlledIds).toEqual(['rec-1']);
      const expectedProposalKey = conflictProposalKey('rec-1', 'w-2');
      expect(collision.stagedConflictProposalIds).toEqual([expectedProposalKey]);
      const after = await h.memory.store.readRecord(trackKey);
      expect(after!.bytes.data).toBe(incumbentPayload);
      expect(after!.contentHash).toBe(incumbent!.contentHash);
      const proposal = await h.memory.store.readRecord(expectedProposalKey);
      expect(proposal).not.toBeNull();
      const stagedBytes = proposal!.bytes.data;
      expect(proposal!.contentHash).toBe(digest(stagedBytes)); // hash of the persisted bytes
      const proposalValue = JSON.parse(stagedBytes) as Record<string, unknown> & { original: Record<string, unknown> };
      // N9: the complete original envelope is preserved untouched inside the
      // wrapper, and the returned identity is the canonical stored key.
      expect(proposalValue).toMatchObject({
        kind: 'memory-conflict-proposal-v1',
        status: 'conflict_pending_track_control',
        resolutionAuthority: 'track',
        incumbentRecordId: 'rec-1',
        operationIdempotencyKey: 'w-2',
      });
      expect(proposalValue.original).toEqual({
        recordId: 'rec-1', metamodelClass: 'typed_node', templateRef,
        entityTypeId: 'work-package', payloadBytesUtf8Jcs: collidingPayload,
        payloadDigestSha256: digest(collidingPayload), trackControlled: false, idempotencyKey: 'w-2',
      });
      // The refused record never reaches the outbox; the routing notification is
      // emitted after commitment with the canonical proposal identity.
      expect((await h.memory.store.readOutboxUnits(0)).length).toBe(unitsBefore);
      expect(h.audit.some((event) => event.event === 'track.control.conflict_routed'
        && event.recordId === 'rec-1'
        && event.proposalId === expectedProposalKey
        && event.resolutionAuthority === 'track')).toBe(true);

      // A forged witness (caller-controlled flag + predecessor digest but no
      // embedded sentropic.track mandate) does not authorize the transition.
      const forgedPayload = canon({
        kind: 'typed_node', trackControlled: true,
        trackControl: { expectedRevisionDigestSha256: incumbent!.contentHash },
        note: 'forged',
      });
      const forged = await h.port.writeRecords([nodeEnvelope(forgedPayload, true, 'w-3')], TRACK_AUTHORITY);
      expect(forged.committedRecordIds).toEqual([]);
      expect(forged.preservedTrackControlledIds).toEqual(['rec-1']);
      expect((await h.memory.store.readRecord(trackKey))!.bytes.data).toBe(incumbentPayload);

      // B6: even the FULL structural witness (embedded MANDATE with
      // track:control, signatures and the exact predecessor digest) does not
      // authorize the transition when the cryptographically verified mandate
      // lacks the track:control right — caller-supplied mandate data alone is
      // never sufficient.
      const witnessPayload = canon({
        kind: 'typed_node', trackControlled: true, note: 'witness without right',
        trackControl: {
          expectedRevisionDigestSha256: incumbent!.contentHash,
          mandate: {
            protocol: 'sentropic.h2a', artifactKind: 'MANDATE',
            body: { kind: 'MANDATE', rights: ['track:control'] }, signatures: ['sig-1'],
          },
        },
      });
      const witnessNoRight = await h.port.writeRecords([nodeEnvelope(witnessPayload, true, 'w-3b')], AUTHORITY);
      expect(witnessNoRight.committedRecordIds).toEqual([]);
      expect(witnessNoRight.preservedTrackControlledIds).toEqual(['rec-1']);
      expect((await h.memory.store.readRecord(trackKey))!.bytes.data).toBe(incumbentPayload);

      // A mandate-shaped witness without the track:control right, or without
      // signatures, is still refused.
      const noRight = canon({
        kind: 'typed_node', trackControlled: true,
        trackControl: {
          expectedRevisionDigestSha256: incumbent!.contentHash,
          mandate: { protocol: 'sentropic.h2a', artifactKind: 'MANDATE', body: { rights: ['memory:read'] }, signatures: ['s'] },
        },
      });
      expect((await h.port.writeRecords([nodeEnvelope(noRight, true, 'w-4')], TRACK_AUTHORITY)).preservedTrackControlledIds).toEqual(['rec-1']);
      const noSig = canon({
        kind: 'typed_node', trackControlled: true,
        trackControl: {
          expectedRevisionDigestSha256: incumbent!.contentHash,
          mandate: { protocol: 'sentropic.h2a', artifactKind: 'MANDATE', body: { rights: ['track:control'] }, signatures: [] },
        },
      });
      expect((await h.port.writeRecords([nodeEnvelope(noSig, true, 'w-5')], TRACK_AUTHORITY)).preservedTrackControlledIds).toEqual(['rec-1']);

      // The full structural witness WITH the verified track:control right passes
      // the access gate (the record is not preserved or staged as a conflict);
      // the frozen immutable storage representation then refuses the in-place
      // rewrite, so nothing commits and the incumbent stays byte-for-byte (OD1-A).
      const authorizedPayload = canon({
        kind: 'typed_node', trackControlled: true, note: 'track transition',
        trackControl: {
          expectedRevisionDigestSha256: incumbent!.contentHash,
          mandate: {
            protocol: 'sentropic.h2a', artifactKind: 'MANDATE',
            body: { kind: 'MANDATE', rights: ['track:control'] }, signatures: ['sig-1'],
          },
        },
      });
      await expect(h.port.writeRecords([nodeEnvelope(authorizedPayload, true, 'w-6')], TRACK_AUTHORITY)).rejects.toThrow();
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
        nodeEnvelope(canon({ kind: 'typed_node', trackControlled: false, note: 'a' }), false, 'dup-1'),
        nodeEnvelope(canon({ kind: 'typed_node', trackControlled: false, note: 'b' }), false, 'dup-2'),
      ], TRACK_AUTHORITY)).rejects.toThrow(/duplicate recordId/);

      // Concurrent offline template, same version with a divergent digest:
      // refused and routed to Track; the refused record is quarantined, not
      // committed, and never appears in committedRecordIds or the outbox.
      const unitsBeforeDivergent = (await h.memory.store.readOutboxUnits(0)).length;
      const divergentRef = { ...templateRef, templateDigestSha256: digest('template-v1-other-bytes') };
      const divergent = await h.port.writeRecords([envelope('tpl-2', divergentRef, canon({ kind: 'ontology_template' }), false, 'tpl-2')], AUTHORITY);
      expect(divergent.refusedConcurrentTemplates).toHaveLength(1);
      expect(divergent.refusedConcurrentTemplates[0]).toMatchObject({
        reason: 'divergent_digest_for_same_version',
        resolutionAuthority: 'track',
        incumbentDigestSha256: templateRef.templateDigestSha256,
      });
      expect(divergent.refusedConcurrentTemplates[0]!.templateRef.templateDigestSha256).toBe(divergentRef.templateDigestSha256);
      expect(divergent.committedRecordIds).toEqual([]);
      expect((await h.memory.store.readOutboxUnits(0)).length).toBe(unitsBeforeDivergent);
      const quarantined = await h.memory.store.readRecord(conflictProposalKey('tpl-2', 'tpl-2'));
      expect(quarantined).not.toBeNull();
      expect(JSON.parse(quarantined!.bytes.data)).toMatchObject({
        status: 'refused_concurrent_template', resolutionAuthority: 'track',
        original: { recordId: 'tpl-2', trackControlled: false },
      });

      // A version advance without a linear supersedes chain, a stale version
      // and a nonnumeric version are all refused as competing offline heads.
      const headRef = {
        ...templateRef, templateVersion: '2', templateDigestSha256: digest('template-v2-bytes'),
        parentTemplateDigestSha256: digest('unrelated-parent'),
      };
      const head = await h.port.writeRecords([envelope('tpl-3', headRef, canon({ kind: 'ontology_template' }), false, 'tpl-3')], AUTHORITY);
      expect(head.refusedConcurrentTemplates).toHaveLength(1);
      expect(head.refusedConcurrentTemplates[0]).toMatchObject({ reason: 'concurrent_offline_template_head', resolutionAuthority: 'track' });
      const stale = await h.port.writeRecords([envelope('tpl-4', { ...templateRef, templateVersion: '0' }, canon({ kind: 'ontology_template' }), false, 'tpl-4')], AUTHORITY);
      expect(stale.refusedConcurrentTemplates[0]).toMatchObject({ reason: 'concurrent_offline_template_head' });
      const nonNumeric = await h.port.writeRecords([envelope('tpl-5', { ...templateRef, templateVersion: 'x' }, canon({ kind: 'ontology_template' }), false, 'tpl-5')], AUTHORITY);
      expect(nonNumeric.refusedConcurrentTemplates[0]).toMatchObject({ reason: 'concurrent_offline_template_head' });

      // N3: two individually VALID successors claiming the same incumbent
      // predecessor are BOTH refused — whichever order they arrive in; the
      // batch never picks a first-candidate winner and the head does not move.
      const successorA = { ...templateRef, templateVersion: '2', templateDigestSha256: digest('v2-a'), parentTemplateDigestSha256: templateRef.templateDigestSha256 };
      const successorB = { ...templateRef, templateVersion: '2', templateDigestSha256: digest('v2-b'), parentTemplateDigestSha256: templateRef.templateDigestSha256 };
      const orderOne = await h.port.writeRecords([
        envelope('tpl-6', successorA, canon({ kind: 'ontology_template' }), false, 'tpl-6'),
        envelope('tpl-7', successorB, canon({ kind: 'ontology_template' }), false, 'tpl-7'),
      ], AUTHORITY);
      expect(orderOne.refusedConcurrentTemplates).toHaveLength(2);
      expect(orderOne.committedRecordIds).toEqual([]);
      expect(orderOne.refusedConcurrentTemplates.map((entry) => entry.templateRef.templateDigestSha256).sort())
        .toEqual([successorA.templateDigestSha256, successorB.templateDigestSha256].sort());
      const orderTwo = await h.port.writeRecords([
        envelope('tpl-8', successorB, canon({ kind: 'ontology_template' }), false, 'tpl-8'),
        envelope('tpl-9', successorA, canon({ kind: 'ontology_template' }), false, 'tpl-9'),
      ], AUTHORITY);
      expect(orderTwo.refusedConcurrentTemplates).toHaveLength(2);
      expect(orderTwo.committedRecordIds).toEqual([]);
      expect(JSON.parse((await h.memory.store.readAggregate(templateHeadKey('track', 'wp-template')))!.value.data)).toEqual({
        templateVersion: '1', templateDigestSha256: templateRef.templateDigestSha256,
      });
      // Divergent registrations inside ONE batch with distinct successor
      // versions of the same predecessor are also both refused.
      const chain = await h.port.writeRecords([
        envelope('tpl-10', { ...templateRef, templateVersion: '2', templateDigestSha256: digest('v2-c'), parentTemplateDigestSha256: templateRef.templateDigestSha256 }, canon({ kind: 'ontology_template' }), false, 'tpl-10'),
        envelope('tpl-11', { ...templateRef, templateVersion: '3', templateDigestSha256: digest('v3-c'), parentTemplateDigestSha256: templateRef.templateDigestSha256 }, canon({ kind: 'ontology_template' }), false, 'tpl-11'),
      ], AUTHORITY);
      expect(chain.refusedConcurrentTemplates).toHaveLength(2);
      expect(chain.committedRecordIds).toEqual([]);

      // Two concurrent TRANSACTIONS: the first successor commits and advances
      // the head; the second (same claimed predecessor) is refused as divergent.
      const winner = await h.port.writeRecords([
        envelope('tpl-12', successorA, canon({ kind: 'ontology_template' }), false, 'tpl-12'),
      ], TRACK_AUTHORITY);
      expect(winner.refusedConcurrentTemplates).toEqual([]);
      expect(winner.committedRecordIds).toEqual(['tpl-12']);
      const loser = await h.port.writeRecords([
        envelope('tpl-13', successorB, canon({ kind: 'ontology_template' }), false, 'tpl-13'),
      ], TRACK_AUTHORITY);
      expect(loser.committedRecordIds).toEqual([]);
      expect(loser.refusedConcurrentTemplates).toHaveLength(1);
      expect(loser.refusedConcurrentTemplates[0]).toMatchObject({ reason: 'divergent_digest_for_same_version' });
      expect(JSON.parse((await h.memory.store.readAggregate(templateHeadKey('track', 'wp-template')))!.value.data)).toEqual({
        templateVersion: '2', templateDigestSha256: successorA.templateDigestSha256,
      });

      // N9 colon ambiguity: proposal identities are canonical JSON tuples, so
      // ('a:b','c') and ('a','b:c') are distinct proposals, not one colliding id.
      const colonOne = await h.port.writeRecords([
        envelope('a:b', { ...templateRef, templateVersion: 'x' }, canon({ kind: 'ontology_template' }), false, 'c'),
      ], AUTHORITY);
      const colonTwo = await h.port.writeRecords([
        envelope('a', { ...templateRef, templateVersion: 'y' }, canon({ kind: 'ontology_template' }), false, 'b:c'),
      ], AUTHORITY);
      expect(colonOne.stagedConflictProposalIds).toEqual([conflictProposalKey('a:b', 'c')]);
      expect(colonTwo.stagedConflictProposalIds).toEqual([conflictProposalKey('a', 'b:c')]);
      expect(colonOne.stagedConflictProposalIds[0]).not.toBe(colonTwo.stagedConflictProposalIds[0]);
      expect(await h.memory.store.readRecord(conflictProposalKey('a:b', 'c'))).not.toBeNull();
      expect(await h.memory.store.readRecord(conflictProposalKey('a', 'b:c'))).not.toBeNull();

      // N13/M1: the version grammar is enforced on genesis registrations too —
      // malformed initial versions ('x', '01', '2.0') fail closed and never
      // create a head, and numerically equivalent spellings never compare equal.
      for (const [recordId, version] of [['tpl-g1', 'x'], ['tpl-g2', '01'], ['tpl-g3', '2.0']] as const) {
        const genesis = await h.port.writeRecords([
          envelope(recordId, { lineage: 'track', templateId: 'genesis-template', templateVersion: version, templateDigestSha256: digest(`genesis-${version}`) }, canon({ kind: 'ontology_template' }), false, recordId),
        ], AUTHORITY);
        expect(genesis.refusedConcurrentTemplates, `${recordId} ${version}`).toHaveLength(1);
        expect(genesis.committedRecordIds, `${recordId} ${version}`).toEqual([]);
        expect(await h.memory.store.readAggregate(templateHeadKey('track', 'genesis-template'))).toBeNull();
      }
      const leadingZero = await h.port.writeRecords([
        envelope('tpl-g4', { lineage: 'track', templateId: 'genesis-template', templateVersion: '02', templateDigestSha256: digest('genesis-02') }, canon({ kind: 'ontology_template' }), false, 'tpl-g4'),
      ], AUTHORITY);
      expect(leadingZero.refusedConcurrentTemplates).toHaveLength(1);

      // N4: a template registration whose RECORD is refused (protected
      // incumbent at the registration key) never advances the head.
      const n4Ref = { lineage: 'track', templateId: 'n4-template', templateVersion: '2', templateDigestSha256: digest('n4-v2'), parentTemplateDigestSha256: digest('n4-v1') };
      const n4RecordKey = JSON.stringify(['memory-ontology-template-v1', 'track', 'n4-template', '2', n4Ref.templateDigestSha256, 'tpl-n4']);
      const n4Incumbent = canon({ kind: 'ontology_template', trackControlled: true, note: 'protected registration slot' });
      await h.memory.store.commitAtomic({
        records: [{ key: n4RecordKey, bytes: { format: 'utf8', data: n4Incumbent }, contentHash: digest(n4Incumbent) }],
        updates: [{
          key: trackControlMarkerKey(n4RecordKey), version: 1,
          value: { format: 'utf8', data: JSON.stringify({ recordId: 'tpl-n4', contentHash: digest(n4Incumbent), trackControlled: true }) },
        }],
        idempotencyKey: 'n4-incumbent',
      });
      await h.memory.store.commitAtomic({
        updates: [{
          key: templateHeadKey('track', 'n4-template'), version: 1,
          value: { format: 'utf8', data: JSON.stringify({ templateVersion: '1', templateDigestSha256: digest('n4-v1') }) },
        }],
        idempotencyKey: 'n4-head-v1',
      });
      const refusedRegistration = await h.port.writeRecords([
        envelope('tpl-n4', n4Ref, canon({ kind: 'ontology_template', note: 'colliding registration' }), false, 'tpl-n4'),
      ], TRACK_AUTHORITY);
      expect(refusedRegistration.committedRecordIds).toEqual([]);
      expect(refusedRegistration.preservedTrackControlledIds).toEqual(['tpl-n4']);
      expect(refusedRegistration.refusedConcurrentTemplates).toEqual([]);
      // The head is derived exclusively from accepted records: it stays at v1.
      expect(JSON.parse((await h.memory.store.readAggregate(templateHeadKey('track', 'n4-template')))!.value.data))
        .toEqual({ templateVersion: '1', templateDigestSha256: digest('n4-v1') });
      // A dependent advance whose predecessor registration was refused dies too.
      const dependent = await h.port.writeRecords([
        envelope('tpl-n5', { ...n4Ref, templateVersion: '3', templateDigestSha256: digest('n4-v3'), parentTemplateDigestSha256: n4Ref.templateDigestSha256 }, canon({ kind: 'ontology_template' }), false, 'tpl-n5'),
      ], TRACK_AUTHORITY);
      expect(dependent.committedRecordIds).toEqual([]);
      expect(dependent.refusedConcurrentTemplates).toHaveLength(1);
      expect(dependent.refusedConcurrentTemplates[0]).toMatchObject({ reason: 'concurrent_offline_template_head' });

      // N8: an identical replay of protected bytes whose incoming flag says
      // trackControlled: false still advertises authoritative protection — the
      // outbox intent is derived from the persisted state, not the flag alone.
      const replayUnitsBefore = (await h.memory.store.readOutboxUnits(0)).length;
      const replay = await h.port.writeRecords([nodeEnvelope(incumbentPayload, false, 'w-replay')], AUTHORITY);
      expect(replay.committedRecordIds).toEqual(['rec-1']);
      const replayOutbox = await h.memory.store.readOutboxUnits(0);
      expect(replayOutbox).toHaveLength(replayUnitsBefore + 1);
      const replayIntent = JSON.parse(replayOutbox[replayOutbox.length - 1]!.payloadUtf8Jcs) as OutboxMutationIntent;
      expect(replayIntent.trackControlled).toBe(true);
      expect(replayIntent.verifiedAuthority!.rights).toEqual(['memory:read', 'memory:capture']);
    } finally {
      closeAll(h?.memory.kernel, h?.sessionDb.kernel);
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  it('detects divergent successors across the whole proposed lineage, order-independently', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-r12-row21-lineage-'));
    let h: Harness | undefined;
    try {
      h = harness(dir);
      const ref = (templateId: string, version: string, dig: string, parent?: string): OntologyTemplateEnvelopeRef => ({
        lineage: 'track', templateId, templateVersion: version, templateDigestSha256: digest(dig),
        ...(parent !== undefined ? { parentTemplateDigestSha256: digest(parent) } : {}),
      });
      const envelope = (recordId: string, templateRef: OntologyTemplateEnvelopeRef, idempotencyKey: string): DomainBlindRecordEnvelope => ({
        recordId, metamodelClass: 'ontology_template', templateRef, entityTypeId: null,
        payloadBytesUtf8Jcs: canon({ kind: 'ontology_template', note: recordId }),
        payloadDigestSha256: digest(canon({ kind: 'ontology_template', note: recordId })),
        trackControlled: false, idempotencyKey,
      });
      const seedHead = (templateId: string, version: string, dig: string): Promise<unknown> =>
        h!.memory.store.commitAtomic({
          updates: [{
            key: templateHeadKey('track', templateId), version: 1,
            value: {
              format: 'utf8',
              data: JSON.stringify({ templateVersion: version, templateDigestSha256: digest(dig) }),
            },
          }],
          idempotencyKey: `seed-${templateId}`,
        });
      const headOf = async (templateId: string): Promise<{ templateVersion: string; templateDigestSha256: string } | null> => {
        const row = await h!.memory.store.readAggregate(templateHeadKey('track', templateId));
        return row === null ? null : JSON.parse(row.value.data);
      };

      // B9: successors of an INTERMEDIATE head diverge — the refusal is
      // computed over the whole proposed lineage, never first-come-first-
      // served, so both input orders refuse C and D and commit only B.
      for (const [order, templateId] of [[['B', 'C', 'D'], 'tpl-inter-1'], [['D', 'C', 'B'], 'tpl-inter-2']] as const) {
        await seedHead(templateId, '1', 'A');
        const refs = {
          B: ref(templateId, '2', 'B', 'A'),
          C: ref(templateId, '3', 'C', 'B'),
          D: ref(templateId, '4', 'D', 'B'),
        };
        const result = await h.port.writeRecords(
          order.map((name, index) => envelope(`b9-inter-${templateId}-${name}`, refs[name], `k-${templateId}-${index}`)),
          AUTHORITY,
        );
        expect(result.refusedConcurrentTemplates.map((entry) => entry.templateRef.templateDigestSha256).sort())
          .toEqual([digest('C'), digest('D')].sort());
        expect(result.refusedConcurrentTemplates.every((entry) => entry.reason === 'concurrent_offline_template_head')).toBe(true);
        expect(result.committedRecordIds).toEqual([`b9-inter-${templateId}-B`]);
        expect(await headOf(templateId)).toEqual({ templateVersion: '2', templateDigestSha256: digest('B') });
      }

      // B9: concealed competitors — two successors at the same version with
      // divergent digests make a LATER advance on the same predecessor refuse
      // too: the whole competing set fails closed, whichever order it arrives.
      await seedHead('tpl-conceal', '1', 'A');
      const concealed = await h.port.writeRecords([
        envelope('b9-conceal-B', ref('tpl-conceal', '2', 'Bc', 'A'), 'k-conceal-0'),
        envelope('b9-conceal-C', ref('tpl-conceal', '2', 'Cc', 'A'), 'k-conceal-1'),
        envelope('b9-conceal-D', ref('tpl-conceal', '3', 'Dc', 'A'), 'k-conceal-2'),
      ], AUTHORITY);
      expect(concealed.refusedConcurrentTemplates).toHaveLength(3);
      expect(concealed.committedRecordIds).toEqual([]);
      expect(await headOf('tpl-conceal')).toEqual({ templateVersion: '1', templateDigestSha256: digest('A') });

      // B9: a linear chain commits in any input order.
      for (const [order, templateId] of [[['B', 'C'], 'tpl-linear-1'], [['C', 'B'], 'tpl-linear-2']] as const) {
        await seedHead(templateId, '1', 'A');
        const refs = {
          B: ref(templateId, '2', `B${templateId}`, 'A'),
          C: ref(templateId, '3', `C${templateId}`, `B${templateId}`),
        };
        const result = await h.port.writeRecords(
          order.map((name, index) => envelope(`b9-linear-${templateId}-${name}`, refs[name], `k-${templateId}-${index}`)),
          AUTHORITY,
        );
        expect(result.refusedConcurrentTemplates).toEqual([]);
        expect([...result.committedRecordIds].sort())
          .toEqual([`b9-linear-${templateId}-B`, `b9-linear-${templateId}-C`].sort());
        expect(await headOf(templateId)).toEqual({ templateVersion: '3', templateDigestSha256: digest(`C${templateId}`) });
      }

      // B9: a genesis registration plus its immediate successor commits in
      // any input order (no competing genesis, no phantom predecessor).
      for (const [order, templateId] of [[['G', 'B'], 'tpl-genesis-1'], [['B', 'G'], 'tpl-genesis-2']] as const) {
        const refs = {
          G: ref(templateId, '1', `G${templateId}`),
          B: ref(templateId, '2', `B${templateId}`, `G${templateId}`),
        };
        const result = await h.port.writeRecords(
          order.map((name, index) => envelope(`b9-genesis-${templateId}-${name}`, refs[name], `k-${templateId}-${index}`)),
          AUTHORITY,
        );
        expect(result.refusedConcurrentTemplates).toEqual([]);
        expect([...result.committedRecordIds].sort())
          .toEqual([`b9-genesis-${templateId}-G`, `b9-genesis-${templateId}-B`].sort());
        expect(await headOf(templateId)).toEqual({ templateVersion: '2', templateDigestSha256: digest(`B${templateId}`) });
      }

      // B9: the same (version, digest) identity with DISTINCT predecessor
      // claims is an inconsistent duplicate — both are refused, no winner.
      await seedHead('tpl-dup', '1', 'A');
      const dupResult = await h.port.writeRecords([
        envelope('b9-dup-X', ref('tpl-dup', '2', 'X', 'A'), 'k-dup-0'),
        envelope('b9-dup-Y', ref('tpl-dup', '2', 'X', 'Z'), 'k-dup-1'),
      ], AUTHORITY);
      expect(dupResult.refusedConcurrentTemplates).toHaveLength(2);
      expect(dupResult.committedRecordIds).toEqual([]);
      expect(await headOf('tpl-dup')).toEqual({ templateVersion: '1', templateDigestSha256: digest('A') });

      // M1/N13: a malformed PERSISTED head version fails closed for every
      // member of the group — no successor is accepted against a head the
      // guard cannot interpret.
      await seedHead('tpl-poison', '01', 'P');
      const poisoned = await h.port.writeRecords([
        envelope('b9-poison-B', ref('tpl-poison', '2', 'Pb', 'P'), 'k-poison-0'),
      ], AUTHORITY);
      expect(poisoned.refusedConcurrentTemplates).toHaveLength(1);
      expect(poisoned.refusedConcurrentTemplates[0]).toMatchObject({ reason: 'concurrent_offline_template_head' });
      expect(poisoned.committedRecordIds).toEqual([]);
      expect(await headOf('tpl-poison')).toEqual({ templateVersion: '01', templateDigestSha256: digest('P') });

      // M10: an incumbent record whose bytes are not parseable JSON is
      // treated as protected when the persisted marker says so — the write is
      // staged as a proposal, never an overwrite of the unparseable bytes.
      const m10Key = JSON.stringify(['memory-record-v1', 'rec-m10']);
      const m10Bytes = '{"broken": true';
      await h.memory.store.commitAtomic({
        records: [{ key: m10Key, bytes: { format: 'utf8', data: m10Bytes }, contentHash: digest(m10Bytes) }],
        updates: [{
          key: trackControlMarkerKey(m10Key), version: 1,
          value: {
            format: 'utf8',
            data: JSON.stringify({ recordId: 'rec-m10', contentHash: digest(m10Bytes), trackControlled: true }),
          },
        }],
        idempotencyKey: 'm10-incumbent',
      });
      const m10 = await h.port.writeRecords([{
        recordId: 'rec-m10', metamodelClass: 'context_log', templateRef: null, entityTypeId: null,
        payloadBytesUtf8Jcs: canon({ kind: 'context_log', note: 'over an unparseable incumbent' }),
        payloadDigestSha256: digest(canon({ kind: 'context_log', note: 'over an unparseable incumbent' })),
        trackControlled: false, idempotencyKey: 'w-m10',
      }], AUTHORITY);
      expect(m10.committedRecordIds).toEqual([]);
      expect(m10.preservedTrackControlledIds).toEqual(['rec-m10']);
      expect((await h.memory.store.readRecord(m10Key))!.bytes.data).toBe(m10Bytes);
    } finally {
      closeAll(h?.memory.kernel, h?.sessionDb.kernel);
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  it('finalizes every receipt field from the same transactional decisions (M2/A11)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-r12-row21-m2-'));
    let h: Harness | undefined;
    try {
      h = harness(dir);
      await h.memory.store.commitAtomic({
        updates: [{
          key: templateHeadKey('track', 'tpl-m2'), version: 1,
          value: {
            format: 'utf8',
            data: JSON.stringify({ templateVersion: '1', templateDigestSha256: digest('A') }),
          },
        }],
        idempotencyKey: 'seed-tpl-m2',
      });
      const ref = (version: string, dig: string, parent: string): OntologyTemplateEnvelopeRef => ({
        lineage: 'track', templateId: 'tpl-m2', templateVersion: version,
        templateDigestSha256: digest(dig), parentTemplateDigestSha256: digest(parent),
      });
      const envelope = (recordId: string, templateRef: OntologyTemplateEnvelopeRef, idempotencyKey: string): DomainBlindRecordEnvelope => ({
        recordId, metamodelClass: 'ontology_template', templateRef, entityTypeId: null,
        payloadBytesUtf8Jcs: canon({ kind: 'ontology_template', note: recordId }),
        payloadDigestSha256: digest(canon({ kind: 'ontology_template', note: recordId })),
        trackControlled: false, idempotencyKey,
      });
      // M2/A11: C and D are refused as competing successors of B in the
      // template pass — after the record pass provisionally accepted them.
      // Every receipt field must tell the same story: excluded from
      // committedRecordIds AND recordDecisions.commit === false, in the
      // returned receipt and in the persisted replay alike.
      const batch = [
        envelope('m2-B', ref('2', 'B', 'A'), 'k-m2-0'),
        envelope('m2-C', ref('3', 'C', 'B'), 'k-m2-1'),
        envelope('m2-D', ref('4', 'D', 'B'), 'k-m2-2'),
      ];
      const result = await h.port.writeRecords(batch, AUTHORITY);
      expect(result.committedRecordIds).toEqual(['m2-B']);
      expect(result.refusedConcurrentTemplates.map((entry) => entry.templateRef.templateDigestSha256).sort())
        .toEqual([digest('C'), digest('D')].sort());
      const decisionOf = (recordId: string): boolean | undefined =>
        result.recordDecisions.find((decision) => decision.recordId === recordId)?.commit;
      expect(decisionOf('m2-B')).toBe(true);
      expect(decisionOf('m2-C')).toBe(false);
      expect(decisionOf('m2-D')).toBe(false);
      expect(result.recordDecisions.filter((decision) => decision.commit).map((decision) => decision.recordId))
        .toEqual(result.committedRecordIds);
      const retry = await h.port.writeRecords(batch, AUTHORITY);
      expect(retry.recordDecisions).toEqual(result.recordDecisions);
      expect(retry.committedRecordIds).toEqual(['m2-B']);
    } finally {
      closeAll(h?.memory.kernel, h?.sessionDb.kernel);
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  it('returns the original receipt for an identical write retry, never overwrites a concurrently created incumbent, and notifies conflicts exactly once', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-r12-row21-replay-'));
    let h: Harness | undefined;
    try {
      h = harness(dir);
      const envelope = (recordId: string, note: string, idempotencyKey: string): DomainBlindRecordEnvelope => ({
        recordId,
        metamodelClass: 'context_log',
        templateRef: null,
        entityTypeId: null,
        payloadBytesUtf8Jcs: canon({ kind: 'context_log', note }),
        payloadDigestSha256: digest(canon({ kind: 'context_log', note })),
        trackControlled: false,
        idempotencyKey,
      });

      // N6/M7: an identical retry of the same operation returns the original
      // authoritative receipt — the state-dependent guards of the retry never
      // diverge, no new outbox unit is allocated and nothing is re-committed.
      const first = await h.port.writeRecords([envelope('replay-1', 'one', 'rp-1')], AUTHORITY);
      expect(first.committedRecordIds).toEqual(['replay-1']);
      const unitsAfterFirst = await h.memory.store.readOutboxUnits(0);
      const retry = await h.port.writeRecords([envelope('replay-1', 'one', 'rp-1')], AUTHORITY);
      expect(retry.commitId).toBe(first.commitId);
      expect(retry.committedRecordIds).toEqual(first.committedRecordIds);
      expect(await h.memory.store.readOutboxUnits(0)).toEqual(unitsAfterFirst);

      // N7: a creation whose incumbent appears between the guard read and the
      // commit is refused by the in-transaction absence guard; the bounded
      // retry re-decides against the fresh state and preserves the incumbent.
      const sneakyKey = JSON.stringify(['memory-record-v1', 'sneaky-1']);
      let armed = true;
      const sneakyPayload = canon({ kind: 'context_log', trackControlled: true, note: 'sneaky incumbent' });
      const sneakyStore: MemoryScopedStorePort = {
        ...h.memory.store,
        commitAtomic: async (input) => {
          if (armed && (input.records ?? []).some((record) => record.key === sneakyKey)) {
            armed = false;
            await h.memory.store.commitAtomic({
              records: [{ key: sneakyKey, bytes: { format: 'utf8', data: sneakyPayload }, contentHash: digest(sneakyPayload) }],
              updates: [{
                key: trackControlMarkerKey(sneakyKey), version: 1,
                value: { format: 'utf8', data: JSON.stringify({ recordId: 'sneaky-1', contentHash: digest(sneakyPayload), trackControlled: true }) },
              }],
              idempotencyKey: 'sneaky-incumbent-1',
            });
          }
          return h.memory.store.commitAtomic(input);
        },
      };
      const sneakyPort = createMemoryAccessPort(portOptions(h, { store: sneakyStore }));
      const sneaky = await sneakyPort.writeRecords([envelope('sneaky-1', 'loses the race', 'sneaky-1')], AUTHORITY);
      expect(sneaky.committedRecordIds).toEqual([]);
      expect(sneaky.preservedTrackControlledIds).toEqual(['sneaky-1']);
      const sneakyRow = await h.memory.store.readRecord(sneakyKey);
      expect(sneakyRow!.bytes.data).toBe(sneakyPayload); // the incumbent was never overwritten

      // N10: a commit that fails its in-transaction guard and succeeds on the
      // bounded retry notifies the conflict exactly once (never before
      // commitment, never twice).
      let failFirstCommit = true;
      const guardFailingStore: MemoryScopedStorePort = {
        ...h.memory.store,
        commitAtomic: async (input) => {
          if (failFirstCommit && (input.records ?? []).some((record) => record.key === conflictProposalKey('rec-c', 'w-c'))) {
            failFirstCommit = false;
            throw new MemoryCommitGuardError([{ guard: { kind: 'aggregate-version', key: 'x', version: 0 }, detail: 'injected first-attempt failure' }]);
          }
          return h.memory.store.commitAtomic(input);
        },
      };
      const notifyAudit: MemoryAccessAuditEvent[] = [];
      const notifyPort = createMemoryAccessPort({
        ...portOptions(h, { store: guardFailingStore }),
        audit: (event) => { notifyAudit.push(event); },
      });
      // An incumbent controlled record to collide with.
      const collideKey = JSON.stringify(['memory-record-v1', 'rec-c']);
      const collidePayload = canon({ kind: 'context_log', trackControlled: true, note: 'incumbent c' });
      await h.memory.store.commitAtomic({
        records: [{ key: collideKey, bytes: { format: 'utf8', data: collidePayload }, contentHash: digest(collidePayload) }],
        updates: [{
          key: trackControlMarkerKey(collideKey), version: 1,
          value: { format: 'utf8', data: JSON.stringify({ recordId: 'rec-c', contentHash: digest(collidePayload), trackControlled: true }) },
        }],
        idempotencyKey: 'collide-incumbent',
      });
      const collideEnvelope: DomainBlindRecordEnvelope = {
        recordId: 'rec-c', metamodelClass: 'context_log', templateRef: null, entityTypeId: null,
        payloadBytesUtf8Jcs: canon({ kind: 'context_log', note: 'colliding c' }),
        payloadDigestSha256: digest(canon({ kind: 'context_log', note: 'colliding c' })),
        trackControlled: false, idempotencyKey: 'w-c',
      };
      const routed = await notifyPort.writeRecords([collideEnvelope], AUTHORITY);
      expect(routed.preservedTrackControlledIds).toEqual(['rec-c']);
      expect(notifyAudit.filter((event) => event.event === 'track.control.conflict_routed')).toHaveLength(1);
    } finally {
      closeAll(h?.memory.kernel, h?.sessionDb.kernel);
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  it('stages immutable proposals and delivers conflict notifications durably across restarts', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-r12-row21-proposal-'));
    let h: Harness | undefined;
    let reopened: SqliteBacked | undefined;
    try {
      h = harness(dir);
      // An incumbent controlled record to collide with.
      const incumbentPayload = canon({ kind: 'context_log', trackControlled: true, note: 'incumbent p' });
      await h.memory.store.commitAtomic({
        records: [{
          key: JSON.stringify(['memory-record-v1', 'rec-p']),
          bytes: { format: 'utf8', data: incumbentPayload }, contentHash: digest(incumbentPayload),
        }],
        updates: [{
          key: trackControlMarkerKey(JSON.stringify(['memory-record-v1', 'rec-p'])), version: 1,
          value: {
            format: 'utf8',
            data: JSON.stringify({ recordId: 'rec-p', contentHash: digest(incumbentPayload), trackControlled: true }),
          },
        }],
        idempotencyKey: 'p-incumbent',
      });
      const envelope = (note: string, idempotencyKey: string): DomainBlindRecordEnvelope => ({
        recordId: 'rec-p', metamodelClass: 'context_log', templateRef: null, entityTypeId: null,
        payloadBytesUtf8Jcs: canon({ kind: 'context_log', note }),
        payloadDigestSha256: digest(canon({ kind: 'context_log', note })),
        trackControlled: false, idempotencyKey,
      });
      const proposalKeyOne = conflictProposalKey('rec-p', 'wp-1');
      const proposalKeyTwo = conflictProposalKey('rec-p', 'wp-2');

      // A8: the notification is delivered AFTER the commit but BEFORE the
      // post-commit backlog reload — even when that reload fails, the write
      // rejects and the routed conflict does not disappear.
      let armedReloadFailure = false;
      const reloadFailingStore: MemoryScopedStorePort = {
        ...h.memory.store,
        commitAtomic: async (input) => {
          const receipt = await h.memory.store.commitAtomic(input);
          if ((input.records ?? []).some((record) => record.key === proposalKeyOne)) armedReloadFailure = true;
          return receipt;
        },
        readOutboxUnits: async (afterCausalSeq) => {
          if (armedReloadFailure) {
            armedReloadFailure = false;
            throw new Error('backlog reload failed');
          }
          return h.memory.store.readOutboxUnits(afterCausalSeq);
        },
      };
      const windowEvents: MemoryAccessAuditEvent[] = [];
      const windowPort = createMemoryAccessPort(portOptions(h, {
        store: reloadFailingStore,
        audit: (event) => { windowEvents.push(event); },
      }));
      await expect(windowPort.writeRecords([envelope('window write', 'wp-1')], AUTHORITY)).rejects.toThrow();
      expect(windowEvents.some((event) => event.event === 'track.control.conflict_routed'
        && event.recordId === 'rec-p' && event.proposalId === proposalKeyOne)).toBe(true);

      // B13/A4: the proposal identity (recordId, idempotencyKey) is IMMUTABLE —
      // a reuse with divergent content is refused as an input error with
      // zero new effects and the staged bytes unchanged.
      const unitsBeforeReuse = (await h.memory.store.readOutboxUnits(0)).length;
      await expect(h.port.writeRecords([envelope('reused identity', 'wp-1')], AUTHORITY))
        .rejects.toThrow(MemoryAccessInputError);
      const storedProposal = await h.memory.store.readRecord(proposalKeyOne);
      expect(storedProposal).not.toBeNull();
      expect(JSON.parse(storedProposal!.bytes.data).original.payloadBytesUtf8Jcs)
        .toBe(canon({ kind: 'context_log', note: 'window write' }));
      expect((await h.memory.store.readOutboxUnits(0)).length).toBe(unitsBeforeReuse);

      // B13/N9/N10/A8: the notification is DURABLE — a sink that is down at
      // commit time does not lose the event; it is redelivered exactly once,
      // with a deterministic identity, after a full kernel restart.
      const durableReceived: MemoryAccessAuditEvent[] = [];
      let sinkBroken = true;
      const durablePort = createMemoryAccessPort(portOptions(h, {
        audit: (event) => {
          if (event.event === 'track.control.conflict_routed' && sinkBroken) throw new Error('sink unavailable');
          durableReceived.push(event);
        },
      }));
      const routedDurable = await durablePort.writeRecords([envelope('durable write', 'wp-2')], AUTHORITY);
      expect(routedDurable.preservedTrackControlledIds).toEqual(['rec-p']);
      const backlogKey = JSON.stringify(['memory-notification-backlog-v1', STORE_ID, FENCE_ID]);
      expect(await h.memory.store.readAggregate(backlogKey)).not.toBeNull();
      h.memory.kernel.close();
      reopened = openScopedStore(join(dir, 'engram-memory.db'), 'engram-memory');
      sinkBroken = false;
      const restartedReceived: MemoryAccessAuditEvent[] = [];
      const restartedPort = createMemoryAccessPort(portOptions(h, {
        store: reopened.store,
        audit: (event) => { restartedReceived.push(event); },
      }));
      h.remoteState.mode = 'ok'; // a healthy refresh awaits hydration, no sleeps
      expect((await restartedPort.refreshHealth()).state).toBe('healthy');
      const redelivered = restartedReceived.filter((event) => event.event === 'track.control.conflict_routed');
      expect(redelivered).toHaveLength(1);
      expect(redelivered[0]).toMatchObject({
        recordId: 'rec-p',
        proposalId: proposalKeyTwo,
        resolutionAuthority: 'track',
        auditId: `${STORE_ID}/${FENCE_ID}/${proposalKeyTwo}`,
        tenantId: SCOPE.tenantId,
        workspaceId: SCOPE.workspaceId,
      });
      expect(JSON.parse((await reopened.store.readAggregate(backlogKey))!.value.data)).toEqual([]);
      // never double-delivered to the broken sink's port
      expect(durableReceived.some((event) => event.event === 'track.control.conflict_routed')).toBe(false);
    } finally {
      closeAll(h?.memory.kernel, h?.sessionDb.kernel, reopened?.kernel);
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  it('refuses construction without the mandatory handoffs and composes only with the storage kernel outbox capability', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-r12-row21-d-'));
    let h: Harness | undefined;
    try {
      h = harness(dir);
      const base = portOptions(h, {});
      expect(() => createMemoryAccessPort({ ...base, drainUnit: undefined } as never)).toThrow(/drainUnit/);
      expect(() => createMemoryAccessPort({ ...base, audit: undefined } as never)).toThrow(/audit/);
      expect(() => createMemoryAccessPort({ ...base, trustRoot: undefined } as never)).toThrow(/trust root/);
      expect(() => createMemoryAccessPort({ ...base, isEnrolled: undefined } as never)).toThrow(/enrollment check/);

      // B2: the enabled composition refuses to mount without the storage
      // kernel's atomic neutral-outbox capability — a fabricated claim or a
      // capability without the kernel's bound ports is refused.
      expect(() => createMemoryNamespaceModule({ enabled: true, port: h.port, outbox: {} as never })).toThrow(/refuses to compose/);
      expect(() => createMemoryNamespaceModule({
        enabled: true, port: h.port,
        outbox: { profile: 'scope-outbox-v1', version: '1', digest: 'faked', port: {} },
      })).toThrow(/refuses to compose/);
      const kernelClaim = sqliteProfileClaims('engram-memory', true).find((claim) => claim.profile === 'scope-outbox-v1')!;
      expect(() => createMemoryNamespaceModule({
        enabled: true, port: h.port,
        outbox: { profile: 'scope-outbox-v1', version: kernelClaim.version, digest: kernelClaim.digest, port: {} },
      })).toThrow(/refuses to compose/);
      const module = createMemoryNamespaceModule({ enabled: true, port: h.port, outbox: h.memory.outbox });
      expect(module).toMatchObject({ namespace: '/memory', enabled: true });
      const disabled = createMemoryNamespaceModule({ enabled: false, port: h.port, outbox: h.memory.outbox });
      expect(disabled).toMatchObject({ namespace: '/memory', enabled: false });

      // B2 (construction invariant): the access port refuses to construct
      // without the storage kernel's own bound scope-outbox-v1 capability —
      // provenance is bound at construction, not re-checked from structure.
      const { outbox: omitted, ...withoutOutbox } = portOptions(h, {}) as MemoryAccessPortOptions & { readonly outbox?: unknown };
      expect(() => createMemoryAccessPort(withoutOutbox as unknown as MemoryAccessPortOptions)).toThrow(/outbox capability/);

      // B2 (identity binding at composition): a structurally identical
      // capability from ANOTHER storage runtime is refused — composition
      // accepts only the artifact the port itself was constructed with.
      const foreign = openScopedStore(join(dir, 'engram-memory-foreign.db'), 'engram-memory');
      try {
        const boundPort = createMemoryAccessPort(portOptions(h, {}));
        expect(() => createMemoryNamespaceModule({ enabled: true, port: boundPort, outbox: foreign.outbox }))
          .toThrow(/refuses to compose/);
        expect(createMemoryNamespaceModule({ enabled: true, port: boundPort, outbox: h.memory.outbox }).enabled)
          .toBe(true);
      } finally {
        closeAll(foreign.kernel);
      }
    } finally {
      closeAll(h?.memory.kernel, h?.sessionDb.kernel);
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  it('the public router and the access port refuse writes without a verified mandate authority', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-r12-row21-auth-'));
    let h: Harness | undefined;
    try {
      h = harness(dir);
      const input = ingestInput();

      // B1: no carrier on the public router — refused before any effect.
      const noHeader = await h.router.request('/v1/session-front/ingest', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input),
      });
      expect(noHeader.status).toBe(401);
      const noHeaderBody = await noHeader.json() as { error: { code: string; retriable: boolean } };
      expect(noHeaderBody.error.code).toBe('INVALID_CARRIER');
      expect(noHeaderBody.error.retriable).toBe(false);
      expect(await h.memory.store.readOutboxUnits(0)).toEqual([]);

      // A garbage carrier — cryptographically refused.
      const badHeader = await h.router.request('/v1/session-front/ingest', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-sentropic-h2a-mandate': 'bm90LWEtbWFuZGF0ZQ' },
        body: JSON.stringify(input),
      });
      expect(badHeader.status).toBe(401);

      // A carrier whose signature does not verify (tampered digest).
      const tamperedCarrier = mintCarrier(['memory:read', 'memory:capture'], 'r12-tampered');
      const tampered = await postIngest(h, input, { carrier: tamperedCarrier, header: headerOf(tamperedCarrier).slice(0, -2) + 'aa' });
      expect(tampered.status).toBe(401);

      // A verified mandate without the memory:capture right is refused.
      const wrongRight = await postIngest(h, input, { carrier: READ_ONLY_AUTHORITY.carrier });
      expect(wrongRight.status).toBe(401);
      const wrongRightBody = await wrongRight.json() as { error: { code: string } };
      expect(wrongRightBody.error.code).toBe('authority_unverified');

      // The access port itself refuses without a verified carrier (direct calls too).
      await expect(h.port.ingestSessionTurn(input, { carrier: null })).rejects.toThrow(MemoryAccessUnauthorizedError);
      await expect(h.port.ingestSessionTurn(input, undefined as never)).rejects.toThrow(MemoryAccessUnauthorizedError);
      await expect(h.port.writeRecords([{
        recordId: 'auth-1', metamodelClass: 'context_log', templateRef: null, entityTypeId: null,
        payloadBytesUtf8Jcs: canon({ kind: 'context_log' }),
        payloadDigestSha256: digest(canon({ kind: 'context_log' })),
        trackControlled: false, idempotencyKey: 'auth-1',
      }], undefined as never)).rejects.toThrow(MemoryAccessUnauthorizedError);
      expect(await h.memory.store.readRecord(JSON.stringify(['memory-record-v1', 'session-front', 's1', 'e1', '1']))).toBeNull();
      expect(await h.memory.store.readOutboxUnits(0)).toEqual([]);

      // A valid carrier on the router is served.
      const ok = await postIngest(h, input);
      expect(ok.status).toBe(200);
      expect((await ok.json() as { ok: boolean }).ok).toBe(true);

      // N15: audit identities are unique across restarts (a durable boot id):
      // two ports over the same store mint distinct ids for equal events.
      const secondAudit: MemoryAccessAuditEvent[] = [];
      const secondPort = createMemoryAccessPort({
        ...portOptions(h, {}),
        audit: (event) => { secondAudit.push(event); },
      });
      void secondPort;
      expect(secondAudit).toHaveLength(1);
      expect(secondAudit[0]).toMatchObject({ event: 'memory.access.degraded_entered' });
      expect(h.audit[0]!.auditId).not.toBe(secondAudit[0]!.auditId);

      // N15 (buffered redelivery): a throwing audit sink never loses a
      // notification — the event is buffered and redelivered in order on the
      // next emit.
      const received: MemoryAccessAuditEvent[] = [];
      let sinkThrows = true;
      const flakySinkPort = createMemoryAccessPort({
        ...portOptions(h, {}),
        audit: (event) => {
          if (sinkThrows) {
            sinkThrows = false;
            throw new Error('audit sink unavailable');
          }
          received.push(event);
        },
      });
      // The construction notification was buffered (the sink threw); a later
      // write conflict redelivers it before its own notification.
      const flakyKey = JSON.stringify(['memory-record-v1', 'rec-audit']);
      const flakyPayload = canon({ kind: 'context_log', trackControlled: true, note: 'incumbent audit' });
      await h.memory.store.commitAtomic({
        records: [{ key: flakyKey, bytes: { format: 'utf8', data: flakyPayload }, contentHash: digest(flakyPayload) }],
        updates: [{
          key: trackControlMarkerKey(flakyKey), version: 1,
          value: { format: 'utf8', data: JSON.stringify({ recordId: 'rec-audit', contentHash: digest(flakyPayload), trackControlled: true }) },
        }],
        idempotencyKey: 'audit-incumbent',
      });
      await flakySinkPort.writeRecords([{
        recordId: 'rec-audit', metamodelClass: 'context_log', templateRef: null, entityTypeId: null,
        payloadBytesUtf8Jcs: canon({ kind: 'context_log', note: 'collides' }),
        payloadDigestSha256: digest(canon({ kind: 'context_log', note: 'collides' })),
        trackControlled: false, idempotencyKey: 'w-audit',
      }], AUTHORITY);
      expect(received.map((event) => event.event)).toEqual([
        'memory.access.degraded_entered', // buffered redelivery first
        'track.control.conflict_routed',
      ]);
    } finally {
      closeAll(h?.memory.kernel, h?.sessionDb.kernel);
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  it('classifies store and session-db failures explicitly and never advertises an unprovable retry', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-r12-row21-classify-'));
    let h: Harness | undefined;
    try {
      h = harness(dir);
      // Each case cites its own session-db tuple: a store-failure ingest still
      // seals its entry (the session-db write precedes the store commit), and a
      // later case must not be masked by B11's sealed-entry short circuit.
      const input = ingestInput();
      const transientInput = ingestInput({
        citation: { sessionId: 's1', entryId: 'e2', ordinal: 2, contentDigest: digest('raw turn two') },
        idempotencyKey: 'ing-2', transcriptUtf8: 'raw turn two', payloadDigestSha256: digest('payload-2'),
      });
      const sessionDbInput = ingestInput({
        citation: { sessionId: 's1', entryId: 'e3', ordinal: 3, contentDigest: digest('raw turn three') },
        idempotencyKey: 'ing-3', transcriptUtf8: 'raw turn three', payloadDigestSha256: digest('payload-3'),
      });

      // An unknown store failure is permanent: never retriable, never a bare 500.
      const brokenStore: MemoryScopedStorePort = {
        ...h.memory.store, commitAtomic: async () => { throw new Error('corrupted page'); },
      };
      const brokenPort = createMemoryAccessPort(portOptions(h, { store: brokenStore }));
      await expect(brokenPort.ingestSessionTurn(input, AUTHORITY)).rejects.toThrow(MemoryStorePermanentError);

      // A transient store failure maps to the D17 degraded error (retriable).
      const transientStore: MemoryScopedStorePort = {
        ...h.memory.store, commitAtomic: async () => { throw new MemoryStoreTransientError('lock contention'); },
      };
      const transientPort = createMemoryAccessPort(portOptions(h, { store: transientStore }));
      await expect(transientPort.ingestSessionTurn(transientInput, AUTHORITY)).rejects.toThrow(ClusterMeshMemoryDegradedError);

      // A session-db failure is classified, fail closed, with no engram effects.
      const brokenSessionDb: SessionDbPort = {
        writeEntry: async () => { throw new Error('session-db unavailable'); },
        readEntry: h.sessionDb.port.readEntry,
      };
      const sessionDbPort = createMemoryAccessPort(portOptions(h, { sessionDb: brokenSessionDb }));
      await expect(sessionDbPort.ingestSessionTurn(sessionDbInput, AUTHORITY)).rejects.toThrow(MemorySessionDbError);
      expect(await h.memory.store.readRecord(JSON.stringify(['memory-record-v1', 'session-front', 's1', 'e3', '3']))).toBeNull();
      expect(await h.memory.store.readOutboxUnits(0)).toEqual([]);

      // The public router maps each classification explicitly.
      const routerOf = (port: MemoryAccessPort): ReturnType<ReturnType<typeof createMemoryNamespaceModule>['createRouter']> =>
        createMemoryNamespaceModule({ enabled: true, port, outbox: h!.memory.outbox })
          .createRouter({ context: {} as never, receipts: {} as never });
      const post = (router: ReturnType<ReturnType<typeof createMemoryNamespaceModule>['createRouter']>, body: unknown): Promise<Response> =>
        router.request('/v1/session-front/ingest', {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-sentropic-h2a-mandate': headerOf(AUTHORITY.carrier) },
          body: JSON.stringify(body),
        });
      const permanentResponse = await post(routerOf(brokenPort), input);
      expect(permanentResponse.status).toBe(503);
      expect(await permanentResponse.json() as { error: { code: string; retriable: boolean } })
        .toMatchObject({ error: { code: 'memory_store_permanent', retriable: false } });
      const transientResponse = await post(routerOf(transientPort), transientInput);
      expect(transientResponse.status).toBe(503);
      expect(await transientResponse.json() as { error: { code: string; retriable: boolean } })
        .toMatchObject({ error: { code: 'cluster_mesh_memory_degraded', retriable: true } });
      const sessionDbResponse = await post(routerOf(sessionDbPort), sessionDbInput);
      expect(sessionDbResponse.status).toBe(503);
      expect(await sessionDbResponse.json() as { error: { code: string; retriable: boolean } })
        .toMatchObject({ error: { code: 'session_db_refused', retriable: false } });
    } finally {
      closeAll(h?.memory.kernel, h?.sessionDb.kernel);
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  it('classifies non-commit store read failures in the decision phase (A10/M6)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-r12-row21-a10-'));
    let h: Harness | undefined;
    try {
      h = harness(dir);
      const envelope = (recordId: string, idempotencyKey: string): DomainBlindRecordEnvelope => ({
        recordId,
        metamodelClass: 'context_log',
        templateRef: null,
        entityTypeId: null,
        payloadBytesUtf8Jcs: canon({ kind: 'context_log', note: recordId }),
        payloadDigestSha256: digest(canon({ kind: 'context_log', note: recordId })),
        trackControlled: false,
        idempotencyKey,
      });
      const portWithFailingReads = (patch: Partial<MemoryScopedStorePort>): MemoryAccessPort => createMemoryAccessPort(
        portOptions(h!, { store: { ...h!.memory.store, ...patch } }),
      );

      // Decision phase replay read: a transient read failure is the retriable
      // degraded error, never the raw store error.
      const transientReplay = portWithFailingReads({
        readRecord: async () => { throw new MemoryStoreTransientError('read lock contention'); },
      });
      await expect(transientReplay.writeRecords([envelope('a10-1', 'a10-k1')], AUTHORITY))
        .rejects.toThrow(ClusterMeshMemoryDegradedError);

      // Decision phase replay read: an unknown read failure is permanent.
      const brokenReplay = portWithFailingReads({
        readRecord: async () => { throw new Error('corrupted page'); },
      });
      await expect(brokenReplay.writeRecords([envelope('a10-2', 'a10-k2')], AUTHORITY))
        .rejects.toThrow(MemoryStorePermanentError);

      // Hydration aggregate read: failures classify the same way instead of
      // escaping raw from the first write.
      const transientHydrate = portWithFailingReads({
        readAggregate: async () => { throw new MemoryStoreTransientError('read lock contention'); },
      });
      await expect(transientHydrate.writeRecords([envelope('a10-3', 'a10-k3')], AUTHORITY))
        .rejects.toThrow(ClusterMeshMemoryDegradedError);

      const brokenOutboxRead = portWithFailingReads({
        readOutboxUnits: async () => { throw new Error('corrupted page'); },
      });
      await expect(brokenOutboxRead.writeRecords([envelope('a10-4', 'a10-k4')], AUTHORITY))
        .rejects.toThrow(MemoryStorePermanentError);

      // No failed decision leaked any effect into the underlying store.
      expect(await h.memory.store.readOutboxUnits(0)).toEqual([]);
    } finally {
      closeAll(h?.memory.kernel, h?.sessionDb.kernel);
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  it('binds replay identity to the verified authority (A6), including under concurrent identical retries (A5/M7)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-r12-row21-a6-'));
    let h: Harness | undefined;
    try {
      h = harness(dir);
      const envelope: DomainBlindRecordEnvelope = {
        recordId: 'a6-1',
        metamodelClass: 'context_log',
        templateRef: null,
        entityTypeId: null,
        payloadBytesUtf8Jcs: canon({ kind: 'context_log', note: 'a6' }),
        payloadDigestSha256: digest(canon({ kind: 'context_log', note: 'a6' })),
        trackControlled: true,
        idempotencyKey: 'a6-k1',
      };
      const committed = await h.port.writeRecords([envelope], TRACK_AUTHORITY);
      expect(committed.committedRecordIds).toEqual(['a6-1']);

      // A6: the identical envelopes under a DIFFERENT verified authority
      // (no track:control right) never replay the first authority's receipt:
      // the operation identity includes the verified authority, so the
      // foreign call re-decides under its own rights and mints its own
      // receipt identity instead of returning the first caller's.
      const foreign = await h.port.writeRecords([envelope], AUTHORITY);
      expect(foreign.commitId).not.toBe(committed.commitId);

      // A5/M7: concurrent identical retries under the same authority both
      // resolve to the same receipt (serialized replay), with single effects.
      const concurrentEnvelope: DomainBlindRecordEnvelope = {
        ...envelope,
        recordId: 'a6-2',
        payloadBytesUtf8Jcs: canon({ kind: 'context_log', note: 'a6 concurrent' }),
        payloadDigestSha256: digest(canon({ kind: 'context_log', note: 'a6 concurrent' })),
        trackControlled: false,
        idempotencyKey: 'a6-k2',
      };
      const [first, second] = await Promise.all([
        h.port.writeRecords([concurrentEnvelope], AUTHORITY),
        h.port.writeRecords([concurrentEnvelope], AUTHORITY),
      ]);
      expect(first).toEqual(second);
      expect(first.committedRecordIds).toEqual(['a6-2']);
    } finally {
      closeAll(h?.memory.kernel, h?.sessionDb.kernel);
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  it('reports the real storage commit and cursor in write receipts (A9)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-r12-row21-a9-'));
    let h: Harness | undefined;
    try {
      h = harness(dir);
      const envelope: DomainBlindRecordEnvelope = {
        recordId: 'a9-1',
        metamodelClass: 'context_log',
        templateRef: null,
        entityTypeId: null,
        payloadBytesUtf8Jcs: canon({ kind: 'context_log', note: 'a9' }),
        payloadDigestSha256: digest(canon({ kind: 'context_log', note: 'a9' })),
        trackControlled: false,
        idempotencyKey: 'a9-k1',
      };
      const result = await h.port.writeRecords([envelope], AUTHORITY);
      // The receipt names the storage commit that actually happened (the
      // test store mints `commit-…` / `cursor-…`), never a fabricated digest.
      expect(result.commitId).toMatch(/^commit-/);
      expect(result.journalCursor).toMatch(/^cursor-/);
      const replay = await h.port.writeRecords([envelope], AUTHORITY);
      expect(replay).toEqual(result);
    } finally {
      closeAll(h?.memory.kernel, h?.sessionDb.kernel);
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  it('enforces the scoped causal sequence contract before delivery and acknowledgement', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-r12-row21-seq-'));
    let h: Harness | undefined;
    let reopened: SqliteBacked | undefined;
    try {
      h = harness(dir);
      // Build a durable backlog of two units.
      h.remoteState.mode = 'reject';
      await h.port.refreshHealth();
      await h.port.ingestSessionTurn(ingestInput(), AUTHORITY);
      await h.port.ingestSessionTurn(ingestInput({
        citation: { sessionId: 's1', entryId: 'e2', ordinal: 2, contentDigest: digest('raw turn two') },
        idempotencyKey: 'ing-2', transcriptUtf8: 'raw turn two', payloadDigestSha256: digest('payload-2'),
      }), AUTHORITY);
      h.memory.kernel.close();
      reopened = openScopedStore(join(dir, 'engram-memory.db'), 'engram-memory');

      // N14 (gap): poison the chain with a unit whose causal sequence skips one
      // — the drain must refuse to deliver or acknowledge anything past the gap.
      await reopened.bound.transact({ idempotencyKey: 'poison-gap' }, async (tx) => {
        const head = await tx.readHead(OUTBOX_CHAIN);
        const bytes = JSON.stringify({
          storeId: STORE_ID, fenceId: FENCE_ID, causalSeq: 9,
          idempotencyKey: 'poison-gap', intentHash: digest('poison-gap'),
          kind: MEMORY_PROJECTION_OUTBOX_KIND, payloadUtf8Jcs: '{}',
        });
        await tx.apply({
          ...emptyUnit(),
          appends: [{
            chainId: OUTBOX_CHAIN,
            record: { id: 'outbox-poison-gap', bytes, hash: sha256(bytes) },
            expectation: head === null ? { kind: 'absent', allocation: '0' } : { kind: 'head', hash: head },
          }],
        });
      });
      const gapDrained: number[] = [];
      const gapPort = createMemoryAccessPort(portOptions(h, {
        store: reopened.store,
        drainUnit: async (unit) => { gapDrained.push(unit.causalSeq); },
      }));
      h.remoteState.mode = 'ok';
      const gapStatus = await gapPort.refreshHealth();
      expect(gapStatus.state).toBe('degraded'); // fail closed: the sequence contract is violated
      expect(gapDrained).toEqual([1, 2]); // units before the gap only: 9 was never passed
      expect(gapStatus.pendingOutboxUnits).toBe(1);
      expect((await reopened.store.readAggregate(watermarkKey()))!.value.data).toBe('2');

      // N14 (identity): a unit from another fence is refused the same way.
      h.clockState.now = '2026-11-14T20:01:00.000Z';
      await reopened.bound.transact({ idempotencyKey: 'poison-fence' }, async (tx) => {
        const head = await tx.readHead(OUTBOX_CHAIN);
        const bytes = JSON.stringify({
          storeId: STORE_ID, fenceId: 'fence-other', causalSeq: 3,
          idempotencyKey: 'poison-fence', intentHash: digest('poison-fence'),
          kind: MEMORY_PROJECTION_OUTBOX_KIND, payloadUtf8Jcs: '{}',
        });
        await tx.apply({
          ...emptyUnit(),
          appends: [{
            chainId: OUTBOX_CHAIN,
            record: { id: 'outbox-poison-fence', bytes, hash: sha256(bytes) },
            expectation: head === null ? { kind: 'absent', allocation: '0' } : { kind: 'head', hash: head },
          }],
        });
      });
      const fenceDrained: number[] = [];
      const fencePort = createMemoryAccessPort(portOptions(h, {
        store: reopened.store,
        drainUnit: async (unit) => { fenceDrained.push(unit.causalSeq); },
      }));
      const fenceStatus = await fencePort.refreshHealth();
      expect(fenceStatus.state).toBe('degraded');
      expect(fenceDrained).toEqual([]); // the foreign-fence unit is never delivered
      expect((await reopened.store.readAggregate(watermarkKey()))!.value.data).toBe('2');
    } finally {
      closeAll(h?.memory.kernel, reopened?.kernel, h?.sessionDb.kernel);
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  it('reconciles the backlog under the commit mutex and establishes one drain owner per scope', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-r12-row21-race-'));
    let h: Harness | undefined;
    try {
      h = harness(dir);
      h.remoteState.mode = 'reject';
      await h.port.refreshHealth();
      await h.port.ingestSessionTurn(ingestInput(), AUTHORITY);
      await h.port.ingestSessionTurn(ingestInput({
        citation: { sessionId: 's1', entryId: 'e2', ordinal: 2, contentDigest: digest('raw turn two') },
        idempotencyKey: 'ing-2', transcriptUtf8: 'raw turn two', payloadDigestSha256: digest('payload-2'),
      }), AUTHORITY);
      h.remoteState.mode = 'ok';
      const baseline = await h.port.refreshHealth();
      expect(baseline.state).toBe('healthy');
      expect((await h.memory.store.readAggregate(watermarkKey()))!.value.data).toBe('2');

      // N5: a write that commits after the drain's final empty read (another
      // writer, not this port) is caught by the mutex-protected terminal
      // reconciliation: recovery does not report healthy with undelivered units.
      h.remoteState.mode = 'reject';
      await h.port.refreshHealth();
      await h.port.ingestSessionTurn(ingestInput({
        citation: { sessionId: 's1', entryId: 'e3', ordinal: 3, contentDigest: digest('raw turn three') },
        idempotencyKey: 'ing-3', transcriptUtf8: 'raw turn three', payloadDigestSha256: digest('payload-3'),
      }), AUTHORITY);
      let injectOnEmptyRead = true;
      const raceStore: MemoryScopedStorePort = {
        ...h.memory.store,
        readOutboxUnits: async (afterCausalSeq) => {
          const rows = await h.memory.store.readOutboxUnits(afterCausalSeq);
          if (rows.length === 0 && injectOnEmptyRead && afterCausalSeq > 0) {
            injectOnEmptyRead = false;
            // A concurrent writer commits a unit exactly at the race window:
            // after the drain's empty read, before the completion.
            await h.memory.store.commitAtomic({
              outboxUnits: [{
                idempotencyKey: 'race-write', intentHash: digest('race-intent'),
                kind: MEMORY_PROJECTION_OUTBOX_KIND,
                payloadUtf8Jcs: JSON.stringify({ op: 'write-record', recordId: 'race-1', key: JSON.stringify(['memory-record-v1', 'race-1']) }),
              }],
              idempotencyKey: 'race-write',
            });
          }
          return rows;
        },
      };
      const raceDrained: number[] = [];
      const racePort = createMemoryAccessPort(portOptions(h, {
        store: raceStore,
        drainUnit: async (unit) => { raceDrained.push(unit.causalSeq); },
      }));
      h.clockState.now = '2026-11-14T20:01:00.000Z'; // expire the baseline lease
      h.remoteState.mode = 'ok';
      const raced = await racePort.refreshHealth();
      expect(raced.state).toBe('healthy');
      expect(raced.pendingOutboxUnits).toBe(0); // never healthy with undelivered units
      expect(raceDrained).toEqual([3, 4]); // the mid-terminal write was reconciled and drained
      expect((await h.memory.store.readAggregate(watermarkKey()))!.value.data).toBe('4');
      expect((await h.memory.store.readOutboxUnits(4))).toEqual([]);

      // B5: one drain owner per scope — two fresh ports over the same store
      // refresh concurrently; the durable lease lets exactly one drain, so no
      // unit is delivered twice, and the loser reports degraded until it can
      // claim the (by then empty) drain itself.
      h.remoteState.mode = 'reject';
      await racePort.refreshHealth();
      await h.port.ingestSessionTurn(ingestInput({
        citation: { sessionId: 's1', entryId: 'e5', ordinal: 5, contentDigest: digest('raw turn five') },
        idempotencyKey: 'ing-5', transcriptUtf8: 'raw turn five', payloadDigestSha256: digest('payload-5'),
      }), AUTHORITY);
      const ownerADrained: number[] = [];
      const ownerBDrained: number[] = [];
      h.clockState.now = '2026-11-14T20:02:00.000Z'; // expire the race lease
      const ownerA = createMemoryAccessPort(portOptions(h, { drainUnit: async (unit) => { ownerADrained.push(unit.causalSeq); } }));
      const ownerB = createMemoryAccessPort(portOptions(h, { drainUnit: async (unit) => { ownerBDrained.push(unit.causalSeq); } }));
      h.remoteState.mode = 'ok';
      const [statusA, statusB] = await Promise.all([ownerA.refreshHealth(), ownerB.refreshHealth()]);
      expect([...ownerADrained, ...ownerBDrained].sort()).toEqual([5]); // delivered exactly once overall
      expect([statusA.state, statusB.state].filter((state) => state === 'healthy')).toHaveLength(1);
      // The drain lease is visible in the durable store, and the winner
      // RELEASED it on completion: the row persists (durable CAS history)
      // but no longer names an owner.
      const lease = await h.memory.store.readAggregate(leaseKey());
      expect(lease).not.toBeNull();
      expect(JSON.parse(lease!.value.data)).toMatchObject({ ownerId: null, leaseUntil: expect.any(String) });
      // Once the winner's lease expires, the loser claims the (empty) drain and recovers.
      h.clockState.now = '2026-11-14T20:03:00.000Z';
      const loserRecovery = await (statusA.state === 'healthy' ? ownerB : ownerA).refreshHealth();
      expect(loserRecovery.state).toBe('healthy');
      expect(loserRecovery.pendingOutboxUnits).toBe(0);
    } finally {
      closeAll(h?.memory.kernel, h?.sessionDb.kernel);
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  it('rehydrates the durable watermark on every drain lease acquisition and never redelivers another owner acknowledged units', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-r12-row21-rehydrate-'));
    let h: Harness | undefined;
    try {
      h = harness(dir);
      h.remoteState.mode = 'reject';
      await h.port.refreshHealth();
      await h.port.ingestSessionTurn(fenceIngestN(1), AUTHORITY);
      await h.port.ingestSessionTurn(fenceIngestN(2), AUTHORITY);

      // Port B drains the backlog and advances the durable watermark to 2.
      const bDrained: number[] = [];
      const portB = createMemoryAccessPort(portOptions(h, { drainUnit: async (unit) => { bDrained.push(unit.causalSeq); } }));
      h.remoteState.mode = 'ok';
      expect((await portB.refreshHealth()).state).toBe('healthy');
      expect(bDrained).toEqual([1, 2]);
      expect((await h.memory.store.readAggregate(watermarkKey()))!.value.data).toBe('2');

      // B4/A2: a port hydrated BEFORE the watermark advanced must re-read the
      // durable watermark after acquiring the drain lease — it never
      // redelivers the units another owner already acknowledged.
      h.remoteState.mode = 'reject';
      await h.port.refreshHealth();
      await h.port.ingestSessionTurn(fenceIngestN(3), AUTHORITY);
      h.clockState.now = '2026-11-14T20:01:00.000Z'; // port B's lease expires
      h.remoteState.mode = 'ok';
      const aStatus = await h.port.refreshHealth();
      expect(aStatus.state).toBe('healthy');
      expect(h.drained).toEqual([3]); // units 1 and 2 were never redelivered
      expect(aStatus.pendingOutboxUnits).toBe(0);
      expect((await h.memory.store.readAggregate(watermarkKey()))!.value.data).toBe('3');
    } finally {
      closeAll(h?.memory.kernel, h?.sessionDb.kernel);
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  it('renews the drain lease on every acknowledgement and releases it on completion', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-r12-row21-renew-'));
    let h: Harness | undefined;
    try {
      h = harness(dir);
      h.remoteState.mode = 'reject';
      await h.port.refreshHealth();
      await h.port.ingestSessionTurn(fenceIngestN(1), AUTHORITY);
      await h.port.ingestSessionTurn(fenceIngestN(2), AUTHORITY);

      // B5/A1: the owner RENEWS the durable lease on every acknowledgement — a
      // multi-unit drain with a live clock never outlives its own lease. The
      // mid-drain lease is read after unit 1's acknowledgement, before
      // unit 2's delivery: claimed at 20:00:00 (+15 s), renewed at 20:00:10
      // to 20:00:25 by the first ack.
      const ownerDrained: number[] = [];
      let leaseSeenMidDrain: { ownerId: unknown; leaseUntil: string } | null = null;
      const ownerPort = createMemoryAccessPort(portOptions(h, {
        drainLeaseMs: 15_000,
        drainUnit: async (unit) => {
          ownerDrained.push(unit.causalSeq);
          h.clockState.now = '2026-11-14T20:00:10.000Z';
          if (unit.causalSeq === 2) {
            leaseSeenMidDrain = JSON.parse((await h.memory.store.readAggregate(leaseKey()))!.value.data) as { ownerId: unknown; leaseUntil: string };
          }
        },
      }));
      h.remoteState.mode = 'ok';
      expect((await ownerPort.refreshHealth()).state).toBe('healthy');
      expect(ownerDrained).toEqual([1, 2]);
      expect(leaseSeenMidDrain).toMatchObject({
        leaseUntil: '2026-11-14T20:00:25.000Z', ownerId: expect.any(String),
      });

      // B5/A1: ...and RELEASES the lease on completion — the row no longer names
      // an owner, and a fresh port recovers immediately, without waiting for
      // the claim-time lease clock (still 20:00:10 here).
      const released = JSON.parse((await h.memory.store.readAggregate(leaseKey()))!.value.data) as { ownerId: unknown };
      expect(released.ownerId).toBeNull();
      const followerDrained: number[] = [];
      const follower = createMemoryAccessPort(portOptions(h, { drainUnit: async (unit) => { followerDrained.push(unit.causalSeq); } }));
      expect((await follower.refreshHealth()).state).toBe('healthy');
      expect(followerDrained).toEqual([]);
    } finally {
      closeAll(h?.memory.kernel, h?.sessionDb.kernel);
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  it('fences a stalled drain owner through the durable lease and advances the watermark exactly once', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-r12-row21-stall-'));
    let h: Harness | undefined;
    try {
      h = harness(dir);
      h.remoteState.mode = 'reject';
      await h.port.refreshHealth();
      await h.port.ingestSessionTurn(fenceIngestN(1), AUTHORITY);
      let releaseStalled: (() => void) | null = null;
      const stalledDrained: number[] = [];
      const stalledPort = createMemoryAccessPort(portOptions(h, {
        drainUnit: (unit) => new Promise<void>((resolve) => { stalledDrained.push(unit.causalSeq); releaseStalled = resolve; }),
      }));
      h.remoteState.mode = 'ok';
      const stalledRefresh = stalledPort.refreshHealth(); // claims the lease, stalls inside unit 1
      const stalledClaimed = await new Promise<boolean>((resolve) => {
        const deadline = Date.now() + 10_000;
        const poll = setInterval(() => {
          if (releaseStalled !== null) { clearInterval(poll); resolve(true); }
          else if (Date.now() > deadline) { clearInterval(poll); resolve(false); }
        }, 5);
      });
      expect(stalledClaimed).toBe(true);
      expect(stalledDrained).toEqual([1]);

      // B5/A1 (fence): the stalled owner's lease expires; the takeover port
      // delivers and acknowledges; the stalled owner's LATE acknowledgement
      // is refused by the lease guard and its pass fails closed into
      // degraded — never a phantom second advance.
      h.clockState.now = '2026-11-14T20:00:31.000Z'; // the stalled lease (20:00:30) expires
      const takeoverDrained: number[] = [];
      const takeoverPort = createMemoryAccessPort(portOptions(h, { drainUnit: async (unit) => { takeoverDrained.push(unit.causalSeq); } }));
      const takeoverStatus = await takeoverPort.refreshHealth();
      expect(takeoverStatus.state).toBe('healthy');
      expect(takeoverDrained).toEqual([1]);
      expect((await h.memory.store.readAggregate(watermarkKey()))!.value.data).toBe('1');
      (releaseStalled as () => void)(); // the stalled delivery completes — late
      const stalledStatus = await stalledRefresh;
      expect(stalledStatus.state).toBe('degraded');
      expect((await h.memory.store.readAggregate(watermarkKey()))!.value.data).toBe('1'); // advanced exactly once
    } finally {
      closeAll(h?.memory.kernel, h?.sessionDb.kernel);
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);
});

// Row 22 (6A-S1d) mounts row 21's composition in `api`, and that host binds no
// storage kernel yet. The package therefore exposes an explicit degraded,
// unbacked composition: it takes no writable port and no scope-outbox-v1
// capability, owns the canonical route table and the 503 refusal shape, and
// runs the authority gate ahead of that refusal — so binding a kernel in rows
// 23/24/28 never turns a 503 into a 401 for the same request.
describe('the degraded, unbacked /memory composition (row 22 projection)', () => {
  const UNAUTHENTICATED = { error: 'unauthenticated' };
  const buildRouter = (options: { readonly authenticated?: boolean } = {}) =>
    createDegradedMemoryNamespaceModule({
      authenticate: async (c, next) => {
        if (!options.authenticated) return c.json(UNAUTHENTICATED, 401);
        return next();
      },
    }).createRouter({ context: {} as never, receipts: {} as never });

  const ingest = (
    router: ReturnType<typeof buildRouter>,
    body: string,
    headers: Record<string, string> = {},
  ): Promise<Response> => router.request('/v1/session-front/ingest', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body,
  });

  it('mounts the canonical route table, serves the degraded status and cannot be wired unfenced', async () => {
    const router = buildRouter({ authenticated: true });
    expect(MEMORY_PATHS).toEqual(['/v1/health', '/v1/session-front/ingest']);
    expect(router.routes.filter((route) => route.method !== 'ALL').map((route) => route.path).sort())
      .toEqual([...MEMORY_PATHS].sort());
    // The fence belongs to the host and is applied once, at the /v1/* prefix.
    expect(router.routes.filter((route) => route.method === 'ALL').map((route) => route.path))
      .toEqual(['/v1/*']);
    // The fence runs ahead of every handler: the refusing host never reaches one.
    expect((await buildRouter().request('/v1/health')).status).toBe(401);

    const health = await router.request('/v1/health', { headers: { authorization: 'Bearer test' } });
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({
      state: 'degraded',
      mode: 'external-host',
      degradedReason: 'remote_unreachable',
      userVisibleBanner: MEMORY_DEGRADED_BANNER,
      pendingOutboxUnits: 0,
      localFenceId: MEMORY_UNBACKED_FENCE_ID,
    });

    // No fence, no mount: an unbacked namespace is never served unauthenticated.
    expect(() => createDegradedMemoryNamespaceModule({} as never))
      .toThrow(/refuses to compose without the host authenticate fence/);
  });

  it('answers a write without a verified mandate carrier 401 exactly like the enabled router, before the 503', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-r12-row22-degraded-'));
    let h: Harness | undefined;
    try {
      h = harness(dir);
      const degraded = buildRouter({ authenticated: true });
      const authed = { authorization: 'Bearer test' };
      const body = JSON.stringify(ingestInput());

      const refusal = await ingest(degraded, body, authed);
      const enabledRefusal = await ingest(h.router, body, authed);
      expect(refusal.status).toBe(401);
      expect(enabledRefusal.status).toBe(401);
      expect(await refusal.json()).toEqual(await enabledRefusal.json());

      // A present-but-malformed carrier fails closed too: reading one is not a
      // licence to answer the retriable degraded 503.
      expect((await ingest(degraded, body, {
        ...authed, 'x-sentropic-h2a-mandate': 'not-base64url!',
      })).status).toBe(401);

      // Only a structurally valid carrier reaches the degraded refusal.
      const refused = await ingest(degraded, body, {
        ...authed, 'x-sentropic-h2a-mandate': headerOf(AUTHORITY.carrier),
      });
      expect(refused.status).toBe(503);
      expect(await refused.json()).toEqual({
        error: {
          code: 'cluster_mesh_memory_degraded', message: MEMORY_DEGRADED_BANNER, retriable: true,
        },
      });
    } finally {
      closeAll(h?.memory.kernel, h?.sessionDb.kernel);
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  it('validates the ingest body as a plain object and exposes no successful write path', async () => {
    const router = buildRouter({ authenticated: true });
    const carried = {
      authorization: 'Bearer test', 'x-sentropic-h2a-mandate': headerOf(AUTHORITY.carrier),
    };
    for (const primitive of ['null', '[]', '42', '"turn"', 'true']) {
      const response = await ingest(router, primitive, carried);
      expect(response.status, primitive).toBe(400);
      expect(await response.json(), primitive)
        .toEqual({ error: { code: 'invalid_schema', message: 'ingest body must be a JSON object' } });
    }

    const body = JSON.stringify(ingestInput());
    for (const [probe, headers] of [
      [body, {}],
      [body, { 'x-sentropic-h2a-mandate': 'bm90LWEtbWFuZGF0ZQ' }],
      [body, carried],
      ['{not json', carried],
      ['null', carried],
    ] as const) {
      const status = (await ingest(router, probe, headers)).status;
      expect([400, 401, 503], `${headers['x-sentropic-h2a-mandate'] ?? 'no carrier'} ${probe.slice(0, 12)}`)
        .toContain(status);
    }
  });
});
